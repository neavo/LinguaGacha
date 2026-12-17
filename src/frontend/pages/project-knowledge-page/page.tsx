import { is_project_missing_error } from "@frontend/app/desktop/desktop-api";
import { resolveProjectChangeSeqForSections } from "@frontend/app/state/project-change-signal";
import { useProjectRuntimeSnapshot } from "@frontend/app/state/use-project-runtime";
import { type JSX, useCallback, useEffect, useRef } from "react";
import { PROJECT_KNOWLEDGE_DOCUMENT, type KnowledgeFile } from "@shared/project-knowledge";
import { useProjectFetch } from "@frontend/app/state/use-project-fetch";
import { useI18n } from "@frontend/app/locale/locale-context";
import { usePageLeave } from "@frontend/app/navigation/page-leave-context";
import { useDesktopState } from "@frontend/app/state/use-desktop-state";
import { Card } from "@frontend/widgets/card/card";
import { AppButton } from "@frontend/widgets/app-button";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { AppEditor } from "@frontend/widgets/app-editor/app-editor";
import { DocumentEditorToolbar } from "@frontend/features/document-editor/document-editor-toolbar";
import type { ProjectWriteResult } from "@shared/project-event";
import { useAutosaveDocument } from "@frontend/features/document-editor/use-autosave-document";

export function ProjectKnowledgeEditor({ on_back }: { on_back?: () => void } = {}): JSX.Element {
  const { t } = useI18n();
  const editor = useProjectKnowledgeEditor();
  const { leaving, register_before_leave } = usePageLeave();
  useEffect(() => register_before_leave(editor.flush), [editor.flush, register_before_leave]);
  const locked = editor.locked || editor.busy || editor.loading || leaving;
  return (
    <section
      className="document-editor"
      aria-busy={editor.loading}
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
        path={[PROJECT_KNOWLEDGE_DOCUMENT]}
        action="reset"
        confirm_description={t("knowledge_page.editor.reset_knowledge_confirm")}
        on_action={editor.reset}
        busy={editor.busy || leaving}
        locked={locked || !editor.file}
        status={
          !editor.file
            ? null
            : editor.save_failure === "conflict"
              ? "conflict"
              : editor.save_failure
                ? "save_failed"
                : editor.dirty || editor.saving
                  ? "modified"
                  : "saved"
        }
        on_back={
          on_back
            ? () => {
                void editor.flush().then((ok) => {
                  if (ok) on_back();
                });
              }
            : undefined
        }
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
      {editor.file && (
        <Card className="document-editor__content" data-readonly={locked || undefined}>
          <AppEditor
            key={editor.reset_count}
            class_name="document-editor__text"
            aria_label={PROJECT_KNOWLEDGE_DOCUMENT}
            syntax="markdown"
            read_only={locked}
            indent_with_tab
            value={editor.draft}
            on_change={editor.edit}
          />
        </Card>
      )}
      {!editor.file && (
        <AppContentState status={editor.loading ? "loading" : "error"} on_retry={editor.reload} />
      )}
    </section>
  );
}

/** 编辑器统一使用 LF，草稿和保存基线按同一换行形式比较。 */
function read_knowledge_text(file: KnowledgeFile): string {
  return file.text.replace(/\r\n?/g, "\n");
}

/** 页面只持有当前草稿，指纹冲突与事务写入交给工程服务。 */
function useProjectKnowledgeEditor() {
  const api_fetch = useProjectFetch();
  const { locale } = useI18n();
  const { active_project, commit_project_write } = useDesktopState();
  const cache = active_project?.pageSnapshots;
  const cached = cache?.get("knowledge")?.data as
    | { file: KnowledgeFile; locale: typeof locale }
    | undefined;
  const read_seq = useCallback(
    () =>
      active_project
        ? resolveProjectChangeSeqForSections(active_project.projectChange.getSnapshot(), [
            "knowledge",
          ])
        : 0,
    [active_project],
  );
  const locked = useProjectRuntimeSnapshot().owner !== null;
  const operation = useRef<Promise<boolean> | null>(null); // 暂停自动保存，离页等待同一命令。
  /** 自动保存、覆盖和重置共用工程写入回执。 */
  async function save(file: KnowledgeFile, text: string | null): Promise<KnowledgeFile> {
    const result = await commit_project_write({
      operation: "knowledge.save",
      run: () =>
        api_fetch<ProjectWriteResult & { document: KnowledgeFile }>("/api/project/knowledge/save", {
          fp: file.fp,
          text,
        }),
    });
    cache?.set("knowledge", { data: { file: result.payload.document, locale } }); // 保存后保留正文，回切时核对在途变更。
    return result.payload.document;
  }
  const autosave = useAutosaveDocument<KnowledgeFile>({
    locked,
    initial: cached
      ? { file: cached.file, draft: read_knowledge_text(cached.file), loading: false }
      : {},
    read_text: read_knowledge_text,
    paused: () => operation.current !== null,
    save,
    allow_leave_on_error: is_project_missing_error,
  });
  const { current, mounted, update, report, cancel, flush, write } = autosave;
  const replace_document = useCallback(
    (file: KnowledgeFile) =>
      update({
        file,
        draft: read_knowledge_text(file),
        save_failure: null,
        reset_count: current.current.reset_count + 1, // 替换基线后清除旧正文的撤销历史。
      }),
    [current, update],
  );
  /** 读取成功后替换基线，已取消的读取不能覆盖当前草稿。 */
  const reload = useCallback(
    async (signal?: AbortSignal) => {
      const seq = read_seq();
      const baseline = current.current.file;
      if (!baseline) update({ loading: true });
      try {
        const file = await api_fetch<KnowledgeFile>("/api/project/knowledge/read", {}, signal);
        if (
          !signal?.aborted &&
          mounted.current &&
          operation.current === null &&
          current.current.file === baseline &&
          (!baseline || current.current.draft === read_knowledge_text(baseline))
        ) {
          cache?.set("knowledge", { seq, data: { file, locale } });
          // 补位模板换语言时，后端仍使用空正文指纹。
          if (baseline?.fp !== file.fp || baseline.text !== file.text) replace_document(file);
        }
      } catch (error) {
        if (!signal?.aborted && mounted.current) report(error, "load_failed");
      } finally {
        if (!signal?.aborted && mounted.current) update({ loading: false });
      }
    },
    [api_fetch, cache, current, locale, mounted, read_seq, replace_document, update, report],
  );
  useEffect(() => {
    const entry = cache?.get("knowledge");
    const last = entry?.data as typeof cached;
    if (entry?.seq === read_seq() && last?.locale === locale) return;
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [cache, locale, read_seq, reload]);
  /** 命令接管自动保存，等待在途写入后读取最新指纹。 */
  async function run(action: (file: KnowledgeFile) => Promise<void>) {
    if (operation.current || locked) return false;
    cancel();
    update({ busy: true });
    const pending = (async () => {
      await write.current;
      const latest = await api_fetch<KnowledgeFile>("/api/project/knowledge/read", {});
      await action(latest);
      return true;
    })().catch((error: unknown) => {
      report(error);
      return false;
    });
    operation.current = pending;
    try {
      return await pending;
    } finally {
      operation.current = null;
      update({ busy: false });
    }
  }
  /** 先等待文档命令，再判断最新草稿是否已保存。 */
  const finish = useCallback(async () => {
    if (operation.current && !(await operation.current)) return false;
    return flush();
  }, [flush]);
  return {
    ...autosave.state,
    dirty: autosave.dirty,
    locked,
    edit: autosave.edit,
    compose: autosave.compose,
    flush: finish,
    reload: () => reload(),
    reset: () =>
      run(async (latest) => {
        replace_document(await save(latest, null));
      }),
    /** 放弃时换成最新正文，覆盖时以最新指纹重新保存草稿。 */
    recover: (overwrite: boolean) =>
      run(async (latest) => {
        if (!overwrite) {
          replace_document(latest);
          return;
        }
        const draft = current.current.draft;
        const file = draft === read_knowledge_text(latest) ? latest : await save(latest, draft);
        update({ file, draft: read_knowledge_text(file), save_failure: null });
      }),
  };
}
