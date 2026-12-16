import { Type } from "typebox";
import { Check } from "typebox/value";
import {
  AGENT_IMAGE_INPUT_MAX_BYTES,
  AGENT_IMAGE_MAX_BYTES,
  AGENT_IMAGE_MAX_COUNT,
  AGENT_IMAGE_MAX_EDGE,
  AGENT_IMAGE_MAX_PIXELS,
  type AgentImage,
} from "../../../shared/agent-image";
import type { AgentWorkspaceRequestChannel } from "../workspace/runtime/request-channel";

/** 父进程在读取图片文件前校验完整图片请求。 */
export const WORKSPACE_IMAGE_REQUEST_SCHEMA = Type.Object(
  {
    kind: Type.Literal("emit_image"),
    path: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

/** 向模型声明工作区看图接口。 */
export function describe_emit_image(): string {
  const input_mib = AGENT_IMAGE_INPUT_MAX_BYTES / (1024 * 1024);
  const max_kib = AGENT_IMAGE_MAX_BYTES / 1024;
  const max_megapixels = AGENT_IMAGE_MAX_PIXELS / 1_000_000;
  return [
    "/**",
    ` * 输出本机图片给模型查看（支持 PNG、JPEG、WebP、BMP、AVIF、GIF），\`path\` 为绝对路径或工作区相对路径。`,
    ` * 单次 \`workspace_run\` 最多 ${AGENT_IMAGE_MAX_COUNT} 张（超出须另起调用）；单图输入不超过 ${input_mib} MiB、${max_megapixels}M 像素。`,
    ` * 输出按需等比缩至长边 ≤ ${AGENT_IMAGE_MAX_EDGE} px（不放大）且体积 ≤ ${max_kib} KiB，实际尺寸见回执 \`images\`。`,
    " */",
    "emitImage(path: string): Promise<void>;",
  ].join("\n");
}

/** 只借用请求通道，执行状态由父进程持有。 */
export function bind_emit_image(channel: Pick<AgentWorkspaceRequestChannel, "call">) {
  return async (path: string): Promise<void> => {
    await channel.call({ kind: "emit_image", path });
  };
}

/** 每次程序独立持有输出状态，工作区端口负责文件读取和图片转换。 */
export function create_image_output(
  prepare: (path: string, signal: AbortSignal) => Promise<AgentImage>,
) {
  // 槽位按请求到达顺序分配，异步转换完成顺序不能改变模型看到的图片顺序。
  const output_images = new Set<{ path: string; image: AgentImage | null }>();
  /** 预留调用顺序和名额，失败时释放槽位供本次程序重试。 */
  const emitImage = async (image_path: string, image_signal: AbortSignal) => {
    image_signal.throwIfAborted();
    if (output_images.size >= AGENT_IMAGE_MAX_COUNT)
      throw new Error(
        `Cannot emit ${JSON.stringify(image_path)}: this program accepts at most ${AGENT_IMAGE_MAX_COUNT} images. Emit remaining images in subsequent workspace_run calls.`,
      );
    const entry = { path: image_path, image: null as AgentImage | null };
    output_images.add(entry);
    try {
      const image = await prepare(image_path, image_signal);
      image_signal.throwIfAborted();
      entry.image = image;
    } finally {
      // 失败或取消释放预留槽位，脚本捕获错误后仍可继续输出。
      if (entry.image === null) output_images.delete(entry);
    }
  };
  return {
    emitImage,
    /** 读取已完成输出，跳过尚未结算的预留槽位。 */
    read: () =>
      [...output_images.values()].flatMap(({ path, image }) =>
        image === null ? [] : [{ path, image }],
      ),
  };
}

/** 父进程在图片工具入口校验完整请求，再读取图片文件。 */
export async function execute_image_request(
  request: unknown,
  signal: AbortSignal,
  emit: ReturnType<typeof create_image_output>["emitImage"] | undefined,
) {
  if (!Check(WORKSPACE_IMAGE_REQUEST_SCHEMA, request) || !emit)
    throw new Error("Invalid workspace image request.");
  await emit(request.path, signal);
  return null;
}

/** 模型回执仅投影元数据，图片字节通过独立内容块交付。 */
export function summarize_images(images: readonly { path: string; image: AgentImage }[]) {
  return images.map(({ path, image }) => ({
    path,
    mime_type: image.mimeType,
    width: image.width,
    height: image.height,
  }));
}
