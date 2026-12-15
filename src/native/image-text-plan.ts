import { prepareWithSegments, type PreparedTextWithSegments } from "@chenglou/pretext";
import { IMAGE_TEXT_RULES as RULES, type ImageTextRegion } from "../shared/image-text";
import {
  image_text_slots,
  rotate_distance_field,
  type ImageTextTransform,
  type TextSlot,
} from "./image-text-layout";

const ELLIPSE_COVERAGE_TARGET = 0.43; // 椭圆类气泡的真实视觉文字面积占比目标（墨盒与相邻行重叠行距，不含错顶凸包空白）。
const RECT_COVERAGE_TARGET = 0.58; // 矩形旁白框与无框文字区的占比目标，避免按椭圆标准留出大片空边。
const ELLIPSE_FILL_RATIO = Math.PI / 4; // 理想椭圆占外接框面积比，低于此值维持椭圆目标。
const RECT_FILL_RATIO = 0.96; // 高矩形度容器界线，达到后采用矩形占比目标。
const COVERAGE_FLOOR = 1e-6; // 对数覆盖率偏差下限，防止极小占比出现 -Infinity。
const UNALIGNED_PENALTY = 0.55; // 对数尺度下等价于真实视觉面积至少扩大约 1.73x 才放弃首缘严格对齐（竖排顶对齐 / 横排左对齐）。
const SHORT_LINE_PENALTY = 0.55; // 对数尺度下等价于真实视觉面积至少扩大约 1.73x 才允许 CJK 多列出现单字行。
const BROKEN_WORD_PENALTY = 0.2; // 跨字号择优时避免为微弱字号增量把完整词拦腰切断。
const BREAK_WORD_COST = 0.25; // 普通词界换行相对标点/空格断点的轻代价（单位 em²）。
const BREAK_MID_WORD_COST = 3.0; // 切断词内部的 DP 代价（单位 em²），约等价于容忍约 1.7em 长度差以保全词语。
const OFFSET_COVERAGE_THRESHOLD = 0.2; // 居中已达健康填充、严格对齐且无纯符号行时跳过偏移搜索。
const FONT_PROBES = 32; // 大气泡字号粗采样份数，后续在最优值附近精扫到 1px。
const ALIGNMENT_TOLERANCE_PX = 1; // 允许 1px 舍入误差仍视为严格对齐。
const SCORE_EPSILON = 1e-9; // 浮点评分与断行代价打平容差。
const NATURAL_BALANCE_SLACK_EM = 1.1; // 汉字不可拆半，容忍 1 个字宽的自然取整余数与微小字距。
const MEASURE_SIZE = 100; // 横竖排统一在 100px 下测量 1em 单位宽并按比例缩放，消除重复分段测距。
const QUESTION_EXCLAMATION_RUN = /[?!？！⁇⁈⁉‼]+/gu; // 相邻的全角、半角和双联问叹号一起分组。
const COMBINED_MARK_CELL = "！"; // 纵中横占位符，按全角一格参与测量与禁则。
const MARKS_PER_CELL = 3; // 纵中横每格最多容纳三个半角符号。
// 字体 GSUB vert 表几乎不覆盖常规标点，竖排时将方向性与配对标点映射到同字体原生全角竖排字形；半角连字符与数字标点保持正立。
const VERTICAL_PUNCTUATION: Readonly<Record<string, string>> = {
  "…": "︙",
  "⋯": "︙",
  "—": "︱",
  "―": "︱",
  "–": "︲",
  "～": "︴",
  "〜": "︴",
  "~": "︴",
  "「": "﹁",
  "」": "﹂",
  "『": "﹃",
  "』": "﹄",
  "“": "﹁",
  "”": "﹂",
  "‘": "﹃",
  "’": "﹄",
  "（": "︵",
  "）": "︶",
  "(": "︵",
  ")": "︶",
  "【": "︻",
  "】": "︼",
  "《": "︽",
  "》": "︾",
  "〈": "︿",
  "〉": "﹀",
  "〔": "︹",
  "〕": "︺",
  "｛": "︷",
  "｝": "︸",
  "{": "︷",
  "}": "︸",
  "［": "﹇",
  "］": "﹈",
  "[": "﹇",
  "]": "﹈",
  "、": "︑",
  "。": "︒",
  "，": "︐",
  "：": "︓",
  "；": "︔",
};
const VERTICAL_PUNCTUATION_PATTERN = new RegExp(
  `[${Object.keys(VERTICAL_PUNCTUATION)
    .join("")
    .replace(/[\\\]^-]/g, "\\$&")}]`,
  "gu",
); // 与映射表同源，避免增删漏改。
// 句读、闭合配对与停顿标点字符类，供行首禁则与语义断点同源复用。
const CLAUSE_PUNCTUATION = "\\p{Pe}\\p{Pf},.;:!?，。；：！？、︐︑︒︓︔︕︖…⋯︙—―–︱︲～〜︴";
const NO_LINE_START = new RegExp(`^[${CLAUSE_PUNCTUATION}ー·・]`, "u"); // 行首禁则：含长音符与中点。
const NO_LINE_END = /[\p{Ps}\p{Pi}]$/u; // 行尾禁则：开放括号/引号。
const CLAUSE_END = new RegExp(`[${CLAUSE_PUNCTUATION}]$`, "u"); // 标点与停顿结尾，作为最高优先级软断点。
const WORD_CHARACTER = /[\p{L}\p{N}]/u; // 实质文字字符，排除标点与符号（\p{S}）。
const CJK_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u; // 判定正文是否属于可竖排的东亚文字体系。
const JAPANESE_KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u; // 区分含假名的日文段落与中文段落的词界切分器。
const LETTER_CHARACTER = /\p{L}/u; // 区分纯数字/符号气泡与字母语言正文。
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" }); // 按用户感知字素切分，避免拆裂组合字符或表情。
const zhWords = new Intl.Segmenter("zh", { granularity: "word" }); // 原生中文词界切分器，避免软换行腰斩词语。
const jaWords = new Intl.Segmenter("ja", { granularity: "word" }); // 原生日文词界切分器，处理含假名段落。

/** 排版规划实际消费的分段与 em 单位宽度视图（不依赖 Pretext 私有品牌字段）。 */
export type MeasuredSegments = Pick<PreparedTextWithSegments, "segments" | "kinds" | "widths">;

/** 不可再拆分的最小排版单元，携带 em 宽度与段内软换行代价。 */
type Atom = {
  text: string;
  width: number; // 单位 em（相对 1px 字号的倍宽）。
  trailingText: string; // 仅同行内保留的可折叠空格，软换行行尾不占宽。
  trailingWidth: number; // 单位 em。
  words: number; // 本原子含有的实质文字字符数。
  paragraph: number; // 同组内的显式段落序号，DP 禁止单行跨段。
  breakCost: number; // 在本原子后软换行的语义代价（单位 em²）：0=标点/空格，BREAK_WORD_COST=词界，BREAK_MID_WORD_COST=词内。
};

/** 由连续非空显式段落组成的扁平文本组及前缀和缓存。 */
type TextBlock = {
  atoms: Atom[];
  prefixWidth: number[]; // 含 trailingWidth 的前缀和（单位 em），O(1) 求任意行宽。
  prefixWords: number[]; // 实质文字数前缀和，O(1) 判定短列/纯符号列。
  totalWidth: number; // 组内各显式段落净宽之和（单位 em）。
  maxAtomWidth: number; // 组内最大单原子宽（单位 em），供自动字号几何上界使用。
  minLines: number; // 组内显式段落数，即最少所需行带数。
};

type TextEntry = TextBlock | null; // null 表示显式空行，固定占一条空白行带。

/** 依最终书写方向确定对齐方式，所有字号和分组共用同一套断行规则。 */
type LineStyle = { align: "top" | "left" | "center"; cjk: boolean };

/** 排版完成后的单行几何与文本结果。 */
type PlannedLine = {
  text: string; // 行内文本（竖排纵中横位置暂以占位符表示）。
  slot: TextSlot; // 所属安全行带。
  inlineStart: number; // 行沿阅读方向的起始像素坐标。
  width: number; // 行沿阅读方向的净宽（像素）。
};

/** 渲染阶段的文本片段，combined 表示该组问叹号按纵中横单格绘制。 */
type LinePart = { text: string; combined?: true };

/** 供渲染器直接绘制的最终排版结果。 */
type PlacedText = {
  direction: ImageTextRegion["direction"]; // 最终生效的书写方向。
  fontSize: number; // 选定字号（像素）。
  canvasSize: [number, number]; // 实际排版画布尺寸（旋转时为紧凑旋正尺寸）。
  transform?: ImageTextTransform; // 非零旋转时的 CSS 逆变换参数。
  lines: (Pick<PlannedLine, "slot" | "inlineStart"> & { parts: LinePart[] })[]; // 逐行位置与片段列表。
};

/** 单组或多组排版落位后的行序列与软硬罚分汇总。 */
type BlockPlan = {
  lines: PlannedLine[];
  emptyLines: number; // 多行/列组中不含实质文字的纯符号行数（硬红线）。
  shortLines: number; // CJK 多行/列组中单实质字的行数（可权衡软偏好）。
  brokenWords: number; // 在多字词内部切断的软换行次数。
  unaligned: boolean; // 需要首缘对齐（竖排多列或横排左对齐）时是否被迫放弃严格对齐。
  excessRatio: number; // 超出自然取整余数的极差占最长行比例。
  lineCost: number; // 组内行宽与断点的总代价（单位 em²），用于空行分组打平时择优。
};

/** 单组文本切分到指定行带后的结果与罚分统计。 */
type SplitResult = {
  lines: { text: string; width: number }[]; // 各行文本与净宽（像素）。
  emptyLines: number; // 纯符号行数。
  shortLines: number; // CJK 单字行数。
  brokenWords: number; // 词内切断次数。
  lineCost: number; // 行宽与断点的总代价（单位 em²）。
};

/** 将数值限制在 [low, high] 闭区间内。 */
function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

/** 按字素统计实质文字字符数（字母、汉字与数字）。 */
function count_words(text: string): number {
  let count = 0;
  for (const { segment } of graphemes.segment(text)) {
    if (WORD_CHARACTER.test(segment)) count++;
  }
  return count;
}

/** 按原生词界与标点位置标注同段各原子后的软换行语义代价。 */
function annotate_breaks(atoms: Atom[]): void {
  let paragraphStart = 0;
  while (paragraphStart < atoms.length) {
    const paragraphId = atoms[paragraphStart]!.paragraph;
    let paragraphEnd = paragraphStart;
    while (paragraphEnd < atoms.length && atoms[paragraphEnd]!.paragraph === paragraphId) {
      paragraphEnd++;
    }
    let paragraphText = "";
    const atomEnds: number[] = [];
    for (let i = paragraphStart; i < paragraphEnd; i++) {
      paragraphText += atoms[i]!.text;
      atomEnds.push(paragraphText.length);
      paragraphText += atoms[i]!.trailingText;
    }
    // 非 CJK 正文已由 Pretext 按词与空格切分，仅对含 CJK 段落执行词界扫描。
    const wordEnds = new Set<number>();
    if (CJK_SCRIPT.test(paragraphText)) {
      const segmenter = JAPANESE_KANA.test(paragraphText) ? jaWords : zhWords;
      for (const part of segmenter.segment(paragraphText)) {
        wordEnds.add(part.index + part.segment.length);
      }
    }
    for (let i = paragraphStart; i < paragraphEnd; i++) {
      const atom = atoms[i]!;
      if (i === paragraphEnd - 1 || atom.trailingText.length > 0 || CLAUSE_END.test(atom.text)) {
        atom.breakCost = 0;
      } else if (!wordEnds.size || wordEnds.has(atomEnds[i - paragraphStart]!)) {
        atom.breakCost = BREAK_WORD_COST;
      } else {
        atom.breakCost = BREAK_MID_WORD_COST;
      }
    }
    paragraphStart = paragraphEnd;
  }
}

/** 由同组扁平原子构建前缀和与净总宽（单位 em），供 DP O(1) 查表。 */
function build_block(atoms: Atom[], minLines: number): TextBlock {
  annotate_breaks(atoms);
  const prefixWidth = [0];
  const prefixWords = [0];
  let maxAtomWidth = 0;
  for (let i = 0; i < atoms.length; i++) {
    const atom = atoms[i]!;
    prefixWidth.push(prefixWidth[i]! + atom.width + atom.trailingWidth);
    prefixWords.push(prefixWords[i]! + atom.words);
    if (atom.width > maxAtomWidth) maxAtomWidth = atom.width;
  }
  return {
    atoms,
    prefixWidth,
    prefixWords,
    totalWidth: prefixWidth[atoms.length]!,
    maxAtomWidth,
    minLines,
  };
}

/** 计算区间 [start, end) 组成单行时的净宽（不含末原子尾随折叠空格）。 */
function line_width(block: TextBlock, start: number, end: number): number {
  return block.prefixWidth[end]! - block.prefixWidth[start]! - block.atoms[end - 1]!.trailingWidth;
}

/** 拼接区间 [start, end) 对应的行文本，省略末原子尾随折叠空格。 */
function line_text(block: TextBlock, start: number, end: number): string {
  let text = "";
  for (let i = start; i < end; i++) {
    const atom = block.atoms[i]!;
    text += atom.text;
    if (i + 1 < end) text += atom.trailingText;
  }
  return text;
}

/** 将 Pretext 测量片段按硬换行分段、按空行划组，并在段内完成避头尾禁则粘连。 */
function parse_text_entries(prepared: MeasuredSegments): TextEntry[] {
  const entries: TextEntry[] = [];
  let blockAtoms: Atom[] = [];
  let paragraphId = 0; // 当前非空组内的显式段落计数。
  let paragraphStart = 0; // 当前显式段落在 blockAtoms 中的起始下标。
  let pendingText = ""; // 行首缩进或行尾禁则开括号，等待粘连到下一个可见原子。
  let pendingWidth = 0;
  let pendingWords = 0;
  let hasContent = false; // 当前显式段落是否已出现非空白可见内容。

  // 将尚未粘连的缩进或开括号冲刷为独立原子。
  const flush_pending = () => {
    if (!pendingText) return;
    blockAtoms.push({
      text: pendingText,
      width: pendingWidth,
      trailingText: "",
      trailingWidth: 0,
      words: pendingWords,
      paragraph: paragraphId,
      breakCost: 0,
    });
    pendingText = "";
    pendingWidth = 0;
    pendingWords = 0;
  };

  // 将当前连续非空段落封装为一个文本组并重置组内状态。
  const flush_block = () => {
    if (!blockAtoms.length) return;
    entries.push(build_block(blockAtoms, paragraphId));
    blockAtoms = [];
    paragraphId = 0;
    paragraphStart = 0;
  };

  // 结束当前显式段落；空段拆开前后文本组并插入空白行带标记。
  const finish_paragraph = () => {
    if (!hasContent) {
      // 纯空白或空行拆开前后文本组，并占用一条显式空白行带。
      pendingText = "";
      pendingWidth = 0;
      pendingWords = 0;
      flush_block();
      entries.push(null);
      return;
    }
    flush_pending();
    // 显式换行前的折叠尾空格不计入段宽，也不会并入下一段。
    const last = blockAtoms.at(-1)!;
    last.trailingText = "";
    last.trailingWidth = 0;
    paragraphId++;
    paragraphStart = blockAtoms.length;
    hasContent = false;
  };

  for (let i = 0; i < prepared.segments.length; i++) {
    const segment = prepared.segments[i]!;
    const kind = prepared.kinds[i]!;
    const width = prepared.widths[i]!;
    if (kind === "hard-break") {
      finish_paragraph();
      continue;
    }
    if (kind === "zero-width-break" || kind === "soft-hyphen" || kind === "control") continue; // 忽略不可见断行辅助片段。

    // 仅普通西文空格在软换行断点处折叠；全角空格与行首显式缩进保持为可见占位。
    const collapsibleSpace =
      (kind === "space" || kind === "preserved-space") && /^[ \t]+$/u.test(segment);
    if (collapsibleSpace) {
      if (pendingText || blockAtoms.length === paragraphStart) {
        pendingText += segment;
        pendingWidth += width;
      } else {
        const last = blockAtoms.at(-1)!;
        last.trailingText += segment;
        last.trailingWidth += width;
      }
      continue;
    }

    hasContent = true;
    const words = count_words(segment);
    if (NO_LINE_START.test(segment) && !pendingText && blockAtoms.length > paragraphStart) {
      const last = blockAtoms.at(-1)!;
      last.text += last.trailingText + segment;
      last.width += last.trailingWidth + width;
      last.trailingText = "";
      last.trailingWidth = 0;
      last.words += words;
      continue;
    }

    if (NO_LINE_END.test(segment)) {
      pendingText += segment;
      pendingWidth += width;
      pendingWords += words;
      continue;
    }

    blockAtoms.push({
      text: pendingText + segment,
      width: pendingWidth + width,
      trailingText: "",
      trailingWidth: 0,
      words: pendingWords + words,
      paragraph: paragraphId,
      breakCost: 0,
    });
    pendingText = "";
    pendingWidth = 0;
    pendingWords = 0;
  }
  finish_paragraph();
  flush_block();
  return entries;
}

/** 用单层 DP 将整组原子恰好切入指定行带：不跨显式换行、严禁纯符号行、优先规避 CJK 单字行，其次联合优化行宽与语义词界。 */
function split_block(
  block: TextBlock,
  capacities: readonly number[],
  fontSize: number,
  style: LineStyle,
): SplitResult | undefined {
  const count = capacities.length;
  const n = block.atoms.length;
  if (count < block.minLines || n < count) return undefined;
  const invSize = 1 / fontSize;

  if (count === 1) {
    if (block.totalWidth > capacities[0]! * invSize) return undefined;
    return {
      lines: [{ text: line_text(block, 0, n), width: block.totalWidth * fontSize }],
      emptyLines: 0,
      shortLines: 0,
      brokenWords: 0,
      lineCost: 0,
    };
  }

  const averageWidth = block.totalWidth / count; // 居中横排与竖排均衡各行长度。
  const stride = n + 1;
  const penaltyBase = count + 1; // 以 empty * (count + 1) + short 编码 (empty, short) 字典序。
  const bestBad = new Float64Array((count + 1) * stride).fill(Infinity); // 状态最小坏行编码，Infinity 表示不可达。
  const bestCost = new Float64Array((count + 1) * stride).fill(Infinity); // 状态最小断行代价（单位 em²）。
  const bestBroken = new Int32Array((count + 1) * stride); // 对应最优路径上的词内切断次数。
  const prev = new Int32Array((count + 1) * stride).fill(-1); // 回溯前驱原子下标，-1 表示不可达。
  bestBad[0] = 0;
  bestCost[0] = 0;

  for (let k = 1; k <= count; k++) {
    const capacityEm = capacities[k - 1]! * invSize;
    const targetWidth = style.align === "left" ? capacityEm : averageWidth;
    const maxEnd = n - (count - k);
    for (let end = k; end <= maxEnd; end++) {
      const endAtom = block.atoms[end - 1]!;
      const endParagraph = endAtom.paragraph;
      // 左对齐尽量写满每行。显式换行和全文结束都允许短尾行。
      const freeEnd = style.align === "left" && block.atoms[end]?.paragraph !== endParagraph;
      const breakPenalty = k < count ? endAtom.breakCost : 0; // 末行结束不计软换行代价。
      const isBroken = breakPenalty === BREAK_MID_WORD_COST ? 1 : 0;
      let chosenBad = Infinity;
      let chosenCost = Infinity;
      let chosenBroken = 0;
      let chosenStart = -1;
      for (let start = end - 1; start >= k - 1; start--) {
        // 单行不得跨越显式单换行边界，确保每个显式段落都完整落入独立行带区间。
        if (block.atoms[start]!.paragraph !== endParagraph) break;
        const widthEm = line_width(block, start, end);
        if (widthEm > capacityEm) break;
        const previousIndex = (k - 1) * stride + start;
        const previousBad = bestBad[previousIndex]!;
        if (previousBad === Infinity) continue;
        const words = block.prefixWords[end]! - block.prefixWords[start]!;
        const penalty = words === 0 ? penaltyBase : style.cjk && words === 1 ? 1 : 0;
        const bad = previousBad + penalty;
        const diff = freeEnd ? 0 : widthEm - targetWidth;
        const cost = bestCost[previousIndex]! + diff * diff + breakPenalty;
        if (bad < chosenBad || (bad === chosenBad && cost < chosenCost)) {
          chosenBad = bad;
          chosenCost = cost;
          chosenBroken = bestBroken[previousIndex]! + isBroken;
          chosenStart = start;
        }
      }
      if (chosenStart !== -1) {
        const index = k * stride + end;
        bestBad[index] = chosenBad;
        bestCost[index] = chosenCost;
        bestBroken[index] = chosenBroken;
        prev[index] = chosenStart;
      }
    }
  }

  const finalIndex = count * stride + n;
  if (prev[finalIndex] === -1) return undefined;

  const lines: { text: string; width: number }[] = [];
  let cursor = n;
  for (let k = count; k >= 1; k--) {
    const start = prev[k * stride + cursor]!;
    lines.push({
      text: line_text(block, start, cursor),
      width: line_width(block, start, cursor) * fontSize,
    });
    cursor = start;
  }
  lines.reverse();
  const finalBad = bestBad[finalIndex]!;
  return {
    lines,
    emptyLines: Math.floor(finalBad / penaltyBase),
    shortLines: finalBad % penaltyBase,
    brokenWords: bestBroken[finalIndex]!,
    lineCost: bestCost[finalIndex]!,
  };
}

/** 计算多行/列组超出 1em 自然取整余数后的相对极差，用于衡量长度平衡度。 */
function measure_excess_ratio(lines: readonly { width: number }[], fontSize: number): number {
  if (lines.length < 2) return 0;
  let minWidth = Infinity;
  let maxWidth = 0;
  for (const line of lines) {
    minWidth = Math.min(minWidth, line.width);
    maxWidth = Math.max(maxWidth, line.width);
  }
  const excessEm = Math.max(0, (maxWidth - minWidth) / fontSize - NATURAL_BALANCE_SLACK_EM);
  return excessEm / Math.max(1, maxWidth / fontSize);
}

/** 竖排多列与横排左对齐优先按共享首缘排布，排不下时回退各行自然容量；实际对齐态以首缘交集（含 1px 容差）为准。 */
function layout_block(
  block: TextBlock,
  slots: readonly TextSlot[],
  fontSize: number,
  style: LineStyle,
): BlockPlan | undefined {
  const count = slots.length;
  const left = style.align === "left";
  const shareStart = count > 1 && style.align !== "center";
  const low = shareStart
    ? slots.reduce((start, slot) => Math.max(start, slot.inlineLow), -Infinity)
    : undefined;
  const capacities = slots.map((slot) => slot.inlineHigh - (low ?? slot.inlineLow));
  let split = capacities.every((capacity) => capacity > 0)
    ? split_block(block, capacities, fontSize, style)
    : undefined;
  // 只有起点不齐的异形区域，放弃共享起点才会增加可用宽度。
  if (!split && low !== undefined && slots.some((slot) => slot.inlineLow < low)) {
    split = split_block(
      block,
      slots.map((slot) => slot.inlineHigh - slot.inlineLow),
      fontSize,
      style,
    );
  }
  if (!split) return undefined;

  let sharedStart: number | undefined;
  if (low !== undefined) {
    let high = Infinity; // 能容纳各行文字的最晚公共起点。
    let longestWidth = 0;
    for (let i = 0; i < count; i++) {
      const width = split.lines[i]!.width;
      high = Math.min(high, slots[i]!.inlineHigh - width);
      longestWidth = Math.max(longestWidth, width);
    }
    if (low - high <= ALIGNMENT_TOLERANCE_PX) {
      // 横排贴左缘，竖排按最长列围绕气泡重心齐顶。
      sharedStart = left
        ? low
        : clamp(slots[0]!.anchor - longestWidth / 2, Math.min(low, high), Math.max(low, high));
    }
  }

  const lines: PlannedLine[] = split.lines.map((line, index) => {
    const slot = slots[index]!;
    const target = sharedStart ?? (left ? slot.inlineLow : slot.anchor - line.width / 2);
    return {
      text: line.text,
      slot,
      inlineStart: clamp(target, slot.inlineLow, slot.inlineHigh - line.width),
      width: line.width,
    };
  });

  return {
    lines,
    emptyLines: split.emptyLines,
    shortLines: split.shortLines,
    brokenWords: split.brokenWords,
    unaligned: shareStart && sharedStart === undefined,
    excessRatio: left ? 0 : measure_excess_ratio(split.lines, fontSize),
    lineCost: split.lineCost,
  };
}

/** 计算多组空行排版在不含覆盖率时的美学软惩罚和，用于同行带栈内组间分配择优。 */
function block_soft_cost(
  plan: Pick<BlockPlan, "unaligned" | "shortLines" | "brokenWords" | "excessRatio">,
): number {
  return (
    (plan.unaligned ? UNALIGNED_PENALTY : 0) +
    plan.shortLines * SHORT_LINE_PENALTY +
    plan.brokenWords * BROKEN_WORD_PENALTY +
    plan.excessRatio
  );
}

/** 将包含可选空行的全部文本组分配到当前行带栈上，求组间最优排布。 */
function layout_stack(
  entries: readonly TextEntry[],
  slots: readonly TextSlot[],
  fontSize: number,
  style: LineStyle,
): BlockPlan | undefined {
  if (entries.length === 1) {
    const only = entries[0];
    if (only) return layout_block(only, slots, fontSize, style);
  }

  const entryCount = entries.length;
  const slotCount = slots.length;
  const minAfter = new Int32Array(entryCount + 1); // 后缀最少所需行带数，用于剪枝分配边界。
  for (let i = entryCount - 1; i >= 0; i--) {
    const entry = entries[i];
    minAfter[i] = minAfter[i + 1]! + (entry ? entry.minLines : 1);
  }
  if (slotCount < minAfter[0]!) return undefined;

  const dp: (BlockPlan | undefined)[][] = Array.from({ length: entryCount + 1 }, () =>
    Array.from({ length: slotCount + 1 }, () => undefined),
  );
  dp[0]![0] = {
    lines: [],
    emptyLines: 0,
    shortLines: 0,
    brokenWords: 0,
    unaligned: false,
    excessRatio: 0,
    lineCost: 0,
  };

  for (let e = 1; e <= entryCount; e++) {
    const entry = entries[e - 1]!;
    const minBefore = minAfter[0]! - minAfter[e - 1]!;
    const maxEnd = slotCount - minAfter[e]!;
    if (entry === null) {
      for (let end = minBefore + 1; end <= maxEnd; end++) {
        const prefix = dp[e - 1]![end - 1];
        if (!prefix) continue;
        const slot = slots[end - 1]!;
        dp[e]![end] = {
          ...prefix,
          lines: [...prefix.lines, { text: "", slot, inlineStart: slot.inlineLow, width: 0 }],
        };
      }
      continue;
    }

    for (let end = minBefore + entry.minLines; end <= maxEnd; end++) {
      let best: BlockPlan | undefined;
      for (let start = minBefore; start <= end - entry.minLines; start++) {
        const prefix = dp[e - 1]![start];
        if (!prefix) continue;
        const part = layout_block(entry, slots.slice(start, end), fontSize, style);
        if (!part) continue;
        const candidate: BlockPlan = {
          lines: [...prefix.lines, ...part.lines],
          emptyLines: prefix.emptyLines + part.emptyLines,
          shortLines: prefix.shortLines + part.shortLines,
          brokenWords: prefix.brokenWords + part.brokenWords,
          unaligned: prefix.unaligned || part.unaligned,
          excessRatio: Math.max(prefix.excessRatio, part.excessRatio),
          lineCost: prefix.lineCost + part.lineCost,
        };
        const order = best
          ? candidate.emptyLines - best.emptyLines ||
            block_soft_cost(candidate) - block_soft_cost(best) ||
            candidate.lineCost - best.lineCost
          : -1;
        if (order < 0) best = candidate;
      }
      dp[e]![end] = best;
    }
  }
  return dp[entryCount]![slotCount];
}

/** 竖排气泡仅用于 CJK 正文与纯数字/符号，不含 CJK 的字母语言正文改走横排。 */
function resolve_direction(
  region: Pick<ImageTextRegion, "direction" | "text">,
): ImageTextRegion["direction"] {
  return region.direction === "vertical-rl" &&
    !CJK_SCRIPT.test(region.text) &&
    LETTER_CHARACTER.test(region.text)
    ? "horizontal-tb"
    : region.direction;
}

/** 在真实竖排直立环境下批量测量缺失字素的纵向前进量（单位 em），单次排版最多触发一次回流。 */
function measure_vertical_graphemes(text: string, cache: Map<string, number>): void {
  const missing = new Set<string>();
  for (const { segment } of graphemes.segment(text)) {
    if (!/[\r\n]/.test(segment) && !cache.has(segment)) missing.add(segment);
  }
  if (!missing.size) return;
  const probe = document.createElement("div");
  probe.style.cssText = `
    position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;
    font:${MEASURE_SIZE}px/1 ImageText;font-synthesis:none;
    white-space:pre;writing-mode:vertical-rl;text-orientation:upright;
  `;
  const spans = [...missing].map((grapheme) => {
    const span = document.createElement("span");
    span.textContent = grapheme;
    probe.append(span);
    return [grapheme, span] as const;
  });
  document.body.append(probe);
  for (const [grapheme, span] of spans) {
    cache.set(grapheme, span.getBoundingClientRect().height / MEASURE_SIZE);
  }
  probe.remove();
}

/** 横竖排统一在 100px 下单次分段并输出 em 单位宽，避免重复测距并消除竖排 hmtx/vmtx 错配。 */
function prepare_unit_text(
  text: string,
  vertical: boolean,
  verticalMetrics: Map<string, number>,
): MeasuredSegments {
  const prepared = prepareWithSegments(text, MEASURE_SIZE + "px ImageText", {
    whiteSpace: "pre-wrap",
  });
  if (!vertical) {
    return {
      segments: prepared.segments,
      kinds: prepared.kinds,
      widths: Array.from(prepared.widths, (width) => width / MEASURE_SIZE),
    };
  }
  measure_vertical_graphemes(text, verticalMetrics);
  const widths = prepared.segments.map((segment) => {
    let advance = 0;
    for (const { segment: grapheme } of graphemes.segment(segment)) {
      advance += verticalMetrics.get(grapheme) ?? 0;
    }
    return advance;
  });
  return { segments: prepared.segments, kinds: prepared.kinds, widths };
}

/** 按容器形态计算真实视觉面积目标占比：无框紧框按矩形目标，气泡在椭圆与矩形之间平滑插值。 */
function resolve_coverage_target(kind: ImageTextRegion["kind"], fillRatio: number): number {
  if (kind === "unframed") return RECT_COVERAGE_TARGET;
  const ratio = clamp(
    (fillRatio - ELLIPSE_FILL_RATIO) / (RECT_FILL_RATIO - ELLIPSE_FILL_RATIO),
    0,
    1,
  );
  return ELLIPSE_COVERAGE_TARGET + ratio * (RECT_COVERAGE_TARGET - ELLIPSE_COVERAGE_TARGET);
}

/** 单个问叹号用字体自带的居中竖排字形，连续问叹号按纵中横占格。 */
function format_vertical_marks(run: string, marks: string[]): string {
  const normalized = run.normalize("NFKC"); // 只展开问叹号，避免改写正文中的兼容字符。
  if (normalized.length === 1) return normalized === "?" ? "︖" : "︕";
  let placeholders = "";
  for (let i = 0; i < normalized.length;) {
    // 剩四个时拆成两对，避免最后一格只剩一个半角符号。
    const size = normalized.length - i === MARKS_PER_CELL + 1 ? 2 : MARKS_PER_CELL;
    marks.push(normalized.slice(i, i + size));
    placeholders += COMBINED_MARK_CELL;
    i += size;
  }
  return placeholders;
}

/** 仅严禁纯符号行，其余占比、行长极差、顶对齐与 CJK 单字行统一在对数覆盖率尺度下权衡。 */
export function plan_image_text(
  region: ImageTextRegion,
  distance: Float32Array,
  verticalMetrics: Map<string, number>,
  measure?: (text: string, vertical: boolean) => MeasuredSegments,
): PlacedText | undefined {
  const direction = resolve_direction(region);
  const vertical = direction === "vertical-rl";
  const style: LineStyle = {
    align: vertical ? "top" : region.align === "start" ? "left" : "center",
    cjk: CJK_SCRIPT.test(region.text),
  };
  const rotated = region.angle
    ? rotate_distance_field(region.size, distance, region.angle)
    : undefined; // 非零倾角旋正到紧凑画布，使后续排版逻辑零改动复用。
  if (region.angle && !rotated) return undefined;
  const workSize: [number, number] = rotated ? rotated.size : region.size; // 实际排版坐标系尺寸。
  const workDistance = rotated ? rotated.distance : distance; // 实际排版坐标系距离场。
  const slots = image_text_slots({ size: workSize, direction, kind: region.kind }, workDistance);
  const coverageTarget = resolve_coverage_target(region.kind, slots.fillRatio); // 按容器矩形度确定的目标填充率。
  const minimum = region.fontSize ?? RULES.minimumFontSize;
  const maximum = region.fontSize ?? slots.maximumFontSize; // 固定字号只试一个值。
  if (minimum > slots.maximumFontSize) return undefined;
  const marks: string[] = []; // 按阅读顺序保存每个占位符对应的半角符号。
  const layoutText = vertical
    ? region.text
        .replace(VERTICAL_PUNCTUATION_PATTERN, (char) => VERTICAL_PUNCTUATION[char]!)
        .replace(QUESTION_EXCLAMATION_RUN, (run) => format_vertical_marks(run, marks))
    : region.text;
  // 已保存的换行是硬断点，额外的软换行由当前行带宽度与 DP 均衡决定。
  const prepared = measure
    ? measure(layoutText, vertical)
    : prepare_unit_text(layoutText, vertical, verticalMetrics);
  const entries = parse_text_entries(prepared);
  let maxAtomEm = 0;
  let maximumLines = 0;
  for (const entry of entries) {
    if (!entry) {
      maximumLines++;
    } else {
      if (entry.maxAtomWidth > maxAtomEm) maxAtomEm = entry.maxAtomWidth;
      maximumLines += entry.atoms.length;
    }
  }
  const inline = vertical ? workSize[1] : workSize[0];
  // 自动字号按最大单原子宽收缩几何上界，超限时 upper < minimum 直接跳过搜索；固定字号保持指定值。
  const upper =
    region.fontSize ??
    (maxAtomEm > 1 ? Math.min(maximum, Math.floor(inline / maxAtomEm)) : maximum);

  let best:
    | {
        fontSize: number;
        lines: PlannedLine[];
        emptyLines: number;
        unaligned: boolean;
        coverage: number;
        lineCost: number;
        score: number;
      }
    | undefined;

  /** 按真实视觉文字面积计算覆盖率与综合评分，并在严格更优时更新 best。 */
  const evaluate_plan = (planned: BlockPlan, size: number) => {
    if (best && planned.emptyLines > best.emptyLines) return;
    // 真实视觉面积含单行墨盒与相邻非空行实际重叠段的行距，兼顾扁泡自然折行与斜泡不虚胖。
    let visualArea = 0;
    let previous: PlannedLine | undefined;
    const lineGap = Math.max(0, RULES.lineHeight - 1) * size;
    for (const line of planned.lines) {
      if (line.width <= 0 || !line.text.trim()) {
        previous = undefined;
        continue;
      }
      visualArea += line.width * size;
      if (previous) {
        const overlap = Math.max(
          0,
          Math.min(previous.inlineStart + previous.width, line.inlineStart + line.width) -
            Math.max(previous.inlineStart, line.inlineStart),
        );
        visualArea += overlap * lineGap;
      }
      previous = line;
    }
    const coverage = slots.coverage(visualArea);
    const score =
      Math.abs(Math.log(Math.max(COVERAGE_FLOOR, coverage) / coverageTarget)) +
      block_soft_cost(planned);
    const scoreDiff = best ? score - best.score : -1;
    const costDiff = best ? planned.lineCost - best.lineCost : -1;
    if (
      !best ||
      planned.emptyLines < best.emptyLines ||
      scoreDiff < -SCORE_EPSILON ||
      (Math.abs(scoreDiff) <= SCORE_EPSILON &&
        (costDiff < -SCORE_EPSILON ||
          (Math.abs(costDiff) <= SCORE_EPSILON && size < best.fontSize)))
    ) {
      best = {
        fontSize: size,
        lines: planned.lines,
        emptyLines: planned.emptyLines,
        unaligned: planned.unaligned,
        coverage,
        lineCost: planned.lineCost,
        score,
      };
    }
  };

  /** 尝试指定字号的全部候选行带栈，命中可行解时评估并去重记录。 */
  const try_size = (size: number, search: boolean, tried: Set<number>): boolean => {
    if (size < minimum || size > upper || tried.has(size)) return false;
    tried.add(size);
    let fitted = false;
    for (const stack of slots.stacks(size, search, maximumLines)) {
      const planned = layout_stack(entries, stack, size, style);
      if (!planned) continue;
      fitted = true;
      evaluate_plan(planned, size);
      // 行带按行数递增。左对齐已能自然排下时，避免为了提高覆盖率再把短句拆行。
      if (style.align === "left" && planned.emptyLines === 0 && block_soft_cost(planned) === 0)
        break;
    }
    return fitted;
  };

  for (const search of [false, true]) {
    const tried = new Set<number>();
    // 偏移搜索只在居中无解/含纯符号行时从最小字号起，否则仅向上探索更大或更对齐的方案。
    const startMin = search && best && best.emptyLines === 0 ? best.fontSize : minimum;
    let maxFeasible = startMin - 1;
    let low = startMin;
    let high = upper;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (try_size(mid, search, tried)) {
        maxFeasible = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (maxFeasible >= startMin) {
      const span = maxFeasible - startMin;
      const step = span <= FONT_PROBES ? 1 : Math.ceil(span / FONT_PROBES);
      for (let size = maxFeasible; size >= startMin; size -= step) try_size(size, search, tried);
      if (step > 1) {
        try_size(startMin, search, tried);
        if (best) {
          const center = best.fontSize;
          for (let delta = -step + 1; delta < step; delta++)
            try_size(center + delta, search, tried);
        }
      }
    }
    if (
      best &&
      best.emptyLines === 0 &&
      !best.unaligned &&
      best.coverage >= OFFSET_COVERAGE_THRESHOLD
    ) {
      break;
    }
  }

  if (!best) return undefined;
  let markIndex = 0;
  return {
    direction,
    fontSize: best.fontSize,
    canvasSize: workSize,
    ...(rotated ? { transform: rotated.transform } : {}),
    lines: best.lines.map(({ text, slot, inlineStart }) => ({
      slot,
      inlineStart,
      // 断行后再把占位符换回纵中横组。
      parts: marks.length
        ? text
            .split(COMBINED_MARK_CELL)
            .flatMap<LinePart>((plain, index) =>
              index === 0
                ? [{ text: plain }]
                : [{ text: marks[markIndex++]!, combined: true }, { text: plain }],
            )
        : [{ text }],
    })),
  };
}
