/** 引用只存在于消息正文。参数按 JSON 字符串转义。 */
export type AgentReference =
  | { kind: "file" | "workspace" | "upload" | "image"; path: string }
  | { kind: "skill"; name: string }
  | ({ kind: "annotation" } & AgentResponseAnnotation);

/** 助手回复划词批注的选文与评论。 */
export type AgentResponseAnnotation = { selectedText: string; comment: string };

/** 正文中单个合法引用的字符区间与解析结果。 */
export type AgentReferenceRange = Readonly<{
  from: number;
  to: number;
  marker: string;
  reference: AgentReference;
}>;

/** 各引用类型对应的正文语法前缀名，不含 `@`。 */
export const AGENT_REFERENCE_NAMES = Object.freeze({
  file: "file",
  workspace: "workspace_file",
  upload: "upload_file",
  image: "image",
  skill: "skill",
  annotation: "annotation",
} as const);

/** 按共享协议将引用序列化为单行 `@xxx("...")` 标记。 */
export function format_agent_reference(reference: AgentReference): string {
  const values =
    reference.kind === "annotation"
      ? [reference.selectedText, reference.comment.trim()].filter(
          (value, index) => index === 0 || value !== "",
        )
      : [reference.kind === "skill" ? reference.name : reference.path];
  return (
    "@" +
    AGENT_REFERENCE_NAMES[reference.kind] +
    "(" +
    values.map((value) => JSON.stringify(value)).join(", ") +
    ")"
  );
}

/** 扫描正文中的合法引用范围。非法、转义或尚未完成的引用仍是普通正文。 */
export function find_agent_reference_ranges(text: string): AgentReferenceRange[] {
  const ranges: AgentReferenceRange[] = [];
  const pattern =
    /@(?:(file|workspace_file|upload_file|image|skill)\(("(?:[^"\\\r\n]|\\[^\r\n])*")\)|annotation\(("(?:[^"\\\r\n]|\\[^\r\n])*")(?:[^\S\r\n]*,[^\S\r\n]*("(?:[^"\\\r\n]|\\[^\r\n])*"))?\))/gu;
  for (const match of text.matchAll(pattern)) {
    const from = match.index;
    let slashes = 0; // 前置奇数个反斜杠表示转义的普通文本
    for (let i = from - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
    if (slashes % 2 !== 0) continue;
    let reference: AgentReference;
    try {
      const value = JSON.parse((match[2] ?? match[3])!) as string;
      if (value === "") continue;
      switch (match[1]) {
        case undefined: {
          if (value.trim() === "") continue; // 空白选文不构成有效批注
          const comment = match[4] === undefined ? "" : (JSON.parse(match[4]) as string);
          reference = {
            kind: "annotation",
            selectedText: value,
            comment: comment.trim() === "" ? "" : comment,
          };
          break;
        }
        case "skill":
          reference = { kind: "skill", name: value };
          break;
        default:
          reference = {
            kind:
              match[1] === "workspace_file"
                ? "workspace"
                : match[1] === "upload_file"
                  ? "upload"
                  : match[1] === "image"
                    ? "image"
                    : "file",
            path: value,
          };
      }
    } catch {
      continue; // 编辑中的无效 JSON 转义仍显示为普通正文。
    }
    ranges.push({ from, to: from + match[0].length, marker: match[0], reference });
  }
  return ranges;
}

/** 提取正文中去重后的 `@image` 路径集合，迭代顺序即发送给模型的图片顺序。 */
export function read_agent_image_paths(text: string): Set<string> {
  return new Set(
    find_agent_reference_ranges(text).flatMap(({ reference }) =>
      reference.kind === "image" ? [reference.path] : [],
    ),
  );
}

/** 计算同条消息各引用的短展示名。重名文件先恢复上传后缀，再逐级展开父目录，同一路径共用标签。 */
export function resolve_agent_reference_labels(ranges: readonly AgentReferenceRange[]): string[] {
  const labels = ranges.map(({ reference }) =>
    reference.kind === "skill"
      ? reference.name
      : reference.kind === "annotation"
        ? reference.selectedText.replace(/\s+/gu, " ").trim()
        : reference.path,
  );
  const files = ranges.flatMap(({ reference }, index) => {
    if (reference.kind === "skill" || reference.kind === "annotation") return [];
    const { path } = reference;
    const segments = path.split(/[\\/]+/u).filter(Boolean);
    const basename = segments.at(-1) ?? path;
    // 上传保存名带有 32 位十六进制身份后缀，默认隐去以减少视觉噪点。
    const short =
      reference.kind === "image" || reference.kind === "upload"
        ? basename.replace(/^(.+)_[0-9a-f]{32}(\.[^.]+)?$/u, "$1$2")
        : basename;
    return [
      {
        index,
        segments: segments.length > 0 ? segments : [path],
        identity: path.replace(/[\\/]+$/u, ""),
        short,
        depth: short === basename ? 1 : 0, // 0 表示当前使用去后缀短名，>=1 表示展示末尾段数
      },
    ];
  });

  // 先恢复冲突上传名的身份后缀，再按需展开目录。
  let expanded: boolean;
  do {
    expanded = false;
    for (const file of files) {
      labels[file.index] =
        file.depth === 0 ? file.short : file.segments.slice(-file.depth).join("/");
    }
    const groups = Map.groupBy(files, ({ index }) => labels[index]);
    for (const group of groups.values()) {
      if (group.every(({ identity }) => identity === group[0]!.identity)) continue;
      const has_short_names = group.some(({ depth }) => depth === 0);
      for (const file of group) {
        if ((has_short_names && file.depth !== 0) || file.depth >= file.segments.length) continue;
        file.depth++;
        expanded = true;
      }
    }
  } while (expanded);
  return labels;
}

/** 文件规模只属于候选展示，不进入正文引用。 */
export type AgentFileCandidate =
  | { kind: "workspace"; path: string; count: number }
  | { kind: "upload" | "image"; path: string; size: number };

/** 工作区候选文件列表接口的响应结构。 */
export type AgentFilesResponse = { chatId: string; files: AgentFileCandidate[] };
