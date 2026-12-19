/** 语音识别结果的整理：人声区间合并、token 时间换算与句级条目。 */

/** Cohere Transcribe 2.0 Nano 支持的对白识别语种码，含 `auto` 自动检测。 */
export const ASR_LANGUAGES = Object.freeze([
  "auto",
  "zh",
  "en",
  "ja",
  "ko",
  "ar",
  "de",
  "fr",
  "pl",
  "es",
  "it",
  "pt",
  "vi",
]);

/** 在创建工作清单前校验语种，确保续跑比对和实际推理使用相同的值。 */
export function normalize_asr_language(value = "auto") {
  if (typeof value === "string") {
    const code = value.trim().toLowerCase();
    if (ASR_LANGUAGES.includes(code)) return code;
  }
  throw new Error(`本地识别只支持 ${ASR_LANGUAGES.join("、")}，当前语种参数为 ${String(value)}`);
}

const SAMPLE_RATE = 16000;
const PUNCTUATION = /[\s\p{P}]/gu; // 只含标点的识别结果没有台词。
// 句级条目的显示限制。时间超限或字数超限的句子按 token 边界均衡拆开。
const CUE_SECONDS = 7;
const DENSE_CHARS = 30; // 中日韩文字的单条字数上限。
const SPACED_CHARS = 84; // 以空格分词文字的单条字数上限。
const SHORT_SECONDS = 1; // 更短的片段并入相邻句，避免 `Mr.` 这类缩写单独闪烁。
const TAIL_SECONDS = 0.6; // token 只有起点，句尾最多延到末 token 起点后这么久。
const DENSE = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u; // 按字计长的文字。
const UNSPACED = "\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}ー"; // 词间不用空格的文字，任意字间可切。
const UNSPACED_START = new RegExp(`^[${UNSPACED}]`, "u");
// 去除中日文字符间或字符与数字间的多余空格。
const UNSPACED_GAP = new RegExp(
  `(?<=[${UNSPACED}、。，！？「」])\\s+(?=[${UNSPACED}\\d])|(?<=[${UNSPACED}\\d])\\s+(?=[${UNSPACED}])`,
  "gu",
);
const SENTENCE_END = /[.?!。？！…]$/u;
const CLAUSE_END = /[,，、;；:：]$/u;
const CLAUSE_PREFERENCE = 0.25; // 逗号边界相对均分目标的偏好权重。

const round = (value) => Number(value.toFixed(2)); // 区间时间统一保留两位小数。

/** 排序并合并相接或重叠的区间。 */
export function union(spans) {
  const result = [];
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = result.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}

/** 人声采样区间与识别窗口转为整片秒数的 `speech` 与 `asr`。模型按最长语音拆开的相接区间不是停顿。 */
export function speech_result(spans, windows, duration) {
  const cap = (value) => (duration === undefined ? value : Math.min(value, duration)); // 限制在媒体时长内。
  const speech = [];
  for (const [start, end] of union(spans)) {
    const s = cap(round(start / SAMPLE_RATE));
    const e = cap(round(end / SAMPLE_RATE));
    if (s < e) speech.push([s, e]);
  }
  return {
    speech,
    asr: windows.flatMap((window) =>
      sentences(
        window.from / SAMPLE_RATE,
        window.end / SAMPLE_RATE,
        window.tokens,
        window.timestamps,
        duration,
      ),
    ),
  };
}

/** 识别文字的显示整理只动空白，不增删字词。 */
const tidy = (text) => text.trim().replace(UNSPACED_GAP, "");

/**
 * 将窗口内 token 时间换算为整片秒数，生成句级条目 `{ start, end, text, tokens }`。
 * 标点 token 的时间常落在窗口末尾，句子边界只参考文字 token。
 * `tokens` 只保留文字 token 的 `[原文, 起点]`，供按硬字幕拆句、合句时取切点。
 */
export function sentences(from, end, tokens, timestamps, duration) {
  const limit = DENSE.test(tokens.join("")) ? DENSE_CHARS : SPACED_CHARS;
  const at = (k) => (k < tokens.length ? from + timestamps[k] : end); // token 起点，越界为窗口终点。
  const word = (k) => tokens[k].replace(PUNCTUATION, "") !== ""; // 排除标点与空白 token。
  /** [i, j) 的首个文字 token 起点。 */
  const begin = (i, j) => {
    let k = i;
    while (k < j - 1 && !word(k)) k++;
    return at(k);
  };
  /** 句尾避开标点时间，保留有限阅读留白。 */
  const close = (i, j) => {
    let k = j - 1,
      next = j;
    while (k > i && !word(k)) k--;
    while (next < tokens.length && !word(next)) next++;
    return Math.min(at(next), at(k) + TAIL_SECONDS);
  };
  const text = (i, j) => tidy(tokens.slice(i, j).join("")); // 区间内的显示正文。
  // 字数与时长同时限制，避免字幕过密。
  const fits = (i, j) =>
    close(i, j) - begin(i, j) <= CUE_SECONDS && [...text(i, j)].length <= limit;
  // 以空格分词的文字只在词首切开，不切开子词。前后 token 相隔过久说明前一个已经说完，也可切开。
  const breakable = (b) =>
    /^\s/u.test(tokens[b]) ||
    UNSPACED_START.test(tokens[b]) ||
    /\p{P}$/u.test(tokens[b - 1]) ||
    at(b) - at(b - 1) > TAIL_SECONDS;
  /** 每次切下约 1/n，n 是满足时长与字数所需的最少条数。 */
  const split = (i, j) => {
    if (fits(i, j)) return [[i, j]];
    const total = [...text(i, j)].length;
    const share =
      1 /
      Math.max(2, Math.ceil((close(i, j) - begin(i, j)) / CUE_SECONDS), Math.ceil(total / limit));
    let best, cost; // 当前切点与偏离均分目标的代价。
    for (let b = i + 1; b < j; b++) {
      if (!breakable(b)) continue;
      const score =
        Math.abs([...text(i, b)].length / total - share) -
        (CLAUSE_END.test(tokens[b - 1].trim()) ? CLAUSE_PREFERENCE * share : 0);
      if (cost === undefined || score < cost) [best, cost] = [b, score];
    }
    return best === undefined ? [[i, j]] : [...split(i, best), ...split(best, j)];
  };
  const pieces = [];
  let start = 0;
  tokens.forEach((token, k) => {
    // 只有数字间的小数点跳过断句，数字前的其它句末标点仍然生效。
    const decimal =
      /\d\.$/u.test((tokens[k - 1] ?? "") + token.trim()) && /^\d/u.test(tokens[k + 1] ?? "");
    if (SENTENCE_END.test(token.trim()) && !decimal) {
      pieces.push(...split(start, k + 1));
      start = k + 1;
    }
  });
  if (start < tokens.length) pieces.push(...split(start, tokens.length));
  const cues = [];
  const short = (a, b) => close(a, b) - begin(a, b) < SHORT_SECONDS; // 判断是否需要合并短句。
  for (const [i, j] of pieces) {
    const last = cues.at(-1);
    if (last && (short(...last) || short(i, j)) && fits(last[0], j)) last[1] = j;
    else cues.push([i, j]);
  }
  return cues.flatMap(([i, j]) => {
    const message = text(i, j);
    if (!message.replace(PUNCTUATION, "")) return [];
    const cue_start = round(begin(i, j));
    const words = [];
    let max_word = cue_start; // 句内最晚词元起点，用于保证句尾不早于末词。
    for (let k = i; k < j; k++) {
      if (!word(k)) continue;
      const time = Math.max(cue_start, round(at(k)));
      words.push([tokens[k], time]);
      if (time > max_word) max_word = time;
    }
    // 独立取整可能让末词或句尾越过边界，统一对齐并限制在媒体时长内。
    let cue_end = Math.max(round(close(i, j)), round(cue_start + 0.01), max_word);
    if (duration !== undefined) {
      cue_end = Math.min(cue_end, duration);
      if (cue_start >= cue_end) return [];
      for (const entry of words) if (entry[1] > cue_end) entry[1] = cue_end;
    }
    return [
      {
        start: cue_start,
        end: cue_end,
        text: message,
        tokens: words,
      },
    ];
  });
}
