import { BrowserWindow, session, type Session } from "electron";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { PDFHost } from "../shared/pdf";
import { default_native_fs } from "./native-fs";
import { create_reusable_window_runner } from "./window-task";

// 打印声明复用界面字体文件，字重与等宽字体缩放决定 PDF 排版。
const PRINT_FONTS = [
  ["LGBaseFont", "LGBaseFont-Regular.ttf", "400", ""],
  ["LGBaseFont", "LGBaseFont-Bold.ttf", "500 700", ""],
  ["LGMono", "MonaspaceNeon.ttf", "400 700", "size-adjust:90%;"],
] as const;

const PRINT_FONT_FILES = new Set<string>(PRINT_FONTS.map(([, file]) => file)); // 允许协议路由按需读取的字体白名单
const PRINT_FONT_STYLES = PRINT_FONTS.map(
  ([family, file, weight, extra]) =>
    `@font-face{font-family:"${family}";src:url(/fonts/${file}) format("truetype");font-weight:${weight};font-style:normal;${extra}}`,
).join("\n"); // 通过隔离协议按需加载并缓存 TTF，避免重复读盘或常驻 Base64 字符串

const INTERNAL_ORIGIN = "http://pdf-print.internal"; // 隔离会话独占虚拟源
const INTERNAL_DOCUMENT_URL = `${INTERNAL_ORIGIN}/`; // 隔离打印文档入口地址
const PDF_HOST_TIMEOUT_MS = 120_000; // 单次 PDF 打印超时上限
const PRINT_CSP =
  "default-src 'none'; img-src data:; font-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"; // 禁用脚本与外网，仅放行内嵌图片与随附字体

/** 懒创建并常驻复用单个隐藏打印窗口；取消、异常或关闭时销毁窗口确认原生收尾。 */
export function create_pdf_host(resources: {
  fontsDirectory: string; // GUI 注入开发或发行资源中的共享字体目录。
}): PDFHost & { dispose: () => Promise<void> } {
  let current_document: string | null = null; // 仅在当前独占打印任务期间持有文档 HTML。
  let browser_session: Session | null = null; // GUI 组合根早于 app.ready，首次打印才创建原生资源。
  const cached_fonts = new Map<string, Buffer>(); // 按需缓存实际请求的打印字体，关闭宿主时统一释放。

  /** 按需创建仅放行隔离打印文档与随附字体的 Chromium 会话。 */
  const ensure_session = (): Session => {
    if (browser_session) return browser_session;
    browser_session = session.fromPartition(`pdf-print-${randomUUID()}`, { cache: false });
    browser_session.protocol.handle("http", (request) => {
      const url = new URL(request.url);
      if (url.origin !== INTERNAL_ORIGIN) return new Response(null, { status: 403 });
      if (url.pathname === "/") {
        if (current_document === null) return new Response(null, { status: 404 });
        return new Response(current_document, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      if (url.pathname.startsWith("/fonts/")) {
        const file = url.pathname.slice("/fonts/".length);
        if (!PRINT_FONT_FILES.has(file)) return new Response(null, { status: 403 });
        let bytes = cached_fonts.get(file);
        if (bytes === undefined) {
          bytes = default_native_fs.read_file(path.join(resources.fontsDirectory, file));
          cached_fonts.set(file, bytes);
        }
        return new Response(new Uint8Array(bytes), {
          headers: {
            "content-type": "font/ttf",
            "cache-control": "public, max-age=31536000, immutable",
          },
        });
      }
      return new Response(null, { status: 403 });
    });
    browser_session.webRequest.onBeforeRequest((details, callback) =>
      callback({
        cancel: !details.url.startsWith(INTERNAL_DOCUMENT_URL) && !details.url.startsWith("data:"),
      }),
    );
    browser_session.setPermissionRequestHandler((_contents, _permission, callback) =>
      callback(false),
    );
    return browser_session;
  };

  const runner = create_reusable_window_runner({
    timeoutMs: PDF_HOST_TIMEOUT_MS,
    create: () => {
      const window = new BrowserWindow({
        show: false,
        webPreferences: {
          session: ensure_session(),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event, url) => {
        if (url !== INTERNAL_DOCUMENT_URL) event.preventDefault();
      });
      return window;
    },
    onDispose: async () => {
      current_document = null;
      cached_fonts.clear();
      browser_session?.protocol.unhandle("http");
      browser_session?.webRequest.onBeforeRequest(null);
      await browser_session?.clearStorageData();
      browser_session = null;
    },
  });

  const host: PDFHost = (operation, signal) =>
    runner.run(signal, async (window, step) => {
      // CSP 与共享字体声明在调用方内容前生效，页面不能执行脚本或请求外部资源。
      current_document = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PRINT_CSP}"><style>${PRINT_FONT_STYLES}</style>${operation.html}`;
      try {
        await step("load", () => window.loadURL(INTERNAL_DOCUMENT_URL));
        await step("assets", () =>
          window.webContents.executeJavaScript(
            "Promise.all([document.fonts.ready, ...Array.from(document.images, image => image.decode())]).then(() => undefined)",
          ),
        );
        // 按已加载字体测量图注及紧邻标题，整组预留空间。长图注允许在前三行之后自然分页。
        await step("layout", () =>
          window.webContents.executeJavaScript(`(() => {
          for (const figure of document.querySelectorAll('.pdf-document figure')) {
            const img = figure.querySelector('img');
            if (!img) continue;
            const caption = figure.querySelector('figcaption');
            const imageStyle = getComputedStyle(img);
            const figureStyle = getComputedStyle(figure);
            const height = parseFloat(imageStyle.maxHeight);
            if (!Number.isFinite(height)) continue;
            const captionStyle = caption && getComputedStyle(caption);
            const captionHeight = caption ? Math.min(caption.getBoundingClientRect().height, parseFloat(captionStyle.lineHeight) * 3) + parseFloat(captionStyle.marginTop) : 0;
            let headingHeight = 0;
            for (let heading = figure.previousElementSibling; heading?.matches('h1,h2,h3,h4,h5,h6'); heading = heading.previousElementSibling) {
              const style = getComputedStyle(heading);
              headingHeight += heading.getBoundingClientRect().height + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
            }
            img.style.maxHeight = Math.max(1, height - headingHeight - captionHeight - parseFloat(figureStyle.marginTop) - parseFloat(figureStyle.marginBottom)) + 'px';
          }
        })()`),
        );
        const bytes = await step("print", () =>
          window.webContents.printToPDF({
            printBackground: true,
            preferCSSPageSize: true,
          }),
        );
        // 清空上一份打印文档 DOM 与内联大图，保留同源热窗口供下次复用。
        await step("clear", () =>
          window.webContents.executeJavaScript("document.body.replaceChildren(); true;"),
        );
        return new Uint8Array(bytes);
      } finally {
        current_document = null;
      }
    });

  return Object.assign(host, { dispose: () => runner.dispose() });
}
