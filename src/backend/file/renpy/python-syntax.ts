import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setImmediate } from "node:timers/promises";
import type { Node, Parser, Tree } from "web-tree-sitter";
import { decode_python, PythonDecodeError, type PythonLiteral } from "./python";
import { python_children, python_name } from "./python-tree";
import { read_speaker, type PythonSpeaker } from "./speaker";

export type PythonMode = "eval" | "exec" | "hide";
export type PythonInput = Readonly<{ source: string; mode: PythonMode }>;
export type PythonArgument =
  | Readonly<{ kind: "positional"; index: number }>
  | Readonly<{ kind: "keyword"; name: string }>;
export type PythonDiagnostic = Readonly<{ start: number; end: number; reason: string }>;
/** 仅表示源码分析失败，业务层补充来源并决定终止或保留原稿。 */
export class PythonSyntaxError extends Error {
  /** 保留源码范围，供成员诊断映射原始位置。 */
  constructor(public readonly diagnostic: PythonDiagnostic) {
    super(`${diagnostic.reason} at ${diagnostic.start}`);
  }
}
export type PythonConstant = Readonly<{
  start: number;
  end: number;
  value: string;
  call: string;
  argument: PythonArgument | undefined;
  assignment: string; // 直接赋值或复合赋值的左侧目标名，供独立语言包归类上下文。
  percent_format: boolean; // 位于 `%` 二元运算左侧，运行时先格式化再消费，标准字符串表不会原样命中。
  whole: boolean;
  dynamic: boolean; // 字面量与参数或整个表达式之间隔着 `%` 左操作数以外的运算，值只是运行时文本的片段。
}>;
export type PythonSpan = Readonly<{ start: number; end: number }>; // 扣除临时包装后的源码 UTF-16 区间。
export type PythonAssignment = Readonly<{
  target: string;
  root: boolean;
  operation: string;
  value: PythonValue;
  start: number;
  end: number;
}>;
export type PythonValue = string | number | boolean | null | readonly PythonValue[] | undefined;
export type PythonFacts = Readonly<{
  constants: readonly PythonConstant[];
  formatted: readonly PythonSpan[]; // 完整 f-string 或含 f-string 的隐式拼接，其中嵌套的字符串不进入 `constants`。
  assignments: readonly PythonAssignment[];
  references: readonly string[];
  diagnostics: readonly PythonDiagnostic[];
  expression: Readonly<{ value: PythonValue; start: number; end: number }> | undefined;
  speaker: PythonSpeaker; // 与普通事实来自同一棵语法树，避免为姓名再次解析。
}>;
const PARSE_SLICE_MS = 8;
const WALK_SLICE_NODES = 512;
let backend_parsers_directory: string | undefined;
let language:
  | Promise<{
      module: typeof import("web-tree-sitter");
      language: import("web-tree-sitter").Language;
    }>
  | undefined;
/** 宿主和准备线程显式注入同一 Backend 解析器目录。 */
export function configure_python_parser(directory: string): void {
  backend_parsers_directory = directory;
  language = undefined;
}
/** 按宿主注入目录用标准包解析加载 JS 与 WASM。 */
async function load_language() {
  language ??= (async () => {
    assert(backend_parsers_directory, "Backend parser directory is required");
    const require = createRequire(path.join(backend_parsers_directory, "package.json"));
    let wasm = path.join(
      backend_parsers_directory,
      "node_modules/tree-sitter-python/tree-sitter-python.wasm",
    );
    try {
      wasm = require.resolve("tree-sitter-python/tree-sitter-python.wasm");
      const module: typeof import("web-tree-sitter") = await import(
        /* @vite-ignore */ pathToFileURL(require.resolve("web-tree-sitter")).href
      );
      await module.Parser.init({
        locateFile: () => require.resolve("web-tree-sitter/web-tree-sitter.wasm"),
      });
      return { module, language: await module.Language.load(wasm) };
    } catch (cause) {
      throw new Error("Cannot load Python parser resources: " + wasm, { cause });
    }
  })();
  return language;
}
/** CST 提供字面量边界，字符串解码由 `python.ts` 负责。 */
function token(node: Node): PythonLiteral {
  const start = node.namedChildren.find((child) => child.type === "string_start");
  const end = node.namedChildren.find((child) => child.type === "string_end");
  assert(start && end, "Incomplete Python string");
  if (!/['"]/u.test(start.text)) throw new PythonDecodeError("Unsupported Python repr expression");
  const prefix = /^[a-z]*/iu.exec(start.text)![0];
  return {
    prefix,
    body: node.text.slice(start.text.length, -end.text.length),
  };
}
/** f-string 在运行时求值插值，隐式拼接只要含一段 f-string 就整体按源码处理。 */
function formatted(node: Node): boolean {
  return node.type === "string"
    ? /f/iu.test(node.firstNamedChild!.text) // `string_start` 只含前缀和引号。
    : node.namedChildren.some((child) => child.type === "string" && formatted(child));
}
/** 只读取已支持的字面量结构，未知表达式不求值。 */
export function python_value(node: Node | null, python2 = false, bytes = false): PythonValue {
  if (!node) return undefined;
  const children = python_children(node);
  if (["parenthesized_expression", "expression_statement"].includes(node.type))
    return python_value(children[0] ?? null, python2, bytes);
  if (node.type === "string") {
    const literal = token(node);
    if (bytes && /^b$/iu.test(literal.prefix)) literal.prefix = "";
    return decode_python(literal, python2);
  }
  if (node.type === "concatenated_string") {
    const values = children.map((child) => python_value(child, python2, bytes));
    return values.every((value) => typeof value === "string") ? values.join("") : undefined;
  }
  if (["list", "tuple"].includes(node.type))
    return children.map((child) => python_value(child, python2, bytes));
  if (node.type === "integer" && /^\d+$/u.test(node.text)) return Number(node.text);
  if (node.type === "true") return true;
  if (node.type === "false") return false;
  if (node.type === "none") return null;
  return undefined;
}
export type PythonView = { root: Node; nodes: readonly Node[]; offset: number };
/** 调用方持有会话，树和游标只活到消费回调结束。 */
export class PythonSession {
  private cache_hits = 0; // 连续命中也须让出事件循环，避免取消被缓存路径饿死。
  private readonly facts = new Map<string, PythonFacts>(); // 仅保留当前成员的成功分析，成员边界和释放时清空。
  /** 接管已配置语言的 `Parser`，释放责任归当前会话。 */
  private constructor(private readonly parser: Parser) {}
  /** 每个会话独占 `Parser`，语言资源在线程内复用。 */
  public static async create(): Promise<PythonSession> {
    const loaded = await load_language();
    const parser = new loaded.module.Parser();
    parser.setLanguage(loaded.language);
    return new PythonSession(parser);
  }
  /** 操作结束时释放 `Parser` 持有的 WASM 资源。 */
  public [Symbol.dispose](): void {
    this.facts.clear();
    this.parser.delete();
  }
  /** 成员处理完毕后释放纯值事实，`Parser` 留给同一操作的后续成员。 */
  public clear(): void {
    this.facts.clear();
  }
  /** 回调只在树存活期间消费 CST，所有退出路径都释放树并重置解析器。 */
  public async read<T>(
    input: PythonInput,
    consume: (view: PythonView) => T,
    signal?: AbortSignal,
  ): Promise<T> {
    // Ren'Py py_compile 接受缩进代码体。包装不属于用户控制流。
    const prefix =
      input.mode === "eval"
        ? "(\n"
        : /^[ \t]+\S/mu.test(
              input.source
                .split(/\r?\n/u)
                .find((line) => line.trim() && !line.trimStart().startsWith("#")) ?? "",
            )
          ? "if True:\n"
          : "";
    const source = prefix + input.source + (input.mode === "eval" ? "\n)" : "");
    let tree: Tree | null = null;
    try {
      do {
        await setImmediate();
        signal?.throwIfAborted();
        const deadline = performance.now() + PARSE_SLICE_MS;
        tree = this.parser.parse(source, null, {
          progressCallback: () => performance.now() >= deadline,
        });
      } while (!tree);
      const nodes: Node[] = [];
      const cursor = tree.walk();
      try {
        let more = true;
        while (more) {
          const node = cursor.currentNode;
          if (
            node.isError ||
            node.isMissing ||
            (node.type === "block" && python_children(node).length === 0)
          )
            throw new PythonSyntaxError({
              start: Math.max(0, Math.min(input.source.length, node.startIndex - prefix.length)),
              end: Math.max(0, Math.min(input.source.length, node.endIndex - prefix.length)),
              reason: "Invalid Python syntax",
            });
          nodes.push(node);
          if (nodes.length % WALK_SLICE_NODES === 0) {
            await setImmediate();
            signal?.throwIfAborted();
          }
          if (cursor.gotoFirstChild()) continue;
          while (!cursor.gotoNextSibling()) {
            if (!cursor.gotoParent()) {
              more = false;
              break;
            }
          }
        }
      } finally {
        cursor.delete();
      }
      const root =
        prefix === "if True:\n"
          ? tree.rootNode.namedChildren[0]!.childForFieldName("consequence")!
          : tree.rootNode;
      return consume({ root, nodes, offset: prefix.length });
    } finally {
      tree?.delete();
      this.parser.reset();
    }
  }
  /** 返回共享只读语法事实，范围扣除临时包装，常量采用调用方指定的解码条件。 */
  public async analyze(
    input: PythonInput,
    python2 = false,
    signal?: AbortSignal,
  ): Promise<PythonFacts> {
    signal?.throwIfAborted();
    const key = JSON.stringify([input.source, input.mode, python2]);
    const cached = this.facts.get(key);
    if (cached) {
      // 连续命中也须让取消事件进入，避免只执行微任务而阻塞宿主。
      if (++this.cache_hits % WALK_SLICE_NODES === 0) {
        await setImmediate();
        signal?.throwIfAborted();
      }
      return cached;
    }
    const result = await this.read(
      input,
      (view) => {
        const { root, nodes, offset } = view;
        const constants: PythonConstant[] = [],
          assignments: PythonAssignment[] = [],
          references: string[] = [],
          diagnostics: PythonDiagnostic[] = [],
          formatted_spans: PythonSpan[] = [];
        let expression_value: PythonFacts["expression"],
          formatted_end = -1; // 前序遍历中最近一段 f-string 的终点，其内部节点都在此之前。
        if (input.mode === "eval") {
          const wrapper = root.namedChildren[0]?.namedChildren[0];
          const expression = wrapper ? python_children(wrapper)[0] : undefined;
          if (expression) {
            let value: PythonValue;
            try {
              value = python_value(expression, python2);
            } catch (error) {
              if (!(error instanceof PythonDecodeError)) throw error;
            }
            expression_value = {
              value,
              start: expression.startIndex - offset,
              end: expression.endIndex - offset,
            };
          }
        }
        for (const node of nodes) {
          if (["identifier", "attribute"].includes(node.type)) references.push(python_name(node));
          if (["assignment", "augmented_assignment"].includes(node.type)) {
            const right = node.childForFieldName("right");
            let value: PythonValue;
            try {
              value = python_value(right, python2);
            } catch (error) {
              if (!(error instanceof PythonDecodeError)) throw error;
              value = undefined;
            }
            assignments.push({
              target: python_name(node.childForFieldName("left")),
              root:
                node.parent?.type === "expression_statement" && node.parent.parent?.id === root.id,
              operation:
                node.type === "assignment" ? "=" : (node.childForFieldName("operator")?.text ?? ""),
              value,
              start: (right?.startIndex ?? node.startIndex) - offset,
              end: (right?.endIndex ?? node.endIndex) - offset,
            });
          }
          if (
            !["string", "concatenated_string"].includes(node.type) ||
            node.startIndex < formatted_end ||
            node.parent?.type === "concatenated_string"
          )
            continue;
          if (formatted(node)) {
            formatted_spans.push({ start: node.startIndex - offset, end: node.endIndex - offset });
            formatted_end = node.endIndex;
            continue;
          }
          let value: PythonValue;
          try {
            value = python_value(node, python2);
          } catch (error) {
            if (!(error instanceof PythonDecodeError)) throw error;
            diagnostics.push({
              start: node.startIndex - offset,
              end: node.endIndex - offset,
              reason: error.message,
            });
            continue;
          }
          if (typeof value !== "string") continue;
          // 括号与二元运算链的顶端是字面量的用途位置。动态判断只看这段链，外层运算不影响完整参数。
          let expression = node,
            dynamic = false,
            percent_format = false;
          while (
            expression.parent?.type === "parenthesized_expression" ||
            expression.parent?.type === "binary_operator"
          ) {
            const parent = expression.parent;
            if (parent.type === "binary_operator") {
              const is_percent_left =
                parent.childForFieldName("operator")?.text === "%" &&
                parent.childForFieldName("left")?.id === expression.id;
              percent_format ||= is_percent_left;
              dynamic ||= !is_percent_left;
            }
            expression = parent;
          }
          const parent = expression.parent;
          const assignment =
            (parent?.type === "assignment" || parent?.type === "augmented_assignment") &&
            parent.childForFieldName("right")?.id === expression.id
              ? python_name(parent.childForFieldName("left"))
              : "";
          const keyword =
            parent?.type === "keyword_argument"
              ? (parent.childForFieldName("name")?.text ?? "")
              : "";
          const argument = keyword ? parent! : expression;
          const args = argument.parent;
          const call =
            args?.type === "argument_list"
              ? python_name(args.parent?.childForFieldName("function") ?? null)
              : "";
          constants.push({
            start: node.startIndex - offset,
            end: node.endIndex - offset,
            value,
            call,
            argument:
              args?.type !== "argument_list"
                ? undefined
                : keyword
                  ? { kind: "keyword", name: keyword }
                  : (() => {
                      const preceding = python_children(args).slice(
                        0,
                        python_children(args).findIndex((entry) => entry.id === argument.id),
                      );
                      if (preceding.some((entry) => entry.type === "list_splat")) return undefined;
                      return {
                        kind: "positional" as const,
                        index: preceding.filter(
                          (entry) => !["keyword_argument", "dictionary_splat"].includes(entry.type),
                        ).length,
                      };
                    })(),
            assignment,
            percent_format,
            whole:
              expression.parent?.type === "expression_statement" &&
              expression.parent.parent?.id === root.id,
            dynamic,
          });
        }
        return {
          constants,
          formatted: formatted_spans,
          assignments,
          references,
          diagnostics,
          expression: expression_value,
          speaker: read_speaker(view, constants, expression_value),
        };
      },
      signal,
    );
    this.facts.set(key, result);
    return result;
  }
}
