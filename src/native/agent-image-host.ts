import { BrowserWindow } from "electron";
import { create_reusable_window_runner } from "./window-task";
import type { AgentImageHost, AgentImagePolicy } from "../shared/agent-image";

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
        policy: operation.policy,
      };
      const result = (await step("encode", () =>
        window.webContents.executeJavaScript(
          `(${encode_image.toString()})(${JSON.stringify(request)})`,
        ),
      )) as {
        data: string;
        width: number;
        height: number;
        originalWidth: number;
        originalHeight: number;
      };
      return {
        bytes: new Uint8Array(Buffer.from(result.data, "base64")),
        width: result.width,
        height: result.height,
        originalWidth: result.originalWidth,
        originalHeight: result.originalHeight,
      };
    });

  return Object.assign(host, { dispose: () => runner.dispose() });
}

/** 此函数独立序列化到隔离 renderer，所有策略来自后端请求，不能捕获模块变量。 */
async function encode_image(request: { data: string; mimeType: string; policy: AgentImagePolicy }) {
  const { policy } = request;
  const bytes = Uint8Array.fromBase64(request.data);
  const bitmap = await createImageBitmap(new Blob([bytes], { type: request.mimeType }));
  try {
    const original = { originalWidth: bitmap.width, originalHeight: bitmap.height };
    if (bitmap.width * bitmap.height > policy.maxPixels)
      throw new Error("Image exceeds pixel limit.");
    const scale = Math.min(1, policy.maxEdge / bitmap.width, policy.maxEdge / bitmap.height);
    let width = Math.max(1, Math.round(bitmap.width * scale));
    let height = Math.max(1, Math.round(bitmap.height * scale));
    if (request.mimeType === "image/webp" && scale === 1 && bytes.byteLength <= policy.maxBytes)
      return { data: request.data, width, height, ...original };
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("Image canvas unavailable.");
    while (true) {
      canvas.width = width;
      canvas.height = height;
      context.drawImage(bitmap, 0, 0, width, height);
      const url = canvas.toDataURL("image/webp", policy.quality);
      if (!url.startsWith("data:image/webp;base64,")) throw new Error("WebP encoder unavailable.");
      const data = url.slice(url.indexOf(",") + 1);
      // Base64 长度可直接换算字节数，避免为容量检查再次解码整张图片。
      const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
      const decoded_bytes = (data.length * 3) / 4 - padding;
      if (decoded_bytes <= policy.maxBytes) return { data, width, height, ...original };
      if (width === 1 && height === 1) throw new Error("Image exceeds output limit.");
      const shrink = 0.75; // 固定降采样步长，使尺寸持续收敛。
      width = Math.max(1, Math.floor(width * shrink));
      height = Math.max(1, Math.floor(height * shrink));
    }
  } finally {
    bitmap.close();
  }
}
