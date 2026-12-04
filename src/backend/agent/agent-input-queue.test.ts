import { describe, expect, it } from "vitest";

import { AGENT_INPUT_QUEUE_LIMIT } from "../../shared/agent";
import { AgentInputQueue } from "./agent-input-queue";

const message = (text: string) => ({ text });

describe("AgentInputQueue", () => {
  it("按顺序排队、修改、重排与删除", () => {
    const queue = new AgentInputQueue();
    const first = queue.enqueue(message("一"));
    const second = queue.enqueue(message("二"));

    queue.update(first.id, message("一改"));
    queue.reorder([second.id, first.id]);
    queue.delete(first.id);

    expect(queue.read_snapshot(false)).toMatchObject({
      paused: false,
      canSendNow: false,
      items: [{ id: second.id, text: "二", status: "queued" }],
    });
  });

  it("立即发送只允许一个 sending，并可确认或回滚", () => {
    const queue = new AgentInputQueue();
    const first = queue.enqueue(message("一"));
    const second = queue.enqueue(message("二"));

    queue.begin_send(second.id);
    expect(() => queue.begin_send(first.id)).toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    expect(queue.read_snapshot(true).items[1]?.status).toBe("sending");
    queue.cancel_send();
    expect(queue.read_snapshot(true).items[1]?.status).toBe("queued");
    queue.begin_send(second.id);
    queue.cancel_send();
    queue.commit_send(second.id);
    queue.commit_send(second.id);
    expect(queue.read_snapshot(true).items).toMatchObject([{ id: first.id, status: "queued" }]);
  });

  it("暂停保留队列，恢复后继续按 FIFO 取出", () => {
    const queue = new AgentInputQueue();
    queue.enqueue(message("一"));
    queue.pause();
    expect(queue.begin_next()).toBeNull();
    expect(queue.read_snapshot(true)).toMatchObject({ paused: true, canSendNow: true });
    queue.resume();
    const next = queue.begin_next()!;
    expect(next.text).toBe("一");
    queue.commit_send(next.id);
    expect(queue.read_snapshot(true).paused).toBe(false);
  });

  it("拒绝越界、非法顺序和修改 sending 项", () => {
    const queue = new AgentInputQueue();
    const first = queue.enqueue(message("一"));
    queue.begin_send(first.id);
    expect(() => queue.update(first.id, message("改"))).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    queue.cancel_send();
    expect(() => queue.reorder([])).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    for (let index = 1; index < AGENT_INPUT_QUEUE_LIMIT; index += 1) {
      queue.enqueue(message(index.toString()));
    }
    expect(() => queue.enqueue(message("越界"))).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
  });

  it("恢复时清理旧版空正文和附件字段，并暂停剩余队列", () => {
    const legacy_state = {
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
    };
    const queue = new AgentInputQueue(legacy_state);
    expect(queue.needs_recovery).toBe(true);
    queue.recover();
    expect(queue.needs_recovery).toBe(false);
    expect(queue.read_snapshot(true)).toEqual({
      paused: true,
      canSendNow: true,
      items: [{ id: "kept", text: "保留", status: "queued", createdAt: 2 }],
    });
  });
});
