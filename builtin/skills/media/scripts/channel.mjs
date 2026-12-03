/**
 * 根脚本与 Python helper 之间的二进制帧：4 字节小端 JSON 头长度、UTF-8 JSON 头、`bytes` 声明长度的载荷。
 * 变更帧格式、字节序或长度上限时，须同步更新两个技能各自的 `channel.mjs` 和 `channel.py`。
 */
const CHANNEL_HEADER_MAX = 64 * 1024;
const CHANNEL_PAYLOAD_MAX = 64 * 1024 * 1024; // 作业正文、结果与推理张量共用传输预算。

/** 编码一帧，`bytes` 由载荷长度决定。 */
export function encode_frame(header, payload) {
  const bytes = payload?.byteLength ?? 0;
  if (bytes > CHANNEL_PAYLOAD_MAX) throw new Error(`Channel payload size is invalid: ${bytes}`);
  const head = Buffer.from(JSON.stringify({ ...header, bytes }));
  if (head.length > CHANNEL_HEADER_MAX)
    throw new Error(`Channel header is too long: ${head.length}`);
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(head.length);
  return payload && bytes
    ? [prefix, head, Buffer.from(payload.buffer, payload.byteOffset, bytes)]
    : [prefix, head];
}

/** 增量解帧。管道分块与帧边界无关：帧头字节跨块累积，载荷直接拷入独立缓冲区。 */
export class FrameReader {
  pending = Buffer.alloc(0); // 尚未凑齐的帧头字节。
  header = {};
  payload; // 正在填充的载荷。
  filled = 0;

  /** 一次读取可跨越多个帧，每个返回载荷独占可转移的缓冲区。 */
  push(chunk) {
    const frames = [];
    let data = chunk;
    while (data.length) {
      if (this.payload) {
        const take = Math.min(this.payload.length - this.filled, data.length);
        this.payload.set(data.subarray(0, take), this.filled);
        this.filled += take;
        data = data.subarray(take);
      } else {
        this.pending = Buffer.concat([this.pending, data]);
        data = this.start();
      }
      if (this.payload && this.filled === this.payload.length) {
        frames.push({ header: this.header, payload: this.payload });
        this.payload = undefined;
      }
    }
    return frames;
  }

  /** 对端关闭时仍有残帧说明输出被截断。 */
  end() {
    if (this.payload || this.pending.length) throw new Error("Channel frame is truncated.");
  }

  /** 帧头完整时开始新帧，返回帧头之后的字节；否则继续等待。 */
  start() {
    if (this.pending.length < 4) return Buffer.alloc(0);
    const size = this.pending.readUInt32LE(0);
    if (size > CHANNEL_HEADER_MAX) throw new Error(`Channel header is too long: ${size}`);
    if (this.pending.length < 4 + size) return Buffer.alloc(0);
    const header = JSON.parse(this.pending.subarray(4, 4 + size).toString("utf8"));
    if (header === null || typeof header !== "object" || Array.isArray(header))
      throw new Error("Channel header must be an object.");
    const bytes = header.bytes ?? 0;
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > CHANNEL_PAYLOAD_MAX)
      throw new Error(`Channel payload size is invalid: ${String(bytes)}`);
    const rest = this.pending.subarray(4 + size);
    this.pending = Buffer.alloc(0);
    this.header = header;
    this.payload = new Uint8Array(bytes);
    this.filled = 0;
    return rest;
  }
}
