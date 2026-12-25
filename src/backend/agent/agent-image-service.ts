import { createHash } from "node:crypto";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  AGENT_IMAGE_INPUT_MAX_BYTES,
  AGENT_IMAGE_MAX_BYTES,
  AGENT_IMAGE_MAX_EDGE,
  type AgentImage,
  type AgentImageHost,
  type AgentImageHostResult,
  type AgentImageMimeType,
} from "../../shared/agent-image";
import { AppError } from "../../shared/error";
import type { SupportedRasterImageMime } from "../../shared/image-formats";
import { wait_for_operation } from "./wait-for-operation";

const IMAGE_CACHE_BYTES = 64 * 1024 * 1024; // 容纳默认 40 张满额重图的 WebP 与 JPEG 双副本，避免网关转码反复淘汰

type CachedImage = AgentImage<AgentImageMimeType>;

/** 用户附图、工具图片和网关发送副本共享应用级图片缓存。 */
export class AgentImageService {
  private readonly cache = new Map<string, CachedImage>(); // 插入顺序就是最近使用顺序
  private readonly content_hashes = new WeakMap<ImageContent, string>(); // 避免每轮重新哈希同一冻结历史原图
  private cache_bytes = 0; // Base64 恒为纯 ASCII，按单字节字符长度累计缓存占用
  private readonly lifetime = new AbortController(); // 应用关闭取消转换，迟到结果不能重新填充缓存
  private readonly pending = new Map<string, Promise<CachedImage>>(); // 同内容同格式消费者共用在途转换

  /** 宿主执行编解码，服务校验结果并管理应用级缓存。 */
  public constructor(private readonly host: AgentImageHost) {}

  /** 将用户附图和工具图片转为写入模型历史的 WebP（合规 WebP 原字节透传）。 */
  public prepare(input: Uint8Array, signal?: AbortSignal): Promise<AgentImage> {
    return this.prepare_as(input, "image/webp", signal);
  }

  /** 按目标格式准备消息中的图片发送副本（合规原字节透传，其余按统一上限缩图转码），原图仍由会话持有。 */
  public prepare_content<Mime extends AgentImageMimeType>(
    image: Readonly<ImageContent>,
    outputMimeType: Mime,
    signal?: AbortSignal,
  ): Promise<AgentImage<Mime>> {
    return this.prepare_as(image, outputMimeType, signal);
  }

  /** 两种格式共享缓存和在途任务。取消只结束当前调用者的等待。 */
  private async prepare_as<Mime extends AgentImageMimeType>(
    input: Uint8Array | Readonly<ImageContent>,
    outputMimeType: Mime,
    signal?: AbortSignal,
  ): Promise<AgentImage<Mime>> {
    const effective_signal =
      signal === undefined ? this.lifetime.signal : AbortSignal.any([signal, this.lifetime.signal]);
    effective_signal.throwIfAborted();

    // SDK 复用冻结的历史图片。弱索引只存内容摘要，按目标格式拼键避免双格式串用。
    let decoded: Uint8Array | undefined; // 惰性解码后的原图字节缓存，避免命中内存缓存时无谓解码
    const read_bytes = () =>
      input instanceof Uint8Array ? input : (decoded ??= Buffer.from(input.data, "base64"));
    let hash = input instanceof Uint8Array ? undefined : this.content_hashes.get(input); // 原图字节 SHA-256 摘要
    if (hash === undefined) {
      const bytes = read_bytes();
      if (bytes.byteLength === 0 || bytes.byteLength > AGENT_IMAGE_INPUT_MAX_BYTES)
        throw image_error("image_input_too_large");
      hash = createHash("sha256").update(bytes).digest("hex");
      if (!(input instanceof Uint8Array) && Object.isFrozen(input))
        this.content_hashes.set(input, hash);
    }
    const key = `${outputMimeType}:${hash}`; // 缓存与在途去重键，隔离同原图不同目标格式
    const cached = this.cache.get(key) as AgentImage<Mime> | undefined;
    if (cached !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }
    let operation = this.pending.get(key) as Promise<AgentImage<Mime>> | undefined;
    if (operation === undefined) {
      // 弱索引命中但结果已淘汰时重新解码，外部传入的字节则需单独复制。
      const bytes = input instanceof Uint8Array ? Uint8Array.from(input) : read_bytes();
      operation = this.convert(bytes, outputMimeType, key).finally(() => {
        this.pending.delete(key);
      });
      this.pending.set(key, operation);
    }
    return await (signal === undefined
      ? operation
      : wait_for_operation(operation, effective_signal));
  }

  /** 宿主结果通过校验且应用仍在运行时，才写入成功缓存。 */
  private async convert<Mime extends AgentImageMimeType>(
    bytes: Uint8Array,
    outputMimeType: Mime,
    key: string,
  ): Promise<AgentImage<Mime>> {
    const signal = this.lifetime.signal; // 单个消费者取消不能中断共享转换
    const mimeType = read_image_type(bytes);
    if (mimeType === null) throw image_error("unsupported_image");
    let result: AgentImageHostResult;
    try {
      result = await this.host({ kind: "prepare_image", bytes, mimeType, outputMimeType }, signal);
    } catch (cause) {
      signal.throwIfAborted();
      throw image_error("image_processing_failed", cause);
    }
    signal.throwIfAborted();
    if (
      read_image_type(result.bytes) !== outputMimeType ||
      result.bytes.byteLength > AGENT_IMAGE_MAX_BYTES ||
      !Number.isInteger(result.width) ||
      !Number.isInteger(result.height) ||
      result.width < 1 ||
      result.height < 1 ||
      Math.max(result.width, result.height) > AGENT_IMAGE_MAX_EDGE
    )
      throw image_error("invalid_image_result");
    const image: AgentImage<Mime> = Object.freeze({
      data: Buffer.from(result.bytes).toString("base64"),
      mimeType: outputMimeType,
      width: result.width,
      height: result.height,
    });
    this.remember(key, image);
    return image;
  }

  /** 应用关闭时先取消在途转换，再清空缓存。 */
  public clear(): void {
    this.lifetime.abort(new AppError("runtime.cancelled"));
    this.cache.clear();
    this.pending.clear();
    this.cache_bytes = 0;
  }

  /** 登记新输入的结果，超预算时淘汰最早使用的条目。 */
  private remember(key: string, image: CachedImage): void {
    this.cache.set(key, image);
    this.cache_bytes += image.data.length;
    while (this.cache_bytes > IMAGE_CACHE_BYTES) {
      const [oldest_key, oldest_image] = this.cache.entries().next().value!;
      this.cache.delete(oldest_key);
      this.cache_bytes -= oldest_image.data.length;
    }
  }
}

/** 文件头只负责选择允许的解码格式，完整有效性由 Chromium 解码证明。 */
export function read_image_type(bytes: Uint8Array): SupportedRasterImageMime | null {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return "image/png";
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return "image/jpeg";
  if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP")
    return "image/webp";
  if (data.toString("ascii", 0, 2) === "BM") return "image/bmp";
  const signature = data.toString("ascii", 0, 6);
  if (signature === "GIF87a" || signature === "GIF89a") return "image/gif";
  if (data.toString("ascii", 4, 8) === "ftyp") {
    const box_size = Math.min(data.readUInt32BE(0), data.length);
    for (let offset = 8; offset + 4 <= box_size; offset += 4) {
      if (offset !== 12 && ["avif", "avis"].includes(data.toString("ascii", offset, offset + 4)))
        return "image/avif";
    }
  }
  return null;
}

/** 公开原因只携带分类，原始编解码错误留在诊断原因链。 */
function image_error(reason: string, cause?: unknown): AppError {
  return new AppError("request.validation_failed", { cause, public_details: { reason } });
}
