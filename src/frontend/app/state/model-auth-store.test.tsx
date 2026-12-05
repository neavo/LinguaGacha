import { act, type JSX } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { normalize_model_selection } from "@domain/model";
import {
  apply_model_auth_snapshot,
  has_antigravity_in_selection,
  useModelAuthSnapshot,
  reset_model_auth_for_tests,
} from "./model-auth-store";

afterEach(reset_model_auth_for_tests);

it("账户快照拒绝迟到修订，支持补读和新后端实例", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  /** 从公开订阅观察最终状态，验证 HTTP 与 SSE 共用的修订边界。 */
  function Probe(): JSX.Element {
    const snapshot = useModelAuthSnapshot();
    return <span>{snapshot?.connected ? "connected" : "disconnected"}</span>;
  }
  try {
    await act(async () => root.render(<Probe />));
    const snapshot = {
      instance_id: "current",
      revision: 2,
      login: { id: "login", status: "succeeded" as const },
      email: "account@example.test",
      connected: true,
    };
    await act(async () => {
      expect(apply_model_auth_snapshot(snapshot)).toBe(true);
      expect(apply_model_auth_snapshot(structuredClone(snapshot))).toBe(false);
    });
    await act(async () => {
      expect(
        apply_model_auth_snapshot({ ...snapshot, revision: 1, email: null, connected: false }),
      ).toBe(false);
    });
    expect(container.textContent).toBe("connected");
    // CLI 可以更新文件，同一后端补读时 revision 相同也应接收最新连接事实。
    await act(async () => {
      apply_model_auth_snapshot({ ...snapshot, email: null, connected: false });
    });
    expect(container.textContent).toBe("disconnected");
    await act(async () => {
      apply_model_auth_snapshot({ ...snapshot, instance_id: "next", revision: 0 });
    });
    expect(container.textContent).toBe("connected");
  } finally {
    await act(async () => root.unmount());
  }
});

it("检测任意 LLM 用途槽是否包含 Antigravity 模型", () => {
  const models = [
    { id: "ag-1", provider_id: "antigravity" },
    { id: "u-1", provider_id: "openai" },
  ];
  expect(has_antigravity_in_selection(normalize_model_selection({ agent: "u-1" }), models)).toBe(
    false,
  );
  expect(has_antigravity_in_selection(normalize_model_selection({ agent: "ag-1" }), models)).toBe(
    true,
  );
  expect(
    has_antigravity_in_selection(
      normalize_model_selection({ agent: "u-1", agent_batch_translation: "ag-1" }),
      models,
    ),
  ).toBe(true);
});
