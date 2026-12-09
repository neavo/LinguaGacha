import type { DedicatedTranslationProvider } from "../../../domain/model";
import { format_glossary_entry, type GlossaryEntry } from "../../../shared/quality/glossary";
import type { LLMTextMessage } from "../../llm/llm-types";

const MODEL_TEST_SOURCE_TEXT = "魔導具師ダリヤはうつむかない"; // 连通性测试固定日文样本

/** 专用翻译模型提示词构造输入，语言全称均已按简体中文词典解析。 */
export type DedicatedTranslationPromptInput = Readonly<{
  src: string; // 本次待翻译的纯文本正文，多条以换行拼接
  item_count: number; // 本次请求的条目数量，用于判断是否需要行对齐约束
  source_language: string; // 中文源语言全称，空串表示未限定源语言（ALL）
  target_language: string; // 中文目标语言全称
  glossary: readonly GlossaryEntry[]; // 当前批次已激活的术语表
  samples: readonly string[]; // 当前批次提取的控制字符与占位符样本
}>;

/** 专用翻译模型提示词构造输出。 */
export type DedicatedTranslationPromptResult = {
  messages: LLMTextMessage[]; // 发往 LLM 的消息序列，专用模型均不附带 system 消息
  console_log: string[]; // 回显到翻译任务日志的术语与约束摘要
};

/** 单个专用翻译模型的中文指令构造策略，预览与无约束请求共用同一基础指令。 */
type DedicatedTranslationStrategy = Readonly<{
  build_default_instruction(source_language: string, target_language: string): string; // 无约束默认指令，也作为任务启动日志预览
  build_prompt(input: DedicatedTranslationPromptInput): DedicatedTranslationPromptResult; // 构建单次纯文本请求消息与日志摘要
}>;

/** 三类专用翻译模型均无系统提示词，统一按各自官方对齐的中文用户指令构造。 */
const DEDICATED_TRANSLATION_STRATEGIES: Readonly<
  Record<DedicatedTranslationProvider, DedicatedTranslationStrategy>
> = Object.freeze({
  sakura: {
    build_default_instruction() {
      return "将下面的日文文本翻译成中文：";
    },
    build_prompt(input) {
      // Sakura 2.0 术语采用无空格箭头格式（src->dst #备注），且无 system prompt。
      const glossary = input.glossary
        .map((entry) => format_glossary_entry(entry).replace(" -> ", "->"))
        .join("\n");
      const content =
        glossary === ""
          ? `${this.build_default_instruction("", "")}\n${input.src}`
          : `根据以下术语表（可以为空）：\n${glossary}\n将下面的日文文本根据对应关系和备注翻译成中文：\n${input.src}`;
      return {
        messages: [{ role: "user", content }],
        console_log: glossary === "" ? [] : [glossary],
      };
    },
  },

  "index-translate": {
    build_default_instruction(source_language, target_language) {
      return `请将以下${source_language}文本翻译为${target_language}，直接输出翻译结果，不要进行任何解释：`;
    },
    build_prompt(input) {
      const constraints: string[] = []; // instTrans 结构化约束条目，按硬约束到软约束顺序组装
      const console_log: string[] = []; // 只记录术语与占位符等动态规则，不重复回显固定换行约束
      if (input.glossary.length > 0) {
        const mappings = input.glossary.map((entry) => `${entry.src}→${entry.dst}`).join("、");
        const term_rule = `【硬性要求】专名/术语对照: ${mappings}`;
        constraints.push(term_rule);
        console_log.push(term_rule);
        const notes = input.glossary
          .filter((entry) => entry.info.trim() !== "")
          .map((entry) => `${entry.src}→${entry.dst}（${entry.info.trim()}）`);
        if (notes.length > 0) {
          const note_rule = `【注意】术语备注: ${notes.join("；")}`;
          constraints.push(note_rule);
          console_log.push(note_rule);
        }
      }
      const unique_samples = [...new Set(input.samples.map((s) => s.trim()).filter(Boolean))];
      if (unique_samples.length > 0) {
        const sample_rule = `【硬性要求】保留源文中的占位符与控制字符不变: ${unique_samples.join("、")}`;
        constraints.push(sample_rule);
        console_log.push(sample_rule);
      }
      if (input.item_count > 1) {
        constraints.push("【硬性要求】保留源文的分段与换行结构不变，逐行对应翻译");
      }

      const content =
        constraints.length > 0
          ? [
              `请将以下${input.source_language}文本翻译成${input.target_language}，并且严格遵循所有约束要求。`,
              `【源文】\n${input.src}`,
              `【约束要求】\n${constraints.map((line, index) => `${index + 1}. ${line}`).join("\n")}`,
              "只输出译文，不要有任何额外说明。",
            ].join("\n\n")
          : `${this.build_default_instruction(input.source_language, input.target_language)}\n\n${input.src}`;

      return {
        messages: [{ role: "user", content }],
        console_log,
      };
    },
  },

  "hy-mt3": {
    build_default_instruction(_source_language, target_language) {
      return `将以下文本翻译为${target_language}，注意只需要输出翻译后的结果，不要额外解释：`;
    },
    build_prompt(input) {
      const instruction = this.build_default_instruction(
        input.source_language,
        input.target_language,
      );
      if (input.glossary.length === 0) {
        return {
          messages: [{ role: "user", content: `${instruction}\n\n${input.src}` }],
          console_log: [],
        };
      }
      const glossary = input.glossary.map((entry) => `${entry.src} 翻译成 ${entry.dst}`).join("\n");
      return {
        messages: [
          {
            role: "user",
            content: `参考下面的翻译：\n${glossary}\n${instruction}\n\n${input.src}`,
          },
        ],
        console_log: [glossary],
      };
    },
  },
});

/** 构造专用翻译模型单次纯文本翻译请求消息。 */
export function build_dedicated_translation_prompt(
  provider: DedicatedTranslationProvider,
  input: DedicatedTranslationPromptInput,
): DedicatedTranslationPromptResult {
  return DEDICATED_TRANSLATION_STRATEGIES[provider].build_prompt(input);
}

/** 生成批量翻译启动日志展示的主指令预览。 */
export function build_dedicated_translation_log_preview(
  provider: DedicatedTranslationProvider,
  source_language: string,
  target_language: string,
): string {
  return DEDICATED_TRANSLATION_STRATEGIES[provider].build_default_instruction(
    source_language,
    target_language,
  );
}

/** 复用同一策略表构造模型页连通性测试消息，避免重复硬编码专用提示词。 */
export function build_dedicated_translation_test_messages(
  provider: DedicatedTranslationProvider,
): LLMTextMessage[] {
  return build_dedicated_translation_prompt(provider, {
    src: MODEL_TEST_SOURCE_TEXT,
    item_count: 1,
    source_language: "日文",
    target_language: "中文",
    glossary: [],
    samples: [],
  }).messages;
}
