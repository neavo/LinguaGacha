import { BrowserWindow, session, type Session } from "electron";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { PDFHost } from "../shared/pdf";
import { default_native_fs } from "./native-fs";
import { run_window_task } from "./window-task";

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
).join("\n"); // 通过隔离协议按需加载 TTF，避免主进程常驻 Base64 字符串

const INTERNAL_ORIGIN = "http://pdf-print.internal"; // 隔离会话独占虚拟源
const PDF_HOST_TIMEOUT_MS = 120_000;
const PRINT_CSP =
  "default-src 'none'; img-src data:; font-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

/** Electron 只拥有 HTML 打印。任务串行且独占窗口，回收完成后才释放队列。 */
export function create_pdf_host(resources: {
  fontsDirectory: string; // GUI 注入开发或发行资源中的共享字体目录。
}): PDFHost & { dispose: () => Promise<void> } {
  let current_document: string | null = null; // 仅在当前独占打印任务期间持有文档 HTML。
  let tail: Promise<unknown> = Promise.resolve(); // 前一任务回收后才能创建下一窗口
  const lifetime = new AbortController(); // 关闭宿主时取消活动及排队任务
  let browser_session: Session | null = null; // GUI 组合根早于 app.ready，首次打印才创建原生资源。
  /** 串行执行打印，排队取消在取得窗口前完成。 */
  const host: PDFHost = async (operation, signal) => {
    const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    combined.throwIfAborted();
    // 排队取消立即返回。开始执行后由窗口任务确认回收。
    const cancelled = Promise.withResolvers<never>();
    const cancel_queued = () => cancelled.reject(combined.reason); // 开始执行时移交取消责任
    combined.addEventListener("abort", cancel_queued, { once: true });
    const result = tail.then(async () => {
      combined.removeEventListener("abort", cancel_queued);
      combined.throwIfAborted();
      if (!browser_session) {
        browser_session = session.fromPartition(`pdf-print-${randomUUID()}`, { cache: false });
        browser_session.protocol.handle("http", (request) => {
          const url = new URL(request.url);
          if (url.origin !== INTERNAL_ORIGIN) return new Response(null, { status: 403 });
          if (url.pathname === "/") {
            if (current_document === null) return new Response(null, { status: 404 });
            return new Response(current_document, {
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
          if (url.pathname.startsWith("/fonts/")) {
            const file = url.pathname.slice("/fonts/".length);
            if (!PRINT_FONT_FILES.has(file)) return new Response(null, { status: 403 });
            const bytes = default_native_fs.read_file(path.join(resources.fontsDirectory, file));
            return new Response(new Uint8Array(bytes), {
              headers: { "content-type": "font/ttf" },
            });
          }
          return new Response(null, { status: 403 });
        });
        browser_session.webRequest.onBeforeRequest((details, callback) =>
          callback({
            cancel:
              !details.url.startsWith(`${INTERNAL_ORIGIN}/`) && !details.url.startsWith("data:"),
          }),
        );
        browser_session.setPermissionRequestHandler((_contents, _permission, callback) =>
          callback(false),
        );
      }
      const current = new BrowserWindow({
        show: false,
        webPreferences: {
          session: browser_session,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      current.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      current.webContents.on("will-navigate", (event) => event.preventDefault());
      // CSP 与共享字体声明在调用方内容前生效，页面不能执行脚本或请求外部资源。
      current_document = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PRINT_CSP}"><style>${PRINT_FONT_STYLES}</style>${operation.html}`;
      try {
        return await run_window_task(current, combined, PDF_HOST_TIMEOUT_MS, async (step) => {
          await step("load", () => current.loadURL(`${INTERNAL_ORIGIN}/`));
          await step("assets", () =>
            current.webContents.executeJavaScript(
              "Promise.all([document.fonts.ready, ...Array.from(document.images, image => image.decode())]).then(() => undefined)",
            ),
          );
          // 按已加载字体测量图注及紧邻标题，整组预留空间。长图注允许在前三行之后自然分页。
          await step("layout", () =>
            current.webContents.executeJavaScript(`(() => {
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
            current.webContents.printToPDF({
              printBackground: true,
              preferCSSPageSize: true,
            }),
          );
          return new Uint8Array(bytes);
        });
      } finally {
        current_document = null;
      }
    });
    tail = result.catch(() => undefined); // 错误已通过 result 返回，后续打印仍可重新创建窗口。
    try {
      return await Promise.race([result, cancelled.promise]);
    } finally {
      combined.removeEventListener("abort", cancel_queued);
    }
  };
  return Object.assign(host, {
    /** 先取消活动任务并排空队列，再释放会话持有的资源。 */
    dispose: async () => {
      lifetime.abort();
      await tail;
      browser_session?.protocol.unhandle("http");
      browser_session?.webRequest.onBeforeRequest(null);
      await browser_session?.clearStorageData();
    },
  });
}
