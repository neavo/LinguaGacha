import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { build_translation_output_format } from "../../shared/text/translation-output-format";
import { AppPathService } from "../app/app-path-service";
import { AppSettingService } from "../app/app-setting-service";
import type { CacheReadPort } from "../cache/cache-types";
import { ProjectDatabase } from "../database/database-operations";
import type { ProjectCommittedChange } from "../project/project-committed-change";
import {
  adapt_project_change,
  type ProjectChangePublisher,
} from "../project/project-write-event-adapter";
import { ProjectWriteStore } from "../project/project-write-store";
import { ProjectOperationGate } from "../runtime-operation-gate";
import { QualityPromptService } from "./quality-prompt-service";

describe("QualityPromptService", () => {
  const cleanup_paths: string[] = [];
  const cleanup_databases: ProjectDatabase[] = [];

  afterEach(async () => {
    while (cleanup_databases.length > 0) await cleanup_databases.pop()?.close();
    while (cleanup_paths.length > 0)
      fs.rmSync(cleanup_paths.pop()!, { recursive: true, force: true });
  });

  it("覆盖正文持久化往返、发布事件，重置删除记录并导出当前默认正文", async () => {
    const database = new ProjectDatabase("1.0.0");
    cleanup_databases.push(database);
    const project_path = path.join(create_temp_dir(), "overrides.lg");
    const { service, app_root, published } = create_service(database, null, project_path);
    await database.create_project(project_path);
    const default_path = write_template(app_root, "默认第一版");
    expect(await database.get_rule_text(project_path, "translation_prompt")).toBeNull();

    let revision = 0;
    const output = path.join(app_root, "export.txt");
    for (const text of ["默认第一版", "", null]) {
      await service.save({
        text,
        enabled: true,
        expected_section_revisions: { prompts: revision++ },
      });
      await database.close();
      expect(await database.get_rule_text(project_path, "translation_prompt")).toBe(text);
      fs.writeFileSync(default_path, "默认第二版");
      await service.export({ path: output });
      expect(fs.readFileSync(output, "utf-8")).toBe(text ?? "默认第二版");
      expect(await database.get_all_meta(project_path)).toMatchObject({
        translation_prompt_enable: true,
        "quality_prompt_revision.translation": revision,
      });
    }
    expect(published.mock.calls[0]?.[0]).toMatchObject({
      projectPath: project_path,
      source: "quality_prompt_save",
      updatedSections: ["prompts"],
    });
  });

  it("非 ASCII 预设按 NFC 维护 CRUD，拒绝 Windows 设备名、目录逃逸与内置删除", async () => {
    const { service, app_root } = create_service();
    const dir = path.join(app_root, "userdata", "translation_prompt");
    const legacy_name = "中文 Português";
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${legacy_name.normalize("NFD")}.txt`), "原始正文");

    const legacy_id = `user:${legacy_name}.txt`;
    expect(service.list_presets({}).user_presets).toMatchObject([{ virtual_id: legacy_id }]);
    expect(service.read_preset({ virtual_id: legacy_id })).toEqual({ text: "原始正文" });
    service.save_preset({ name: legacy_name, text: "覆盖正文" });
    expect(fs.readdirSync(dir)).toHaveLength(1);

    expect(
      service.rename_preset({ virtual_id: legacy_id, new_name: "한국어".normalize("NFD") }),
    ).toMatchObject({ item: { name: "한국어", virtual_id: "user:한국어.txt" } });
    expect(service.read_preset({ virtual_id: "user:한국어.txt" })).toEqual({ text: "覆盖正文" });
    await service.delete_preset({ virtual_id: "user:한국어.txt" });
    expect(service.list_presets({}).user_presets).toEqual([]);

    expect(() => service.save_preset({ name: "CON", text: "fixture" })).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    await expect(service.delete_preset({ virtual_id: "builtin:中文.txt" })).rejects.toMatchObject({
      code: "request.validation_failed",
    });
    for (const bad_id of [
      "builtin:../demo.txt",
      "builtin:folder/demo.txt",
      "builtin:folder\\demo.txt",
      "builtin:/demo.txt",
      "builtin:C:\\demo.txt",
    ]) {
      expect(() => service.read_preset({ virtual_id: bad_id })).toThrow(
        expect.objectContaining({ code: "request.validation_failed" }),
      );
    }
  });

  it("读取模板占位符与当前切片；任务忙碌仅拒绝工程写但不阻塞预设 IO", async () => {
    const { service, app_root } = create_service(null, "batch_translation");
    write_template(app_root, "\uFEFF默认提示词\n");
    const { template } = service.get_template({});
    expect(template.suffix_text).toBe(
      `输出 JSONLINE\n${build_translation_output_format("text", "zh")}`,
    );
    expect(service.read_preset({ virtual_id: "builtin:中文.txt" })).toEqual({
      text: template.default_text,
    });
    expect(service.read({ task_type: "translation" })).toMatchObject({
      projectPath: "E:/Project/demo.lg",
      sectionRevisions: { prompts: 2 },
      prompt: { text: "翻译提示词", enabled: true, revision: 2 },
    });

    await expect(
      service.save({ text: "新", enabled: true, expected_section_revisions: { prompts: 0 } }),
    ).rejects.toMatchObject({ code: "runtime.busy" });
    expect(() => service.save_preset({ name: "busy-allowed", text: "预设" })).not.toThrow();
  });

  function write_template(app_root: string, text: string): string {
    const prompt_dir = path.join(app_root, "builtin", "translation_prompt");
    const template_dir = path.join(prompt_dir, "template", "zh");
    const preset_dir = path.join(prompt_dir, "preset");
    fs.mkdirSync(template_dir, { recursive: true });
    fs.mkdirSync(preset_dir, { recursive: true });
    fs.writeFileSync(path.join(template_dir, "prefix.txt"), "固定前缀");
    fs.writeFileSync(
      path.join(template_dir, "suffix.txt"),
      "输出 JSONLINE\n{translation_output_format}",
    );
    const default_path = path.join(preset_dir, "中文.txt");
    fs.writeFileSync(default_path, text);
    return default_path;
  }

  function create_service(
    database: ProjectDatabase | null = null,
    owner: "batch_translation" | null = null,
    project_path = "E:/Project/demo.lg",
  ) {
    const app_root = create_temp_dir();
    const paths = new AppPathService({
      appRoot: app_root,
      builtinRoot: path.join(app_root, "builtin"),
      env: {},
      platform: process.platform,
    });
    const db = database ?? (null as unknown as ProjectDatabase);
    const published = vi.fn((payload: ProjectCommittedChange) =>
      adapt_project_change(project_path, payload),
    );
    const gate = new ProjectOperationGate();
    if (owner) gate.begin_runtime(owner);
    return {
      service: new QualityPromptService(
        paths,
        new AppSettingService(paths),
        db,
        project_path,
        new ProjectWriteStore(db, vi.fn(), published as ProjectChangePublisher),
        gate,
        {
          readSectionRevisions: () => ({ prompts: 2 }),
          prompts: {
            readBlock: () => ({ translation: { text: "翻译提示词", enabled: true, revision: 2 } }),
          },
        } as unknown as CacheReadPort,
      ),
      app_root,
      published,
    };
  }

  function create_temp_dir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-prompt-"));
    cleanup_paths.push(dir);
    return dir;
  }
});
