import { useAutosaveDocument } from "@frontend/features/document-editor/use-autosave-document";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { read_error_message } from "@shared/error";
import {
  AGENT_SKILL_MAIN_FILE,
  validate_agent_skill_document,
  type AgentSkillFile,
  type AgentSkillFileChange,
  type AgentSkillIdentity,
  type AgentSkillTree,
} from "@shared/agent-skills";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api_fetch, DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import { useI18n } from "@frontend/app/locale/locale-context";

import { format_skill_editor_document, read_skill_editor_document } from "./skill-editor-document";

/** 草稿和保存基线统一使用 LF，与编辑器的逻辑行表示一致。 */
function file_draft(file: AgentSkillFile): string {
  return file.document
    ? format_skill_editor_document(file.document)
    : (file.text ?? "").replace(/\r\n?/g, "\n");
}

/** 只持有当前文件草稿。切换先保存，文件命令与自动保存共享同一在途请求。 */
export function useSkillEditor(identity: AgentSkillIdentity) {
  const { t } = useI18n();
  const locked = Object.values(useRuntimeSnapshot().projects ?? {}).some(
    (project) => project.agent,
  );
  const environment = useRef({ locked, t }); // 异步回调读取当前占用与语言，语言切换保留草稿。
  const [tree, set_tree] = useState<AgentSkillTree | null>(null);
  const current_tree = useRef(tree); // 重载失败后仍按最后成功的技能身份读取。
  useLayoutEffect(() => {
    environment.current = { locked, t };
    current_tree.current = tree;
  }, [locked, t, tree]);
  const operation = useRef<Promise<boolean> | null>(null); // 离页与文件命令等待同一操作。
  const reading = useRef<AbortController | null>(null); // 重载和卸载取消旧读取。
  const deleting = useRef(false); // 删除接管草稿后暂停保存循环。
  const autosave = useAutosaveDocument<AgentSkillFile>({
    locked,
    read_text: file_draft,
    readonly: (file) => file.skill.source === "builtin",
    paused: () => deleting.current,
    can_save: (file, draft) =>
      !file.document || !validate_agent_skill_document(read_skill_editor_document(draft)),
    save: async (file, draft): Promise<AgentSkillFile> => {
      const document = file.document ? read_skill_editor_document(draft) : undefined;
      const saved = await api_fetch<AgentSkillFile>("/api/skills/file/save", {
        ...file.skill,
        path: file.path,
        revision: file.revision,
        ...(document ? { document } : { text: draft }),
      });
      if (mounted.current)
        set_tree((previous) => (previous ? { ...previous, skill: saved.skill } : null));
      return saved;
    },
  });
  const { state, current, mounted, write, update, cancel, report, flush, dirty } = autosave;
  /** 文件命令的失败通过通知反馈，不占用正文保存的恢复状态。 */
  const notify = useCallback((error: unknown) => {
    const text = environment.current.t;
    push_error_toast(text("app.feedback.operation_failed"), error);
  }, []);

  /** 初始化和重试共用读取流程，取消旧查询后才接收新结果。 */
  const load = useCallback(async () => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    update({ loading: true });
    try {
      const skill = current.current.file?.skill ?? current_tree.current?.skill ?? identity;
      const tree = await api_fetch<AgentSkillTree>("/api/skills/tree", skill, controller.signal);
      const file = await api_fetch<AgentSkillFile>(
        "/api/skills/file/read",
        {
          ...skill,
          path: AGENT_SKILL_MAIN_FILE,
        },
        controller.signal,
      );
      if (mounted.current && !controller.signal.aborted) {
        set_tree(tree);
        update({ file, draft: file_draft(file), loading: false });
      }
    } catch (error) {
      if (mounted.current && !controller.signal.aborted) {
        report(error, "load_failed");
        update({ loading: false });
      }
    }
  }, [current, identity, mounted, report, update]);
  useEffect(() => {
    void load();
    return () => {
      reading.current?.abort();
    };
  }, [load]);

  const invalid = state.file?.document
    ? validate_agent_skill_document(read_skill_editor_document(state.draft))
    : null;

  /** 切换前保存当前草稿，成功读取后才替换编辑内容。 */
  async function open_file(relative: string): Promise<boolean> {
    if (!(await flush())) return false;
    const skill = current.current.file?.skill;
    if (!skill) return false;
    const file = await api_fetch<AgentSkillFile>("/api/skills/file/read", {
      ...skill,
      path: relative,
    });
    update({ file, draft: file_draft(file) });
    return true;
  }

  /** 递归删除失败可能已经移除部分文件；刷新结构，只替换已不存在文件的编辑基线。 */
  async function refresh_after_delete_failure(skill: AgentSkillIdentity): Promise<boolean> {
    let tree: AgentSkillTree;
    try {
      tree = await api_fetch<AgentSkillTree>("/api/skills/tree", skill);
    } catch (error) {
      if (!(error instanceof DesktopApiError) || error.code !== "file.not_found") throw error;
      set_tree(null);
      update({ file: null, draft: "", save_failure: null });
      return true;
    }
    set_tree(tree);
    const current_file = current.current.file;
    if (
      current_file &&
      tree.entries.some((entry) => entry.kind === "file" && entry.path === current_file.path)
    )
      return false;
    // 旧文件已被删除，先停止其自动保存；主文件读取失败时由页面提供重载。
    update({ file: null });
    const file = await api_fetch<AgentSkillFile>("/api/skills/file/read", {
      ...tree.skill,
      path: AGENT_SKILL_MAIN_FILE,
    });
    update({
      file,
      draft: file_draft(file),
      save_failure: null,
      reset_count: current.current.reset_count + 1,
    });
    return false;
  }

  /** 文件命令成功后更新导航。当前路径未受影响时沿用已保存内容。 */
  async function change_file(change: AgentSkillFileChange): Promise<boolean> {
    if (environment.current.locked) return false;
    const affected =
      current.current.file &&
      (current.current.file.path === change.path ||
        current.current.file.path.startsWith(`${change.path}/`));
    // 删除已获确认，等待在途保存后直接处理目标草稿。
    if (change.operation === "delete" && affected) {
      if (write.current) await write.current;
    } else if (!(await flush())) {
      return false;
    }
    const previous = current.current.file;
    if (!previous) return false;
    let tree: AgentSkillTree;
    try {
      tree = await api_fetch<AgentSkillTree>("/api/skills/file/change", {
        ...previous.skill,
        ...change,
      });
    } catch (error) {
      if (change.operation === "delete") {
        try {
          await refresh_after_delete_failure(previous.skill);
        } catch (refresh) {
          // 无法确认删除后的事实时暂停自动保存，避免重新创建可能已删除的文件。
          update({ save_failure: "failed" });
          throw new Error(`${read_error_message(error)}\n${read_error_message(refresh)}`, {
            cause: refresh,
          });
        }
      }
      throw error;
    }
    set_tree(tree);
    const next_path =
      change.operation === "create_file"
        ? change.path
        : affected && change.operation === "delete"
          ? AGENT_SKILL_MAIN_FILE
          : affected && change.operation === "move"
            ? change.destination + previous.path.slice(change.path.length)
            : previous.path;
    if (next_path === previous.path) return true;
    if (change.operation === "move") {
      // 移动后复用已保存正文与版本，并更新当前路径。
      update({ file: { ...previous, skill: tree.skill, path: next_path } });
      return true;
    }
    try {
      const file = await api_fetch<AgentSkillFile>("/api/skills/file/read", {
        ...tree.skill,
        path: next_path,
      });
      update({ file, draft: file_draft(file), save_failure: null });
    } catch (error) {
      // 文件命令已经完成。读取失败进入页面重载，避免重复执行创建或删除。
      update({ file: null });
      report(error, "load_failed");
    }
    return true;
  }

  /** 覆盖前取得当前磁盘版本，后续保存继续使用版本检查。 */
  async function recover(overwrite: boolean): Promise<boolean> {
    if (write.current && !(await write.current)) return false;
    const old = current.current.file;
    if (!old) return false;
    const file = await api_fetch<AgentSkillFile>("/api/skills/file/read", {
      ...old.skill,
      path: old.path,
    });
    update({
      file,
      save_failure: null,
      ...(!overwrite
        ? { draft: file_draft(file), reset_count: current.current.reset_count + 1 }
        : {}),
    });
    return overwrite ? await flush() : true;
  }

  /** 文件操作的互斥、错误和忙碌状态由同一个入口拥有。 */
  const run_operation = useCallback(
    async (
      action: () => Promise<boolean>,
      context: "load_failed" | "file_operation",
    ): Promise<boolean> => {
      if (operation.current) return false;
      cancel();
      update({ busy: true });
      const pending = action().catch((error: unknown) => {
        if (context === "file_operation") notify(error);
        else report(error, context);
        return false;
      });
      operation.current = pending;
      try {
        return await pending;
      } finally {
        operation.current = null;
        update({ busy: false });
      }
    },
    [cancel, notify, report, update],
  );
  /** 离页等待文件命令及最新草稿落盘，失败时保留当前工作面。 */
  const finish = useCallback(async (): Promise<boolean> => {
    if (operation.current && !(await operation.current)) return false;
    return await flush();
  }, [flush]);

  return {
    ...state,
    tree,
    dirty,
    locked,
    invalid,
    reload: load,
    flush: finish,
    delete_skill: () =>
      run_operation(async () => {
        if (environment.current.locked) return false;
        deleting.current = true;
        try {
          if (write.current) await write.current;
          const file = current.current.file;
          if (!file) return false;
          await api_fetch("/api/skills/delete", file.skill);
          // 删除成功后清除保存基线，离页和延迟回调都无法重新写入旧包。
          set_tree(null);
          update({ file: null, draft: "", save_failure: null });
          return true;
        } catch (error) {
          const skill = current.current.file?.skill;
          if (skill) {
            try {
              const removed = await refresh_after_delete_failure(skill);
              notify(error);
              return removed;
            } catch (refresh) {
              update({ save_failure: "failed" });
              throw new Error(`${read_error_message(error)}\n${read_error_message(refresh)}`, {
                cause: refresh,
              });
            }
          }
          notify(error);
          return false;
        } finally {
          deleting.current = false;
        }
      }, "file_operation"),
    open_file: (path: string) => run_operation(() => open_file(path), "load_failed"),
    change_file: (change: AgentSkillFileChange) =>
      run_operation(() => change_file(change), "file_operation"),
    recover: (overwrite = false) => run_operation(() => recover(overwrite), "load_failed"),
    edit: autosave.edit,
    compose: autosave.compose,
  };
}
