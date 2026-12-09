import path from "node:path";

import { JsonTool } from "../../../shared/utils/json-tool";
import { build_translation_output_format } from "../../../shared/text/translation-output-format";
import { type TranslationPromptLanguage } from "../../../domain/app-language";
import type { TextQualitySnapshot, TextTaskItemRecord } from "../../../shared/text/text-processing";
import type { LLMTextMessage } from "../../llm/llm-types";
import { default_native_fs } from "../../../native/native-fs";
import { TRANSLATION_PROMPT } from "../../../domain/prompt";
import { normalize_setting_snapshot } from "../../../domain/setting";
import {
  DEFAULT_PROJECT_LANGUAGE_SETTINGS,
  type ProjectExecutionSettings,
} from "../../../domain/project-settings";
import { resolve_prompt_template_language } from "../../../domain/app-language";
import { AppError } from "../../../shared/error";
import { format_i18n_message, type LocaleKey } from "../../../shared/i18n";
import { normalize_language_code } from "../../../domain/language";
import type { DedicatedTranslationProvider } from "../../../domain/model";
import type { TranslationRequestItem, TranslationPromptMode } from "./translation-item";
import { format_glossary_entry, type GlossaryEntry } from "../../../shared/quality/glossary";
import {
  build_dedicated_translation_log_preview,
  build_dedicated_translation_prompt,
} from "./dedicated-translation-prompt";

/**
 * 模型输入说明只有中英两套模板语言，与提示词模板同处后端，不进入多语言界面词典。
 */
const PROMPT_BUILDER_TEXT = Object.freeze({
  zh: {
    source: "原文",
    control_character_samples: "控制字符示例（原样保留）：",
    glossary_header: "术语表（根据语境与术语说明采用）<术语原文> -> <术语译文> #<术语说明>:",
    input: "输入（逐条翻译，保留条内换行）：",
    preceding_context: "参考前文（仅供参考）：",
    following_context: "参考后文（仅供参考）：",
  },
  en: {
    source: "Source",
    control_character_samples: "Control character samples (keep as-is):",
    glossary_header:
      "Glossary (apply per context and Term Note) <Original Term> -> <Translated Term> #<Term Note>:",
    input: "Input (translate each entry, keep in-entry line breaks):",
    preceding_context: "Preceding context (for reference only):",
    following_context: "Following context (for reference only):",
  },
} as const satisfies Record<TranslationPromptLanguage, Record<string, string>>);

type PromptBuilderTextKey = keyof (typeof PROMPT_BUILDER_TEXT)["en"];

/**
 * 提示词构造所需的最小配置快照，worker 只读取语言与提示词增强开关
 */
export type PromptBuilderConfig = Pick<
  ProjectExecutionSettings,
  "app_language" | "source_language" | "target_language" | "prompt_enhancement_enable"
>;

/**
 * PromptBuilder 输出给 LLM adapter 的消息和本地日志展示文本
 */
export interface PromptBuildResult {
  messages: LLMTextMessage[];
  console_log: string[];
}

/**
 * worker 侧提示词构造器，读取资源模板并拼接本次 work unit 动态数据
 */
export class PromptBuilder {
  private static readonly template_cache = new Map<string, string>(); // 按资产根和模板身份复用只读文本

  private readonly builtin_root: string; // 当前版本提示词模板根
  private readonly config: PromptBuilderConfig; // 本轮冻结的语言与增强开关
  private readonly quality_snapshot: TextQualitySnapshot; // 工程自定义翻译规则快照
  private readonly activated_glossary_entries: readonly GlossaryEntry[]; // runner 已按原文完成激活

  /**
   * builtin_root 由入口注入，worker 不自行猜测内置资产根
   */
  public constructor(
    builtin_root: string,
    config: Partial<PromptBuilderConfig>,
    quality_snapshot: TextQualitySnapshot,
    activated_glossary_entries: readonly GlossaryEntry[],
  ) {
    // 应用设置归一化不含项目语言，语言沿用执行快照，缺失时使用项目默认值。
    const setting_snapshot = normalize_setting_snapshot(config);
    this.builtin_root = builtin_root;
    this.config = {
      app_language: setting_snapshot.app_language,
      source_language: config.source_language ?? DEFAULT_PROJECT_LANGUAGE_SETTINGS.source_language,
      target_language: config.target_language ?? DEFAULT_PROJECT_LANGUAGE_SETTINGS.target_language,
      prompt_enhancement_enable: setting_snapshot.prompt_enhancement_enable,
    };
    this.quality_snapshot = quality_snapshot;
    this.activated_glossary_entries = activated_glossary_entries;
  }

  /**
   * system 放稳定指令。user 放本次输入、参考文本和术语。
   */
  public generate_prompt(
    items: TranslationRequestItem[],
    mode: TranslationPromptMode,
    samples: string[],
    precedings: TextTaskItemRecord[],
    followings: TextTaskItemRecord[],
  ): PromptBuildResult {
    const instruction_text = this.build_main(mode);
    // 日志回显参考段。待翻译输入由日志 pairs 单独承载。
    const console_log = [
      this.build_context(precedings, "preceding_context"),
      this.build_context(followings, "following_context"),
      this.build_glossary(),
      this.build_control_characters_samples(samples),
    ].filter((section) => section !== "");
    return {
      messages: [
        { role: "system", content: instruction_text },
        {
          role: "user",
          content: [...console_log, this.build_inputs(items, mode)].join("\n\n"),
        },
      ],
      console_log,
    };
  }

  /** 构建专用翻译模型批量正文使用的纯文本中文提示词。 */
  public generate_dedicated_prompt(
    provider: DedicatedTranslationProvider,
    items: readonly TranslationRequestItem[],
    samples: readonly string[] = [],
  ): PromptBuildResult {
    const languages = this.resolve_chinese_languages();
    return build_dedicated_translation_prompt(provider, {
      src: items.map((item) => item.text_src).join("\n"),
      item_count: items.length,
      source_language: languages.source_language,
      target_language: languages.target_language,
      glossary: this.activated_glossary_entries,
      samples,
    });
  }

  /** 生成专用翻译模型在任务启动日志中展示的主指令摘要。 */
  public build_dedicated_log_preview(provider: DedicatedTranslationProvider): string {
    const languages = this.resolve_chinese_languages();
    return build_dedicated_translation_log_preview(
      provider,
      languages.source_language,
      languages.target_language,
    );
  }

  /**
   * 翻译主提示词从自定义快照或资源模板读取
   */
  public build_main(mode: TranslationPromptMode = "text"): string {
    const context = this.resolve_prompt_context();
    const template = ["template", context.prompt_language];
    const prefix = this.read_prompt_text(...template, "prefix.txt");
    const base =
      this.quality_snapshot.translation_prompt_enable &&
      this.quality_snapshot.translation_prompt !== null
        ? this.quality_snapshot.translation_prompt
        : this.read_prompt_text(
            "preset",
            TRANSLATION_PROMPT.default_preset_files[context.prompt_language],
          );
    const enhancement = this.config.prompt_enhancement_enable
      ? this.read_prompt_text(...template, "thinking.txt")
      : "";
    const suffix = this.read_prompt_text(...template, "suffix.txt");
    const sections = [`${prefix}\n${base}`];
    if (enhancement !== "") sections.push(enhancement);
    // 自定义规则和增强段共用最后的输出约束。
    sections.push(suffix);
    return sections
      .join("\n\n")
      .replaceAll("{source_language}", context.source_language)
      .replaceAll("{target_language}", context.target_language)
      .replaceAll(
        "{translation_output_format}",
        build_translation_output_format(mode, context.prompt_language),
      );
  }

  /**
   * 参考上下文只放 user prompt，避免系统指令随上下文变化
   */
  private build_context(items: TextTaskItemRecord[], title: PromptBuilderTextKey): string {
    if (items.length === 0) {
      return "";
    }
    const lines = items.map((item) =>
      String(item.src ?? "")
        .trim()
        .replaceAll("\n", "\\n"),
    );
    return `${this.text(title)}\n${lines.join("\n")}`;
  }

  /**
   * runner 已按原始输入激活术语；这里仅保持顺序并格式化提示词。
   */
  private build_glossary(): string {
    const result = this.activated_glossary_entries.map((entry) => format_glossary_entry(entry));
    return result.length === 0 ? "" : `${this.text("glossary_header")}\n${result.join("\n")}`;
  }

  /**
   * 示例表头自带保留要求，有示例就注入
   */
  private build_control_characters_samples(samples: string[]): string {
    const unique_samples = [...new Set(samples.map((sample) => sample.trim()).filter(Boolean))];
    if (unique_samples.length === 0) {
      return "";
    }
    return `${this.text("control_character_samples")}\n${unique_samples.join(", ")}`;
  }

  /**
   * 翻译输入固定为 jsonline，响应解码器也按此格式优先解析
   */
  private build_inputs(items: TranslationRequestItem[], mode: TranslationPromptMode): string {
    const inputs = items
      .map((item) =>
        JsonTool.stringifyStrict({
          id: item.request_id,
          ...(mode === "actor_text" ? { actor: item.actor_src } : {}),
          text: item.text_src,
        }),
      )
      .join("\n");
    return `${this.text("input")}\n\`\`\`jsonline\n${inputs}\n\`\`\``;
  }

  /**
   * 模型输入说明及其日志回显使用模板语言，避免同一次请求混用 UI 语言。
   */
  private text(key: PromptBuilderTextKey): string {
    return PROMPT_BUILDER_TEXT[resolve_prompt_template_language(this.config.app_language)][key];
  }

  /** 语言名与界面共用词典，按模板语言读取。 */
  private language_name(key: LocaleKey): string {
    const locale =
      resolve_prompt_template_language(this.config.app_language) === "zh" ? "zh-CN" : "en-US";
    return format_i18n_message(locale, key);
  }

  /** 校验并归一化配置的源/目标语言代码，目标语言不允许为 ALL 或非法值。 */
  private resolve_language_codes() {
    const source_code = normalize_language_code(this.config.source_language);
    const target_code = normalize_language_code(this.config.target_language);
    if (target_code === "ALL") {
      throw new AppError("language.unsupported_all_target_language");
    }
    if (target_code === null) {
      throw new AppError("language.invalid_target_language");
    }
    return { source_code, target_code };
  }

  /**
   * 专用翻译模型统一使用中文指令，语言全称固定读取简体中文词典。
   */
  private resolve_chinese_languages(): { source_language: string; target_language: string } {
    const { source_code, target_code } = this.resolve_language_codes();
    return {
      source_language:
        source_code === null || source_code === "ALL"
          ? ""
          : format_i18n_message("zh-CN", `app.language.${source_code}`),
      target_language: format_i18n_message("zh-CN", `app.language.${target_code}`),
    };
  }

  /**
   * 解析提示词语言、源语言占位和目标语言名
   */
  private resolve_prompt_context(): {
    prompt_language: TranslationPromptLanguage;
    source_language: string;
    target_language: string;
  } {
    const prompt_language = resolve_prompt_template_language(this.config.app_language);
    const { source_code, target_code } = this.resolve_language_codes();
    return {
      prompt_language,
      source_language:
        source_code === null || source_code === "ALL"
          ? this.text("source")
          : this.language_name(`app.language.${source_code}`),
      target_language: this.language_name(`app.language.${target_code}`),
    };
  }

  /**
   * worker 同步读取内置模板，按完整路径隔离不同资产根的缓存。
   */
  private read_prompt_text(...parts: string[]): string {
    const template_path = path.join(this.builtin_root, TRANSLATION_PROMPT.directory_name, ...parts);
    const cached = PromptBuilder.template_cache.get(template_path);
    if (cached !== undefined) return cached;
    const text = default_native_fs.read_text_file(template_path).trim();
    PromptBuilder.template_cache.set(template_path, text);
    return text;
  }
}
