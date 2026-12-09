import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import { build_project_item_public_record, create_item } from "../../domain/item";
import { adapt_project_change } from "../project/project-write-event-adapter";
import { register_post_json_route } from "./api-request";
import { ApiStreamHub } from "./api-stream-hub";

describe("ApiStreamHub", () => {
  it("将公开事件编码为 SSE 帧，且与 HTTP 提交响应载荷一致并不泄露私有正文", async () => {
    const event = adapt_project_change("fixture", {
      projectPath: "project.lg",
      source: "unknown_writer",
      updatedSections: ["items"],
      sectionRevisions: { items: 2 },
      qualityStatisticsScope: "post_replacement",
      items: {
        mode: "delta",
        records: [
          build_project_item_public_record(create_item({ id: 1, src: "私有正文", dst: "译文" })),
        ],
      },
    })!;
    const hub = new ApiStreamHub();
    const reader = hub.create_stream_response().body!.getReader();
    try {
      const app = new Hono();
      register_post_json_route(
        app,
        "/write",
        () => ({ accepted: true, changes: [event] }),
        () => new Response(null, { status: 500 }),
      );
      const response = await app.request("/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      hub.publish("project.data_changed", event);
      const frame = new TextDecoder().decode((await reader.read()).value);
      expect(frame).toContain("event: project.data_changed");
      const data = frame
        .split("\n")
        .find((line) => line.startsWith("data: "))!
        .slice(6);
      const http = (await response.json()) as { data: { changes: unknown[] } };
      const stream_event: unknown = JSON.parse(data);
      expect(stream_event).toEqual(http.data.changes[0]);
      expect(stream_event).toMatchObject({
        items: { mode: "delta", changedIds: [1] },
        qualityStatisticsScope: "post_replacement",
      });
      expect(data).not.toContain("私有正文");
      expect(stream_event).not.toHaveProperty("sections");
    } finally {
      await reader.cancel();
      hub.stop();
    }
  });
});
