import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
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
const ISOLATED_ROOT_NAME = "isolated"; // 独占进程目录的统一父目录名
const ISOLATED_DIR_PREFIX = "proc-"; // 独占进程临时目录前缀，用于跨开机孤儿回收
const MCP_TOOL_TIMEOUT_SECONDS = -1; // 由产品工具控制执行期限，避免 `agy` 在 180 秒先行终止调用。
const ACL_TIMEOUT_MS = 10_000; // 不让权限配置无限期阻塞进程启动。
const OWNER_FILE_MODE = 0o600; // POSIX 下仅当前用户可读写的凭据配置权限
export const ACP_MCP_BRIDGE_NAME = "linguagacha"; // 暴露给 ACP 进程的 MCP 服务名与自定义 Agent 名
// 自定义空工具 Agent 声明，阻止 agy 注入内置文件/终端工具。
const AGENT_DECLARATION = [
  "---",
  `name: ${ACP_MCP_BRIDGE_NAME}`,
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

/** 独占进程写入自身 `mcp_config.json` 所需的回环地址与鉴权凭据。 */
export type AcpMcpServerConfig = Readonly<{
  url: string;
  authorization: string;
}>;

/** 按固定并发度分批执行清理任务，避免一次性打开过多文件句柄。 */
async function in_batches<T>(entries: readonly T[], run: (entry: T) => Promise<void>) {
  for (let i = 0; i < entries.length; i += CLEANUP_CONCURRENCY)
    await Promise.all(entries.slice(i, i + CLEANUP_CONCURRENCY).map(run));
}

/** 返回 agy 会话数据的隔离根目录。 */
function data_dir(root: string) {
  return path.join(root, "gemini", "antigravity-cli");
}

/** Windows 忽略 POSIX mode。写入令牌前去除父目录继承的授权，只允许所有者访问及继承。 */
async function restrict_windows_directory(dir: string) {
  const system_root = process.env["SystemRoot"] ?? process.env["SYSTEMROOT"];
  if (!system_root) throw create_provider_error("Cannot locate Windows system directory");
  const icacls = path.join(system_root, "System32", "icacls.exe");
  // S-1-3-4 是与系统语言无关的 OWNER RIGHTS，OI 和 CI 覆盖新文件和子目录。
  await promisify(execFile)(icacls, [dir, "/inheritance:r", "/grant:r", "*S-1-3-4:(OI)(CI)F"], {
    windowsHide: true,
    timeout: ACL_TIMEOUT_MS,
  });
}

/** 空工作目录阻止 `agy` 继承项目指令。带凭据的配置只在独占进程目录中存在。 */
async function prepare_process_layout(dir: string, mcp?: AcpMcpServerConfig): Promise<void> {
  const marker = path.join(dir, "cwd", ".git");
  if (!fs.exists(marker)) await fs.write_file(marker, "");

  const config = path.join(dir, "gemini", "config");
  const agent = path.join(config, "agents", ACP_MCP_BRIDGE_NAME, "agent.md");
  if (!fs.exists(agent) || fs.read_text_file(agent) !== AGENT_DECLARATION)
    fs.write_file_atomic(agent, AGENT_DECLARATION);
  if (!mcp) return;

  const server = {
    url: mcp.url,
    headers: { Authorization: mcp.authorization },
    timeoutSeconds: MCP_TOOL_TIMEOUT_SECONDS,
  };
  // `agy` 运行中仍会重读此文件，必须保留到进程退出。
  await fs.write_file(
    path.join(config, "mcp_config.json"),
    JSON.stringify({ mcpServers: { [ACP_MCP_BRIDGE_NAME]: server } }),
    { mode: OWNER_FILE_MODE },
  );
}

/** 每个 Backend 首次使用 ACP 时准备共享目录，并按跨开机保守边界清理孤儿轨迹。 */
export async function prepare_acp_dir(root: string): Promise<void> {
  await prepare_process_layout(root);

  // 活会话可能空闲超过一天，只清理本次开机前已存在的旧条目。
  const cutoff = Date.now() - Math.max(ORPHAN_SESSION_TTL_MS, os.uptime() * 1000);
  /** 仅清理识别出的本应用条目，其他实例可能同时执行回收。 */
  async function sweep(
    directory: string,
    matches: (entry: ReturnType<typeof fs.read_dirents>[number]) => boolean,
  ) {
    const entries = await fs.read_dirents_async(directory).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; // 首次启动尚未创建对应目录。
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
  await sweep(
    path.join(root, ISOLATED_ROOT_NAME),
    (entry) => entry.isDirectory() && entry.name.startsWith(ISOLATED_DIR_PREFIX),
  );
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
  track_session: (id: string) => void; // 登记共享进程创建的会话 UUID 供退出回收
  close: () => Promise<void>; // 优雅关闭子进程并回收对应目录或会话文件
};

/** 使用当前 PATH 启动，找不到可执行文件时才尝试桌面环境的标准安装位置。 */
async function spawn_acp(dir: string, cwd: string, proxy: string) {
  const windows = process.platform === "win32";
  const local = "127.0.0.1,localhost,::1";
  const args = [
    "acp",
    "--include-default-customizations=false",
    "--gemini-dir",
    path.join(dir, "gemini"),
    "--agent",
    ACP_MCP_BRIDGE_NAME,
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
  // 进程组必须在启动时建立，关闭时才能一并终止 POSIX 后代。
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
  try {
    return await spawn_once(windows ? "agy.exe" : "agy");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const fallback = fallback_agy_binaries().find((candidate) => fs.exists(candidate));
  if (fallback) {
    try {
      return await spawn_once(fallback);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw create_provider_error("Antigravity CLI (agy) was not found.", undefined, {
    reason: "acp_binary_not_found",
    retryable: false,
  });
}

/** 共享进程复用应用根目录并逐会话清理；带 MCP 配置的独占进程排他建目录并在退出时整目录清理。 */
export async function start_acp_process(
  root: string,
  proxy: string,
  report: (error: unknown) => void,
  mcp?: AcpMcpServerConfig,
): Promise<AcpProcess> {
  let dir = root;
  if (mcp) {
    const parent = path.join(root, ISOLATED_ROOT_NAME);
    await fs.make_dir_async(parent);
    // mkdtemp 排他分配私有目录。只取末段，避免把 Windows 原生长路径前缀传给外部 CLI。
    const created = await fs.make_temp_dir(path.join(parent, ISOLATED_DIR_PREFIX));
    dir = path.join(parent, path.basename(created));
  }

  let handle: Awaited<ReturnType<typeof spawn_acp>>;
  const cwd = path.join(dir, "cwd");
  try {
    if (mcp) {
      if (process.platform === "win32") await restrict_windows_directory(dir);
      await prepare_process_layout(dir, mcp);
    }
    handle = await spawn_acp(dir, cwd, proxy);
  } catch (error) {
    if (mcp) await fs.remove_async(dir, { recursive: true, force: true }).catch(report);
    throw error;
  }

  const { child, exited } = handle;
  const data = data_dir(dir);
  const windows = process.platform === "win32";
  const sessions = new Set<string>(); // 只登记本共享进程创建且尚未回收的会话。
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

  /** 先发 EOF 优雅收尾，超时强杀，最后回收独占目录或共享进程登记的会话文件。 */
  async function close() {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
    if (!(await wait_for_exit(EOF_GRACE_MS))) {
      await force_exit();
      if (!(await wait_for_exit(FORCE_GRACE_MS)))
        throw create_provider_error("Antigravity CLI did not exit");
    }
    // 只有确认进程退出后才能删目录。共享目录按已登记的会话身份分别回收。
    if (mcp) return fs.remove_async(dir, { recursive: true, force: true });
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
      for (const suffix of DB_SUFFIXES) await remove(path.join(data, "conversations", id + suffix));
      await remove(path.join(data, "brain", id), true);
      await remove(path.join(data, "annotations", id + ".pbtxt"));
      if (ok) sessions.delete(id);
    });
  }

  return {
    child,
    cwd,
    exited,
    /** 到达登记上限后，共享进程在当前租约归还时轮换。 */
    get should_rotate() {
      return sessions.size >= SHARED_MAX_SESSIONS;
    },
    /** 共享目录中的清理路径只能由有效会话 UUID 生成。 */
    track_session(id) {
      if (!mcp && UUID.test(id)) sessions.add(id);
    },
    /** 并发释放共用一次关闭，未清理成功的资源留给下一次关闭。 */
    close() {
      closing ??= close().then(
        () => {
          if (sessions.size > 0) closing = undefined;
        },
        (error: unknown) => {
          closing = undefined;
          throw error;
        },
      );
      return closing;
    },
  };
}
