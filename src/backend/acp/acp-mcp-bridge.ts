import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import { read_json_record as record, is_json_record } from "../../domain/json";
import { ACP_MCP_BRIDGE_NAME } from "./acp-client";
import { LLM_REQUEST_MAX_BYTES } from "../llm/llm-request";

/** 桥接只接受本会话的凭据与工具声明，执行结果由产品 Agent 回填。 */
export async function open_mcp_bridge(
  tools: Tool[],
  version: string,
  on_call: (call: ToolCall) => Promise<unknown>,
) {
  const token = randomBytes(16).toString("hex");
  const credential = "Bearer " + token;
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
          respond({
            result: await on_call({
              type: "toolCall",
              id: randomUUID(),
              name: tool.name,
              arguments: args,
            }),
          });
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
    descriptor: {
      type: "http",
      name: ACP_MCP_BRIDGE_NAME,
      url: "http://127.0.0.1:" + address.port + "/mcp",
      headers: [{ name: "Authorization", value: credential }],
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
