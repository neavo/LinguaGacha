import { expect, it, vi } from "vitest";
import { open_mcp_bridge } from "./acp-mcp-bridge";

it("只有鉴权通过且参数符合声明的调用才进入产品工具执行入口", async () => {
  const call = vi.fn(async () => ({ content: [] }));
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
  const post = (credential: string, text: unknown) =>
    fetch(bridge.descriptor.url, {
      method: "POST",
      headers: { Authorization: credential },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "echo", arguments: { text } },
      }),
    });
  try {
    const token = bridge.descriptor.headers[0]!.value;
    expect((await post("", "ok")).status).toBe(401);
    expect((await (await post(token, 1)).json()).error.code).toBe(-32602);
    expect((await (await post(token, "ok")).json()).result).toEqual({ content: [] });
    expect(call).toHaveBeenCalledTimes(1);
  } finally {
    await bridge.close();
  }
});
