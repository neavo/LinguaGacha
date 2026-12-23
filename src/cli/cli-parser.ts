import path from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { normalize_target_language_code, type TargetLanguageCode } from "../domain/language";

/** 入口一次性解析绝对路径。任务和事件共用同一份参数，提示词保留命令行原文。 */
export type CLICommandOptions = Readonly<
  {
    outputDir: string;
    targetLanguage: TargetLanguageCode;
    configPath: string | null;
  } & ({ command: "translate"; inputPath: string } | { command: "run"; prompt: string })
>;

type CLIParseResult = CLICommandOptions | { command: "help" } | { command: "version" };

/** 入口只对用法错误返回退出码 `2`。 */
export class CLIUsageError extends Error {}

const COMMON_OPTIONS = {
  "target-language": { type: "string", short: "t" },
  output: { type: "string", short: "o" },
  config: { type: "string", short: "c" },
  help: { type: "boolean", short: "h" },
} as const;

// 让 `parseArgs` 按子命令拒绝不适用的选项和位置参数。
const OPTIONS = {
  translate: { ...COMMON_OPTIONS, input: { type: "string", short: "i" } },
  run: { ...COMMON_OPTIONS, prompt: { type: "string", short: "p" } },
} as const;

/** Node 把短选项后的等号计入值。先将 `-p=...` 等写法转成长选项，保留值内的等号和短横线。 */
function parse_options<T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  const normalized = args.map((arg) => {
    if (arg[2] !== "=" || !arg.startsWith("-")) return arg;
    const option = Object.entries(options).find(([, opt]) => opt.short === arg[1]);
    return option ? "--" + option[0] + arg.slice(2) : arg;
  });
  try {
    return parseArgs({ args: normalized, options }).values;
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    throw new CLIUsageError(cause.message, { cause });
  }
}

/** 帮助和版本无需任务参数。其余调用必须指定目标语言和对应的输入。 */
export function parse_cli_args([command, ...args]: readonly string[]): CLIParseResult {
  if (command === undefined || command === "--help" || command === "-h") return { command: "help" };
  if (command === "--version" || command === "-v") return { command: "version" };
  if (command !== "translate" && command !== "run")
    throw new CLIUsageError(`Unknown command: ${command}`);

  const values =
    command === "translate"
      ? parse_options(args, OPTIONS.translate)
      : parse_options(args, OPTIONS.run);
  if (values.help) return { command: "help" };
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === "string" && !value.trim())
      throw new CLIUsageError(`Missing value for --${name}`);
  }
  const targetLanguage = normalize_target_language_code(values["target-language"] ?? "");
  if (targetLanguage === null) throw new CLIUsageError("Missing or unsupported --target-language.");
  const common = { targetLanguage, configPath: values.config ? path.resolve(values.config) : null };
  const output = values.output ? path.resolve(values.output) : undefined;

  if ("input" in values && values.input) {
    const inputPath = path.resolve(values.input);
    return {
      ...common,
      command: "translate",
      inputPath,
      outputDir: output ?? path.dirname(inputPath),
    };
  }
  if ("prompt" in values && values.prompt) {
    return { ...common, command: "run", prompt: values.prompt, outputDir: output ?? process.cwd() };
  }
  throw new CLIUsageError(command === "translate" ? "Missing --input." : "Missing --prompt.");
}
