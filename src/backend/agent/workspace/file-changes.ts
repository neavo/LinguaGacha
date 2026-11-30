import path from "node:path";
import type { ParsedAgentWorkspaceChanges } from "./changes";
import type { ProjectContentService } from "../../project/project-content-service";
import type { AgentWorkspaceRejectedChange } from "../../project/agent-workspace-write";
import { resolve_project_file_layout } from "../../project/project-file-layout";
import { is_app_error } from "../../../shared/error";
import {
  collect_source_file_path_conflicts,
  describe_source_file_path_conflicts,
  normalize_project_asset_path,
  type SourceFilePathEntry,
} from "../../../shared/project/project-asset-paths";

/** 文件批次先完整预演，任何拒绝都阻止审批与来源准备。 */
export async function preview_file_changes(args: {
  parsed: ParsedAgentWorkspaceChanges;
  current: readonly { path: string; file_type: string }[];
  stale: boolean;
  resolve: (source: string) => string;
  inspect: ProjectContentService["inspect_sources"];
  inspect_create: ProjectContentService["inspect_file_create"];
}): Promise<{
  files: ParsedAgentWorkspaceChanges["files"];
  rejected: AgentWorkspaceRejectedChange[];
  created: number;
}> {
  const { parsed } = args;
  const rejected = [...parsed.rejected];
  const files = {
    ...parsed.files,
    replaces: parsed.files.replaces.map((entry) => ({ ...entry })),
    creates: parsed.files.creates.map((entry) => ({ ...entry })),
  };
  const other = [
    ...(["knowledge", "items", "prompts"] as const).flatMap((scope) =>
      parsed.batch[scope].map((row) => ({ scope, op: "update" as const, line: row.line })),
    ),
    ...Object.values(parsed.batch.quality).flatMap((group) =>
      (
        [
          ["create", group.creates],
          ["update", group.updates],
          ["delete", group.deletes],
        ] as const
      ).flatMap(([op, rows]) =>
        rows.map((row) => ({ scope: "quality" as const, op, line: row.line, kind: row.kind })),
      ),
    ),
  ];
  rejected.push(
    ...other.map((row) => ({
      ...row,
      reason: "invalid_change" as const,
      message: "文件变更需单独提交。",
    })),
  );
  // 拒绝定位保留原始输入路径，提交参数再解析成本机路径。
  const create_records = files.creates.map(({ line, source_path, file_path }) => ({
    scope: "files" as const,
    op: "create" as const,
    line,
    source_path,
    ...(file_path === undefined ? {} : { file_path }),
  }));
  const records = [
    ...files.replaces.map((row) => ({
      op: "replace" as const,
      line: row.line,
      file_path: row.file_path,
      source_path: row.source_path,
    })),
    ...create_records,
    ...files.updates.map((row) => ({
      op: "update" as const,
      line: row.line,
      file_path: row.file_path,
    })),
    ...files.deletes.map((row) => ({
      op: "delete" as const,
      line: row.line,
      file_path: row.file_path,
    })),
  ];
  for (const [op, rows] of [
    ["create", files.creates],
    ["replace", files.replaces],
  ] as const) {
    for (const row of rows) {
      try {
        row.source_path = args.resolve(row.source_path);
      } catch (error) {
        rejected.push({
          scope: "files",
          op,
          line: row.line,
          source_path: row.source_path,
          reason: "invalid_change",
          message: String(error),
        });
      }
    }
  }
  if (args.stale)
    rejected.push(
      ...[...records, ...parsed.rejected.filter((row) => row.scope === "files")].map((row) => ({
        ...row,
        scope: "files" as const,
        reason: "fp_mismatch" as const,
      })),
    );
  // 新增以来源作为记录身份，更新、删除和替换共用已有资产身份。
  const current_by_path = new Map(args.current.map((file) => [file.path, file]));
  const source_records = Map.groupBy(create_records, (row) => row.source_path);
  const asset_records = Map.groupBy(
    records.filter((row) => row.op !== "create"),
    (row) => row.file_path,
  );
  for (const row of records) {
    if (row.op !== "create" && !current_by_path.has(row.file_path))
      rejected.push({ ...row, scope: "files", reason: "target_missing" });
    const same =
      row.op === "create"
        ? source_records.get(row.source_path)!
        : asset_records.get(row.file_path)!;
    if (same.length > 1) rejected.push({ ...row, scope: "files", reason: "merge_conflict" });
  }
  if (rejected.length) return { files, rejected, created: 0 };
  // 显式目标重复时无需读取来源，拒绝定位保留调用方输入。
  const explicit_targets = new Map<string, typeof create_records>();
  for (const row of create_records) {
    if (row.file_path === undefined) continue;
    try {
      const key = normalize_project_asset_path(row.file_path).toLowerCase();
      if (!explicit_targets.has(key)) explicit_targets.set(key, []);
      explicit_targets.get(key)!.push(row);
    } catch (error) {
      rejected.push({
        ...row,
        reason: "invalid_change",
        message: String(error),
      });
    }
  }
  for (const [conflict, rows] of explicit_targets) {
    if (rows.length < 2) continue;
    const details = describe_source_file_path_conflicts([
      { conflict, entries: rows.map(({ source_path }) => ({ file_path: conflict, source_path })) },
    ]);
    for (const row of rows)
      rejected.push({
        ...row,
        reason: "merge_conflict",
        ...details,
      });
  }
  if (rejected.length) return { files, rejected, created: 0 };

  let occupied;
  try {
    occupied = resolve_project_file_layout(
      args.current,
      files.deletes.map((row) => row.file_path),
      files.updates,
    );
  } catch (error) {
    if (!files.updates.length) throw error;
    const details = is_app_error(error)
      ? { ...error.diagnostic_context, ...error.public_details }
      : {};
    const target = details["file_path"] ?? details["path"];
    const matches = files.updates.filter(
      (row) => row.file_path === target || row.new_file_path === target,
    );
    rejected.push(
      ...(matches.length ? matches : files.updates).map((row) => ({
        scope: "files" as const,
        op: "update" as const,
        line: row.line,
        file_path: row.file_path,
        reason: "invalid_change" as const,
        message: String(error),
        ...(Array.isArray(details["conflicts"]) ? { conflicts: details["conflicts"] } : {}),
      })),
    );
    return { files, rejected, created: 0 };
  }
  const candidates: (SourceFilePathEntry & { line: number })[] = [];
  for (const [index, row] of files.creates.entries()) {
    const location = create_records[index]!;
    try {
      const entries = await args.inspect_create(row);
      const failures = entries.flatMap((entry) =>
        entry.source.kind === "failure" ? [String(entry.source.error)] : [],
      );
      if (!entries.length || failures.length)
        rejected.push({
          ...location,
          reason: "source_failed",
          message: failures.join("\n") || "No supported files found.",
        });
      else {
        candidates.push(
          ...entries.map(({ source_path, file_path, file_type }) => ({
            line: row.line,
            source_path,
            file_path,
            file_type,
          })),
        );
      }
    } catch (error) {
      rejected.push({
        ...location,
        reason:
          is_app_error(error) &&
          (error.code === "request.validation_failed" || error.code === "file.invalid_structure")
            ? "invalid_change"
            : "source_failed",
        message: String(error),
      });
    }
  }
  const conflicts = collect_source_file_path_conflicts(candidates, {
    existing: occupied.map(({ path, file_type }) => ({ file_path: path, file_type })),
  });
  if (conflicts.length) {
    const by_line = Map.groupBy(candidates, (entry) => entry.line);
    for (const row of create_records) {
      const entries = by_line.get(row.line);
      if (!entries) continue;
      const matches = conflicts.filter((group) =>
        entries.some((entry) => group.entries.includes(entry)),
      );
      if (matches.length)
        rejected.push({
          ...row,
          reason: "invalid_change",
          ...describe_source_file_path_conflicts(matches),
        });
    }
  }
  for (const row of files.replaces) {
    try {
      const [inspection] = await args.inspect([row.source_path]);
      const [file] = inspection?.files ?? [];
      const existing = current_by_path.get(row.file_path)!; // 前置检查已验证目标存在。
      if (
        !inspection ||
        !file ||
        inspection.files.length !== 1 ||
        inspection.failures.length ||
        (file.file_type === null
          ? path.extname(file.file_path).toLowerCase() !== path.extname(row.file_path).toLowerCase()
          : file.file_type !== existing.file_type)
      )
        throw new Error("Replacement requires one source of the same format");
    } catch (error) {
      rejected.push({
        scope: "files",
        op: "replace",
        line: row.line,
        file_path: row.file_path,
        source_path: row.source_path,
        reason: "source_failed",
        message: String(error),
      });
    }
  }
  return { files, rejected, created: candidates.length };
}
