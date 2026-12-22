import type { Writable } from "node:stream";

/** 全局帮助和子命令帮助共用唯一的翻译用法。 */
export function build_cli_help(): string {
  const executable =
    process.platform === "win32"
      ? "cli.exe"
      : process.platform === "darwin"
        ? "LinguaGacha --cli"
        : "./LinguaGacha.AppImage --cli";
  return `无人值守翻译 | Unattended translation

  ${executable} translate <input> -t <code> [-s <code>] [-o <dir>] [-c <file>]

  <input>                单个文件或目录 | One file or directory
  -t, --target-language  必填，目标语言不能为 ALL | Required target language, except ALL
  -s, --source-language  源语言，默认 ALL | Source language, default ALL
  -o, --output           交付父目录，默认为输入所在目录 | Output directory, defaults to the input's parent
  -c, --config           只读配置，默认 userdata/config.json | Read-only settings, default userdata/config.json
  -h, --help             查看帮助 | Show help
  -v, --version          查看版本 | Show version

  ${executable} translate ./manga -t ZH
  ${executable} translate ./game -s JA -t EN -o ./out -c ./config.json

游戏目录可能被改写，请先备份。 | Back up game directories before running. They may be modified.
执行过程以 JSONL 写入 stdout。成功时在 finished 中读取译文路径 outputs 和术语表路径 glossary。
Read JSONL events from stdout. On success, finished lists outputs and the glossary JSON path.
`;
}

/** 结束每一行，方便调用方实时读取 JSONL。 */
export function write_stdout(message: string): void {
  process.stdout.write(message.endsWith("\n") ? message : message + "\n");
}

/** 启动错误、用法和备份提醒独立于任务事件流。 */
export function write_stderr(message: string): void {
  process.stderr.write(message.endsWith("\n") ? message : message + "\n");
}

/** 产品入口会主动退出进程。管道尚有缓冲时，用最后一次写入回调等待前面的事件排完。 */
export async function flush_cli_output(stream: Writable): Promise<void> {
  if (stream.writableLength === 0) return;
  await new Promise<void>((resolve, reject) =>
    stream.write("", (error) => (error ? reject(error) : resolve())),
  );
}
