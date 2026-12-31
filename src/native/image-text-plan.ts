import { prepareWithSegments, type PreparedTextWithSegments } from "@chenglou/pretext";
import { IMAGE_TEXT_RULES as RULES, type ImageTextRegion } from "../shared/image-text";
import {
  image_text_slots,
  rotate_distance_field,
  type ImageTextTransform,
  type TextSlot,
  type TextSlotProbe,
} from "./image-text-layout";

const COVERAGE_TARGET = 0.58; // 全区域统一的真实视觉文字面积占比目标（墨盒与相邻行重叠行距，不含错顶凸包空白）。
const COVERAGE_FLOOR = 1e-6; // 对数覆盖率偏差下限，防止极小占比出现 -Infinity。
const UNALIGNED_PENALTY = 0.55; // 对数尺度下等价于真实视觉面积至少扩大约 1.73x 才放弃首缘严格对齐（竖排顶对齐 / 横排左对齐）。
const SHORT_LINE_PENALTY = 0.55; // 对数尺度下等价于真实视觉面积至少扩大约 1.73x 才允许 CJK 多列出现单字行。
const BROKEN_WORD_PENALTY = 0.2; // 跨字号择优时避免为微弱字号增量把完整词拦腰切断。
const BREAK_WORD_COST = 0.25; // 普通词界换行相对标点/空格断点的轻代价（单位 em²）。
const BREAK_MID_WORD_COST = 3.0; // 切断词内部的 DP 代价（单位 em²），约等价于容忍约 1.7em 长度差以保全词语。
const OFFSET_COVERAGE_THRESHOLD = 0.2; // 居中已达健康填充、严格对齐且无纯符号行时跳过偏移搜索。
const SOURCE_SIZE_INFLATE_WEIGHT = 7.0; // 自动字号超过原稿估算字号时的单侧对数二次锚定权重，空容器平衡点约 1.15x。
const SQUEEZE_PENALTY_WEIGHT = 0.35; // 非流式多行过度折行挤窄（换行轴占比超过阅读轴占比）时的单侧对数惩罚权重。
const PARAGRAPH_GAP_SHRINK = 0.65; // 窄框弹性微缩段距倍率，允许轻度收紧段间呼吸距换取更舒展字号。
const PARAGRAPH_GAP_SHRINK_PENALTY = 0.05; // 弹性缩段距时的轻微评分偏好，优先维持原图段间留白。
const RAGGED_STACK_EXTRA_LINES = 2; // 顺排多空行组从首个可行行数起最多多试的富裕行数，剪除无效拉空组合。
const BALANCED_STACK_EXTRA_LINES = 4; // 均衡多空行组从首个可行行数起最多多试的富裕行数，线性收敛且保均衡质量。
const FONT_PROBES = 32; // 大气泡字号粗采样份数，后续在最优值附近精扫到 1px。
const ALIGNMENT_TOLERANCE_PX = 1; // 允许 1px 舍入误差仍视为严格对齐。
const SCORE_EPSILON = 1e-9; // 浮点评分与断行代价打平容差。
const NATURAL_BALANCE_SLACK_EM = 1.1; // 汉字不可拆半，容忍 1 个字宽的自然取整余数与微小字距。
const MEASURE_SIZE = 100; // 横竖排统一在 100px 下测量 1em 单位宽并按比例缩放，消除重复分段测距。
const QUESTION_EXCLAMATION_RUN = /[?!？！⁇⁈⁉‼]+/gu; // 相邻的全角、半角和双联问叹号一起分组。
const COMBINED_MARK_CELL = "！"; // 纵中横占位符，按全角一格参与测量与禁则。
const MARKS_PER_CELL = 3; // 纵中横每格最多容纳三个半角符号。
// 原生竖排交给内置字体 GSUB vert。这里仅统一漫画竖排标点风格，并补足半角方向性符号。
const VERTICAL_PUNCTUATION: Readonly<Record<string, string>> = {
  "…": "︙",
  "⋯": "︙",
  "―": "︱",
  "–": "︲",
  "~": "～",
  "“": "﹁",
  "”": "﹂",
  "‘": "﹃",
  "’": "﹄",
  "(": "︵",
  ")": "︶",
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
  text: string; // 原子可见文本内容。
  width: number; // 单位 em（相对 1px 字号的倍宽）。
  trailingText: string; // 仅同行内保留的可折叠空格，软换行行尾不占宽。
  trailingWidth: number; // 单位 em。
  words: number; // 本原子含有的实质文字字符数。
  paragraph: number; // 同组内的显式段落序号，DP 禁止单行跨段。
  breakCost: number; // 在本原子后软换行的语义代价（单位 em²）：0=标点/空格，BREAK_WORD_COST=词界，BREAK_MID_WORD_COST=词内。
};

/** 由连续非空显式段落组成的扁平文本组及前缀和缓存。 */
type TextBlock = {
  atoms: Atom[]; // 组内按阅读顺序排列的原子列表。
  prefixWidth: number[]; // 含 trailingWidth 的前缀和（单位 em），O(1) 求任意行宽。
  prefixWords: number[]; // 实质文字数前缀和，O(1) 判定短列/纯符号列。
  totalWidth: number; // 组内各显式段落含行内空格的总宽（单位 em）。
  netWidth: number; // 组内纯非空原子宽之和（不含可折叠空格），作为跨行容量剪枝的严格下界。
  maxAtomWidth: number; // 组内最大单原子宽（单位 em），供自动字号几何上界使用。
  minLines: number; // 组内显式段落数，即最少所需行带数。
};

type TextEntry = TextBlock | null; // null 表示显式空行，固定占一条空白行带。

/** 依最终书写方向与区域类型确定流式顺排与起缘对齐策略，所有字号和分组共用同一套规则。 */
type LineStyle = {
  flow: boolean; // 流式顺排：写满前行、留短尾、阅读轴一律贴首缘（横排左对齐或无框竖排）。
  shareStart: boolean; // 多行/列时共享阅读轴起点（流式顺排或竖排气泡齐顶）。
  cjk: boolean; // 正文是否含东亚字符，决定是否施加 CJK 单字行软惩罚。
};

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
  lines: PlannedLine[]; // 落位后的行序列。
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

/** 由同组扁平原子构建前缀和与净总宽（单位 em），供 DP O(1) 查表；拆分既有段落时可跳过重复词界标注。 */
function build_block(atoms: Atom[], minLines: number, annotate = true): TextBlock {
  if (annotate) annotate_breaks(atoms);
  const prefixWidth = [0];
  const prefixWords = [0];
  let netWidth = 0;
  let maxAtomWidth = 0;
  for (let i = 0; i < atoms.length; i++) {
    const atom = atoms[i]!;
    prefixWidth.push(prefixWidth[i]! + atom.width + atom.trailingWidth);
    prefixWords.push(prefixWords[i]! + atom.words);
    netWidth += atom.width;
    if (atom.width > maxAtomWidth) maxAtomWidth = atom.width;
  }
  return {
    atoms,
    prefixWidth,
    prefixWords,
    totalWidth: prefixWidth[atoms.length]!,
    netWidth,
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

  /** 将尚未粘连的缩进或开括号冲刷为独立原子。 */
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

  /** 将当前连续非空段落封装为一个文本组并重置组内状态。 */
  const flush_block = () => {
    if (!blockAtoms.length) return;
    entries.push(build_block(blockAtoms, paragraphId));
    blockAtoms = [];
    paragraphId = 0;
    paragraphStart = 0;
  };

  /** 结束当前显式段落；空段拆开前后文本组并插入空白行带标记。 */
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
    const targetWidth = style.flow ? capacityEm : averageWidth;
    const maxEnd = n - (count - k);
    for (let end = k; end <= maxEnd; end++) {
      const endAtom = block.atoms[end - 1]!;
      const endParagraph = endAtom.paragraph;
      // 流式顺排（横排左对齐与无框竖排）尽量写满前行，显式换行与段末允许自然短尾行。
      const freeEnd = style.flow && block.atoms[end]?.paragraph !== endParagraph;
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
  const shareStart = count > 1 && style.shareStart;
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
      // 流式顺排贴紧首缘（横排贴左 / 无框竖排贴顶），气泡竖排按最长列围绕气泡重心齐顶。
      sharedStart = style.flow
        ? low
        : clamp(slots[0]!.anchor - longestWidth / 2, Math.min(low, high), Math.max(low, high));
    }
  }

  // 流式顺排无论单行/列、多行/列或错顶回退均贴首缘；其余（气泡与横排居中无框）居中于重心。
  const lines: PlannedLine[] = split.lines.map((line, index) => {
    const slot = slots[index]!;
    const target = sharedStart ?? (style.flow ? slot.inlineLow : slot.anchor - line.width / 2);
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
    excessRatio: style.flow ? 0 : measure_excess_ratio(split.lines, fontSize),
    lineCost: split.lineCost,
  };
}

/** 比较同字号下两个局部排版方案的优劣（返回负值表示 `candidate` 更优）。 */
function compare_block_plans(candidate: BlockPlan, current: BlockPlan): number {
  return (
    candidate.emptyLines - current.emptyLines ||
    block_soft_cost(candidate) - block_soft_cost(current) ||
    candidate.lineCost - current.lineCost
  );
}

/** 将单换行多段文本组按段落拆分为独立子组，复用已标注的原子对象供线性逐段流式规划器消费。 */
function split_into_paragraphs(block: TextBlock): TextBlock[] {
  const groups: Atom[][] = [];
  let currentId = -1;
  for (const atom of block.atoms) {
    if (atom.paragraph !== currentId) {
      currentId = atom.paragraph;
      groups.push([atom]);
    } else {
      groups.at(-1)!.push(atom);
    }
  }
  return groups.map((atoms) => build_block(atoms, 1, false));
}

/** 线性逐段流式规划核（`O(P)`）：段内按 `lineHeight` 推进、段间额外加 `paragraphGap`，每段复用统一断行规则。 */
function layout_paragraph_flow(
  paragraphs: readonly TextBlock[],
  probe: TextSlotProbe,
  fontSize: number,
  lineHeight: number,
  paragraphGap: number,
  style: LineStyle,
): BlockPlan | undefined {
  const pitch = fontSize * lineHeight; // 段内相邻行带的像素步进。
  const gapPx = fontSize * paragraphGap; // 段间额外留白像素。
  // 跳过异形无框掩码首缘过窄尖角，从首个能容纳首段首原子的安全行带起排。
  const firstNeedPx = paragraphs[0]!.atoms[0]!.width * fontSize;
  const skipStep = Math.max(1, Math.round(fontSize / 3)); // 绕过首缘窄尖角的步进像素。
  let cursor = probe.firstValid; // 沿换行方向推进的当前段首游标。
  while (cursor + fontSize <= probe.block) {
    const startBand = probe.bandAt(cursor);
    if (startBand && startBand.inlineHigh - startBand.inlineLow + SCORE_EPSILON >= firstNeedPx)
      break;
    cursor += skipStep;
  }
  const allLines: PlannedLine[] = []; // 全文各段累计落位行序列。
  let emptyLines = 0; // 全文纯符号行数累计。
  let shortLines = 0; // 全文 CJK 单字行数累计。
  let brokenWords = 0; // 全文词内切断次数累计。
  let unaligned = false; // 是否存在被迫放弃首缘对齐的段落。
  let lineCost = 0; // 全文行宽与断点总代价（单位 em²）。

  for (let idx = 0; idx < paragraphs.length; idx++) {
    const paragraph = paragraphs[idx]!;
    const maxK = Math.min(
      paragraph.atoms.length,
      Math.floor((probe.block - cursor - fontSize) / pitch) + 1,
    ); // 剩余空间内本段最多可占用的行带数。
    if (maxK < 1) return undefined;

    const minNeedPx = paragraph.netWidth * fontSize; // 本段纯非空原子总宽（像素），作为最小容量下界。
    const paraSlots: TextSlot[] = []; // 本段依次采集的候选安全行带。
    let totalCapPx = 0; // 逐列累加真实安全容量，避免异形掩码首列偏窄时高估最少列数。
    let chosen: BlockPlan | undefined; // 当前段落的最优排布。
    let chosenK = 0; // 最优排布占用的行带数。
    let firstFitK = 0; // 首个可行行数；若出现纯符号行或 CJK 单字行，最多再试 +1 行择优。
    for (let k = 1; k <= maxK; k++) {
      const slot = probe.bandAt(Math.round(cursor + (k - 1) * pitch));
      if (!slot) break;
      paraSlots.push(slot);
      totalCapPx += slot.inlineHigh - slot.inlineLow;
      if (totalCapPx + SCORE_EPSILON < minNeedPx) continue;
      const part = layout_block(paragraph, paraSlots, fontSize, style);
      if (!part) continue;
      if (!chosen || compare_block_plans(part, chosen) < 0) {
        chosen = part;
        chosenK = k;
      }
      if (firstFitK === 0) firstFitK = k;
      if (part.emptyLines === 0 && part.shortLines === 0) break;
      if (k >= firstFitK + 1) break;
    }
    if (!chosen) return undefined;

    allLines.push(...chosen.lines);
    emptyLines += chosen.emptyLines;
    shortLines += chosen.shortLines;
    brokenWords += chosen.brokenWords;
    unaligned = unaligned || chosen.unaligned;
    lineCost += chosen.lineCost;
    cursor += chosenK * pitch + (idx < paragraphs.length - 1 ? gapPx : 0);
  }

  // 逐段流式固定运行在 `style.flow === true`，不计行长极差罚分。
  return {
    lines: allLines,
    emptyLines,
    shortLines,
    brokenWords,
    unaligned,
    excessRatio: 0,
    lineCost,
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

/** 将包含可选空行的全部文本组分配到当前行带栈上，求组间最优排布（带容量剪枝与预算防卡死）。 */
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

  // 预计算行带总容量前缀和，用严格净宽下界 `netWidth` 在调用 DP 前 O(1) 筛掉必然装不下的组区间。
  const capPrefix = new Float64Array(slotCount + 1);
  for (let i = 0; i < slotCount; i++) {
    capPrefix[i + 1] = capPrefix[i]! + Math.max(0, slots[i]!.inlineHigh - slots[i]!.inlineLow);
  }

  const dp: (BlockPlan | undefined)[][] = Array.from({ length: entryCount + 1 }, () =>
    Array.from({ length: slotCount + 1 }, () => undefined),
  ); // `dp[e][end]` 表示前 `e` 个条目恰好落入前 `end` 条行带的最优方案。
  dp[0]![0] = {
    lines: [],
    emptyLines: 0,
    shortLines: 0,
    brokenWords: 0,
    unaligned: false,
    excessRatio: 0,
    lineCost: 0,
  };

  const extraWindow = style.flow ? RAGGED_STACK_EXTRA_LINES : BALANCED_STACK_EXTRA_LINES; // 首可行跨度外的探索窗口上限。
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

    const minNeedPx = entry.netWidth * fontSize;
    for (let end = minBefore + entry.minLines; end <= maxEnd; end++) {
      let best: BlockPlan | undefined;
      let firstFitSpan = 0; // 当前 `end` 下首个可行跨度，向外再试有限行即停，避免二次 DP 组合爆炸且不剪丢可行解。
      const minStart = Math.max(minBefore, end - entry.atoms.length);
      for (let start = end - entry.minLines; start >= minStart; start--) {
        const span = end - start;
        if (firstFitSpan > 0 && span > firstFitSpan + extraWindow) break;
        const prefix = dp[e - 1]![start];
        if (!prefix) continue;
        if (capPrefix[end]! - capPrefix[start]! + SCORE_EPSILON < minNeedPx) continue;
        const part = layout_block(entry, slots.slice(start, end), fontSize, style);
        if (!part) continue;
        if (firstFitSpan === 0) firstFitSpan = span;
        const candidate: BlockPlan = {
          lines: [...prefix.lines, ...part.lines],
          emptyLines: prefix.emptyLines + part.emptyLines,
          shortLines: prefix.shortLines + part.shortLines,
          brokenWords: prefix.brokenWords + part.brokenWords,
          unaligned: prefix.unaligned || part.unaligned,
          excessRatio: Math.max(prefix.excessRatio, part.excessRatio),
          lineCost: prefix.lineCost + part.lineCost,
        };
        if (!best || compare_block_plans(candidate, best) < 0) best = candidate;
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

const FONT_BLEED_SAMPLE = "永国漫画测试！？Agjpqy"; // 采样汉字、标点与拉丁升降部，估算外部本机字体相对 1em 行盒的溢墨率。
const MAX_FONT_BLEED_EM = 0.25; // 溢墨安全余量上限（单位 em），避免异常字体过度压缩字号。

/** 区域解析后的字体样式，排版测量与 Chromium 渲染共用同一套族名与字重。 */
export type ResolvedImageTextFont = {
  key: string; // 缓存分桶键（含字重与族名链）。
  family: string; // CSS `font-family` 值，自定义字体始终以内置 `ImageText` 垫底防缺字。
  weight: number; // CSS `font-weight` 数值。
  canvasFont: string; // `MEASURE_SIZE` 下的 Canvas / Pretext 字体简写串。
  custom: boolean; // 是否显式指定了外部本机字体。
};

/** 规范化区域字体族名与字重，转义引号防样式注入并统一拼接内置兜底字体。 */
export function resolve_image_text_font(
  region: Pick<ImageTextRegion, "font" | "fontWeight">,
): ResolvedImageTextFont {
  const customFamily = region.font?.trim(); // 去除首尾空白后的外部字体族名。
  const custom = Boolean(customFamily);
  const family = customFamily ? `${JSON.stringify(customFamily)}, ImageText` : "ImageText";
  const weight = region.fontWeight ?? RULES.defaultFontWeight; // 缺省沿用常规字重 400。
  return {
    key: `${weight} ${family}`,
    family,
    weight,
    canvasFont: `${weight} ${MEASURE_SIZE}px ${family}`,
    custom,
  };
}

/** 仅对外部本机字体测一次代表字样相对 1em 行盒的溢墨率，兜住大字面字体（如微软雅黑）在紧框上的像素门禁。 */
function measure_font_bleed_em(font: ResolvedImageTextFont, cache: Map<string, number>): number {
  if (!font.custom) return 0; // 内置字体已针对 1em 校准，保持 0 零回归。
  const cached = cache.get(font.key);
  if (cached !== undefined) return cached;
  let bleed = 0; // 最终采用的溢墨率（单位 em）。
  if (typeof OffscreenCanvas !== "undefined") {
    const ctx = new OffscreenCanvas(1, 1).getContext("2d");
    if (ctx) {
      ctx.font = font.canvasFont;
      const metrics = ctx.measureText(FONT_BLEED_SAMPLE);
      const fontAscent = metrics.fontBoundingBoxAscent;
      const fontDescent = metrics.fontBoundingBoxDescent;
      if (Number.isFinite(fontAscent) && Number.isFinite(fontDescent)) {
        // `line-height: 1` 下行盒超出 1em 的单侧半额，反映大字面字体在横竖排的真实墨盒扩展。
        const boxBleed = Math.max(
          0,
          (fontAscent + fontDescent - MEASURE_SIZE) / (2 * MEASURE_SIZE),
        );
        const halfLeading = (MEASURE_SIZE - (fontAscent + fontDescent)) / 2; // `line-height: 1` 下行盒与设计高度的半差（大字面字体为负）。
        const actualTop = Math.max(0, metrics.actualBoundingBoxAscent - (fontAscent + halfLeading));
        const actualBottom = Math.max(
          0,
          metrics.actualBoundingBoxDescent - (fontDescent + halfLeading),
        );
        const inkBleed = Math.max(actualTop, actualBottom) / MEASURE_SIZE; // 实测采样字形冲出 1em 行盒的最大单侧溢墨率。
        bleed = clamp(Math.max(boxBleed, inkBleed), 0, MAX_FONT_BLEED_EM);
      }
    }
  }
  cache.set(font.key, bleed);
  return bleed;
}

/** 在真实竖排直立环境下批量测量缺失字素的纵向前进量（单位 em），单次排版最多触发一次回流。 */
function measure_vertical_graphemes(
  text: string,
  font: ResolvedImageTextFont,
  cache: Map<string, number>,
): void {
  const missing = new Set<string>();
  for (const { segment } of graphemes.segment(text)) {
    if (!/[\r\n]/.test(segment) && !cache.has(segment)) missing.add(segment);
  }
  if (!missing.size) return;
  const probe = document.createElement("div");
  probe.style.position = "fixed";
  probe.style.left = "0";
  probe.style.top = "0";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  probe.style.fontFamily = font.family;
  probe.style.fontWeight = String(font.weight);
  probe.style.fontSize = `${MEASURE_SIZE}px`;
  probe.style.lineHeight = "1";
  probe.style.fontSynthesis = "none";
  probe.style.whiteSpace = "pre";
  probe.style.writingMode = "vertical-rl";
  probe.style.textOrientation = "upright";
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
  font: ResolvedImageTextFont,
  verticalMetricsByFont: Map<string, Map<string, number>>,
): MeasuredSegments {
  const prepared = prepareWithSegments(text, font.canvasFont, {
    whiteSpace: "pre-wrap",
  });
  if (!vertical) {
    return {
      segments: prepared.segments,
      kinds: prepared.kinds,
      widths: Array.from(prepared.widths, (width) => width / MEASURE_SIZE),
    };
  }
  let verticalMetrics = verticalMetricsByFont.get(font.key);
  if (!verticalMetrics) {
    verticalMetrics = new Map();
    verticalMetricsByFont.set(font.key, verticalMetrics);
  }
  measure_vertical_graphemes(text, font, verticalMetrics);
  const widths = prepared.segments.map((segment) => {
    let advance = 0;
    for (const { segment: grapheme } of graphemes.segment(segment)) {
      advance += verticalMetrics.get(grapheme) ?? 0;
    }
    return advance;
  });
  return { segments: prepared.segments, kinds: prepared.kinds, widths };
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
  verticalMetrics: Map<string, Map<string, number>>,
  measure?: (text: string, vertical: boolean) => MeasuredSegments,
  fontBleedCache?: Map<string, number>,
): PlacedText | undefined {
  const font = resolve_image_text_font(region); // 本区排版与测量使用的规范字体配置。
  const direction = resolve_direction(region); // 纯字母竖排回退横排后的最终书写方向。
  const vertical = direction === "vertical-rl";
  const flow = (!vertical && region.align === "start") || (region.kind === "block" && vertical); // 横排左对齐或无框竖排走流式顺排。
  const style: LineStyle = {
    flow,
    shareStart: flow || vertical,
    cjk: CJK_SCRIPT.test(region.text),
  };
  const rotated = region.angle
    ? rotate_distance_field(region.size, distance, region.angle)
    : undefined; // 非零倾角旋正到紧凑画布，使后续排版逻辑零改动复用。
  if (region.angle && !rotated) return undefined;
  const workSize: [number, number] = rotated ? rotated.size : region.size; // 实际排版坐标系尺寸。
  const workDistance = rotated ? rotated.distance : distance; // 实际排版坐标系距离场。
  // 竖排区域因纯字母语言改走横排时，原竖排测算的列距与段距不再对应当前物理轴，回退默认行距。
  const directionChanged = direction !== region.direction; // 是否触发了竖排转横排的方向切换。
  const effectiveLineHeight = directionChanged
    ? RULES.lineHeight
    : (region.lineHeight ?? RULES.lineHeight); // 当前排版物理轴实际生效的行距倍率。
  const paragraphGap = directionChanged ? 0 : (region.paragraphGap ?? 0); // 当前生效的段间额外留距（单位 em）。
  const fontBleedEm = measure ? 0 : measure_font_bleed_em(font, fontBleedCache ?? new Map()); // 测试注入固定测距器时跳过真实字体溢墨测量。
  const slots = image_text_slots(
    {
      size: workSize,
      direction,
      kind: region.kind,
      lineHeight: effectiveLineHeight,
      ...(region.strokeWidth !== undefined && { strokeWidth: region.strokeWidth }),
    },
    workDistance,
    fontBleedEm,
  );
  const minimum = region.fontSize ?? RULES.minimumFontSize; // 字号搜索下界（锁定字号时与上界相等）。
  if (minimum > slots.maximumFontSize) return undefined;
  const marks: string[] = []; // 按阅读顺序保存每个占位符对应的半角符号。
  const layoutText = vertical
    ? region.text
        .replace(VERTICAL_PUNCTUATION_PATTERN, (char) => VERTICAL_PUNCTUATION[char]!)
        .replace(QUESTION_EXCLAMATION_RUN, (run) => format_vertical_marks(run, marks))
    : region.text; // 竖排标点归一化与纵中横占位替换后的待测量文本。
  // 已保存的换行是硬断点，额外的软换行由当前行带宽度与 DP 均衡决定。
  const prepared = measure
    ? measure(layoutText, vertical)
    : prepare_unit_text(layoutText, vertical, font, verticalMetrics);
  const entries = parse_text_entries(prepared); // 按显式空行切分出的非空文本组与空行占位序列。
  // 无框顺排多段（纯单 `\n` 分段）走 `O(P)` 线性逐段流式核，按实测行距与段距推进游标。
  const singleBlock = entries.length === 1 ? entries[0] : undefined;
  const blockFlow = region.kind === "block" && style.flow; // 无框顺排：换行轴多行贴首缘、单换行多段走线性流式。
  const paragraphs =
    blockFlow && singleBlock && singleBlock.minLines >= 2
      ? split_into_paragraphs(singleBlock)
      : undefined;

  let maxAtomEm = 0; // 全文最大单原子宽（单位 em），用于收缩自动字号几何上界。
  let minimumLines = 0; // 全文显式段落与空行合计所需的最少行带数。
  let maximumLines = 0; // 全文逐原子拆行时最多占用的行带数。
  for (const entry of entries) {
    if (!entry) {
      minimumLines++;
      maximumLines++;
    } else {
      if (entry.maxAtomWidth > maxAtomEm) maxAtomEm = entry.maxAtomWidth;
      minimumLines += entry.minLines;
      maximumLines += entry.atoms.length;
    }
  }
  // 固定字号只试指定值。自动字号须容下最宽的单个原子，放大偏离由评分软锚定统一约束。
  let upper = region.fontSize ?? slots.maximumFontSize;
  if (region.fontSize === undefined && maxAtomEm > 1) {
    const inline = vertical ? workSize[1] : workSize[0];
    upper = Math.min(upper, Math.floor(inline / maxAtomEm));
  }

  let best:
    | {
        fontSize: number; // 当前最优方案选定字号（像素）。
        lines: PlannedLine[]; // 当前最优落位行序列。
        emptyLines: number; // 纯符号行数（硬红线优先项）。
        unaligned: boolean; // 是否被迫放弃首缘严格对齐。
        coverage: number; // 真实视觉文字面积占容器掩码比例。
        lineCost: number; // 组内行宽与断点的总代价（单位 em²）。
        score: number; // 对数覆盖率、软锚定与美学惩罚综合评分（越低越优）。
      }
    | undefined; // 跨字号与行带栈搜索迄今为止的最优方案。

  /** 按真实视觉文字面积计算覆盖率与综合评分，并在严格更优时更新 best。 */
  const evaluate_plan = (planned: BlockPlan, size: number, extraPenalty = 0) => {
    if (best && planned.emptyLines > best.emptyLines) return;
    // 真实视觉面积含单行墨盒与相邻非空行实际物理间距重叠段，自然兼顾自定义行距与段间呼吸距。
    let visualArea = 0; // 全部非空行墨盒与相邻行间重叠区之和（平方像素）。
    let nonEmptyLines = 0; // 实际包含正文的行数，单行不触发过度折行惩罚。
    let maxLineWidth = 0; // 文本块沿阅读方向的最大行宽（像素）。
    let firstBlockStart = Infinity; // 首个非空行沿换行方向的起点坐标。
    let lastBlockEnd = -Infinity; // 末个非空行沿换行方向的终点坐标。
    let previous: PlannedLine | undefined;
    for (const line of planned.lines) {
      if (line.width <= 0 || !line.text.trim()) {
        previous = undefined;
        continue;
      }
      nonEmptyLines++;
      if (line.width > maxLineWidth) maxLineWidth = line.width;
      if (line.slot.blockStart < firstBlockStart) firstBlockStart = line.slot.blockStart;
      if (line.slot.blockStart + size > lastBlockEnd) lastBlockEnd = line.slot.blockStart + size;
      visualArea += line.width * size;
      if (previous) {
        const actualGap = Math.max(0, line.slot.blockStart - previous.slot.blockStart - size);
        const overlap = Math.max(
          0,
          Math.min(previous.inlineStart + previous.width, line.inlineStart + line.width) -
            Math.max(previous.inlineStart, line.inlineStart),
        );
        visualArea += overlap * actualGap;
      }
      previous = line;
    }
    const coverage = slots.coverage(visualArea);
    // 自动字号超过原稿估算字号时施加单侧对数二次惩罚，缩字与显式锁定字号不触发。
    const inflatePenalty =
      region.fontSize === undefined &&
      region.sourceFontSize !== undefined &&
      size > region.sourceFontSize
        ? SOURCE_SIZE_INFLATE_WEIGHT * Math.log(size / region.sourceFontSize) ** 2
        : 0;
    // 软锚定压住字号后若覆盖率仍低于目标，避免非流式多行靠多拆行蹭行缝把横泡挤成窄柱或把竖泡挤成扁条。
    let squeezePenalty = 0;
    if (nonEmptyLines >= 2 && !style.flow) {
      const safe = slots.safeExtent(size);
      if (safe.inline > 0 && safe.block > 0 && maxLineWidth > 0) {
        const inlineFill = maxLineWidth / safe.inline; // 文本块沿阅读轴占安全腔体的比例。
        const blockFill = (lastBlockEnd - firstBlockStart) / safe.block; // 文本块沿换行轴占安全腔体的比例。
        if (blockFill > inlineFill) {
          squeezePenalty = SQUEEZE_PENALTY_WEIGHT * Math.log(blockFill / inlineFill);
        }
      }
    }
    const score =
      Math.abs(Math.log(Math.max(COVERAGE_FLOOR, coverage) / COVERAGE_TARGET)) +
      inflatePenalty +
      squeezePenalty +
      block_soft_cost(planned) +
      extraPenalty;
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
    if (paragraphs) {
      const probe = slots.probe(size);
      const variants: readonly (readonly [number, number])[] =
        paragraphGap > 0
          ? [
              [paragraphGap, 0],
              [paragraphGap * PARAGRAPH_GAP_SHRINK, PARAGRAPH_GAP_SHRINK_PENALTY],
            ]
          : [[0, 0]]; // 含段距时同时评估原图段距与窄框弹性微缩段距。
      let fitted = false;
      for (const [gapEm, penalty] of variants) {
        const planned = layout_paragraph_flow(
          paragraphs,
          probe,
          size,
          effectiveLineHeight,
          gapEm,
          style,
        );
        if (!planned) continue;
        fitted = true;
        evaluate_plan(planned, size, penalty);
      }
      return fitted;
    }
    let fitted = false;
    for (const stack of slots.stacks(size, search, maximumLines, minimumLines, blockFlow)) {
      const planned = layout_stack(entries, stack, size, style);
      if (!planned) continue;
      fitted = true;
      evaluate_plan(planned, size);
      // 行带按行数递增。流式顺排已能自然排下时，避免为了提高覆盖率再把短句拆行。
      if (style.flow && planned.emptyLines === 0 && block_soft_cost(planned) === 0) break;
    }
    return fitted;
  };

  // 线性逐段流式已在首轮按首缘完整扫描并绕过首缘尖角，无需二轮偏移搜索。
  for (const search of paragraphs ? [false] : [false, true]) {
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
