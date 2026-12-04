import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { create_text_resolver, type LocaleKey } from "@shared/i18n";
import { AppDropdownMenu, AppDropdownMenuTrigger } from "@frontend/widgets/app-dropdown-menu";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { create_provider_snapshot } from "@frontend/pages/model-page/model-test-fixture";
import { ProviderItemMenu } from "./model-item-menu";
import {
  apply_antigravity_auth_snapshot,
  apply_model_auth_snapshot,
  reset_model_auth_for_tests,
} from "@frontend/app/state/model-auth-store";

const { api_fetch_mock } = vi.hoisted(() => ({ api_fetch_mock: vi.fn() }));
vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: api_fetch_mock,
}));

afterEach(reset_model_auth_for_tests);

describe("ProviderItemMenu", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    api_fetch_mock.mockReset();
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
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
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

  function menu_item(key: LocaleKey): HTMLElement | undefined {
    const label = create_text_resolver("zh-CN")(key);
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === label,
    );
  }

  it("ChatGPT 菜单随登录状态切换，登录后提供设置 / 重置 / 退出登录", async () => {
    const snapshot = {
      instance_id: "menu-login",
      revision: 0,
      login: null,
      email: null,
      connected: false,
    };
    apply_model_auth_snapshot(snapshot);
    api_fetch_mock.mockResolvedValue({ snapshot });
    const props = await render_menu({
      provider: create_provider_snapshot({
        id: "chatgpt",
        group: "llm_preset",
        provider: "chatgpt",
        auth: "chatgpt_oauth",
        protocol: "openai-responses",
      }),
    });
    await act(async () => {
      expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(1);
      menu_item("model_page.auth.login")!.click();
    });
    expect(props.on_login).toHaveBeenCalledOnce();
    await act(async () =>
      apply_model_auth_snapshot({
        ...snapshot,
        revision: 1,
        email: "account@example.test",
        connected: true,
      }),
    );
    expect(menu_item("model_page.auth.login")).toBeUndefined();
    expect(menu_item("model_page.action.settings")).toBeDefined();
    expect(menu_item("model_page.action.reset")).toBeDefined();
    await act(async () => {
      menu_item("model_page.auth.logout")!.click();
    });
    expect(props.on_logout).toHaveBeenCalledOnce();
  });

  it("Antigravity 检测期间显示进度并锁定设置入口", async () => {
    const snapshot = {
      instance_id: "antigravity-menu",
      revision: 1,
      status: "checking" as const,
    };
    apply_antigravity_auth_snapshot(snapshot);
    const props = await render_menu({
      provider: create_provider_snapshot({
        id: "antigravity",
        group: "llm_preset",
        provider: "antigravity",
        auth: "antigravity_acp",
        protocol: "antigravity-acp",
      }),
      on_configure: vi.fn(),
    });
    const checking = menu_item("model_page.antigravity.checking")!;
    expect(checking.getAttribute("aria-disabled")).toBe("true");
    await act(async () => checking.click());
    expect(props.on_configure).not.toHaveBeenCalled();

    await act(async () =>
      apply_antigravity_auth_snapshot({ ...snapshot, revision: 2, status: "disconnected" }),
    );
    const configure = menu_item("model_page.antigravity.configure")!;
    expect(configure.getAttribute("aria-disabled")).not.toBe("true");
    await act(async () => configure.click());
    expect(props.on_configure).toHaveBeenCalledOnce();
  });

  it.each([true, false])("忙碌时禁用写操作并允许查看设置：can_reset=%s", async (can_reset) => {
    const props = await render_menu({
      readonly: true,
      provider: create_provider_snapshot(
        can_reset
          ? {
              id: "sakura",
              group: "llm_preset",
              provider: "sakura",
              protocol: "openai-completions",
            }
          : {},
      ),
    });
    const copy = menu_item("model_page.action.copy");
    const write = menu_item(can_reset ? "model_page.action.reset" : "model_page.action.delete")!;
    if (can_reset) expect(copy).toBeUndefined();
    else expect(copy?.getAttribute("aria-disabled")).toBe("true");
    expect(write.getAttribute("aria-disabled")).toBe("true");
    expect(
      menu_item(can_reset ? "model_page.action.delete" : "model_page.action.reset"),
    ).toBeUndefined();
    await act(async () => {
      copy?.click();
      write.click();
      menu_item("model_page.action.settings")!.click();
    });
    expect(props.on_open_settings).toHaveBeenCalledOnce();
    expect(props.on_copy).not.toHaveBeenCalled();
    expect(props.on_reset).not.toHaveBeenCalled();
    expect(props.on_delete).not.toHaveBeenCalled();
  });
});
