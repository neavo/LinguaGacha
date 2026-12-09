import { describe, expect, it } from "vitest";

import { AGENT_INPUT_QUEUE_LIMIT } from "../../shared/agent";
import { AgentInputQueue } from "./agent-input-queue";

const msg = (text: string) => ({ text });

describe("AgentInputQueue", () => {
  it("支持排队、修改、重排、删除、单 sending 互斥与暂停恢复", () => {
    const queue = new AgentInputQueue();
    const first = queue.enqueue(msg("一"));
    const second = queue.enqueue(msg("二"));

    queue.update(first.id, msg("一改"));
    queue.reorder([second.id, first.id]);
    queue.begin_send(second.id);
    expect(() => queue.begin_send(first.id)).toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    expect(() => queue.update(second.id, msg("改"))).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    queue.cancel_send();
    queue.commit_send(second.id);
    queue.commit_send(second.id);
    expect(queue.read_snapshot(true).items).toMatchObject([
      { id: first.id, text: "一改", status: "queued" },
    ]);

    queue.pause();
    expect(queue.begin_next()).toBeNull();
    expect(queue.read_snapshot(true)).toMatchObject({ paused: true, canSendNow: true });
    queue.resume();
    const next = queue.begin_next()!;
    expect(next.text).toBe("一改");
    queue.commit_send(next.id);
    expect(queue.read_snapshot(true).items).toEqual([]);
  });

  it("拒绝非法重排与越界入队，恢复时清理旧版空正文与附件字段并暂停", () => {
    const queue = new AgentInputQueue({
      paused: false,
      items: [
        { id: "empty", text: " ", status: "queued" as const, createdAt: 1, attachments: [{}] },
        {
          id: "kept",
          text: "保留",
          status: "sending" as const,
          createdAt: 2,
          attachments: [{ kind: "file" }],
        },
      ],
    });
    expect(queue.needs_recovery).toBe(true);
    queue.recover();
    expect(queue.needs_recovery).toBe(false);
    expect(queue.read_snapshot(true)).toEqual({
      paused: true,
      canSendNow: true,
      items: [{ id: "kept", text: "保留", status: "queued", createdAt: 2 }],
    });

    expect(() => queue.reorder([])).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    for (let i = 1; i < AGENT_INPUT_QUEUE_LIMIT; i += 1) queue.enqueue(msg(i.toString()));
    expect(() => queue.enqueue(msg("越界"))).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
  });
});
