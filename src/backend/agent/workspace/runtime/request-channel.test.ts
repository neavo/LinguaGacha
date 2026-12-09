import { expect, it, vi } from "vitest";

import type { AgentWorkspaceRuntimeChildMessage } from "./protocol";
import { AgentWorkspaceRequestChannel } from "./request-channel";

it("关联乱序响应、取消单条请求、透传发送失败并还原宿主 AppError 详情", async () => {
  const sent: AgentWorkspaceRuntimeChildMessage[] = [];
  const pending = vi.fn();
  const channel = new AgentWorkspaceRequestChannel(async (m) => {
    sent.push(m);
  }, pending);

  const first = channel.call({ kind: "resolve_package_source" });
  const controller = new AbortController();
  const second = channel.call({ kind: "print_pdf", html: "<p>2</p>" }, controller.signal);
  const third = channel.call({ kind: "resolve_package_source" });

  channel.accept({ type: "response", id: 1, result: { ok: true, value: "official" } });
  await expect(first).resolves.toBe("official");
  expect(pending).toHaveBeenLastCalledWith(true);

  const reason = new Error("stop");
  controller.abort(reason);
  await expect(second).rejects.toBe(reason);
  expect(sent).toContainEqual({ type: "cancel", id: 2 });
  channel.accept({ type: "response", id: 2, result: { ok: true, value: null } });

  channel.accept({
    type: "response",
    id: 3,
    result: {
      ok: false,
      error: {
        code: "data.revision_conflict",
        message: "revision changed",
        public_details: { expected_revision: 2, current_revision: 3 },
      },
    },
  });
  await expect(third).rejects.toMatchObject({
    code: "data.revision_conflict",
    public_details: { expected_revision: 2, current_revision: 3 },
  });
  expect(pending).toHaveBeenLastCalledWith(false);

  const broken = new AgentWorkspaceRequestChannel(
    async () => {
      throw new Error("IPC closed");
    },
    () => undefined,
  );
  await expect(broken.call({ kind: "resolve_package_source" })).rejects.toThrow("IPC closed");
});
