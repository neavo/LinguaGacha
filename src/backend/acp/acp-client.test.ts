import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { AcpClient } from "./acp-client";
import type { AcpProcess } from "./acp-process";

it("CLI 回退到原生工具时拒绝授权，仅为产品桥接工具选择单次许可", () => {
  const stdin = new PassThrough(),
    stdout = new PassThrough();
  // 只驱动 stdio 边界；本例没有进程生命周期。
  const process = {
    child: { stdin, stdout, stderr: new PassThrough() },
    cwd: "",
    track_session: () => {},
    close: async () => {},
    exited: new Promise<void>(() => {}),
  } satisfies AcpProcess;
  new AcpClient(process, () => {});
  const outcomes = [];
  for (const name of ["write_file", "mcp_lg-bridge_workspace"]) {
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/request_permission",
        params: { toolCall: { name }, options: [{ kind: "allow_once", optionId: "once" }] },
      }) + "\n",
    );
    outcomes.push(JSON.parse(stdin.read().toString()).result.outcome);
  }
  expect(outcomes).toEqual([{ outcome: "cancelled" }, { outcome: "selected", optionId: "once" }]);
});
