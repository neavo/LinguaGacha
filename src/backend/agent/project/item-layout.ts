const AUTO_GROUP_SMALL_ITEMS = 1000; // 低于此条目数且字数也小则归为单组
const AUTO_GROUP_SMALL_CHARS = 40_000; // 达到该字符数即至少分两组（非空条目足够时）
const AUTO_GROUP_MID_CHARS = 100_000; // 两组字符数上限
const AUTO_GROUP_LARGE_CHARS = 200_000; // 三组字符数上限，超出归为四组
const HEAD_PREVIEW_LINES = 4; // 每组头部预览条数上限
const MID_PREVIEW_LINES = 2; // 每组中段预览条数上限
const MAX_PREVIEW_CHARS = 72; // 单条预览折叠后字符上限，确保摘要恒定轻量
const TOP_FILES_LIMIT = 15; // 文件分布摘要保留上限
const TOP_NAMES_LIMIT = 30; // 说话人分布摘要保留上限

/** 输入条目最小字段约束。 */
type LayoutItem = {
  item_id: number;
  file_path: string;
  src: string;
  name_src?: string | null;
  status?: string;
};

/** 摘要中的单条紧凑预览。 */
export type ItemLayoutPreviewLine = {
  item_id: number;
  file_path: string;
  name_src?: string;
  src: string;
};

/** 按连续顺序与字符规模划分的单个分组概览。 */
export type ItemLayoutGroup = {
  group_id: number;
  start_item_id: number;
  end_item_id: number;
  non_empty_items: number;
  chars: number;
  head_preview: ItemLayoutPreviewLine[];
  mid_preview: ItemLayoutPreviewLine[];
};

/** 工程条目结构与自动分组概览结果。 */
export type ItemLayoutSummary = {
  total_items: number;
  non_empty_items: number;
  total_chars: number;
  file_count: number;
  top_files: { file_path: string; items: number; chars: number }[];
  status_counts: Record<string, number>;
  name_src_distinct: number;
  top_name_src: { name: string; count: number }[];
  groups: ItemLayoutGroup[];
};

/** 每条只保留预览字段与原文长度，分组后再展开预览。 */
type CompactEntry = { preview: ItemLayoutPreviewLine; chars: number };

/** 按码点折叠空白并截断，避免为长条目保留整段原文。输入已去除首尾空白。 */
function clip_text(text: string): string {
  if (text.length <= MAX_PREVIEW_CHARS) return text.replace(/\s+/gu, " ");
  const chars: string[] = [];
  for (const char of text) {
    const space = /\s/u.test(char);
    if (space && chars.at(-1) === " ") continue;
    if (chars.length === MAX_PREVIEW_CHARS) return chars.join("") + "…";
    chars.push(space ? " " : char);
  }
  return chars.join("");
}

/** 从末尾向前装满各组，记录给后续各组留够容量时，当前组最早能在哪里结束。 */
function earliest_ends(entries: CompactEntry[], count: number, capacity: number): number[] {
  const ends = [entries.length];
  let chars = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const size = entries[i]!.chars;
    if (size > capacity) return [];
    if (chars + size > capacity) {
      if (ends.length === count) return [];
      ends.push(i + 1);
      chars = 0;
    }
    chars += size;
  }
  return ends;
}

/** 先最小化最长组的字数，再在可行切点中选择接近剩余平均字数的位置。 */
function split_groups(entries: CompactEntry[], total_chars: number): ItemLayoutGroup[] {
  if (entries.length === 0) return [];
  let remaining = Math.min(decide_auto_groups(entries.length, total_chars), entries.length);
  // 容量越大，所需组数越少。只看当前组与均值的距离，可能把长条目挤到同一尾组。
  let low = Math.ceil(total_chars / remaining);
  let capacity = total_chars;
  let ends = [entries.length];
  while (low < capacity) {
    const mid = Math.floor((low + capacity) / 2);
    const cuts = earliest_ends(entries, remaining, mid);
    if (cuts.length === 0) low = mid + 1;
    else {
      capacity = mid;
      ends = cuts;
    }
  }

  const groups: ItemLayoutGroup[] = [];
  let start = 0; // 当前组在非空条目中的起点
  let remaining_chars = total_chars; // 含当前组的待分配字数
  while (remaining > 0) {
    const target = remaining_chars / remaining;
    const earliest = ends[remaining - 1] ?? 0; // 容量宽裕时可自由拆出额外组
    const limit = entries.length - (remaining - 1); // 为每个后续分组保留一条
    let end = start + 1; // 右端不含，当前组至少取一条
    let chars = entries[start]!.chars;
    while (end < limit) {
      const next = chars + entries[end]!.chars;
      if (
        next > capacity ||
        (end >= earliest && Math.abs(next - target) > Math.abs(chars - target))
      )
        break;
      chars = next;
      end += 1;
    }

    // 中段从组内中点开始，短组跳过已展示的头部。
    const head_end = Math.min(start + HEAD_PREVIEW_LINES, end);
    const mid = Math.max(head_end, Math.floor((start + end) / 2));
    groups.push({
      group_id: groups.length + 1,
      start_item_id: entries[start]!.preview.item_id,
      end_item_id: entries[end - 1]!.preview.item_id,
      non_empty_items: end - start,
      chars,
      head_preview: entries.slice(start, head_end).map((entry) => entry.preview),
      mid_preview: entries
        .slice(mid, Math.min(mid + MID_PREVIEW_LINES, end))
        .map((entry) => entry.preview),
    });
    remaining_chars -= chars;
    remaining -= 1;
    start = end;
  }
  return groups;
}

/** 按非空条目与字符规模选择目标组数（`1..4`），不对外暴露覆盖参数以守住 4 槽并发池。 */
function decide_auto_groups(non_empty_items: number, total_chars: number): number {
  if (non_empty_items < AUTO_GROUP_SMALL_ITEMS && total_chars < AUTO_GROUP_SMALL_CHARS) return 1;
  if (total_chars <= AUTO_GROUP_MID_CHARS) return 2;
  if (total_chars <= AUTO_GROUP_LARGE_CHARS) return 3;
  return 4;
}

/**
 * 工程条目结构与分组概览：单次流式扫描条目，统计规模、文件、状态与说话人分布，
 * 并按规模确定性划分为 `0..4` 个字符均衡的连续 `groups` 与头/中段紧凑预览。
 */
export async function inspectItemLayout<Item extends LayoutItem>(
  items: AsyncIterable<Item> | Iterable<Item>,
): Promise<ItemLayoutSummary> {
  let total_items = 0; // 扫描过的全部条目数（含空原文）
  let total_chars = 0; // 去掉首尾空白后的 UTF-16 码元总数
  const non_empty: CompactEntry[] = []; // 保留出现顺序的非空条目集合
  const file_stats = new Map<string, { items: number; chars: number }>(); // 按文件汇总条目数与字符数
  const status_counts = new Map<string, number>(); // 按条目状态汇总计数
  const name_src_counts = new Map<string, number>(); // 按非空说话人原文汇总频次

  // 单遍流式汇总基础分布，同时收集非空条目用于后续均衡切分。
  for await (const item of items) {
    total_items += 1;
    const file_path = item.file_path;
    const trimmed_src = item.src.trim();
    const len = trimmed_src.length;

    const stat = file_stats.get(file_path) ?? { items: 0, chars: 0 };
    stat.items += 1;
    stat.chars += len;
    file_stats.set(file_path, stat);

    if (typeof item.status === "string" && item.status !== "") {
      status_counts.set(item.status, (status_counts.get(item.status) ?? 0) + 1);
    }

    const name_src = item.name_src?.trim() ?? "";
    if (name_src !== "") {
      name_src_counts.set(name_src, (name_src_counts.get(name_src) ?? 0) + 1);
    }

    if (len === 0) continue;
    total_chars += len;
    non_empty.push({
      chars: len,
      preview: {
        item_id: item.item_id,
        file_path,
        ...(name_src ? { name_src } : {}),
        src: clip_text(trimmed_src),
      },
    });
  }

  // 文件分布按字符数降序（同字数按条目数降序），说话人按频次降序截取头部。
  const top_files = [...file_stats.entries()]
    .map(([file_path, stat]) => ({ file_path, items: stat.items, chars: stat.chars }))
    .sort((a, b) => b.chars - a.chars || b.items - a.items)
    .slice(0, TOP_FILES_LIMIT); // 规模最大的文件分布头部

  const top_name_src = [...name_src_counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, TOP_NAMES_LIMIT); // 出现频次最高的说话人头部

  return {
    total_items,
    non_empty_items: non_empty.length,
    total_chars,
    file_count: file_stats.size,
    top_files,
    status_counts: Object.fromEntries(status_counts),
    name_src_distinct: name_src_counts.size,
    top_name_src,
    groups: split_groups(non_empty, total_chars),
  };
}
