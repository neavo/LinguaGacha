import { apply_antigravity_auth_snapshot } from "@frontend/app/state/model-auth-store";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { create_model_snapshot } from "@frontend/pages/model-page/model-test-fixture";
import { ModelPage } from "./page";

const { open_external_url_mock, push_toast_mock, use_model_page_state_mock } = vi.hoisted(() => ({
  open_external_url_mock: vi.fn(),
  push_toast_mock: vi.fn(),
  use_model_page_state_mock: vi.fn(),
}));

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
    group: "preset",
    provider: "antigravity",
    protocol: "antigravity-acp",
    name: "OpenAI 模型",
  });
  const open_dialog = vi.fn();

  return {
    open_dialog,
    state: {
      providers: [
        { provider_id: "opencode", name: "OpenCode Zen", icon: null },
        { provider_id: "opencode-go", name: "OpenCode Go", icon: null },
      ],
      load_status: "ready",
      refresh_snapshot: vi.fn(),
      snapshot: { models: [model] },
      readonly: false,
      test_disabled: false,
      dialog_state: { kind: null, config_id: null },
      active_dialog_model: null,
      confirm_state: { kind: null, config_id: null },
      open_dialog,
      close_dialog: vi.fn(),
      update_model_patch: vi.fn(),
      request_test_model: vi.fn(),
      confirm_dialog: vi.fn(),
      close_confirm: vi.fn(),
      request_add_model: vi.fn(),
      request_copy_model: vi.fn(),
      request_reorder_models: vi.fn(),
      request_reset_model: vi.fn(),
      request_delete_model: vi.fn(),
      request_logout: vi.fn(),
    },
  };
}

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
      status: "missing" as const,
      tier: null,
      version: null,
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
    const chip = container.querySelector("[data-auth-state]");
    expect(chip?.getAttribute("data-auth-state")).toBe("disconnected");
    await select("OpenAI 模型", "model_page.antigravity.configure");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-primary-action"]')!
        .click(),
    );
    expect(open_external_url_mock).toHaveBeenCalledExactlyOnceWith(
      "https://antigravity.google/download",
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!.click(),
    );
    await act(async () =>
      apply_antigravity_auth_snapshot({ ...initial, revision: 2, status: "connected" }),
    );
    expect(document.querySelector('[role="alertdialog"][data-open]')).toBeNull();
    expect(chip?.getAttribute("data-auth-state")).toBe("connected");
    await select("OpenAI 模型", "model_page.action.reset");
    await select("另一个模型", "model_page.action.delete");
    await select("另一个模型", "model_page.action.copy");
    await select("另一个模型", "model_page.action.basic_settings");

    expect(state.request_reset_model).toHaveBeenCalledExactlyOnceWith("model-openai-1");
    expect(state.request_delete_model).toHaveBeenCalledExactlyOnceWith("other");
    expect(state.request_copy_model).toHaveBeenCalledExactlyOnceWith("other");
    expect(open_dialog).toHaveBeenCalledExactlyOnceWith("basic", "other");
  });
});
