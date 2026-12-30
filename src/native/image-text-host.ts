import { randomUUID } from "node:crypto";
import path from "node:path";
import { BrowserWindow, nativeImage, session, type Session } from "electron";
import IMAGE_TEXT_RENDERER_SCRIPT from "virtual:image-text-renderer";
import { default_native_fs as fs } from "./native-fs";
import { create_reusable_window_runner } from "./window-task";
import type { ImageTextBatchPlan } from "./image-text-renderer";
import {
  IMAGE_TEXT_RULES,
  type ImageTextBatchResult,
  type ImageTextFontInfo,
  type ImageTextHost,
  type ImageTextHostOperation,
  type ImageTextListFontsOperation,
  type ImageTextPaint,
  type ImageTextRenderOperation,
} from "../shared/image-text";

// 隔离会话独占 HTTPS 虚拟源：零拷贝提供内置双字重字体与脚本，同时满足 `queryLocalFonts` 安全上下文。
const INTERNAL_ORIGIN = "https://image-text.internal";
const CSP =
  "default-src 'none'; script-src 'self'; font-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"; // 仅允许加载内部源脚本与字体
const BUILTIN_FONTS: Readonly<Record<string, string>> = {
  "/font-regular.ttf": IMAGE_TEXT_RULES.fontFile,
  "/font-bold.ttf": IMAGE_TEXT_RULES.boldFontFile,
}; // 内部虚拟路由到随包内置字体文件名的映射。
// 渲染壳页面：同时注册内置常规/粗体双字重并加载同源打包渲染脚本。
const SHELL_HTML = [
  "<!doctype html>",
  '<meta charset="utf-8">',
  `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
  "<style>",
  "@font-face{font-family:ImageText;src:url(/font-regular.ttf) format('truetype');font-weight:100 500;font-style:normal}",
  "@font-face{font-family:ImageText;src:url(/font-bold.ttf) format('truetype');font-weight:600 900;font-style:normal}",
  "html,body{margin:0;background:transparent}body{overflow:hidden}",
  "</style>",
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

/** 懒创建并常驻复用单个离屏透明绘字窗口；取消、异常或关闭时销毁窗口确认原生收尾。 */
export function create_image_text_host(resources: {
  fontsDirectory: string;
}): ImageTextHost & { dispose: () => Promise<void> } {
  const cachedFonts = new Map<string, Buffer>(); // 首次绘字时按需缓存随附常规/粗体字体，dispose 时统一释放
  let browserSession: Session | undefined; // 首次绘字时懒创建独立隔离会话

  /** 按需创建并配置仅服务内部虚拟源的隔离 Chromium 会话。 */
  const ensure_session = (): Session => {
    if (browserSession) return browserSession;
    browserSession = session.fromPartition(`image-text-${randomUUID()}`, { cache: false });
    browserSession.protocol.handle("https", (request) => {
      const url = new URL(request.url);
      if (url.origin !== INTERNAL_ORIGIN) return new Response(null, { status: 403 });
      if (url.pathname === "/") {
        return new Response(SHELL_HTML, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      const fontFile = BUILTIN_FONTS[url.pathname];
      if (fontFile) {
        let bytes = cachedFonts.get(fontFile);
        if (!bytes) {
          bytes = fs.read_file(path.join(resources.fontsDirectory, fontFile));
          cachedFonts.set(fontFile, bytes);
        }
        return new Response(new Uint8Array(bytes), {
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
    // 仅允许当前独立隔离会话读取本机已安装字体清单，拒绝其余一切权限。
    browserSession.setPermissionRequestHandler((_contents, permission, callback) =>
      callback(permission === "local-fonts"),
    );
    browserSession.setPermissionCheckHandler(
      (_contents, permission) => permission === "local-fonts",
    );
    return browserSession;
  };

  const runner = create_reusable_window_runner({
    timeoutMs: IMAGE_TEXT_RULES.batchTimeoutMs,
    create: () => {
      const window = new BrowserWindow({
        show: false,
        transparent: true,
        backgroundColor: "#00000000",
        webPreferences: {
          session: ensure_session(),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          offscreen: true,
          backgroundThrottling: false,
        },
      });
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event) => event.preventDefault());
      return window;
    },
    setup: async (window, step) => {
      await step("load", () => window.loadURL(`${INTERNAL_ORIGIN}/`));
      const debuggerPort = window.webContents.debugger;
      debuggerPort.attach("1.3");
      await step("transparent", () =>
        debuggerPort.sendCommand("Emulation.setDefaultBackgroundColorOverride", {
          color: { r: 0, g: 0, b: 0, a: 0 },
        }),
      );
    },
    onDispose: async () => {
      cachedFonts.clear();
      browserSession?.protocol.unhandle("https");
      browserSession?.webRequest.onBeforeRequest(null);
      await browserSession?.clearStorageData();
      browserSession = undefined;
    },
  });

  /** 串行调度常驻绘字窗口执行本机字体查询或批量排版截图。 */
  async function host(
    operation: ImageTextRenderOperation,
    signal?: AbortSignal,
  ): Promise<ImageTextBatchResult>;
  async function host(
    operation: ImageTextListFontsOperation,
    signal?: AbortSignal,
  ): Promise<ImageTextFontInfo[]>;
  async function host(
    operation: ImageTextHostOperation,
    signal?: AbortSignal,
  ): Promise<ImageTextBatchResult | ImageTextFontInfo[]>;
  async function host(
    operation: ImageTextHostOperation,
    signal?: AbortSignal,
  ): Promise<ImageTextBatchResult | ImageTextFontInfo[]> {
    if (runner.disposed) throw new Error("Image text host disposed.");
    signal?.throwIfAborted();
    if (operation.kind === "list_image_text_fonts") {
      return runner.run(signal, async (window, step) => {
        return (await step("list_fonts", () =>
          window.webContents.executeJavaScript("ImageTextRenderer.list_local_fonts()", true),
        )) as ImageTextFontInfo[];
      });
    }
    if (operation.pages.length === 0) return { sheets: [], pages: [] };
    return runner.run(signal, async (window, step) => {
      const debuggerPort = window.webContents.debugger;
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
      await step("clear", () =>
        window.webContents.executeJavaScript("ImageTextRenderer.clear_batch(); true;"),
      );
      return { sheets, pages };
    });
  }

  return Object.assign(host, { dispose: () => runner.dispose() });
}
