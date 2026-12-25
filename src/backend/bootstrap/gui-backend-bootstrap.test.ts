import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Database } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { read_json_record } from "../../domain/json";
import { NativeFs } from "../../native/native-fs";
import type { AgentSkillSnapshot } from "../../shared/agent";
import { prepare_agent_runtime } from "../../test/agent-runtime-fixture";
import { font_fixture } from "../../test/font-fixture";
import { create_godot_fixture, godot_pack_fixture } from "../../test/godot-fixture";
import { encrypted_media, MEDIA_KEY, png_fixture } from "../../test/media-fixture";
import type { AgentService } from "../agent/agent-service";
import { ApiGatewayServer } from "../api/api-gateway-server";
import {
  AppPathService,
  create_temporary_project_file_name,
  is_temporary_project_file_name,
} from "../app/app-path-service";
import { GameFormat } from "../file/shared/game/format";
import { LLMClient } from "../llm/llm-client";
import { PiModelCatalog } from "../llm/pi-model-catalog";
import { BackendResources } from "./backend-resources";
import { BackendServices } from "./backend-services";
import { GuiBackendBootstrap, type GuiBackendBootstrapOptions } from "./gui-backend-bootstrap";

describe("GuiBackendBootstrap 集成", () => {
  let check_catalog: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    check_catalog = vi.spyOn(PiModelCatalog.prototype, "check").mockResolvedValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("工程设置隔离、高版本确认重开及打开/关闭态改名保留对话材料与最近记录", async () => {
    await with_bootstrap(async ({ temp_dir, apiBaseUrl, services, post, ok_post, get_json }) => {
      const first_path = path.join(temp_dir, "first.lg");
      const { project: first } = await ok_post("/api/session/project/create", {
        path: first_path,
        source_paths: [],
        languages: { target_language: "EN" },
      });
      const { project: second } = await ok_post("/api/session/project/create", {
        path: path.join(temp_dir, "second.lg"),
        source_paths: [],
      });

      const patch = { mtool_optimizer_enable: false };
      expect(
        await ok_post("/api/project/settings/update", { projectId: first.projectId, ...patch }),
      ).toMatchObject({
        accepted: true,
        changes: [{ projectId: first.projectId, updatedSections: ["project", "items"] }],
      });
      const expected = { ...first.settings, ...patch };
      for (const route of ["/api/session/project/snapshot", "/api/session/project/manifest"]) {
        expect(await ok_post(route, { projectId: first.projectId })).toMatchObject({
          project: { settings: expected },
        });
      }
      expect(
        await ok_post("/api/session/project/snapshot", { projectId: second.projectId }),
      ).toMatchObject({
        project: { settings: { mtool_optimizer_enable: true } },
      });

      // 关闭态改名校验忙碌与非法名，并保留最近记录顺序
      await ok_post("/api/settings/recent-projects/add", { path: first_path });
      const { settings: before_recent } = await ok_post("/api/settings/recent-projects/add", {
        path: path.join(temp_dir, "another.lg"),
      });
      expect(
        await post("/api/session/project/rename", { path: first_path, new_name: "renamed" }),
      ).toMatchObject({
        ok: false,
        error: { code: "runtime.busy" },
      });
      await ok_post("/api/session/project/close", { projectId: first.projectId });
      expect(
        await post("/api/session/project/rename", { path: first_path, new_name: "bad/name" }),
      ).toMatchObject({
        ok: false,
        error: { code: "request.validation_failed", details: { field: "new_name" } },
      });
      const closed_renamed = path.join(temp_dir, "renamed.lg");
      expect(
        await ok_post("/api/session/project/rename", { path: first_path, new_name: "renamed" }),
      ).toMatchObject({
        settings: {
          recent_projects: [
            before_recent.recent_projects[0],
            { ...before_recent.recent_projects[1], path: closed_renamed, name: "renamed.lg" },
          ],
        },
      });

      // 高版本确认重开后，打开态改名保留工作区/附件/活跃时间并支持大小写重命名
      {
        using db = new Database(closed_renamed);
        db.prepare("UPDATE meta SET value = ? WHERE key = 'target_app_version'").run('"99.0.0"');
      }
      const reopened = await ok_post("/api/session/project/open", {
        path: closed_renamed,
        confirmed_target_app_version: "99.0.0",
      });
      expect(reopened).toMatchObject({ project: { settings: expected } });
      const proj = services.projects.require(reopened.project.projectId);
      proj.gate.update_agent_round_started_at(42);
      const { chatId } = (await get_json(`/api/agent/snapshot?projectId=${proj.id}`)).data;
      const att = await upload_attachment(apiBaseUrl, proj.id, "proof.txt", "data");
      const work = path.join(
        services.app.paths.get_agent_workspace_root_dir(),
        chatId,
        "work",
        "proof.md",
      );
      fs.writeFileSync(work, "workspace");

      const renamed = await ok_post("/api/session/project/rename", {
        projectId: proj.id,
        new_name: "live",
      });
      const renamed_id: string = renamed.project.projectId;
      expect(await get_json(`/api/agent/snapshot?projectId=${proj.id}`)).toMatchObject({
        error: { code: "project.not_loaded" },
      });
      expect(await get_json(`/api/agent/snapshot?projectId=${renamed_id}`)).toMatchObject({
        data: { chatId },
      });
      expect(fs.readFileSync(work, "utf8")).toBe("workspace");
      expect(
        await (
          await fetch(`${apiBaseUrl}/api/agent/uploads/${att.uploadId}?projectId=${renamed_id}`)
        ).text(),
      ).toBe("data");
      expect(await ok_post("/api/runtime/snapshot", {})).toMatchObject({
        runtime: { projects: { [renamed_id]: { lastAgentRoundStartedAt: 42 } } },
      });
      expect(
        await ok_post("/api/session/project/rename", { projectId: renamed_id, new_name: "LIVE" }),
      ).toMatchObject({
        project: { path: path.join(temp_dir, "LIVE.lg"), name: "LIVE.lg" },
      });
      expect(fs.readdirSync(temp_dir)).toContain("LIVE.lg");
    });
  });

  it("已打开工程改名按预检、提交与重装阶段处理冲突、忙碌与失败回滚", async () => {
    await with_bootstrap(async ({ temp_dir, services, post, ok_post }) => {
      const { project: created } = await ok_post("/api/session/project/create", {
        path: path.join(temp_dir, "original.lg"),
        source_paths: [],
      });
      const proj = services.projects.require(created.projectId);
      await ok_post("/api/settings/recent-projects/add", { path: proj.path });
      const ep = "/api/session/project/rename";
      const rename = (new_name: string) => post(ep, { projectId: proj.id, new_name });

      for (const target of [{}, { projectId: proj.id, path: proj.path }]) {
        expect(await post(ep, { ...target, new_name: "r" })).toMatchObject({
          error: { code: "request.validation_failed" },
        });
      }
      expect(await rename("original")).toMatchObject({ data: { project: { projectId: proj.id } } });
      fs.writeFileSync(path.join(temp_dir, "occupied.lg"), "occupied");
      expect(await rename("occupied")).toMatchObject({ error: { code: "project.already_exists" } });

      const lease = proj.gate.begin_runtime("agent");
      try {
        expect(await rename("renamed")).toMatchObject({ error: { code: "runtime.busy" } });
      } finally {
        proj.gate.finish_runtime(lease);
      }

      vi.spyOn(NativeFs.prototype, "write_file_atomic").mockImplementationOnce(() => {
        throw new Error("Cannot update recent path.");
      });
      expect(await rename("renamed")).toMatchObject({ error: { code: "file.io_failed" } });
      const target_path = path.join(temp_dir, "renamed.lg");
      expect(fs.existsSync(proj.path)).toBe(true);
      expect(fs.existsSync(target_path)).toBe(false);

      const restored = services.projects.find(proj.path)!;
      vi.spyOn(services, "openAgent").mockRejectedValueOnce(new Error("Cannot restore Agent."));
      expect(await post(ep, { projectId: restored.id, new_name: "renamed" })).toMatchObject({
        error: {
          code: "data.committed_sync_failed",
          details: { committed: true, path: target_path, action: "reload_project" },
        },
      });
      expect(services.list_projects()).toEqual({ projects: [] });
      expect(fs.existsSync(target_path)).toBe(true);
    });
  });

  it("未命名工程启动清残留、唯一复用、转正/关闭清理、按授权回收及转正失败重启恢复", async () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-temporary-"));
    const options = create_options(root.path);
    const projects_dir = new AppPathService({
      appRoot: options.appRoot,
      builtinRoot: options.resources.builtinRoot,
    }).get_projects_dir();
    const stale = ".unnamed-550e8400-e29b-41d4-a716-446655440000.lg";
    const nested = path.join(projects_dir, "nested", stale);
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    fs.writeFileSync(nested, "keep");
    const keep = ["unnamed.lg", ".unnamed-bad.lg", `${stale}.bak`, "saved.lg"];
    for (const name of [stale, `${stale}-wal`, `${stale}-shm`, ...keep]) {
      fs.writeFileSync(path.join(projects_dir, name), name);
    }

    const promoted_fail = path.join(root.path, "promoted-fail.lg");
    let failed_upload_id = "";
    const first = new GuiBackendBootstrap(options);
    try {
      const { apiBaseUrl, backendServices: services } = await first.start();
      const post = create_post(apiBaseUrl);
      const get_json = create_get(apiBaseUrl);
      expect(fs.readdirSync(projects_dir).sort()).toEqual(["nested", ...keep].sort());

      // 复用时只允许改语言，转正后仍能访问原会话的附件。
      const temp = (
        await post("/api/session/project/create-temporary", {
          languages: { target_language: "EN" },
        })
      ).data.project;
      expect(is_temporary_project_file_name(path.basename(temp.path))).toBe(true);
      expect(await post("/api/session/project/create-temporary", {})).toMatchObject({
        data: { project: { projectId: temp.projectId, settings: { target_language: "EN" } } },
      });
      expect(
        await post("/api/session/project/create-temporary", {
          languages: { mtool_optimizer_enable: false },
        }),
      ).toMatchObject({
        error: { code: "request.validation_failed", details: { field: "mtool_optimizer_enable" } },
      });
      const languages = { source_language: "EN", target_language: "JA" };
      expect(await post("/api/session/project/create-temporary", { languages })).toMatchObject({
        data: { project: { projectId: temp.projectId, settings: languages } },
      });
      const { chatId } = (await get_json(`/api/agent/snapshot?projectId=${temp.projectId}`)).data;
      const att = await upload_attachment(apiBaseUrl, temp.projectId, "proof.txt", "att");
      const reserved = path.join(path.dirname(temp.path), create_temporary_project_file_name());
      expect(
        await post("/api/session/project/save-temporary", {
          projectId: temp.projectId,
          path: reserved,
        }),
      ).toMatchObject({
        error: { code: "request.validation_failed" },
      });

      const saved_path = path.join(root.path, "saved.lg");
      const saved = (
        await post("/api/session/project/save-temporary", {
          projectId: temp.projectId,
          path: saved_path,
        })
      ).data;
      expect(
        await get_json(`/api/agent/snapshot?projectId=${saved.project.projectId}`),
      ).toMatchObject({ data: { chatId } });
      expect(fs.existsSync(temp.path)).toBe(false);
      expect(
        await (
          await fetch(
            `${apiBaseUrl}/api/agent/uploads/${att.uploadId}?projectId=${saved.project.projectId}`,
          )
        ).text(),
      ).toBe("att");

      // 关闭未转正工程清理磁盘与工作区
      const t2 = (await post("/api/session/project/create-temporary", {})).data.project;
      const t2_chat = (await get_json(`/api/agent/snapshot?projectId=${t2.projectId}`)).data.chatId;
      const t2_ws = path.join(services.app.paths.get_agent_workspace_root_dir(), t2_chat);
      await upload_attachment(apiBaseUrl, t2.projectId, "f.txt", "x");
      await post("/api/session/project/close", { projectId: t2.projectId });
      expect(fs.existsSync(t2.path)).toBe(false);
      expect(fs.existsSync(t2_ws)).toBe(false);

      // 仅回收授权、空闲且未写的未命名工程
      const t3 = services.projects.require(
        (await post("/api/session/project/create-temporary", {})).data.project.projectId,
      );
      const lease = t3.gate.begin_runtime("agent");
      try {
        await post("/api/session/project/open", {
          path: saved_path,
          discard_temporary_project_id: t3.id,
        });
        expect(fs.existsSync(t3.path)).toBe(true);
      } finally {
        t3.gate.finish_runtime(lease);
      }
      await post("/api/session/project/close", { projectId: saved.project.projectId });
      await post("/api/session/project/open", {
        path: saved_path,
        discard_temporary_project_id: t3.id,
      });
      expect(fs.existsSync(t3.path)).toBe(false);

      // 已写过设置的未命名工程不回收；转正重开失败保留目标
      const t4 = services.projects.require(
        (await post("/api/session/project/create-temporary", {})).data.project.projectId,
      );
      await post("/api/project/settings/update", { projectId: t4.id, target_language: "EN" });
      failed_upload_id = (await upload_attachment(apiBaseUrl, t4.id, "p.txt", "persisted"))
        .uploadId;
      await post("/api/session/project/open", {
        path: saved_path,
        discard_temporary_project_id: t4.id,
      });
      expect(fs.existsSync(t4.path)).toBe(true);
      vi.spyOn(services, "openAgent").mockRejectedValueOnce(new Error("Cannot restore Agent."));
      expect(
        await post("/api/session/project/save-temporary", {
          projectId: t4.id,
          path: promoted_fail,
        }),
      ).toMatchObject({
        error: { code: "data.committed_sync_failed" },
      });
    } finally {
      await first.stop();
    }

    const second = new GuiBackendBootstrap(options);
    try {
      const { apiBaseUrl } = await second.start();
      const { data } = await create_post(apiBaseUrl)("/api/session/project/open", {
        path: promoted_fail,
      });
      expect(
        await (
          await fetch(
            `${apiBaseUrl}/api/agent/uploads/${failed_upload_id}?projectId=${data.project.projectId}`,
          )
        ).text(),
      ).toBe("persisted");
    } finally {
      await second.stop();
    }
  });

  it("工程副本隔离工作区，重置更换对话身份，公开 API 保存文件并打开目录", async () => {
    const pick_save_path = vi.fn(async () => "");
    const open_directory = vi.fn(async () => undefined);
    await with_bootstrap(
      async ({ temp_dir, apiBaseUrl, services, ok_post, get_json }) => {
        expect(check_catalog).toHaveBeenCalledOnce();
        const dest = path.join(temp_dir, "saved.md");
        pick_save_path.mockResolvedValue(dest);

        const first = await ok_post("/api/session/project/create", {
          path: path.join(temp_dir, "first.lg"),
          source_paths: [],
        });
        const second = await ok_post("/api/session/project/create", {
          path: path.join(temp_dir, "second.lg"),
          source_paths: [],
        });
        const projectId: string = first.project.projectId;
        const { chatId } = (await get_json(`/api/agent/snapshot?projectId=${projectId}`)).data;
        const other = (await get_json(`/api/agent/snapshot?projectId=${second.project.projectId}`))
          .data;

        const ws_root = services.app.paths.get_agent_workspace_root_dir();
        await upload_attachment(apiBaseUrl, projectId, "fixture.txt", "fixture");
        const report_dir = path.join(ws_root, chatId, "work", "报告");
        fs.mkdirSync(report_dir, { recursive: true });
        fs.writeFileSync(path.join(report_dir, "结果 # 1.md"), "报告");

        expect(
          await ok_post("/api/agent/workspace/activate-path", {
            projectId,
            chatId,
            path: "work/报告/结果%20%23%201.md",
          }),
        ).toEqual({
          status: "saved",
        });
        expect(fs.readFileSync(dest, "utf8")).toBe("报告");
        expect(pick_save_path).toHaveBeenCalledWith("结果 # 1.md");
        expect(
          await ok_post("/api/agent/workspace/activate-path", {
            projectId,
            chatId,
            path: "work/报告/",
          }),
        ).toEqual({
          status: "opened",
        });
        expect(open_directory).toHaveBeenCalledWith(report_dir);
        expect(
          await create_post(apiBaseUrl)("/api/agent/workspace/activate-path", {
            projectId,
            chatId,
            path: "work/missing.md",
          }),
        ).toMatchObject({
          error: { code: "file.not_found" },
        });

        // 副本独立 chatId；重置更换身份并清理旧工作区，重开保留新身份
        const copy_path = path.join(temp_dir, "copy.lg");
        fs.copyFileSync(first.project.path, copy_path);
        const copy = await ok_post("/api/session/project/open", { path: copy_path });
        const copy_chat = (
          await get_json(`/api/agent/snapshot?projectId=${copy.project.projectId}`)
        ).data.chatId;
        expect(copy_chat).not.toBe(chatId);
        expect(
          fs.readFileSync(path.join(ws_root, copy_chat, "work", "报告", "结果 # 1.md"), "utf8"),
        ).toBe("报告");

        const ack = await ok_post("/api/agent/reset", { projectId });
        const replacement = (await get_json(`/api/agent/snapshot?projectId=${projectId}`)).data;
        expect(replacement).toMatchObject({ revision: ack.revision, entries: [] });
        expect(replacement.chatId).not.toBe(chatId);
        await upload_attachment(apiBaseUrl, projectId, "new.txt", "new");
        expect(fs.existsSync(path.join(ws_root, chatId))).toBe(false);
        expect(
          await create_post(apiBaseUrl)("/api/agent/workspace/document", {
            projectId,
            chatId,
            path: "work/报告/结果 # 1.md",
          }),
        ).toMatchObject({
          error: { code: "runtime.cancelled" },
        });
        expect(
          (await get_json(`/api/agent/snapshot?projectId=${second.project.projectId}`)).data,
        ).toEqual(other);

        await ok_post("/api/session/project/close", { projectId });
        const reopened = await ok_post("/api/session/project/open", { path: first.project.path });
        expect(
          (await get_json(`/api/agent/snapshot?projectId=${reopened.project.projectId}`)).data
            .chatId,
        ).toBe(replacement.chatId);
      },
      { openDirectory: open_directory, pickSavePath: pick_save_path },
    );
  });

  it.each(["create", "import"])(
    "%s 固化原稿期间阻止同目录字体、预览与输出，结束后可重试",
    async (operation) => {
      await with_bootstrap(async ({ temp_dir, apiBaseUrl, services }) => {
        const game = path.join(temp_dir, "game");
        fs.mkdirSync(game);
        fs.writeFileSync(path.join(game, "game.pck"), godot_pack_fixture(create_godot_fixture()));
        const font_path = path.join(temp_dir, "font.ttf");
        fs.writeFileSync(font_path, font_fixture([{ text: "Selected" }]));

        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let pending: Promise<unknown> | undefined;
        try {
          const created = await services.create_project({
            path: path.join(temp_dir, "first.lg"),
            source_paths: [game],
          });
          const project = services.projects.require(read_json_record(created.project).projectId);
          const preview = await project.content.preview_import_files({ source_paths: [game] });
          const manifest = await services.read_manifest(project);
          // 将导出目录放在正在准备的游戏目录内，验证两个入口共用同一目录占用。
          const generate = async () => {
            const current = await services.read_manifest(project);
            return project.generation.generate_files({
              project_path: project.path,
              output_directory: game,
              expected_section_revisions: read_json_record(current.sectionRevisions),
            });
          };
          const orig_create = GameFormat.prototype.create_container;
          vi.spyOn(GameFormat.prototype, "create_container").mockImplementationOnce(async function (
            this: GameFormat,
            ...args
          ) {
            entered.resolve();
            await release.promise;
            return orig_create.apply(this, args);
          });
          pending =
            operation === "create"
              ? services.create_project({
                  path: path.join(temp_dir, "next.lg"),
                  source_paths: [game],
                })
              : project.content.import_files({
                  files: preview.files.map(({ source_path, file_path }) => ({
                    source_path,
                    file_path,
                  })),
                  conflict_action: "replace",
                  expected_section_revisions: {
                    files: preview.files_revision,
                    items: read_json_record(manifest.sectionRevisions).items ?? 0,
                  },
                });
          await entered.promise;
          for (const method of ["inspect", "apply"]) {
            const res = await fetch(`${apiBaseUrl}/api/toolbox/game-font/${method}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ game_path: game, font_path }),
            });
            expect(res.status).toBe(423);
            expect(await res.json()).toMatchObject({ error: { code: "file.busy" } });
          }
          await expect(
            project.content.preview_import_files({ source_paths: [game] }),
          ).rejects.toMatchObject({ code: "file.busy" });
          await expect(generate()).rejects.toMatchObject({
            code: operation === "create" ? "file.busy" : "runtime.busy",
          });
          release.resolve();
          await pending;
          await expect(
            services.gameFont.inspect({ game_path: game, font_path }),
          ).resolves.toBeDefined();
          await expect(generate()).resolves.toMatchObject({ accepted: true });
        } finally {
          release.resolve();
          await Promise.allSettled(pending ? [pending] : []);
        }
      });
    },
  );

  it.each(["import", "font"])(
    "关闭在途 %s 时等待目录回滚与清理再关闭数据库和 Gateway",
    async (operation) => {
      using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-import-shutdown-"));
      const game = path.join(temp.path, "game");
      for (const sub of ["data", "js", "img", "fonts"])
        fs.mkdirSync(path.join(game, sub), { recursive: true });
      fs.writeFileSync(path.join(game, "fonts/main.ttf"), "original font");
      const font_path = path.join(temp.path, "selected.ttf");
      fs.writeFileSync(font_path, font_fixture([{ text: "Selected" }]));
      const original = JSON.stringify({ hasEncryptedImages: true, encryptionKey: MEDIA_KEY });
      fs.writeFileSync(path.join(game, "data/System.json"), original);
      fs.writeFileSync(path.join(game, "js/rmmz_core.js"), "// fixture");
      fs.writeFileSync(path.join(game, "img/a.png_"), encrypted_media(png_fixture()));

      const committed = Promise.withResolvers<void>();
      const stopping = Promise.withResolvers<void>();
      const cleanup = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const orig_rename = NativeFs.prototype.rename_async;
      const orig_remove = NativeFs.prototype.remove_async;
      vi.spyOn(NativeFs.prototype, "rename_async").mockImplementation(async function (
        this: NativeFs,
        from,
        to,
        opts,
      ) {
        await orig_rename.call(this, from, to, opts);
        if (
          from.startsWith(path.join(game, ".tmp", "writing") + path.sep) &&
          to === path.join(game, "img", "a.png")
        ) {
          committed.resolve();
          await stopping.promise;
        }
      });
      vi.spyOn(NativeFs.prototype, "remove_async").mockImplementation(async function (
        this: NativeFs,
        target,
        opts,
      ) {
        if (path.dirname(target) === path.join(game, ".tmp", "garbage")) {
          cleanup.resolve();
          await release.promise;
        }
        await orig_remove.call(this, target, opts);
      });

      const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
      try {
        const { apiBaseUrl } = await bootstrap.start();
        const settled = Promise.allSettled([
          fetch(
            apiBaseUrl +
              (operation === "font"
                ? "/api/toolbox/game-font/apply"
                : "/api/session/project/create"),
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(
                operation === "font"
                  ? { game_path: game, font_path }
                  : { path: path.join(temp.path, "cancelled.lg"), source_paths: [game] },
              ),
            },
          ),
        ]);
        await committed.promise;
        let stopped = false;
        const closing = bootstrap.stop().then(() => {
          stopped = true;
        });
        stopping.resolve();
        await cleanup.promise;
        expect(stopped).toBe(false);
        expect(fs.readFileSync(path.join(game, "data/System.json"), "utf8")).toBe(original);
        expect(fs.existsSync(path.join(game, "img/a.png"))).toBe(false);
        expect(fs.readFileSync(path.join(game, "fonts/main.ttf"), "utf8")).toBe("original font");
        release.resolve();
        await closing;
        await settled;
        expect(bootstrap.isStopped()).toBe(true);
        expect(fs.existsSync(path.join(game, ".tmp"))).toBe(false);
      } finally {
        stopping.resolve();
        release.resolve();
        await bootstrap.stop();
      }
    },
    15000,
  );

  it("技能管理与系统设定配置在有无工程间共用同名覆盖、启停、排序与文件编辑", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skills-gateway-"));
    const options = create_options(temp.path);
    const paths = new AppPathService({
      appRoot: options.appRoot,
      builtinRoot: options.resources.builtinRoot,
    });
    for (const [dir, name, desc] of [
      [paths.get_agent_user_skill_dir(), "first", "User skill"],
      [paths.get_agent_user_skill_dir(), "second", "User skill"],
      [paths.get_agent_builtin_skill_dir(), "first", "Built-in skill"],
    ] as const) {
      fs.mkdirSync(path.join(dir, name), { recursive: true });
      fs.writeFileSync(
        path.join(dir, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${desc}\n---\nBody`,
      );
    }

    const bootstrap = new GuiBackendBootstrap(options);
    try {
      const { apiBaseUrl } = await bootstrap.start();
      const ok_post = create_ok_post(apiBaseUrl);
      const get_json = create_get(apiBaseUrl);
      const no_project = await ok_post("/api/agent/skills", {});
      expect(no_project).toMatchObject([
        { name: "first", displayDescriptions: { "en-US": "User skill" } },
        { name: "second" },
      ]);

      const { project } = await ok_post("/api/session/project/create", {
        path: path.join(temp.path, "skills.lg"),
        source_paths: [],
      });
      const project_skills = async (): Promise<AgentSkillSnapshot[]> =>
        (await get_json(`/api/agent/snapshot?projectId=${project.projectId}`)).data.skills;
      const names = async () => (await project_skills()).map((s) => s.name);

      await ok_post("/api/skills/reorder", { names: ["second", "first"] });
      await ok_post("/api/skills/enabled", { source: "user", name: "second", enabled: false });
      expect(await names()).toEqual(["first"]);
      await ok_post("/api/skills/enabled", { source: "user", name: "second", enabled: true });
      expect(await names()).toEqual(["second", "first"]);

      const skill = { source: "user", name: "first" };
      const main = await ok_post("/api/skills/file/read", { ...skill, path: "SKILL.md" });
      await ok_post("/api/skills/file/save", {
        ...skill,
        path: "SKILL.md",
        revision: main.revision,
        document: { ...main.document, name: "renamed", description: "Updated" },
      });
      const after_rename = await project_skills();
      expect(after_rename).toMatchObject([
        { name: "first", displayDescriptions: { "en-US": "Built-in skill" } },
        { name: "second" },
        { name: "renamed" },
      ]);
      expect(await ok_post("/api/agent/skills", {})).toEqual(after_rename);

      const p0 = await ok_post("/api/agent/personality/read", {});
      const p1 = await ok_post("/api/agent/personality/save", {
        revision: p0.revision,
        body: "Custom role",
      });
      expect(p1.body).toBe("Custom role");
      expect(
        (await ok_post("/api/agent/personality/save", { revision: p1.revision, body: null })).body,
      ).toBe("Test personality.");
      const i0 = await ok_post("/api/agent/instruction/read", {});
      expect(i0.body).toBe("");
      const i1 = await ok_post("/api/agent/instruction/save", {
        revision: i0.revision,
        body: "Custom instruction",
      });
      expect(i1.body).toBe("Custom instruction");
      expect(
        (await ok_post("/api/agent/instruction/save", { revision: i1.revision, body: null })).body,
      ).toBe("");
      await ok_post("/api/skills/delete", { source: "user", name: "renamed" });
      expect(await names()).toEqual(["first", "second"]);
    } finally {
      await bootstrap.stop();
    }
  });

  it("关闭 Gateway 或工程改名取消流式上传半成品，并排空在途接口测试", async ({
    onTestFinished,
  }) => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-cancel-drain-"));
    const started_llm = Promise.withResolvers<void>();
    const cancelled_llm = vi.fn();
    vi.spyOn(LLMClient.prototype, "request").mockImplementation(async (_input, signal) => {
      started_llm.resolve();
      return await new Promise((_res, rej) => {
        signal.addEventListener("abort", () => (cancelled_llm(), rej(signal.reason)), {
          once: true,
        });
      });
    });

    const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
    try {
      const { apiBaseUrl, backendServices: services } = await bootstrap.start();
      const ok_post = create_ok_post(apiBaseUrl);
      const { project } = await ok_post("/api/session/project/create", {
        path: path.join(temp.path, "test.lg"),
        source_paths: [],
      });
      const { chatId } = (
        await create_get(apiBaseUrl)(`/api/agent/snapshot?projectId=${project.projectId}`)
      ).data;
      const uploads_dir = path.join(
        services.app.paths.get_agent_workspace_root_dir(),
        chatId,
        "uploads",
      );
      const open_half_upload = (id: string) =>
        new Promise<void>((resolve) => {
          const req = http.request(
            `${apiBaseUrl}/api/agent/uploads?name=u.bin&projectId=${id}`,
            { method: "POST", headers: { "Content-Type": "application/octet-stream" } },
            (res) => (res.resume(), res.on("end", resolve)),
          );
          req.on("error", () => resolve());
          req.write(Buffer.from([0, 255, 1]));
          onTestFinished(() => {
            req.destroy();
          });
        });

      const u1 = open_half_upload(project.projectId);
      await vi.waitFor(() =>
        expect(
          fs.existsSync(uploads_dir) &&
            fs.readdirSync(uploads_dir).some((n) => n.endsWith(".part")),
        ).toBe(true),
      );
      const renamed = await ok_post("/api/session/project/rename", {
        projectId: project.projectId,
        new_name: "renamed",
      });
      await u1;
      expect(fs.readdirSync(uploads_dir)).toEqual([]);

      const u2 = open_half_upload(renamed.project.projectId);
      await vi.waitFor(() =>
        expect(fs.readdirSync(uploads_dir).some((n) => n.endsWith(".part"))).toBe(true),
      );
      services.app.settings.save_setting({
        providers: [
          {
            id: "p1",
            provider: "custom",
            name: "T",
            protocol: "openai-completions",
            api_url: "https://example.test/v1",
            api_key: "k",
            models: [{ id: "m1", model_id: "test-model" }],
          },
        ],
      });
      const model_test = Promise.allSettled([
        fetch(`${apiBaseUrl}/api/models/entries/test`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider_id: "p1", id: "m1" }),
        }),
      ]);
      await started_llm.promise;
      await bootstrap.stop();
      await Promise.all([u2, model_test]);
      expect(cancelled_llm).toHaveBeenCalledOnce();
      expect(fs.readdirSync(uploads_dir)).toEqual([]);
    } finally {
      await bootstrap.stop();
    }
  });

  it("启动失败回滚、启动期并发停止及多阶段关闭失败均释放网络入口并汇总异常", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-bootstrap-lifecycle-"));
    const original_fetch = globalThis.fetch;
    const options = create_options(dir.path);
    const bootstrap = new GuiBackendBootstrap(options);
    const gateway_failure = new Error("gateway startup");
    vi.spyOn(ApiGatewayServer.prototype, "start").mockRejectedValueOnce(gateway_failure);
    await expect(bootstrap.start()).rejects.toBe(gateway_failure);
    expect(globalThis.fetch).toBe(original_fetch);

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const orig_start = BackendResources.start;
    vi.spyOn(BackendResources, "start").mockImplementationOnce(async (opts) => {
      const resources = await orig_start(opts);
      entered.resolve();
      await release.promise;
      return resources;
    });
    const starting = bootstrap.start();
    const start_rejected = expect(starting).rejects.toMatchObject({ code: "runtime.disposed" });
    await entered.promise;
    const stopping = Promise.all([bootstrap.stop(), bootstrap.stop()]);
    await expect(bootstrap.start()).rejects.toMatchObject({ code: "runtime.internal_invariant" });
    release.resolve();
    await start_rejected;
    await stopping;
    expect(globalThis.fetch).toBe(original_fetch);

    const started = await bootstrap.start();
    const failures = [new Error("gateway cleanup")];
    const orig_gw = ApiGatewayServer.prototype.stop;
    vi.spyOn(ApiGatewayServer.prototype, "stop").mockImplementationOnce(async function (
      this: ApiGatewayServer,
    ) {
      await orig_gw.call(this);
      throw failures[0];
    });
    for (const proto of [BackendServices.prototype, BackendResources.prototype]) {
      const err = new Error(`${proto.constructor.name} cleanup`);
      failures.push(err);
      const orig_dispose = proto.dispose;
      vi.spyOn(proto, "dispose").mockImplementationOnce(async function (
        this: typeof proto,
        drained,
      ) {
        await orig_dispose.call(this, drained);
        throw err;
      });
    }
    try {
      await expect(bootstrap.stop()).rejects.toMatchObject({ errors: failures });
      expect(globalThis.fetch).toBe(original_fetch);
      await expect(fetch(`${started.apiBaseUrl}/api/health`)).rejects.toThrow();
    } finally {
      await bootstrap.stop();
    }
  });

  it("已打开工程被外部删除后可正常关闭且不重建空文件", async () => {
    await with_bootstrap(async ({ temp_dir, apiBaseUrl, ok_post, get_json }) => {
      const deleted_path = path.join(temp_dir, "deleted-while-open.lg");
      const created = await ok_post("/api/session/project/create", {
        path: deleted_path,
        source_paths: [],
      });
      const projectId = created.project.projectId as string;
      // 上传附件触发 Agent 会话建表与激活，验证非空会话在文件被删后仍可无盘关闭。
      await upload_attachment(apiBaseUrl, projectId, "note.txt", "content");
      fs.rmSync(deleted_path, { force: true });

      await ok_post("/api/session/project/close", { projectId });
      expect(fs.existsSync(deleted_path)).toBe(false);
      expect((await get_json("/api/session/projects")).data.projects).toEqual([]);
    });
  });
});

const create_post = (base: string) => async (route: string, body: object) =>
  (
    await fetch(base + route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  ).json();
const create_ok_post = (base: string) => {
  const post = create_post(base);
  return async (route: string, body: object) => {
    const payload = await post(route, body);
    expect(payload).toMatchObject({ ok: true });
    return payload.data;
  };
};
const create_get = (base: string) => async (route: string) => (await fetch(base + route)).json();

async function upload_attachment(base: string, projectId: string, name: string, content: string) {
  const res = await fetch(`${base}/api/agent/uploads?name=${name}&projectId=${projectId}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: content,
  });
  expect(res.ok).toBe(true);
  return (await res.json()).data as { uploadId: string };
}

async function with_bootstrap(
  run: (ctx: {
    temp_dir: string;
    apiBaseUrl: string;
    services: BackendServices<AgentService>;
    post: ReturnType<typeof create_post>;
    ok_post: ReturnType<typeof create_ok_post>;
    get_json: ReturnType<typeof create_get>;
  }) => Promise<void>,
  overrides: Partial<GuiBackendBootstrapOptions> = {},
) {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-gui-bootstrap-"));
  const bootstrap = new GuiBackendBootstrap({ ...create_options(temp.path), ...overrides });
  try {
    const { apiBaseUrl, backendServices } = await bootstrap.start();
    await run({
      temp_dir: temp.path,
      apiBaseUrl,
      services: backendServices,
      post: create_post(apiBaseUrl),
      ok_post: create_ok_post(apiBaseUrl),
      get_json: create_get(apiBaseUrl),
    });
  } finally {
    await bootstrap.stop();
  }
}

function create_options(app_root: string): GuiBackendBootstrapOptions {
  const builtin_root = prepare_agent_runtime(app_root);
  return {
    appRoot: app_root,
    defaultAppLanguage: "ZH",
    resources: {
      builtinRoot: builtin_root,
      fontsDirectory: path.join(app_root, "fonts"),
      binDirectory: path.join(app_root, "bin"),
      backendParsersDirectory: path.join(app_root, "backend-parsers"),
      agentNpmCliDirectory: path.join(app_root, "agent-npm-cli"),
      agentRuntimeDirectory: path.join(app_root, "agent-runtime"),
    },
    logTargets: { console: false, window: false },
    imageHost: async (): Promise<never> => {
      throw new Error("Unexpected image request");
    },
    proxyResolver: { resolveProxy: async () => "DIRECT" },
    openDirectory: async () => undefined,
    pickSavePath: async () => null,
    workerExecution: { kind: "in_process" },
  };
}
