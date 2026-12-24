import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { LiveState, TaskId } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { AgentTimeline } from "./agent-timeline";

it("同一任务的流式重试覆盖草稿，停止时冻结，撤回后整表替换", () => {
  const timeline = new AgentTimeline();
  const run = { taskId: 1 as TaskId, turns: 0, inputs: [] };
  const message = fauxAssistantMessage("开头") as NonNullable<
    NonNullable<LiveState["generation"]>["message"]
  >;
  timeline.live = { run, generation: { attempt: 0, message } };
  timeline.refresh_live();
  const draft = timeline.take_change().entries[0]!;
  timeline.refresh_live();
  expect(timeline.take_change().entries).toEqual([]);

  timeline.live = {
    run,
    generation: { attempt: 1, message: { ...message, content: [{ type: "text", text: "重试" }] } },
  };
  timeline.refresh_live();
  expect(timeline.take_change()).toMatchObject({
    replace: false,
    entries: [{ id: draft.id, status: "running", parts: [{ text: "重试" }] }],
  });
  timeline.live = { run, generation: { attempt: 2, message } };
  timeline.refresh_live(true);
  expect(timeline.take_change().entries).toEqual([]);
  timeline.live = {};
  timeline.refresh_live();
  expect(timeline.take_change()).toEqual({ replace: true, entries: [] });
});
