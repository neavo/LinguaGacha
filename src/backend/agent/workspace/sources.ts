import { createHash } from "node:crypto";
import { GAME_ENGINES } from "../../file/shared/game/engines";
import {
  is_game_file_type,
  normalize_project_asset_path,
  ProjectAssetPathIndex,
} from "../../../shared/project/project-asset-paths";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ZipEntry } from "node:zlib";
import { GAME_FILES_MEMBER, read_game_container } from "../../file/shared/game/format";
import { read_zip_members } from "../../file/shared/zip-members";
import type { NativeFs } from "../../../native/native-fs";
import { source_diagnostic, type SourceDiagnostic } from "../../file/shared/game/preparation";

const SOURCE_MEMBER_WRITE_CONCURRENCY = 4; // 归档多成员写盘的有界并发度，兼顾吞吐与磁盘/内存平稳性。

/** 当前原稿的准备问题，供 Agent 判断材料范围。完整异常链只进入应用日志。 */
export type WorkspaceSourceIssue = Readonly<{
  asset_path: string;
  member_path?: string;
  stage: "read" | "archive" | "write" | "reference";
  message: string;
}>;

/** 资产读取或文件写入失败时 `retry` 让下次准备只重试该资产。 */
export type WorkspaceSourceResult = Readonly<{
  file_path: string;
  file_type: string;
  retry: boolean;
  issues: readonly WorkspaceSourceIssue[];
  digest?: string; // 成功读取的原稿字节 SHA-256，供增量复用比对。
}>;

/** 共用一个成员迭代器，清理失败或取消后停止取件，等在途写入结束再交还目录。 */
async function write_members(
  originals: ReadonlyMap<string, ZipEntry>,
  target: string,
  write: (destination: string, member: ZipEntry, name: string) => Promise<void>,
): Promise<void> {
  const entries = originals.entries();
  let stopped = false;
  const workers = Array.from({ length: SOURCE_MEMBER_WRITE_CONCURRENCY }, async () => {
    for (const [name, member] of entries) {
      if (stopped) return;
      try {
        await write(path.join(target, name), member, name);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  });
  const failure = (await Promise.allSettled(workers)).find(
    (result) => result.status === "rejected",
  );
  if (failure) throw failure.reason;
}

/** 每个资产独立发布可靠原稿和参考，日志与问题记录来自同一诊断。 */
export async function write_agent_workspace_sources(args: {
  nativeFs: NativeFs;
  signal?: AbortSignal;
  sourceRoot: string;
  files: ReadonlyArray<{ file_path: string; file_type: string }>;
  readAsset: (file_path: string) => Buffer | null | Promise<Buffer | null>;
  canReuse?: (file_path: string, file_type: string, digest: string) => boolean;
  report?: (asset: string, diagnostic: SourceDiagnostic) => void;
}): Promise<WorkspaceSourceResult[]> {
  const { signal } = args;
  signal?.throwIfAborted();
  const paths = new ProjectAssetPathIndex();
  for (const file of args.files) paths.add(file.file_path); // 资产路径冲突时拒绝展开。
  await args.nativeFs.make_dir_async(args.sourceRoot);
  const results: WorkspaceSourceResult[] = [];
  for (const file of args.files) {
    signal?.throwIfAborted();
    const target = path.join(args.sourceRoot, normalize_project_asset_path(file.file_path));
    let retry = false;
    const issues: WorkspaceSourceIssue[] = [];
    const report = (stage: WorkspaceSourceIssue["stage"], error: unknown, member?: string) => {
      const diagnostic = source_diagnostic(stage, error, member);
      args.report?.(file.file_path, diagnostic);
      issues.push({
        asset_path: file.file_path,
        ...(member === undefined ? {} : { member_path: member.split(path.sep).join("/") }),
        stage,
        message: diagnostic.error.message,
      });
    };
    let content: Buffer | null;
    try {
      content = await args.readAsset(file.file_path);
      if (content === null) throw new Error("Project source asset is missing: " + file.file_path);
    } catch (error) {
      signal?.throwIfAborted();
      // 读取失败先撤掉旧原稿，避免保留过期内容。
      await args.nativeFs.remove_async(target, { recursive: true, force: true });
      report("read", error);
      results.push({ ...file, retry: true, issues });
      continue;
    }
    signal?.throwIfAborted();
    const digest = createHash("sha256").update(content).digest("hex");
    // 磁盘已有同类型同摘要的完整原稿时直接跳过删旧与重解。
    if (args.canReuse?.(file.file_path, file.file_type, digest) && args.nativeFs.exists(target)) {
      results.push({ ...file, retry: false, issues: [], digest });
      continue;
    }
    // 重试或内容变化先撤掉该资产旧成果。清理失败直接终止，不能将旧修订交给脚本。
    await args.nativeFs.remove_async(target, { recursive: true, force: true });
    /** 写入失败须隔离半成品，后续脚本只能读取完整文件。 */
    const isolate_incomplete = async (name: string, error: unknown) => {
      try {
        await args.nativeFs.remove_async(name, { force: true });
      } catch (cleanup) {
        throw new WorkspaceSourceCleanupError("Cannot isolate incomplete source file", {
          cause: new AggregateError([error, cleanup]),
        });
      }
    };
    const write = async (name: string, bytes: Uint8Array) => {
      signal?.throwIfAborted();
      try {
        await args.nativeFs.write_file(name, bytes);
      } catch (error) {
        retry = true;
        report("write", error, path.relative(target, name) || undefined); // 普通资产本身没有成员路径。
        await isolate_incomplete(name, error);
      }
    };
    /** 归档成员按块流式落盘，绕开 `contentSync` 256 MB 单条上限并避免大媒体峰值拷贝。 */
    const write_member = async (destination: string, member: ZipEntry, member_name: string) => {
      signal?.throwIfAborted();
      let stage: "archive" | "write" = "archive";
      let created = false;
      const iterator = member.contentIterator();
      const next_chunk = async () => {
        stage = "archive";
        return await iterator.next();
      };
      try {
        const first = await next_chunk();
        stage = "write";
        const stream = args.nativeFs.create_write_stream(destination);
        created = true;
        async function* chunks() {
          if (!first.done) {
            stage = "write";
            yield first.value;
          }
          for (;;) {
            const next = await next_chunk();
            if (next.done) break;
            stage = "write";
            yield next.value;
          }
        }
        await pipeline(Readable.from(chunks()), stream, ...(signal ? [{ signal }] : []));
      } catch (error) {
        if (created) await isolate_incomplete(destination, error);
        signal?.throwIfAborted();
        if (stage === "write") retry = true;
        report(stage, error, member_name);
      }
    };
    try {
      if (
        is_game_file_type(file.file_type) ||
        file.file_type === "EPUB" ||
        file.file_type === "GENERIC" ||
        file.file_type === "MEDIA" ||
        file.file_type === "IMAGE"
      ) {
        const engine = is_game_file_type(file.file_type) ? GAME_ENGINES[file.file_type] : null;
        const container = engine
          ? read_game_container(content, file.file_path, engine.create_adapter().has_metadata)
          : null;
        const originals = container ? container.input : read_zip_members(content, file.file_path);
        const names = new ProjectAssetPathIndex();
        for (const name of originals.keys()) names.add(name); // 失败成员仍占据原稿路径。
        await write_members(originals, target, write_member);
        if (container?.game_files) {
          if (names.find_conflict(GAME_FILES_MEMBER) !== null)
            report("reference", new Error("File list conflicts with original"), GAME_FILES_MEMBER);
          else {
            names.add(GAME_FILES_MEMBER);
            await write_member(
              path.join(target, GAME_FILES_MEMBER),
              container.game_files,
              GAME_FILES_MEMBER,
            );
          }
        }
        for await (const [name, bytes] of engine?.workspace_projections?.(
          container!.input,
          (member, error) => report("reference", error, member),
          signal,
        ) ?? []) {
          if (names.find_conflict(name) !== null) {
            report("reference", new Error("Reference path conflicts with original"), name);
            continue;
          }
          names.add(name);
          await write(path.join(target, name), bytes);
        }
      } else await write(target, content);
    } catch (error) {
      if (error instanceof WorkspaceSourceCleanupError) throw error;
      signal?.throwIfAborted();
      report("archive", error);
    }
    signal?.throwIfAborted();
    results.push({ ...file, retry, issues, digest });
  }
  return results;
}

/** 无法隔离半成品时，服务必须阻止脚本执行。 */
class WorkspaceSourceCleanupError extends Error {}
