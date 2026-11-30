import type { GameDirectoryOperations } from "./game-directory-operations";
import { write_game_directory } from "./directory";
import { validate_game_path, assert_game_path_spellings } from "../../source-file-paths";
import path from "node:path";
import { createZipArchiveSync, ZipEntry } from "node:zlib";
import type { NativeFs } from "../../../../native/native-fs";
import type { Item } from "../../../../domain/item";
import type { GenerationReport } from "../../../../shared/translation-generation";
import { AppError, to_log_error } from "../../../../shared/error";
import type {
  FileFormatServiceWriteContext,
  SourceFileParseWarning,
} from "../../file-format-types";

import { read_zip_members } from "../zip-members";
import {
  type GameFileType,
  assert_source_file_paths,
  ProjectAssetPathIndex,
  source_file_output_path,
} from "../../../../shared/project/project-asset-paths";

/** 应用生成物占用明确标记的路径，与游戏原稿共同检查冲突。 */
export const GAME_FILES_MEMBER = "game_files.reference.txt";
const LEGACY_GAME_FILES_MEMBER = "game_files.txt"; // 旧容器的清单名称，读取时仍需识别。
export const GAME_METADATA_MEMBER = "__metadata__.json";

export type GameFiles = ReadonlyMap<string, ZipEntry>;
/** 原稿与解析输入分开返回：导出只写出原稿，适配器与可读视图解析同一份输入。 */
export type GameContainer = Readonly<{
  members: GameFiles; // 参与常规导出的翻译原稿。
  input: GameFiles; // 翻译原稿加格式元数据，`create_members` 与 `workspace_projections` 共用，保证视图与条目同源。
  game_files: ZipEntry | null; // 早于清单的容器没有该成员。
}>;

/** 格式元数据和文件清单不能单独构成游戏资产。 */
export function read_game_container(
  content: Uint8Array,
  file: string,
  has_metadata = false,
): GameContainer {
  const input = new Map(read_zip_members(content, file));
  const game_files = input.get(GAME_FILES_MEMBER) ?? input.get(LEGACY_GAME_FILES_MEMBER) ?? null;
  input.delete(GAME_FILES_MEMBER);
  input.delete(LEGACY_GAME_FILES_MEMBER);
  // 只有显式声明元数据的格式使用保留入口，旧格式的同名普通成员仍是原稿。
  const members = new Map(input);
  if (has_metadata) members.delete(GAME_METADATA_MEMBER);
  if (members.size === 0)
    throw new AppError("file.invalid_structure", {
      public_details: { file },
      diagnostic_context: { reason: "empty_game_container" },
    });
  return { members, input, game_files };
}

/** 成员或整个资产的提取结果，局部遗漏只记录诊断。 */
export type GameRead = Readonly<{
  items: Item[];
  warnings: SourceFileParseWarning[];
}>;
/** 按成员组织的读取结果。共享层统一转换资产路径、连续行号和诊断。 */
export type GameReadResult = Readonly<
  { name: string } & ({ ok: true; read: GameRead } | { ok: false; error: unknown })
>;
/** 导出序列的一项输出。生成资源不能占用原稿或保留路径。 */
export type GameOutput = Readonly<{
  name: string;
  bytes: Uint8Array;
  kind: "original" | "generated";
}>;
export type GameExportContext = Readonly<{
  file_path: string;
  output_directory: string;
  game_files: readonly string[];
}>;
type GameExport = Readonly<
  | { kind: "overwrite"; outputs: AsyncIterable<GameOutput> | Iterable<GameOutput> }
  | {
      kind: "generated";
      outputs: Iterable<GameOutput>;
      report: { name: string; bytes: Uint8Array };
    }
>;
type GameAdapterBase = {
  file_type: GameFileType;
  has_metadata?: boolean; // 显式声明后才占用元数据路径，避免改变旧资产的普通成员身份。
};
/** 逐成员独立解析与写回的格式。 */
export type GameMemberAdapter = GameAdapterBase & {
  scope: "member";
  internal_path(item: Item): string; // 条目坐标绑定固化原稿中的成员。
  create_members(files: GameFiles): Promise<GameMemberHandler>; // 创建本次操作独享的成员处理器。
};
/** 成员之间存在跨成员语义的格式，由格式持有整个资产的读写流程。 */
export type GameAssetAdapter = GameAdapterBase & {
  scope: "asset";
  read_asset(input: GameFiles, signal?: AbortSignal): Promise<GameReadResult[]>;
  /** 资产适配器验证条目归属，并交付覆盖文件或独立的生成物。 */
  export_files(
    input: GameFiles,
    items: readonly Item[],
    signal: AbortSignal,
    context: GameExportContext,
  ): GameExport | Promise<GameExport>;
};
/** 格式提供解析与写回，公共流程持有原稿清单和目录 IO。共享层每个操作只按 `scope` 分发一次。 */
export type GameFormatAdapter = GameMemberAdapter | GameAssetAdapter;
/** 本次容器操作独享解析上下文，成员只接收自身内容。 */
export interface GameMemberHandler {
  read_file(content: Uint8Array, file: string): Promise<GameRead>; // 共享层按成员归集解析失败。
  render(content: Uint8Array, file: string, items: readonly Item[]): Promise<Uint8Array>; // 应用译文或返回未修改的原字节。
}
/** 游戏原稿容器负责固化、解析与目录导出，格式适配器解释成员内容。 */
export class GameFormat {
  /** 每个处理器固定其格式适配器和文件入口。 */
  public constructor(
    private readonly game_directory_operations: GameDirectoryOperations,
    private readonly adapter: GameFormatAdapter,
    private readonly fs: NativeFs,
  ) {}
  /** 容器固化调用方本次读定的原稿字节，只负责数据结构。 */
  public async create_container(
    files: ReadonlyMap<string, Uint8Array>,
    file: string,
    game_files: string,
    signal?: AbortSignal,
    metadata?: Uint8Array,
  ): Promise<Uint8Array> {
    signal?.throwIfAborted();
    assert_game_path_spellings([...files.keys()]); // 在固化边界统一检查原稿成员的目录拼写。
    const entries: ZipEntry[] = [];
    const member_paths = new ProjectAssetPathIndex();
    member_paths.add(GAME_FILES_MEMBER);
    if (this.adapter.has_metadata) member_paths.add(GAME_METADATA_MEMBER);
    for (const [internal, bytes] of files) {
      signal?.throwIfAborted();
      validate_game_path(internal);
      member_paths.add(internal);
      entries.push(ZipEntry.createSync(internal, bytes, { method: "store" }));
    }
    if (files.size === 0) throw new AppError("file.parse_failed", { public_details: { file } });
    if (metadata !== undefined) {
      if (!this.adapter.has_metadata) throw new Error("Unexpected game metadata: " + file);
      entries.push(ZipEntry.createSync(GAME_METADATA_MEMBER, metadata, { method: "store" }));
    }
    // 准备流程已解包归档并解密媒体，此时的目录即游戏运行时可见的文件集合。
    entries.push(
      ZipEntry.createSync(GAME_FILES_MEMBER, Buffer.from(game_files), { method: "store" }),
    );
    // 资产存储层统一使用 Zstd 压缩，容器只保存结构和字节，避免重复压缩。
    const content = Buffer.concat([...createZipArchiveSync(entries)]);
    signal?.throwIfAborted();
    return content;
  }

  /** 离线重建解析容器原稿，与首次导入共用结果归集。 */
  public async read_from_stream(
    content: Uint8Array,
    file: string,
    signal?: AbortSignal,
  ): Promise<GameRead> {
    const { input } = read_game_container(content, file, this.adapter.has_metadata);
    if (this.adapter.scope === "asset")
      return this.collect_read(await this.adapter.read_asset(input, signal), file);
    const handler = await this.adapter.create_members(input);
    const results: GameReadResult[] = [];
    for (const [name, member] of input) {
      signal?.throwIfAborted();
      try {
        results.push({
          name,
          ok: true,
          read: await handler.read_file(member.contentSync(), name),
        });
      } catch (error) {
        signal?.throwIfAborted();
        results.push({ name, ok: false, error });
      }
    }
    return this.collect_read(results, file);
  }

  /** 成员结果转换为资产结果：行号在外层资产内连续，成员失败只记录诊断。 */
  public collect_read(results: readonly GameReadResult[], file: string): GameRead {
    const items: Item[] = [];
    const warnings: SourceFileParseWarning[] = [];
    for (const result of results) {
      if (!result.ok) {
        warnings.push(
          this.file_warning("internal_file_parse_failed", file, result.name, result.error),
        );
        continue;
      }
      warnings.push(
        ...result.read.warnings.map((warning) => ({
          ...warning,
          rel_path: file,
          internal_file_path: result.name,
        })),
      );
      for (const item of result.read.items)
        items.push({ ...item, file_path: file, row: items.length });
    }
    return { items, warnings };
  }

  /** 容器清单拥有零条目和跳过文件，导出不从翻译条目反推清单。 */
  public async write_to_path(
    items: Item[],
    context: FileFormatServiceWriteContext,
  ): Promise<GenerationReport[]> {
    if (!context.source_files.some((file) => file.file_type === this.adapter.file_type)) return [];
    const groups = new Map<string, Item[]>();
    for (const item of items) {
      if (item.file_type !== this.adapter.file_type) continue;
      const group = groups.get(item.file_path) ?? [];
      group.push(item);
      groups.set(item.file_path, group);
    }
    assert_source_file_paths(context.source_files);
    const failures: unknown[] = [];
    const reports: GenerationReport[] = [];
    for (const file of context.source_files) {
      if (file.file_type !== this.adapter.file_type) continue;
      const directory = source_file_output_path(file.path, file.file_type);
      const root = path.join(context.paths.translated_path, directory);
      await this.game_directory_operations
        .run([root], async (signal) => {
          const content = await context.asset_reader(file.path);
          if (content === null)
            throw new AppError("file.not_found", { public_details: { file: file.path } });
          const { members, input, game_files } = read_game_container(
            content,
            file.path,
            this.adapter.has_metadata,
          );
          const asset_items = groups.get(file.path) ?? [];
          let result: GameExport;
          if (this.adapter.scope === "asset") {
            result = await this.adapter.export_files(input, asset_items, signal, {
              file_path: file.path,
              output_directory: directory,
              game_files: game_files?.contentSync().toString("utf8").split(/\r?\n/u) ?? [],
            });
          } else {
            const member_items = new Map<string, Item[]>();
            for (const item of asset_items) {
              const name = this.adapter.internal_path(item);
              if (!input.has(name))
                throw new AppError("file.invalid_structure", {
                  public_details: { file: file.path },
                });
              const group = member_items.get(name) ?? [];
              group.push(item);
              member_items.set(name, group);
            }
            result = {
              kind: "overwrite",
              outputs: this.render_members(
                await this.adapter.create_members(input),
                members,
                member_items,
                signal,
              ),
            };
          }
          await write_game_directory(
            root,
            this.fs,
            (staging) => this.stage_outputs(result, staging, members, signal),
            signal,
            this.game_directory_operations.report_cleanup,
          );
          if (result.kind === "generated" && context.writeback_path !== undefined) {
            const report_path = path.join(context.writeback_path, file.path, result.report.name);
            await this.fs.write_file(report_path, result.report.bytes);
            reports.push({ file_path: file.path, report_path });
          }
        })
        .catch((error: unknown) => {
          if (error instanceof AppError && error.code === "runtime.disposed") throw error;
          failures.push(error);
        });
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "Game assets could not be exported");
    return reports;
  }

  /** 成员级格式按成员独立写回，未修改的成员返回原字节。 */
  private async *render_members(
    handler: GameMemberHandler,
    members: GameFiles,
    items: ReadonlyMap<string, readonly Item[]>,
    signal: AbortSignal,
  ): AsyncGenerator<GameOutput> {
    for (const [name, member] of members) {
      signal.throwIfAborted();
      const content = member.contentSync();
      yield {
        name,
        bytes: await handler.render(content, name, items.get(name) ?? []),
        kind: "original",
      };
    }
  }

  /** 写入暂存前逐项检查输出边界，序列结束且原稿成员齐全后才交给目录事务提交。 */
  private async stage_outputs(
    result: GameExport,
    staging: string,
    members: GameFiles,
    signal: AbortSignal,
  ): Promise<{ writes: string[] }> {
    // 生成资源不能冒充原稿、元数据或文件清单。
    const occupied = new ProjectAssetPathIndex();
    for (const name of [...members.keys(), GAME_FILES_MEMBER]) occupied.reserve(name);
    if (this.adapter.has_metadata) occupied.reserve(GAME_METADATA_MEMBER);
    const pending = new Set(result.kind === "overwrite" ? members.keys() : []);
    const written = new ProjectAssetPathIndex(); // 重复输出、大小写冲突与文件目录前缀冲突。
    const writes: string[] = [];
    for await (const output of result.outputs) {
      signal.throwIfAborted();
      validate_game_path(output.name);
      if (output.kind === "original") {
        if (!pending.delete(output.name))
          throw new Error("Unexpected game original output: " + output.name);
      } else if (occupied.find_conflict(output.name) !== null)
        throw new Error("Generated output conflicts with game originals: " + output.name);
      written.add(output.name);
      await this.fs.write_file(path.join(staging, output.name), output.bytes);
      writes.push(output.name);
    }
    const [missing] = pending;
    if (missing !== undefined) throw new Error("Missing game original output: " + missing);
    return { writes };
  }

  /** 文件级遗漏与脚本级警告共用现有操作日志。 */
  private file_warning(
    code: SourceFileParseWarning["code"],
    file: string,
    internal: string,
    error: unknown,
  ): SourceFileParseWarning {
    return {
      code,
      rel_path: file,
      internal_file_path: internal,
      error: to_log_error(error),
      diagnostics: [
        {
          message: error instanceof Error ? error.message : String(error),
          line: null,
          column: null,
        },
      ],
    };
  }
}
