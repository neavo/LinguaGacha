import { expect, it, vi } from "vitest";

import { agent_tool_call } from "../../../test/agent-tool-fixture";
import { create_agent_batch_llm_request_tool } from "./batch-llm-request";

it("`request_file` 声明不含 `pattern`，工具拒绝纯空白路径并保留文件读取错误", async () => {
  const missing = new Error("ENOENT");
  const run = vi.fn(async () => {
    throw missing;
  });
  const tool = create_agent_batch_llm_request_tool(run);
  expect(tool.parameters).not.toHaveProperty("properties.request_file.pattern");

  const execute = (request_file: string) =>
    tool.execute({ model_usage: "agent", request_file }, ...agent_tool_call("batch"));
  await expect(execute(" \t\u3000")).rejects.toMatchObject({
    details: { code: "invalid_request_file" },
  });

  const request_file = " My Requests/清单.json"; // 开头的空格属于目录名。
  await expect(execute(request_file)).rejects.toBe(missing);
  expect(run).toHaveBeenCalledExactlyOnceWith(
    { model_usage: "agent", request_file },
    expect.anything(),
  );

  // 锁定对外工具 Schema 暴露 `batch_translation` 槽位。
  expect(tool.parameters).toMatchObject({
    properties: {
      model_usage: { enum: ["agent", "batch_translation", "media"] },
    },
  });
});
