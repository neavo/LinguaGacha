import { BrowserWindow } from "electron";
import { create_reusable_window_runner } from "./window-task";
import {
  AGENT_IMAGE_MAX_EDGE,
  AGENT_IMAGE_MAX_BYTES,
  AGENT_IMAGE_MAX_PIXELS,
  type AgentImageHost,
} from "../shared/agent-image";

const IMAGE_HOST_TIMEOUT_MS = 30_000; // 单次图片转码超时上限
const SHELL_URL =
  'data:text/html,<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src blob: data:">'; // 无外部访问权限的空白转码壳页

/** 懒创建并常驻复用单个隐藏转码窗口；取消、异常或关闭时销毁窗口确认原生收尾。 */
export function create_agent_image_host(): AgentImageHost & { dispose: () => Promise<void> } {
  const runner = create_reusable_window_runner({
    timeoutMs: IMAGE_HOST_TIMEOUT_MS,
    create: () =>
      new BrowserWindow({
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      }),
    setup: async (window, step) => {
      await step("load", () => window.loadURL(SHELL_URL));
    },
  });

  const host: AgentImageHost = (operation, signal) =>
    runner.run(signal, async (window, step) => {
      const request = {
        data: Buffer.from(operation.bytes).toString("base64"),
        mimeType: operation.mimeType,
        maxEdge: AGENT_IMAGE_MAX_EDGE,
        maxBytes: AGENT_IMAGE_MAX_BYTES,
        maxPixels: AGENT_IMAGE_MAX_PIXELS,
      };
      const result = (await step("encode", () =>
        window.webContents.executeJavaScript(
          `(${encode_image.toString()})(${JSON.stringify(request)})`,
        ),
      )) as Awaited<ReturnType<typeof encode_image>>;
      return {
        bytes: new Uint8Array(Buffer.from(result.data, "base64")),
        width: result.width,
        height: result.height,
      };
    });

  return Object.assign(host, { dispose: () => runner.dispose() });
}

/** 隔离窗口只收到函数字符串和请求，不能引用模块变量。 */
async function encode_image(request: {
  data: string;
  mimeType: string;
  maxEdge: number;
  maxBytes: number;
  maxPixels: number;
}) {
  const qualities = [0.8, 0.75, 0.7, 0.65] as const; // 直接列出各档，避免浮点递减跳过末档
  const resize_factor = 0.95;
  const checker_size = 16; // 与图片技能 QA 预览保持一致的透明图棋盘格单格像素
  const bytes = Uint8Array.fromBase64(request.data);
  const bitmap = await createImageBitmap(new Blob([bytes], { type: request.mimeType }));
  try {
    if (bitmap.width * bitmap.height > request.maxPixels)
      throw new Error("Image exceeds pixel limit.");
    const scale = Math.min(1, request.maxEdge / bitmap.width, request.maxEdge / bitmap.height);
    let width = Math.max(1, Math.round(bitmap.width * scale));
    let height = Math.max(1, Math.round(bitmap.height * scale));
    // JPEG 无透明通道，满足尺寸与体积上限时原字节直通。
    if (request.mimeType === "image/jpeg" && scale === 1 && bytes.byteLength <= request.maxBytes)
      return { data: request.data, width, height };
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("Image canvas unavailable.");

    // JPEG 丢弃透明度。先在同一画布生成棋盘格快照，缩图重设画布后仍能复用。
    canvas.width = canvas.height = checker_size * 2;
    context.fillStyle = "#eeeeee";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#cccccc";
    context.fillRect(checker_size, 0, checker_size, checker_size);
    context.fillRect(0, checker_size, checker_size, checker_size);
    const background = context.createPattern(canvas, "repeat");
    if (!background) throw new Error("Image background unavailable.");

    // 每次从原图采样，避免多次缩放累积失真。
    const draw = () => {
      canvas.width = width;
      canvas.height = height;
      context.fillStyle = background;
      context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0, width, height);
    };
    draw();
    let quality_index = 0;
    while (true) {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", qualities[quality_index]),
      );
      if (blob?.type !== "image/jpeg") throw new Error("JPEG encoder unavailable.");
      if (blob.size <= request.maxBytes)
        return { data: new Uint8Array(await blob.arrayBuffer()).toBase64(), width, height };

      // 降质复用画布，降至末档后才缩图，后续保持末档。
      if (quality_index < qualities.length - 1) {
        quality_index++;
        continue;
      }
      if (width === 1 && height === 1) throw new Error("Image exceeds output limit.");
      width = Math.max(1, Math.floor(width * resize_factor));
      height = Math.max(1, Math.floor(height * resize_factor));
      draw();
    }
  } finally {
    bitmap.close();
  }
}
