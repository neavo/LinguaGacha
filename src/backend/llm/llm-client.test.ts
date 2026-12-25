import { createServer } from "node:http";

import { afterEach, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import { AppError } from "../../shared/error";
import { ProxyHttpClient } from "../../native/proxy-http-client";
import { providers } from "../../test/model-provider-fixture";
import { create_pi_model_catalog_fixture } from "../../test/pi-model-catalog-fixture";
import { listen } from "../../test/proxy-test-support";
import { LLMClient, type RequestImagePreparer } from "./llm-client";
import type { LLMRequestBody } from "./llm-types";

const catalog = create_pi_model_catalog_fixture([]);
const userAgent = "LinguaGacha/test";
const client = new LLMClient({ providers, userAgent, catalog });
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function request_body(model: JsonRecord = {}, timeout = 5): LLMRequestBody {
  return {
    run_id: "run",
    work_unit_id: "unit",
    model: {
      protocol: "openai-completions",
      api_url: "https://example.com/v1",
      api_key: "key",
      model_id: "fixture",
      ...model,
    },
    config_snapshot: { request_timeout: timeout },
    messages: [{ role: "user", content: "测试" }],
  };
}

function sse(...events: Array<{ type?: string; [field: string]: unknown }>): Response {
  const body = events
    .map((e) => (e.type ? `event: ${e.type}\n` : "") + `data: ${JSON.stringify(e)}\n\n`)
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function completion(reason: string, delta: JsonRecord, usage?: JsonRecord): Response {
  return sse({ choices: [{ index: 0, delta, finish_reason: reason }], usage });
}

function error_body(status: number) {
  return { error: { message: "请求失败", code: status, type: "api_error" } };
}

it("OAuth 每次派发重读绑定凭据，Anthropic 透传最大输出，Index-Translate 区分官方 UA", async () => {
  const resolve = vi
    .fn<(session: string) => Promise<{ apiKey: string }>>()
    .mockResolvedValueOnce({ apiKey: "token-one" })
    .mockResolvedValueOnce({ apiKey: "token-two" });
  const auth_client = new LLMClient({
    providers,
    userAgent,
    catalog,
    auth: { bind: () => "other-session", resolve },
  });
  const fetch_mock = vi.fn<typeof fetch>(async () =>
    sse({ type: "response.completed", response: { id: "fixture", status: "completed" } }),
  );
  vi.stubGlobal("fetch", fetch_mock);

  const body = {
    ...request_body({
      protocol: "openai-responses",
      api_url: "https://api.openai.com/v1",
      provider: "chatgpt",
    }),
    auth_session: "bound-session",
  };
  for (let i = 0; i < 2; i++) {
    expect(
      (await auth_client.request(body, new AbortController().signal)).request_error,
    ).toBeUndefined();
  }
  expect(resolve.mock.calls.map(([s]) => s)).toEqual(["bound-session", "bound-session"]);
  expect(
    fetch_mock.mock.calls.map(([input, init]) =>
      new Request(input, init).headers.get("authorization"),
    ),
  ).toEqual(["Bearer token-one", "Bearer token-two"]);

  // Anthropic agent.max_output_tokens 与 Index-Translate 官方/本地 UA
  const captured: Array<{ ua: string | null; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    captured.push({
      ua: req.headers.get("user-agent"),
      body: (await req.json()) as Record<string, unknown>,
    });
    return Response.json({}, { status: 400 });
  });
  await client.request(
    request_body({
      protocol: "anthropic-messages",
      model_id: "provider-defined-claude",
      threshold: { output_token_limit: 0 },
      agent: { context_window: 0, max_output_tokens: 8192 },
    }),
    new AbortController().signal,
  );
  for (const api_url of ["https://index-translate.bilibili.com/v1", "http://127.0.0.1:8000/v1"]) {
    await client.request(
      request_body({
        provider: "index-translate",
        api_url,
        model_id: "Index-Translate-35B-A3B",
        thinking: { level: "DEFAULT" },
      }),
      new AbortController().signal,
    );
  }
  expect(captured).toMatchObject([
    { body: { max_tokens: 8192 } },
    {
      ua: "Index-Translate-Client/1.0",
      body: { chat_template_kwargs: { enable_thinking: false } },
    },
    { ua: userAgent, body: { chat_template_kwargs: { enable_thinking: false } } },
  ]);
});

it("归一用量、放行正常空正文，并在派发前拦截非法扩展头", async () => {
  for (const { usage, expected } of [
    { usage: undefined, expected: { input_tokens: 0, reasoning_tokens: 0, output_tokens: 0 } },
    { usage: "3", expected: { input_tokens: 10, reasoning_tokens: 3, output_tokens: 5 } },
    { usage: "12", expected: { input_tokens: 10, reasoning_tokens: 8, output_tokens: 0 } },
  ]) {
    vi.stubGlobal("fetch", async () =>
      completion(
        "stop",
        { content: "  第一行\n第二行  ", reasoning_content: " 推理 " },
        usage === undefined
          ? undefined
          : {
              prompt_tokens: "10",
              completion_tokens: "8",
              completion_tokens_details: { reasoning_tokens: usage },
            },
      ),
    );
    await expect(
      client.request(request_body(), new AbortController().signal),
    ).resolves.toMatchObject({
      ...expected,
      response_think: "推理",
      response_result: "第一行\n第二行",
      usage_complete: false,
    });
  }

  vi.stubGlobal("fetch", async () => completion("stop", {}));
  const empty = await client.request(request_body(), new AbortController().signal);
  expect(empty.response_result).toBe("");
  expect(empty.request_error).toBeUndefined();
  expect(empty.response_error).toBeUndefined();

  const bad_fetch = vi.fn();
  vi.stubGlobal("fetch", bad_fetch);
  const bad = await client.request(
    request_body({
      request: { extra_headers_custom_enable: true, extra_headers: { "invalid header": "v" } },
    }),
    new AbortController().signal,
  );
  expect(bad.request_error).toBeDefined();
  expect(bad_fetch).not.toHaveBeenCalled();
});

it("多协议截断与内容拒答按渠道归类，丢弃部分正文并保留用量", async () => {
  for (const reason of ["length", "tool_calls", "content_filter"] as const) {
    vi.stubGlobal("fetch", async () =>
      completion(
        reason,
        {
          content: "部分正文",
          ...(reason === "tool_calls"
            ? {
                tool_calls: [
                  {
                    index: 0,
                    id: "call-1",
                    type: "function",
                    function: { name: "x", arguments: "{}" },
                  },
                ],
              }
            : {}),
        },
        { prompt_tokens: 4, completion_tokens: 5 },
      ),
    );
    const res = await client.request(request_body(), new AbortController().signal);
    expect(res).toMatchObject({
      response_result: "",
      input_tokens: 4,
      output_tokens: 5,
      response_error: { context: { rawStopReason: reason } },
    });
    expect(res.request_error).toBeUndefined();
  }

  for (const [protocol, rawStopReason, events] of [
    [
      "openai-responses",
      "incomplete.content_filter",
      [
        {
          type: "response.incomplete",
          response: {
            id: "f",
            status: "incomplete",
            incomplete_details: { reason: "content_filter" },
          },
        },
      ],
    ],
    [
      "anthropic-messages",
      "refusal",
      [
        {
          type: "message_start",
          message: { id: "f", usage: { input_tokens: 1, output_tokens: 0 } },
        },
        { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 0 } },
        { type: "message_stop" },
      ],
    ],
  ] as const) {
    vi.stubGlobal("fetch", async () => sse(...events));
    const res = await client.request(request_body({ protocol }), new AbortController().signal);
    expect(res.response_error).toMatchObject({ context: { rawStopReason } });
    expect(res.request_error).toBeUndefined();
  }

  for (const [host, phase, reason, channel] of [
    ["generativelanguage.googleapis.com", "prompt", "SAFETY", "response_error"],
    ["aiplatform.googleapis.com", "prompt", "BLOCKLIST", "response_error"],
    ["generativelanguage.googleapis.com", "prompt", "OTHER", "request_error"],
    ["generativelanguage.googleapis.com", "finish", "MODEL_ARMOR", "response_error"],
    ["aiplatform.googleapis.com", "finish", "IMAGE_SAFETY", "response_error"],
  ] as const) {
    const event =
      phase === "prompt"
        ? { promptFeedback: { blockReason: reason } }
        : { candidates: [{ finishReason: reason }] };
    vi.stubGlobal("fetch", async () => sse(event));
    const { request_error, response_error } = await client.request(
      request_body({ protocol: "google-generative-ai", api_url: `https://${host}/v1` }),
      new AbortController().signal,
    );
    expect({ request_error, response_error }).toEqual({
      [channel]: expect.objectContaining({ message: expect.stringContaining(reason) }),
    });
  }
});

it("解析 Retry-After 日期，且 Google 并行请求经真实代理保留各自状态与断连错误", async () => {
  for (const protocol of [
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
  ] as const) {
    const retry_at = new Date(Date.now() + 90_000).toUTCString();
    vi.stubGlobal("fetch", async () =>
      Response.json(error_body(429), { status: 429, headers: { "retry-after": retry_at } }),
    );
    const res = await client.request(request_body({ protocol }), new AbortController().signal);
    expect(res).toMatchObject({ http_status: 429, request_error: expect.any(Object) });
    expect(res.retry_after_ms).toBe(Date.parse(retry_at) - res.http_received_at!);
  }
  vi.unstubAllGlobals();

  const root = await listen(
    createServer((req, res) => {
      req.resume();
      if (req.url?.startsWith("/disconnect")) {
        req.socket.destroy();
        return;
      }
      const limited = req.url?.startsWith("/limited");
      const status = limited ? 429 : 401;
      res.writeHead(status, {
        "content-type": "application/json",
        "retry-after": limited ? "90" : "1.5",
      });
      res.end(JSON.stringify(error_body(status)));
    }),
    cleanups,
  );
  const proxy = new ProxyHttpClient({ resolveProxy: async () => "DIRECT" });
  proxy.install_as_global_fetch();
  cleanups.push(() => proxy.dispose());

  const [limited, unauthorized, disconnected] = await Promise.all(
    ["limited", "unauthorized", "disconnect"].map((route) =>
      client.request(
        request_body({ protocol: "google-generative-ai", api_url: `${root}/${route}/v1` }),
        new AbortController().signal,
      ),
    ),
  );
  expect(limited).toMatchObject({ http_status: 429, retry_after_ms: 90_000 });
  expect(unauthorized).toMatchObject({ http_status: 401 });
  expect(unauthorized).not.toHaveProperty("retry_after_ms");
  expect(disconnected).not.toHaveProperty("http_status");
  expect(disconnected?.request_error).toBeDefined();
});

it("已取消请求不派发，外部取消与总时限均在迟到响应前结算", async () => {
  const fetch_mock = vi.fn();
  vi.stubGlobal("fetch", fetch_mock);
  const pre_aborted = new AbortController();
  pre_aborted.abort();
  expect((await client.request(request_body(), pre_aborted.signal)).cancelled).toBe(true);
  expect(fetch_mock).not.toHaveBeenCalled();

  vi.useFakeTimers();
  for (const { cancel, timeout } of [
    { cancel: true, timeout: false },
    { cancel: false, timeout: true },
    { cancel: true, timeout: true },
  ]) {
    const external = new AbortController();
    const dispatched = Promise.withResolvers<AbortSignal>();
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      dispatched.resolve(new Request(input, init).signal);
      return response.promise;
    });
    const pending = client.request(request_body({}, 1), external.signal);
    const signal = await dispatched.promise;
    if (cancel) external.abort();
    if (timeout) await vi.advanceTimersByTimeAsync(1_000);
    expect(signal.aborted).toBe(true);
    response.resolve(completion("content_filter", { content: "迟到正文" }));
    const res = await pending;
    expect(res).toMatchObject({ timeout, cancelled: !timeout, response_result: "" });
    expect(res.request_error).toBeUndefined();
    expect(res.response_error).toBeUndefined();
  }
});

/** 在 HTTP 边界观察真实协议载荷，规范化不依赖图像宿主。 */
function image_request() {
  const prepare = vi.fn<RequestImagePreparer>(async (image, outputMimeType) => ({
    mimeType: outputMimeType,
    data:
      image.mimeType === outputMimeType
        ? image.data
        : outputMimeType === "image/jpeg"
          ? "SlBFRw=="
          : "V0VCUD0=",
  }));
  const client = new LLMClient({ providers, userAgent, catalog, prepareRequestImage: prepare });
  const send = vi.fn<typeof fetch>(async () => completion("stop", { content: "ok" }));
  vi.stubGlobal("fetch", send);
  const body = request_body({ api_url: "https://ai-gateway.vercel.sh/v1" });
  body.messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "核对" },
        { type: "image", mime_type: "image/webp", data: "V0VCUA==" },
        { type: "image", mime_type: "image/png", data: "UE5H" },
        { type: "image", mime_type: "image/jpeg", data: "SlBH" },
      ],
    },
  ];
  return { client, body, prepare, send };
}

it("请求图片对齐 Agent 规格：常规转 WebP、Vercel 回落 JPEG，不修改原消息", async () => {
  const { client, body, prepare, send } = image_request();
  const signal = new AbortController().signal;
  const original = structuredClone(body.messages);
  await client.request(body, signal);
  expect(body.messages).toEqual(original);
  await client.request({ ...request_body(), messages: body.messages }, signal);
  expect(prepare).toHaveBeenCalledTimes(6);
  const sent = send.mock.calls.map(([, init]) => {
    const { messages } = JSON.parse(init!.body as string) as { messages: { content: unknown }[] };
    return messages.at(-1)!.content;
  });
  expect(sent[0]).toEqual([
    { type: "text", text: "核对" },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,SlBFRw==" } },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,SlBFRw==" } },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,SlBH" } },
  ]);
  expect(sent[1]).toEqual([
    { type: "text", text: "核对" },
    { type: "image_url", image_url: { url: "data:image/webp;base64,V0VCUA==" } },
    { type: "image_url", image_url: { url: "data:image/webp;base64,V0VCUD0=" } },
    { type: "image_url", image_url: { url: "data:image/webp;base64,V0VCUD0=" } },
  ]);
});

it("图片规范化失败不重试，取消能打断等待，两者都不发 HTTP 请求", async () => {
  const { client, body, prepare, send } = image_request();
  const controller = new AbortController();
  prepare.mockRejectedValueOnce(new AppError("request.validation_failed"));
  expect(await client.request(body, controller.signal)).toMatchObject({
    retryable: false,
    cancelled: false,
    request_error: expect.anything(),
  });

  const started = Promise.withResolvers<void>();
  prepare.mockImplementationOnce(
    (_image, _output, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        started.resolve();
      }),
  );
  const pending = client.request(body, controller.signal);
  await started.promise;
  controller.abort();
  expect(await pending).toMatchObject({ cancelled: true, timeout: false });
  expect(send).not.toHaveBeenCalled();
});
