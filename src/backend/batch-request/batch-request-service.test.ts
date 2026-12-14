import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalize_model_config } from "../../domain/model";
import { default_native_fs } from "../../native/native-fs";
import { read_batch_task_list_snapshot } from "../../shared/batch-task";
import { log_error_from_message } from "../../shared/error";
import { format_log_content_text, type LogAppendPayload } from "../../shared/log";
import { providers } from "../../test/model-provider-fixture";
import { BatchRequestPool } from "../batch-task/batch-request-pool";
import { BatchTaskRuntime } from "../batch-task/batch-task-runtime";
import type { LLMClientPort, LLMRequestResult } from "../llm/llm-types";
import { LogWriter } from "../log/log-manager";
import { ProjectOperationGate } from "../runtime-operation-gate";
import { BatchRequestService } from "./batch-request-service";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

const response = (): LLMRequestResult => ({
  input_tokens: 2,
  reasoning_tokens: 1,
  output_tokens: 3,
  response_result: "ok",
  response_think: "",
  cancelled: false,
  timeout: false,
});

async function setup(request: LLMClientPort["request"] = async () => response()) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "batch-request-"));
  directories.push(root);
  const gate = new ProjectOperationGate();
  const project_path = path.join(root, "request.lg");
  const chat_id = "request-chat";
  const tasks = new BatchTaskRuntime(project_path, gate);
  const lease = gate.begin_runtime("agent");
  const settings = {
    models: [
      normalize_model_config(
        {
          id: "fixture",
          provider_name: "Fixture",
          api_url: "https://example.test/v1",
          protocol: "openai-responses",
          provider: "custom",
          api_key: "private",
          model_id: "model",
          thinking: { level: "HIGH" },
          threshold: { concurrency_limit: 1, rpm_limit: 0 },
        },
        "fixture",
      ),
    ],
  };
  const append = vi.fn<(payload: LogAppendPayload) => void>();
  const service = new BatchRequestService(
    tasks,
    new BatchRequestPool(providers),
    { request },
    { bind: () => "session" },
    new LogWriter(append).scope({ project_path }),
    providers,
  );
  await fs.writeFile(
    path.join(root, "good.json"),
    JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
  );
  await fs.writeFile(path.join(root, "bad.json"), JSON.stringify({ messages: [] }));
  const write_manifest = async (entries: { id: string; input_file: string }[]) =>
    fs.writeFile(
      path.join(root, "manifest.json"),
      JSON.stringify({ format: "messages", requests: entries }),
    );
  const read_item_result = async (result_file: string, index = 0) => {
    const idx_path = path.join(root, result_file);
    const idx = JSON.parse(await fs.readFile(idx_path, "utf8"));
    return {
      index: idx,
      item: JSON.parse(
        await fs.readFile(
          path.resolve(path.dirname(idx_path), idx.requests[index].result_file),
          "utf8",
        ),
      ),
    };
  };
  return {
    root,
    tasks,
    gate,
    lease,
    append,
    project_path,
    chat_id,
    settings,
    write_manifest,
    read_item_result,
    run: () =>
      service.run(
        lease,
        new AbortController().signal,
        root,
        { model: structuredClone(settings.models[0]!), config_snapshot: structuredClone(settings) },
        "manifest.json",
        chat_id,
      ),
  };
}

describe("BatchRequestService", () => {
  it("同批固定配置快照、逐项按相对路径发布成果并隔离坏项，下批采用新快照", async () => {
    const request = vi.fn<LLMClientPort["request"]>();
    const f = await setup(request);
    request.mockImplementation(async () => {
      f.settings.models[0]!.model_id = "next-model";
      return response();
    });
    await f.write_manifest([
      { id: "first", input_file: "good.json" },
      { id: "second", input_file: "bad.json" },
      { id: "third", input_file: "good.json" },
    ]);
    try {
      const summary = await f.run();
      expect(summary).toMatchObject({
        status: "done",
        result_file: `work/batch-requests/${summary.run_id}/result.json`,
        total: 3,
        succeeded: 2,
        failed: 1,
        unfinished: 0,
      });
      expect(request.mock.calls.map(([i]) => i.model)).toEqual([
        expect.objectContaining({ model_id: "model" }),
        expect.objectContaining({ model_id: "model" }),
      ]);
      const { index, item } = await f.read_item_result(summary.result_file, 0);
      expect(path.isAbsolute(index.requests[0].result_file)).toBe(false);
      expect(item).toMatchObject({
        id: "first",
        status: "succeeded",
        response: { format: "messages", text: "ok" },
      });
      expect(
        read_batch_task_list_snapshot({ batch_tasks: f.tasks.build_snapshot() }).tasks,
      ).toEqual([]);
      expect(f.gate.get_snapshot().agent).toBe(true);

      await f.write_manifest([{ id: "next", input_file: "good.json" }]);
      await f.run();
      expect(request.mock.calls[2]![0].model).toMatchObject({ model_id: "next-model" });
    } finally {
      await f.tasks.dispose();
    }
  });

  it("重复 ID 派发前拒绝；合法媒体经客户端发送且确定性 400 只失败单项，非法媒体不外发", async () => {
    const request = vi
      .fn<LLMClientPort["request"]>()
      .mockResolvedValueOnce({
        ...response(),
        http_status: 400,
        request_error: log_error_from_message("Unsupported audio"),
      })
      .mockResolvedValueOnce(response());
    const f = await setup(request);
    try {
      await f.write_manifest([
        { id: "dup", input_file: "good.json" },
        { id: "dup", input_file: "good.json" },
      ]);
      await expect(f.run()).rejects.toThrow("Duplicate");
      expect(request).not.toHaveBeenCalled();

      f.settings.models[0]!.protocol = "anthropic-messages";
      const valid_messages = [
        {
          role: "user",
          content: [
            { type: "audio", mime_type: "audio/mpeg", data: "YWJj" },
            { type: "text", text: "hi" },
          ],
        },
      ];
      await fs.writeFile(
        path.join(f.root, "good.json"),
        JSON.stringify({ messages: valid_messages }),
      );
      await fs.writeFile(
        path.join(f.root, "bad-media.json"),
        JSON.stringify({
          messages: [
            { role: "user", content: [{ type: "audio", mime_type: "video/mp4", data: "%%%=" }] },
          ],
        }),
      );
      await f.write_manifest([
        { id: "one", input_file: "good.json" },
        { id: "two", input_file: "good.json" },
        { id: "three", input_file: "bad-media.json" },
      ]);
      const summary = await f.run();
      expect(summary).toMatchObject({ succeeded: 1, failed: 2 });
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[0]![0].messages).toEqual(valid_messages);
      expect((await f.read_item_result(summary.result_file, 0)).item).toMatchObject({
        status: "failed",
        error: "Unsupported audio",
      });
    } finally {
      await f.tasks.dispose();
    }
  });

  it("响应、错误与日志在发布前脱敏密钥和敏感请求头，保留截断失败", async () => {
    const request = vi.fn<LLMClientPort["request"]>().mockResolvedValue({
      ...response(),
      response_result: "partial/private version1 header-secret",
      response_error: log_error_from_message("truncated private", { detail: { echo: "private" } }),
    });
    const f = await setup(request);
    Object.assign(f.settings.models[0]!, {
      request: {
        extra_headers_custom_enable: true,
        extra_headers: { "X-Version": "version1", "X-Token": "header-secret" },
      },
    });
    await f.write_manifest([{ id: "one", input_file: "good.json" }]);
    try {
      const summary = await f.run();
      const { item } = await f.read_item_result(summary.result_file);
      expect(JSON.stringify(item)).not.toContain("private");
      expect(item).toMatchObject({
        status: "failed",
        error: "truncated [REDACTED]",
        response: { text: "partial/[REDACTED] version1 [REDACTED]" },
      });
      expect(JSON.stringify(f.append.mock.calls)).not.toContain("private");
    } finally {
      await f.tasks.dispose();
    }
  });

  it("冷却后重试成功只结算一次，日志按作用域记录累计用量", async () => {
    const request = vi
      .fn<LLMClientPort["request"]>()
      .mockResolvedValueOnce({
        ...response(),
        request_error: log_error_from_message("temporary failure"),
        usage_complete: true,
      })
      .mockResolvedValueOnce({ ...response(), usage_complete: true });
    const f = await setup(request);
    await f.write_manifest([{ id: "one", input_file: "good.json" }]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const pending = f.run();
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(15_000);
      const value = await pending;
      expect(value).toMatchObject({
        succeeded: 1,
        failed: 0,
        usage: { input_tokens: 4, reasoning_tokens: 2, output_tokens: 6, usage_complete: true },
      });
      const logs = f.append.mock.calls.map(([entry]) => entry);
      for (const { scope } of logs) {
        expect(scope).toEqual({
          project_path: f.project_path,
          chat_id: f.chat_id,
          run_id: value.run_id,
        });
      }
      expect(
        logs.filter((e) => typeof e.content !== "string" && e.content.kind === "request_result"),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await f.tasks.dispose();
    }
  });

  it("停止等待在途请求收尾、保留已发布成果，迟到停止不影响后续批次", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let count = 0;
    const f = await setup(async (_body, signal, report) => {
      report?.({ model_id: "effective-request", thinking_level: "LOW" });
      if (++count === 1) return response();
      started.resolve();
      await release.promise;
      return { ...response(), cancelled: signal.aborted };
    });
    await f.write_manifest([
      { id: "one", input_file: "good.json" },
      { id: "two", input_file: "good.json" },
    ]);
    const states: string[] = [];
    f.tasks.subscribe((_s, [snap]) => {
      if (snap !== undefined) states.push(snap.status);
    });
    let settled = false;
    try {
      const pending = f.run().finally(() => {
        settled = true;
      });
      await started.promise;
      const task = f.tasks.build_snapshot().tasks[0]!;
      expect(task.endpoint).toEqual({
        id: "fixture",
        provider_name: "Fixture",
        model_id: "effective-request",
        thinking_level: "LOW",
      });
      await f.tasks.request_stop([task.run_id]);
      expect(settled).toBe(false);
      release.resolve();
      const result = await pending;
      expect(result).toMatchObject({
        status: "stopped",
        stop_source: "user",
        succeeded: 1,
        unfinished: 1,
      });
      expect((await f.read_item_result(result.result_file, 0)).index).toMatchObject({
        status: "stopped",
        requests: [{ status: "succeeded" }, { status: "unfinished", result_file: null }],
      });
      expect(states).toContain("stopping");
      expect(states.at(-1)).toBe("stopped");

      const next = f.tasks.begin_under_agent(f.lease, new AbortController().signal, "translation");
      expect(await f.tasks.request_stop([task.run_id])).toBe(false);
      expect(next.signal.aborted).toBe(false);
      await f.tasks.execute(next, async () => "done");
      await next.completion;
    } finally {
      await f.tasks.dispose();
    }
  });

  it.each(["progress", "completion"] as const)(
    "成果发布后 %s 事件异常保留逐项成功",
    async (event) => {
      const f = await setup();
      await f.write_manifest([{ id: "one", input_file: "good.json" }]);
      f.tasks.subscribe((_s, [snap]) => {
        if (
          snap &&
          (event === "completion" ? snap.status === "done" : snap.progress?.succeeded === 1)
        ) {
          throw new Error("event failure");
        }
      });
      try {
        await expect(f.run()).rejects.toMatchObject({
          summary: { status: "error", succeeded: 1, unfinished: 0 },
        });
      } finally {
        await f.tasks.dispose();
      }
    },
  );

  it("文件发布写入失败不计成功（含并发停止）并输出错误日志", async () => {
    for (const stop of [false, true]) {
      const f = await setup();
      await f.write_manifest([{ id: "one", input_file: "good.json" }]);
      const write = default_native_fs.write_file.bind(default_native_fs);
      vi.spyOn(default_native_fs, "write_file").mockImplementation(async (file, data) => {
        if (file.endsWith("000001.json.tmp")) {
          if (stop) await f.tasks.request_stop([f.tasks.build_snapshot().tasks[0]!.run_id]);
          throw new Error("disk failure");
        }
        await write(file, data);
      });
      try {
        await expect(f.run()).rejects.toMatchObject({
          summary: {
            status: "error",
            succeeded: 0,
            unfinished: 1,
            result_file: expect.any(String),
          },
        });
        expect(f.tasks.build_snapshot().tasks).toEqual([]);
        expect(
          f.append.mock.calls.map(([e]) => format_log_content_text(e.content)).join("\n"),
        ).toContain("disk failure");
      } finally {
        vi.restoreAllMocks();
        await f.tasks.dispose();
      }
    }
  });
});
