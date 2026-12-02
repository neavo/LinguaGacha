import { providers } from "./model-provider-fixture";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SourceTextModule } from "node:vm";
import {
  export_quality_rule_entries_to_files,
  load_quality_rule_entries_from_file,
} from "../backend/quality/quality-rule-file-io";
import { normalize_model_config } from "../domain/model";
import { read_model_request_snapshot } from "../backend/llm/llm-request";
import { resolve_one_shot_pi_request } from "../backend/llm/llm-pi";
import { resolve_model_capability } from "../backend/llm/model-capability";
import { create_pi_model_index } from "../backend/llm/pi-model-index";

type ResponseFixture = {
  format: string;
  events: Array<{ type?: string; [key: string]: unknown }>;
};

// 自有模型名与成功响应覆盖 SDK 加载和流读取，协议细节由对应业务测试负责。
const responses: ResponseFixture[] = [
  {
    format: "openai-completions",
    events: [
      {
        choices: [
          { index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: "stop" },
        ],
      },
    ],
  },
  {
    format: "openai-responses",
    events: [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", id: "message", role: "assistant", content: [] },
      },
      {
        type: "response.content_part.added",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "pong" },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "message",
          id: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "pong", annotations: [] }],
        },
      },
      { type: "response.completed", response: { id: "fixture", status: "completed" } },
    ],
  },
  {
    format: "anthropic-messages",
    events: [
      {
        type: "message_start",
        message: { id: "fixture", usage: { input_tokens: 1, output_tokens: 0 } },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ],
  },
  {
    format: "google-generative-ai",
    events: [
      {
        candidates: [
          { index: 0, content: { role: "model", parts: [{ text: "pong" }] }, finishReason: "STOP" },
        ],
      },
    ],
  },
];

// 只编译 ASAR 中的分包，避免执行其他入口的启动逻辑。
for (const module of globSync("**/*.js", { cwd: import.meta.dirname })) {
  const file = join(import.meta.dirname, module);
  new SourceTextModule(readFileSync(file, "utf8"), { identifier: file });
}

const rules = [{ src: "HP", dst: "生命值", info: "属性", regex: false, case_sensitive: true }];
await export_quality_rule_entries_to_files("rules", rules);
assert.deepEqual(await load_quality_rule_entries_from_file("rules.xlsx"), rules);

const catalog = create_pi_model_index([]);
for (const fixture of responses) {
  const model = normalize_model_config(
    {
      protocol: fixture.format,
      model_id: "fixture",
      api_key: "fixture",
      api_url: "https://fixture.example/v1",
      thinking: { level: "OFF" },
    },
    "fixture",
  );
  const snapshot = read_model_request_snapshot(model, { user_agent: "release-test" });
  const request = resolve_one_shot_pi_request(
    snapshot,
    [{ role: "user", content: "ping" }],
    new AbortController().signal,
    resolve_model_capability(model, catalog, providers),
  );
  // 夹具在独立进程执行，fetch 替换随进程退出释放。
  globalThis.fetch = async () =>
    new Response(
      fixture.events
        .map(
          (event) =>
            (event.type ? `event: ${event.type}\n` : "") + `data: ${JSON.stringify(event)}\n\n`,
        )
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  const completed = await request.stream(request.model, request.context, request.options).result();
  assert.equal(completed.stopReason, "stop", `${fixture.format}: ${completed.errorMessage}`);
  assert.equal(
    completed.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join(""),
    "pong",
    fixture.format,
  );
}
