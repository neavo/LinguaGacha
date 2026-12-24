import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Check } from "typebox/value";
import { QUALITY_RULE_KINDS } from "../../../domain/quality";
import { write_zip } from "../../../test/zip-fixture";
import { NativeFs } from "../../../native/native-fs";
import {
  AGENT_WORKSPACE_CHANGES,
  AGENT_WORKSPACE_PATHS,
  AGENT_WORKSPACE_QUALITY_ENTRY_PATHS,
} from "./paths";
import { AGENT_WORKSPACE_PROJECT_META_SCHEMA, AGENT_WORKSPACE_WARNING_SCHEMA } from "./schema";
import {
  create_fixture,
  run_ws,
  read_json,
  read_jsonl,
  VALID_RUN,
} from "../../../test/agent-workspace-service-fixture";

describe("AgentWorkspaceSnapshotStore", () => {
  it("原稿按需生成、复用、修订重建、取消与失败重试", async () => {
    const native = new NativeFs();
    const f = await create_fixture(native);
    const reopen = () => f.service.activate_chat("test0001", [], async () => {});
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

    // 文件排序等修订变化仍需核对内容，但不应重写未变原稿。
    const source = path.join(f.workspace_root, "sources/script.txt");
    fs.utimesSync(source, 1, 1);
    const original_time = fs.statSync(source).mtimeMs;
    f.revisions.files = 2;
    // 全部等待者在快照刷新时取消，下一次准备仍应复用内容未变的磁盘原稿。
    const pending = new AbortController();
    const preparing = f.service.run(VALID_RUN, pending.signal);
    pending.abort();
    await expect(preparing).rejects.toBe(pending.signal.reason);
    await run_ws(f);
    expect(fs.statSync(source).mtimeMs).toBe(original_time);
    expect(f.read_asset_content).toHaveBeenCalledTimes(reads + 1);
    // 同工程同修订重启会话直接复用磁盘原稿清单，不再重读数据库。
    await reopen();
    await run_ws(f);
    expect(f.read_asset_content).toHaveBeenCalledTimes(reads + 1);

    // 清单被破坏时安全回退全量重建。
    fs.writeFileSync(path.join(f.workspace_root, ".sources-manifest.json"), "{broken");
    await reopen();
    await run_ws(f);
    expect(f.read_asset_content).toHaveBeenCalledTimes(reads + 2);

    // 同修订部分资产失败后重试，仍保留先前已成功资产的清单记录供重启零重读复用。
    vi.spyOn(f.cache.files, "readFileEntries").mockReturnValue([
      { file_path: "script.txt", file_type: "TXT", sort_index: 0 },
      { file_path: "extra.txt", file_type: "TXT", sort_index: 1 },
    ]);
    f.revisions.files = 3;
    f.read_asset_content.mockImplementationOnce(async () => Buffer.from("源文件正文", "utf8"));
    f.read_asset_content.mockRejectedValueOnce(new Error("extra read fail"));
    await run_ws(f);
    expect(read_jsonl(issues)).toEqual([
      { asset_path: "extra.txt", stage: "read", message: "extra read fail" },
    ]);
    await run_ws(f);
    expect(read_jsonl(issues)).toEqual([]);
    const after_retry_reads = f.read_asset_content.mock.calls.length;
    await reopen();
    await run_ws(f);
    expect(f.read_asset_content).toHaveBeenCalledTimes(after_retry_reads);
  });

  it("移除展开不完整的归档时一并清除成功写出的成员和问题记录", async () => {
    const native = new NativeFs();
    const f = await create_fixture(native);
    const files = vi.spyOn(f.cache.files, "readFileEntries");
    files.mockReturnValueOnce([{ file_path: "book.epub", file_type: "EPUB", sort_index: 0 }]);
    f.read_asset_content.mockResolvedValueOnce(
      write_zip(
        new Map([
          ["a", "a"],
          ["b", "b"],
        ]),
      ),
    );
    const stream = native.create_write_stream.bind(native);
    vi.spyOn(native, "create_write_stream").mockImplementation((file) => {
      if (path.basename(file) === "b") throw new Error("disk full");
      return stream(file);
    });
    const archive = path.join(f.workspace_root, "sources/book.epub");
    await run_ws(f);
    expect(fs.existsSync(path.join(archive, "a"))).toBe(true);
    expect(
      read_jsonl(path.join(f.workspace_root, AGENT_WORKSPACE_PATHS.sourceIssues)),
    ).toMatchObject([{ member_path: "b", stage: "write" }]);
    f.revisions.files++;
    await run_ws(f);
    expect(fs.existsSync(archive)).toBe(false);
    expect(read_jsonl(path.join(f.workspace_root, AGENT_WORKSPACE_PATHS.sourceIssues))).toEqual([]);
  });

  it("按分区刷新数据集，保留未变分区清单和提示词空值语义", async () => {
    const f = await create_fixture();
    f.quality.glossary.enabled = true;
    f.quality.text_preserve.mode = "custom";
    f.quality.pre_replacement.enabled = true;
    f.quality.post_replacement.enabled = false;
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

    // 提示词变化会使共享指纹失效，清理相关清单，保留未变的条目和校对结果。
    const pending = path.join(active, AGENT_WORKSPACE_CHANGES.items.updates.path);
    const pending_rules = path.join(active, AGENT_WORKSPACE_CHANGES.quality_rules.updates.path);
    fs.writeFileSync(pending, "pending");
    fs.writeFileSync(pending_rules, "pending-rules");
    const warnings_calls = f.query_warnings.mock.calls.length;
    for (const [text, enabled] of [
      [null, false],
      ["", true],
    ] as const) {
      vi.spyOn(f.cache.prompts, "readBlock").mockReturnValueOnce({
        translation: { text, enabled, revision: 2 },
      });
      f.revisions.prompts += 1;
      await run_ws(f);
      expect(fs.readFileSync(pending, "utf8")).toBe("pending");
      expect(fs.existsSync(pending_rules)).toBe(false);
      expect(f.query_warnings).toHaveBeenCalledTimes(warnings_calls);
      expect(read_json(path.join(f.active_path(), AGENT_WORKSPACE_PATHS.prompts))).toMatchObject({
        translation: { text },
      });
      expect(
        read_json(path.join(f.active_path(), AGENT_WORKSPACE_PATHS.projectMeta))["quality_rules"],
      ).toMatchObject({
        glossary: true,
        text_preserve: "custom",
        pre_replacement: true,
        post_replacement: false,
        translation_prompt: enabled,
      });
    }
    const [warning] = read_jsonl(path.join(active, AGENT_WORKSPACE_PATHS.warnings));
    expect(Check(AGENT_WORKSPACE_WARNING_SCHEMA, warning)).toBe(true);
  });

  it("快照刷新、修订漂移与并行落盘失败清理屏障", async () => {
    // 1. 派生读取期间 revision 漂移拒绝生成混合快照。
    const f_drift = await create_fixture();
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
    const f = await create_fixture();
    f.revisions.quality = 3;
    await run_ws(f);
    const prev = f.active_path();
    const change_file = path.join(prev, AGENT_WORKSPACE_CHANGES.items.updates.path);
    fs.writeFileSync(change_file, "pending");
    // 改源语言会重算条目，待提交的质量规则仍然有效。
    const rules_file = path.join(prev, AGENT_WORKSPACE_CHANGES.quality_rules.updates.path);
    fs.writeFileSync(rules_file, "pending-rules");
    f.languages.source_language = "ALL";
    f.revisions.project++;
    f.revisions.items = 2;
    f.query_warnings.mockRejectedValueOnce(new Error("query failed"));
    await expect(run_ws(f)).rejects.toMatchObject({
      code: "runtime.internal_invariant",
      public_details: { phase: "prepare_snapshot" },
    });
    expect(f.active_path()).toBe(prev);
    await run_ws(f);
    expect(fs.existsSync(change_file)).toBe(false);
    expect(fs.readFileSync(rules_file, "utf8")).toBe("pending-rules");

    // 切换目标语言会使整批草稿失效。
    fs.writeFileSync(change_file, "pending");
    f.languages.target_language = "EN";
    f.revisions.project++;
    await run_ws(f);

    expect(fs.existsSync(change_file)).toBe(false);
    expect(fs.existsSync(rules_file)).toBe(false);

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
    const f_par = await create_fixture(native);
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
});
