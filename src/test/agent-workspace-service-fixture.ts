import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, vi } from "vitest";
import type { ProjectItemPublicRecord } from "../domain/item";
import { read_json_string, type JsonRecord } from "../domain/json";
import { DEFAULT_PROJECT_SETTINGS } from "../domain/project-settings";
import { QUALITY_RULE_KINDS } from "../domain/quality";
import { default_native_fs, type NativeFs } from "../native/native-fs";
import type { LogAppendPayload } from "../shared/log";
import type { TranslationFileGenerationResult } from "../shared/translation-generation";
import { workspace_execution } from "./agent-workspace-fixture";
import type { CacheReadPort } from "../backend/cache/cache-types";
import { LogWriter } from "../backend/log/log-manager";
import { resolve_agent_workspace_writes } from "../backend/project/agent-workspace-write";
import type { ProjectContentService } from "../backend/project/project-content-service";
import { create_empty_quality_rule_block } from "../backend/project/project-data-reader";
import { project_knowledge_file } from "../backend/project/project-knowledge";
import type { ProjectWriteStore } from "../backend/project/project-write-store";
import type { AgentImageService } from "../backend/agent/agent-image-service";
import type { PackageSource } from "../backend/agent/package-source";
import { AgentWorkspaceDirectories } from "../backend/agent/workspace/directories";
import { AGENT_WORKSPACE_PATHS } from "../backend/agent/workspace/paths";
import { project_workspace_quality_rules_state } from "../backend/agent/workspace/snapshot";
import {
  AgentWorkspaceService,
  type AgentWorkspaceRunPort,
} from "../backend/agent/workspace/service";

export const VALID_RUN = { script: "console.log(null);", timeoutMs: 180_000 };

export async function run_ws(f: Awaited<ReturnType<typeof create_fixture>>) {
  return await f.service.run(VALID_RUN, new AbortController().signal);
}

/** 工作区测试各自使用独立会话目录，只替换工程和进程端口。 */
export async function create_fixture(native_fs?: NativeFs) {
  const temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-agent-ws-"));
  onTestFinished(() => fs.rmSync(temp_dir, { recursive: true, force: true }));
  const workspace_parent = path.join(temp_dir, "workspaces");
  const workspace_root = path.join(workspace_parent, "test0001");
  const revisions = {
    project: 1,
    files: 1,
    items: 1,
    quality: 1,
    prompts: 1,
    proofreading: 1,
    knowledge: 1,
  };
  const projectPath = "test.lg";
  const items: ProjectItemPublicRecord[] = [1, 2].map((id) => ({
    item_id: id,
    src: `原文-${id}`,
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row_number: id - 1,
    file_type: "TXT",
    file_path: "script.txt",
    status: "NONE",
  }));
  const quality = create_empty_quality_rule_block();
  quality.glossary.entries = [
    { entry_id: "glossary-1", src: "姫", dst: "公主", info: "称谓", case_sensitive: false },
  ];
  quality.text_preserve.entries = [{ entry_id: "text_preserve-1", src: "公主", info: "保护" }];
  quality.pre_replacement.entries = [
    {
      entry_id: "pre_replacement-1",
      src: "公主",
      dst: "殿下",
      regex: false,
      case_sensitive: false,
    },
  ];
  quality.post_replacement.entries = [
    {
      entry_id: "post_replacement-1",
      src: "公主",
      dst: "殿下",
      regex: false,
      case_sensitive: false,
    },
  ];
  const languages: { source_language: "JA" | "ALL"; target_language: "ZH" | "EN" } = {
    source_language: "JA",
    target_language: "ZH",
  };
  const cache: CacheReadPort = {
    projectPath,
    items: {
      readItems: () => [...items],
      readItem: (id) => items.find((i) => i.item_id === id) ?? null,
    },
    files: {
      readFileEntries: () => [{ file_path: "script.txt", file_type: "TXT", sort_index: 0 }],
    },
    quality: { readBlock: () => quality },
    prompts: {
      readBlock: () => ({ translation: { enabled: true, text: "翻译正文", revision: 1 } }),
    },
    settings: { readBlock: () => ({ ...DEFAULT_PROJECT_SETTINGS, ...languages }) },
    readSectionRevisions: () => ({ ...revisions }),
  };
  const run = vi.fn<AgentWorkspaceRunPort>(async () => workspace_execution());
  const package_sources = { resolve: vi.fn(async (): Promise<PackageSource> => "mirror") };
  const knowledge: { stored: string | null } = { stored: null };
  const write_store = vi.fn<ProjectWriteStore["apply_agent_workspace_changes"]>(async (req) => {
    const outcome = resolve_agent_workspace_writes({
      batch: req.batch,
      current: {
        knowledge: knowledge.stored,
        items,
        quality: Object.fromEntries(QUALITY_RULE_KINDS.map((k) => [k, quality[k].entries])),
        prompts: { translation: "翻译正文" },
        quality_rules: project_workspace_quality_rules_state(
          cache.quality.readBlock(),
          cache.prompts.readBlock(),
        ),
      },
    });
    return {
      applied: outcome.applied,
      rejected: outcome.rejected,
      previousRevisions: { ...revisions },
      sectionRevisions: {
        ...revisions,
        ...Object.fromEntries(
          outcome.updatedSections.map((section) => [section, (revisions[section] ?? 0) + 1]),
        ),
      },
    };
  });
  const read_asset_content = vi.fn(async (): Promise<Buffer> => Buffer.from("源文件正文", "utf8"));
  const query_warnings = vi.fn(async () => ({
    projectPath,
    sectionRevisions: { ...revisions },
    data: {
      total_item_count: 1,
      items: [
        {
          item_id: 1,
          file_path: "script.txt",
          internal_file_path: null,
          row_number: 0,
          src: items[0]!.src,
          dst: "",
          name_src: null,
          name_dst: null,
          status: "NONE" as const,
          row_id: "item:1",
          warnings: [{ code: "GLOSSARY" as const, target_field: "dst" as const }],
          glossary_applications: [],
        },
      ],
    },
  }));
  const open_directory = vi.fn(async () => undefined);
  const pick_save_path = vi.fn(async (): Promise<string | null> => null);
  const prepare_image = vi.fn<AgentImageService["prepare"]>(async (bytes) => ({
    data: Buffer.from(bytes).toString("base64"),
    mimeType: "image/webp",
    width: 1,
    height: 1,
  }));
  const inspect_sources = vi.fn<ProjectContentService["inspect_sources"]>(async (sources) =>
    sources.map((source_path) => ({
      source_path,
      files: ["a.txt", "b.txt", "c.txt"].map((n) => ({
        path: path.join(source_path, n),
        file_path: `${path.basename(source_path)}/${n}`,
        kind: "file" as const,
        file_type: "TXT" as const,
      })),
      godot_packs: [],
      failures: [],
    })),
  );
  const inspect_file_create = vi.fn<ProjectContentService["inspect_file_create"]>(async (c) =>
    (await inspect_sources([c.source_path]))[0]!.files.map((f) => ({
      source_path: f.path,
      file_path: f.file_path,
      source: { kind: "file" },
    })),
  );
  const apply_file_changes = vi.fn<ProjectContentService["apply_file_changes"]>(async (req) => ({
    kind: "applied",
    write: { accepted: true, changes: [] },
    sectionRevisions: { files: 2, items: 2 },
    knowledgeUpdated: Boolean(req.knowledgeUpdate),
    directory_changes: [],
    files: {
      replaced: [],
      created: req.creates.map((e) => ({
        source_path: e.original_source_path ?? e.source_path,
        files: 3,
        items: 4,
        inherited: 0,
        contested: [],
        parse_failed: [],
      })),
      updated: req.updates.length,
      deleted: req.deletes.length,
    },
  }));
  const generate_staging_files = vi.fn(async (): Promise<TranslationFileGenerationResult> => {
    throw new Error("Unexpected");
  });
  const log_append = vi.fn<(record: LogAppendPayload) => void>();
  const service = new AgentWorkspaceService({
    generation: {
      read_output_paths: () => {
        throw new Error("Unexpected");
      },
      generate_staging_files,
    },
    files: { inspect_sources, inspect_file_create, apply_file_changes },
    images: { prepare: prepare_image },
    directories: new AgentWorkspaceDirectories(
      workspace_parent,
      native_fs ?? default_native_fs,
      () => undefined,
    ),
    projectPath,
    cache,
    proofreading: { query_warnings },
    database: { read_asset_content, read_knowledge: async () => knowledge.stored },
    runtimeGate: { run_agent_project_write: async (op) => op(new AbortController().signal) },
    knowledge: { read: async () => project_knowledge_file(knowledge.stored, "zh-CN") },
    writeStore: { apply_agent_workspace_changes: write_store },
    logManager: new LogWriter(log_append).scope({ project_path: projectPath }),
    run,
    packageSources: package_sources,
    openDirectory: open_directory,
    pickSavePath: pick_save_path,
    ...(native_fs === undefined ? {} : { nativeFs: native_fs }),
  });
  await service.activate_chat("test0001", [], async () => {});
  return {
    service,
    temp_dir,
    log_append,
    generate_staging_files,
    cache,
    open_directory,
    pick_save_path,
    workspace_root,
    revisions,
    languages,
    query_warnings,
    run,
    package_sources,
    write_store,
    knowledge,
    quality,
    items,
    read_asset_content,
    inspect_sources,
    inspect_file_create,
    apply_file_changes,
    active_path: () =>
      fs.existsSync(path.join(workspace_root, AGENT_WORKSPACE_PATHS.projectMeta))
        ? workspace_root
        : "",
  };
}

export const read_json = (p: string): JsonRecord =>
  JSON.parse(fs.readFileSync(p, "utf8")) as JsonRecord;
export const read_jsonl = (p: string): JsonRecord[] =>
  fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as JsonRecord);
export const item_fp = (ws: string, id: number) =>
  read_json_string(
    read_jsonl(path.join(ws, AGENT_WORKSPACE_PATHS.items)).find((i) => i["item_id"] === id)?.["fp"],
  );
export const write_rows = (ws: string, rel: string, rows: JsonRecord[]) =>
  fs.writeFileSync(
    path.join(ws, rel),
    rows.length === 0 ? "" : `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
