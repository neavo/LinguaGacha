import {
  AGENT_SKILL_LOCALES_DIR,
  AGENT_SKILL_MAIN_FILE,
  AGENT_SKILL_UI_FILE,
} from "../../shared/agent-skills";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { read_agent_skill_metadata } from "./agent-skill-document";

import { is_json_record } from "../../domain/json";
import {
  normalize_agent_skill_settings,
  type AgentSkillSettings,
} from "../../domain/agent-skill-settings";
import type { AgentSkillSource } from "../../shared/agent-skills";
import {
  default_native_fs,
  is_not_found_error,
  is_within_directory,
  type NativeFs,
} from "../../native/native-fs";
import {
  create_agent_skill_display_descriptions,
  type AgentSkillDisplayDescriptions,
} from "../../shared/agent";
import { LOCALES, resolve_overlay_locales, type Locale } from "../../domain/app-language";
import type { AppPathService } from "../app/app-path-service";
import type { LogManager } from "../log/log-manager";
import { t_main_log } from "../log/log-text";

type AgentSkillUi = {
  visible: boolean; // 是否进入用户的技能引用补全。
  order?: number; // 内置展示顺序，缺失时按名称追加；用户顺序由应用偏好拥有
  displayDescriptions: AgentSkillDisplayDescriptions;
};

/** 名称是逻辑身份，文件路径只负责定位原包。 */
export type AgentSkillDefinition = AgentSkillUi & {
  name: string;
  description: string;
  localizedDescriptions?: Partial<Record<Locale, string>>; // 各语言 SKILL.md 覆盖层提取的模型可见描述。
  filePath: string;
  disableModelInvocation: boolean;
};

type AgentSkillCatalogDefinition = Pick<
  AgentSkillDefinition,
  "name" | "description" | "disableModelInvocation"
> & {
  displayDescriptions?: Partial<Record<Locale, string>>;
  localizedDescriptions?: Partial<Record<Locale, string>>;
};

export type AgentSkillLog = Pick<LogManager, "warning">;
type AgentSkillNativeFs = Pick<NativeFs, "read_dirents" | "read_text_file" | "real_path" | "stat">;
export type AgentSkillPaths = Pick<
  AppPathService,
  "get_agent_builtin_skill_dir" | "get_agent_user_skill_dir"
>;

export type AgentSkillPackage = {
  definition: AgentSkillDefinition; // 会话读取所需的包与元数据。
  source: AgentSkillSource; // 偏好身份与同名覆盖优先级。
  userManageable: boolean; // 不可管理的内置包保留运行时名称，独立于用户偏好。
};

/** 扫描技能并按偏好选择每个名称的启用来源。 */
export function load_agent_skills(
  paths: AgentSkillPaths,
  log_manager: AgentSkillLog,
  settings: AgentSkillSettings = normalize_agent_skill_settings(undefined),
  native_fs: AgentSkillNativeFs = default_native_fs,
): AgentSkillDefinition[] {
  const packages = scan_agent_skills(paths, log_manager, native_fs);
  return select_agent_skills(packages, settings);
}

/** 管理命令与会话读取共用启用、同名覆盖和排序规则。 */
export function select_agent_skills(
  packages: readonly AgentSkillPackage[],
  settings: AgentSkillSettings,
): AgentSkillDefinition[] {
  const selected = new Map<string, AgentSkillPackage>(); // 每个名称只绑定一个启用包。
  // 不可管理的内置包保留名称，其余按启停偏好和用户包优先级选择。
  for (const item of packages) {
    const { name } = item.definition;
    if (item.userManageable && settings.disabled[item.source].includes(name)) continue;
    const current = selected.get(name);
    if (!current || !item.userManageable || (current.userManageable && item.source === "user"))
      selected.set(name, item);
  }
  return sort_agent_skill_packages([...selected.values()], settings).map((item) => item.definition);
}

/** 按来源保留首个有效同名包，跨来源覆盖由选择函数处理。 */
export function scan_agent_skills(
  paths: AgentSkillPaths,
  log_manager: AgentSkillLog,
  native_fs: AgentSkillNativeFs = default_native_fs,
): AgentSkillPackage[] {
  const skills: AgentSkillPackage[] = [];
  for (const source of ["builtin", "user"] as const) {
    const root =
      source === "builtin" ? paths.get_agent_builtin_skill_dir() : paths.get_agent_user_skill_dir();
    const names = new Map<string, string>(); // 按路径顺序保留首个有效同名包。
    for (const filePath of discover_skill_files(root, log_manager, native_fs).sort((a, b) =>
      a.localeCompare(b),
    )) {
      let metadata: ReturnType<typeof read_agent_skill_metadata>;
      try {
        metadata = read_agent_skill_metadata(
          native_fs.read_text_file(filePath),
          path.basename(path.dirname(filePath)),
        );
      } catch (error) {
        log_skill_failure(log_manager, error, { path: filePath, phase: "metadata" });
        continue;
      }
      const previous = names.get(metadata.name);
      if (previous) {
        log_skill_failure(log_manager, "技能名称重复，已跳过后发现的技能", {
          name: metadata.name,
          path: filePath,
          selected: previous,
        });
        continue;
      }
      names.set(metadata.name, filePath);
      const { name, description, disableModelInvocation } = metadata;
      const localized_descriptions = load_localized_descriptions(
        filePath,
        name,
        log_manager,
        native_fs,
      );
      const skill = {
        name,
        description,
        // 仅在存在本地化覆盖时挂载，保持无覆盖层技能对象形状稳定。
        ...(Object.keys(localized_descriptions).length > 0
          ? { localizedDescriptions: localized_descriptions }
          : {}),
        disableModelInvocation,
        filePath: filePath.replaceAll("\\", "/"),
      };
      const { userManageable, ...ui } = load_skill_ui(skill, log_manager, native_fs);
      skills.push({
        source,
        definition: { ...skill, ...ui },
        userManageable: source === "user" || userManageable,
      });
    }
  }
  return skills;
}

const SKILL_SCAN_MAX_DEPTH = 6;
const SKILL_SCAN_MAX_DIRECTORIES = 2_000;
const SKILL_SCAN_MAX_ENTRIES = 20_000;

/** 有界遍历已授权根，真实路径去重同时阻止目录链接循环。 */
function discover_skill_files(root: string, log: AgentSkillLog, fs: AgentSkillNativeFs): string[] {
  const files: string[] = [];
  const visited = new Set<string>(); // 同一真实目录只扫描一次，链接循环在此终止。
  let entries_read = 0; // 每个资源根共用目录项额度。
  let limit_reported = false; // 每个根的额度诊断只记录一次。
  /** 记录一次遍历裁剪原因，已发现的技能仍交付调用方。 */
  const report_limit = (): void => {
    if (limit_reported) return;
    limit_reported = true;
    log_skill_failure(log, "技能扫描已到达遍历上限", { path: root, phase: "discovery" });
  };
  let real_root: string;
  try {
    real_root = fs.real_path(root);
  } catch (error) {
    if (!is_not_found_error(error))
      log_skill_failure(log, error, { path: root, phase: "discovery" });
    return files;
  }
  /** 沿链接解析目标，资源授权始终以真实根目录判定。 */
  const check_inside = (target: string): string => {
    const real = fs.real_path(target);
    if (!is_within_directory(real_root, real))
      throw new Error("Skill path resolves outside its resource root.");
    return real;
  };
  /** 按名称遍历所有候选，单个分支失败不阻断其他目录。 */
  const walk = (directory: string, depth: number): void => {
    if (
      depth > SKILL_SCAN_MAX_DEPTH ||
      visited.size >= SKILL_SCAN_MAX_DIRECTORIES ||
      entries_read >= SKILL_SCAN_MAX_ENTRIES
    ) {
      report_limit();
      return;
    }
    try {
      const real = check_inside(directory);
      if (visited.has(real)) return;
      visited.add(real);
      const entries = fs.read_dirents(directory).sort((a, b) => a.name.localeCompare(b.name));
      // 当前目录已存在 SKILL.md 时属于技能包根，跳过 locales 避免将多语言覆盖层误扫为独立技能。
      const has_main_file = entries.some((entry) => {
        if (entry.name !== AGENT_SKILL_MAIN_FILE) return false;
        if (entry.isFile()) return true;
        if (!entry.isSymbolicLink()) return false;
        try {
          return fs.stat(path.join(directory, entry.name)).isFile();
        } catch {
          // 符号链接目标异常会在下方条目循环中记录 discovery 诊断。
          return false;
        }
      });
      for (const entry of entries) {
        if (++entries_read > SKILL_SCAN_MAX_ENTRIES) {
          report_limit();
          break;
        }
        const target = path.join(directory, entry.name);
        try {
          if (entry.name === AGENT_SKILL_MAIN_FILE && fs.stat(target).isFile()) {
            check_inside(target);
            files.push(target);
          } else if (
            !(has_main_file && entry.name.toLowerCase() === AGENT_SKILL_LOCALES_DIR) &&
            !entry.name.startsWith(".") &&
            (entry.isDirectory() || entry.isSymbolicLink()) &&
            fs.stat(target).isDirectory()
          ) {
            walk(target, depth + 1);
          }
        } catch (error) {
          log_skill_failure(log, error, { path: target, phase: "discovery" });
        }
      }
    } catch (error) {
      log_skill_failure(log, error, { path: directory, phase: "discovery" });
    }
  };
  walk(root, 0);
  return files;
}

/** 技能加载各阶段共用固定提示，异常与诊断详情交给日志系统呈现。 */
function log_skill_failure(
  log: AgentSkillLog,
  error: unknown,
  context: Record<string, unknown>,
): void {
  log.warning(t_main_log("app.diagnostic.agent.skill_load_failed"), {
    source: "agent",
    error,
    context,
  });
}

/** 内置顺序由资源决定，用户顺序由偏好决定；未排序的新技能按名称追加。 */
export function sort_agent_skill_packages(
  skills: readonly AgentSkillPackage[],
  settings: AgentSkillSettings,
): AgentSkillPackage[] {
  const user_order = new Map(settings.user_order.map((name, index) => [name, index]));
  // 两种顺序分别归资源和用户偏好拥有，缺省项统一追加。
  const rank = (skill: AgentSkillPackage): number =>
    skill.source === "builtin"
      ? (skill.definition.order ?? Number.MAX_SAFE_INTEGER)
      : (user_order.get(skill.definition.name) ?? Number.MAX_SAFE_INTEGER);
  return skills.toSorted((left, right) => {
    if (left.source !== right.source) return left.source === "builtin" ? -1 : 1;
    return rank(left) - rank(right) || left.definition.name.localeCompare(right.definition.name);
  });
}

/** 产品只注入能力事实，skill 路由规则由 system prompt 唯一拥有。 */
export function format_agent_skills_for_system_prompt(
  skills: readonly AgentSkillCatalogDefinition[],
  locale?: Locale,
): string {
  const model_skills = skills.filter((skill) => !skill.disableModelInvocation);
  if (model_skills.length === 0) return "";
  return [
    "<available_skills>",
    ...model_skills.flatMap((skill) => [
      "  <skill>",
      `    <name>${escape_agent_skill_xml(skill.name)}</name>`,
      `    <description>${escape_agent_skill_xml(resolve_agent_skill_description(skill, locale))}</description>`,
      "  </skill>",
    ]),
    "</available_skills>",
  ].join("\n");
}

/** 按本地化 SKILL.md、非默认 UI 描述与根描述优先级选择模型目录描述。 */
function resolve_agent_skill_description(
  skill: AgentSkillCatalogDefinition,
  locale: Locale = "zh-CN",
): string {
  if (locale === "zh-CN") return skill.localizedDescriptions?.["zh-CN"] ?? skill.description;
  const overlay_locales = resolve_overlay_locales(locale);
  for (const candidate of overlay_locales) {
    const localized = skill.localizedDescriptions?.[candidate];
    if (localized) return localized;
  }
  // load_skill_ui 会用根 description 填充未配置的语言，必须排除未覆盖的默认回填值。
  for (const candidate of overlay_locales) {
    const display = skill.displayDescriptions?.[candidate];
    if (display && display !== skill.description) return display;
  }
  return skill.description;
}

/** 读取各语言覆盖层 SKILL.md 的 description；越界、同名不匹配或损坏仅跳过该覆盖层。 */
function load_localized_descriptions(
  file_path: string,
  skill_name: string,
  log_manager: AgentSkillLog,
  native_fs: AgentSkillNativeFs,
): Partial<Record<Locale, string>> {
  const descriptions: Partial<Record<Locale, string>> = {};
  const skill_dir = path.dirname(file_path);
  let real_skill_dir: string;
  try {
    real_skill_dir = native_fs.real_path(skill_dir);
  } catch (error) {
    log_skill_failure(log_manager, error, { path: skill_dir, phase: "metadata" });
    return descriptions;
  }
  for (const locale of LOCALES) {
    const overlay_path = path.join(
      skill_dir,
      AGENT_SKILL_LOCALES_DIR,
      locale,
      AGENT_SKILL_MAIN_FILE,
    );
    let real_overlay: string;
    try {
      real_overlay = native_fs.real_path(overlay_path);
    } catch (error) {
      if (!is_not_found_error(error)) {
        log_skill_failure(log_manager, error, { path: overlay_path, phase: "metadata" });
      }
      continue;
    }
    if (!is_within_directory(real_skill_dir, real_overlay)) {
      log_skill_failure(
        log_manager,
        new Error("Skill locale overlay resolves outside its skill directory."),
        { path: overlay_path, phase: "metadata" },
      );
      continue;
    }
    let metadata: ReturnType<typeof read_agent_skill_metadata>;
    try {
      metadata = read_agent_skill_metadata(native_fs.read_text_file(real_overlay), skill_name);
    } catch (error) {
      log_skill_failure(log_manager, error, { path: overlay_path, phase: "metadata" });
      continue;
    }
    if (metadata.name !== skill_name) {
      log_skill_failure(
        log_manager,
        new Error("Skill locale overlay name does not match root skill."),
        {
          path: overlay_path,
          phase: "metadata",
          expectedName: skill_name,
          actualName: metadata.name,
        },
      );
      continue;
    }
    descriptions[locale] = metadata.description;
  }
  return descriptions;
}

/** 技能地址始终指向原包根目录，供资源读取和脚本导入使用。 */
export function agent_skill_base_url(file_path: string): string {
  return pathToFileURL(path.dirname(file_path) + path.sep).href;
}

/** 只转义 XML 结构字段；skill 正文保持原始 Markdown。 */
function escape_agent_skill_xml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * 同目录 ui.json 定义用户管理、补全可见性、顺序和描述。缺失或无效时回退到默认值。
 */
function load_skill_ui(
  skill: Pick<AgentSkillDefinition, "description" | "filePath">,
  log_manager: AgentSkillLog,
  native_fs: AgentSkillNativeFs,
): AgentSkillUi & Pick<AgentSkillPackage, "userManageable"> {
  const fallback = {
    visible: true,
    userManageable: true,
    displayDescriptions: create_agent_skill_display_descriptions(skill.description),
  };
  const file_path = path.join(path.dirname(skill.filePath), AGENT_SKILL_UI_FILE);
  let text: string;
  try {
    text = native_fs.read_text_file(file_path);
  } catch (error) {
    // 显示配置可省略；其它加载失败记录后使用默认配置。
    if (!is_not_found_error(error)) log_skill_failure(log_manager, error, { path: file_path });
    return fallback;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    log_skill_failure(log_manager, error, { path: file_path });
    return fallback;
  }

  if (!is_json_record(parsed)) {
    log_skill_failure(log_manager, "技能显示配置无效，已使用默认配置", { path: file_path });
    return fallback;
  }
  const visible = parsed["visible"];
  const user_manageable = parsed["userManageable"];
  const order = parsed["order"];
  const descriptions = parsed["displayDescriptions"];
  const description_record = is_json_record(descriptions) ? descriptions : null;
  const description_entries = description_record === null ? [] : Object.entries(description_record);
  if (
    Object.keys(parsed).length === 0 ||
    Object.keys(parsed).some(
      (key) =>
        key !== "visible" &&
        key !== "userManageable" &&
        key !== "order" &&
        key !== "displayDescriptions",
    ) ||
    (visible !== undefined && typeof visible !== "boolean") ||
    (user_manageable !== undefined && typeof user_manageable !== "boolean") ||
    (order !== undefined &&
      (typeof order !== "number" || !Number.isSafeInteger(order) || order < 0)) ||
    (descriptions !== undefined && description_record === null) ||
    description_entries.some(
      ([locale, description]) =>
        !LOCALES.some((supported_locale) => supported_locale === locale) ||
        typeof description !== "string" ||
        description.trim() === "",
    )
  ) {
    log_skill_failure(log_manager, "技能显示配置无效，已使用默认配置", { path: file_path });
    return fallback;
  }

  const display_descriptions = { ...fallback.displayDescriptions };
  for (const locale of LOCALES) {
    const description = description_record?.[locale];
    if (typeof description === "string") display_descriptions[locale] = description.trim();
  }
  return {
    visible: visible !== false,
    userManageable: user_manageable !== false,
    ...(typeof order === "number" ? { order } : {}),
    displayDescriptions: display_descriptions,
  };
}
