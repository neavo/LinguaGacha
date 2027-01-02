import { DocumentEditorToolbar } from "@frontend/features/document-editor/document-editor-toolbar";
import { useAutosaveDocument } from "@frontend/features/document-editor/use-autosave-document";
import {
  AGENT_SKILL_MAIN_FILE,
  type AgentSkillFileEntry,
  type AgentSystemSkillDocument,
  type AgentSystemSkillId,
} from "@shared/agent-skills";
import { SkillEditorWorkspace } from "./skill-editor";
import { system_skill_editor_extension } from "./skill-editor-extension";
import { type JSX, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { usePageLeave } from "@frontend/app/navigation/page-leave-context";
import { useDesktopState, useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { AppButton } from "@frontend/widgets/app-button";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { AppEditor } from "@frontend/widgets/app-editor/app-editor";
import { Card } from "@frontend/widgets/card/card";
import { format_skill_editor_document, read_skill_editor_document } from "./skill-editor-document";
import "./skill-editor.css";

const SYSTEM_SKILL_FILES: AgentSkillFileEntry[] = [{ path: AGENT_SKILL_MAIN_FILE, kind: "file" }]; // 固定导航映射到配置正文。

/** 显式映射读写路由，与后端路由表保持字面量对称便于追踪。 */
const SYSTEM_SKILL_ROUTES = {
  personality: {
    read: "/api/agent/personality/read",
    save: "/api/agent/personality/save",
  },
  instruction: {
    read: "/api/agent/instruction/read",
    save: "/api/agent/instruction/save",
  },
} as const satisfies Record<AgentSystemSkillId, { read: string; save: string }>;

/** 应用级系统设定呈现固定技能文档，文件结构与元数据由界面拥有，保存载荷只有正文。 */
export function SystemSkillEditor({
  id,
  on_back,
}: {
  id: AgentSystemSkillId;
  on_back: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const description = t(`knowledge_page.${id}_description`);
  const editor = useSystemSkillEditor(id);
  const { leaving, register_before_leave } = usePageLeave();
  useEffect(() => register_before_leave(editor.flush), [editor.flush, register_before_leave]);
  const locked = editor.locked || editor.busy || leaving;
  return (
    <section
      className="document-editor"
      aria-busy={!editor.saved && editor.busy}
      onCompositionStart={() => editor.compose(true)}
      onCompositionEnd={() => editor.compose(false)}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          if (!locked) void editor.flush();
        }
      }}
    >
      <DocumentEditorToolbar
        confirm_description={t("knowledge_page.editor.reset_skill_confirm")}
        path={[id, AGENT_SKILL_MAIN_FILE]}
        busy={editor.busy || leaving}
        locked={locked || !editor.saved}
        action="reset"
        on_action={editor.reset}
        status={
          !editor.saved
            ? null
            : editor.save_failure === "conflict"
              ? "conflict"
              : editor.save_failure
                ? "save_failed"
                : editor.dirty || editor.saving
                  ? "modified"
                  : "saved"
        }
        on_back={() => {
          void editor.flush().then((ok) => {
            if (ok) on_back();
          });
        }}
        recovery={
          editor.save_failure === "conflict" && (
            <div className="document-editor__recovery">
              <AppButton
                size="sm"
                variant="ghost"
                disabled={locked || editor.saving}
                onClick={() => {
                  void editor.recover(false);
                }}
              >
                {t("knowledge_page.editor.discard")}
              </AppButton>
              <AppButton
                size="sm"
                variant="outline"
                disabled={locked || editor.saving}
                onClick={() => {
                  void editor.recover(true);
                }}
              >
                {t("knowledge_page.editor.overwrite")}
              </AppButton>
            </div>
          )
        }
      />

      {editor.saved && (
        <SkillEditorWorkspace
          entries={SYSTEM_SKILL_FILES}
          path={AGENT_SKILL_MAIN_FILE}
          readonly
          busy={editor.busy || leaving}
          on_open={editor.flush}
        >
          <Card className="document-editor__content" data-readonly={locked || undefined}>
            <AppEditor
              key={editor.reset_count}
              class_name="document-editor__text"
              aria_label={AGENT_SKILL_MAIN_FILE}
              syntax="markdown"
              read_only={locked}
              indent_with_tab
              extensions={system_skill_editor_extension}
              value={format_skill_editor_document({
                name: id,
                description,
                body: editor.draft,
              })}
              on_change={(value) => editor.edit(read_skill_editor_document(value).body)}
            />
          </Card>
        </SkillEditorWorkspace>
      )}
      {!editor.saved && !editor.busy && <AppContentState status="error" />}
    </section>
  );
}

/** 重置、冲突恢复与自动保存共用串行边界，并监听全局配置广播同步外部修改。 */
function useSystemSkillEditor(id: AgentSystemSkillId) {
  const routes = SYSTEM_SKILL_ROUTES[id];
  const { settings_snapshot } = useDesktopState();
  const locked = Object.values(useRuntimeSnapshot().projects ?? {}).some(
    (project) => project.agent,
  ); // 应用级系统设定只与 AGENT 运行互斥。
  const environment = useRef({ locked });
  useLayoutEffect(() => {
    environment.current = { locked };
  }, [locked]);
  const reading = useRef<AbortController | null>(null);
  const operation = useRef<Promise<boolean> | null>(null); // 重置与冲突恢复接管草稿，离页等待同一请求。
  const autosave = useAutosaveDocument<AgentSystemSkillDocument>({
    initial: { busy: true },
    locked,
    read_text: (file) => file.body,
    equal: (left, right) => left.trim() === right.trim(),
    paused: () => operation.current !== null,
    save: (file, draft) =>
      api_fetch<AgentSystemSkillDocument>(routes.save, {
        body: draft,
        revision: file.revision,
      }),
  });
  const { state, current, mounted, update, cancel, report, write, flush: save } = autosave;
  /** 替换文档基线与草稿，并递增 `reset_count` 清除旧正文的撤销历史。 */
  const replace_document = useCallback(
    (file: AgentSystemSkillDocument) =>
      update({
        file,
        draft: file.body,
        save_failure: null,
        reset_count: current.current.reset_count + 1,
      }),
    [current, update],
  );
  /** 卸载或重新挂载时取消旧读取。 */
  const reload = useCallback(async () => {
    cancel();
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    update({ busy: true, save_failure: null });
    try {
      const file = await api_fetch<AgentSystemSkillDocument>(routes.read, {}, controller.signal);
      if (!controller.signal.aborted) replace_document(file);
    } catch (error) {
      if (!controller.signal.aborted) report(error, "load_failed");
    } finally {
      if (!controller.signal.aborted) update({ busy: false, loading: false });
    }
  }, [cancel, replace_document, report, routes.read, update]);
  useEffect(() => {
    void reload();
    return () => {
      reading.current?.abort();
    };
  }, [reload]);
  const last_settings = useRef(settings_snapshot); // 记录上次处理的设置快照引用，跳过首次渲染与无关更新
  // 外部配置变更（如主代理受控改写）到达时，本地无脏草稿且无在途操作则静默同步最新正文。
  useEffect(() => {
    if (last_settings.current === settings_snapshot) return;
    last_settings.current = settings_snapshot;
    const baseline = current.current.file;
    if (
      !baseline ||
      current.current.busy ||
      operation.current !== null ||
      write.current !== null ||
      current.current.draft.trim() !== baseline.body.trim()
    )
      return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    void api_fetch<AgentSystemSkillDocument>(routes.read, {}, controller.signal)
      .then((file) => {
        if (
          controller.signal.aborted ||
          !mounted.current ||
          current.current.busy ||
          operation.current !== null ||
          write.current !== null ||
          current.current.file !== baseline ||
          current.current.draft.trim() !== baseline.body.trim()
        )
          return;
        if (baseline.revision !== file.revision) replace_document(file);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && mounted.current) report(error, "load_failed");
      });
  }, [current, mounted, replace_document, report, routes.read, settings_snapshot, write]);
  /** 命令接管自动保存，等待在途写入后读取最新版本再执行目标动作。 */
  const run = async (
    action: (latest: AgentSystemSkillDocument) => Promise<void>,
  ): Promise<boolean> => {
    if (environment.current.locked || operation.current) return false;
    cancel();
    update({ busy: true });
    const pending = (async () => {
      try {
        if (write.current) await write.current;
        const latest = await api_fetch<AgentSystemSkillDocument>(routes.read, {});
        await action(latest);
        return true;
      } catch (error) {
        report(error);
        return false;
      } finally {
        update({ busy: false });
      }
    })();
    operation.current = pending;
    try {
      return await pending;
    } finally {
      operation.current = null;
    }
  };
  /** 等待在途保存，再用最新版本清除用户覆盖。 */
  const reset = () =>
    run(async (latest) => {
      replace_document(
        await api_fetch<AgentSystemSkillDocument>(routes.save, {
          body: null,
          revision: latest.revision,
        }),
      );
    });
  /** 放弃时换成最新正文，覆盖时以最新版本重新保存当前草稿。 */
  const recover = (overwrite: boolean) =>
    run(async (latest) => {
      if (!overwrite) {
        replace_document(latest);
        return;
      }
      const draft = current.current.draft;
      const file =
        draft.trim() === latest.body.trim()
          ? latest
          : await api_fetch<AgentSystemSkillDocument>(routes.save, {
              body: draft,
              revision: latest.revision,
            });
      update({ file, draft: file.body, save_failure: null });
    });
  /** 离页先等待重置或恢复，再检查普通保存。 */
  const flush = useCallback(async () => {
    if (operation.current && !(await operation.current)) return false;
    return save();
  }, [save]);
  return {
    ...state,
    saved: state.file,
    dirty: autosave.dirty,
    locked,
    reset,
    recover,
    flush,
    edit: autosave.edit,
    compose: autosave.compose,
  };
}
