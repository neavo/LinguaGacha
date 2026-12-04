import { normalize_search_models } from "./search";
import {
  is_json_record,
  read_json_boolean,
  read_json_integer,
  read_json_number,
  read_json_record,
  type JsonRecord,
  type JsonValue,
} from "./json";
import { normalize_app_language, type AppLanguage } from "./app-language";
import { normalize_model_selection } from "./model";
import { normalize_agent_skill_settings } from "./agent-skill-settings";

export {
  ALL_LANGUAGE_CODE,
  LANGUAGE_CODES,
  SOURCE_LANGUAGE_CODES,
  TARGET_LANGUAGE_CODES,
  has_language_character,
  is_language_character,
  normalize_language_code,
  normalize_source_language_code,
  normalize_target_language_code,
  type ConfiguredSourceLanguageCode,
  type LanguageCode,
  type SourceLanguageCode,
  type TargetLanguageCode,
} from "./language";

export const CONTEXT_LINES_THRESHOLD_MIN = 0;
export const CONTEXT_LINES_THRESHOLD_MAX = 9_999_999;

export const PROJECT_SAVE_MODES = ["MANUAL", "FIXED", "SOURCE"] as const; // ProjectSaveMode 是项目保存位置策略，页面和设置服务都从这里取合法值

export type ProjectSaveMode = (typeof PROJECT_SAVE_MODES)[number];
export const TRANSLATION_SAVE_MODES = ["MANUAL", "FIXED", "PROJECT"] as const; // 译文以工程文件作为相对位置基准。
export type TranslationSaveMode = (typeof TRANSLATION_SAVE_MODES)[number];
/** 在页面输入和设置读取处收窄译文保存模式。 */
export function is_translation_save_mode(value: unknown): value is TranslationSaveMode {
  return TRANSLATION_SAVE_MODES.includes(value as TranslationSaveMode);
}
/** 应用级工程写入审批偏好，跨对话、工程和应用重启保留。 */
export const AGENT_APPROVAL_MODES = ["manual", "auto"] as const;
export type AgentApprovalMode = (typeof AGENT_APPROVAL_MODES)[number];
type SettingKey = keyof SettingSnapshot;

/** 最近工程的展示名从路径生成，时间保留落盘文本。 */
export type RecentProjectSetting = { path: string; name: string; updated_at: string };

/** 快照的字段和缺省值共同定义公开边界，模型与技能设置仅用于持久化。 */
const SNAPSHOT_DEFAULTS = {
  agent_approval_mode: "manual" as AgentApprovalMode,
  app_language: "ZH" as AppLanguage,
  project_save_mode: "MANUAL" as ProjectSaveMode,
  project_fixed_path: "",
  translation_save_mode: "PROJECT" as TranslationSaveMode,
  translation_fixed_path: "",
  output_folder_open_on_finish: false,
  request_timeout: 180,
  preceding_lines_threshold: 0,
  following_lines_threshold: 0,
  prompt_enhancement_enable: true,
  glossary_default_preset: "",
  text_preserve_default_preset: "",
  pre_translation_replacement_default_preset: "",
  post_translation_replacement_default_preset: "",
  translation_custom_prompt_default_preset: "",

  recent_projects: [] as RecentProjectSetting[],
};
export type SettingSnapshot = typeof SNAPSHOT_DEFAULTS;
export const SETTING_KEYS = Object.keys(SNAPSHOT_DEFAULTS) as SettingKey[];
export const DEFAULT_SETTING: SettingSnapshot & JsonRecord = {
  ...SNAPSHOT_DEFAULTS,
  model_selection: normalize_model_selection({}),
  search_models: normalize_search_models(null),
  providers: null,
  models: null,
  agent_skills: { disabled: { builtin: [], user: [] }, user_order: [] },
  agent_personality: null,
};

const PROJECT_SAVE_MODE_SET = new Set<ProjectSaveMode>(PROJECT_SAVE_MODES);

// 旧文风预设没有等价替代项。清空默认引用，避免新建工程反复读取失效文件。
const REMOVED_TRANSLATION_PROMPT_PRESETS = new Set([
  "builtin:01_文言文风格.txt",
  "builtin:01_pre_modern_style.txt",
  "builtin:02_文学措辞风格.txt",
  "builtin:02_literary_diction_style.txt",
]);

/**
 * `Setting` 是 `userdata/config.json` 的业务实体。
 */
export class Setting {
  public readonly data: JsonRecord; // 设置快照只消费白名单字段。

  /** 保存从 JSON 归一后的设置字段。 */
  private constructor(data: JsonRecord) {
    this.data = data;
  }

  /**
   * 读取已知设置字段。仅缺失 `app_language` 时采用传入的默认语言。
   */
  public static from_json(payload: unknown, default_app_language: AppLanguage = "ZH"): Setting {
    const setting: JsonRecord = { ...DEFAULT_SETTING, app_language: default_app_language };
    if (is_json_record(payload)) {
      for (const [key, value] of Object.entries(payload)) {
        if (key in DEFAULT_SETTING) {
          setting[key] = Setting.normalize_value(key, value);
        }
      }
    }
    return new Setting(setting);
  }

  /**
   * 输出完整设置文件形状，新结构落盘后移除历史 `models` 键避免残留。
   */
  public to_json(): JsonRecord {
    const result = { ...this.data };
    if (result["providers"] !== null && result["providers"] !== undefined) {
      delete result["models"];
    }
    return result;
  }

  /**
   * 构建渲染进程可见设置快照，隔离 config.json 历史内部形状
   */
  public to_snapshot(): SettingSnapshot {
    return normalize_setting_snapshot(this.data);
  }

  /**
   * 更新单个白名单设置字段，未知 key 不改变设置文件
   */
  public with_setting_value(key: string, value: JsonValue): Setting {
    if (!SETTING_KEYS.includes(key as SettingKey)) {
      return this;
    }
    return new Setting({
      ...this.data,
      [key]: Setting.normalize_value(key, value),
    });
  }

  /**
   * 追加最近项目时集中处理去重、截断、展示名和本地时间戳
   */
  public with_recent_project_added(project_path: string, timestamp: string): Setting {
    if (project_path === "") {
      return this;
    }
    const filtered_items = this.read_recent_projects().filter((item) => item.path !== project_path);
    filtered_items.unshift({
      path: project_path,
      name: build_recent_project_display_name(project_path),
      updated_at: timestamp,
    });
    return new Setting({
      ...this.data,
      recent_projects: filtered_items.slice(0, 10) as unknown as JsonValue,
    });
  }

  /**
   * 移除最近项目时保持列表项结构稳定，避免页面收到坏对象
   */
  public with_recent_project_removed(project_path: string): Setting {
    return new Setting({
      ...this.data,
      recent_projects: this.read_recent_projects().filter(
        (item) => item.path !== project_path,
      ) as unknown as JsonValue,
    });
  }

  /** 改名保留原记录的位置和访问时间。记录已被移除时返回 `null`。 */
  public with_recent_project_path_changed(
    previous_path: string,
    next_path: string,
  ): Setting | null {
    const items = this.read_recent_projects();
    const index = items.findIndex(({ path }) => path === previous_path);
    if (index < 0) return null;
    if (previous_path === next_path) return this;
    const updated_items = items.flatMap((item, item_index) => {
      if (item_index === index)
        return [{ ...item, path: next_path, name: build_recent_project_display_name(next_path) }];
      return item.path === previous_path || item.path === next_path ? [] : [item];
    });
    return new Setting({ ...this.data, recent_projects: updated_items as unknown as JsonValue });
  }

  /**
   * 读取最近项目列表，兼容旧设置中的缺失字段
   */
  public read_recent_projects(): RecentProjectSetting[] {
    return normalize_recent_project_settings(this.data["recent_projects"]);
  }

  /**
   * 归一设置字段，防止未知类型写入设置文件
   */
  public static normalize_value(key: string, value: JsonValue): JsonValue {
    if (
      key === "translation_custom_prompt_default_preset" &&
      typeof value === "string" &&
      REMOVED_TRANSLATION_PROMPT_PRESETS.has(value)
    )
      return "";
    if (key === "agent_approval_mode") return normalize_agent_approval_mode(value);
    if (key === "agent_personality") return typeof value === "string" ? value : null;
    if (key === "agent_skills") return normalize_agent_skill_settings(value);
    if (key === "app_language") {
      return normalize_app_language(value);
    }
    if (key === "project_save_mode") {
      return Setting.normalize_project_save_mode(value);
    }
    if (key === "translation_save_mode") {
      return is_translation_save_mode(value) ? value : "PROJECT";
    }
    if (key === "recent_projects") {
      return normalize_recent_project_settings(value) as unknown as JsonValue;
    }
    if (key === "search_models") return normalize_search_models(value);
    if (key === "model_selection") {
      return normalize_model_selection(value) as unknown as JsonValue;
    }
    if (key === "preceding_lines_threshold" || key === "following_lines_threshold") {
      return normalize_context_lines_threshold(value);
    }
    const default_value = DEFAULT_SETTING[key];
    if (typeof default_value === "boolean") {
      return read_json_boolean(value, Boolean(DEFAULT_SETTING[key]));
    }
    if (typeof default_value === "number") {
      return read_json_number(value, Number(DEFAULT_SETTING[key] ?? 0));
    }
    if (key in DEFAULT_SETTING && key !== "models" && key !== "providers") {
      return String(value ?? DEFAULT_SETTING[key] ?? "");
    }
    return value;
  }

  /**
   * 缺失或未知保存模式按历史手动保存策略处理
   */
  public static normalize_project_save_mode(value: unknown): ProjectSaveMode {
    return is_project_save_mode(value) ? value : "MANUAL";
  }
}

// 项目保存模式写入设置前先确认合法值，避免页面草稿值落盘
export function is_project_save_mode(value: unknown): value is ProjectSaveMode {
  return PROJECT_SAVE_MODE_SET.has(value as ProjectSaveMode);
}

/** 写入拒绝非法模式。读取配置时补默认值。 */
export function is_agent_approval_mode(value: unknown): value is AgentApprovalMode {
  return AGENT_APPROVAL_MODES.includes(value as AgentApprovalMode);
}

/** 旧配置缺失或存储值无效时使用手动审批。 */
export function normalize_agent_approval_mode(value: unknown): AgentApprovalMode {
  return is_agent_approval_mode(value) ? value : "manual";
}

/**
 * 渲染进程、主进程和 worker 的设置快照只从这一处补默认值和收窄类型
 */
export function normalize_setting_snapshot(value: unknown): SettingSnapshot {
  const record = read_json_record(value);
  return Object.fromEntries(
    SETTING_KEYS.map((key) => {
      const normalized = Setting.normalize_value(key, record[key] ?? DEFAULT_SETTING[key]);
      // 落盘文本保留用户输入，公开快照裁剪路径与预设名。
      return [key, typeof normalized === "string" ? String(normalized).trim() : normalized];
    }),
  ) as SettingSnapshot;
}

/** 新增和读取记录共用文件名规则，保留扩展名并兼容两种路径分隔符。 */
function build_recent_project_display_name(project_path: string): string {
  return project_path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? "";
}

/** 展示名始终取自路径，使旧记录读取后立即显示完整文件名。 */
function normalize_recent_project_settings(value: unknown): RecentProjectSetting[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter(is_json_record)
    .map((item) => {
      const path = String(item["path"] ?? "").trim();
      return {
        path,
        name: build_recent_project_display_name(path),
        updated_at: String(item["updated_at"] ?? "").trim(),
      };
    })
    .filter((item) => item.path !== "");
}

export const normalize_project_save_mode = Setting.normalize_project_save_mode;

/** 前后文共用整数边界，旧小数沿用截断口径。 */
export function normalize_context_lines_threshold(value: unknown): number {
  return Math.min(
    CONTEXT_LINES_THRESHOLD_MAX,
    Math.max(CONTEXT_LINES_THRESHOLD_MIN, read_json_integer(value, 0)),
  );
}
