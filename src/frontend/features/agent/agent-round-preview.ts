import type { AgentEntry, AgentEntryStatus } from "@shared/agent";
import type { LocaleKey } from "@shared/i18n";
import type { StatusMarkTone } from "@frontend/widgets/status-mark";
type AssistantEntry = Extract<AgentEntry, { kind: "assistant_message" }>;
const PREVIEW_LINE_BREAK_SEPARATOR = " ↵ ";
const NOTIFICATION_TEXT_LIMIT = 160;
/** 共享状态值只在此处映射为页面本地化键，避免各条目形成平行词表。 */
export const AGENT_STATUS_LABEL_KEYS: Readonly<Record<AgentEntryStatus, LocaleKey>> = Object.freeze(
  {
    running: "agent_page.status.running",
    success: "agent_page.status.success",
    error: "agent_page.status.error",
    stopped: "agent_page.status.stopped",
  },
);
/** 共享状态值映射到全站状态灯语义，与左侧工程列表共用同一套四态色阶。 */
export const AGENT_STATUS_TONES: Readonly<Record<AgentEntryStatus, StatusMarkTone>> = Object.freeze(
  {
    running: "running",
    success: "success",
    error: "error",
    stopped: "muted",
  },
);

/** 合并连续空行与行内多余空白，再以校对表格同款可见回车符号拼接各行。 */
export function format_preview_lines(text: string): string {
  return text
    .split(/\r\n|\r|\n/u)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line !== "")
    .join(PREVIEW_LINE_BREAK_SEPARATOR);
}

/** 保留行结构轻洗常见 Markdown 标记，再走统一换行拼接管线。 */
function format_assistant_preview(text: string): string {
  const stripped = text
    .replace(/^[ \t]*```[^\n]*$/gm, "")
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/gm, "")
    .replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_, row: string) => row.replace(/\|/g, " "))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+|\d+\.[ \t]+)/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|\s)\*(?=\S)|(?<=\S)\*(?=\s|$)/g, "$1");
  return format_preview_lines(stripped);
}

/** 拼接助手条目中的可见正文块，忽略思考块。 */
function extract_assistant_text(entry: AssistantEntry): string {
  const raw = entry.parts
    .filter((part) => part.kind === "text")
    .map((part) => part.text)
    .join("\n");
  return format_assistant_preview(raw);
}

/** 从回合末尾选取最近一条有可见正文的回复，返回身份供悬停卡片订阅。 */
export function latest_assistant_preview(
  ids: readonly string[],
  read: (id: string) => AgentEntry | undefined,
): { id: string; text: string } | null {
  for (let index = ids.length - 1; index >= 0; index--) {
    const entry = read(ids[index]!);
    if (entry?.kind !== "assistant_message") continue;
    const text = extract_assistant_text(entry);
    if (text) return { id: entry.id, text };
  }
  return null;
}

/** 按 Unicode 码点截断通知正文，将省略号计入长度。 */
export function truncate_notification_text(text: string): string {
  const points = Array.from(text);
  return points.length <= NOTIFICATION_TEXT_LIMIT
    ? text
    : points.slice(0, NOTIFICATION_TEXT_LIMIT - 1).join("") + "…";
}
