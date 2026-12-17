import { act, type JSX, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import {
  CUSTOM_PROMPT_AUTOSAVE_DELAY_MS,
  useCustomPromptEditorState,
} from "@frontend/pages/custom-prompt-page/use-custom-prompt-editor-state";

const { api_fetch_mock, push_toast_mock, dismiss_toast_mock } = vi.hoisted(() => ({
  api_fetch_mock: vi.fn(),
  push_toast_mock: vi.fn(),
  dismiss_toast_mock: vi.fn(),
}));

type SaveHandler = (body: Record<string, unknown>, save_index: number) => Promise<void> | void;

let runtime_fixture: {
  project_snapshot: { path: string; loaded: boolean };
  settings_snapshot: { app_language: string };
  commit_project_write: ReturnType<typeof vi.fn>;
  runtime_snapshot: { revision: number; owner: "batch_translation" | "agent" | null };
};
let latest_state: ReturnType<typeof useCustomPromptEditorState> | null = null;
let query_text: string | null = "项目提示词";
let query_enabled = false;
let query_revision = 3;
let query_handler: (() => Promise<Record<string, unknown>>) | null = null;
let save_handler: SaveHandler | null = null;
let save_index = 0;
let save_in_flight = 0;
let max_save_in_flight = 0;

vi.mock("@frontend/app/desktop/desktop-api", async (import_original) => ({
  ...(await import_original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: api_fetch_mock,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => runtime_fixture,
  useRuntimeSnapshot: () => runtime_fixture.runtime_snapshot,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast_mock,
  push_toast: push_toast_mock,
  dismiss_toast: dismiss_toast_mock,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

function make_query_payload(
  text = query_text,
  enabled = query_enabled,
  revision = query_revision,
): Record<string, unknown> {
  return {
    prompt: { text, enabled },
    sectionRevisions: { prompts: revision },
  };
}

function Probe(): JSX.Element | null {
  const state = useCustomPromptEditorState();
  useEffect(() => {
    latest_state = state;
  }, [state]);
  return null;
}

describe("useCustomPromptEditorState", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    runtime_fixture = {
      project_snapshot: { path: "E:/demo/project.lg", loaded: true },
      settings_snapshot: { app_language: "ZH" },
      commit_project_write: vi.fn(
        async ({ run }: { run: () => Promise<Record<string, unknown>> }) => {
          const payload = await run();
          const rev = Number(payload["prompts_revision"]);
          return {
            payload,
            write_result: {
              accepted: true,
              changes: [
                {
                  source: "quality_prompt_save",
                  projectPath: runtime_fixture.project_snapshot.path,
                  projectRevision: rev,
                  updatedSections: ["prompts"],
                  qualityStatisticsScope: "all",
                  sectionRevisions: { prompts: rev },
                  eventId: `test-${rev}`,
                },
              ],
            },
          };
        },
      ),
      runtime_snapshot: { revision: 0, owner: null },
    };
    latest_state = null;
    query_text = "项目提示词";
    query_enabled = false;
    query_revision = 3;
    query_handler = null;
    save_handler = null;
    save_index = 0;
    save_in_flight = 0;
    max_save_in_flight = 0;
    push_toast_mock.mockReset().mockImplementation(() => push_toast_mock.mock.calls.length);
    dismiss_toast_mock.mockReset();
    api_fetch_mock
      .mockReset()
      .mockImplementation(async (path: string, body: Record<string, unknown> = {}) => {
        if (path === "/api/quality/prompts/template") {
          return {
            template: { default_text: "默认提示词", prefix_text: "前缀", suffix_text: "后缀" },
          };
        }
        if (path === "/api/quality/prompts/view") {
          return query_handler ? await query_handler() : make_query_payload();
        }
        if (path === "/api/quality/prompts/save") {
          save_index += 1;
          save_in_flight += 1;
          max_save_in_flight = Math.max(max_save_in_flight, save_in_flight);
          try {
            await save_handler?.(body, save_index);
          } finally {
            save_in_flight -= 1;
          }
          const expected = body["expected_section_revisions"] as
            | Record<string, unknown>
            | undefined;
          return { prompts_revision: Number(expected?.["prompts"] ?? 0) + 1 };
        }
        throw new Error(`未处理的测试请求：${path}`);
      });
  });

  afterEach(async () => {
    if (root !== null) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    container = null;
    root = null;
    vi.useRealTimers();
  });

  async function flush_microtasks(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function render_probe(): Promise<void> {
    if (container === null) {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }
    await act(async () => root?.render(<Probe />));
    await flush_microtasks();
  }

  function get_save_payloads(): Record<string, unknown>[] {
    return api_fetch_mock.mock.calls
      .filter(([path]) => path === "/api/quality/prompts/save")
      .map(([, body]) => body as Record<string, unknown>);
  }

  it("默认模板不误触发保存，防抖合并编辑并支持显式覆盖与恢复默认", async () => {
    query_text = null;
    query_enabled = true;
    await render_probe();

    expect(latest_state?.prompt_text).toBe("默认提示词");
    await act(async () => vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS));
    expect(get_save_payloads()).toHaveLength(0);

    // 仅首尾空白改动或改回原基线不提交；切换开关时保持原覆盖值 null
    await act(async () => {
      latest_state?.update_prompt_text("新正文");
      latest_state?.update_prompt_text(" \n默认提示词\t ");
      vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS);
      await latest_state?.flush_prompt_change();
    });
    expect(get_save_payloads()).toEqual([]);

    // 连续编辑在防抖到期后保存原始草稿
    await act(async () => {
      latest_state?.update_prompt_text("第一次");
      latest_state?.update_prompt_text("  最终提示词  ");
      vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS - 1);
    });
    expect(get_save_payloads()).toHaveLength(0);
    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });

    // 显式选择空串与恢复默认均保留当前启用态
    await act(async () => {
      await latest_state?.replace_prompt_text("");
      await latest_state?.replace_prompt_text(null);
    });

    expect(latest_state?.prompt_text).toBe("默认提示词");
    expect(get_save_payloads()).toMatchObject([
      { expected_section_revisions: { prompts: 3 }, text: "  最终提示词  ", enabled: true },
      { text: "", enabled: true },
      { text: null, enabled: true },
    ]);
    expect(push_toast_mock).not.toHaveBeenCalledWith("success", expect.anything());
  });

  it.each([
    [null, "新语言默认正文"],
    ["旧正文", "旧正文"],
  ] as const)("语言切换刷新默认模板而保留覆盖值 %s", async (text, expected_text) => {
    query_text = text;
    await render_probe();
    if (text === null) {
      await act(async () => latest_state?.update_prompt_text(" 默认提示词\n"));
    }
    api_fetch_mock.mockResolvedValueOnce({ template: { default_text: "新语言默认正文" } });
    runtime_fixture.settings_snapshot.app_language = "EN";
    await render_probe();

    expect(latest_state?.prompt_text).toBe(expected_text);
    await act(async () => {
      await latest_state?.update_enabled(true);
    });
    expect(get_save_payloads()).toMatchObject([{ text, enabled: true }]);
  });

  it("保存期间保持单飞串行，Agent 锁定暂停后续提交并在解锁后落盘最新草稿", async () => {
    let release_first_save: (() => void) | null = null;
    const first_save = new Promise<void>((resolve) => {
      release_first_save = resolve;
    });
    save_handler = async (_body, idx) => {
      if (idx === 1) await first_save;
    };
    await render_probe();

    await act(async () => {
      latest_state?.update_prompt_text("在途版本");
      vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS);
      await Promise.resolve();
    });
    await act(async () => latest_state?.update_prompt_text("锁定后待保存版本"));

    runtime_fixture.runtime_snapshot = { revision: 1, owner: "agent" };
    await render_probe();
    await act(async () => {
      release_first_save?.();
      vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS);
    });
    await flush_microtasks();
    expect(max_save_in_flight).toBe(1);
    expect(get_save_payloads()).toMatchObject([{ text: "在途版本" }]);

    runtime_fixture.runtime_snapshot = { revision: 2, owner: null };
    await render_probe();
    await act(async () => vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS));
    await flush_microtasks();
    expect(get_save_payloads()).toMatchObject([
      { expected_section_revisions: { prompts: 3 }, text: "在途版本" },
      { expected_section_revisions: { prompts: 4 }, text: "锁定后待保存版本" },
    ]);
  });

  it("revision 冲突刷新版本号并仅重试一次", async () => {
    let query_count = 0;
    query_handler = async () => {
      query_count += 1;
      if (query_count > 1) query_revision = 8;
      return make_query_payload();
    };
    save_handler = (_body, idx) => {
      if (idx === 1) throw new DesktopApiError({ code: "data.revision_conflict" });
    };
    await render_probe();

    await act(async () => {
      latest_state?.update_prompt_text("冲突后的本地草稿");
      vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS);
    });
    await flush_microtasks();

    expect(query_count).toBe(2);
    expect(get_save_payloads()).toMatchObject([
      { expected_section_revisions: { prompts: 3 } },
      { expected_section_revisions: { prompts: 8 } },
    ]);
    expect(push_toast_mock).not.toHaveBeenCalledWith(expect.anything(), expect.any(Error));
  });

  it("保存失败保留原基线与草稿，支持撤销回滚及重试成功后使旧通知失效", async () => {
    save_handler = (_body, idx) => {
      if (idx === 1 || idx === 3) throw new Error("offline");
    };
    await render_probe();

    // 1. 首次自动保存失败 -> 保留草稿且基线 revision 不变
    await act(async () => {
      latest_state?.update_prompt_text("失败版本");
      vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS);
    });
    await flush_microtasks();
    expect(push_toast_mock).toHaveBeenCalledWith(
      "app.feedback.save_failed",
      expect.any(Error),
      expect.objectContaining({
        action: { label: "custom_prompt_page.save.discard", onClick: expect.any(Function) },
      }),
    );
    const first_discard = (push_toast_mock.mock.lastCall![2] as { action: { onClick: () => void } })
      .action.onClick;

    // 2. 下一次编辑沿用原 revision 成功 -> 关闭旧通知且旧撤销回调失效
    await act(async () => {
      latest_state?.update_prompt_text("已保存版本");
      vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS);
    });
    await flush_microtasks();
    expect(dismiss_toast_mock).toHaveBeenCalledWith(1);
    await act(async () => {
      latest_state?.update_prompt_text("待离页草稿");
      first_discard();
    });
    expect(latest_state?.prompt_text).toBe("待离页草稿");

    // 3. 离页 flush 失败 -> 拦截离页；触发撤销恢复到最新成功基线并允许离页
    await act(async () => {
      expect(await latest_state?.flush_prompt_change()).toBe(false);
    });
    const second_discard = (
      push_toast_mock.mock.lastCall![2] as { action: { onClick: () => void } }
    ).action.onClick;
    await act(async () => {
      second_discard();
      expect(await latest_state?.flush_prompt_change()).toBe(true);
    });

    expect(latest_state?.prompt_text).toBe("已保存版本");
    expect(get_save_payloads()).toMatchObject([
      { expected_section_revisions: { prompts: 3 }, text: "失败版本" },
      { expected_section_revisions: { prompts: 3 }, text: "已保存版本" },
      { expected_section_revisions: { prompts: 4 }, text: "待离页草稿" },
    ]);
  });

  it("开关立即收束最新草稿，失败时不污染后续编辑的启用态", async () => {
    save_handler = (_body, idx) => {
      if (idx === 1) throw new Error("启用失败");
    };
    await render_probe();

    await act(async () => latest_state?.update_prompt_text("待保存草稿"));
    await act(async () => {
      await latest_state?.update_enabled(true);
    });
    expect(latest_state?.enabled).toBe(false);

    await act(async () => {
      latest_state?.update_prompt_text("继续编辑");
      vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS);
    });
    await flush_microtasks();

    expect(get_save_payloads()).toMatchObject([
      { text: "待保存草稿", enabled: true },
      { text: "继续编辑", enabled: false },
    ]);
  });

  it("首次加载失败锁定写入并支持重试，项目切换忽略迟到查询并隔离旧写入与错误通知", async () => {
    // 1. 首次读取失败锁定，重试后恢复
    query_handler = async () => {
      throw new Error("offline");
    };
    await render_probe();
    expect(latest_state).toMatchObject({ load_status: "error", readonly: true });

    let resolve_old_query: ((p: Record<string, unknown>) => void) | null = null;
    let resolve_old_save: (() => void) | null = null;
    let query_calls = 0;
    query_handler = async () => {
      query_calls += 1;
      if (query_calls === 2) {
        return await new Promise<Record<string, unknown>>((resolve) => {
          resolve_old_query = resolve;
        });
      }
      const is_next = runtime_fixture.project_snapshot.path.endsWith("next.lg");
      return make_query_payload(
        is_next ? "新项目提示词" : "旧项目提示词",
        is_next,
        is_next ? 10 : 3,
      );
    };
    save_handler = async (_body, idx) => {
      if (idx === 1) throw new Error("offline");
      if (idx === 2) {
        await new Promise<void>((resolve) => {
          resolve_old_save = resolve;
        });
      }
    };

    await act(async () => latest_state?.reload_prompt());
    expect(latest_state).toMatchObject({
      load_status: "ready",
      readonly: false,
      prompt_text: "旧项目提示词",
    });

    // 制造旧项目错误通知 + 旧项目在途写入
    await act(async () => {
      latest_state?.update_prompt_text("旧项目失败");
      expect(await latest_state?.flush_prompt_change()).toBe(false);
    });
    const save_toast_id = push_toast_mock.mock.calls.length;
    const old_discard = (push_toast_mock.mock.lastCall![2] as { action: { onClick: () => void } })
      .action.onClick;
    await act(async () => {
      latest_state?.update_prompt_text("旧项目在途");
      vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS);
      await Promise.resolve();
    });

    // 触发一次未决的旧项目 reload，随后切换项目
    await act(async () => {
      void latest_state?.reload_prompt();
    });
    runtime_fixture.project_snapshot.path = "E:/demo/next.lg";
    await render_probe();
    expect(dismiss_toast_mock).toHaveBeenCalledWith(save_toast_id);
    expect(latest_state).toMatchObject({ prompt_text: "新项目提示词", enabled: true });

    // 旧查询迟到与旧撤销回调均不污染新项目
    await act(async () => {
      resolve_old_query?.(make_query_payload("旧项目迟到", false, 3));
      latest_state?.update_prompt_text("新项目修改");
      old_discard();
      vi.advanceTimersByTime(CUSTOM_PROMPT_AUTOSAVE_DELAY_MS);
    });
    await flush_microtasks();
    expect(latest_state?.prompt_text).toBe("新项目修改");
    expect(get_save_payloads()).toHaveLength(2);

    // 放行旧写入后，新项目草稿用新项目 revision 落盘
    await act(async () => resolve_old_save?.());
    await flush_microtasks();
    expect(get_save_payloads()).toMatchObject([
      { text: "旧项目失败" },
      { text: "旧项目在途" },
      { expected_section_revisions: { prompts: 10 }, text: "新项目修改" },
    ]);
  });

  it("工程文件已缺失时仅离页路径放行，保存开关、替换与导出前落盘均按失败处理", async () => {
    await render_probe();
    const missing = new DesktopApiError({ code: "project.not_found" });
    save_handler = () => {
      throw missing;
    };
    act(() => {
      latest_state?.update_prompt_text("已删除工程草稿");
    });

    await act(async () => {
      expect(await latest_state?.flush_prompt_change()).toBe(false);
      expect(await latest_state?.update_enabled(true)).toBe(false);
      expect(await latest_state?.replace_prompt_text("替换正文")).toBe(false);
    });
    expect(latest_state).toMatchObject({ enabled: false, prompt_text: "已删除工程草稿" });

    let can_leave = false;
    await act(async () => {
      can_leave = (await latest_state?.flush_prompt_change({ allow_missing: true })) ?? false;
    });
    expect(can_leave).toBe(true);
    expect(push_toast_mock).toHaveBeenLastCalledWith(
      "app.feedback.save_failed",
      missing,
      expect.any(Object),
    );
  });
});
