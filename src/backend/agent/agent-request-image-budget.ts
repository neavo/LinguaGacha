import type { Api, Context, ImageContent, Message, Model } from "@earendil-works/pi-ai";
import { read_json_record, read_json_string } from "../../domain/json";
import type { AgentModelRequestInfo } from "./agent-runtime-log";

export type AgentRequestImageLimit = Readonly<{ max_bytes: number; max_images: number }>;
export const DEFAULT_REQUEST_IMAGE_LIMIT: AgentRequestImageLimit = Object.freeze({
  max_bytes: 30 * 1024 * 1024, // 为 32 MiB 网关上限预留协议差异。
  max_images: 100,
});

const IMAGE_OVERHEAD = 128; // Base64 之外的供应商封装估值，单位为字节。
const TEXT_OVERHEAD = 32;
const MESSAGE_OVERHEAD = 64;
const BLOCKS = 4; // 每次尽量撤掉整块，减少后续追加图片时的前缀变化。
const RETRY_RATIO = 0.75;
const MISTRAL_IMAGE_LIMIT = "3051";
const VERCEL_GATEWAY_PROVIDER = "vercel-ai-gateway";
const VERCEL_GATEWAY_HOST = "ai-gateway.vercel.sh";

type Projection = Readonly<{ context: Context; sent_images: number; estimated_bytes: number }>;

/** 自定义供应商也能直连官方网关，代理地址则依赖供应商标识。 */
export function requires_jpeg_request_images(
  model: Pick<Model<Api>, "provider" | "baseUrl">,
): boolean {
  return (
    model.provider === VERCEL_GATEWAY_PROVIDER ||
    URL.parse(model.baseUrl)?.hostname === VERCEL_GATEWAY_HOST
  );
}

/** 同一条消息只在第一张被省略的图片处提示一次。 */
function notice(count: number): string {
  return `[Earlier images omitted due to request limits: ${count}]`;
}

/** 省略和替换共用原始消息顺序，每条消息至多插入一次提示。 */
function project_context(
  context: Context,
  remaining: number,
  replacements: ReadonlyMap<ImageContent, ImageContent>,
): Context {
  const messages = context.messages.map((message): Message => {
    if (
      (!remaining && !replacements.size) ||
      message.role === "assistant" ||
      message.role === "system" ||
      typeof message.content === "string"
    )
      return message;
    const first = message.content.findIndex((part) => part.type === "image");
    if (first < 0) return message;
    const before = remaining;
    const content = message.content.flatMap<(typeof message.content)[number]>((part) => {
      if (part.type !== "image") return [part];
      if (!remaining) return [replacements.get(part) ?? part];
      remaining--;
      return [];
    });
    if (before > remaining)
      content.splice(first, 0, { type: "text", text: notice(before - remaining) });
    return { ...message, content };
  });
  return { ...context, messages };
}

/** 一次计量正文和图片，降限重试复用已转码的发送副本。 */
export async function prepare_request_images(
  context: Context,
  jpeg?: {
    limit: AgentRequestImageLimit;
    convert: (bytes: Uint8Array) => Promise<string>;
  },
) {
  const images: { part: ImageContent; bytes: number; notice_delta: number }[] = [];
  let total = 0;
  for (const message of context.messages) {
    if (
      (message.role !== "user" && message.role !== "toolResult") ||
      typeof message.content === "string"
    )
      continue;
    let count = 0;
    let notice_bytes = 0;
    for (const part of message.content) {
      if (part.type !== "image") continue;
      const bytes = part.data.length + IMAGE_OVERHEAD;
      // 第一张撤图要扣除新增占位的开销，后续只需更新计数。
      count++;
      const next_notice_bytes = Buffer.byteLength(notice(count)) + TEXT_OVERHEAD;
      images.push({ part, bytes, notice_delta: next_notice_bytes - notice_bytes });
      notice_bytes = next_notice_bytes;
      total += bytes;
    }
  }
  if (!images.length) return null;

  // 不序列化图片或仅供界面使用的工具详情。系统消息也可能携带提示词和工具声明。
  total += Buffer.byteLength(context.systemPrompt ?? "");
  if (context.tools) total += Buffer.byteLength(JSON.stringify(context.tools));
  for (const message of context.messages) {
    if (message.role === "assistant" || message.role === "system") {
      total += Buffer.byteLength(JSON.stringify(message));
      continue;
    }
    total += MESSAGE_OVERHEAD;
    if (message.role === "toolResult")
      total += Buffer.byteLength(message.toolName) + Buffer.byteLength(message.toolCallId);
    if (typeof message.content === "string") total += Buffer.byteLength(message.content);
    else
      for (const part of message.content)
        if (part.type === "text") total += Buffer.byteLength(part.text) + TEXT_OVERHEAD;
  }

  const replacements = new Map<ImageContent, ImageContent>();
  let min_cut = 0; // JPEG 变小时，不能重新发出首轮已排除的 WebP。
  if (jpeg) {
    min_cut = select(jpeg.limit).cut;
    for (const image of images.slice(min_cut)) {
      const { part } = image;
      if (part.mimeType === "image/jpeg") continue;
      const data = await jpeg.convert(Buffer.from(part.data, "base64"));
      replacements.set(part, { type: "image", mimeType: "image/jpeg", data });
      total += data.length - part.data.length; // 转码只改变 Base64 长度，省略提示的开销不变。
      image.bytes = data.length + IMAGE_OVERHEAD;
    }
  }

  /** 从最旧图片开始对齐到首个满足双限的块尾，最后一块未满时只撤必要的图片。 */
  function select(limit: AgentRequestImageLimit) {
    if (min_cut === 0 && images.length <= limit.max_images && total <= limit.max_bytes)
      return { cut: 0, bytes: total };

    const block_images = Math.floor(limit.max_images / BLOCKS);
    const block_bytes = Math.floor(limit.max_bytes / BLOCKS);
    let bytes = total;
    let count = 0;
    let size = 0;
    let minimum: { cut: number; bytes: number } | undefined;
    for (const [index, image] of images.entries()) {
      bytes -= image.bytes - image.notice_delta;
      size += image.bytes;
      count++;
      const end = index + 1;
      const full = count >= block_images || size >= block_bytes;
      if (end >= min_cut && images.length - end <= limit.max_images && bytes <= limit.max_bytes) {
        if (!minimum || full) minimum = { cut: end, bytes };
        if (full) break;
      }
      if (full) {
        count = 0;
        size = 0;
      }
    }
    // 即使撤光图片仍超限，也要给原有的纯文本恢复流程一次机会。
    return minimum ?? { cut: images.length, bytes };
  }

  return function project(limit: AgentRequestImageLimit): Projection {
    const { cut, bytes: estimated_bytes } = select(limit);
    return {
      context: cut || replacements.size ? project_context(context, cut, replacements) : context,
      sent_images: images.length - cut,
      estimated_bytes,
    };
  };
}

/** 只接受明确的字节超限或 Mistral 的图片张数错误，其余错误沿用 SDK 恢复流程。 */
export function narrow_request_image_limit(
  limit: AgentRequestImageLimit,
  projection: Pick<Projection, "sent_images" | "estimated_bytes">,
  api: Api,
  info: Pick<AgentModelRequestInfo, "http_status" | "request_bytes">,
  error = "",
): AgentRequestImageLimit | null {
  const { sent_images, estimated_bytes } = projection;
  if (!sent_images) return null;
  if (info.http_status === 413 || /decoded body exceeds \d+ bytes/i.test(error)) {
    // 实测载荷可能大于估算值，按较小值收紧才能让下一次投影继续撤图。
    const rejected = Math.min(info.request_bytes || estimated_bytes, estimated_bytes);
    return { ...limit, max_bytes: Math.floor(rejected * RETRY_RATIO) };
  }
  if (api !== "mistral-conversations" || info.http_status !== 400 || sent_images === 1) return null;

  // pi-ai 在 JSON 错误体前附加状态码，网关也可能返回纯文本或被截断的正文。
  const start = error.indexOf("{");
  if (start < 0) return null;
  let body;
  try {
    body = read_json_record(JSON.parse(error.slice(start)));
  } catch {
    return null; // 无法确认错误码时透传原错误。
  }
  if (read_json_string(body.code) !== MISTRAL_IMAGE_LIMIT) return null;
  const maximum = Number(/maximum allowed of (\d+)/i.exec(read_json_string(body.message))?.[1]);
  return {
    ...limit,
    max_images:
      maximum >= 1 && maximum < sent_images ? maximum : Math.floor(sent_images * RETRY_RATIO),
  };
}
