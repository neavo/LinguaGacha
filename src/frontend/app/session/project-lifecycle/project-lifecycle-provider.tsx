import { useRef, useState, type JSX, type ReactNode } from "react";
import type { ProjectLanguageSettings } from "@domain/project-settings";
import { push_error_toast, push_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import { AppConfirmDialog } from "@frontend/widgets/app-alert-dialog";
import {
  useProjectLoad,
  type ShowProject,
} from "@frontend/features/project-lifecycle/use-project-load";
import { useProjectCreateFlow } from "@frontend/features/project-lifecycle/use-project-create-flow";
import { useProjectOpenFlow } from "@frontend/features/project-lifecycle/use-project-open-flow";
import { useProjectCloseFlow } from "@frontend/features/project-lifecycle/use-project-close-flow";
import { ProjectLanguageDialog } from "@frontend/features/project-language/project-language-dialog";
import { read_project_language_preference } from "@frontend/features/project-language/project-language-preference";
import { ProjectOpenConfirmations } from "@frontend/features/project-lifecycle/project-open-confirmations";
import { useDesktopState, useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import type { ProjectRenameTarget } from "@frontend/app/state/desktop-state-context";
import { is_project_busy } from "@frontend/app/state/runtime-activity-store";
import { PROJECT_FILE_EXTENSION } from "@shared/project/project-file";
import { is_portable_file_name } from "@shared/utils/file-name";
import { ValidatedInput } from "@frontend/widgets/validated-input";
import { useFieldValidation } from "@frontend/widgets/use-field-validation";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { ProjectLifecycleContext } from "./project-lifecycle-context";
import { usePageLeave, type BeforePageLeave } from "@frontend/app/navigation/page-leave-context";

/** 工程切换会卸载入口页面，生命周期流程与全部确认由常驻会话拥有。 */
export function ProjectLifecycleProvider(props: {
  children: ReactNode;
  before_open: BeforePageLeave;
  show_project: ShowProject;
}): JSX.Element {
  const run_project_load = useProjectLoad(props.before_open, props.show_project);
  const { t } = useI18n();
  const {
    open_projects,
    rename_project,
    save_temporary_project: commit_temporary_project,
  } = useDesktopState();
  const { prepare_page_leave } = usePageLeave();
  const runtime = useRuntimeSnapshot();
  const [create_languages, set_create_languages] = useState<ProjectLanguageSettings | null>(null);
  const [rename_target, set_rename_target] = useState<{
    target: ProjectRenameTarget;
    name: string;
  } | null>(null);
  const [busy, set_busy] = useState(false);
  const running = useRef(false);
  const create_flow = useProjectCreateFlow(run_project_load);
  const open = useProjectOpenFlow(run_project_load);
  const close = useProjectCloseFlow(open.handle_recent_project_remove);

  // 系统选择框和生命周期写入共用互斥，React 发布禁用态前也能挡住重复操作。
  async function run_operation<T>(operation: () => Promise<T>): Promise<T | undefined> {
    if (running.current) return undefined;
    running.current = true;
    set_busy(true);
    try {
      return await operation();
    } finally {
      running.current = false;
      set_busy(false);
    }
  }

  const target = rename_target?.target;
  const projectId = target !== undefined && "projectId" in target ? target.projectId : undefined;
  const rename_target_busy =
    projectId !== undefined && is_project_busy(runtime.projects?.[projectId]);
  // 打开列表同时决定弹窗目标是否仍有效，以及是否需要走未命名工程转正。
  const rename_target_project =
    projectId === undefined
      ? undefined
      : open_projects.find((project) => project.snapshot.projectId === projectId);
  const rename_target_available = projectId === undefined || rename_target_project !== undefined;
  const rename_target_temporary = rename_target_project?.snapshot.temporary === true;

  /** 路径选择取消不改变临时工程，其余失败由当前生命周期入口统一反馈。 */
  async function save_temporary(options: {
    projectId: string;
    anchor_paths?: readonly string[];
    custom_name?: string;
  }) {
    try {
      const target_path = await create_flow.resolve_project_save_path(options);
      if (target_path === null) return null;
      const path = target_path.toLowerCase().endsWith(PROJECT_FILE_EXTENSION)
        ? target_path
        : target_path + PROJECT_FILE_EXTENSION;
      return await commit_temporary_project({
        projectId: options.projectId,
        path,
        allow_conflict_suffix: options.custom_name === undefined,
      });
    } catch (error) {
      push_error_toast(t("app.feedback.save_failed"), error);
      return null;
    }
  }

  /** 仅在工程切换成功后关闭弹窗，离页取消或创建失败时保留语言草稿。 */
  async function confirm_create(languages: ProjectLanguageSettings): Promise<void> {
    await run_operation(async () => {
      const project = await create_flow.create_temporary_project(languages);
      if (project === null) return;
      set_create_languages(null);
      push_toast("success", t("project.create.success"));
    });
  }

  /** 保存的作用域跟随被改名的工程，后台改名也走同一入口。 */
  async function confirm_rename(target: ProjectRenameTarget, new_name: string): Promise<void> {
    await run_operation(async () => {
      try {
        if (
          "projectId" in target &&
          !(await prepare_page_leave({ kind: "project", projectId: target.projectId }))
        )
          return;
        if ("projectId" in target && rename_target_temporary) {
          if (
            (await save_temporary({ projectId: target.projectId, custom_name: new_name })) !== null
          )
            set_rename_target(null);
        } else {
          await rename_project(target, new_name);
          set_rename_target(null);
        }
      } catch (error) {
        push_error_toast(t("app.feedback.rename_failed"), error);
      }
    });
  }

  return (
    <ProjectLifecycleContext.Provider
      value={{
        busy,
        previewing_project: open.confirmation?.kind === "preview",
        request_create: () => {
          if (!running.current) set_create_languages(read_project_language_preference());
        },
        save_temporary_project: async (options) =>
          (await run_operation(() => save_temporary(options))) ?? null,
        request_open: (path, options) => {
          if (path === undefined) void run_operation(open.pick_and_open);
          else if (!running.current) open.request_preview(path, options?.from_recent);
        },
        remove_recent_project: (path) => {
          void run_operation(() => open.handle_recent_project_remove(path));
        },
        request_close: (id, remove_path) => {
          if (!running.current) close.request_close(id, remove_path);
        },
        request_rename: (target, name) => {
          if (!running.current) set_rename_target({ target, name });
        },
      }}
    >
      {props.children}
      <ProjectOpenConfirmations
        flow={open}
        busy={busy}
        on_confirm={async () => {
          await run_operation(open.confirm);
        }}
      />
      <AppConfirmDialog
        {...close.dialog_props}
        submitting={busy}
        onConfirm={async () => {
          await run_operation(close.dialog_props.onConfirm);
        }}
      />
      {create_languages !== null && (
        <ProjectLanguageDialog
          languages={create_languages}
          submitting={busy}
          on_change={set_create_languages}
          on_confirm={() => confirm_create(create_languages)}
          on_close={() => set_create_languages(null)}
        />
      )}
      {rename_target !== null && rename_target_available && (
        <ProjectRenameDialog
          key={
            "projectId" in rename_target.target
              ? rename_target.target.projectId
              : rename_target.target.path
          }
          name={rename_target.name}
          temporary={rename_target_temporary}
          submitting={busy}
          confirm_disabled={rename_target_busy}
          on_close={() => set_rename_target(null)}
          on_submit={(new_name) => confirm_rename(rename_target.target, new_name)}
        />
      )}
    </ProjectLifecycleContext.Provider>
  );
}

/** 工程改名只编辑主干，扩展名固定由工程格式决定。 */
function ProjectRenameDialog(props: {
  name: string;
  temporary: boolean;
  submitting: boolean;
  confirm_disabled: boolean;
  on_close: () => void;
  on_submit: (name: string) => Promise<void>;
}): JSX.Element {
  const { t } = useI18n();
  const title = t("project.rename");
  const original_name = props.name.toLowerCase().endsWith(PROJECT_FILE_EXTENSION)
    ? props.name.slice(0, -PROJECT_FILE_EXTENSION.length)
    : props.name;
  const [name, set_name] = useState(props.temporary ? "" : original_name);

  const trimmed = name.trim();
  const validation = useFieldValidation(() =>
    !trimmed
      ? t("app.feedback.name_required")
      : !is_portable_file_name(trimmed)
        ? t("app.feedback.invalid_file_name")
        : null,
  );
  /** 原样确认直接关闭，允许保留旧工程已有的名称。 */
  function submit(): void | Promise<void> {
    if (trimmed && (name === original_name || trimmed === original_name)) return props.on_close();
    if (!validation.accept()) return;
    return props.on_submit(trimmed);
  }

  return (
    <AppPageDialog
      open
      initialFocus={validation.input.ref}
      size="sm"
      submitting={props.submitting}
      onClose={props.on_close}
      primaryAction={{
        label: t("app.action.confirm"),
        shortcut: "submit",
        onSelect: submit,
        disabled: props.confirm_disabled,
      }}
    >
      <ValidatedInput
        {...validation.input}
        suffix={PROJECT_FILE_EXTENSION}
        aria-label={title}
        value={name}
        disabled={props.submitting}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => set_name(event.target.value)}
      />
    </AppPageDialog>
  );
}
