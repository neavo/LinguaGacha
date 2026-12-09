import { act, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apply_model_auth_snapshot,
  reset_model_auth_for_tests,
} from "@frontend/app/state/model-auth-store";
import type { ChatGPTAuthSnapshot, ChatGPTLoginResponse } from "@shared/model-auth";
import { ChatGPTLoginDialog } from "./dialogs/chatgpt-login-dialog";
import { useChatGPTLogin } from "./use-chatgpt-login";

const mocks = vi.hoisted(() => ({ api: vi.fn(), open: vi.fn(), toast: vi.fn() }));
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: mocks.api,
  open_external_url: mocks.open,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.toast,
  push_toast: mocks.toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

let root: Root;
let container: HTMLDivElement;
let snapshot: ChatGPTAuthSnapshot;
let response: ChatGPTLoginResponse;

function LoginPage(): JSX.Element {
  const login = useChatGPTLogin();
  return (
    <>
      <button disabled={login.busy} onClick={() => void login.start()}>
        start
      </button>
      <ChatGPTLoginDialog login={login} />
    </>
  );
}

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label))!;
const click = (label: string) => act(async () => button(label).click());

beforeEach(async () => {
  mocks.api.mockReset();
  mocks.open.mockReset();
  mocks.toast.mockReset();
  snapshot = {
    instance_id: crypto.randomUUID(),
    revision: 1,
    email: null,
    connected: false,
    login: { id: "first", status: "pending" },
  };
  response = { id: "first", url: "https://auth.openai.com/authorize?state=first", snapshot };
  apply_model_auth_snapshot({ ...snapshot, revision: 0, login: null });
  mocks.api.mockImplementation(async (route: string) =>
    route.endsWith("/cancel")
      ? { snapshot: { ...snapshot, revision: 2, login: { id: "first", status: "cancelled" } } }
      : response,
  );
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<LoginPage />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  reset_model_auth_for_tests();
});

describe("ChatGPT 登录交互", () => {
  it("准备失败可重试；只读授权链接支持复制与打开，操作失败保留当前窗口", async () => {
    mocks.api.mockRejectedValueOnce(new Error("listener failed"));
    await click("start");
    expect(button("start").disabled).toBe(false);
    expect(mocks.toast).toHaveBeenCalledTimes(1);

    const copy = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error("clipboard failed"));
    await click("start");
    const input = document.querySelector<HTMLInputElement>('[role="alertdialog"] input')!;
    expect(input.readOnly).toBe(true);
    expect(input.value).toBe(response.url);

    await click("model_page.auth.copy_link");
    expect(copy).toHaveBeenCalledWith(response.url);
    expect(button("model_page.auth.copied")).toBeDefined();
    await click("model_page.auth.open_login_page");
    expect(mocks.open).toHaveBeenCalledWith(response.url);

    mocks.open.mockRejectedValueOnce(new Error("browser failed"));
    await click("model_page.auth.copied");
    await click("model_page.auth.open_login_page");
    expect(document.querySelector("input")?.value).toBe(response.url);
  });

  it("准备期取消等启动收尾、晚到取消 SSE 不影响新窗口；取消竞争成功结果与卸载取消", async () => {
    const pending = Promise.withResolvers<ChatGPTLoginResponse>();
    mocks.api.mockReturnValueOnce(pending.promise);
    await click("start");
    expect(button("model_page.auth.open_login_page").disabled).toBe(true);
    await click("app.action.cancel");
    await act(async () => pending.resolve(response));
    expect(mocks.api).toHaveBeenCalledWith("/api/models/auth/cancel", { id: "first" });
    expect(button("start").disabled).toBe(false);

    response = {
      ...response,
      id: "second",
      url: "https://auth.openai.com/authorize?state=second",
      snapshot: { ...snapshot, revision: 3, login: { id: "second", status: "pending" } },
    };
    const next = Promise.withResolvers<ChatGPTLoginResponse>();
    mocks.api.mockReturnValueOnce(next.promise);
    await click("start");
    await act(async () =>
      apply_model_auth_snapshot({
        ...snapshot,
        revision: 2,
        login: { id: "first", status: "cancelled" },
      }),
    );
    expect(button("start").disabled).toBe(true);
    await act(async () => next.resolve(response));
    expect(document.querySelector("input")?.value).toBe(response.url);

    // 取消与成功竞争时应用后端成功结果，卸载时取消在途授权。
    mocks.api.mockResolvedValueOnce({
      snapshot: {
        ...snapshot,
        revision: 4,
        email: "account@example.test",
        connected: true,
        login: { id: "second", status: "succeeded" },
      },
    });
    await click("app.action.cancel");
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith("success", "model_page.auth.success");

    response = {
      ...response,
      id: "third",
      snapshot: { ...snapshot, revision: 5, login: { id: "third", status: "pending" } },
    };
    await click("start");
    await act(async () => root.unmount());
    expect(mocks.api.mock.calls.filter(([r]) => r === "/api/models/auth/cancel")).toHaveLength(3);
    root = createRoot(container);
  });

  it("成功事件先于启动响应仍关闭且重连不重复提示，授权失败经 Toast 结束窗口", async () => {
    const pending = Promise.withResolvers<ChatGPTLoginResponse>();
    mocks.api.mockReturnValueOnce(pending.promise);
    await click("start");
    const completed: ChatGPTAuthSnapshot = {
      ...snapshot,
      revision: 2,
      email: "account@example.test",
      connected: true,
      login: { id: "first", status: "succeeded" },
    };
    await act(async () => {
      apply_model_auth_snapshot(completed);
      pending.resolve(response);
    });
    await act(async () => apply_model_auth_snapshot(completed));
    expect(button("start").disabled).toBe(false);
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith("success", "model_page.auth.success");

    mocks.toast.mockReset();
    response = {
      ...response,
      id: "second",
      snapshot: { ...snapshot, revision: 3, login: { id: "second", status: "pending" } },
    };
    await click("start");
    await act(async () =>
      apply_model_auth_snapshot({
        ...snapshot,
        revision: 4,
        login: {
          id: "second",
          status: "failed",
          error: { code: "model.provider_failed", message: "boom" },
        },
      }),
    );
    expect(button("start").disabled).toBe(false);
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
      "app.feedback.model_request_failed",
      expect.any(Error),
    );
  });
});
