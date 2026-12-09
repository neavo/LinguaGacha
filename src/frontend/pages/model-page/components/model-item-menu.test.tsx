import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { create_text_resolver, type LocaleKey } from "@shared/i18n";
import { AppDropdownMenu, AppDropdownMenuTrigger } from "@frontend/widgets/app-dropdown-menu";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create_provider_snapshot } from "@frontend/pages/model-page/model-test-fixture";
import {
  apply_antigravity_auth_snapshot,
  apply_model_auth_snapshot,
  reset_model_auth_for_tests,
} from "@frontend/app/state/model-auth-store";
import { ProviderItemMenu } from "./model-item-menu";

const { api_fetch_mock } = vi.hoisted(() => ({ api_fetch_mock: vi.fn() }));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: api_fetch_mock }));

describe("ProviderItemMenu", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    api_fetch_mock.mockReset();
    reset_model_auth_for_tests();
  });

  async function render_menu(overrides: Partial<ComponentProps<typeof ProviderItemMenu>> = {}) {
    const props = {
      provider: create_provider_snapshot(),
      readonly: false,
      auth_disabled: false,
      on_open_settings: vi.fn(),
      on_copy: vi.fn(),
      on_reset: vi.fn(),
      on_delete: vi.fn(),
      on_logout: vi.fn(),
      on_configure: vi.fn(),
      on_login: vi.fn(),
      ...overrides,
    };
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () =>
      root?.render(
        <LocaleProvider locale="zh-CN">
          <AppDropdownMenu open>
            <AppDropdownMenuTrigger>菜单</AppDropdownMenuTrigger>
            <ProviderItemMenu {...props} />
          </AppDropdownMenu>
        </LocaleProvider>,
      ),
    );
    return props;
  }

  const menu_item = (key: LocaleKey) => {
    const label = create_text_resolver("zh-CN")(key);
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === label,
    );
  };

  it("ChatGPT 与 Antigravity 菜单随认证连接状态切换动作项", async () => {
    const snap = { instance_id: "menu", revision: 0, login: null, email: null, connected: false };
    apply_model_auth_snapshot(snap);
    api_fetch_mock.mockResolvedValue({ snapshot: snap });
    const chatgpt = await render_menu({
      provider: create_provider_snapshot({
        id: "chatgpt",
        group: "llm_preset",
        provider: "chatgpt",
        auth: "siwc",
        protocol: "openai-responses",
      }),
    });
    await act(async () => menu_item("model_page.auth.login")!.click());
    expect(chatgpt.on_login).toHaveBeenCalledOnce();
    await act(async () => apply_model_auth_snapshot({ ...snap, revision: 1, connected: true }));
    expect(menu_item("model_page.action.settings")).toBeDefined();
    await act(async () => menu_item("model_page.auth.logout")!.click());
    expect(chatgpt.on_logout).toHaveBeenCalledOnce();

    const agy = await render_menu({
      provider: create_provider_snapshot({
        id: "antigravity",
        group: "llm_preset",
        provider: "antigravity",
        auth: "agyacp",
        protocol: "antigravity-acp",
      }),
    });
    expect(menu_item("model_page.antigravity.checking")?.getAttribute("aria-disabled")).toBe(
      "true",
    );
    await act(async () =>
      apply_antigravity_auth_snapshot({ instance_id: "agy", revision: 1, status: "disconnected" }),
    );
    await act(async () => menu_item("model_page.antigravity.configure")!.click());
    expect(agy.on_configure).toHaveBeenCalledOnce();
    await act(async () =>
      apply_antigravity_auth_snapshot({ instance_id: "agy", revision: 2, status: "connected" }),
    );
    expect(menu_item("model_page.action.settings")).toBeDefined();
    expect(menu_item("model_page.action.reset")).toBeDefined();
  });

  it("只读时预设与用户供应商均禁用写操作但允许查看设置", async () => {
    for (const preset of [true, false]) {
      const props = await render_menu({
        readonly: true,
        provider: create_provider_snapshot(
          preset ? { id: "sakura", group: "llm_preset", provider: "sakura" } : {},
        ),
      });
      const write = menu_item(preset ? "model_page.action.reset" : "model_page.action.delete")!;
      expect(write.getAttribute("aria-disabled")).toBe("true");
      expect(menu_item("model_page.action.copy")?.getAttribute("aria-disabled")).toBe(
        preset ? undefined : "true",
      );
      await act(async () => {
        write.click();
        menu_item("model_page.action.settings")!.click();
      });
      expect(props.on_open_settings).toHaveBeenCalledOnce();
      expect(props.on_reset).not.toHaveBeenCalled();
      expect(props.on_delete).not.toHaveBeenCalled();
    }
  });
});
