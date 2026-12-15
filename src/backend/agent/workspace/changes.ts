import path from "node:path";
import type { Static, TSchema } from "typebox";

import { check_schema } from "../../../domain/check-schema";
import { is_json_record, type JsonRecord } from "../../../domain/json";
import { PROMPT_KINDS } from "../../../domain/prompt";
import { QUALITY_RULE_KINDS, type QualityRuleKind } from "../../../domain/quality";
import type { NativeFs } from "../../../native/native-fs";
import { JsonTool } from "../../../shared/utils/json-tool";
import { iterate_utf8_lf_lines } from "../../../shared/utils/text-tool";
import type {
  AgentWorkspaceIntentBatch,
  AgentWorkspaceRejectedChange,
  AgentWorkspaceQualityIntents,
} from "../../project/agent-workspace-write";
import { AGENT_WORKSPACE_CHANGES as changes, type ChangeFile } from "./paths";
import { describe_agent_workspace_schema_error } from "./validation";

const SMALL_CHANGE_FILE_BYTES = 256 * 1024; // 常规变更清单远小于此阈值，直接单次读取免去建流开销。

export type ParsedAgentWorkspaceChanges = Readonly<{
  batch: AgentWorkspaceIntentBatch;
  files: {
    [K in keyof typeof changes.files]: (Static<(typeof changes.files)[K]["schema"]> & {
      line: number;
    })[];
  };
  rejected: AgentWorkspaceRejectedChange[];
}>;

type ParsedRow = { line: number; value: JsonRecord; error?: string };

/** 并行读取各入口，按声明顺序汇总坏行。单个文件读取失败也要等其它流关闭后再清理目录。 */
export async function prepare_agent_workspace_changes(args: {
  nativeFs: NativeFs;
  workspacePath: string;
}): Promise<ParsedAgentWorkspaceChanges> {
  const errors: AgentWorkspaceRejectedChange[][] = [];
  const tasks: Promise<void>[] = [];
  // 每个文件独占结果数组，异步读取期间不发布半成品。
  function read<S extends TSchema>(file: ChangeFile<S>) {
    const records: (Static<S> & { line: number })[] = [];
    const rejected: AgentWorkspaceRejectedChange[] = [];
    errors.push(rejected);
    tasks.push(
      read_change_rows(args.nativeFs, path.join(args.workspacePath, file.path), (row) => {
        if (check_schema(file.schema, row.value)) records.push({ ...row.value, line: row.line });
        else rejected.push(invalid_change(file, row));
      }),
    );
    return records;
  }
  const items = read(changes.items.updates);
  const prompts = read(changes.prompts.updates);
  const quality_rules = read(changes.quality_rules.updates);
  const rules = QUALITY_RULE_KINDS.map((kind) => ({
    kind,
    creates: read(changes[kind].creates),
    updates: read(changes[kind].updates),
    deletes: read(changes[kind].deletes),
  }));
  const files = {
    creates: read(changes.files.creates),
    updates: read(changes.files.updates),
    deletes: read(changes.files.deletes),
    replaces: read(changes.files.replaces),
  };
  const knowledge = read(changes.knowledge.updates);
  const failure = (await Promise.allSettled(tasks)).find((result) => result.status === "rejected");
  if (failure) throw failure.reason;

  const quality = Object.fromEntries<AgentWorkspaceQualityIntents>(
    rules.map(({ kind, creates, updates, deletes }) => [
      kind,
      {
        creates: creates.map(({ line, sort, ...fields }) => ({ kind, line, sort, fields })),
        updates: updates.map(({ line, id, fp, sort, ...fields }) => ({
          kind,
          line,
          id,
          fp,
          fields,
          ...(sort === undefined ? {} : { sort }),
        })),
        deletes: deletes.map((row) => ({ ...row, kind })),
      },
    ]),
  ) as Record<QualityRuleKind, AgentWorkspaceQualityIntents>;
  return {
    batch: {
      knowledge,
      prompts,
      quality_rules: quality_rules.map(({ line, fp, ...update }) => ({ line, fp, update })),
      quality,
      items: items.map(({ line, item_id, fp, ...update }) => ({ line, item_id, fp, update })),
    },
    files,
    rejected: errors.flat(),
  };
}

/** 物理行号与字段路径使同一对象的多行错误也能独立修复。 */
function invalid_change(
  { schema, scope, op, kind: quality_kind }: ChangeFile<TSchema>,
  row: ParsedRow,
): AgentWorkspaceRejectedChange {
  const id = row.value[scope === "items" ? "item_id" : "id"];
  const src = row.value["src"];
  const kind =
    scope === "prompts" ? PROMPT_KINDS.find((item) => item === row.value["kind"]) : quality_kind;
  const error =
    row.error === undefined
      ? describe_agent_workspace_schema_error(schema, row.value)
      : { path: "/", message: row.error };
  return {
    scope,
    op,
    reason: "invalid_change",
    line: row.line,
    ...(kind === undefined ? {} : { kind }),
    ...(scope !== "prompts" && op !== "create" && (typeof id === "string" || typeof id === "number")
      ? { id }
      : {}),
    ...(op === "create" && typeof src === "string" && src !== "" ? { src } : {}),
    ...(scope === "files" && typeof row.value["source_path"] === "string"
      ? { source_path: row.value["source_path"] }
      : {}),
    ...(scope === "files" && typeof row.value["file_path"] === "string"
      ? { file_path: row.value["file_path"] }
      : {}),
    ...error,
  };
}

/** 保留物理行号，单行解析错误不会中断同批其它意图；缺失与空文件视为空意图。 */
async function read_change_rows(
  native_fs: NativeFs,
  file_path: string,
  accept: (row: ParsedRow) => void,
): Promise<void> {
  let size: number;
  try {
    size = (await native_fs.stat_async(file_path)).size;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  if (size === 0) return;
  const lines =
    size <= SMALL_CHANGE_FILE_BYTES
      ? (await native_fs.read_text_file_async(file_path)).split("\n")
      : iterate_utf8_lf_lines(native_fs.create_read_stream(file_path));
  let line = 0;
  for await (const raw of lines) {
    line++;
    if (!raw.trim()) continue;
    let value: unknown;
    try {
      value = JsonTool.parseStrict(raw);
    } catch {
      accept({ line, value: {}, error: "Change line contains invalid JSON." });
      continue;
    }
    accept(
      is_json_record(value)
        ? { line, value }
        : { line, value: {}, error: "Each change line must contain a JSON object." },
    );
  }
}
