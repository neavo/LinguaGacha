import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { read_json_record, read_json_string } from "../../../domain/json";
import type { QualityRuleKind } from "../../../domain/quality";
import * as AppErrors from "../../../shared/error";
import { NativeFs } from "../../../native/native-fs";
import { workspace_execution } from "../../../test/agent-workspace-fixture";
import { AGENT_IMAGE_INPUT_MAX_BYTES } from "../../../shared/agent-image";
import {
  AGENT_WORKSPACE_CHANGES,
  AGENT_WORKSPACE_PATHS,
  AGENT_WORKSPACE_QUALITY_ENTRY_PATHS,
} from "./paths";
import {
  AGENT_WORKSPACE_RUN_ROOT,
  AGENT_WORKSPACE_RUNTIME_POLICY,
  AGENT_WORKSPACE_WORK_ROOT,
} from "./runtime/policy";
import { AgentWorkspaceRunError } from "./runtime/runner";
import {
  create_fixture,
  run_ws,
  read_json,
  read_jsonl,
  VALID_RUN,
  item_fp,
  write_rows,
} from "../../../test/agent-workspace-service-fixture";

describe("AgentWorkspaceService", () => {
  it("文件批次前置校验、绝对路径记录、整批拒绝、来源失败与提交后同步失败边界", async () => {
    const f = await create_fixture();
    const abs = path.join(f.temp_dir, "game");
    await run_ws(f);
    write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGES.files.creates.path, [
      { source_path: abs },
      { source_path: "work/gen.txt" },
    ]);
    // 错误指纹阻止整批准备来源，修复后文件与知识一并提交。
    const text = "本地资料";
    write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGES.knowledge.updates.path, [
      { fp: "wrong", text },
    ]);
    expect(await f.service.apply_workspace()).toMatchObject({
      status: "rejected",
      rejected: [{ scope: "knowledge", op: "update", reason: "invalid_change" }],
      cleared: false,
    });
    expect(f.apply_file_changes).not.toHaveBeenCalled();

    const fp = read_json_string(
      read_json_record(
        read_json(path.join(f.active_path(), AGENT_WORKSPACE_PATHS.projectMeta))["knowledge"],
      )["fp"],
    );
    write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGES.knowledge.updates.path, [{ fp, text }]);
    expect(await f.service.apply_workspace()).toMatchObject({
      status: "applied",
      applied: { knowledge: { updated: 1 } },
      revisions: { files: 2 },
      cleared: true,
    });
    expect(f.apply_file_changes).toHaveBeenCalledWith(
      expect.objectContaining({ sourcePaths: [abs], knowledgeUpdate: { fp, text } }),
    );

    expect(
      fs.existsSync(path.join(f.workspace_root, AGENT_WORKSPACE_CHANGES.files.creates.path)),
    ).toBe(false);

    // 越界、过期与冲突整批拒绝且不进入来源准备。
    f.apply_file_changes.mockClear();
    for (const kind of ["outside", "stale", "collision"] as const) {
      await run_ws(f);
      write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGES.files.creates.path, [
        { source_path: kind === "outside" ? "uploads/../../bad.txt" : "work/in.txt" },
      ]);
      if (kind === "stale") f.revisions.files += 1;
      if (kind === "collision") {
        f.inspect_file_create.mockImplementationOnce(async ({ source_path }) => [
          { source_path, file_path: "SCRIPT.txt", source: { kind: "file" } },
        ]);
      }
      expect(await f.service.apply_workspace()).toMatchObject({
        status: "rejected",
        cleared: kind === "stale",
      });
      expect(f.apply_file_changes).not.toHaveBeenCalled();
    }

    // 来源失败和提交后同步失败都要报告已改动的目录。
    await run_ws(f);
    write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGES.files.creates.path, [
      { source_path: "work/in.txt" },
    ]);
    write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGES.files.replaces.path, [
      { file_path: "script.txt", source_path: "work/in.txt", inheritance_mode: "inherit" },
    ]);
    const replace_source = path.join(f.workspace_root, "work/in.txt");
    f.inspect_file_create.mockResolvedValueOnce([
      { source_path: replace_source, file_path: "in.txt", source: { kind: "file" } },
    ]);
    f.inspect_sources.mockResolvedValueOnce([
      {
        source_path: replace_source,
        files: [{ path: replace_source, file_path: "in.txt", kind: "file", file_type: "TXT" }],
        godot_packs: [],
        failures: [],
      },
    ]);
    f.apply_file_changes.mockResolvedValueOnce({
      kind: "source_failed",
      failures: [
        { op: "create", record: 0, message: "failed" },
        { op: "replace", record: 0, message: "replace failed" },
      ],
      directory_changes: ["game"],
    });
    expect(await f.service.apply_workspace()).toMatchObject({
      status: "rejected",
      cleared: false,
      directory_changes: ["game"],
      rejected: [
        { op: "create", line: 1, source_path: "work/in.txt" },
        { op: "replace", line: 1, file_path: "script.txt", source_path: "work/in.txt" },
      ],
    });
    write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGES.files.replaces.path, []);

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

  it("脚本图片固定字节、支持工作区外文件、拒绝超限，失败仅携带摘要", async () => {
    const f = await create_fixture();
    const outside = path.join(f.temp_dir, "outside.webp");
    const oversized = path.join(f.temp_dir, "oversized.webp");
    fs.writeFileSync(outside, "outside");
    fs.writeFileSync(oversized, "");
    fs.truncateSync(oversized, AGENT_IMAGE_INPUT_MAX_BYTES + 1);

    f.run.mockImplementationOnce(async (req, signal) => {
      const file = path.join(req.workspacePath, "work", "页面 # %23.webp");
      fs.writeFileSync(file, "first");
      await req.emitImage!("work/页面 # %23.webp", signal);
      fs.writeFileSync(file, "second");
      await req.emitImage!("work/页面 # %23.webp", signal);
      fs.unlinkSync(file);
      await req.emitImage!(outside, signal);
      await expect(req.emitImage!(oversized, signal)).rejects.toThrow();
      return workspace_execution();
    });
    const res = await run_ws(f);
    expect(res.images.map(({ image }) => Buffer.from(image.data, "base64").toString())).toEqual([
      "first",
      "second",
      "outside",
    ]);

    f.run.mockImplementationOnce(async (req, signal) => {
      await req.emitImage!(outside, signal);
      throw new AgentWorkspaceRunError("failed", { ...workspace_execution(), exitCode: 1 });
    });
    await expect(run_ws(f)).rejects.toMatchObject({
      public_details: { images: [{ path: outside, mime_type: "image/webp" }] },
    });
  });

  it("恢复变更目录并透传搜索、包源与生成通知", async () => {
    const f = await create_fixture();
    await run_ws(f);
    const work_file = path.join(f.workspace_root, AGENT_WORKSPACE_WORK_ROOT, "state.json");
    fs.writeFileSync(work_file, "keep");
    const entry = path.join(f.workspace_root, AGENT_WORKSPACE_RUN_ROOT, "script.mjs");
    expect(createRequire(entry).resolve("#work/state.json")).toBe(work_file);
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
    expect(fs.existsSync(path.join(f.workspace_root, "changes/prompts"))).toBe(true);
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

  it("脚本取消、错误与宿主故障保留工作文件、阶段与结构化回执", async () => {
    const f = await create_fixture();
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

  it("apply 完整边界：无变更、显式提交、部分成功、冲突/无效指纹、漂移、数据库失败与同步失败", async () => {
    const native = new NativeFs();
    const f = await create_fixture(native);
    await run_ws(f);
    const work_file = path.join(f.workspace_root, AGENT_WORKSPACE_WORK_ROOT, "state.json");
    fs.writeFileSync(work_file, "state");

    // 空清单不进入事务。
    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "unchanged",
      cleared: false,
    });
    expect(f.write_store).not.toHaveBeenCalled();

    // 冲突与无效指纹保留清单。
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.items.updates.path, [
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "甲" },
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "乙" },
    ]);
    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "rejected",
      rejected: [{ scope: "items", id: 1, reason: "merge_conflict" }],
      cleared: false,
    });

    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.items.updates.path, []);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.glossary.updates.path, [
      { id: "glossary-1", fp: "bad", dst: "姬" },
    ]);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.prompts.updates.path, [
      { kind: "translation", fp: "bad", text: "x" },
    ]);
    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "rejected",
      rejected: [
        { scope: "quality", kind: "glossary", id: "glossary-1", reason: "invalid_change" },
        { scope: "prompts", kind: "translation", reason: "invalid_change" },
      ],
      cleared: false,
    });

    // 数据库失败可重试，提交成功后只清空清单。
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.glossary.updates.path, [
      { id: "glossary-1", fp: quality_fp(f.active_path(), "glossary", "glossary-1"), dst: "姬" },
    ]);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.prompts.updates.path, [
      { kind: "translation", fp: prompt_fp(f.active_path(), "translation"), text: "新正文" },
    ]);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.items.updates.path, [
      { item_id: 2, fp: item_fp(f.active_path(), 2), dst: "译文-2" },
    ]);
    f.write_store.mockRejectedValueOnce(new Error("db fail"));
    await expect(f.service.apply_workspace()).rejects.toMatchObject({
      public_details: { action: "workspace_apply" },
    });
    expect(f.active_path()).not.toBe("");

    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "applied",
      applied: {
        items: { updated: 1 },
        quality: { glossary: { updated: 1 } },
        prompts: { updated: ["translation"] },
      },
      cleared: true,
    });
    expect(
      fs.existsSync(path.join(f.workspace_root, AGENT_WORKSPACE_CHANGES.items.updates.path)),
    ).toBe(false);
    expect(f.active_path()).not.toBe("");
    expect(fs.readFileSync(work_file, "utf8")).toBe("state");

    // 部分成功清空清单，同步失败后先重建快照，外部改动保留漂移原因。
    await run_ws(f);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.items.updates.path, [
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "译文" },
    ]);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.prompts.updates.path, [
      { kind: "translation", fp: "AAAA", text: "坏" },
    ]);
    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "partial",
      cleared: true,
    });

    await run_ws(f);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.items.updates.path, [
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "译文" },
    ]);
    vi.spyOn(native, "remove_async").mockRejectedValueOnce(new Error("cleanup failed"));
    await expect(f.service.apply_workspace()).rejects.toMatchObject({
      code: "data.committed_sync_failed",
      public_details: { committed: true },
    });
    await expect(f.service.apply_workspace()).rejects.toMatchObject({
      public_details: { action: "workspace_run" },
    });

    await run_ws(f);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.items.updates.path, [
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "译文" },
    ]);
    f.items[0]!.dst = "外部译文";
    f.revisions.items += 1;
    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "rejected",
      rejected: [{ scope: "items", id: 1, reason: "fp_mismatch" }],
      cleared: true,
    });
    expect(
      fs.existsSync(path.join(f.workspace_root, AGENT_WORKSPACE_CHANGES.items.updates.path)),
    ).toBe(false);
  });

  it("状态变更直接入事务，外部切换保护模式使整组指纹失效", async () => {
    const f = await create_fixture();
    await run_ws(f);
    const rules_fp = quality_rules_fp(f.active_path());
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.quality_rules.updates.path, [
      { fp: rules_fp, text_preserve: "custom", translation_prompt: false },
    ]);
    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "applied",
      applied: { quality_rules: { text_preserve: "custom", translation_prompt: false } },
      cleared: true,
    });

    await run_ws(f);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.quality_rules.updates.path, [
      { fp: quality_rules_fp(f.active_path()), glossary: false },
    ]);
    f.quality.text_preserve.mode = "custom";
    f.revisions.quality += 1;
    await expect(f.service.apply_workspace()).resolves.toMatchObject({
      status: "rejected",
      rejected: [{ scope: "quality_rules", op: "update", reason: "fp_mismatch" }],
      cleared: true,
    });
  });

  it("子代理共享准备，取消单个等待者不影响并行脚本，全部退出后才能提交", async () => {
    const f = await create_fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.run.mockImplementation(async () => {
      if (f.run.mock.calls.length === 2) entered.resolve();
      await release.promise;
      return workspace_execution();
    });

    const cancel = new AbortController();
    const first = f.service.run(VALID_RUN, cancel.signal);
    const workDirs = ["work/subagents/one", "work/subagents/two"];
    const scripts = Promise.all(
      workDirs.map((workDir) =>
        f.service.run({ ...VALID_RUN, subagent: { workDir } }, new AbortController().signal),
      ),
    );
    cancel.abort();
    await expect(first).rejects.toBe(cancel.signal.reason);

    try {
      await Promise.race([entered.promise, scripts]);
      expect(f.read_asset_content).toHaveBeenCalledOnce();
      await expect(f.service.apply_workspace()).rejects.toMatchObject({ code: "runtime.busy" });
      for (const workDir of workDirs) {
        const [request] = f.run.mock.calls.find(
          ([req]) => req.workDirectory === path.join(f.workspace_root, workDir),
        )!;
        expect(path.posix.dirname(request.scriptPath)).toBe(`${workDir}/runs`);
        expect(request.generateFiles).toBeUndefined();
        expect(request.doing).toBeUndefined();
      }
    } finally {
      release.resolve();
      await scripts;
    }
    await expect(f.service.apply_workspace()).resolves.toMatchObject({ status: "unchanged" });
  });

  it("超大 apply 回执完整落盘 work/runs 并返回有界摘要，落盘失败降级且不破坏已提交事务", async () => {
    const native = new NativeFs();
    const f = await create_fixture(native);
    await run_ws(f);

    // 制造大量非法 status 变更行（含 1 条合法条目），触发超 16 KiB 回执与部分提交。
    const invalid_rows = Array.from({ length: 400 }, (_, i) => ({
      item_id: 100 + i,
      fp: "deadbeef",
      status: "RULE_SKIPPED",
    }));
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.items.updates.path, [
      { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "译文-1" },
      ...invalid_rows,
    ]);

    const summary = await f.service.apply_workspace();
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(
      AGENT_WORKSPACE_RUNTIME_POLICY.inlineApplyReceiptBytes,
    );
    expect(summary).toMatchObject({
      status: "partial",
      applied: { items: { updated: 1 } },
      cleared: true,
      truncated: true,
      rejected_total: 400,
    });
    const receipt_file = summary["receipt_file"];
    expect(typeof receipt_file).toBe("string");
    expect(path.posix.dirname(receipt_file as string)).toBe(AGENT_WORKSPACE_RUN_ROOT);
    expect((receipt_file as string).endsWith(".apply.json")).toBe(true);
    expect(summary["rejected"]).toEqual([
      expect.objectContaining({
        scope: "items",
        op: "update",
        reason: "invalid_change",
        path: "/status",
        count: 400,
      }),
    ]);
    const full = read_json(path.join(f.workspace_root, receipt_file as string));
    expect(full).toMatchObject({
      status: "partial",
      applied: { items: { updated: 1 } },
      cleared: true,
    });
    expect(full["rejected"]).toHaveLength(400);

    // 落盘失败时记录告警、省略 `receipt_file` 并仍返回有界摘要，已提交写入保持生效。
    await run_ws(f);
    write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.items.updates.path, [
      { item_id: 2, fp: item_fp(f.active_path(), 2), dst: "译文-2" },
      ...invalid_rows,
    ]);
    f.log_append.mockClear();
    const write_spy = vi
      .spyOn(native, "write_file")
      .mockRejectedValueOnce(new Error("ENOSPC: disk full"));
    try {
      const degraded = await f.service.apply_workspace();
      expect(Buffer.byteLength(JSON.stringify(degraded))).toBeLessThanOrEqual(
        AGENT_WORKSPACE_RUNTIME_POLICY.inlineApplyReceiptBytes,
      );
      expect(degraded).toMatchObject({
        status: "partial",
        applied: { items: { updated: 1 } },
        cleared: true,
        truncated: true,
        rejected_total: 400,
      });
      expect(degraded).not.toHaveProperty("receipt_file");
      expect(f.write_store).toHaveBeenLastCalledWith(
        expect.objectContaining({
          batch: expect.objectContaining({
            items: [expect.objectContaining({ item_id: 2, update: { dst: "译文-2" } })],
          }),
        }),
      );
      expect(
        fs.existsSync(path.join(f.active_path(), AGENT_WORKSPACE_CHANGES.items.updates.path)),
      ).toBe(false);
      expect(f.log_append).toHaveBeenCalledWith(
        expect.objectContaining({ level: "warning", source: "agent_workspace" }),
      );
    } finally {
      write_spy.mockRestore();
    }
  });
});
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
const quality_rules_fp = (ws: string) =>
  read_json_string(
    read_json_record(read_json(path.join(ws, AGENT_WORKSPACE_PATHS.projectMeta))["quality_rules"])[
      "fp"
    ],
  );
