import type { IconNode } from "lucide-react";
import type { AgentSkillSnapshot } from "@shared/agent";
import { AGENT_REFERENCE_NAMES, type AgentReference } from "@shared/agent-reference";
import type { Locale } from "@domain/app-language";

// Lucide 的路径供 React 和 CodeMirror 共用，编辑器无需为引用块挂载 React。
export const agent_reference_icons = {
  skill: [
    [
      "path",
      {
        key: "1",
        d: "M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z",
      },
    ],
    ["path", { key: "2", d: "M20 2v4m-2-2h4" }],
    ["circle", { key: "3", cx: "4", cy: "20", r: "2" }],
  ],
  workspace: [
    ["path", { key: "4", d: "M15 2h-4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8" }],
    [
      "path",
      {
        key: "5",
        d: "M16.706 2.706A2.4 2.4 0 0 0 15 2v5a1 1 0 0 0 1 1h5a2.4 2.4 0 0 0-.706-1.706z",
      },
    ],
    ["path", { key: "6", d: "M5 7a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h8a2 2 0 0 0 1.732-1" }],
  ],
  file: [
    ["path", { key: "7", d: "M4 4a2 2 0 0 1 2-2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" }],
    ["path", { key: "8", d: "M14 2v6h6M8 9h2m-2 4h8m-8 4h8" }],
  ],
  upload: [
    [
      "path",
      {
        key: "9",
        d: "m16 6-8.414 8.586a2 2 0 0 0 2.829 2.829l8.414-8.586a4 4 0 1 0-5.657-5.657l-8.379 8.551a6 6 0 1 0 8.485 8.485l8.379-8.551",
      },
    ],
  ],
  image: [
    ["rect", { key: "10", width: "18", height: "18", x: "3", y: "3", rx: "2" }],
    ["circle", { key: "11", cx: "9", cy: "9", r: "2" }],
    ["path", { key: "12", d: "m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" }],
  ],
  annotation: [
    ["path", { key: "13", d: "M14 14a2 2 0 0 0 2-2V8h-2M8 14a2 2 0 0 0 2-2V8H8" }],
    [
      "path",
      {
        key: "14",
        d: "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z",
      },
    ],
  ],
} satisfies Record<AgentReference["kind"], IconNode>;

/** 将引用拆分为语法壳与内部值分段；只有 `value: true` 的片段参与单行省略。 */
export function format_agent_reference_parts(
  reference: AgentReference,
  label: string,
): { text: string; value: boolean }[] {
  const comment =
    reference.kind === "annotation" ? reference.comment.replace(/\s+/gu, " ").trim() : ""; // 单行展示折叠批注中的换行和多余空白
  const parts = [
    { text: "@" + AGENT_REFERENCE_NAMES[reference.kind] + '("', value: false },
    { text: JSON.stringify(label).slice(1, -1), value: true },
  ];
  if (comment !== "") {
    parts.push(
      { text: '", "', value: false },
      { text: JSON.stringify(comment).slice(1, -1), value: true },
    );
  }
  parts.push({ text: '")', value: false });
  return parts;
}

/** 生成引用块悬停提示：技能附本地化描述，批注展示完整原文与评论，其余展示完整路径。 */
export function describe_agent_reference_tooltip(
  reference: AgentReference,
  skills: readonly AgentSkillSnapshot[],
  locale: Locale,
): string {
  if (reference.kind === "skill") {
    const description = skills.find(({ name }) => name === reference.name)?.displayDescriptions[
      locale
    ];
    return description ? reference.name + "\n" + description : reference.name;
  }
  if (reference.kind === "annotation") {
    return reference.comment
      ? reference.selectedText + "\n\n" + reference.comment
      : reference.selectedText;
  }
  return reference.path;
}

/** 为 CodeMirror 原生引用块构造与 React 侧同源的 SVG 图标节点。 */
export function create_reference_icon_svg(kind: AgentReference["kind"]): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [name, value] of Object.entries({
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  }))
    svg.setAttribute(name, value);
  for (const [tag, { key: _key, ...attributes }] of agent_reference_icons[kind]) {
    const node = document.createElementNS(ns, tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    svg.append(node);
  }
  return svg;
}
