import { act } from "react";
import {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuTrigger,
} from "@frontend/widgets/app-dropdown-menu";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reset_model_auth_for_tests } from "@frontend/app/state/model-auth-store";
import { ChatGPTAccountMenu } from "./chatgpt-account-menu";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  toast: vi.fn(),
  t: (key: string) => key,
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: mocks.api,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({ useI18n: () => ({ t: mocks.t }) }));

let container: HTMLDivElement;
let root: Root;
const disconnected = {
  instance_id: "component-test",
  revision: 0,
  login: null,
  email: null,
  connected: false,
};
beforeEach(() => {
  mocks.api.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  reset_model_auth_for_tests();
});

/** 保持菜单挂载，让快照到达与运行状态变化作用于同一入口。 */
async function render_menu(readonly = false): Promise<void> {
  await act(async () =>
    root.render(
      <AppDropdownMenu open>
        <AppDropdownMenuTrigger>菜单</AppDropdownMenuTrigger>
        <AppDropdownMenuContent>
          <ChatGPTAccountMenu readonly={readonly} on_logout={() => {}} on_login={() => {}}>
            {null}
          </ChatGPTAccountMenu>
        </AppDropdownMenuContent>
      </AppDropdownMenu>,
    ),
  );
}
/** 按可见操作名称定位菜单项。 */
function item(key: string): HTMLElement {
  const result = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (element) => element.textContent === key,
  );
  if (!result) throw new Error(`Menu item missing: ${key}`);
  return result;
}

describe("ChatGPT 账户菜单", () => {
  it("补读快照后开放登录，运行期间禁用账户操作", async () => {
    const pending = Promise.withResolvers<{ snapshot: typeof disconnected }>();
    mocks.api.mockReturnValue(pending.promise);
    await render_menu();
    const login = () => item("model_page.auth.login");
    expect(login().getAttribute("aria-disabled")).toBe("true");
    await act(async () => pending.resolve({ snapshot: disconnected }));
    expect(login().getAttribute("aria-disabled")).not.toBe("true");
    await render_menu(true);
    expect(login().getAttribute("aria-disabled")).toBe("true");
  });
});
