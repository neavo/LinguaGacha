export const AGENT_IMAGE_MAX_EDGE = 1600; // 用户附图与工作区看图共用的固定最长边上限
export const AGENT_IMAGE_MAX_BYTES = 512 * 1024; // 单图 WebP 输出体积上限
export const AGENT_IMAGE_MAX_COUNT = 10; // 单条消息与单次脚本输出共用的最大图片数
export const AGENT_IMAGE_INPUT_MAX_BYTES = 20 * 1024 * 1024; // 原始文件读入内存与跨进程传输上限
export const AGENT_IMAGE_MAX_PIXELS = 100_000_000; // 与图片技能的单页预算一致，解码后检查

export type AgentImage = Readonly<{
  data: string;
  mimeType: "image/webp";
  width: number;
  height: number;
}>;

export type AgentImageHostOperation = Readonly<{
  kind: "prepare_image";
  bytes: Uint8Array;
  mimeType: string;
}>;

export type AgentImageHostResult = Readonly<{
  bytes: Uint8Array;
  width: number;
  height: number;
}>;

export type AgentImageHost = (
  operation: AgentImageHostOperation,
  signal: AbortSignal,
) => Promise<AgentImageHostResult>;
