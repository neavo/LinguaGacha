import type { ProjectLanguageSettings } from "@domain/project-settings";
import { useDesktopState } from "@frontend/app/state/use-desktop-state";
import type { ProjectStore } from "@frontend/app/state/project-store-registry";
import { useI18n } from "@frontend/app/locale/locale-context";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { extract_parent_dir } from "@frontend/app/desktop/path";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { save_project_language_preference } from "@frontend/features/project-language/project-language-preference";
import { format_local_timestamp } from "@shared/utils/format-local-timestamp";
import { request_temporary_project } from "./request-temporary-project";
import type { RunProjectLoad } from "./use-project-load";

export type ResolveProjectSavePathOptions = Readonly<{
  anchor_paths?: readonly string[];
  custom_name?: string;
}>;

/** 拼接路径片段并沿用输入目录的分隔符风格。 */
function join_path(directory_path: string, file_name: string): string {
  const path_separator = directory_path.includes("\\") ? "\\" : "/";
  const normalized_directory = directory_path.replace(/[\\/]+$/u, "");
  return `${normalized_directory}${path_separator}${file_name}`;
}

/** 有名称时直接使用，空工程使用本地时间生成默认 `.lg` 文件名。 */
function build_default_project_file_name(project_name: string | undefined): string {
  if (project_name) return `${project_name}.lg`;
  const timestamp = format_local_timestamp(new Date().toISOString())!;
  return `lg_project_${timestamp.replace(/[-:]/gu, "").replace(" ", "_")}.lg`;
}

/** 默认名称沿用后端对素材路径的判断；无素材时才使用时间戳。 */
async function read_default_project_name(
  anchor_paths: readonly string[],
): Promise<string | undefined> {
  if (anchor_paths.length === 0) return undefined;
  const { project_name } = await api_fetch<{ project_name: string }>(
    "/api/session/project/default-name",
    { source_paths: anchor_paths },
  );
  return project_name || undefined;
}

/** 临时工程创建与正式保存路径解析共用当前保存设置。 */
export function useProjectCreateFlow(run_project_load: RunProjectLoad) {
  const { settings_snapshot, refresh_settings } = useDesktopState();
  const { t } = useI18n();

  /** 按保存模式与命名锚点解析正式 `.lg` 路径，取消选择返回空值。 */
  async function resolve_project_save_path({
    anchor_paths = [],
    custom_name,
  }: ResolveProjectSavePathOptions): Promise<string | null> {
    const project_name = custom_name ?? (await read_default_project_name(anchor_paths));
    const default_file_name = build_default_project_file_name(project_name);
    const save_mode = settings_snapshot.project_save_mode;

    if (save_mode === "SOURCE" && anchor_paths[0] !== undefined) {
      return join_path(extract_parent_dir(anchor_paths[0]), default_file_name);
    }
    if (save_mode === "MANUAL" || save_mode === "SOURCE") {
      const result = await window.desktopApp.pickProjectSavePath(default_file_name);
      return result.canceled ? null : (result.paths[0] ?? null);
    }

    let fixed_directory = settings_snapshot.project_fixed_path;
    if (fixed_directory === "") {
      const result = await window.desktopApp.pickDirectory();
      const selected_path = result.paths[0] ?? null;
      if (result.canceled || selected_path === null) return null;
      fixed_directory = selected_path;
      await api_fetch("/api/settings/update", { project_fixed_path: fixed_directory });
      await refresh_settings();
    }
    return join_path(fixed_directory, default_file_name);
  }

  /** 新建和复用共用加载流程，只有前台切换成功才更新本机偏好。 */
  async function create_temporary_project(
    languages: ProjectLanguageSettings,
  ): Promise<ProjectStore | null> {
    try {
      const project = await run_project_load({
        message: t("project.create.loading_toast"),
        request: () => request_temporary_project(languages),
      });
      if (project !== null) save_project_language_preference(languages);
      return project;
    } catch (error) {
      push_error_toast(t("app.feedback.create_failed"), error);
      return null;
    }
  }

  return { create_temporary_project, resolve_project_save_path };
}
