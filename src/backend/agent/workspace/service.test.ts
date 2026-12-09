import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectItemPublicRecord } from "../../../domain/item";
import { read_json_record, read_json_string, type JsonRecord } from "../../../domain/json";
import { DEFAULT_PROJECT_SETTINGS } from "../../../domain/project-settings";
import { QUALITY_RULE_KINDS, type QualityRuleKind } from "../../../domain/quality";
import { NativeFs } from "../../../native/native-fs";
import { AGENT_DOCUMENT_MAX_BYTES } from "../../../shared/agent";
import * as AppErrors from "../../../shared/error";
import type { LogAppendPayload } from "../../../shared/log";
import type { ProofreadingWarning } from "../../../shared/proofreading/proofreading-types";
import type { TranslationFileGenerationResult } from "../../../shared/translation-generation";
import { workspace_execution } from "../../../test/agent-workspace-fixture";
import type { CacheReadPort } from "../../cache/cache-types";
import { LogWriter } from "../../log/log-manager";
import {
  has_agent_workspace_applied_changes,
  resolve_agent_workspace_writes,
} from "../../project/agent-workspace-write";
import type { ProjectContentService } from "../../project/project-content-service";
import { create_empty_quality_rule_block } from "../../project/project-data-reader";
import {
  project_knowledge_file,
  project_knowledge_fingerprint,
} from "../../project/project-knowledge";
import type { ProjectWriteStore } from "../../project/project-write-store";
import { AGENT_IMAGE_INPUT_MAX_BYTES, type AgentImageService } from "../agent-image-service";
import type { PackageSource } from "../package-source";
import {
  AGENT_WORKSPACE_CHANGE_PATHS,
  AGENT_WORKSPACE_PATHS,
  AGENT_WORKSPACE_QUALITY_CHANGE_PATHS,
  AGENT_WORKSPACE_QUALITY_ENTRY_PATHS,
} from "./paths";
import {
  AGENT_WORKSPACE_RUN_ROOT,
  AGENT_WORKSPACE_RUNTIME_POLICY,
  AGENT_WORKSPACE_WORK_ROOT,
} from "./runtime/policy";
import { AgentWorkspaceRunError } from "./runtime/runner";
import { AGENT_WORKSPACE_PROJECT_META_SCHEMA, AGENT_WORKSPACE_WARNING_SCHEMA } from "./schema";
import {
  AgentWorkspaceService,
  project_agent_workspace_warning,
  type AgentWorkspaceRunPort,
} from "./service";

const VALID_RUN = { script: "console.log(null);", timeoutMs: 180_000 };

describe("AgentWorkspaceService", () => {
  let temp_dir = "";
  beforeEach(() => {
    temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-agent-ws-"));
  });
  afterEach(() => {
    fs.rmSync(temp_dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("知识投影与指纹漂移，纯知识免审批、混合提交先审批再写入", async () => {
    const f = await create_fixture(temp_dir);
    const read_text = () =>
      fs.readFileSync(path.join(f.workspace_root, AGENT_WORKSPACE_PATHS.knowledge), "utf8");
    f.knowledge.stored = "old";
    await run_ws(f);
    expect(
      read_json(path.join(f.workspace_root, AGENT_WORKSPACE_PATHS.projectMeta))["knowledge"],
    ).toEqual({
      fp: project_knowledge_fingerprint("old"),
    });
    expect(read_text()).toBe("old");

    f.knowledge.stored = "new";
    write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGE_PATHS.knowledge.updates, [
      { text: "stale", fp: project_knowledge_fingerprint("old") },
    ]);
    expect(await f.service.apply_workspace()).toMatchObject({
      status: "rejected",
      rejected: [{ scope: "knowledge", reason: "fp_mismatch" }],
      destroyed: true,
    });
    f.revisions.knowledge = 2;
    await run_ws(f);
    expect(read_text()).toBe("new");

    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.knowledge.updates, [
      { text: "dec", fp: project_knowledge_fingerprint("new") },
    ]);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.items.updates, [
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: f.items[0]!.dst },
    ]);
    const approve = vi.fn(async () => {
      expect(f.write_store).not.toHaveBeenCalled();
    });
    expect(await f.service.apply_workspace(approve)).toMatchObject({
      status: "applied",
      applied: { knowledge: { updated: 1 } },
    });
    expect(approve).not.toHaveBeenCalled();

    f.write_store.mockClear();
    f.knowledge.stored = "dec";
    await run_ws(f);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.knowledge.updates, [
      { text: "mix", fp: project_knowledge_fingerprint("dec") },
    ]);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.items.updates, [
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "译文" },
    ]);
    expect(await f.service.apply_workspace(approve)).toMatchObject({
      status: "applied",
      applied: { knowledge: { updated: 1 }, items: { updated: 1 } },
    });
    expect(approve).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ knowledge: 1, items: 1 }),
    );
  });

  it("文件批次审批、绝对路径记录、整批拒绝、来源失败与提交后同步失败边界", async () => {
    const f = await create_fixture(temp_dir);
    const abs = path.join(temp_dir, "game");
    await run_ws(f);
    write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGE_PATHS.files.creates, [
      { source_path: abs },
      { source_path: "work/gen.txt" },
    ]);
    await f.service.apply_workspace();
    expect(f.apply_file_changes).toHaveBeenCalledWith(
      expect.objectContaining({ sourcePaths: [abs] }),
    );

    // 审批合计文件数，提交后销毁快照。
    await run_ws(f);
    write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGE_PATHS.files.creates, [
      { source_path: "uploads/in.txt" },
    ]);
    write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGE_PATHS.files.updates, [
      { file_path: "script.txt", sort: -1 },
    ]);
    const approve = vi.fn(async () => {
      expect(f.apply_file_changes).not.toHaveBeenCalled();
    });
    f.apply_file_changes.mockClear();
    expect(await f.service.apply_workspace(approve)).toMatchObject({
      status: "applied",
      destroyed: true,
    });
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ files: 4 }));
    expect(f.active_path()).toBe("");

    // 越界、过期与冲突整批拒绝且不请求审批。
    for (const kind of ["outside", "stale", "collision"] as const) {
      await run_ws(f);
      write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGE_PATHS.files.creates, [
        { source_path: kind === "outside" ? "uploads/../../bad.txt" : "work/in.txt" },
      ]);
      if (kind === "stale") f.revisions.files += 1;
      if (kind === "collision") {
        f.inspect_file_create.mockImplementationOnce(async ({ source_path }) => [
          { source_path, file_path: "SCRIPT.txt", source: { kind: "file" } },
        ]);
      }
      const no_approve = vi.fn();
      expect(await f.service.apply_workspace(no_approve)).toMatchObject({
        status: "rejected",
        destroyed: kind === "stale",
      });
      expect(no_approve).not.toHaveBeenCalled();
    }

    // 审批拒绝不准备来源；source_failed 与 committed_sync_failed 保留目录变化。
    await run_ws(f);
    write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGE_PATHS.files.creates, [
      { source_path: "work/in.txt" },
    ]);
    f.apply_file_changes.mockClear();
    await expect(
      f.service.apply_workspace(async () => {
        throw new Error("rejected");
      }),
    ).rejects.toThrow("rejected");
    expect(f.apply_file_changes).not.toHaveBeenCalled();

    f.apply_file_changes.mockResolvedValueOnce({
      kind: "source_failed",
      failures: [{ source_path: path.join(f.workspace_root, "work/in.txt"), message: "failed" }],
      directory_changes: ["game"],
    });
    expect(await f.service.apply_workspace()).toMatchObject({
      status: "rejected",
      destroyed: false,
      directory_changes: ["game"],
    });

    f.apply_file_changes.mockRejectedValueOnce(
      new AppErrors.AppError("data.committed_sync_failed", {
        public_details: { committed: true, source_operation: { directory_changes: ["game"] } },
      }),
    );
    await expect(f.service.apply_workspace()).rejects.toMatchObject({
      code: "data.committed_sync_failed",
      public_details: { source_operation: { directory_changes: ["game"] } },
    });
    expect(f.active_path()).toBe("");
  });

  it("原稿按需生成、复用、修订重建、取消与失败重试", async () => {
    const native = new NativeFs();
    const f = await create_fixture(temp_dir, native);
    const issues = path.join(f.workspace_root, AGENT_WORKSPACE_PATHS.sourceIssues);

    const controller = new AbortController();
    const cancel = new Error("cancel");
    f.read_asset_content.mockImplementationOnce(async () => {
      controller.abort(cancel);
      return Buffer.from("orig");
    });
    await expect(f.service.run(VALID_RUN, controller.signal)).rejects.toBe(cancel);
    expect(f.run).not.toHaveBeenCalled();

    f.read_asset_content.mockRejectedValueOnce(new Error("read failure"));
    await run_ws(f);
    expect(read_jsonl(issues)).toEqual([
      { asset_path: "script.txt", stage: "read", message: "read failure" },
    ]);

    const atomic_spy = vi.spyOn(native, "write_file_atomic").mockImplementationOnce(() => {
      throw new Error("issue write fail");
    });
    await expect(run_ws(f)).rejects.toMatchObject({
      public_details: { action: "workspace_run", phase: "prepare_workspace" },
    });
    atomic_spy.mockRestore();

    await run_ws(f);
    expect(read_jsonl(issues)).toEqual([]);
    const reads = f.read_asset_content.mock.calls.length;
    await run_ws(f);
    expect(f.read_asset_content).toHaveBeenCalledTimes(reads);

    f.revisions.files = 2;
    await run_ws(f);
    expect(f.read_asset_content).toHaveBeenCalledTimes(reads + 1);
    await f.service.close();
    await f.service.activate_chat("test0001", [], async () => {});
    expect(fs.existsSync(path.join(f.workspace_root, "sources"))).toBe(false);
    await run_ws(f);
    expect(f.read_asset_content).toHaveBeenCalledTimes(reads + 2);
  });

  it("脚本图片固定字节、支持工作区外文件、拒绝超限，失败仅携带摘要", async () => {
    const f = await create_fixture(temp_dir);
    const outside = path.join(temp_dir, "outside.webp");
    const oversized = path.join(temp_dir, "oversized.webp");
    fs.writeFileSync(outside, "outside");
    fs.writeFileSync(oversized, "");
    fs.truncateSync(oversized, AGENT_IMAGE_INPUT_MAX_BYTES + 1);

    f.run.mockImplementationOnce(async (req, signal) => {
      const file = path.join(req.workspacePath, "work", "页面 # %23.webp");
      fs.writeFileSync(file, "first");
      await req.emitImage!("work/页面 # %23.webp", signal);
      fs.writeFileSync(file, "second");
      await req.emitImage!("work/页面 # %23.webp", signal, { maxEdge: 3840 });
      fs.unlinkSync(file);
      await req.emitImage!(outside, signal);
      await expect(req.emitImage!(oversized, signal)).rejects.toThrow();
      return workspace_execution();
    });
    const res = await run_ws(f);
    expect(
      res.images.map(({ image }) => [Buffer.from(image.data, "base64").toString(), image.width]),
    ).toEqual([
      ["first", 1],
      ["second", 3840],
      ["outside", 1],
    ]);

    const limit = AGENT_WORKSPACE_RUNTIME_POLICY.imageCount;
    const img_path = "work/image.webp";
    f.run.mockImplementationOnce(async (req, signal) => {
      fs.writeFileSync(path.join(req.workspacePath, img_path), "image");
      for (let i = 0; i < limit; i++) await req.emitImage!(img_path, signal);
      await expect(req.emitImage!(img_path, signal)).rejects.toThrow(img_path);
      return workspace_execution();
    });
    expect((await run_ws(f)).images).toHaveLength(limit);

    f.run.mockImplementationOnce(async (req, signal) => {
      await req.emitImage!(img_path, signal);
      throw new AgentWorkspaceRunError("failed", { ...workspace_execution(), exitCode: 1 });
    });
    await expect(run_ws(f)).rejects.toMatchObject({
      public_details: { images: [{ path: img_path, mime_type: "image/webp" }] },
    });
  });

  it("文件入口描述、文档与图片预览、外部文件与脚本运行期互斥", async () => {
    const f = await create_file_fixture(temp_dir);
    expect(f.service.describe_file(f.href)).toMatchObject({
      kind: "file",
      preview: "markdown",
      name: "结果 # %23.md",
    });
    expect(f.service.describe_file("work/")).toMatchObject({ kind: "directory", preview: null });
    expect(f.service.describe_file(pathToFileURL(f.workspace_root).href)).toMatchObject({
      path: ".",
      kind: "directory",
    });

    for (const fmt of ["json", "jsonl"] as const) {
      const name = `data.${fmt.toUpperCase()}`;
      fs.writeFileSync(path.join(f.workspace_root, "work", name), '{"id":1}\n{bad');
      expect(f.service.describe_file(`work/${name}?v=1`)).toMatchObject({
        preview: fmt,
        path: `work/${name}`,
      });
      expect((await f.service.read_document(`work/${name}?v=1`)).content).toBe('{"id":1}\n{bad');
    }

    // UTF-16LE 探测、上传图片与外部文件预览，及脚本运行期互斥边界。
    fs.writeFileSync(
      f.file,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("# 结论", "utf16le")]),
    );
    expect(await f.service.read_document(`${f.href}#结论`)).toEqual({
      path: f.href,
      content: "# 结论",
    });
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const uploaded = await f.service.uploads.upload(
      "原名.png",
      new Blob([png]).stream(),
      new AbortController().signal,
    );
    expect(
      f.service.describe_file(uploaded.path.split("/").map(encodeURIComponent).join("/")),
    ).toMatchObject({ name: uploaded.name, preview: "image" });
    expect(await f.service.list_files()).toContainEqual({
      kind: "image",
      path: uploaded.path,
      size: uploaded.size,
    });

    const outside = path.join(temp_dir, "外部");
    fs.mkdirSync(outside);
    const ext_doc = path.join(outside, "报告.md");
    fs.writeFileSync(ext_doc, "外部译文");
    const ext_href = pathToFileURL(ext_doc).href;

    f.run.mockImplementationOnce(async () => {
      await expect(f.service.read_document(f.href)).rejects.toMatchObject({ code: "runtime.busy" });
      await expect(f.service.activate_path(f.href)).rejects.toMatchObject({ code: "runtime.busy" });
      await expect(f.service.activate_path("work/")).resolves.toEqual({ status: "opened" });
      await expect(f.service.read_document_image(uploaded.path)).resolves.toEqual({
        bytes: Buffer.from(png),
        mime: "image/png",
      });
      expect((await f.service.read_document(`${ext_href}#s`)).content).toBe("外部译文");
      await expect(f.service.activate_path(ext_href)).resolves.toEqual({ status: "opened" });
      expect(f.open_directory).toHaveBeenLastCalledWith(outside);
      return workspace_execution();
    });
    await run_ws(f);

    fs.writeFileSync(path.join(f.workspace_root, "work/data.bin"), "x");
    await expect(f.service.read_document("../outside.md")).rejects.toMatchObject({
      code: "request.validation_failed",
    });
    await expect(f.service.read_document("work/missing.md")).rejects.toMatchObject({
      code: "file.not_found",
    });
    await expect(f.service.read_document("work/data.bin")).rejects.toMatchObject({
      code: "file.invalid_structure",
    });
    fs.writeFileSync(f.file, Buffer.alloc(AGENT_DOCUMENT_MAX_BYTES + 1));
    await expect(f.service.read_document(f.href)).rejects.toMatchObject({
      code: "file.preview_too_large",
    });
  });

  it("内部链接与 URL 保存、取消、刷新与关闭失效，拒绝非法链接与写回工作区", async () => {
    const f = await create_file_fixture(temp_dir);
    const url = pathToFileURL(f.file).href;
    expect(f.service.describe_file(`${url}#s`)).toEqual(f.service.describe_file(f.href));
    await expect(f.service.activate_path(url)).resolves.toEqual({ status: "saved" });
    expect(fs.readFileSync(f.destination, "utf8")).toBe("报告");

    f.pick_save_path.mockResolvedValueOnce(null);
    await expect(f.service.activate_path(f.href)).resolves.toEqual({ status: "cancelled" });
    const cause = new Error("dialog failed");
    f.pick_save_path.mockRejectedValueOnce(cause);
    await expect(f.service.activate_path(f.href)).rejects.toMatchObject({
      code: "file.io_failed",
      cause,
    });

    // 普通快照刷新保留 work 链接；invalidate_links 与 close 使待保存链接失效。
    f.pick_save_path.mockImplementationOnce(async () => {
      f.revisions.items = 2;
      await run_ws(f);
      fs.writeFileSync(f.file, "定稿");
      return f.destination;
    });
    await expect(f.service.activate_path(f.href)).resolves.toEqual({ status: "saved" });
    expect(fs.readFileSync(f.destination, "utf8")).toBe("定稿");

    f.pick_save_path.mockImplementationOnce(async () => {
      f.service.invalidate_links();
      return f.destination;
    });
    await expect(f.service.activate_path(url)).rejects.toMatchObject({ code: "file.not_found" });

    // 非法链接与通过目录联接写回工作区均被拒绝。
    for (const bad of [
      undefined,
      "",
      "../out",
      "work/%2e%2e/out",
      "/tmp/a",
      "C:/a",
      "work\\a",
      "work/%00",
      "work/%ZZ",
      "file:///C:/bad%2Fa.md",
    ]) {
      await expect(f.service.activate_path(bad)).rejects.toMatchObject({
        code: "request.validation_failed",
      });
    }
    const alias = path.join(temp_dir, "ws-alias");
    fs.symlinkSync(f.workspace_root, alias, "junction");
    for (const target of [f.file, path.join(alias, "copy.md")]) {
      f.pick_save_path.mockResolvedValueOnce(target);
      await expect(f.service.activate_path(f.href)).rejects.toMatchObject({
        code: "request.validation_failed",
      });
    }

    // 跟随 work 内链接交付文件，关闭后重建同名文件不可复用旧链接。
    const outside = path.join(temp_dir, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(
      outside,
      path.join(f.workspace_root, "work/output"),
      process.platform === "win32" ? "junction" : "dir",
    );
    fs.writeFileSync(path.join(outside, "r.md"), "外部");
    await expect(f.service.activate_path("work/output/r.md")).resolves.toEqual({ status: "saved" });
    expect(fs.readFileSync(f.destination, "utf8")).toBe("外部");

    f.pick_save_path.mockImplementationOnce(async () => {
      await f.service.close();
      await f.service.activate_chat("test0001", [], async () => {});
      fs.mkdirSync(path.dirname(f.file), { recursive: true });
      fs.writeFileSync(f.file, "新文件");
      return path.join(temp_dir, "late.md");
    });
    await expect(f.service.activate_path(f.href)).rejects.toMatchObject({ code: "file.not_found" });
    expect(fs.existsSync(path.join(temp_dir, "late.md"))).toBe(false);
  });

  it("快照契约、扩展投影清理、目录恢复/冲突、work 保留与端口透传", async () => {
    const f = await create_fixture(temp_dir);
    f.items[0]!.extra_field = { nested: [1] };
    await run_ws(f);
    const active = f.active_path();
    expect(
      Check(
        AGENT_WORKSPACE_PROJECT_META_SCHEMA,
        read_json(path.join(active, AGENT_WORKSPACE_PATHS.projectMeta)),
      ),
    ).toBe(true);
    const items = read_jsonl(path.join(active, AGENT_WORKSPACE_PATHS.items));
    expect(items).toMatchObject([{ item_id: 1 }, { item_id: 2 }]);
    expect(items.every((i) => !("text_type" in i) && !("extra_field" in i))).toBe(true);
    for (const kind of QUALITY_RULE_KINDS) {
      expect(read_jsonl(path.join(active, AGENT_WORKSPACE_QUALITY_ENTRY_PATHS[kind]))).toHaveLength(
        1,
      );
    }

    // 历史 extra 清理、prompt null/"" 保留与警告投影契约。
    const extra_path = path.join(active, "items/extra.jsonl");
    fs.writeFileSync(extra_path, "legacy");
    for (const text of [null, ""] as const) {
      vi.spyOn(f.cache.prompts, "readBlock").mockReturnValueOnce({
        translation: { text, enabled: true, revision: 2 },
      });
      f.revisions.prompts += 1;
      await run_ws(f);
      expect(fs.existsSync(extra_path)).toBe(false);
      expect(read_json(path.join(f.active_path(), AGENT_WORKSPACE_PATHS.prompts))).toMatchObject({
        translation: { text },
      });
    }
    const warnings: ProofreadingWarning[] = [
      { code: "FOREIGN_CHAR_RESIDUE", target_field: "name_dst", fragments: ["かな"] },
    ];
    const projected = project_agent_workspace_warning({
      item_id: 1,
      row_id: "1",
      file_path: "a.txt",
      internal_file_path: null,
      row_number: 1,
      src: "原文",
      dst: "译文",
      name_src: "A",
      name_dst: "かな",
      status: "PROCESSED",
      glossary_applications: [],
      warnings,
    });
    expect(Check(AGENT_WORKSPACE_WARNING_SCHEMA, projected)).toBe(true);
    expect(
      Check(AGENT_WORKSPACE_WARNING_SCHEMA, {
        ...projected,
        warnings: [{ code: "SIMILARITY", target_field: "name_dst" }],
      }),
    ).toBe(false);

    // 清理旧 node_modules 链接、补齐变更目录、文件占用目录报错、透传 search/packageSource/onFilesGenerated。
    const modules = path.join(f.workspace_root, "node_modules");
    const deployed = path.join(temp_dir, "old-rt");
    fs.mkdirSync(deployed);
    fs.symlinkSync(deployed, modules, process.platform === "win32" ? "junction" : "dir");
    await f.service.activate_chat("test0001", [], async () => {});
    expect(fs.existsSync(modules)).toBe(false);
    await run_ws(f);

    const work_file = path.join(f.workspace_root, AGENT_WORKSPACE_WORK_ROOT, "state.json");
    fs.writeFileSync(work_file, "keep");
    fs.rmSync(path.join(f.workspace_root, "changes/prompts"), { recursive: true });
    const search = vi.fn(async () => ({
      status: 200,
      contentType: "application/json",
      body: "{}",
    }));
    const onFilesGenerated = vi.fn();
    f.generate_staging_files.mockResolvedValueOnce({
      accepted: true,
      output_path: "t",
      bilingual_output_path: "b",
      excluded_files: [],
    });
    f.run.mockImplementationOnce(async ({ generateFiles }) => {
      await generateFiles!();
      throw new Error("script failed");
    });
    await expect(
      f.service.run({ ...VALID_RUN, search, onFilesGenerated }, new AbortController().signal),
    ).rejects.toThrow();
    expect(onFilesGenerated).toHaveBeenCalledOnce();
    expect(f.run.mock.lastCall![0].search).toBe(search);
    expect(fs.readFileSync(work_file, "utf8")).toBe("keep");
    const sig = new AbortController().signal;
    await f.run.mock.lastCall![0].packageSource?.(sig);
    expect(f.package_sources.resolve).toHaveBeenCalledWith(sig);

    const changes_dir = path.join(f.workspace_root, "changes");
    fs.rmSync(changes_dir, { recursive: true });
    fs.writeFileSync(changes_dir, "conflict");
    await expect(run_ws(f)).rejects.toMatchObject({
      code: "file.io_failed",
      public_details: { operation: "mkdir" },
    });
    fs.unlinkSync(changes_dir);
    await expect(run_ws(f)).resolves.toBeDefined();
  });

  it("快照刷新、修订漂移与并行落盘失败清理屏障", async () => {
    // 1. 派生读取期间 revision 漂移拒绝生成混合快照。
    const f_drift = await create_fixture(temp_dir);
    const orig_query = f_drift.query_warnings.getMockImplementation()!;
    f_drift.query_warnings.mockImplementationOnce(async () => {
      const res = await orig_query();
      f_drift.revisions.items = 2;
      return res;
    });
    const before_files = fs.readdirSync(f_drift.workspace_root);
    await expect(run_ws(f_drift)).rejects.toMatchObject({
      public_details: { action: "workspace_run" },
    });
    expect(fs.readdirSync(f_drift.workspace_root)).toEqual(before_files);

    // 2. 低修订分区变化清空旧变更清单，读取失败保留完整旧快照，语言变化刷新快照。
    const f = await create_fixture(temp_dir);
    f.revisions.quality = 3;
    await run_ws(f);
    const prev = f.active_path();
    const change_file = path.join(prev, AGENT_WORKSPACE_CHANGE_PATHS.items.updates);
    fs.writeFileSync(change_file, "pending");
    f.revisions.items = 2;
    f.query_warnings.mockRejectedValueOnce(new Error("query failed"));
    await expect(run_ws(f)).rejects.toMatchObject({
      code: "runtime.internal_invariant",
      public_details: { phase: "prepare_snapshot" },
    });
    expect(f.active_path()).toBe(prev);
    await run_ws(f);
    expect(fs.readFileSync(change_file, "utf8")).toBe("");
    f.languages.target_language = "EN";
    f.revisions.project = 2;
    await run_ws(f);

    // 3. 并行落盘失败等待其它写入结算后再清理半成品。
    const native = new NativeFs();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let pending = false;
    let cleaned_early = false;
    const orig_write = native.write_file.bind(native);
    vi.spyOn(native, "write_file").mockImplementation(async (fp, c) => {
      if (fp.replaceAll("\\", "/").endsWith(AGENT_WORKSPACE_PATHS.knowledge)) {
        pending = true;
        started.resolve();
        await release.promise;
        await orig_write(fp, c);
        pending = false;
        return;
      }
      if (fp.endsWith(AGENT_WORKSPACE_PATHS.projectMeta)) {
        await started.promise;
        throw new Error("contract write failed");
      }
      await orig_write(fp, c);
    });
    const orig_rm = native.remove_async.bind(native);
    vi.spyOn(native, "remove_async").mockImplementation(async (t, o) => {
      if (pending) cleaned_early = true;
      await orig_rm(t, o);
    });
    const f_par = await create_fixture(temp_dir, native);
    const env_files = fs.readdirSync(f_par.workspace_root);
    const p = run_ws(f_par);
    await started.promise;
    await new Promise<void>((r) => setImmediate(r));
    release.resolve();
    await expect(p).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "contract write failed" }),
    });
    expect(cleaned_early).toBe(false);
    expect(fs.readdirSync(f_par.workspace_root).sort()).toEqual(env_files.sort());
  });

  it("脚本取消、错误与宿主故障保留工作文件、阶段与结构化回执", async () => {
    const f = await create_fixture(temp_dir);
    let doing: string | null = null;
    await run_ws(f);
    const work_file = path.join(f.workspace_root, AGENT_WORKSPACE_WORK_ROOT, "state.json");
    fs.writeFileSync(work_file, "state");

    for (const outcome of ["cancel", "script", "host"] as const) {
      const c = new AbortController();
      const err_obj =
        outcome === "script"
          ? new AgentWorkspaceRunError("脚本失败", workspace_execution({ completed: 1 }))
          : new Error("host disconnected");
      f.run.mockImplementationOnce(async () => {
        c.abort();
        throw outcome === "cancel" ? c.signal.reason : err_obj;
      });
      const err = await f.service.run(VALID_RUN, c.signal).catch((e: unknown) => e);
      if (outcome === "cancel") expect(err).toBe(c.signal.reason);
      else
        expect(err).toMatchObject({ cause: err_obj, public_details: { action: "workspace_run" } });
    }

    f.run.mockImplementationOnce(async (req) => {
      await req.doing!("检查章节");
      throw new AgentWorkspaceRunError("失败", {
        ...workspace_execution({ ok: 1 }, { msg: "err" }),
        exitCode: 1,
      });
    });
    await expect(
      f.service.run(
        {
          ...VALID_RUN,
          doing: async (t) => {
            doing = t;
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      public_details: { stdout: { content: { ok: 1 } }, stderr: { content: { msg: "err" } } },
    });
    expect(doing).toBe("检查章节");
    expect(path.posix.dirname(f.run.mock.lastCall![0].scriptPath)).toBe(AGENT_WORKSPACE_RUN_ROOT);
    expect(fs.readFileSync(work_file, "utf8")).toBe("state");

    f.run.mockRejectedValueOnce(
      Object.assign(new Error("no"), { code: "ENOENT", syscall: "realpath", path: "x" }),
    );
    await expect(run_ws(f)).rejects.toMatchObject({
      code: "file.not_found",
      public_details: { system_code: "ENOENT" },
    });
  });

  it("apply 完整边界：无变更、显式提交、部分成功、审批拒绝、冲突/无效指纹、漂移、数据库失败与同步失败", async () => {
    const f = await create_fixture(temp_dir);
    await run_ws(f);
    const work_file = path.join(f.workspace_root, AGENT_WORKSPACE_WORK_ROOT, "state.json");
    fs.writeFileSync(work_file, "state");

    // 1. 无变更免写。
    const approve = vi.fn(async () => undefined);
    await expect(f.service.apply_workspace(approve)).resolves.toMatchObject({
      status: "unchanged",
      destroyed: false,
    });
    expect(approve).not.toHaveBeenCalled();

    // 2. 冲突与无效指纹保留工作区。
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.items.updates, [
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "甲" },
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "乙" },
    ]);
    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "rejected",
      rejected: [{ scope: "items", id: 1, reason: "merge_conflict" }],
      destroyed: false,
    });

    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.items.updates, []);
    write_rows(f.active_path(), AGENT_WORKSPACE_QUALITY_CHANGE_PATHS.glossary.updates, [
      { id: "glossary-1", fp: "bad", dst: "姬" },
    ]);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.prompts.updates, [
      { kind: "translation", fp: "bad", text: "x" },
    ]);
    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "rejected",
      destroyed: false,
    });

    // 3. 审批拒绝与数据库失败保留工作区，重试提交销毁快照并保留 work。
    write_rows(f.active_path(), AGENT_WORKSPACE_QUALITY_CHANGE_PATHS.glossary.updates, [
      { id: "glossary-1", fp: quality_fp(f.active_path(), "glossary", "glossary-1"), dst: "姬" },
    ]);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.prompts.updates, [
      { kind: "translation", fp: prompt_fp(f.active_path(), "translation"), text: "新正文" },
    ]);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.items.updates, [
      { item_id: 2, fp: item_fp(f.active_path(), 2), dst: "译文-2" },
    ]);
    await expect(
      f.service.apply_workspace(async () => {
        throw new Error("denied");
      }),
    ).rejects.toThrow("denied");
    f.write_store.mockRejectedValueOnce(new Error("db fail"));
    await expect(f.service.apply_workspace()).rejects.toMatchObject({
      public_details: { action: "workspace_apply" },
    });
    expect(f.active_path()).not.toBe("");

    await expect(f.service.apply_workspace(approve)).resolves.toMatchObject({
      status: "applied",
      applied: {
        items: { updated: 1 },
        quality: { glossary: { updated: 1 } },
        prompts: { updated: ["translation"] },
      },
      destroyed: true,
    });
    expect(f.active_path()).toBe("");
    expect(fs.readFileSync(work_file, "utf8")).toBe("state");

    // 4. 部分成功销毁快照；提交后同步失败销毁快照；目标事实漂移销毁快照。
    await run_ws(f);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.items.updates, [
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "译文" },
    ]);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.prompts.updates, [
      { kind: "translation", fp: "AAAA", text: "坏" },
    ]);
    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "partial",
      destroyed: true,
    });

    await run_ws(f);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.items.updates, [
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "译文" },
    ]);
    f.write_store.mockRejectedValueOnce(
      new AppErrors.AppError("data.committed_sync_failed", { public_details: { committed: true } }),
    );
    await expect(f.service.apply_workspace()).rejects.toMatchObject({
      code: "data.committed_sync_failed",
    });
    expect(f.active_path()).toBe("");

    await run_ws(f);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGE_PATHS.items.updates, [
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "译文" },
    ]);
    f.items[0]!.dst = "外部译文";
    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "rejected",
      rejected: [{ scope: "items", id: 1, reason: "fp_mismatch" }],
      destroyed: true,
    });
    expect(f.active_path()).toBe("");
  });
});

async function run_ws(f: Awaited<ReturnType<typeof create_fixture>>) {
  return await f.service.run(VALID_RUN, new AbortController().signal);
}

async function create_fixture(temp_dir: string, native_fs?: NativeFs) {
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
  const languages: { source_language: "JA"; target_language: "ZH" | "EN" } = {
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
        quality: Object.fromEntries(
          QUALITY_RULE_KINDS.map((k) => [
            k,
            read_json_record(quality[k])["entries"] as JsonRecord[],
          ]),
        ),
        prompts: { translation: "翻译正文" },
      },
    });
    const destroyed =
      has_agent_workspace_applied_changes(outcome.applied) ||
      outcome.rejected.some((r) => r.reason === "fp_mismatch" || r.reason === "target_missing");
    return {
      applied: outcome.applied,
      rejected: outcome.rejected,
      destroyed,
      sectionRevisions: {
        ...revisions,
        ...(outcome.itemChanges.length ? { items: 2, proofreading: 2 } : {}),
        ...(outcome.qualityChanges.length ? { quality: 2 } : {}),
        ...(outcome.promptChanges.length ? { prompts: 2 } : {}),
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
  const prepare_image = vi.fn<AgentImageService["prepare"]>(async (bytes, _s, opts) => ({
    data: Buffer.from(bytes).toString("base64"),
    mimeType: "image/webp",
    width: opts?.maxEdge ?? 1,
    height: 1,
    originalWidth: 1,
    originalHeight: 1,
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
    directory_changes: [],
    files: {
      replaced: [],
      created: req.creates.map((e) => ({
        source_path: e.source_path,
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
    paths: { get_agent_workspace_root_dir: () => workspace_parent },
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
    items,
    read_asset_content,
    inspect_file_create,
    apply_file_changes,
    active_path: () =>
      fs.existsSync(path.join(workspace_root, AGENT_WORKSPACE_PATHS.projectMeta))
        ? workspace_root
        : "",
  };
}

const read_json = (p: string): JsonRecord => JSON.parse(fs.readFileSync(p, "utf8")) as JsonRecord;
const read_jsonl = (p: string): JsonRecord[] =>
  fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as JsonRecord);
const item_fp = (ws: string, id: number) =>
  read_json_string(
    read_jsonl(path.join(ws, AGENT_WORKSPACE_PATHS.items)).find((i) => i["item_id"] === id)?.["fp"],
  );
const quality_fp = (ws: string, kind: QualityRuleKind, id: string) =>
  read_json_string(
    read_jsonl(path.join(ws, AGENT_WORKSPACE_QUALITY_ENTRY_PATHS[kind])).find(
      (e) => e["id"] === id,
    )?.["fp"],
  );
const prompt_fp = (ws: string, kind: "translation" | "analysis") =>
  read_json_string(
    read_json_record(read_json(path.join(ws, AGENT_WORKSPACE_PATHS.prompts))[kind])["fp"],
  );
const write_rows = (ws: string, rel: string, rows: JsonRecord[]) =>
  fs.writeFileSync(
    path.join(ws, rel),
    rows.length === 0 ? "" : `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );

async function create_file_fixture(temp_dir: string) {
  const f = await create_fixture(temp_dir);
  const file = path.join(f.workspace_root, "work", "结果 # %23.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "报告");
  const destination = path.join(temp_dir, "saved.md");
  f.pick_save_path.mockResolvedValue(destination);
  return { ...f, file, destination, href: "work/%E7%BB%93%E6%9E%9C%20%23%20%2523.md" };
}
