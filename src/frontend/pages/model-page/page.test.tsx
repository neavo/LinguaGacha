import {
  apply_antigravity_auth_snapshot,
  reset_model_auth_for_tests,
} from "@frontend/app/state/model-auth-store";
import { act, type ComponentProps } from "react";
import type {
  DragDropManager,
  DragDropProvider,
  DragEndEvent,
  DragOverEvent,
  DragStartEvent,
} from "@dnd-kit/react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  create_model_entry_snapshot,
  create_provider_snapshot,
} from "@frontend/pages/model-page/model-test-fixture";
import { ModelPage } from "./page";

const { open_external_url_mock, push_toast_mock, use_model_page_state_mock } = vi.hoisted(() => ({
  open_external_url_mock: vi.fn(),
  push_toast_mock: vi.fn(),
  use_model_page_state_mock: vi.fn(),
}));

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

vi.mock("@frontend/pages/model-page/dialogs/provider-settings-dialog", () => ({
  ProviderSettingsDialog: () => null,
}));

vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  open_external_url: open_external_url_mock,
}));

function create_model_page_state() {
  const agy_provider = create_provider_snapshot({
    id: "antigravity",
    group: "llm_preset",
    provider: "antigravity",
    auth: "agyacp",
    protocol: "antigravity-acp",
    name: "Antigravity",
    models: [create_model_entry_snapshot({ id: "agy-m1", model_id: "gemini-4-hydrogen" })],
  });
  const open_provider_dialog = vi.fn();
  const open_search_dialog = vi.fn();

  return {
    open_provider_dialog,
    open_search_dialog,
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
          agent: "agy-m1",
          agent_batch_translation: null as string | null,
          agent_search: "deepseek" as const,
          agent_media: null as string | null,
        },
        providers: [agy_provider],
      },
      readonly: false,
      test_disabled: false,
      auth_disabled: false,
      active_dialog_provider: null,
      active_dialog_search: undefined,
      confirm_state: null,
      flush_pending_writes: vi.fn(async () => undefined),
      open_provider_dialog,
      open_search_dialog,
      close_dialog: vi.fn(),
      update_provider_patch: vi.fn(),
      update_provider_model_patch: vi.fn(),
      request_add_provider_models: vi.fn(),
      request_delete_provider_model: vi.fn(),
      request_reorder_provider_models: vi.fn(),
      request_test_provider_model: vi.fn(),
      request_test_search: vi.fn(),
      update_search_key: vi.fn(),
      confirm_dialog: vi.fn(),
      close_confirm: vi.fn(),
      request_add_provider: vi.fn(),
      request_copy_provider: vi.fn(),
      request_reorder_providers: vi.fn(),
      request_select_model_usage: vi.fn(),
      request_reset_provider: vi.fn(),
      request_reset_search: vi.fn(),
      request_delete_provider: vi.fn(),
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

  it("已有供应商在读取和失败期间保留，分类节点持续挂载", async () => {
    const { state } = create_model_page_state();
    state.load_status = "loading";
    use_model_page_state_mock.mockReturnValue(state);
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root!.render(<ModelPage />));
    expect(container.querySelector('.model-page[aria-busy="true"]')).not.toBeNull();
    const category = container.querySelector(".model-page__category-card");
    expect(category).not.toBeNull();
    state.load_status = "error";
    await act(async () => root!.render(<ModelPage />));
    expect(container.querySelector(".model-page__category-card")).toBe(category);
  });

  it("新增供应商仅列出用户模板，失败后保留弹窗可直接重试", async () => {
    const { state } = create_model_page_state();
    state.request_add_provider.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    use_model_page_state_mock.mockReturnValue(state);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<ModelPage />));
    const button = (label: string, scope: ParentNode = document) =>
      [...scope.querySelectorAll("button")].find((el) => el.textContent?.startsWith(label));
    await act(async () => button("app.action.add")!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(button("Sakura", dialog)).toBeUndefined();
    await act(async () => button("OpenCode Go", dialog)!.click());
    await act(async () => button("app.action.confirm", dialog)!.click());
    expect(state.request_add_provider).toHaveBeenCalledExactlyOnceWith("opencode-go");
    await act(async () => button("app.action.confirm", dialog)!.click());
    expect(state.request_add_provider).toHaveBeenCalledTimes(2);
  });

  it("Chip 菜单动作提交所在供应商 ID", async () => {
    const initial = { instance_id: "page", revision: 1, status: "disconnected" as const };
    apply_antigravity_auth_snapshot(initial);
    const { open_provider_dialog, open_search_dialog, state } = create_model_page_state();
    const other = create_provider_snapshot({ id: "other-prov", name: "中转站 A" });
    state.snapshot.providers.push(other);
    use_model_page_state_mock.mockReturnValue(state);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<ModelPage />));

    async function select(name: string, label: string): Promise<void> {
      const trigger = [...container!.querySelectorAll("button")].find(
        (button) => button.textContent === name,
      )!;
      await act(async () => trigger.click());
      const menu = document.querySelector('[role="menu"][data-open]')!;
      const item = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent === label,
      )!;
      await act(async () => item.click());
    }

    await select("Exa", "model_page.action.settings");
    expect(open_search_dialog).toHaveBeenCalledExactlyOnceWith("exa");
    await select("Antigravity", "model_page.antigravity.configure");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-primary-action"]')!
        .click(),
    );
    expect(open_external_url_mock).toHaveBeenCalledExactlyOnceWith(
      "https://antigravity.google/download",
    );
    await act(async () =>
      apply_antigravity_auth_snapshot({ ...initial, revision: 2, status: "connected" }),
    );
    await select("Antigravity", "model_page.action.reset");
    await select("中转站 A", "model_page.action.delete");
    await select("中转站 A", "model_page.action.copy");
    await select("中转站 A", "model_page.action.settings");

    expect(state.request_reset_provider).toHaveBeenCalledExactlyOnceWith("antigravity");
    expect(state.request_delete_provider).toHaveBeenCalledExactlyOnceWith("other-prov");
    expect(state.request_copy_provider).toHaveBeenCalledExactlyOnceWith("other-prov");
    expect(open_provider_dialog).toHaveBeenCalledExactlyOnceWith("other-prov");
  });

  it("单模型供应商拖入用途槽直接绑定，多模型供应商拖入自动展开目标用途槽并露出该供应商模型列表", async () => {
    const { state } = create_model_page_state();
    const single = create_provider_snapshot({
      id: "prov-single",
      name: "单模供应商",
      models: [create_model_entry_snapshot({ id: "single-m1", model_id: "only-model" })],
    });
    const multi = create_provider_snapshot({
      id: "prov-multi",
      name: "多模供应商",
      models: [
        create_model_entry_snapshot({ id: "multi-m1", model_id: "model-alpha" }),
        create_model_entry_snapshot({ id: "multi-m2", model_id: "model-beta" }),
      ],
    });
    state.snapshot.providers.push(single, multi);
    state.snapshot.model_selection = {
      agent: "agy-m1",
      agent_batch_translation: "multi-m1",
      agent_search: "deepseek" as const,
      agent_media: "multi-m2",
    };
    use_model_page_state_mock.mockReturnValue(state);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<ModelPage />));

    // 多模供应商旗下两个不同模型分别承担翻译与音视频，底部装饰条展示并集。
    const multi_trigger = [...container.querySelectorAll(".model-page__name-trigger")].find((el) =>
      el.textContent?.includes("多模供应商"),
    )!;
    expect(
      [...multi_trigger.querySelectorAll(".model-page__usage-bar")].map((el) =>
        el.getAttribute("data-usage"),
      ),
    ).toEqual(["agent_batch_translation", "agent_media"]);

    const manager = { actions: { stop: vi.fn() } } as unknown as DragDropManager;
    // 单模型供应商拖入主控槽位 → 直接绑定唯一模型 UUID
    const drop_single = {
      operation: { source: { id: "prov-single" }, target: { data: { usage: "agent" } } },
      canceled: false,
    };
    await act(async () =>
      drag_events.onDragStart!(drop_single as unknown as DragStartEvent, manager),
    );
    await act(async () => drag_events.onDragEnd!(drop_single as unknown as DragEndEvent, manager));
    expect(state.request_select_model_usage).toHaveBeenCalledExactlyOnceWith({
      target: "agent",
      entry_id: "single-m1",
    });

    // 多模型供应商拖入主控槽位 → 不猜测绑定，直接在该槽位下方弹出该供应商的模型列表（不含其他供应商）
    state.request_select_model_usage.mockClear();
    const drop_multi = {
      operation: { source: { id: "prov-multi" }, target: { data: { usage: "agent" } } },
      canceled: false,
    };
    await act(async () => {
      drag_events.onDragStart!(drop_multi as unknown as DragStartEvent, manager);
      drag_events.onDragEnd!(drop_multi as unknown as DragEndEvent, manager);
      await Promise.resolve();
    });
    expect(state.request_select_model_usage).not.toHaveBeenCalled();
    const label = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-label"]');
    expect(label?.textContent).toBe("多模供应商");
    const triggers = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ];
    expect(triggers.map((el) => el.textContent)).toEqual(["model-alpha", "model-beta"]);
    await act(async () => triggers[1]!.click());
    expect(state.request_select_model_usage).toHaveBeenCalledExactlyOnceWith({
      target: "agent",
      entry_id: "multi-m2",
    });
  });

  it("同组拖拽经过卡片间隙保留预览并可松手提交，拖离卡片后复位顺序", async () => {
    const { state } = create_model_page_state();
    state.snapshot.providers.push(
      create_provider_snapshot({ id: "u1", group: "llm_user", name: "用户 A" }),
      create_provider_snapshot({ id: "u2", group: "llm_user", name: "用户 B" }),
      create_provider_snapshot({ id: "u3", group: "llm_user", name: "用户 C" }),
    );
    use_model_page_state_mock.mockReturnValue(state);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<ModelPage />));

    const user_card = container.querySelectorAll(".model-page__category-card")[1]!;
    const chip_names = () =>
      [...user_card.querySelectorAll(".model-page__name-text")].map((el) => el.textContent);
    const manager = { actions: { stop: vi.fn() } } as unknown as DragDropManager;
    const group_target = { id: "group:llm_user", data: { group: "llm_user" } };

    // 拖起 u3 碰 u1 后经过卡片内间隙，预览不复位且在间隙松手直接提交。
    await act(async () => {
      drag_events.onDragStart!(
        { operation: { source: { id: "u3" } } } as unknown as DragStartEvent,
        manager,
      );
      drag_events.onDragOver!(
        { operation: { source: { id: "u3" }, target: { id: "u1", data: {} } } } as DragOverEvent,
        manager,
      );
      drag_events.onDragOver!(
        { operation: { source: { id: "u3" }, target: group_target } } as unknown as DragOverEvent,
        manager,
      );
    });
    expect(chip_names()).toEqual(["用户 C", "用户 A", "用户 B"]);
    await act(async () => {
      drag_events.onDragEnd!(
        {
          operation: { source: { id: "u3" }, target: group_target },
          canceled: false,
        } as unknown as DragEndEvent,
        manager,
      );
    });
    expect(state.request_reorder_providers).toHaveBeenCalledExactlyOnceWith(["u3", "u1", "u2"]);

    // 拖离卡片外部空白时复位预览顺序且不提交。
    state.request_reorder_providers.mockClear();
    await act(async () => {
      drag_events.onDragStart!(
        { operation: { source: { id: "u3" } } } as unknown as DragStartEvent,
        manager,
      );
      drag_events.onDragOver!(
        { operation: { source: { id: "u3" }, target: { id: "u1", data: {} } } } as DragOverEvent,
        manager,
      );
      drag_events.onDragOver!(
        { operation: { source: { id: "u3" }, target: null } } as unknown as DragOverEvent,
        manager,
      );
      drag_events.onDragEnd!(
        {
          operation: { source: { id: "u3" }, target: null },
          canceled: false,
        } as unknown as DragEndEvent,
        manager,
      );
    });
    expect(chip_names()).toEqual(["用户 A", "用户 B", "用户 C"]);
    expect(state.request_reorder_providers).not.toHaveBeenCalled();
  });
});
