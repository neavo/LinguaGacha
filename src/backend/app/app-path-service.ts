import { randomUUID } from "node:crypto";
import { PROJECT_FILE_EXTENSION } from "../../shared/project/project-file";
import { TRANSLATION_PROMPT } from "../../domain/prompt";
import { random_id } from "../../shared/utils/identifier";
import { validate_file_name } from "../../shared/utils/file-name";
import os from "node:os";
import path from "node:path";
import * as AppErrors from "../../shared/error";
import { NativeFs, default_native_fs } from "../../native/native-fs";

export interface AppPathServiceOptions {
  appRoot: string; // 安装根，承载版本与便携数据位置
  builtinRoot: string; // 当前版本只读内置资产根
  platform?: NodeJS.Platform; // 只参与数据根选择
  env?: NodeJS.ProcessEnv; // 只读取 APPIMAGE 运行形态
  nativeFs?: NativeFs;
}

const HOME_DATA_ROOT_NAME = "LinguaGacha";
const BUILTIN_DIR_NAME = "builtin";
const USER_DATA_DIR_NAME = "userdata";
const BERSERKER_DIR_NAME = "berserker";
const SKILLS_DIR_NAME = "skills";
const AGENT_WORKSPACE_DIR_NAME = "workspace";
const PROJECTS_DIR_NAME = "projects";
const LOG_DIR_NAME = "log";
const TEMPLATE_DIR_NAME = "template";
const PRESET_DIR_NAME = "preset";
const VERSION_FILE_NAME = "version.txt";

// 启动清理只接受生成器使用的 UUID v4 名称及 SQLite 副文件。
const TEMPORARY_PROJECT_FILE_PATTERN =
  /^\.unnamed-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.lg(?:-wal|-shm)?$/iu;

export function create_temporary_project_file_name(): string {
  return ".unnamed-" + randomUUID() + PROJECT_FILE_EXTENSION;
}

export function is_temporary_project_file_name(name: string): boolean {
  return TEMPORARY_PROJECT_FILE_PATTERN.test(name);
}

/**
 * 预设 ID 只允许单段文件名。传入文件系统时优先定位已有文件，返回的名称始终使用 NFC。
 */
export function resolve_preset_file(
  options: {
    virtual_id: string;
    extension: ".json" | ".txt";
    builtin_directory: string;
    user_directory: string;
    allow_legacy_namespace?: boolean;
  },
  native_fs?: NativeFs,
): { source: "builtin" | "user"; file_name: string; file_path: string } {
  const parts = options.virtual_id.split(":");
  const has_valid_part_count =
    parts.length === 2 || (options.allow_legacy_namespace === true && parts.length === 3);
  const source = parts[0];
  const file_name = (parts.at(-1) ?? "").normalize("NFC");
  if (
    !has_valid_part_count ||
    (source !== "builtin" && source !== "user") ||
    file_name.includes("\0") ||
    path.win32.basename(file_name) !== file_name || // 同时识别两种路径分隔符和盘符。
    !file_name.toLowerCase().endsWith(options.extension)
  ) {
    throw new AppErrors.AppError("request.validation_failed");
  }
  const directory = source === "builtin" ? options.builtin_directory : options.user_directory;
  const candidate = path.join(directory, file_name);
  const file_path = native_fs
    ? (find_existing_preset_path(candidate, native_fs) ?? candidate)
    : candidate;
  return { source, file_name, file_path };
}

/** 新预设的主干先规范并校验，再定位目标。传入文件系统可复用已有的等价拼写。 */
export function resolve_new_user_preset_file(
  name: string,
  extension: ".json" | ".txt",
  directory: string,
  native_fs?: NativeFs,
): { file_name: string; file_path: string } {
  const stem = name.trim().normalize("NFC");
  validate_file_name(stem);
  const file_name = stem + extension;
  const candidate = path.join(directory, file_name);
  const file_path = native_fs
    ? (find_existing_preset_path(candidate, native_fs) ?? candidate)
    : candidate;
  return { file_name, file_path };
}

/** 规范路径缺失时才扫描原目录，兼容磁盘保留的等价文件名。 */
export function find_existing_preset_path(
  file_path: string,
  native_fs: NativeFs,
): string | undefined {
  if (native_fs.exists(file_path)) return file_path;
  const directory = path.dirname(file_path);
  if (!native_fs.exists(directory)) return undefined;
  const file_name = path.basename(file_path);
  const entry = native_fs
    .read_dir_names(directory)
    .find((name) => name.normalize("NFC") === file_name);
  return entry === undefined ? undefined : path.join(directory, entry);
}

/**
 * AppPathService 是安装根、内置资产根、数据根和用户文件落点的唯一路径权威。
 */
export class AppPathService {
  private readonly app_root: string; // 版本文件和便携数据共享的安装根
  private readonly builtin_root: string; // 与安装根独立的当前版本只读资产根
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly native_fs: NativeFs; // 只服务数据根可写探测，不承载应用文件语义
  private data_root: string | null = null; // 首次读取时完成一次可写探测并冻结结果

  /**
   * 初始化 AppPathService 依赖，保持外部写入口清晰
   */
  public constructor(options: AppPathServiceOptions) {
    this.app_root = path.resolve(options.appRoot);
    this.builtin_root = path.resolve(options.builtinRoot);
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.native_fs = options.nativeFs ?? default_native_fs;
  }

  /**
   * 返回安装根，供版本和便携数据解析共享同一事实
   */
  public get_app_root(): string {
    return this.app_root;
  }

  /**
   * 返回可写数据根，避免调用方自行猜测用户数据位置
   */
  public get_data_root(): string {
    if (this.data_root === null) {
      this.data_root = this.resolve_data_root();
    }
    return this.data_root;
  }

  /** 返回版本内置资产根。发布态位于 resources/builtin，开发态位于仓库 builtin。 */
  public get_builtin_root(): string {
    return this.builtin_root;
  }

  /** 解析只读内置资产绝对路径。 */
  public get_builtin_path(...parts: string[]): string {
    return path.join(this.builtin_root, ...parts);
  }

  /** 解析面向界面展示的内置资产相对路径。 */
  public get_builtin_relative_path(...parts: string[]): string {
    return path.join(BUILTIN_DIR_NAME, ...parts).replace(/\\/g, "/");
  }

  /**
   * 返回 userdata 根目录，收口配置和预设写入位置
   */
  public get_user_data_root_dir(): string {
    return path.join(this.get_data_root(), USER_DATA_DIR_NAME);
  }

  /**
   * 解析 userdata 下的文件路径，避免外部拼接跨平台路径
   */
  public get_user_data_path(...parts: string[]): string {
    return path.join(this.get_user_data_root_dir(), ...parts);
  }

  /**
   * 返回自动更新器工作根目录，避免宿主层自行拼接 userdata 子目录。
   */
  public get_berserker_update_root_dir(): string {
    return this.get_user_data_path(BERSERKER_DIR_NAME);
  }

  /** 返回 Agent 工作区父目录。会话材料按持久化身份独立保存。 */
  public get_agent_workspace_root_dir(): string {
    return this.get_user_data_path(AGENT_WORKSPACE_DIR_NAME);
  }

  public get_acp_dir(): string {
    return this.get_user_data_path("acp");
  }

  /** 返回未命名工程与正式工程共用的目录。 */
  public get_projects_dir(): string {
    return this.get_user_data_path(PROJECTS_DIR_NAME);
  }

  /** 所有工程共用普通 npm 工程，系统锁文件位于工程目录之外。 */
  public get_agent_node_root_dir(): string {
    return this.get_user_data_path("node");
  }

  /** Python 按次版本共享解释器、依赖项目和缓存。 */
  public get_agent_python_root_dir(): string {
    return this.get_user_data_path("python");
  }

  /** 模型下载成本高，随用户数据跨版本保留。 */
  public get_agent_models_dir(): string {
    return this.get_user_data_path("models");
  }

  /** 保留 node.lock 的物理身份，让不同应用版本继续共享同一租约与 Windows Job。 */
  public get_agent_preparation_lock_path(): string {
    return this.get_user_data_path("node.lock");
  }

  /**
   * 返回指定版本更新包目录，目录名和启动清理规则共享同一约定。
   */
  public get_berserker_version_dir(version: string): string {
    return path.join(this.get_berserker_update_root_dir(), `v${version}`);
  }

  /**
   * 返回日志目录，保持诊断文件落点稳定
   */
  public get_log_dir(): string {
    return path.join(this.get_data_root(), LOG_DIR_NAME);
  }

  /**
   * 返回应用配置路径，维持 config.json 唯一事实源
   */
  public get_config_path(): string {
    return this.get_user_data_path("config.json");
  }

  /**
   * 返回应用版本文件路径，读取和缓存语义由 AppMetadataService 持有。
   */
  public get_version_path(): string {
    return path.join(this.app_root, VERSION_FILE_NAME);
  }

  /**
   * 返回必需的内置 Agent system prompt 路径。
   */
  public get_agent_system_prompt_path(): string {
    return this.get_builtin_path("system.md");
  }

  /**
   * 返回必需的内置 Agent 会话种子路径。
   */
  public get_agent_chat_seed_path(): string {
    return this.get_builtin_path("chat_seed.json");
  }

  /**
   * 返回内置 Agent skill 根目录，供启动期协议加载统一使用。
   */
  public get_agent_builtin_skill_dir(): string {
    return this.get_builtin_path(SKILLS_DIR_NAME);
  }

  /**
   * 返回用户 Agent skill 根目录，和内置资源保持同一目录协议。
   */
  public get_agent_user_skill_dir(): string {
    return this.get_user_data_path(SKILLS_DIR_NAME);
  }

  /**
   * 返回内置质量规则预设目录，保持规则资源入口集中
   */
  public get_quality_rule_builtin_preset_dir(preset_directory: string): string {
    return this.get_builtin_path(preset_directory, PRESET_DIR_NAME);
  }

  /**
   * 返回内置质量规则相对目录，用于组合预设虚拟 id
   */
  public get_quality_rule_builtin_preset_relative_dir(preset_directory: string): string {
    return this.get_builtin_relative_path(preset_directory, PRESET_DIR_NAME);
  }

  /**
   * 返回用户质量规则预设目录，保持用户文件写入口集中
   */
  public get_quality_rule_user_preset_dir(preset_directory: string): string {
    return this.get_user_data_path(preset_directory);
  }

  /**
   * 返回提示词模板目录，保持模板读取路径集中
   */
  public get_prompt_template_dir(language: string): string {
    return this.get_builtin_path(
      TRANSLATION_PROMPT.directory_name,
      TEMPLATE_DIR_NAME,
      language.toLowerCase(),
    );
  }

  /**
   * 返回内置提示词预设目录，保持提示词资源入口集中
   */
  public get_prompt_builtin_preset_dir(): string {
    return this.get_builtin_path(TRANSLATION_PROMPT.directory_name, PRESET_DIR_NAME);
  }

  /**
   * 返回内置提示词相对目录，用于生成稳定虚拟 id
   */
  public get_prompt_builtin_preset_relative_dir(): string {
    return this.get_builtin_relative_path(TRANSLATION_PROMPT.directory_name, PRESET_DIR_NAME);
  }

  /**
   * 返回用户提示词预设目录，保持用户预设写入集中
   */
  public get_prompt_user_preset_dir(): string {
    return this.get_user_data_path(TRANSLATION_PROMPT.directory_name);
  }

  /**
   * 选择可写数据根，兼容打包态和只读应用目录
   */
  private resolve_data_root(): string {
    const home_data_root = path.join(os.homedir(), HOME_DATA_ROOT_NAME);
    if (this.env["APPIMAGE"] !== undefined) {
      return home_data_root;
    }
    if (this.platform === "darwin" && this.app_root.includes(".app/Contents/MacOS")) {
      return home_data_root;
    }
    if (this.can_write_directory(this.app_root)) {
      return this.app_root;
    }
    return home_data_root;
  }

  /**
   * 探测目录可写性，避免启动时误用只读应用根
   */
  private can_write_directory(directory: string): boolean {
    try {
      this.native_fs.make_dir(directory);
      const probe_path = path.join(directory, `.linguagacha_write_probe_${random_id()}`);
      this.native_fs.write_file_sync(probe_path, "");
      this.native_fs.unlink(probe_path, { force: true });
      return true;
    } catch {
      return false;
    }
  }
}
