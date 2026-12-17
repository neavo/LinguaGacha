import {
  resolve_prompt_template_language,
  type TranslationPromptLanguage,
} from "@domain/app-language";
import { resolveProjectChangeSeqForSections } from "@frontend/app/state/project-change-signal";
import { useProjectRuntimeSnapshot } from "@frontend/app/state/use-project-runtime";
import { push_error_toast, push_toast, dismiss_toast } from "@frontend/app/feedback/desktop-toast";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { useProjectFetch } from "@frontend/app/state/use-project-fetch";
import { DesktopApiError, is_project_missing_error } from "@frontend/app/desktop/desktop-api";

import { useI18n } from "@frontend/app/locale/locale-context";
import type {
  ProjectWriteOperation,
  ProjectWriteResultPayload,
} from "@frontend/app/state/desktop-project-write";
import { is_runtime_busy } from "@frontend/app/state/runtime-activity-store";
import { useDesktopState } from "@frontend/app/state/use-desktop-state";
import type { CustomPromptTemplate } from "@frontend/pages/custom-prompt-page/types";
import { useDebouncedCallback } from "@frontend/widgets/interactions/use-debounce";
import { AppError } from "@shared/error";

type PromptSlice = {
  text: string | null;
  enabled: boolean;
};

type PromptSaveOutcome = "saved" | "missing" | "failed"; // `missing` 表示工程已不存在，无法再落盘。

type SavedPrompt = {
  template: CustomPromptTemplate;
  language: TranslationPromptLanguage;
  slice: PromptSlice;
  revision: number;
};

type PromptTemplatePayload = {
  template?: Partial<CustomPromptTemplate>;
};

type PromptQueryPayload = {
  sectionRevisions?: {
    prompts?: unknown;
  };
  prompt?: Partial<PromptSlice>;
};

type UseCustomPromptEditorStateResult = {
  load_status: "loading" | "ready" | "error";
  reload_prompt: () => Promise<void>;

  template: CustomPromptTemplate;
  prompt_text: string;
  enabled: boolean;
  readonly: boolean;
  update_prompt_text: (next_text: string) => void;
  update_enabled: (next_enabled: boolean) => Promise<boolean>;
  replace_prompt_text: (next_text: string | null) => Promise<boolean>;
  flush_prompt_change: (options?: { allow_missing?: boolean }) => Promise<boolean>;
};

const CUSTOM_PROMPT_SAVE_WRITE: ProjectWriteOperation = "custom-prompt.prompt_save";
export const CUSTOM_PROMPT_AUTOSAVE_DELAY_MS = 1000;

const EMPTY_PROMPT_TEMPLATE: CustomPromptTemplate = {
  default_text: "",
  prefix_text: "",
  suffix_text: "",
};
const EMPTY_PROMPT_SLICE: PromptSlice = { text: null, enabled: false };

/** 收窄模板回包中的可选文本字段。 */
function normalize_prompt_template(
  template: Partial<CustomPromptTemplate> | undefined,
): CustomPromptTemplate {
  return {
    default_text: String(template?.default_text ?? ""),
    prefix_text: String(template?.prefix_text ?? ""),
    suffix_text: String(template?.suffix_text ?? ""),
  };
}

/** 忽略正文首尾空白，但 null 与空字符串仍代表不同覆盖身份。 */
function are_prompt_texts_equal(left: string | null, right: string | null): boolean {
  return left?.trim() === right?.trim();
}

/** 正文覆盖与启用态共同决定是否需要提交。 */
function are_prompt_slices_equal(left: PromptSlice, right: PromptSlice): boolean {
  return are_prompt_texts_equal(left.text, right.text) && left.enabled === right.enabled;
}

/** 查询与写入回包必须提供可用于下一次提交的 revision。 */
function read_prompts_revision(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new AppError("runtime.internal_invariant", {
      diagnostic_context: {
        reason: "invalid_custom_prompt_revision",
      },
    });
  }
  return value;
}

/** 管理当前项目的提示词草稿、串行保存与恢复状态。 */
export function useCustomPromptEditorState(): UseCustomPromptEditorStateResult {
  const api_fetch = useProjectFetch();
  const { t } = useI18n();

  const { active_project, project_snapshot, settings_snapshot, commit_project_write } =
    useDesktopState();
  const cache = active_project?.pageSnapshots;
  const template_language = resolve_prompt_template_language(settings_snapshot.app_language);
  const language = useRef(template_language);
  useLayoutEffect(() => {
    language.current = template_language;
  }, [template_language]);
  const cached = cache?.get("prompts")?.data as SavedPrompt | undefined;
  const read_seq = useCallback(
    () =>
      active_project
        ? resolveProjectChangeSeqForSections(active_project.projectChange.getSnapshot(), [
            "prompts",
          ])
        : 0,
    [active_project],
  );
  const runtime_snapshot = useProjectRuntimeSnapshot();
  const [load_status, set_load_status] = useState<"loading" | "ready" | "error">(
    cached ? "ready" : "loading",
  );
  const readonly = is_runtime_busy(runtime_snapshot) || load_status !== "ready";

  const [template, set_template] = useState<CustomPromptTemplate>(
    cached?.template ?? EMPTY_PROMPT_TEMPLATE,
  );
  const [prompt_text, set_prompt_text] = useState<string | null>(cached?.slice.text ?? null); // 编辑缓冲保留空白，保存意图由 desired_ref 持有。
  const [enabled, set_enabled] = useState(cached?.slice.enabled ?? false);
  const [prev_project_identity, set_prev_project_identity] = useState({
    loaded: project_snapshot.loaded,
    path: project_snapshot.path,
    cache,
  });
  // 工程卸载或切换时同步重置展示态与加载态。
  if (
    prev_project_identity.loaded !== project_snapshot.loaded ||
    prev_project_identity.path !== project_snapshot.path ||
    prev_project_identity.cache !== cache
  ) {
    set_prev_project_identity({
      loaded: project_snapshot.loaded,
      path: project_snapshot.path,
      cache,
    });
    if (!project_snapshot.loaded) {
      set_template(EMPTY_PROMPT_TEMPLATE);
      set_prompt_text(null);
      set_enabled(false);
      set_load_status("loading");
    } else if (!cached) {
      set_load_status("loading");
    }
  }
  const desired_ref = useRef<PromptSlice>(cached?.slice ?? EMPTY_PROMPT_SLICE); // 当前编辑意图，每次编辑替换整个值。
  const persisted_ref = useRef<PromptSlice>(cached?.slice ?? EMPTY_PROMPT_SLICE); // 仅成功查询或写入推进保存基线。
  const prompts_revision_ref = useRef(cached?.revision ?? 0); // 下一次写入使用后端确认的乐观锁 revision。
  const write_promise_ref = useRef<{
    generation: number;
    promise: Promise<PromptSaveOutcome>;
  } | null>(null);
  const identity_generation_ref = useRef(0); // 项目切换与卸载隔离旧查询和在途写入回包。
  const previous_template_language = useRef(template_language);
  const readonly_ref = useRef(readonly); // 异步保存读取最新占用状态，Effect 也借此识别解锁。
  const save_error_toast_ref = useRef<ReturnType<typeof push_error_toast> | null>(null); // 保存恢复通知随当前尝试和页面生命周期失效。
  const cancel_debounced_save_ref = useRef<() => void>(() => {}); // 打破错误通知回调与防抖保存之间的循环引用。

  /** 关闭恢复通知并使已排队的旧点击失效。 */
  const clear_save_error = useCallback((): void => {
    if (save_error_toast_ref.current !== null) {
      dismiss_toast(save_error_toast_ref.current);
      save_error_toast_ref.current = null;
    }
  }, []);

  /** 读取固定模板及默认正文。 */
  const fetch_prompt_template = useCallback(async (): Promise<CustomPromptTemplate> => {
    const payload = await api_fetch<PromptTemplatePayload>("/api/quality/prompts/template", {});
    return normalize_prompt_template(payload.template);
  }, [api_fetch]);

  /** 正文与 revision 来自同一次权威查询。 */
  const fetch_prompt_snapshot = useCallback(async (): Promise<{
    slice: PromptSlice;
    prompts_revision: number;
  }> => {
    const payload = await api_fetch<PromptQueryPayload>("/api/quality/prompts/view", {});
    return {
      slice: {
        text: payload.prompt?.text ?? null,
        enabled: Boolean(payload.prompt?.enabled),
      },
      prompts_revision: read_prompts_revision(payload.sectionRevisions?.prompts),
    };
  }, [api_fetch]);

  /** 保存开始和项目切换都会清除通知身份，撤销仅处理当前失败留下的草稿。 */
  const notify_save_error = useCallback(
    (error: unknown, generation: number): void => {
      if (identity_generation_ref.current !== generation) return;
      const toast_id = push_error_toast(t("app.feedback.save_failed"), error, {
        action: {
          label: t("custom_prompt_page.save.discard"),
          onClick: () => {
            if (save_error_toast_ref.current !== toast_id) return;
            cancel_debounced_save_ref.current();
            clear_save_error();
            desired_ref.current = persisted_ref.current;
            set_prompt_text(persisted_ref.current.text);
            set_enabled(persisted_ref.current.enabled);
          },
        },
      });
      save_error_toast_ref.current = toast_id;
    },
    [clear_save_error, t],
  );

  /** 保存捕获的草稿；revision 冲突刷新后只重试一次。 */
  const commit_captured_slice = useCallback(
    async (captured_slice: PromptSlice, generation: number): Promise<PromptSaveOutcome> => {
      const attempt = async (allow_revision_retry: boolean): Promise<PromptSaveOutcome> => {
        const request_seq = read_seq();
        try {
          const result = await commit_project_write({
            operation: CUSTOM_PROMPT_SAVE_WRITE,
            run: async () => {
              return await api_fetch<ProjectWriteResultPayload>("/api/quality/prompts/save", {
                expected_section_revisions: {
                  prompts: prompts_revision_ref.current,
                },
                text: captured_slice.text,
                enabled: captured_slice.enabled,
              });
            },
          });
          if (identity_generation_ref.current === generation) {
            persisted_ref.current = captured_slice;
            prompts_revision_ref.current = read_prompts_revision(
              result.write_result.changes.at(-1)?.sectionRevisions?.prompts,
            );
            const saved = cache?.get("prompts")?.data as SavedPrompt | undefined;
            if (saved)
              cache?.set("prompts", {
                seq: request_seq, // 若写入期间收到其他变更，回切再核对保存基线。
                data: { ...saved, slice: captured_slice, revision: prompts_revision_ref.current },
              });
          }
          return "saved";
        } catch (error) {
          if (
            allow_revision_retry &&
            error instanceof DesktopApiError &&
            error.code === "data.revision_conflict" &&
            identity_generation_ref.current === generation
          ) {
            try {
              const refreshed_snapshot = await fetch_prompt_snapshot();
              if (identity_generation_ref.current !== generation) {
                return "failed";
              }
              prompts_revision_ref.current = refreshed_snapshot.prompts_revision;
              return await attempt(false);
            } catch (refresh_error) {
              notify_save_error(refresh_error, generation);
              return is_project_missing_error(refresh_error) ? "missing" : "failed";
            }
          }
          notify_save_error(error, generation);
          return is_project_missing_error(error) ? "missing" : "failed";
        }
      };
      return await attempt(true);
    },
    [api_fetch, cache, read_seq, commit_project_write, fetch_prompt_snapshot, notify_save_error],
  );

  /** 串行提交最新草稿，在途请求结束后再处理后续编辑。 */
  const drain_prompt_change = useCallback(async (): Promise<PromptSaveOutcome> => {
    while (write_promise_ref.current !== null) {
      const active_write = write_promise_ref.current;
      const current_generation = identity_generation_ref.current;
      const outcome = await active_write.promise;
      if (active_write.generation === current_generation) {
        return outcome;
      }
    }
    clear_save_error();
    if (are_prompt_slices_equal(desired_ref.current, persisted_ref.current)) {
      return "saved";
    }
    if (readonly) {
      push_toast("warning", t("custom_prompt_page.save.waiting"));
      return "failed";
    }

    const generation = identity_generation_ref.current;
    const write_promise = (async (): Promise<PromptSaveOutcome> => {
      while (
        identity_generation_ref.current === generation &&
        !readonly_ref.current &&
        !are_prompt_slices_equal(desired_ref.current, persisted_ref.current)
      ) {
        const desired = desired_ref.current;
        const persisted = persisted_ref.current;
        const captured_slice = {
          ...desired,
          // 只提交开关变化时保留持久化原文，避免顺带改写首尾空白。
          text: are_prompt_texts_equal(desired.text, persisted.text)
            ? persisted.text
            : desired.text,
        };
        const outcome = await commit_captured_slice(captured_slice, generation);
        if (outcome !== "saved") return outcome;
      }
      return identity_generation_ref.current === generation &&
        are_prompt_slices_equal(desired_ref.current, persisted_ref.current)
        ? "saved"
        : "failed";
    })();
    write_promise_ref.current = {
      generation,
      promise: write_promise,
    };
    try {
      return await write_promise;
    } finally {
      if (write_promise_ref.current?.promise === write_promise) {
        write_promise_ref.current = null;
      }
    }
  }, [clear_save_error, commit_captured_slice, readonly, t]);

  const debounced_prompt_save = useDebouncedCallback(() => {
    void drain_prompt_change();
  }, CUSTOM_PROMPT_AUTOSAVE_DELAY_MS);
  useLayoutEffect(() => {
    cancel_debounced_save_ref.current = debounced_prompt_save.cancel;
  }, [debounced_prompt_save]);

  /** 显式保存与离页先取消防抖再等待草稿收束；仅离页路径在工程已缺失时放行。 */
  const flush_prompt_change = useCallback(
    async (options?: { allow_missing?: boolean }): Promise<boolean> => {
      debounced_prompt_save.cancel();
      const outcome = await drain_prompt_change();
      return outcome === "saved" || (options?.allow_missing === true && outcome === "missing");
    },
    [debounced_prompt_save, drain_prompt_change],
  );

  /** 按当前工程与语言异步拉取缺失的模板、正文和提交基线。 */
  const load_prompt_async = useCallback(
    async (generation: number, on_error: (error: unknown) => void): Promise<void> => {
      const seq = read_seq();
      const previous = cache?.get("prompts");
      const saved = previous?.data as SavedPrompt | undefined;
      if (saved?.language === language.current && previous?.seq === seq) return;
      const requested_language = language.current;
      const baseline = desired_ref.current;
      try {
        const [next_template, prompt_snapshot] = await Promise.all([
          saved?.language === requested_language ? saved.template : fetch_prompt_template(),
          previous?.seq === seq && saved
            ? { slice: saved.slice, prompts_revision: saved.revision }
            : fetch_prompt_snapshot(),
        ]);
        if (identity_generation_ref.current !== generation) return;
        if (desired_ref.current !== baseline) return;
        const slice = prompt_snapshot.slice;
        cache?.set("prompts", {
          seq,
          data: {
            language: requested_language,
            template: next_template,
            revision: prompt_snapshot.prompts_revision,
            slice,
          },
        });
        if (language.current === requested_language) set_template(next_template);
        set_prompt_text(slice.text);
        set_enabled(slice.enabled);
        desired_ref.current = slice;
        persisted_ref.current = slice;
        prompts_revision_ref.current = prompt_snapshot.prompts_revision;
        set_load_status("ready");
      } catch (error) {
        if (identity_generation_ref.current === generation) {
          set_load_status(previous ? "ready" : "error");
          on_error(error);
        }
      }
    },
    [cache, fetch_prompt_snapshot, fetch_prompt_template, read_seq],
  );

  /** 语言切换后仅刷新模板与缓存中的模板副本，不覆盖未保存草稿。 */
  const refresh_prompt_template = useCallback(
    async (
      generation: number,
      requested_language: TranslationPromptLanguage,
      on_error: (error: unknown) => void,
    ): Promise<void> => {
      try {
        const next_template = await fetch_prompt_template();
        if (
          identity_generation_ref.current === generation &&
          language.current === requested_language
        ) {
          const entry = cache?.get("prompts");
          if (entry)
            cache?.set("prompts", {
              ...entry,
              data: {
                ...(entry.data as SavedPrompt),
                language: requested_language,
                template: next_template,
              },
            });
          set_template(next_template);
          if (desired_ref.current.text === null) set_prompt_text(null); // 换模板时清除沿用旧模板的未保存空白。
        }
      } catch (error) {
        if (identity_generation_ref.current === generation) {
          on_error(error);
        }
      }
    },
    [cache, fetch_prompt_template],
  );

  /** 重试入口共同读取模板、正文和提交基线。 */
  const reload_prompt = useCallback(async (): Promise<void> => {
    const generation = ++identity_generation_ref.current;
    clear_save_error();
    debounced_prompt_save.cancel();

    if (!project_snapshot.loaded) {
      set_template(EMPTY_PROMPT_TEMPLATE);
      set_prompt_text(null);
      set_enabled(false);
      desired_ref.current = EMPTY_PROMPT_SLICE;
      persisted_ref.current = EMPTY_PROMPT_SLICE;
      prompts_revision_ref.current = 0;
      set_load_status("loading");
      return;
    }
    if (!cache?.get("prompts")) set_load_status("loading");
    await load_prompt_async(generation, (error) => {
      push_error_toast(t("app.feedback.load_failed"), error);
    });
  }, [
    cache,
    clear_save_error,
    debounced_prompt_save,
    load_prompt_async,
    project_snapshot.loaded,
    t,
  ]);

  const notify_load_failed = useEffectEvent((error: unknown) => {
    push_error_toast(t("app.feedback.load_failed"), error);
  });

  const project_key = project_snapshot.loaded ? project_snapshot.path : null;
  useEffect(() => {
    const generation = ++identity_generation_ref.current;
    clear_save_error();
    debounced_prompt_save.cancel();

    if (project_key === null) {
      desired_ref.current = EMPTY_PROMPT_SLICE;
      persisted_ref.current = EMPTY_PROMPT_SLICE;
      prompts_revision_ref.current = 0;
    } else {
      void load_prompt_async(generation, (error) => {
        notify_load_failed(error);
      });
    }

    return () => {
      identity_generation_ref.current += 1;
      clear_save_error();
      debounced_prompt_save.cancel();
    };
  }, [clear_save_error, debounced_prompt_save, load_prompt_async, project_key]);

  useEffect(() => {
    if (previous_template_language.current === template_language) return;
    previous_template_language.current = template_language;
    if (!project_snapshot.loaded) return;
    void refresh_prompt_template(identity_generation_ref.current, template_language, (error) => {
      notify_load_failed(error);
    });
  }, [project_snapshot.loaded, refresh_prompt_template, template_language]);

  useEffect(() => {
    const was_readonly = readonly_ref.current;
    readonly_ref.current = readonly;
    if (readonly) {
      debounced_prompt_save.cancel();
      return;
    }
    if (was_readonly && !are_prompt_slices_equal(desired_ref.current, persisted_ref.current)) {
      debounced_prompt_save.schedule();
    }
  }, [debounced_prompt_save, readonly]);

  /** 编辑更新期望值，并安排下一次自动保存。 */
  const update_prompt_text = useCallback(
    (next_text: string): void => {
      if (readonly) {
        return;
      }
      set_prompt_text(next_text);
      if (next_text.trim() === (desired_ref.current.text ?? template.default_text).trim()) return;
      desired_ref.current = {
        ...desired_ref.current,
        // 尚未保存覆盖时撤销回默认正文，继续保留继承状态。
        text:
          persisted_ref.current.text === null &&
          are_prompt_texts_equal(next_text, template.default_text)
            ? null
            : next_text,
      };

      debounced_prompt_save.schedule();
    },
    [debounced_prompt_save, readonly, template.default_text],
  );

  /** 导入或预设替换立即保存，失败恢复原草稿。 */
  const replace_prompt_text = useCallback(
    async (next_text: string | null): Promise<boolean> => {
      if (readonly) {
        return false;
      }
      debounced_prompt_save.cancel();
      const previous_slice = desired_ref.current;
      const previous_prompt_text = prompt_text;
      const next_slice = {
        ...previous_slice,
        text: next_text,
      };
      set_prompt_text(next_slice.text);
      desired_ref.current = next_slice;
      const outcome = await drain_prompt_change();
      if (outcome !== "saved" && desired_ref.current === next_slice) {
        desired_ref.current = previous_slice;
        set_prompt_text(previous_prompt_text);

        if (
          outcome === "failed" &&
          !are_prompt_slices_equal(previous_slice, persisted_ref.current)
        ) {
          debounced_prompt_save.schedule();
        }
      }
      return outcome === "saved";
    },
    [debounced_prompt_save, drain_prompt_change, prompt_text, readonly],
  );

  /** 开关与最新正文一起保存，成功后确认启用状态。 */
  const update_enabled = useCallback(
    async (next_enabled: boolean): Promise<boolean> => {
      if (readonly) {
        return false;
      }
      debounced_prompt_save.cancel();
      const previous_slice = desired_ref.current;
      const next_slice = {
        ...previous_slice,
        enabled: next_enabled,
      };
      desired_ref.current = next_slice;
      const outcome = await drain_prompt_change();
      if (outcome === "saved") {
        set_enabled(next_enabled);
      } else if (desired_ref.current === next_slice) {
        desired_ref.current = previous_slice;

        if (
          outcome === "failed" &&
          !are_prompt_slices_equal(previous_slice, persisted_ref.current)
        ) {
          debounced_prompt_save.schedule();
        }
      }
      return outcome === "saved";
    },
    [debounced_prompt_save, drain_prompt_change, readonly],
  );

  return {
    load_status,
    reload_prompt,
    template,
    prompt_text: prompt_text ?? template.default_text,
    enabled,
    readonly,
    update_prompt_text,
    update_enabled,
    replace_prompt_text,
    flush_prompt_change,
  };
}
