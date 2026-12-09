import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import { NativeFs } from "../../native/native-fs";
import type { ProjectChangeEvent } from "../../shared/project-event";
import { AppPathService } from "../app/app-path-service";
import { AppSettingService } from "../app/app-setting-service";
import type { CacheReadPort } from "../cache/cache-types";
import { ProjectDatabase } from "../database/database-operations";
import type { ProjectCommittedChange } from "../project/project-committed-change";
import { create_empty_quality_rule_block } from "../project/project-data-reader";
import { adapt_project_change } from "../project/project-write-event-adapter";
import { ProjectWriteStore } from "../project/project-write-store";
import { ProjectOperationGate } from "../runtime-operation-gate";
import { QualityRuleService } from "./quality-rule-service";

describe("QualityRuleService", () => {
  const cleanup_paths: string[] = [];
  const cleanup_databases: ProjectDatabase[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanup_databases.length > 0) await cleanup_databases.pop()?.close();
    while (cleanup_paths.length > 0)
      fs.rmSync(cleanup_paths.pop()!, { force: true, recursive: true });
  });

  it("用户预设保存不泄露 entry_id、重命名/删除同步默认引用，拒绝非法名称与目录逃逸", async () => {
    const { service, settings } = create_service();
    const saved = service.save_rule_preset({
      rule_type: "glossary",
      name: "old",
      entries: [{ entry_id: "rule-1", src: "HP", dst: "生命值" }],
    });
    expect(JSON.parse(fs.readFileSync(saved.item.path ?? "", "utf-8"))).toEqual([
      { src: "HP", dst: "生命值", info: "", case_sensitive: false },
    ]);

    for (const op of [
      () => service.save_rule_preset({ rule_type: "glossary", name: "bad?", entries: [] }),
      () =>
        service.rename_rule_preset({
          rule_type: "glossary",
          virtual_id: "user:old.json",
          new_name: "CON",
        }),
      () => service.read_rule_preset({ rule_type: "glossary", virtual_id: "builtin:../demo.json" }),
      () =>
        service.read_rule_preset({ rule_type: "glossary", virtual_id: "builtin:folder/demo.json" }),
      () =>
        service.read_rule_preset({
          rule_type: "glossary",
          virtual_id: "builtin:folder\\demo.json",
        }),
    ]) {
      expect(op).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    }
    await expect(
      service.delete_rule_preset({ rule_type: "glossary", virtual_id: "builtin:demo.json" }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });

    settings.update_app_settings({ glossary_default_preset: "user:old.json" });
    const renamed = service.rename_rule_preset({
      rule_type: "glossary",
      virtual_id: "user:old.json",
      new_name: "new",
    });
    expect(renamed.user_presets.map((i) => i.virtual_id)).toEqual(["user:new.json"]);
    expect(renamed.settings.glossary_default_preset).toBe("user:new.json");

    const deleted = await service.delete_rule_preset({
      rule_type: "glossary",
      virtual_id: "user:new.json",
    });
    expect(deleted.user_presets).toEqual([]);
    expect(deleted.settings.glossary_default_preset).toBe("");
    expect(settings.read_setting().glossary_default_preset).toBe("");
  });

  it("预设重命名/删除的设置写入失败回滚原文件，暂存清理失败保留已提交结果", async () => {
    for (const op of ["rename", "delete"] as const) {
      const { service, settings } = create_service();
      service.save_rule_preset({ rule_type: "text_preserve", name: "old", entries: [] });
      settings.update_app_settings({ text_preserve_default_preset: "user:old.json" });
      vi.spyOn(settings, "update_app_settings").mockImplementationOnce(() => {
        throw new Error("disk full");
      });
      const req = { rule_type: "text_preserve", virtual_id: "user:old.json", new_name: "new" };
      await expect(
        Promise.resolve().then(() =>
          op === "rename" ? service.rename_rule_preset(req) : service.delete_rule_preset(req),
        ),
      ).rejects.toThrow("disk full");
      expect(service.list_rule_presets(req).user_presets.map((i) => i.virtual_id)).toEqual([
        "user:old.json",
      ]);
      expect(settings.read_setting().text_preserve_default_preset).toBe("user:old.json");
    }

    const { service, settings, native_fs } = create_service();
    service.save_rule_preset({ rule_type: "glossary", name: "old", entries: [] });
    settings.update_app_settings({ glossary_default_preset: "user:old.json" });
    vi.spyOn(native_fs, "remove_async").mockImplementationOnce(async () => {
      settings.update_app_settings({ glossary_default_preset: "user:other.json" });
      throw new Error("cleanup failed");
    });
    await expect(
      service.delete_rule_preset({ rule_type: "glossary", virtual_id: "user:old.json" }),
    ).rejects.toMatchObject({ code: "data.committed_sync_failed" });
    expect(service.list_rule_presets({ rule_type: "glossary" }).user_presets).toEqual([]);
    expect(settings.read_setting().glossary_default_preset).toBe("user:other.json");
  });

  it("读取内置预设兼容 BOM、text_preserve 目录与 entry_id 避碰，导入导出保持契约", async () => {
    const { service, app_root } = create_service();
    const glossary_dir = path.join(app_root, "builtin", "glossary", "preset");
    const tp_dir = path.join(app_root, "builtin", "text_preserve", "preset");
    fs.mkdirSync(glossary_dir, { recursive: true });
    fs.mkdirSync(tp_dir, { recursive: true });
    fs.writeFileSync(path.join(glossary_dir, "demo.json"), '\uFEFF[{"src":"A","dst":"甲"}]');
    fs.writeFileSync(path.join(tp_dir, "renpy.json"), '[{"src":"\\\\[[^\\\\]]+\\\\]"}]');

    let calls = 0;
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(((val: Uint8Array) => {
      val.fill(calls++ === 0 ? 0 : 1);
      return val;
    }) as typeof globalThis.crypto.getRandomValues);
    expect(
      service.read_rule_preset({ rule_type: "glossary", virtual_id: "builtin:demo.json" }),
    ).toEqual({
      entries: [{ entry_id: "111111", src: "A", dst: "甲", info: "", case_sensitive: false }],
    });
    expect(
      service.read_rule_preset({ rule_type: "text_preserve", virtual_id: "builtin:renpy.json" }),
    ).toEqual({
      entries: [{ entry_id: expect.any(String), src: "\\[[^\\]]+\\]", info: "" }],
    });

    const json_path = path.join(app_root, "rules.JSON");
    const text_path = path.join(app_root, "rules.txt");
    const actors_path = path.join(app_root, "actors.json");
    fs.writeFileSync(json_path, '[{"src":"HP","dst":"生命值"}]');
    fs.writeFileSync(text_path, "HP=生命值");
    fs.writeFileSync(actors_path, JSON.stringify([null, { id: 7, name: "勇者" }]));

    await expect(
      service.import_rules({ rule_type: "glossary", path: json_path }),
    ).resolves.toMatchObject({
      entries: [{ entry_id: expect.any(String), src: "HP", dst: "生命值" }],
    });
    await expect(service.import_rules({ rule_type: "glossary", path: text_path })).resolves.toEqual(
      {
        entries: [],
      },
    );
    await expect(service.import_rules({ rule_type: "glossary", path: "" })).resolves.toEqual({
      entries: [],
    });
    await expect(
      service.import_rules({ rule_type: "glossary", path: actors_path }),
    ).rejects.toMatchObject({
      code: "request.validation_failed",
    });
    await expect(
      service.export_rules({
        rule_type: "glossary",
        path: path.join(app_root, "exports", "rules.xlsx"),
        entries: [{ entry_id: "hp", src: "HP", dst: "生命值" }],
      }),
    ).resolves.toEqual({ path: path.join(app_root, "exports", "rules.json").replace(/\\/gu, "/") });
  });

  it("工程写入口原子提交条目与 meta、校验 entry_id 与修订冲突，任务忙碌仅阻断工程写", async () => {
    const { service, database, lg_path, publish } = await create_workbench_service();
    expect(service.query({ rule_type: "glossary" })).toMatchObject({
      qualityRule: { enabled: true, entries: [{ entry_id: "000000", src: "HP", dst: "生命值" }] },
      sectionRevisions: { quality: 0 },
    });

    for (const invalid of [
      {
        rule_type: "glossary",
        expected_section_revisions: { quality: 0 },
        entries: [{ src: "HP", dst: "生命值" }],
      },
      {
        rule_type: "glossary",
        expected_revision: 0,
        expected_section_revisions: { quality: 0 },
        entries: [],
      },
    ]) {
      await expect(service.update(invalid as JsonRecord)).rejects.toMatchObject({
        code: "request.validation_failed",
      });
    }

    await expect(
      service.update({
        rule_type: "glossary",
        expected_section_revisions: { quality: 0 },
        entries: [{ entry_id: "hp", src: "HP", dst: "生命值" }],
        meta: { enabled: false },
      }),
    ).resolves.toMatchObject({
      accepted: true,
      changes: [{ source: "quality_rule_update", sectionRevisions: { quality: 1 } }],
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await database.get_all_meta(lg_path)).toMatchObject({
      glossary_enable: false,
      "quality_rule_revision.glossary": 1,
    });
    expect(await database.get_rules(lg_path, "glossary")).toEqual([
      { entry_id: "hp", src: "HP", dst: "生命值", info: "", case_sensitive: false },
    ]);

    publish.mockClear();
    await expect(
      service.update({
        rule_type: "glossary",
        expected_section_revisions: { quality: 0 },
        entries: [],
      }),
    ).rejects.toMatchObject({ code: "data.revision_conflict" });
    expect(publish).not.toHaveBeenCalled();

    const busy = await create_workbench_service("batch_translation");
    await expect(
      busy.service.update({
        rule_type: "glossary",
        entries: [],
        expected_section_revisions: { quality: 0 },
      }),
    ).rejects.toMatchObject({ code: "runtime.busy" });
    expect(() =>
      busy.service.save_rule_preset({ rule_type: "glossary", name: "busy-allowed", entries: [] }),
    ).not.toThrow();
  });

  function create_service() {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-quality-test-"));
    cleanup_paths.push(app_root);
    const paths = new AppPathService({
      appRoot: app_root,
      builtinRoot: path.join(app_root, "builtin"),
      env: {},
      platform: process.platform,
    });
    paths.get_data_root();
    const settings = new AppSettingService(paths);
    const native_fs = new NativeFs();
    const service = new QualityRuleService(
      paths,
      settings,
      "fixture.lg",
      new ProjectWriteStore(null as unknown as ProjectDatabase, vi.fn(), null),
      new ProjectOperationGate(),
      create_cache(),
      native_fs,
    );
    return { service, app_root, settings, native_fs };
  }

  async function create_workbench_service(owner: "batch_translation" | null = null) {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-quality-wb-"));
    cleanup_paths.push(app_root);
    const database = new ProjectDatabase("1.0.0");
    cleanup_databases.push(database);
    const lg_path = path.join(app_root, "quality.lg");
    await database.create_project(lg_path);
    const paths = new AppPathService({
      appRoot: app_root,
      builtinRoot: path.join(app_root, "builtin"),
      env: {},
      platform: process.platform,
    });
    const publish = vi.fn((payload: ProjectCommittedChange): ProjectChangeEvent =>
      adapt_project_change(lg_path, payload)!,
    );
    const gate = new ProjectOperationGate();
    if (owner) gate.begin_runtime(owner);
    return {
      service: new QualityRuleService(
        paths,
        new AppSettingService(paths),
        lg_path,
        new ProjectWriteStore(database, vi.fn(), publish),
        gate,
        create_cache(),
      ),
      database,
      lg_path,
      publish,
    };
  }

  function create_cache(): CacheReadPort {
    return {
      readSectionRevisions: () => ({ quality: 0 }),
      quality: {
        readBlock: () => ({
          ...create_empty_quality_rule_block(),
          glossary: {
            enabled: true,
            mode: "off",
            revision: 0,
            entries: [
              { entry_id: "000000", src: "HP", dst: "生命值", info: "", case_sensitive: false },
            ],
          },
        }),
      },
      items: { readItems: () => [] },
    } as unknown as CacheReadPort;
  }
});
