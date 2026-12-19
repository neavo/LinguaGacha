import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { open_mcp_bridge } from "./acp-mcp-bridge";

it("校验鉴权与参数、提供工具发现信号并识别回包前连接断开", async () => {
  const hold = Promise.withResolvers<unknown>();
  const disconnected_signals: AbortSignal[] = [];
  const call = vi.fn(async (_tool, signal: AbortSignal) => {
    disconnected_signals.push(signal);
    return disconnected_signals.length === 1 ? { content: [] } : await hold.promise;
  });
  const bridge = await open_mcp_bridge(
    [
      {
        name: "echo",
        description: "",
        parameters: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
      },
    ],
    "test",
    call,
  );
  const post = (credential: string, method: string, params: object = {}, signal?: AbortSignal) =>
    fetch(bridge.config.url, {
      method: "POST",
      ...(signal && { signal }),
      headers: { Authorization: credential },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  try {
    const token = bridge.config.authorization;
    // 未鉴权的发现请求不能放行推理。
    expect((await post("", "tools/list")).status).toBe(401);
    await expect(bridge.wait_tools_listed(20)).rejects.toMatchObject({
      code: "model.provider_failed",
      diagnostic_context: { retryable: false },
    });

    const list = await (await post(token, "tools/list")).json();
    expect(list.result.tools).toHaveLength(1);
    await expect(bridge.wait_tools_listed(20)).resolves.toBeUndefined();

    expect(
      (await (await post(token, "tools/call", { name: "echo", arguments: { text: 1 } })).json())
        .error.code,
    ).toBe(-32602);
    expect(
      (await (await post(token, "tools/call", { name: "echo", arguments: { text: "ok" } })).json())
        .result,
    ).toEqual({ content: [] });
    expect(disconnected_signals[0]?.aborted).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);

    // 等待服务端已经收到调用再主动断开，避免把请求未发出误判成桥接取消。
    const controller = new AbortController();
    const request = post(
      token,
      "tools/call",
      { name: "echo", arguments: { text: "drop" } },
      controller.signal,
    );
    await vi.waitFor(() => expect(disconnected_signals).toHaveLength(2));
    const disconnected = once(disconnected_signals[1]!, "abort");
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    await disconnected;
  } finally {
    hold.resolve({ content: [] });
    await bridge.close();
  }
});
