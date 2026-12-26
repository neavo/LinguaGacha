import type { LocaleKey, TextResolver } from "./i18n";
import { format_agent_reference } from "./agent-reference";

/** 预置指令追加到 Agent 草稿末尾。选区相对请求正文，由编辑器顺移。 */
export type AgentInputRequest = Readonly<{
  text: string;
  selection?: Readonly<{ from: number; to: number }>;
}>;

type AgentInputStep = Readonly<{ label_key: LocaleKey; skill: string }>; // 单条步骤的文案键与绑定技能名。

// 默认全自动翻译四步流程，空态建议、拖入素材与 CLI 无人值守共用。
const TRANSLATION_STEPS = [
  { label_key: "app.agent_input.steps.glossary", skill: "glossary" },
  { label_key: "app.agent_input.steps.translate", skill: "translation" },
  { label_key: "app.agent_input.steps.review", skill: "translation" },
  { label_key: "app.translation_export.action", skill: "project-operation" },
] as const satisfies readonly AgentInputStep[];

/** 多步骤指令按执行顺序编号，每步附上负责该操作的技能。 */
export function format_agent_input_steps(
  t: TextResolver,
  steps: readonly AgentInputStep[],
): string {
  const lines = steps.map(
    (step, index) =>
      `${index + 1}. ${t(step.label_key)} ${format_agent_reference({ kind: "skill", name: step.skill })}`,
  );
  return `${t("app.agent_input.steps_intro")}\n${lines.join("\n")}`;
}

/** 提示行后接路径行，没有路径时选中占位行，供用户输入或拖入文件替换。 */
export function format_agent_path_request(
  t: TextResolver,
  prompt: string,
  paths: readonly string[],
  suffix = "",
): AgentInputRequest {
  const placeholder = t("app.agent_input.path_placeholder");
  const references = paths.map((path) => format_agent_reference({ kind: "file", path })).join("\n");
  return {
    text: `${prompt}\n${references || placeholder}${suffix ? `\n\n${suffix}` : ""}`,
    ...(paths.length === 0 && {
      selection: { from: prompt.length + 1, to: prompt.length + 1 + placeholder.length },
    }),
  };
}

/** 按默认翻译流程生成编号步骤，供空态建议与默认翻译请求共用。 */
export function format_agent_translation_steps(t: TextResolver): string {
  return format_agent_input_steps(t, TRANSLATION_STEPS);
}

/** 拖入素材与 CLI 无人值守共用翻译指令，路径为空时交给编辑器选中占位行。 */
export function format_agent_translation_request(
  t: TextResolver,
  paths: readonly string[],
): AgentInputRequest {
  return format_agent_path_request(
    t,
    t("app.agent_input.import_sources"),
    paths,
    format_agent_translation_steps(t),
  );
}
