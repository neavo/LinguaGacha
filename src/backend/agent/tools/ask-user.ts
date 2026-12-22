import { Type, type Static } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import {
  AGENT_QUESTION_OPTION_MAX,
  AGENT_QUESTION_OPTION_MIN,
  AGENT_QUESTION_DESCRIPTION_LIMIT,
  AGENT_QUESTION_LABEL_LIMIT,
  AGENT_QUESTION_PROMPT_LIMIT,
  type AgentQuestion,
  type AgentQuestionOption,
} from "../../../shared/agent";
import { define_agent_tool, agent_tool_result, AgentToolError } from "../tool-definition";
import type { AgentQuestionCoordinator } from "../agent-question";

/** `ask_user` 工具参数 Schema，限制单题文本长度与 1–3 个选项。 */
const ASK_USER_PARAMETERS = Type.Object(
  {
    prompt: Type.String({
      minLength: 1,
      maxLength: AGENT_QUESTION_PROMPT_LIMIT,
      description: "用一句话说明需要决定的事项。",
    }),
    description: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: AGENT_QUESTION_DESCRIPTION_LIMIT,
        description: "各选项共用的简短背景或判断标准，不重复问题。",
      }),
    ),
    options: Type.Array(
      Type.Object(
        {
          id: Type.String({ minLength: 1 }),
          label: Type.String({
            minLength: 1,
            maxLength: AGENT_QUESTION_LABEL_LIMIT,
            description: "简短说明选中后要采取的行动或得到的结果。",
          }),
        },
        { additionalProperties: false },
      ),
      {
        description: "选项按推荐顺序排列，每项使用唯一的 `id`。",
        minItems: AGENT_QUESTION_OPTION_MIN,
        maxItems: AGENT_QUESTION_OPTION_MAX,
      },
    ),
  },
  { additionalProperties: false },
);

/** SDK 已按 Schema 校验长度与数量，这里只拒绝去除空白后为空的文本和重复的选项标识。 */
function normalize_question(params: Static<typeof ASK_USER_PARAMETERS>): AgentQuestion {
  const prompt = params.prompt.trim();
  const description = params.description?.trim();
  const options: AgentQuestionOption[] = params.options.map((option) => ({
    id: option.id.trim(),
    label: option.label.trim(),
  }));
  const [first, ...rest] = options; // 解构供非空数组类型收窄，数量由 Schema 保证
  if (
    prompt === "" ||
    description === "" ||
    first === undefined ||
    options.some(({ id, label }) => id === "" || label === "") ||
    new Set(options.map(({ id }) => id)).size !== options.length
  ) {
    throw new AgentToolError({ code: "invalid_question" });
  }
  return {
    prompt,
    ...(description === undefined ? {} : { description }),
    options: [first, ...rest],
  };
}

/** 提问策略由宿主决定，工具统一返回选项、自定义回答或取消。 */
export function create_agent_ask_user_tool(
  question: Pick<AgentQuestionCoordinator, "wait_for_answer">,
): ToolRegistration {
  return define_agent_tool({
    name: "ask_user",
    description: [
      "需要用户通过简短选项确定范围、处理策略或偏好时使用。",
      "",
      "- 用户可选择预设选项、输入自定义内容或取消；倒计时结束时默认采用第 1 项（按推荐顺序排列 `options`）。",
      "- 回执 `outcome` 为 `selected`（含 `optionId`）、`custom`（含 `text`）或 `cancelled`；为 `cancelled` 时暂停依赖该决定的动作，等待用户后续输入。",
    ].join("\n"),
    executionMode: "sequential",
    parameters: ASK_USER_PARAMETERS,
    execute: async (params, api, context) => {
      return agent_tool_result(
        await question.wait_for_answer(api.callId, normalize_question(params), context.abortSignal),
      );
    },
  });
}
