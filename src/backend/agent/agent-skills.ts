import { AGENT_SKILL_MAIN_FILE, AGENT_SKILL_UI_FILE } from "../../shared/agent-skills";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { read_agent_skill_metadata } from "./agent-skill-document";

import { is_json_record } from "../../domain/json";
import type { AgentSkillSettings } from "../../domain/agent-skill-settings";
import type { AgentSkillSource } from "../../shared/agent-skills";
import { default_native_fs, type NativeFs } from "../../native/native-fs";
import {
  create_agent_skill_display_descriptions,
  type AgentSkillDisplayDescriptions,
} from "../../shared/agent";
import { LOCALES } from "../../domain/app-language";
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
  filePath: string;
  disableModelInvocation: boolean;
};

type AgentSkillCatalogDefinition = Pick<
  AgentSkillDefinition,
  "name" | "description" | "disableModelInvocation"
>;

export type AgentSkillLog = Pick<LogManager, "warning">;
type AgentSkillNativeFs = Pick<
  NativeFs,
  "read_dirents_async" | "read_text_file_async" | "real_path_async" | "stat_async"
>;
export type AgentSkillCache = Map<string, { revision: string; pkg: AgentSkillPackage }>;
export type AgentSkillPaths = Pick<
  AppPathService,
  "get_agent_builtin_skill_dir" | "get_agent_user_skill_dir"
>;

export type AgentSkillPackage = {
  definition: AgentSkillDefinition; // 会话读取所需的包与元数据。
  source: AgentSkillSource; // 偏好身份与同名覆盖优先级。
  userManageable: boolean; // 不可管理的内置包保留运行时名称，独立于用户偏好。
};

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

/** 单一来源按路径顺序保留首个有效同名包。用户目录每次重扫，未变的包复用解析结果。 */
export async function scan_agent_skill_source(
  source: AgentSkillSource,
  paths: AgentSkillPaths,
  log: AgentSkillLog,
  cache?: AgentSkillCache,
  fs: AgentSkillNativeFs = default_native_fs,
): Promise<AgentSkillPackage[]> {
  const root =
    source === "builtin" ? paths.get_agent_builtin_skill_dir() : paths.get_agent_user_skill_dir();
  const discovered = await discover_skill_files(root, log, fs);
  const names = new Map<string, string>();
  const skills: AgentSkillPackage[] = [];
  if (cache) {
    const present = new Set(discovered);
    for (const file of cache.keys()) if (!present.has(file)) cache.delete(file);
  }
  for (const file of discovered.sort((a, b) => a.localeCompare(b))) {
    try {
      const pkg = await read_skill_package(file, source, log, fs, cache);
      const { name } = pkg.definition;
      const selected = names.get(name);
      if (selected) {
        log_skill_failure(log, "技能名称重复，已跳过后发现的技能", { name, path: file, selected });
        continue;
      }
      names.set(name, file);
      skills.push(pkg);
    } catch (error) {
      cache?.delete(file);
      log_skill_failure(log, error, { path: file, phase: "metadata" });
    }
  }
  return skills;
}

/** 同长度替换或保留修改时间的复制也可能改变内容，额外比较文件身份与状态变更时间。 */
async function skill_file_revision(fs: AgentSkillNativeFs, file: string): Promise<string> {
  const { ino, size, mtimeMs, ctimeMs } = await fs.stat_async(file);
  return [ino, size, mtimeMs, ctimeMs].join(":");
}

/** 主文档决定技能身份，可选的显示配置读取失败时回退，本次结果不进入缓存。 */
async function read_skill_package(
  file: string,
  source: AgentSkillSource,
  log: AgentSkillLog,
  fs: AgentSkillNativeFs,
  cache?: AgentSkillCache,
): Promise<AgentSkillPackage> {
  const directory = path.dirname(file);
  const ui_path = path.join(directory, AGENT_SKILL_UI_FILE);
  let revision: string | undefined;
  let has_ui = true;
  if (cache) {
    const main = await skill_file_revision(fs, file);
    try {
      revision = main + "/" + (await skill_file_revision(fs, ui_path));
    } catch (error) {
      has_ui = false;
      if (is_not_found_error(error)) revision = main;
      else log_skill_failure(log, error, { path: ui_path });
    }
    const cached = cache.get(file);
    if (cached && cached.revision === revision) return cached.pkg;
    cache.delete(file);
  }
  const { name, description, disableModelInvocation } = read_agent_skill_metadata(
    await fs.read_text_file_async(file),
    path.basename(directory),
  );
  let display = default_skill_ui(description);
  if (has_ui) {
    try {
      display = parse_skill_ui(await fs.read_text_file_async(ui_path), ui_path, display, log);
    } catch (error) {
      if (!is_not_found_error(error)) log_skill_failure(log, error, { path: ui_path });
      revision = undefined;
    }
  }
  const { userManageable, ...ui } = display;
  const pkg = {
    source,
    definition: {
      name,
      description,
      disableModelInvocation,
      filePath: file.replaceAll("\\", "/"),
      ...ui,
    },
    userManageable: source === "user" || userManageable,
  };
  if (revision) cache?.set(file, { revision, pkg });
  return pkg;
}

const SKILL_SCAN_MAX_DEPTH = 6;
const SKILL_SCAN_MAX_DIRECTORIES = 2_000;
const SKILL_SCAN_MAX_ENTRIES = 20_000;

/** 目录按真实位置去重，顺序遍历保证同名选择和额度裁剪结果稳定。 */
async function discover_skill_files(
  root: string,
  log: AgentSkillLog,
  fs: AgentSkillNativeFs,
): Promise<string[]> {
  const files: string[] = [];
  const visited = new Set<string>();
  let entries_read = 0;
  let limit_reported = false;
  // 每个根只报告一次额度耗尽，保留已发现的技能。
  const report_limit = (): void => {
    if (limit_reported) return;
    limit_reported = true;
    log_skill_failure(log, "技能扫描已到达遍历上限", { path: root, phase: "discovery" });
  };
  let real_root: string;
  try {
    real_root = await fs.real_path_async(root);
  } catch (error) {
    if (!is_not_found_error(error))
      log_skill_failure(log, error, { path: root, phase: "discovery" });
    return files;
  }
  // 目录链接和主文档链接都按真实目标判断授权范围。
  const check_inside = async (target: string): Promise<string> => {
    const real = await fs.real_path_async(target);
    const relative = path.relative(real_root, real);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      throw new Error("Skill path resolves outside its resource root.");
    return real;
  };
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (
      depth > SKILL_SCAN_MAX_DEPTH ||
      visited.size >= SKILL_SCAN_MAX_DIRECTORIES ||
      entries_read >= SKILL_SCAN_MAX_ENTRIES
    ) {
      report_limit();
      return;
    }
    try {
      const real = depth === 0 ? real_root : await check_inside(directory);
      if (visited.has(real)) return;
      visited.add(real);
      const dirents = (await fs.read_dirents_async(directory)).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of dirents) {
        if (++entries_read > SKILL_SCAN_MAX_ENTRIES) {
          report_limit();
          break;
        }
        const target = path.join(directory, entry.name);
        try {
          if (
            entry.name === AGENT_SKILL_MAIN_FILE &&
            (entry.isFile() || (entry.isSymbolicLink() && (await fs.stat_async(target)).isFile()))
          ) {
            if (entry.isSymbolicLink()) await check_inside(target);
            files.push(target);
          } else if (
            !entry.name.startsWith(".") &&
            (entry.isDirectory() ||
              (entry.isSymbolicLink() && (await fs.stat_async(target)).isDirectory()))
          ) {
            await walk(target, depth + 1);
          }
        } catch (error) {
          log_skill_failure(log, error, { path: target, phase: "discovery" });
        }
      }
    } catch (error) {
      log_skill_failure(log, error, { path: directory, phase: "discovery" });
    }
  };
  await walk(root, 0);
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
): string {
  const model_skills = skills.filter((skill) => !skill.disableModelInvocation);
  if (model_skills.length === 0) return "";
  return [
    "<available_skills>",
    ...model_skills.flatMap((skill) => [
      "  <skill>",
      `    <name>${escape_agent_skill_xml(skill.name)}</name>`,
      `    <description>${escape_agent_skill_xml(skill.description)}</description>`,
      "  </skill>",
    ]),
    "</available_skills>",
  ].join("\n");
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

/** 构造缺失或无效 ui.json 时的默认显示配置。 */
function default_skill_ui(
  description: string,
): AgentSkillUi & Pick<AgentSkillPackage, "userManageable"> {
  return {
    visible: true,
    userManageable: true,
    displayDescriptions: create_agent_skill_display_descriptions(description),
  };
}

/** 显示配置整体校验，任何字段无效都回退到技能描述。 */
function parse_skill_ui(
  text: string,
  file_path: string,
  fallback: ReturnType<typeof default_skill_ui>,
  log_manager: AgentSkillLog,
): AgentSkillUi & Pick<AgentSkillPackage, "userManageable"> {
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

/** 缺失的可选 skill 资源不产生诊断，其它 IO 错误仍需显式暴露。 */
function is_not_found_error(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
