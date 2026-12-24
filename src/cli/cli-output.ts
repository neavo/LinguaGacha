import type { Writable } from "node:stream";
import { format_agent_translation_request } from "../shared/agent-input-steps";
import { create_text_resolver } from "../shared/i18n";

const CLI_WIKI_URL_ZH = "https://github.com/neavo/LinguaGacha/wiki/CLIMode";
const CLI_WIKI_URL_EN = "https://github.com/neavo/LinguaGacha/wiki/CLIModeEN";

/** 复用实际翻译指令，仅为帮助页缩进非空行。 */
function translate_example(locale: "zh-CN" | "en-US"): string {
  const { text } = format_agent_translation_request(create_text_resolver(locale), ["<path>"]);
  return text.replace(/^(.+)/gmu, "  $1");
}

/** 全局帮助和子命令帮助共用同一份无人值守用法说明。 */
export function build_cli_help(): string {
  const executable =
    process.platform === "win32"
      ? "cli.exe"
      : process.platform === "darwin"
        ? "LinguaGacha --cli"
        : "./LinguaGacha.AppImage --cli";
  return `无人值守 | Unattended CLI

translate - 翻译文件或目录 | Translate a file or directory:
  ${executable} translate -i <path> -t <code> [-o <dir>] [-c <file>]

  -i, --input            必填，指定一个文件或目录
                         Required. Specify one file or directory.
  -t, --target-language  必填，目标语言，不能为 ALL
                         Required. Target language other than ALL.
  -o, --output           输出目录，默认使用输入所在目录
                         Output directory. Defaults to the input's parent.
  -c, --config           只读配置文件，默认使用 userdata/config.json
                         Read-only settings file. Defaults to userdata/config.json.

  示例 | Examples:
    ${executable} translate -i ./manga -t ZH
    ${executable} translate -i ./game -t EN -o ./out -c ./config.json

run - 按提示词执行任务 | Run with a custom prompt:
  ${executable} run -p <text> -t <code> [-o <dir>] [-c <file>]

  -p, --prompt           必填，直接传入提示词文本
                         Required. Pass the prompt as text.
  -t, --target-language  必填，目标语言，不能为 ALL
                         Required. Target language other than ALL.
  -o, --output           输出目录，默认使用当前目录
                         Output directory. Defaults to the current directory.
  -c, --config           只读配置文件，默认使用 userdata/config.json
                         Read-only settings file. Defaults to userdata/config.json.

  示例 | Examples:
    ${executable} run -p "列出可用的翻译步骤" -t ZH

全局选项 | Global options:
  -h, --help             查看帮助 | Show help
  -v, --version          查看版本 | Show version

translate 启动提示词 | Default translate startup prompt:

  [ZH]
${translate_example("zh-CN")}

  [EN]
${translate_example("en-US")}

文档 | Docs:
  ZH: ${CLI_WIKI_URL_ZH}
  EN: ${CLI_WIKI_URL_EN}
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
