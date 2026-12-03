import {
  apply_antigravity_auth_snapshot,
  reset_model_auth_for_tests,
} from "@frontend/app/state/model-auth-store";
import { act, type ComponentProps } from "react";
import type {
  DragDropProvider,
  DragStartEvent,
  DragOverEvent,
  DragEndEvent,
  DragDropManager,
} from "@dnd-kit/react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { create_model_snapshot } from "@frontend/pages/model-page/model-test-fixture";
import { ModelPage } from "./page";

const { open_external_url_mock, push_toast_mock, use_model_page_state_mock } = vi.hoisted(() => ({
  open_external_url_mock: vi.fn(),
  push_toast_mock: vi.fn(),
  use_model_page_state_mock: vi.fn(),
}));

// renderer 测试没有布局，由测试指定碰撞结果，页面仍使用真实排序 Hook。
let drag_events: ComponentProps<typeof DragDropProvider>;
vi.mock("@dnd-kit/react", async (original) => {
  const actual = await original<typeof import("@dnd-kit/react")>();
  return {
    ...actual,
    DragDropProvider: (props: typeof drag_events) => {
      drag_events = props;
      return <actual.DragDropProvider {...props} />;
    },
  };
});

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast_mock,
  push_toast: push_toast_mock,
}));

vi.mock("@frontend/pages/model-page/use-model-page-state", () => ({
  useModelPageState: use_model_page_state_mock,
}));

vi.mock("@frontend/pages/model-page/dialogs/model-advanced-settings-dialog", () => ({
  ModelAdvancedSettingsDialog: () => null,
}));

vi.mock("@frontend/pages/model-page/dialogs/model-basic-settings-dialog", () => ({
  ModelBasicSettingsDialog: () => null,
}));

vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  open_external_url: open_external_url_mock,
}));

/** 隔离页面动作分发，交互效果由对应 Hook 测试负责。 */
function create_model_page_state() {
  const model = create_model_snapshot({
    id: "model-openai-1",
    group: "llm_preset",
    provider: "antigravity",
    protocol: "antigravity-acp",
    name: "OpenAI 模型",
  });
  const open_dialog = vi.fn();

  return {
    open_dialog,
    state: {
      providers: [
        { provider_id: "sakura", group: "llm_preset", name: "Sakura", icon: null },
        { provider_id: "opencode", group: "llm_user", name: "OpenCode Zen", icon: null },
        { provider_id: "opencode-go", group: "llm_user", name: "OpenCode Go", icon: null },
      ],
      load_status: "ready",
      refresh_snapshot: vi.fn(),
      snapshot: {
        search_models: [
          {
            id: "exa",
            name: "Exa",
            docs_url: "https://docs.exa.ai",
            icon: null,
            api_key: "fixture",
          },
          {
            id: "deepseek",
            name: "DeepSeek",
            docs_url: "https://api-docs.deepseek.com",
            icon: null,
            api_key: "fixture",
          },
        ],
        model_selection: {
          agent: model.id,
          agent_batch_translation: null as string | null,
          agent_search: "deepseek" as const,
          agent_media: null as string | null,
        },
        models: [model],
      },
      readonly: false,
      test_disabled: false,
      dialog_state: null,
      active_dialog_model: null,
      confirm_state: null,
      open_dialog,
      close_dialog: vi.fn(),
      update_model_patch: vi.fn(),
      request_test_model: vi.fn(),
      confirm_dialog: vi.fn(),
      close_confirm: vi.fn(),
      request_add_model: vi.fn(),
      request_copy_model: vi.fn(),
      request_reorder_models: vi.fn(),
      request_select_model_usage: vi.fn(),
      request_reset_model: vi.fn(),
      request_delete_model: vi.fn(),
      request_logout: vi.fn(),
    },
  };
}

afterEach(reset_model_auth_for_tests);

describe("ModelPage", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root !== null) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    container = null;
    root = null;
    use_model_page_state_mock.mockReset();
    open_external_url_mock.mockReset();
    push_toast_mock.mockReset();
  });

  it("已有模型在读取和失败期间保留，分类节点持续挂载", async () => {
    const { state } = create_model_page_state();
    state.load_status = "loading";
    use_model_page_state_mock.mockReturnValue(state);
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root!.render(<ModelPage />));
    expect(container.querySelector('.model-page[aria-busy="true"]')).not.toBeNull();
    expect(container.textContent).not.toContain("app.action.loading");
    const category = container.querySelector(".model-page__category-card");
    expect(category).not.toBeNull();
    expect(container.textContent).toContain(state.snapshot.models[0]!.name);
    state.load_status = "error";
    await act(async () => root!.render(<ModelPage />));
    expect(container.textContent).toContain("app.feedback.content_unavailable");
    expect(container.querySelector(".model-page__category-card")).toBe(category);
    state.load_status = "ready";
    await act(async () => root!.render(<ModelPage />));
    expect(container.querySelector(".model-page__category-card")).toBe(category);
  });

  it("供应商仅在确认后创建，取消丢弃选择，失败可直接重试", async () => {
    const { state } = create_model_page_state();
    state.request_add_model.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    use_model_page_state_mock.mockReturnValue(state);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<ModelPage />));
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find((el) => el.textContent?.startsWith(label));
    await act(async () => button("app.action.add")!.click());
    expect(button("app.action.confirm")!.disabled).toBe(true);
    expect(button("Sakura")).toBeUndefined();
    await act(async () => button("OpenCode Zen")!.click());
    await act(async () => button("app.action.cancel")!.click());
    expect(state.request_add_model).not.toHaveBeenCalled();
    await act(async () => button("app.action.add")!.click());
    expect(button("app.action.confirm")!.disabled).toBe(true);
    await act(async () => button("OpenCode Go")!.click());
    expect(state.request_add_model).not.toHaveBeenCalled();
    await act(async () => button("app.action.confirm")!.click());
    expect(state.request_add_model).toHaveBeenCalledExactlyOnceWith("opencode-go");
    await act(async () => button("app.action.confirm")!.click());
    expect(state.request_add_model).toHaveBeenCalledTimes(2);
    expect(button("OpenCode Go")).toBeUndefined();
  });
  it("菜单动作提交所在条目的模型 ID", async () => {
    const initial = {
      instance_id: "page",
      revision: 1,
      status: "disconnected" as const,
    };
    apply_antigravity_auth_snapshot(initial);
    const { open_dialog, state } = create_model_page_state();
    const other = create_model_snapshot({ id: "other", name: "另一个模型" });
    state.snapshot.models.push(other);
    use_model_page_state_mock.mockReturnValue(state);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ModelPage />);
    });

    /** 打开实际条目菜单，验证页面绑定的目标身份。 */
    async function select(model_name: string, label: string): Promise<void> {
      const trigger = [...container!.querySelectorAll("button")].find(
        (button) => button.textContent === model_name,
      )!;
      await act(async () => trigger.click());
      const menu = document.querySelector('[role="menu"][data-open]')!;
      const item = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent === label,
      )!;
      await act(async () => item.click());
    }
    await select("Exa", "model_page.action.basic_settings");
    expect(open_dialog).toHaveBeenCalledExactlyOnceWith("search_basic", "exa");
    open_dialog.mockClear();
    await select("OpenAI 模型", "model_page.antigravity.configure");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-primary-action"]')!
        .click(),
    );
    expect(open_external_url_mock).toHaveBeenCalledExactlyOnceWith(
      "https://antigravity.google/download",
    );
    expect(document.querySelector('[role="alertdialog"][data-open]')).not.toBeNull();
    await act(async () =>
      apply_antigravity_auth_snapshot({ ...initial, revision: 2, status: "connected" }),
    );
    expect(document.querySelector('[role="alertdialog"][data-open]')).toBeNull();
    await select("OpenAI 模型", "model_page.action.reset");
    await select("另一个模型", "model_page.action.delete");
    await select("另一个模型", "model_page.action.copy");
    await select("另一个模型", "model_page.action.basic_settings");

    expect(state.request_reset_model).toHaveBeenCalledExactlyOnceWith("model-openai-1");
    expect(state.request_delete_model).toHaveBeenCalledExactlyOnceWith("other");
    expect(state.request_copy_model).toHaveBeenCalledExactlyOnceWith("other");
    expect(open_dialog).toHaveBeenCalledExactlyOnceWith("basic", "other");
  });

  it.each([true, false])("预设排序仅在本组松手时提交，同组：%s", async (same_group) => {
    const { state } = create_model_page_state();
    const source = state.snapshot.models[0]!;
    state.snapshot.models.push(
      create_model_snapshot({ group: "llm_preset", id: "sakura", name: "Sakura" }),
      create_model_snapshot({ id: "custom" }),
    );
    use_model_page_state_mock.mockReturnValue(state);
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root!.render(<ModelPage />));
    const manager = { actions: { stop: vi.fn() } } as unknown as DragDropManager;
    const over = { operation: { source: { id: source.id }, target: { id: "sakura", data: {} } } };
    const first_name = () => container!.querySelector(".model-page__name-text")?.textContent;
    await act(async () => drag_events.onDragStart!(over as DragStartEvent, manager));
    await act(async () => drag_events.onDragOver!(over as DragOverEvent, manager));
    expect(first_name()).toBe("Sakura");
    const target = same_group ? over.operation.target : { id: "custom", data: {} };
    const drop = { operation: { ...over.operation, target }, canceled: false };
    if (!same_group) {
      await act(async () => drag_events.onDragOver!(drop as unknown as DragOverEvent, manager));
      expect(first_name()).toBe(source.name);
    }
    await act(async () => drag_events.onDragEnd!(drop as DragEndEvent, manager));
    if (same_group)
      expect(state.request_reorder_models).toHaveBeenCalledExactlyOnceWith(["sakura", source.id]);
    else expect(state.request_reorder_models).not.toHaveBeenCalled();
    expect(state.request_select_model_usage).not.toHaveBeenCalled();
  });

  it("搜索芯片只在搜索组内排序或绑定搜索用途", async () => {
    const { state } = create_model_page_state();
    use_model_page_state_mock.mockReturnValue(state);
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root!.render(<ModelPage />));
    const manager = { actions: { stop: vi.fn() } } as unknown as DragDropManager;
    async function drop(id: string, target: { id: string; data: { usage?: string } }) {
      const event = { operation: { source: { id }, target }, canceled: false };
      await act(async () => drag_events.onDragStart!(event as unknown as DragStartEvent, manager));
      await act(async () => drag_events.onDragOver!(event as unknown as DragOverEvent, manager));
      await act(async () => drag_events.onDragEnd!(event as DragEndEvent, manager));
    }
    await drop("search:exa", { id: "search:deepseek", data: {} });
    expect(state.request_reorder_models).toHaveBeenCalledExactlyOnceWith(
      ["deepseek", "exa"],
      "search",
    );
    await drop("search:exa", { id: "usage-slot:agent", data: { usage: "agent" } });
    await drop(state.snapshot.models[0]!.id, {
      id: "usage-slot:agent_search",
      data: { usage: "agent_search" },
    });
    expect(state.request_select_model_usage).not.toHaveBeenCalled();
    await drop("search:exa", { id: "usage-slot:agent_search", data: { usage: "agent_search" } });
    expect(state.request_select_model_usage).toHaveBeenCalledExactlyOnceWith({
      target: "agent_search",
      model_id: "exa",
    });
  });

  it("跨组拖入用途槽只提交用途，列表可同时展示多个用途", async () => {
    const { state } = create_model_page_state();
    const custom = create_model_snapshot({ id: "custom-1", name: "自定义翻译" });
    state.snapshot.models.push(custom, create_model_snapshot({ id: "other" }));
    state.snapshot.model_selection = {
      agent: "model-openai-1",
      agent_batch_translation: "custom-1",
      agent_search: "deepseek" as const,
      agent_media: "custom-1",
    };
    use_model_page_state_mock.mockReturnValue(state);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<ModelPage />));

    const manager = { actions: { stop: vi.fn() } } as unknown as DragDropManager;
    const over = { operation: { source: { id: custom.id }, target: { id: "other", data: {} } } };
    await act(async () => drag_events.onDragStart!(over as DragStartEvent, manager));
    await act(async () => drag_events.onDragOver!(over as DragOverEvent, manager));
    const drop = {
      operation: { source: { id: custom.id }, target: { data: { usage: "agent" } } },
      canceled: false,
    };
    await act(async () => drag_events.onDragOver!(drop as unknown as DragOverEvent, manager));
    expect(
      container
        .querySelectorAll(".model-page__category-card")[1]
        ?.querySelector(".model-page__name-text")?.textContent,
    ).toBe(custom.name);
    await act(async () => drag_events.onDragEnd!(drop as unknown as DragEndEvent, manager));
    expect(state.request_select_model_usage).toHaveBeenCalledExactlyOnceWith({
      target: "agent",
      model_id: custom.id,
    });
    expect(state.request_reorder_models).not.toHaveBeenCalled();

    // 列表中的自定义模型同时承担翻译与音视频两个用途，底部并排两段装饰条。
    const custom_trigger = [...container.querySelectorAll(".model-page__name-trigger")].find((el) =>
      el.textContent?.includes("自定义翻译"),
    )!;
    expect(
      [...custom_trigger.querySelectorAll(".model-page__usage-bar")].map((el) =>
        el.getAttribute("data-usage"),
      ),
    ).toEqual(["agent_batch_translation", "agent_media"]);
  });
});
