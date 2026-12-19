import { createServer } from "node:http";
import { addAbortListener, once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import { read_json_record as record, is_json_record } from "../../domain/json";
import { create_provider_error } from "../network/provider-error";
import { LLM_REQUEST_MAX_BYTES } from "../llm/llm-request";
import { ACP_MCP_BRIDGE_NAME, type AcpMcpServerConfig } from "./acp-process";

/** 独占回环 MCP 工具桥句柄，负责对外提供配置、工具发现信号与连接生命周期。 */
export type AcpMcpBridge = {
  readonly config: AcpMcpServerConfig;
  wait_tools_listed: (timeout_ms: number, signal?: AbortSignal) => Promise<void>;
  close: () => Promise<void>;
};

/** 桥接只接受本会话的凭据与工具声明，执行结果由产品 Agent 回填。 */
export async function open_mcp_bridge(
  tools: Tool[],
  version: string,
  on_call: (call: ToolCall, disconnected: AbortSignal) => Promise<unknown>,
): Promise<AcpMcpBridge> {
  const token = randomBytes(16).toString("hex");
  const credential = "Bearer " + token;
  let closed = false;
  const listed = Promise.withResolvers<void>(); // 只在已鉴权的工具声明响应完整写出后放行推理。

  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== credential) {
      res.writeHead(401).end();
      return;
    }
    let id: unknown = null;
    const respond = (data: object) =>
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, ...data }));
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        const part: Buffer = chunk;
        bytes += part.length;
        if (bytes > LLM_REQUEST_MAX_BYTES) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(part);
      }
      const frame = record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const params = record(frame["params"]);
      id = frame["id"];
      if (id === undefined) {
        res.writeHead(202).end();
        return;
      }
      switch (frame["method"]) {
        case "initialize":
          respond({
            result: {
              protocolVersion: params["protocolVersion"] ?? "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: ACP_MCP_BRIDGE_NAME, version },
            },
          });
          break;
        case "tools/list":
          res.once("finish", listed.resolve);
          respond({
            result: {
              tools: tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.parameters,
              })),
            },
          });
          break;
        case "tools/call": {
          const tool = tools.find((item) => item.name === params["name"]);
          const args = params["arguments"] ?? {};
          if (!tool || !is_json_record(args) || !Check(tool.parameters, args)) {
            respond({ error: { code: -32602, message: "Invalid tool or arguments" } });
            break;
          }
          if (closed || res.destroyed) return;
          const disconnected = new AbortController();
          // end() 可能只把数据交给缓冲区。直到 finish 之前都需要识别对端断线。
          res.once("close", () => {
            if (!closed && !res.writableFinished)
              disconnected.abort(
                create_provider_error("ACP MCP connection closed before tool response"),
              );
          });
          const result = await on_call(
            { type: "toolCall", id: randomUUID(), name: tool.name, arguments: args },
            disconnected.signal,
          );
          if (!closed && !res.destroyed) respond({ result });
          break;
        }
        default:
          respond({ error: { code: -32601, message: "Method not found" } });
      }
    } catch {
      if (!res.destroyed && !res.headersSent)
        respond({ error: { code: -32603, message: "MCP request failed" } });
    }
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 0;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing MCP listener");

  return {
    config: {
      url: "http://127.0.0.1:" + address.port + "/mcp",
      authorization: credential,
    },
    /** 未发现工具时阻止首轮推理。关闭或超时都会解除等待。 */
    async wait_tools_listed(timeout_ms, signal) {
      signal?.throwIfAborted();
      const gate = Promise.withResolvers<never>();
      const timer = setTimeout(
        () =>
          gate.reject(
            create_provider_error("Antigravity CLI did not load LinguaGacha MCP tools", undefined, {
              retryable: false,
            }),
          ),
        timeout_ms,
      );
      timer.unref();
      const listener = signal
        ? addAbortListener(signal, () => gate.reject(signal.reason))
        : undefined;
      try {
        await Promise.race([listed.promise, gate.promise]);
      } finally {
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
      }
    },
    /** 主动释放连接前先标明关闭，避免把正常退出报告成工具断线。 */
    close: () => {
      closed = true;
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
