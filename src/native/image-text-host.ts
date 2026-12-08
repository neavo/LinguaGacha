import { randomUUID } from "node:crypto";
import path from "node:path";
import { BrowserWindow, nativeImage, session, type Session } from "electron";
import IMAGE_TEXT_RENDERER_SCRIPT from "virtual:image-text-renderer";
import { default_native_fs as fs } from "./native-fs";
import { run_window_task } from "./window-task";
import type { ImageTextBatchPlan } from "./image-text-renderer";
import { IMAGE_TEXT_RULES, type ImageTextHost, type ImageTextPaint } from "../shared/image-text";

const INTERNAL_ORIGIN = "http://image-text.internal"; // 隔离会话独占虚拟源，零拷贝提供字体与脚本
const CSP =
  "default-src 'none'; script-src 'self'; font-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"; // 仅允许加载内部源脚本与字体
const SHELL_HTML = [
  "<!doctype html>",
  '<meta charset="utf-8">',
  `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
  "<style>@font-face{font-family:ImageText;src:url(/font.ttf) format('truetype');font-weight:400;font-style:normal}html,body{margin:0;background:transparent}body{overflow:hidden}</style>",
  '<script src="/renderer.js"></script>',
].join("");

/** 解码 little-endian Float32 距离场，与浏览器侧保持一致的零偏移缓冲语义。 */
function decode_distance(value: string): Float32Array {
  return new Float32Array(Uint8Array.fromBase64(value).buffer);
}

/** 校验单气泡内所有非透明像素均落在安全距离场内，且至少存在一个可见像素。 */
function check_region_bitmap(
  bitmap: Buffer,
  sheetWidth: number,
  rect: readonly [number, number, number, number],
  distance: Float32Array,
): boolean {
  const [rx, ry, rw, rh] = rect;
  const stride = sheetWidth * 4;
  let fits = false;
  for (let y = 0; y < rh; y++) {
    const rowOffset = (ry + y) * stride + rx * 4;
    const distRow = y * rw;
    for (let x = 0; x < rw; x++) {
      if (!bitmap[rowOffset + x * 4 + 3]) continue;
      fits = distance[distRow + x]! >= IMAGE_TEXT_RULES.squareDistanceCorrection;
      if (!fits) return false;
    }
  }
  return fits;
}

/** 批内独占隔离窗口；排队取消立即结算，活动取消等待窗口实际回收。 */
export function create_image_text_host(resources: {
  fontsDirectory: string;
}): ImageTextHost & { dispose: () => Promise<void> } {
  const fontPath = path.join(resources.fontsDirectory, IMAGE_TEXT_RULES.fontFile); // 按需读取随附字体，不在主进程常驻大字符串
  let tail: Promise<unknown> = Promise.resolve(); // 前一批窗口回收后才能创建下一窗口
  let browserSession: Session | undefined; // 首次绘字时懒创建独立隔离会话
  const lifetime = new AbortController(); // 关闭宿主时中断活动及排队任务
  const host: ImageTextHost = async (operation, signal) => {
    const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    combined.throwIfAborted();
    if (operation.pages.length === 0) return { sheets: [], pages: [] };
    const cancelled = Promise.withResolvers<never>();
    const cancelQueued = () => cancelled.reject(combined.reason);
    combined.addEventListener("abort", cancelQueued, { once: true });
    const result = tail.then(async () => {
      combined.removeEventListener("abort", cancelQueued);
      combined.throwIfAborted();
      if (!browserSession) {
        browserSession = session.fromPartition(`image-text-${randomUUID()}`, { cache: false });
        browserSession.protocol.handle("http", (request) => {
          const url = new URL(request.url);
          if (url.origin !== INTERNAL_ORIGIN) return new Response(null, { status: 403 });
          if (url.pathname === "/") {
            return new Response(SHELL_HTML, {
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
          if (url.pathname === "/font.ttf") {
            const font = fs.read_file(fontPath);
            return new Response(new Uint8Array(font), {
              headers: { "content-type": "font/ttf" },
            });
          }
          if (url.pathname === "/renderer.js") {
            return new Response(IMAGE_TEXT_RENDERER_SCRIPT, {
              headers: { "content-type": "text/javascript; charset=utf-8" },
            });
          }
          return new Response(null, { status: 403 });
        });
        browserSession.webRequest.onBeforeRequest((details, callback) =>
          callback({ cancel: !details.url.startsWith(`${INTERNAL_ORIGIN}/`) }),
        );
        browserSession.setPermissionRequestHandler((_contents, _permission, callback) =>
          callback(false),
        );
      }
      const window = new BrowserWindow({
        show: false,
        transparent: true,
        backgroundColor: "#00000000",
        webPreferences: {
          session: browserSession,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          offscreen: true,
          backgroundThrottling: false,
        },
      });
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event) => event.preventDefault());
      return run_window_task(window, combined, IMAGE_TEXT_RULES.batchTimeoutMs, async (step) => {
        await step("load", () => window.loadURL(`${INTERNAL_ORIGIN}/`));
        const debuggerPort = window.webContents.debugger;
        debuggerPort.attach("1.3");
        await step("transparent", () =>
          debuggerPort.sendCommand("Emulation.setDefaultBackgroundColorOverride", {
            color: { r: 0, g: 0, b: 0, a: 0 },
          }),
        );
        const plan = (await step("layout", () =>
          window.webContents.executeJavaScript(
            `ImageTextRenderer.prepare_batch(${JSON.stringify(operation.pages)})`,
          ),
        )) as ImageTextBatchPlan;
        const pages: ImageTextPaint[][] = operation.pages.map((page) =>
          page.map((region) => ({ regionId: region.regionId, sheet: null })),
        );
        const sheets: Uint8Array[] = [];
        for (let sheetIndex = 0; sheetIndex < plan.sheets.length; sheetIndex++) {
          const sheet = plan.sheets[sheetIndex]!;
          await step("mount", () =>
            window.webContents.executeJavaScript(
              `ImageTextRenderer.mount_sheet(${sheetIndex}); true;`,
            ),
          );
          await step("viewport", () =>
            debuggerPort.sendCommand("Emulation.setDeviceMetricsOverride", {
              width: sheet.width,
              height: sheet.height,
              deviceScaleFactor: 1,
              mobile: false,
            }),
          );
          window.webContents.setZoomFactor(1);
          // CDP 等待当前布局的合成帧并保留透明背景。
          const capture = (await step("capture", () =>
            debuggerPort.sendCommand("Page.captureScreenshot", {
              format: "png",
              fromSurface: true,
              captureBeyondViewport: true,
              clip: { x: 0, y: 0, width: sheet.width, height: sheet.height, scale: 1 },
            }),
          )) as { data: string };
          const png = Buffer.from(capture.data, "base64");
          const raster = nativeImage.createFromBuffer(png);
          const size = raster.getSize();
          if (size.width !== sheet.width || size.height !== sheet.height)
            throw new Error("Image text requires DPR 1");
          const bitmap = raster.toBitmap();
          const passed = sheet.items.filter((item) => {
            const region = operation.pages[item.pageIndex]![item.regionIndex]!;
            return check_region_bitmap(
              bitmap,
              sheet.width,
              item.rect,
              decode_distance(region.distance),
            );
          });
          if (passed.length === 0) continue; // 整张图集无合格区域时不输出空 PNG
          const outIndex = sheets.length;
          sheets.push(new Uint8Array(png.buffer, png.byteOffset, png.byteLength)); // 转为标准 Uint8Array 经 MessagePort 回传
          for (const item of passed) {
            const region = operation.pages[item.pageIndex]![item.regionIndex]!;
            pages[item.pageIndex]![item.regionIndex] = {
              regionId: region.regionId,
              sheet: outIndex,
              rect: item.rect,
              fontSize: item.fontSize,
            };
          }
        }
        return { sheets, pages };
      });
    });
    tail = result.catch(() => undefined); // 调用者接收错误，后续批仍能重新创建窗口。
    try {
      return await Promise.race([result, cancelled.promise]);
    } finally {
      combined.removeEventListener("abort", cancelQueued);
    }
  };
  return Object.assign(host, {
    dispose: async () => {
      lifetime.abort();
      await tail;
      browserSession?.protocol.unhandle("http");
      browserSession?.webRequest.onBeforeRequest(null);
      await browserSession?.clearStorageData();
    },
  });
}
