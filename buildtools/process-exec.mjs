import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
const capture = promisify(execFile);

/** 查询命令收集文本，长时间构建直接继承终端。 */
export async function run_command(command, args, { stdio, ...options } = {}) {
  if (stdio !== "inherit") {
    const { stdout } = await capture(command, args, { windowsHide: true, ...options });
    return stdout.replace(/\r?\n$/u, "");
  }
  const child = spawn(command, args, { windowsHide: true, ...options, stdio });
  const [code, signal] = await once(child, "close");
  if (code !== 0) throw new Error(`${command} exited with ${signal ?? code}`);
}
