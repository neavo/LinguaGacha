import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { default_native_fs as fs } from "../../native/native-fs";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { apply_local_proxy_env } from "../../native/local-proxy";
import { t_main_log } from "../log/log-text";
import { create_provider_error } from "../network/provider-error";

const CLOSE_GRACE_MS = 1500;

/** 仅回收可确认宿主已退出的目录；另一个 GUI 或 CLI 可能正在创建自己的目录。 */
export async function cleanup_stale_acp_dirs(root: string): Promise<void> {
  await fs.make_dir_async(root);
  for (const entry of fs.read_dirents(root)) {
    if (!entry.isDirectory() || !entry.name.startsWith("agy-")) continue;
    const dir = path.join(root, entry.name);
    let pid: unknown;
    try {
      pid = JSON.parse(fs.read_text_file(path.join(dir, "owner.json"))).pid;
    } catch {
      continue;
    } // 未完整登记的目录无法判定所有权。
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        await fs.remove_async(dir, { recursive: true, force: true });
    }
  }
}

/** 每个 CLI 进程使用私有配置和空工作目录，后代退出后再回收目录。 */
export async function start_acp_process(
  root: string,
  process_per_session: boolean,
  proxy: string,
  report: (error: unknown) => void,
): Promise<AcpProcess> {
  const dir = await fs.make_temp_dir(path.join(root, "agy-"));
  const cwd = path.join(dir, "cwd");
  const gemini = path.join(dir, "gemini");
  const agent = path.join(gemini, "config", "agents", "lg");
  const remove = () => fs.remove_async(dir, { recursive: true, force: true }).catch(report);
  try {
    await fs.write_file(path.join(dir, "owner.json"), JSON.stringify({ pid: process.pid }));
    await fs.make_dir_async(cwd);
    await fs.make_dir_async(agent);
    await fs.write_file(
      path.join(agent, "agent.md"),
      [
        "---",
        "name: lg",
        "description: LinguaGacha host agent",
        "mainAgent: true",
        "subagent: false",
        "tools: []",
        "---",
        "",
      ].join("\n"),
    );
    const local = "127.0.0.1,localhost,::1";
    const windows = process.platform === "win32";
    const child = spawn(
      windows ? "agy.exe" : "agy",
      [
        "acp",
        ...(process_per_session ? ["--process-per-session"] : []),
        "--include-default-customizations=false",
        "--disable-telemetry",
        "--gemini-dir",
        gemini,
        "--agent",
        "lg",
      ],
      {
        cwd,
        env: { ...apply_local_proxy_env(process.env, proxy), NO_PROXY: local, no_proxy: local },
        windowsHide: true,
        detached: !windows,
        stdio: "pipe",
      },
    );
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    await once(child, "spawn");
    const kill = async (force: boolean) => {
      if (
        child.pid === undefined ||
        ((windows || !force) && (child.exitCode !== null || child.signalCode !== null))
      )
        return;
      if (windows) {
        await new Promise<void>((resolve) =>
          execFile(
            "taskkill",
            ["/PID", String(child.pid), "/T", ...(force ? ["/F"] : [])],
            { windowsHide: true, timeout: CLOSE_GRACE_MS },
            () => resolve(),
          ),
        );
      } else {
        try {
          process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    };
    let closing: Promise<void> | undefined;
    return {
      child,
      cwd,
      exited,
      close: () =>
        (closing ??= (async () => {
          // 只在本次关闭开始时仍持有活进程时向其进程组发信号。
          const running = child.exitCode === null && child.signalCode === null;
          if (running) await kill(false);
          await Promise.race([exited, delay(CLOSE_GRACE_MS, undefined, { ref: false })]);
          if (running) await kill(true);
          if (
            !(await Promise.race([
              exited.then(() => true),
              delay(CLOSE_GRACE_MS, false, { ref: false }),
            ]))
          )
            throw create_provider_error("Antigravity CLI did not exit");
          await remove();
        })()),
    };
  } catch (error) {
    await remove();
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw create_provider_error(t_main_log("model_page.antigravity.missing"), undefined, {
        reason: "acp_binary_not_found",
        retryable: false,
      });
    throw error;
  }
}
/** 客户端使用协议管道；终止进程树与删除目录都由 close 完成。 */
export type AcpProcess = {
  child: Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr">;
  cwd: string;
  exited: Promise<void>;
  close: () => Promise<void>;
};
