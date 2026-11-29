import process from "node:process";
import { execFileSync } from "node:child_process";
import { styleText } from "node:util";

import wrapAnsi from "wrap-ansi";

import { format_log_readable_text, type LogContent, type LogLevel } from "../../shared/log";
import type { LogError } from "../../shared/error";

const CONSOLE_LEVEL_COLUMN_WIDTH = 7;
const CONSOLE_TIME_COLUMN_WIDTH = 10;
const CONSOLE_COLUMN_GAP_WIDTH = 2;
const DEFAULT_CONSOLE_COLUMNS = 100;
const CONSOLE_COLUMNS_CACHE_TTL_MS = 1000;
const ANSI_SEQUENCE_PREFIX = "\x1b[";
const CONSOLE_MESSAGE_TOKEN_PATTERN =
  /\b(?:https?|wss?):\/\/[^\s"'<>]+|"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'|\bv\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?\b|\b(?:true|false|True|False|null|None|undefined|def|class|return|yield|try|except|for|while|if|else|elif|in|from|import|async|await|const|let|var|function)\b|\b\d+(?:\.\d+)?\b|->|=>|[=:]/g;
// 日志文件和管道也必须保留控制台颜色，不能依赖 TTY 检测。
const style = (format: Parameters<typeof styleText>[0]) => (text: string) =>
  styleText(format, text, { validateStream: false });
const CONSOLE_LEVEL_FORMATTERS: Record<LogLevel, (text: string) => string> = {
  debug: style("gray"),
  info: style("cyan"),
  warning: style("yellow"),
  error: style("red"),
  fatal: style(["red", "bold"]),
};

interface ConsoleLogFormatOptions {
  columns?: number;
  group_end?: boolean;
}

interface ConsoleLogPayload {
  level: LogLevel;
  content: LogContent;
  error?: LogError;
}

interface ConsoleColumnsCache {
  expires_at: number;
  value: number | null;
}

let console_columns_cache: ConsoleColumnsCache | null = null;

/**
 * 控制台输出是给人看的诊断视图，独立于文件日志的结构化 JSON
 */
export function format_console_log(
  payload: ConsoleLogPayload,
  created_at: Date,
  options: ConsoleLogFormatOptions = {},
): string {
  const time_text = format_console_time_key(created_at);
  const level_text = payload.level.toUpperCase().padEnd(CONSOLE_LEVEL_COLUMN_WIDTH, " ");
  const prefix = build_console_prefix(time_text, payload.level, level_text);
  const message = format_log_readable_text(payload).trimEnd();
  const message_text = format_console_message_lines(message, resolve_console_columns(options));
  return `${prefix}${message_text}${options.group_end === false ? "\n" : "\n\n"}`;
}

function format_console_time_key(date: Date): string {
  const hours = date.getHours().toString().padStart(2, "0");
  const minutes = date.getMinutes().toString().padStart(2, "0");
  const seconds = date.getSeconds().toString().padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}

/** 已有 ANSI 样式的消息保持原样，普通消息才按词元着色。 */
function highlight_console_message(message: string): string {
  if (message.includes(ANSI_SEQUENCE_PREFIX)) {
    return message;
  }
  return message.replace(CONSOLE_MESSAGE_TOKEN_PATTERN, (token) => {
    return resolve_console_message_token_formatter(token)(token);
  });
}

/** 折行先扣除日志前缀宽度，续行与正文起点对齐。 */
function format_console_message_lines(message: string, columns: number | null): string {
  const indent_width = resolve_console_message_indent_width();
  const indent = " ".repeat(indent_width);
  const resolved_columns = columns ?? DEFAULT_CONSOLE_COLUMNS;
  const needs_highlight = !message.includes(ANSI_SEQUENCE_PREFIX);
  let formatted_message: string;
  if (resolved_columns <= indent_width + 8) {
    formatted_message = indent_console_message_lines(message, indent);
  } else {
    formatted_message = indent_console_message_lines(
      wrapAnsi(message, resolved_columns - indent_width, {
        hard: true,
        trim: false,
        wordWrap: true,
      }),
      indent,
    );
  }
  return needs_highlight ? highlight_console_message(formatted_message) : formatted_message;
}

function indent_console_message_lines(message: string, indent: string): string {
  return message.replaceAll("\n", `\n${indent}`);
}

function resolve_console_message_indent_width(): number {
  return (
    CONSOLE_TIME_COLUMN_WIDTH +
    CONSOLE_COLUMN_GAP_WIDTH +
    CONSOLE_LEVEL_COLUMN_WIDTH +
    CONSOLE_COLUMN_GAP_WIDTH
  );
}

/** 显式配置优先，其次读取终端、环境变量和宿主探测结果。 */
function resolve_console_columns(options: ConsoleLogFormatOptions): number | null {
  const columns =
    options.columns ?? process.stdout.columns ?? read_env_columns() ?? read_host_console_columns();
  if (typeof columns !== "number" || !Number.isFinite(columns) || columns <= 0) {
    return null;
  }
  return Math.floor(columns);
}

function read_env_columns(): number | undefined {
  const columns = Number(process.env["LINGUAGACHA_CONSOLE_COLUMNS"] ?? process.env["COLUMNS"]);
  return Number.isFinite(columns) && columns > 0 ? columns : undefined;
}

/** 短期缓存宿主探测结果，避免每条日志都启动子进程。 */
function read_host_console_columns(): number | null {
  const now = Date.now();
  if (console_columns_cache !== null && console_columns_cache.expires_at > now) {
    return console_columns_cache.value;
  }

  const value =
    process.platform === "win32" ? read_windows_console_columns() : read_posix_console_columns();
  console_columns_cache = {
    expires_at: now + CONSOLE_COLUMNS_CACHE_TTL_MS,
    value,
  };
  return value;
}

/** 终端不可访问时返回缺省值，日志格式化继续使用保守宽度。 */
function read_windows_console_columns(): number | null {
  try {
    const output = execFileSync("cmd.exe", ["/d", "/c", "mode con"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 500,
    });
    const match = output.match(/Columns:\s*(\d+)/iu);
    return match === null ? null : Number(match[1]);
  } catch {
    return null;
  }
}

/** 终端能力查询失败时交由调用方选择缺省宽度。 */
function read_posix_console_columns(): number | null {
  try {
    const output = execFileSync("tput", ["cols"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 500,
    });
    const columns = Number(output.trim());
    return Number.isFinite(columns) && columns > 0 ? columns : null;
  } catch {
    return null;
  }
}

const CONSOLE_TIME_FORMATTER = style(["dim", "cyan"]);
const CONSOLE_TOKEN_FORMATTERS = {
  link: style("blueBright"),
  boolean_true: style(["green", "italic"]),
  boolean_false: style(["red", "italic"]),
  nullish: style(["magenta", "italic"]),
  operator: style("magenta"),
  string: style("green"),
  number: style("blueBright"),
  keyword: style("cyan"),
};

function build_console_prefix(time_text: string, level: LogLevel, level_text: string): string {
  return `${CONSOLE_TIME_FORMATTER(`[${time_text}]`)}  ${CONSOLE_LEVEL_FORMATTERS[level](level_text)}  `;
}

function resolve_console_message_token_formatter(token: string): (text: string) => string {
  if (/^(?:https?|wss?):\/\//.test(token)) {
    return CONSOLE_TOKEN_FORMATTERS.link;
  }
  if (token === "true" || token === "True") {
    return CONSOLE_TOKEN_FORMATTERS.boolean_true;
  }
  if (token === "false" || token === "False") {
    return CONSOLE_TOKEN_FORMATTERS.boolean_false;
  }
  if (token === "null" || token === "None" || token === "undefined") {
    return CONSOLE_TOKEN_FORMATTERS.nullish;
  }
  if (token === "->" || token === "=>" || token === "=" || token === ":") {
    return CONSOLE_TOKEN_FORMATTERS.operator;
  }
  if (token.startsWith('"') || token.startsWith("'")) {
    return CONSOLE_TOKEN_FORMATTERS.string;
  }
  if (/^(?:\d|v\d)/.test(token)) {
    return CONSOLE_TOKEN_FORMATTERS.number;
  }
  return CONSOLE_TOKEN_FORMATTERS.keyword;
}
