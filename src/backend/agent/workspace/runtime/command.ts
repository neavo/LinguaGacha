import { spawn } from "node:child_process";

const STDERR_TAIL_CHARS = 2000; // 捕获模式没有独立日志，失败时附上末尾诊断。

/** 入队前复制并校验参数，数组空位也参与校验，后续调用方修改不影响已受理的调用。 */
export function command_arguments(
  args: readonly string[],
  name: string,
  options?: Readonly<{ rejectBlank?: boolean }>,
): string[] {
  if (!Array.isArray(args)) throw new TypeError(`${name} arguments must be an array.`);
  const argv = [...args];
  if (argv.some((value) => typeof value !== "string" || value.includes("\0")))
    throw new TypeError(`${name} arguments must be strings without NUL.`);
  if (options?.rejectBlank && argv.some((value) => !value.trim()))
    throw new TypeError(`${name} arguments must be non-empty strings.`);
  return argv;
}

/** 同一根进程内的调用共用队尾，避免并发写入共享工程。失败只恢复后续调度，原调用者仍收到原异常。 */
export function create_command_queue(): (action: () => Promise<void>) => Promise<void> {
  let pending: Promise<unknown> = Promise.resolve();
  return (action) => {
    const result = pending.then(action);
    pending = result.catch(() => undefined);
    return result;
  };
}

/** 不经 shell 启动外部程序；默认输出继承当前工具日志，开启 `capture` 时返回 UTF-8 文本。 */
export function run_command(
  name: string,
  executable: string,
  args: readonly string[],
  options: Readonly<{ cwd: string; env?: NodeJS.ProcessEnv; capture?: boolean }>,
): Promise<void | Readonly<{ stdout: string; stderr: string }>> {
  const capture = options.capture === true; // 开启捕获时经管道收集文本，否则直接继承工具日志句柄。
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      detached: false,
      stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
    });
    const stdout_chunks: Buffer[] = []; // 仅 capture 模式使用，按分块暂存避免多字节 UTF-8 截断。
    const stderr_chunks: Buffer[] = [];
    if (capture) {
      child.stdout?.on("data", (chunk: Buffer) => stdout_chunks.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr_chunks.push(chunk));
    }
    let failure: unknown; // 启动失败之后仍会触发 close，统一在 close 中结算。
    child.once("error", (cause) => {
      failure = new Error(`${name} could not start.`, { cause });
    });
    child.once("close", (exitCode, signal) => {
      if (failure) {
        reject(failure);
        return;
      }
      const stderr = capture ? Buffer.concat(stderr_chunks).toString("utf8") : "";
      if (exitCode !== 0) {
        const detail = capture ? stderr.trim().slice(-STDERR_TAIL_CHARS) : "See stderr log.";
        reject(
          new Error(
            `${name} failed (exitCode=${exitCode}, signal=${signal}).${detail ? "\n" + detail : ""}`,
          ),
        );
      } else if (capture) {
        resolve({ stdout: Buffer.concat(stdout_chunks).toString("utf8"), stderr });
      } else resolve();
    });
  });
}
