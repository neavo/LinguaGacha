import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { default_native_fs as fs } from "../../native/native-fs";
import { apply_local_proxy_env } from "../../native/local-proxy";
import { create_provider_error } from "../network/provider-error";

const EOF_GRACE_MS = 300; // 关闭 stdin 后等待 CLI 自主退出的宽限时间
const TERM_GRACE_MS = 700; // POSIX 先 SIGTERM 给 CLI 落盘收尾，超时再 SIGKILL。
const FORCE_GRACE_MS = 1500; // 强杀子进程后等待退出事件的宽限时间
const ORPHAN_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 孤儿会话文件的最短保留时长
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu; // 会话目录与数据库文件名的 UUID 校验
const DB_SUFFIXES = [".db", ".db-wal", ".db-shm", ".db-journal"] as const; // SQLite 会话主库及附属日志文件后缀
const ACP_AGENT_NAME = "linguagacha"; // 自定义 ACP Agent 名称，与声明目录及 --agent 参数一致
// 自定义空工具 Agent 声明，阻止 agy 注入内置文件/终端工具。
const AGENT_DECLARATION = [
  "---",
  `name: ${ACP_AGENT_NAME}`,
  "description: LinguaGacha localization assistant",
  "mainAgent: true",
  "model: inherit",
  "subagent: false",
  "tools: []",
  "---",
  "",
].join("\n");

const CLEANUP_CONCURRENCY = 16; // 批量清理会话文件时的并发上限
const SHARED_MAX_SESSIONS = 200; // 共享进程触发轮换回收前的最大累计会话数

/** 按固定并发度分批执行清理任务，避免一次性打开过多文件句柄。 */
async function in_batches<T>(entries: readonly T[], run: (entry: T) => Promise<void>) {
  for (let i = 0; i < entries.length; i += CLEANUP_CONCURRENCY)
    await Promise.all(entries.slice(i, i + CLEANUP_CONCURRENCY).map(run));
}

/** 返回 agy 会话数据的隔离根目录。 */
function data_dir(root: string) {
  return path.join(root, "gemini", "antigravity-cli");
}

/** 每个 Backend 首次使用 ACP 时准备共享目录，后续新进程直接复用。 */
export async function prepare_acp_dir(root: string): Promise<void> {
  const marker = path.join(root, "cwd", ".git"); // 空标记阻止 agy 读取上层项目指令。
  if (!fs.exists(marker)) await fs.write_file(marker, "");
  const agent = path.join(root, "gemini", "config", "agents", ACP_AGENT_NAME, "agent.md");
  if (!fs.exists(agent) || fs.read_text_file(agent) !== AGENT_DECLARATION)
    fs.write_file_atomic(agent, AGENT_DECLARATION);

  // 活会话可能空闲超过一天，只清理本次开机前已存在的旧条目。
  const cutoff = Date.now() - Math.max(ORPHAN_SESSION_TTL_MS, os.uptime() * 1000);
  async function sweep(
    directory: string,
    matches: (entry: ReturnType<typeof fs.read_dirents>[number]) => boolean,
  ) {
    const entries = await fs.read_dirents_async(directory).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; // 首次启动尚未创建会话目录。
      throw error;
    });
    await in_batches(entries.filter(matches), async (entry) => {
      const target = path.join(directory, entry.name);
      try {
        if ((await fs.lstat_async(target)).mtimeMs < cutoff)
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
    });
  }
  const data = data_dir(root);
  await sweep(path.join(data, "brain"), (entry) => entry.isDirectory() && UUID.test(entry.name));
  await sweep(
    path.join(data, "conversations"),
    (entry) =>
      entry.isFile() &&
      DB_SUFFIXES.some(
        (suffix) => entry.name.endsWith(suffix) && UUID.test(entry.name.slice(0, -suffix.length)),
      ),
  );
  await sweep(
    path.join(data, "annotations"),
    (entry) =>
      entry.isFile() && entry.name.endsWith(".pbtxt") && UUID.test(entry.name.slice(0, -6)),
  );
  await sweep(
    path.join(data, "crashes"),
    (entry) => entry.isFile() && entry.name.startsWith("crash_") && entry.name.endsWith(".log"),
  );
  await sweep(path.join(data, "log"), (entry) => entry.isFile() && entry.name.endsWith(".log"));
  await sweep(path.join(root, "cwd"), (entry) => entry.name !== ".git"); // 工作目录只保留 .git 哨兵。
}

/** GUI 进程可能持有安装前的 PATH，仅回退 agy 的标准用户安装位置。 */
function fallback_agy_binaries(): string[] {
  if (process.platform === "win32") {
    const root = process.env["LOCALAPPDATA"];
    return root ? [path.join(root, "agy", "bin", "agy.exe")] : [];
  }
  const home = process.env["HOME"];
  return home
    ? [path.join(home, ".local", "bin", "agy"), path.join(home, ".gemini", "bin", "agy")]
    : [];
}

/** 向 POSIX 进程组发送信号，进程组已退出或处于 macOS 回收瞬间时静默返回。 */
function signal_group(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

/** 已启动的 ACP 子进程句柄及会话文件回收入口。 */
export type AcpProcess = {
  child: Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr">; // 子进程标准流句柄
  cwd: string; // 子进程隔离工作目录
  exited: Promise<void>; // 子进程退出完成信号
  readonly should_rotate: boolean; // 共享进程累计会话达上限时触发轮换
  track_session: (id: string) => void; // 登记本进程创建的会话 UUID 供退出回收
  close: () => Promise<void>; // 优雅关闭子进程并回收已登记的会话文件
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
  const args = [
    "acp",
    // agy 仅在 --process-per-session 下向模型注入会话级 mcpServers 工具，并用独立 worker 隔离会话。
    ...(process_per_session ? ["--process-per-session"] : []),
    "--include-default-customizations=false",
    "--gemini-dir",
    path.join(root, "gemini"),
    "--agent",
    ACP_AGENT_NAME,
  ];
  const env = apply_local_proxy_env(process.env, proxy);
  // 跨平台统一去重大小写变体，确保自动更新禁用生效。
  for (const key of Object.keys(env))
    if (key.toUpperCase() === "AGY_CLI_DISABLE_AUTO_UPDATE") delete env[key];
  Object.assign(env, {
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    NO_PROXY: local,
    no_proxy: local,
  });
  const not_found = () =>
    create_provider_error("Antigravity CLI (agy) was not found.", undefined, {
      reason: "acp_binary_not_found",
      retryable: false,
    });
  const spawn_once = async (binary: string) => {
    const child = spawn(binary, args, {
      cwd,
      env,
      windowsHide: true,
      detached: !windows,
      stdio: "pipe",
    });
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    await once(child, "spawn");
    return { child, exited };
  };
  let handle: Awaited<ReturnType<typeof spawn_once>>;
  try {
    handle = await spawn_once(windows ? "agy.exe" : "agy");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const fallback = fallback_agy_binaries().find((candidate) => fs.exists(candidate));
    if (!fallback) throw not_found();
    try {
      handle = await spawn_once(fallback);
    } catch (fallback_error) {
      if ((fallback_error as NodeJS.ErrnoException).code === "ENOENT") throw not_found();
      throw fallback_error;
    }
  }
  const { child, exited } = handle;

  const sessions = new Set<string>();
  let closing: Promise<void> | undefined;
  const wait_for_exit = (ms: number) =>
    Promise.race([exited.then(() => true), delay(ms, false, { ref: false })]);
  /** 强制终止子进程树：POSIX 后代共享进程组；Windows 只能通过尚存活的父进程终止整棵树。 */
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
      signal_group(child.pid, "SIGTERM");
      if (await wait_for_exit(TERM_GRACE_MS)) return;
      signal_group(child.pid, "SIGKILL");
    }
  }
  /** 先发 EOF 优雅收尾，超时强杀，最后清理本进程登记的全部会话文件。 */
  async function close() {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
    try {
      if (!(await wait_for_exit(EOF_GRACE_MS))) {
        await force_exit();
        if (!(await wait_for_exit(FORCE_GRACE_MS)))
          throw create_provider_error("Antigravity CLI did not exit");
      }
    } finally {
      // 即使退出超时也尝试回收。单项失败不阻断同会话其余路径，未清净的 UUID 留待下一次 close 重试。
      await in_batches([...sessions], async (id) => {
        let ok = true;
        const remove = async (target: string, recursive = false) => {
          try {
            await fs.remove_async(target, { recursive, force: true });
          } catch (error) {
            ok = false;
            report(error);
          }
        };
        for (const suffix of DB_SUFFIXES)
          await remove(path.join(data, "conversations", id + suffix));
        await remove(path.join(data, "brain", id), true);
        await remove(path.join(data, "annotations", id + ".pbtxt"));
        if (ok) sessions.delete(id);
      });
    }
  }
  return {
    child,
    cwd,
    exited,
    get should_rotate() {
      return sessions.size >= SHARED_MAX_SESSIONS; // 只按待回收的会话文件轮换共享进程。
    },
    track_session(id) {
      if (UUID.test(id)) sessions.add(id);
    },
    close: () => {
      if (closing) return closing;
      let failed = false;
      const run = close()
        .catch((error) => {
          failed = true;
          throw error;
        })
        .finally(() => {
          if (failed || sessions.size > 0) closing = undefined;
        });
      closing = run;
      return run;
    },
  };
}
