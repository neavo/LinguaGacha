import { createHash } from "node:crypto";
import {
  AGENT_IMAGE_INPUT_MAX_BYTES,
  AGENT_IMAGE_MAX_BYTES,
  AGENT_IMAGE_MAX_EDGE,
  type AgentImage,
  type AgentImageHost,
  type AgentImageHostResult,
} from "../../shared/agent-image";
import { AppError } from "../../shared/error";
import type { SupportedRasterImageMime } from "../../shared/image-formats";
import { wait_for_operation } from "./wait-for-operation";

const IMAGE_CACHE_BYTES = 32 * 1024 * 1024;

/** 用户附图与工作区看图共用的规范图片入口；模型历史持有独立于缓存生命周期的结果。 */
export class AgentImageService {
  private readonly cache = new Map<string, AgentImage>(); // 插入顺序就是最近使用顺序
  private cache_bytes = 0; // 按摘要条目累计 base64 的 UTF-16 内存上界
  private readonly lifetime = new AbortController(); // 应用关闭取消转换，迟到结果不能重新填充缓存
  private readonly pending = new Map<string, Promise<AgentImage>>(); // 同内容消费者共用在途转换

  /** 宿主执行编解码，服务校验结果并管理应用级缓存。 */
  public constructor(private readonly host: AgentImageHost) {}

  /** 按原始字节摘要复用缓存或在途转换，取消只结束当前调用者等待。 */
  public async prepare(input: Uint8Array, signal?: AbortSignal): Promise<AgentImage> {
    const effective_signal =
      signal === undefined ? this.lifetime.signal : AbortSignal.any([signal, this.lifetime.signal]);
    effective_signal.throwIfAborted();
    if (input.byteLength === 0 || input.byteLength > AGENT_IMAGE_INPUT_MAX_BYTES)
      throw image_error("image_input_too_large");
    const key = createHash("sha256").update(input).digest("hex");
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }
    let operation = this.pending.get(key);
    if (operation === undefined) {
      // 仅新转换需要独立字节快照，命中缓存或在途请求时无需复制原图。
      operation = this.convert(Uint8Array.from(input), key).finally(() => {
        this.pending.delete(key);
      });
      this.pending.set(key, operation);
    }
    return await (signal === undefined
      ? operation
      : wait_for_operation(operation, effective_signal));
  }

  /** 宿主结果通过校验且应用仍在运行时，才写入成功缓存。 */
  private async convert(bytes: Uint8Array, key: string): Promise<AgentImage> {
    const signal = this.lifetime.signal; // 单个消费者取消不能中断共享转换
    const mimeType = read_image_type(bytes);
    if (mimeType === null) throw image_error("unsupported_image");
    let result: AgentImageHostResult;
    try {
      result = await this.host({ kind: "prepare_image", bytes, mimeType }, signal);
    } catch (cause) {
      signal.throwIfAborted();
      throw image_error("image_processing_failed", cause);
    }
    signal.throwIfAborted();
    if (
      read_image_type(result.bytes) !== "image/webp" ||
      result.bytes.byteLength > AGENT_IMAGE_MAX_BYTES ||
      !Number.isInteger(result.width) ||
      !Number.isInteger(result.height) ||
      result.width < 1 ||
      result.height < 1 ||
      Math.max(result.width, result.height) > AGENT_IMAGE_MAX_EDGE
    )
      throw image_error("invalid_image_result");
    const image: AgentImage = Object.freeze({
      data: Buffer.from(result.bytes).toString("base64"),
      mimeType: "image/webp",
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
  private remember(key: string, image: AgentImage): void {
    this.cache.set(key, image);
    this.cache_bytes += image.data.length * 2;
    while (this.cache_bytes > IMAGE_CACHE_BYTES) {
      const [oldest_key, oldest_image] = this.cache.entries().next().value!;
      this.cache.delete(oldest_key);
      this.cache_bytes -= oldest_image.data.length * 2;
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
