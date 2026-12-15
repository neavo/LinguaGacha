const FINGERPRINT_RADIX = 36;
const FINGERPRINT_LENGTH = 4;
const FINGERPRINT_SPACE = FINGERPRINT_RADIX ** FINGERPRINT_LENGTH;
const FNV1A_OFFSET_BASIS = 0x811c9dc5;
const FNV1A_PRIME = 0x01000193;

type FingerprintField = string | number | boolean | null;

/** 快照和提交按同一字段顺序生成短冲突提示，指纹不承担唯一标识或安全校验。 */
export function agent_workspace_fingerprint(fields: readonly FingerprintField[]): string {
  let hash = FNV1A_OFFSET_BASIS;
  for (const field of fields) {
    // 字符串按 UTF-16 码元混入。长度和类型隔开相邻字段，避免变宽字节拼接歧义。
    const text = String(field);
    const tag = typeof field === "string" ? 1 : typeof field === "number" ? 2 : 3;
    hash = Math.imul(hash ^ tag, FNV1A_PRIME);
    hash = Math.imul(hash ^ text.length, FNV1A_PRIME);
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), FNV1A_PRIME);
  }
  // 截短前用 MurmurHash3 的 fmix32 扩散高位差异。
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (((hash ^ (hash >>> 16)) >>> 0) % FINGERPRINT_SPACE)
    .toString(FINGERPRINT_RADIX)
    .padStart(FINGERPRINT_LENGTH, "0");
}
