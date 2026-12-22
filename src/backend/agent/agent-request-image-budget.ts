import type { Api, Context, ImageContent, Message, Model } from "@earendil-works/pi-ai";
import { read_json_record, read_json_string } from "../../domain/json";
import type { AgentModelRequestInfo } from "./agent-runtime-log";

/** 请求体与图片张数的双维度发送预算。 */
export type AgentRequestImageLimit = Readonly<{
  max_bytes: number; // 单次请求体估算字节上限
  max_images: number; // 单次请求允许携带的最大图片张数
}>;
const REQUEST_BUDGET_RATIO = 30 / 32; // 为协议封装预留空间
export const DEFAULT_REQUEST_IMAGE_LIMIT: AgentRequestImageLimit = Object.freeze({
  max_bytes: 32 * 1024 * 1024 * REQUEST_BUDGET_RATIO, // 默认按 32 MiB 网关上限估算
  max_images: 40, // 对齐每批 10 张的 4 倍：稳态 20~40 张，兼顾上下文窗口与缓存命中
});

const JSON_BYTE_LENGTH_CACHE = new WeakMap<object, number>(); // 历史消息与工具声明按 SDK 快照复用

/** 每轮采用当前目录与已探明路由限制中更严的一项，切换分支也不放宽。 */
export function resolve_request_image_limit(
  model: Pick<Model<Api>, "inputLimits">,
  limit = DEFAULT_REQUEST_IMAGE_LIMIT,
): AgentRequestImageLimit {
  const maximum = model.inputLimits?.maxRequestBytes;
  if (maximum === undefined) return limit;
  const max_bytes = Math.floor(maximum * REQUEST_BUDGET_RATIO);
  return max_bytes < limit.max_bytes ? { ...limit, max_bytes } : limit;
}

/** SDK 的历史快照可跨轮复用，可变请求则按本轮内容计量。 */
function cached_json_byte_length(value: object): number {
  const cached = JSON_BYTE_LENGTH_CACHE.get(value);
  if (cached !== undefined) return cached;
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (Object.isFrozen(value)) JSON_BYTE_LENGTH_CACHE.set(value, bytes);
  return bytes;
}

const IMAGE_OVERHEAD = 128; // Base64 之外的供应商图片块封装估值（字节）
const TEXT_OVERHEAD = 32; // 单条文本块的 JSON 封装估值（字节）
const MESSAGE_OVERHEAD = 64; // 单条消息外壳的 JSON 封装估值（字节）
const RETAIN_RATIO = 0.5; // 超限时从高水位回撤到的低水位留存比例
const RETRY_RATIO = 0.75; // 自适应收紧时的折减比例
const MISTRAL_IMAGE_LIMIT = "3051"; // Mistral 图片张数超限错误码
const VERCEL_GATEWAY_PROVIDER = "vercel-ai-gateway"; // Vercel 官方网关供应商标识
const VERCEL_GATEWAY_HOST = "ai-gateway.vercel.sh"; // Vercel 官方网关主机名

// 覆盖代理改写为 HTTP 400 后的请求体超限，避免落入 `pi-ai` 误触全文摘要。
const REQUEST_BODY_TOO_LARGE =
  /(?<![a-z0-9_])request_too_large(?![a-z0-9_])|decoded body exceeds \d+ bytes|payload too large|request entity too large/i;
// 匹配明确的图片张数上限数值，两端均排除单图尺寸、像素与字节体积错误。
const IMAGE_COUNT_LIMIT_VALUE =
  /(?:at most|up to|no more than|more than|max(?:imum)?(?: allowed| number)?(?: is| of)?|limit(?: of)?)\s+(\d+)\s+(?:images|image\s+blocks?|image\b(?!\s*(?:size|width|height|dimension|pixel|byte)))|\bimages\b[^.\n]{0,40}\b(?:max(?:imum)?|limit)(?: allowed)?(?:\s+(?:is|of)|:)?\s+(\d+)\b(?!\s*(?:[kmgt]?i?b|bytes?|px|pixels?)\b)/i;
// 匹配未附带具体上限数值的通用多图张数超限文案。
const IMAGE_COUNT_LIMIT_GENERIC =
  /\btoo many images\b|\bimage (?:count|limit) exceeded\b|\bexceed(?:s|ed)? (?:the )?(?:max(?:imum)? )?(?:allowed )?(?:number of )?images\b/i;

/** 单次发送投影结果：含裁剪或转码后的请求上下文及统计指标。 */
type Projection = Readonly<{
  context: Context; // 供本次发送的上下文副本（未改动时复用原引用）
  sent_images: number; // 本次实际保留并发送的图片张数
  omitted: number; // 从历史开头累计省略的图片张数
  estimated_bytes: number; // 本次发送请求体的估算字节数
}>;

/** 准备图片请求投影的可选参数。 */
type PrepareRequestImagesOptions = Readonly<{
  floor?: number; // 同分支内已确认的最低省略张数下界，防止旧图复活打穿前缀缓存
  jpeg?: Readonly<{
    limit: AgentRequestImageLimit; // 转码前预筛使用的当前预算，避免转换注定被省略的旧图
    convert: (image: Readonly<ImageContent>) => Promise<string>; // 将单张非 JPEG 原图转为 Base64 JPEG
  }>;
}>;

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
  options?: PrepareRequestImagesOptions,
) {
  const images: {
    part: ImageContent;
    message_index: number;
    bytes: number;
    notice_delta: number;
  }[] = []; // 按历史顺序扁平记录所有用户与工具图片及其字节开销
  let protect_from = 0; // 最后一条含图消息的首图下标，滞回留白不得撤进本轮新图
  for (const [message_index, message] of context.messages.entries()) {
    if (
      (message.role !== "user" && message.role !== "toolResult") ||
      typeof message.content === "string"
    )
      continue;
    let count = 0;
    let notice_bytes = 0;
    for (const part of message.content) {
      if (part.type !== "image") continue;
      if (count === 0) protect_from = images.length;
      // 第一张撤图要扣除新增占位的开销，后续只需更新计数。
      count++;
      const next_notice_bytes = Buffer.byteLength(notice(count)) + TEXT_OVERHEAD;
      images.push({
        part,
        message_index,
        bytes: part.data.length + IMAGE_OVERHEAD,
        notice_delta: next_notice_bytes - notice_bytes,
      });
      notice_bytes = next_notice_bytes;
    }
  }
  if (!images.length) return null;

  // 不序列化图片或仅供界面使用的工具详情。系统消息也可能携带提示词和工具声明。
  let non_image_bytes = Buffer.byteLength(context.systemPrompt ?? "");
  if (context.tools) non_image_bytes += cached_json_byte_length(context.tools);
  for (const message of context.messages) {
    if (message.role === "assistant" || message.role === "system") {
      non_image_bytes += cached_json_byte_length(message);
      continue;
    }
    non_image_bytes += MESSAGE_OVERHEAD;
    if (message.role === "toolResult")
      non_image_bytes +=
        Buffer.byteLength(message.toolName) + Buffer.byteLength(message.toolCallId);
    if (typeof message.content === "string") non_image_bytes += Buffer.byteLength(message.content);
    else
      for (const part of message.content)
        if (part.type === "text") non_image_bytes += Buffer.byteLength(part.text) + TEXT_OVERHEAD;
  }

  const replacements = new Map<ImageContent, ImageContent>(); // 网关按需转码后的 JPEG 替换映射
  let min_cut = Math.min(Math.max(0, options?.floor ?? 0), images.length); // 单调省略下界，阻止旧图复活

  /** 跳过已撤下界后，仅在超限时回撤到可用空间一半，并对齐旧消息尾且不误吞最新含图消息。 */
  function select(limit: AgentRequestImageLimit) {
    let fixed_bytes = non_image_bytes; // 文本、工具声明与已撤旧图占位构成的不可回收字节
    for (let i = 0; i < min_cut; i++) fixed_bytes += images[i]!.notice_delta;
    let bytes = fixed_bytes;
    for (let i = min_cut; i < images.length; i++) bytes += images[i]!.bytes;

    if (images.length - min_cut <= limit.max_images && bytes <= limit.max_bytes)
      return { cut: min_cut, bytes };

    const target_images = Math.max(1, Math.floor(limit.max_images * RETAIN_RATIO)); // 滞回目标留存张数
    const target_bytes =
      fixed_bytes + Math.floor(Math.max(0, limit.max_bytes - fixed_bytes) * RETAIN_RATIO); // 滞回目标留存字节

    let cut = min_cut;
    while (cut < images.length) {
      const remaining = images.length - cut;
      if (remaining <= limit.max_images && bytes <= limit.max_bytes) {
        // 已满足上限时，绝不为了滞回缓冲撤进最新含图消息。
        if (cut >= protect_from) break;
        // 未超限时已在循环前返回，此处必然至少撤过一张（`cut >= 1`）。
        const at_message_boundary = images[cut - 1]!.message_index !== images[cut]!.message_index;
        if (remaining <= target_images && bytes <= target_bytes && at_message_boundary) break;
      }
      const image = images[cut]!;
      bytes -= image.bytes - image.notice_delta;
      cut++;
    }
    // 即使撤光图片仍超限，也要给原有的纯文本恢复流程一次机会。
    return { cut, bytes };
  }

  if (options?.jpeg) {
    // 跳过已撤旧图再转码；转小不复活旧图，转大由后续投影以当前下界继续撤图。
    min_cut = select(options.jpeg.limit).cut;
    for (const image of images.slice(min_cut)) {
      const { part } = image;
      if (part.mimeType === "image/jpeg") continue;
      const data = await options.jpeg.convert(part);
      replacements.set(part, { type: "image", mimeType: "image/jpeg", data });
      image.bytes = data.length + IMAGE_OVERHEAD;
    }
  }

  /** 按给定预算生成发送副本，原地降限重试可反复调用并复用已转码结果。 */
  return function project(limit: AgentRequestImageLimit): Projection {
    const { cut, bytes: estimated_bytes } = select(limit);
    return {
      context: cut || replacements.size ? project_context(context, cut, replacements) : context,
      sent_images: images.length - cut,
      omitted: cut,
      estimated_bytes,
    };
  };
}

/** 识别明确的多图张数超限并计算收紧后的张数上限；非此类错误或 0 上限返回 `null`。 */
function narrow_image_count_limit(api: Api, sent_images: number, error: string): number | null {
  const fallback = Math.max(1, Math.floor(sent_images * RETRY_RATIO)); // 无有效显式上限时的折减目标
  const matched = IMAGE_COUNT_LIMIT_VALUE.exec(error);
  if (matched) {
    const maximum = Number(matched[1] ?? matched[2]);
    if (maximum === 0) return null; // 明确拒绝图片时不盲目撤图重试
    return maximum < sent_images ? maximum : fallback;
  }
  if (IMAGE_COUNT_LIMIT_GENERIC.test(error)) return fallback;
  if (api !== "mistral-conversations") return null;

  // pi-ai 在 JSON 错误体前附加状态码，网关也可能返回纯文本或被截断的正文。
  const start = error.indexOf("{");
  if (start < 0) return null;
  try {
    const body = read_json_record(JSON.parse(error.slice(start)));
    return read_json_string(body.code) === MISTRAL_IMAGE_LIMIT ? fallback : null;
  } catch {
    return null; // 无法确认错误码时透传原错误
  }
}

/** 只接受明确的请求体或图片张数超限，其余错误沿用 SDK 恢复流程。 */
export function narrow_request_image_limit(
  limit: AgentRequestImageLimit,
  projection: Pick<Projection, "sent_images" | "estimated_bytes">,
  api: Api,
  info: Pick<AgentModelRequestInfo, "http_status" | "request_bytes">,
  error = "",
): AgentRequestImageLimit | null {
  const { sent_images, estimated_bytes } = projection;
  if (!sent_images) return null;
  if (info.http_status === 413 || REQUEST_BODY_TOO_LARGE.test(error)) {
    // 实测载荷可能大于估算值，按较小值收紧才能让下一次投影继续撤图。
    const rejected = Math.min(info.request_bytes || estimated_bytes, estimated_bytes);
    return { ...limit, max_bytes: Math.floor(rejected * RETRY_RATIO) };
  }
  if (info.http_status !== 400 || sent_images === 1) return null;

  const max_images = narrow_image_count_limit(api, sent_images, error);
  return max_images === null ? null : { ...limit, max_images };
}
