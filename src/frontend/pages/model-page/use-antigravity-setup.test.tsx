import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { apply_antigravity_auth_snapshot } from "@frontend/app/state/model-auth-store";
import { useAntigravitySetup } from "./use-antigravity-setup";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), toast: vi.fn() }));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: mocks.fetch }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_toast: mocks.toast,
  push_error_toast: mocks.toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

it("重检期间掉线关闭设置，迟到的成功回包不弹成功提示", async () => {
  const initial = {
    instance_id: "recheck",
    revision: 1,
    status: "connected" as const,
    version: null,
    tier: null,
  };
  apply_antigravity_auth_snapshot(initial);
  const response = Promise.withResolvers<{ snapshot: typeof initial }>();
  mocks.fetch.mockReturnValue(response.promise);
  const close = vi.fn();
  let setup!: ReturnType<typeof useAntigravitySetup>;
  function Probe() {
    setup = useAntigravitySetup(close);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Probe />));
    await act(async () => {
      void setup.recheck();
      void setup.recheck();
    });
    expect(mocks.fetch).toHaveBeenCalledOnce();
    await act(async () =>
      apply_antigravity_auth_snapshot({ ...initial, revision: 2, status: "disconnected" }),
    );
    expect(close).toHaveBeenCalledOnce();
    await act(async () => response.resolve({ snapshot: initial }));
    expect(setup.checking).toBe(false);
    expect(mocks.toast).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});
