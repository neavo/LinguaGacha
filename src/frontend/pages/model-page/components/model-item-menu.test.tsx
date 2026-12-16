import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { create_text_resolver, type LocaleKey } from "@shared/i18n";
import { AppDropdownMenu, AppDropdownMenuTrigger } from "@frontend/widgets/app-dropdown-menu";
import { act, type ComponentProps, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create_provider_snapshot } from "@frontend/pages/model-page/model-test-fixture";
import {
  apply_antigravity_auth_snapshot,
  apply_model_auth_snapshot,
  reset_model_auth_for_tests,
} from "@frontend/app/state/model-auth-store";
import { ProviderItemMenu, SearchItemMenu } from "./model-item-menu";

const { api_fetch_mock } = vi.hoisted(() => ({ api_fetch_mock: vi.fn() }));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: api_fetch_mock }));

describe("供应商菜单", () => {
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

  /** 复用真实菜单容器，让两类入口经过相同的点击和禁用逻辑。 */
  async function render_menu(menu: JSX.Element) {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () =>
      root?.render(
        <LocaleProvider locale="zh-CN">
          <AppDropdownMenu open>
            <AppDropdownMenuTrigger>菜单</AppDropdownMenuTrigger>
            {menu}
          </AppDropdownMenu>
        </LocaleProvider>,
      ),
    );
  }

  /** 默认使用普通用户供应商，按场景覆盖身份和权限。 */
  async function render_provider(overrides: Partial<ComponentProps<typeof ProviderItemMenu>> = {}) {
    const props = {
      provider: create_provider_snapshot(),
      readonly: false,
      auth_disabled: false,
      on_open_settings: vi.fn(),
      on_open_docs: vi.fn(),
      on_copy: vi.fn(),
      on_reset: vi.fn(),
      on_delete: vi.fn(),
      on_logout: vi.fn(),
      on_configure: vi.fn(),
      on_login: vi.fn(),
      ...overrides,
    };
    await render_menu(<ProviderItemMenu {...props} />);
    return props;
  }

  /** 按词典键定位操作，避免测试绑定具体译文。 */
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
    const chatgpt = await render_provider({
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

    const agy = await render_provider({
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
    expect(menu_item("model_page.action.copy")).toBeUndefined();
  });

  it("只读时禁用写操作，允许查看设置和专用翻译模型文档", async () => {
    await render_provider();
    expect(menu_item("model_page.action.docs")).toBeUndefined();
    const props = await render_provider({
      readonly: true,
      provider: create_provider_snapshot({ provider: "sakura" }),
    });
    expect(menu_item("model_page.action.copy")?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      menu_item("model_page.action.delete")!.click();
      menu_item("model_page.action.settings")!.click();
      menu_item("model_page.action.docs")!.click();
    });
    expect(props.on_delete).not.toHaveBeenCalled();
    expect(props.on_open_settings).toHaveBeenCalledOnce();
    expect(props.on_open_docs).toHaveBeenCalledOnce();
  });

  it("只读时可打开搜索目录提供的文档，不能重置供应商", async () => {
    const docs_url = "https://search.example.test/docs";
    const on_open_docs = vi.fn();
    const on_reset = vi.fn();
    await render_menu(
      <SearchItemMenu
        readonly
        docs_url={docs_url}
        on_open_settings={vi.fn()}
        on_open_docs={on_open_docs}
        on_reset={on_reset}
      />,
    );
    await act(async () => {
      menu_item("model_page.action.reset")!.click();
      menu_item("model_page.action.docs")!.click();
    });
    expect(on_open_docs).toHaveBeenCalledWith(docs_url);
    expect(on_reset).not.toHaveBeenCalled();
  });
});
