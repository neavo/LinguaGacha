import type { AppLanguage } from "../../domain/app-language";
import type { SettingsSnapshotResponse } from "../../shared/settings";
import type { SettingSnapshot } from "../../domain/setting";
import type { JsonRecord, JsonValue } from "../../domain/json";
import { AppPathService } from "./app-path-service";
import { JsonTool } from "../../shared/utils/json-tool";
import { is_agent_approval_mode, Setting } from "../../domain/setting";
import { AppError } from "../../shared/error";
import { default_native_fs } from "../../native/native-fs";

interface AppSettingsStreamPublisher {
  publish: (topic: string, payload: JsonRecord) => void; // settings.changed 走公开 stream topic，避免设置更新绕回旧运行态同步链路
}

/** 首次读盘比对和保存共用配置文件格式。 */
function serialize_setting(setting: Setting): string {
  return JsonTool.stringifyStrict(setting.to_json(), { indent: 4 });
}

/**
 * AppSettingService 是 userdata/config.json 的运行期唯一读写入口。
 */
export class AppSettingService {
  private readonly paths: AppPathService; // 提供 config.json 的唯一落点
  private stream_publisher: AppSettingsStreamPublisher | null; // 只广播 settings.changed
  private setting_cache: Setting | null = null; // 运行期配置事实，外部手改不做热加载
  private pending_config: string | null = null; // 首次读盘需补写的规范文本，留到 UI 拉取时保存。
  private transient_overrides: JsonRecord | null = null; // 只服务 CLI 单次任务，不写回 config.json

  /**
   * 注入配置路径、首次默认语言和设置事件出口。
   */
  public constructor(
    paths: AppPathService,
    private readonly default_app_language: AppLanguage = "ZH", // 仅缺失字段采用宿主默认语言。
    stream_publisher: AppSettingsStreamPublisher | null = null,
  ) {
    this.paths = paths;
    this.stream_publisher = stream_publisher;
  }

  /**
   * 绑定设置事件出口。Gateway 重建 stream hub 时更新该引用。
   */
  public set_stream_publisher(stream_publisher: AppSettingsStreamPublisher | null): void {
    this.stream_publisher = stream_publisher;
  }

  /**
   * 设置同进程入口的临时覆盖值，供 CLI 调整预设与输出选项。
   */
  public set_transient_overrides(overrides: JsonRecord | null): void {
    this.transient_overrides = overrides === null ? null : { ...overrides };
  }

  /** 拉取 UI 快照时补写缺失或格式过时的配置。 */
  public get_app_settings(): SettingsSnapshotResponse {
    const setting = this.read_setting_entity();
    if (this.pending_config !== null) this.write_config(this.pending_config);
    return { settings: setting.to_snapshot() };
  }

  /**
   * 校验审批模式后保存白名单字段。预设修改可以在相关文件写入完成后统一广播。
   */
  public update_app_settings(request: JsonRecord, publish = true): SettingsSnapshotResponse {
    if (
      Object.hasOwn(request, "agent_approval_mode") &&
      !is_agent_approval_mode(request["agent_approval_mode"])
    ) {
      throw new AppError("request.validation_failed", {
        public_details: { field: "agent_approval_mode" },
      });
    }
    let setting = this.read_setting_entity();
    const changed_keys: string[] = [];
    for (const [key, value] of Object.entries(request)) {
      const next_setting = setting.with_setting_value(key, value);
      if (next_setting === setting) continue;
      setting = next_setting;
      changed_keys.push(key);
    }
    if (changed_keys.length > 0) {
      const config = setting.to_json();
      this.save_setting(config);
      if (publish) this.publish_settings_changed(changed_keys, config);
    }
    return { settings: setting.to_snapshot() };
  }

  /**
   * 写入最近项目列表，集中去重和数量限制
   */
  public add_recent_project(request: JsonRecord): JsonRecord {
    const project_path = typeof request["path"] === "string" ? request["path"] : "";
    let setting = this.read_setting_entity();
    if (project_path !== "") {
      setting = setting.with_recent_project_added(project_path, this.build_local_iso_timestamp());
      this.save_setting(setting.to_json());
      this.publish_settings_changed(["recent_projects"], setting.to_json());
    }
    return { settings: setting.to_snapshot() };
  }

  /**
   * 移除最近项目，保持配置文件列表结构稳定
   */
  public remove_recent_project(request: JsonRecord): JsonRecord {
    const project_path = typeof request["path"] === "string" ? request["path"] : "";
    let setting = this.read_setting_entity();
    if (project_path !== "") {
      setting = setting.with_recent_project_removed(project_path);
      this.save_setting(setting.to_json());
      this.publish_settings_changed(["recent_projects"], setting.to_json());
    }
    return { settings: setting.to_snapshot() };
  }

  /** 按路径改名需要最近记录提供工程身份。 */
  public has_recent_project(project_path: string): boolean {
    return this.read_setting_entity()
      .read_recent_projects()
      .some(({ path }) => path === project_path);
  }

  /** 按提交时的设置替换最近记录，返回是否需要广播。 */
  public replace_recent_project_path(
    previous_path: string,
    next_path: string,
    options: { requireExisting: boolean },
  ): boolean {
    const current = this.read_setting_entity();
    const next = current.with_recent_project_path_changed(previous_path, next_path);
    if (next === null && options.requireExisting) throw new AppError("project.not_found");
    if (next === null || next === current) return false;
    this.save_setting(next.to_json());
    return true;
  }

  /** 读取持久设置的 UI 快照，原样提交时无需写入配置。 */
  public read_settings_snapshot(): SettingsSnapshotResponse {
    return { settings: this.read_setting_entity().to_snapshot() };
  }

  /**
   * 读取完整设置对象副本，业务服务不能直接触碰 config.json。
   */
  public read_setting(): JsonRecord {
    const setting = this.read_setting_entity().to_json();
    if (this.transient_overrides === null) {
      return setting;
    }
    return { ...setting, ...this.transient_overrides };
  }

  /**
   * 持久化完整设置对象，并同步刷新运行期缓存。
   */
  public save_setting(setting: JsonRecord): void {
    const normalized_setting = Setting.from_json(setting);
    this.write_config(serialize_setting(normalized_setting));
    this.setting_cache = normalized_setting;
  }

  /** 任一配置写入成功后，首次读取留下的补写请求即已完成。 */
  private write_config(text: string): void {
    default_native_fs.write_file_atomic(this.paths.get_config_path(), text);
    this.pending_config = null;
  }

  /**
   * 构建设置响应快照，隔离 config.json 内部形状
   */
  public build_setting_snapshot(setting: JsonRecord): SettingSnapshot {
    return Setting.from_json(setting).to_snapshot();
  }

  /**
   * 读取当前应用语言，日志和错误文案只消费这个窄入口。
   */
  public read_app_language(): JsonValue {
    return this.read_setting_entity().to_json()["app_language"] ?? "ZH";
  }

  /**
   * 读取设置实体。每个服务实例只读取一次磁盘。
   */
  private read_setting_entity(): Setting {
    if (this.setting_cache !== null) {
      return this.setting_cache;
    }
    const config_path = this.paths.get_config_path();
    const text = default_native_fs.exists(config_path)
      ? default_native_fs.read_text_file(config_path)
      : null;
    const setting = Setting.from_json(
      text === null ? {} : JsonTool.parseStrict(text),
      this.default_app_language,
    );
    const normalized_text = serialize_setting(setting);
    this.pending_config = text === normalized_text ? null : normalized_text;
    this.setting_cache = setting;
    return setting;
  }

  /**
   * 设置广播直接接发布，后续任务读取服务缓存即可看到最新值。
   */
  public publish_settings_changed(
    changed_keys: string[],
    setting: JsonRecord = this.read_setting(),
  ): void {
    this.stream_publisher?.publish("settings.changed", {
      keys: changed_keys as unknown as JsonValue,
      settings: this.build_setting_snapshot(setting),
    });
  }

  /**
   * 生成本地时区时间戳，保持最近项目排序可读
   */
  private build_local_iso_timestamp(): string {
    const now = new Date();
    const pad = (value: number): string => value.toString().padStart(2, "0");
    const year = now.getFullYear().toString().padStart(4, "0");
    const month = pad(now.getMonth() + 1);
    const day = pad(now.getDate());
    const hours = pad(now.getHours());
    const minutes = pad(now.getMinutes());
    const seconds = pad(now.getSeconds());
    const milliseconds = now.getMilliseconds().toString().padStart(3, "0");
    return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}.${milliseconds}`;
  }
}
