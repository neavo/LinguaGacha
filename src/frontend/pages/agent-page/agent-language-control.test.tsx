import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Locale } from "@domain/app-language";
import { DEFAULT_PROJECT_SETTINGS } from "@domain/project-settings";
import type { ProjectSnapshot } from "@frontend/app/state/desktop-state-context";
import type { RuntimeActivitySnapshot } from "@shared/runtime-activity";
import { create_text_resolver } from "@shared/i18n";
import { LocaleContext } from "@frontend/app/locale/locale-context";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import {
  PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY,
  read_project_language_preference,
  save_project_language_preference,
} from "@frontend/features/project-language/project-language-preference";
import { AgentLanguageControl } from "./agent-language-control";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  error: vi.fn(),
  toast: vi.fn(),
  progress: vi.fn(async ({ task }: { task: () => Promise<void> }) => task()),
  commit: vi.fn(async ({ run }: { run: () => Promise<unknown> }) => run()),
  project: {
    loaded: false,
    temporary: false,
    file_count: 0,
    path: "",
    settings: null,
  } as ProjectSnapshot,
  runtime: { revision: 0, owner: null } as RuntimeActivitySnapshot,
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: mocks.api }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.error,
  push_toast: mocks.toast,
  run_modal_progress_toast: mocks.progress,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({
    project_snapshot: mocks.project,
    commit_project_write: mocks.commit,
    initial_state_status: "ready",
  }),
  useRuntimeSnapshot: () => mocks.runtime,
}));

describe("AgentLanguageControl", () => {
  const prev_pref = { source_language: "KO", target_language: "EN" } as const;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    save_project_language_preference(prev_pref);
    vi.clearAllMocks();
    mocks.api.mockReset();
    mocks.project = {
      loaded: true,
      temporary: false,
      file_count: 1,
      path: "sample.lg",
      settings: { ...DEFAULT_PROJECT_SETTINGS, source_language: "JA", target_language: "ZH" },
    };
    mocks.runtime = { revision: 0, owner: null };
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.removeItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY);
  });

  async function render(
    locale: Locale = "zh-CN",
    props: Partial<ComponentProps<typeof AgentLanguageControl>> = {},
  ): Promise<void> {
    await act(async () =>
      root.render(
        <LocaleContext value={{ locale, t: create_text_resolver(locale) }}>
          <TooltipProvider delay={0}>
            <AgentLanguageControl locked={false} disconnected={false} {...props} />
          </TooltipProvider>
        </LocaleContext>,
      ),
    );
  }

  const trigger = () => container.querySelector<HTMLButtonElement>("button")!;
  const dlg_btn = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) =>
      b.textContent?.startsWith(label),
    )!;

  async function select(role: string, label: string): Promise<void> {
    await act(async () =>
      document.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${role}"]`)!.click(),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((o) => o.textContent === label)!
        .click(),
    );
  }

  it("取消丢弃草稿、保存锁定并支持失败重试、确认后提交并更新本机偏好与展示", async () => {
    await render();
    await act(async () => trigger().click());
    await select("原文语言", "英文");
    await act(async () => dlg_btn("取消").click());
    expect(mocks.api).not.toHaveBeenCalled();
    expect(read_project_language_preference()).toEqual(prev_pref);

    await act(async () => trigger().click());
    await select("原文语言", "英文");
    await select("译文语言", "中文（繁体）");
    const pending = Promise.withResolvers<unknown>();
    mocks.api.mockReturnValueOnce(pending.promise);
    await act(async () => dlg_btn("确认").click());
    expect(dlg_btn("确认").disabled).toBe(true);
    await act(async () => pending.reject(new Error("save failed")));
    expect(mocks.error).toHaveBeenCalledOnce();
    expect(read_project_language_preference()).toEqual(prev_pref);

    mocks.api.mockImplementationOnce(async () => {
      mocks.project.settings = {
        ...DEFAULT_PROJECT_SETTINGS,
        source_language: "EN",
        target_language: "ZH-HANT",
      };
      return { accepted: true, changes: [] };
    });
    await act(async () => dlg_btn("确认").click());
    expect(mocks.api).toHaveBeenLastCalledWith("/api/project/settings/update", {
      source_language: "EN",
      target_language: "ZH-HANT",
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await render();
    expect(trigger().textContent).toBe("英->繁");
    expect(read_project_language_preference()).toEqual({
      source_language: "EN",
      target_language: "ZH-HANT",
    });

    // 切换界面语言刷新展示
    await render("de-DE");
    expect(trigger().textContent).not.toBe("英->繁");
  });

  it("未加载隐藏入口、断线与运行占用禁用提交，锁定或关闭工程释放弹窗", async () => {
    await render("zh-CN", { disconnected: true });
    expect(trigger().disabled).toBe(true);

    await render();
    await act(async () => trigger().click());
    mocks.runtime = { revision: 1, owner: "agent" };
    await render();
    expect(dlg_btn("确认").disabled).toBe(true);
    await render("zh-CN", { locked: true });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    mocks.runtime = { revision: 2, owner: null };
    await render();
    await act(async () => trigger().click());
    mocks.project = { loaded: false, temporary: false, file_count: 0, path: "", settings: null };
    await render();
    expect(container.querySelector("button")).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
