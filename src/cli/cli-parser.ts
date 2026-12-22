import path from "node:path";
import { parseArgs } from "node:util";
import {
  ALL_LANGUAGE_CODE,
  normalize_source_language_code,
  normalize_target_language_code,
  type ConfiguredSourceLanguageCode,
  type TargetLanguageCode,
} from "../domain/language";

/** 启动前固定所有路径，后续工程与事件共用同一组绝对路径。 */
export interface CLICommandOptions {
  inputPath: string;
  outputDir: string;
  sourceLanguage: ConfiguredSourceLanguageCode;
  targetLanguage: TargetLanguageCode;
  configPath: string | null;
}

type CLIParseResult =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "command"; command: CLICommandOptions };

/** 入口只对用法错误返回退出码 `2`。 */
export class CLIUsageError extends Error {}

const TRANSLATE_OPTIONS = {
  "target-language": { type: "string", short: "t" },
  "source-language": { type: "string", short: "s", default: ALL_LANGUAGE_CODE },
  output: { type: "string", short: "o" },
  config: { type: "string", short: "c" },
  help: { type: "boolean", short: "h" },
} as const;

/** `--` 后的参数全部按文件名处理，保留等号和前导短横线。 */
function parse_translate_args(args: string[]) {
  const end = args.indexOf("--");
  // Node 将短选项后紧跟的等号视为值的一部分。统一 `-c=file` 与 `--config=file`。
  const normalized = args.map((arg, index) => {
    if ((end >= 0 && index >= end) || arg[2] !== "=" || !arg.startsWith("-")) return arg;
    const option = Object.entries(TRANSLATE_OPTIONS).find(([, opt]) => opt.short === arg[1]);
    return option ? "--" + option[0] + arg.slice(2) : arg;
  });
  try {
    return parseArgs({ args: normalized, options: TRANSLATE_OPTIONS, allowPositionals: true });
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    throw new CLIUsageError(cause.message, { cause });
  }
}

/** 只接受一次翻译所需的单个来源和语言设置。 */
export function parse_cli_args([command, ...args]: readonly string[]): CLIParseResult {
  if (command === undefined || command === "--help" || command === "-h") return { kind: "help" };
  if (command === "--version" || command === "-v") return { kind: "version" };
  if (command !== "translate") throw new CLIUsageError(`Unknown command: ${command}`);
  const { values, positionals } = parse_translate_args(args);
  if (values.help) return { kind: "help" };
  const [input] = positionals;
  if (positionals.length !== 1 || !input?.trim())
    throw new CLIUsageError("Expected one input file or directory.");
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === "string" && !value.trim())
      throw new CLIUsageError(`Missing value for --${name}`);
  }
  const sourceLanguage = normalize_source_language_code(values["source-language"]);
  const targetLanguage = normalize_target_language_code(values["target-language"] ?? "");
  if (sourceLanguage === null) throw new CLIUsageError("Unsupported --source-language.");
  if (targetLanguage === null) throw new CLIUsageError("Missing or unsupported --target-language.");
  const inputPath = path.resolve(input);
  return {
    kind: "command",
    command: {
      inputPath,
      outputDir:
        values.output === undefined ? path.dirname(inputPath) : path.resolve(values.output),
      configPath: values.config === undefined ? null : path.resolve(values.config),
      sourceLanguage,
      targetLanguage,
    },
  };
}
