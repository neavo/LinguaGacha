import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { default_native_fs as fs } from "../../native/native-fs";
import { apply_local_proxy_env } from "../../native/local-proxy";
import { t_main_log } from "../log/log-text";
import { create_provider_error } from "../network/provider-error";

const EOF_GRACE_MS = 300;
const FORCE_GRACE_MS = 1500;
const ORPHAN_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const DB_SUFFIXES = [".db", ".db-wal", ".db-shm"] as const;
const AGENT_DECLARATION = [
  "---",
  "name: lg",
  "description: LinguaGacha host agent",
  "mainAgent: true",
  "subagent: false",
  "tools: []",
  "---",
  "",
].join("\n");

function data_dir(root: string) {
  return path.join(root, "gemini", "antigravity-cli");
}

/** 每个 Backend 首次使用 ACP 时准备共享目录，后续新进程直接复用。 */
export async function prepare_acp_dir(root: string): Promise<void> {
  const marker = path.join(root, "cwd", ".git"); // 空标记阻止 agy 读取上层项目指令。
  if (!fs.exists(marker)) await fs.write_file(marker, "");
  const agent = path.join(root, "gemini", "config", "agents", "lg", "agent.md");
  if (!fs.exists(agent) || fs.read_text_file(agent) !== AGENT_DECLARATION)
    fs.write_file_atomic(agent, AGENT_DECLARATION);

  // 活会话可能空闲超过一天，只清理本次开机前已存在的旧条目。
  const cutoff = Date.now() - Math.max(ORPHAN_SESSION_TTL_MS, os.uptime() * 1000);
  async function sweep(
    directory: string,
    matches: (entry: ReturnType<typeof fs.read_dirents>[number]) => boolean,
  ) {
    if (!fs.exists(directory)) return;
    for (const entry of fs.read_dirents(directory)) {
      if (!matches(entry)) continue;
      const target = path.join(directory, entry.name);
      try {
        if (fs.lstat(target).mtimeMs < cutoff)
          await fs.remove_async(target, { recursive: entry.isDirectory(), force: true });
      } catch (error) {
        // 另一实例可能已清理该条目，占用中的文件留待下次启动。
        if (
          !["ENOENT", "EBUSY", "EPERM", "ENOTEMPTY"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw error;
      }
    }
  }
  const data = data_dir(root);
  await sweep(root, (entry) => entry.isDirectory() && entry.name.startsWith("agy-"));
  await sweep(path.join(data, "brain"), (entry) => entry.isDirectory() && UUID.test(entry.name));
  await sweep(
    path.join(data, "conversations"),
    (entry) =>
      entry.isFile() &&
      DB_SUFFIXES.some(
        (suffix) => entry.name.endsWith(suffix) && UUID.test(entry.name.slice(0, -suffix.length)),
      ),
  );
}

export type AcpProcess = {
  child: Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr">;
  cwd: string;
  exited: Promise<void>;
  track_session: (id: string) => void;
  close: () => Promise<void>;
};

/** 每个进程拥有自己的会话，关闭后才释放对应的数据库和工作文件。 */
export async function start_acp_process(
  root: string,
  process_per_session: boolean,
  proxy: string,
  report: (error: unknown) => void,
): Promise<AcpProcess> {
  const cwd = path.join(root, "cwd");
  const data = data_dir(root);
  const windows = process.platform === "win32";
  const local = "127.0.0.1,localhost,::1";
  const child = spawn(
    windows ? "agy.exe" : "agy",
    [
      "acp",
      ...(process_per_session ? ["--process-per-session"] : []),
      "--include-default-customizations=false",
      "--disable-telemetry",
      "--gemini-dir",
      path.join(root, "gemini"),
      "--agent",
      "lg",
      "--log-file",
      windows ? "NUL" : "/dev/null",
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
  try {
    await once(child, "spawn");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw create_provider_error(t_main_log("model_page.antigravity.missing"), undefined, {
        reason: "acp_binary_not_found",
        retryable: false,
      });
    throw error;
  }

  const sessions = new Set<string>();
  let closing: Promise<void> | undefined;
  const wait_for_exit = (ms: number) =>
    Promise.race([exited.then(() => true), delay(ms, false, { ref: false })]);
  // POSIX 后代共享进程组；Windows 只能通过尚存活的父进程终止整棵树。
  async function force_exit() {
    if (child.pid === undefined) return;
    if (windows) {
      if (child.exitCode === null && child.signalCode === null)
        await new Promise<void>((resolve) =>
          execFile(
            "taskkill",
            ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true, timeout: FORCE_GRACE_MS },
            () => resolve(),
          ),
        );
    } else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; // 进程组已退出。
      }
    }
  }
  async function close() {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
    if (!(await wait_for_exit(EOF_GRACE_MS))) {
      await force_exit();
      if (!(await wait_for_exit(FORCE_GRACE_MS)))
        throw create_provider_error("Antigravity CLI did not exit");
    }
    // agy 持有数据库句柄直到进程退出。仅回收该进程创建的 UUID。
    for (const id of sessions) {
      for (const suffix of DB_SUFFIXES)
        await fs
          .remove_async(path.join(data, "conversations", id + suffix), { force: true })
          .catch(report);
      await fs
        .remove_async(path.join(data, "brain", id), { recursive: true, force: true })
        .catch(report);
    }
    sessions.clear();
  }
  return {
    child,
    cwd,
    exited,
    track_session(id) {
      if (UUID.test(id)) sessions.add(id);
    },
    close: () => (closing ??= close()),
  };
}
