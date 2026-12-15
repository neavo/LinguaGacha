const ASCII_CHAR_MAX_CODE = 0x7f;
const ASCII_TOKEN_WEIGHT = 0.25;
const NON_ASCII_TOKEN_WEIGHT = 0.75;

/** 按 UTF-16 码元估算，代理对拆到两个分片时累计值不变。仅用于测速与切块。 */
export function estimate_text_tokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= ASCII_CHAR_MAX_CODE) ascii++;
  }
  return ascii * ASCII_TOKEN_WEIGHT + (text.length - ascii) * NON_ASCII_TOKEN_WEIGHT;
}
