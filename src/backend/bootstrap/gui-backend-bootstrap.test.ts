import { font_fixture } from "../../test/font-fixture";
import { create_godot_fixture, godot_pack_fixture } from "../../test/godot-fixture";
import { GameFormat } from "../file/shared/game/format";
import { read_json_record } from "../../domain/json";
import type { AgentSkillSnapshot } from "../../shared/agent";
import { png_fixture, encrypted_media, MEDIA_KEY } from "../../test/media-fixture";
import { NativeFs } from "../../native/native-fs";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BackendResources } from "./backend-resources";
import { BackendServices } from "./backend-services";
import { ApiGatewayServer } from "../api/api-gateway-server";

import { GuiBackendBootstrap } from "./gui-backend-bootstrap";
import {
  AppPathService,
  create_temporary_project_file_name,
  is_temporary_project_file_name,
} from "../app/app-path-service";
import { LLMClient } from "../llm/llm-client";
import { PiModelCatalog } from "../llm/pi-model-catalog";

describe("GuiBackendBootstrap 集成", () => {
  let check_catalog: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    check_catalog = vi.spyOn(PiModelCatalog.prototype, "check").mockResolvedValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("工程设置写入只更新目标工程，快照、manifest 和重新打开都返回已保存设置", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-project-settings-"));
    const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
    try {
      const { apiBaseUrl } = await bootstrap.start();
      const post = async (route: string, body: object) => {
        const response = await fetch(apiBaseUrl + route, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const payload = await response.json();
        expect(payload).toMatchObject({ ok: true });
        return payload.data;
      };
      const first_path = path.join(temp.path, "first.lg");
      const { project: first } = await post("/api/session/project/create", {
        path: first_path,
        source_paths: [],
        languages: { target_language: "EN" },
      });
      const { project: second } = await post("/api/session/project/create", {
        path: path.join(temp.path, "second.lg"),
        source_paths: [],
      });
      const scope = { projectId: first.projectId };
      const patch = { mtool_optimizer_enable: false };
      const ack = await post("/api/project/settings/update", { ...scope, ...patch });
      expect(ack).toMatchObject({
        accepted: true,
        changes: [{ ...scope, updatedSections: ["project", "items"] }],
      });
      const settings = { ...first.settings, ...patch };
      for (const route of ["/api/session/project/snapshot", "/api/session/project/manifest"]) {
        expect(await post(route, scope)).toMatchObject({ project: { settings } });
      }
      expect(
        await post("/api/session/project/snapshot", { projectId: second.projectId }),
      ).toMatchObject({ project: { settings: { mtool_optimizer_enable: true } } });
      await post("/api/session/project/close", scope);
      const reopened = await post("/api/session/project/open", { path: first_path });
      expect(reopened).toMatchObject({ project: { settings } });
    } finally {
      await bootstrap.stop();
    }
  });

  it("按最近路径改名只接受关闭工程，保留最近记录位置并可重开", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-project-rename-"));
    const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
    try {
      const { apiBaseUrl } = await bootstrap.start();
      const post = project_api(apiBaseUrl);
      const {
        data: { project },
      } = await post("/api/session/project/create", {
        path: path.join(temp.path, "original.lg"),
        source_paths: [],
        languages: { target_language: "JA" },
      });
      const original_path: string = project.path;
      const rename = (new_name: string) =>
        post("/api/session/project/rename", { path: original_path, new_name });
      await post("/api/settings/recent-projects/add", { path: original_path });
      const {
        data: { settings },
      } = await post("/api/settings/recent-projects/add", {
        path: path.join(path.dirname(original_path), "another.lg"),
      });
      const original_records = settings.recent_projects;
      expect(await rename("renamed")).toMatchObject({ ok: false, error: { code: "runtime.busy" } });
      await post("/api/session/project/close", { projectId: project.projectId });
      expect(await rename("bad/name")).toMatchObject({
        ok: false,
        error: {
          code: "request.validation_failed",
          details: { field: "new_name" },
        },
      });
      const renamed_path = path.join(path.dirname(original_path), "renamed.lg");
      expect(await rename("renamed")).toMatchObject({
        ok: true,
        data: {
          settings: {
            recent_projects: [
              original_records[0],
              { ...original_records[1], path: renamed_path, name: "renamed.lg" },
            ],
          },
        },
      });
      expect(await post("/api/session/project/open", { path: renamed_path })).toMatchObject({
        ok: true,
        data: { project: { settings: project.settings } },
      });
    } finally {
      await bootstrap.stop();
    }
  });

  it("已打开工程改名保留对话材料和活跃时间，并直接重开已确认的高版本工程", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-rename-open-"));
    const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
    try {
      const { apiBaseUrl, backendServices: services } = await bootstrap.start();
      const post = project_api(apiBaseUrl);
      const { data } = await post("/api/session/project/create", {
        path: path.join(temp.path, "original.lg"),
        source_paths: [],
      });
      const original_path: string = data.project.path;
      await post("/api/session/project/close", { projectId: data.project.projectId });
      const version = "99.0.0";
      {
        using db = new Database(original_path);
        db.prepare("UPDATE meta SET value = ? WHERE key = 'target_app_version'").run(
          JSON.stringify(version),
        );
      }
      const opened = await post("/api/session/project/open", {
        path: original_path,
        confirmed_target_app_version: version,
      });
      const project = services.projects.require(opened.data.project.projectId);
      await post("/api/settings/recent-projects/add", { path: project.path });
      project.gate.update_agent_round_started_at(42);
      const snapshot = async (id: string) =>
        (await fetch(`${apiBaseUrl}/api/agent/snapshot?projectId=${id}`)).json();
      const {
        data: { chatId },
      } = await snapshot(project.id);
      const workspace = path.join(services.app.paths.get_agent_workspace_root_dir(), chatId);
      const work = path.join(workspace, "work", "proof.md");
      const upload = await fetch(
        `${apiBaseUrl}/api/agent/uploads?name=proof.txt&projectId=${project.id}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: "attachment",
        },
      );
      expect(upload.ok).toBe(true);
      const { data: attachment } = await upload.json();

      fs.writeFileSync(work, "workspace");
      const renamed_path = path.join(path.dirname(original_path), "renamed.lg");
      const renamed = await post("/api/session/project/rename", {
        projectId: project.id,
        new_name: "renamed",
      });
      expect(renamed).toMatchObject({
        ok: true,
        data: {
          project: { path: renamed_path, name: "renamed.lg" },
          settings: { recent_projects: [{ path: renamed_path, name: "renamed.lg" }] },
        },
      });
      const renamed_id: string = renamed.data.project.projectId;
      expect(await snapshot(project.id)).toMatchObject({ error: { code: "project.not_loaded" } });
      expect(await snapshot(renamed_id)).toMatchObject({ data: { chatId } });
      expect(fs.existsSync(original_path)).toBe(false);
      expect(fs.readFileSync(work, "utf8")).toBe("workspace");
      const downloaded = await fetch(
        `${apiBaseUrl}/api/agent/uploads/${attachment.uploadId}?projectId=${renamed_id}`,
      );
      expect(await downloaded.text()).toBe("attachment");
      expect(await post("/api/runtime/snapshot", {})).toMatchObject({
        data: { runtime: { projects: { [renamed_id]: { lastAgentRoundStartedAt: 42 } } } },
      });

      await post("/api/settings/recent-projects/remove", { path: renamed_path });
      const final_path = path.join(path.dirname(original_path), "RENAMED.lg");
      expect(
        await post("/api/session/project/rename", {
          projectId: renamed_id,
          new_name: "RENAMED",
        }),
      ).toMatchObject({
        ok: true,
        data: {
          project: { path: final_path, name: "RENAMED.lg" },
          settings: { recent_projects: [] },
        },
      });
      expect(fs.readdirSync(path.dirname(original_path))).toContain("RENAMED.lg");
    } finally {
      await bootstrap.stop();
    }
  });

  it("GUI 启动仅清理工程目录顶层的未命名工程及副文件", async () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-temporary-data-"));
    const options = create_options(root.path);
    const paths = new AppPathService(options);
    const projects = paths.get_projects_dir();
    const stale = ".unnamed-550e8400-e29b-41d4-a716-446655440000.lg"; // 上次启动遗留的磁盘格式。
    const nested = path.join(projects, "nested", stale);
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    fs.writeFileSync(nested, "keep");
    const keep = ["unnamed.lg", ".unnamed-bad.lg", stale + ".bak", "saved.lg"];
    for (const name of [stale, stale + "-wal", stale + "-shm", ...keep]) {
      fs.writeFileSync(path.join(projects, name), name);
    }
    const bootstrap = new GuiBackendBootstrap(options);
    try {
      await bootstrap.start();
      expect(fs.readdirSync(projects).sort()).toEqual(["nested", ...keep].sort());
      expect(fs.readFileSync(nested, "utf8")).toBe("keep");
    } finally {
      await bootstrap.stop();
    }
  });

  it("未命名工程唯一复用，转正保留对话材料，关闭未转正工程彻底清理", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-temporary-project-"));
    const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
    try {
      const { apiBaseUrl, backendServices: services } = await bootstrap.start();
      const post = project_api(apiBaseUrl);
      const created = await post("/api/session/project/create-temporary", {
        languages: { target_language: "EN" },
      });
      expect(created).toMatchObject({
        ok: true,
        data: { project: { temporary: true, file_count: 0 } },
      });
      const temporary = created.data.project;
      expect(is_temporary_project_file_name(path.basename(temporary.path))).toBe(true);
      expect(path.dirname(temporary.path)).toBe(services.app.paths.get_projects_dir());
      expect(
        await post("/api/session/project/create-temporary", {
          languages: { target_language: "JA" },
        }),
      ).toMatchObject({ data: { project: { projectId: temporary.projectId } } });
      expect(await post("/api/settings/app", {})).toMatchObject({
        data: { settings: { recent_projects: [] } },
      });

      const snapshot = async (projectId: string) =>
        (await fetch(`${apiBaseUrl}/api/agent/snapshot?projectId=${projectId}`)).json();
      const {
        data: { chatId },
      } = await snapshot(temporary.projectId);
      const workspace = path.join(services.app.paths.get_agent_workspace_root_dir(), chatId);
      expect(fs.existsSync(workspace)).toBe(false);
      const upload = await fetch(
        `${apiBaseUrl}/api/agent/uploads?name=proof.txt&projectId=${temporary.projectId}`,
        { method: "POST", body: "attachment" },
      );
      const { data: attachment } = await upload.json();
      const reserved_path = path.join(
        path.dirname(temporary.path),
        create_temporary_project_file_name(),
      );
      expect(
        await post("/api/session/project/save-temporary", {
          projectId: temporary.projectId,
          path: reserved_path,
        }),
      ).toMatchObject({ error: { code: "request.validation_failed" } });
      const saved_path = path.join(temp.path, "saved.lg");
      const saved = await post("/api/session/project/save-temporary", {
        projectId: temporary.projectId,
        path: saved_path,
        allow_conflict_suffix: true,
      });
      expect(saved).toMatchObject({
        ok: true,
        data: {
          project: { path: saved_path, temporary: false },
          settings: { recent_projects: [{ path: saved_path, name: "saved.lg" }] },
        },
      });
      const saved_id = saved.data.project.projectId;
      expect(await snapshot(saved_id)).toMatchObject({ data: { chatId } });
      expect(fs.existsSync(temporary.path)).toBe(false);
      expect(fs.existsSync(workspace)).toBe(true);
      const downloaded = await fetch(
        `${apiBaseUrl}/api/agent/uploads/${attachment.uploadId}?projectId=${saved_id}`,
      );
      expect(await downloaded.text()).toBe("attachment");

      const next = await post("/api/session/project/create-temporary", {});
      const next_temporary = next.data.project;
      const next_snapshot = await snapshot(next_temporary.projectId);
      const next_workspace = path.join(
        services.app.paths.get_agent_workspace_root_dir(),
        next_snapshot.data.chatId,
      );
      await upload_workspace_fixture(apiBaseUrl, next_temporary.projectId);
      expect(fs.existsSync(next_workspace)).toBe(true);
      await post("/api/session/project/close", { projectId: next_temporary.projectId });
      expect(fs.existsSync(next_temporary.path)).toBe(false);
      expect(fs.existsSync(next_workspace)).toBe(false);
      expect(fs.existsSync(saved_path)).toBe(true);
    } finally {
      await bootstrap.stop();
    }
  });

  it("未命名工程转正后重开失败，重启仍能从正式工程取回原附件", async () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-save-restart-"));
    const options = create_options(root.path);
    const saved = path.join(root.path, "saved.lg");
    const first = new GuiBackendBootstrap(options);
    let uploadId: string;
    try {
      const { apiBaseUrl, backendServices } = await first.start();
      const post = project_api(apiBaseUrl);
      const { data } = await post("/api/session/project/create-temporary", {});
      const projectId = data.project.projectId;
      const upload = await fetch(
        `${apiBaseUrl}/api/agent/uploads?name=proof.txt&projectId=${projectId}`,
        {
          method: "POST",
          body: "attachment",
        },
      );
      uploadId = (await upload.json()).data.uploadId;
      vi.spyOn(backendServices, "openAgent").mockRejectedValueOnce(
        new Error("Cannot restore Agent."),
      );
      expect(
        await post("/api/session/project/save-temporary", { projectId, path: saved }),
      ).toMatchObject({
        error: { code: "data.committed_sync_failed" },
      });
    } finally {
      await first.stop();
    }
    const second = new GuiBackendBootstrap(options);
    try {
      const { apiBaseUrl } = await second.start();
      const { data } = await project_api(apiBaseUrl)("/api/session/project/open", { path: saved });
      const download = await fetch(
        `${apiBaseUrl}/api/agent/uploads/${uploadId}?projectId=${data.project.projectId}`,
      );
      expect(await download.text()).toBe("attachment");
    } finally {
      await second.stop();
    }
  });

  it("打开其他工程时仅回收已获授权、空闲且未写过的未命名工程", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-temporary-cleanup-"));
    const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
    try {
      const { apiBaseUrl, backendServices: services } = await bootstrap.start();
      const post = project_api(apiBaseUrl);
      const saved_path = path.join(temp.path, "saved.lg");
      const { data: saved } = await post("/api/session/project/create", {
        path: saved_path,
        source_paths: [],
      });
      const create_temporary = async () => {
        const { data } = await post("/api/session/project/create-temporary", {});
        return services.projects.require(data.project.projectId);
      };
      const open_saved = (discard_temporary_project_id?: string) =>
        post("/api/session/project/open", { path: saved_path, discard_temporary_project_id });
      const temporary = await create_temporary();
      expect(await open_saved()).toMatchObject({ ok: true });
      expect(fs.existsSync(temporary.path)).toBe(true);
      expect(
        await post("/api/session/project/open", {
          path: temporary.path,
          discard_temporary_project_id: temporary.id,
        }),
      ).toMatchObject({ ok: true });
      expect(fs.existsSync(temporary.path)).toBe(true);

      const lease = temporary.gate.begin_runtime("agent");
      try {
        expect(await open_saved(temporary.id)).toMatchObject({ ok: true });
        expect(fs.existsSync(temporary.path)).toBe(true);
      } finally {
        temporary.gate.finish_runtime(lease);
      }
      await post("/api/session/project/close", { projectId: saved.project.projectId });

      expect(await open_saved(temporary.id)).toMatchObject({
        ok: true,
        data: { project: { path: saved_path } },
      });
      expect(services.list_projects()).toMatchObject({
        projects: [{ project: { path: saved_path } }],
      });
      expect(fs.existsSync(temporary.path)).toBe(false);

      const updated = await create_temporary();
      expect(
        await post("/api/project/settings/update", {
          projectId: updated.id,
          target_language: "EN",
        }),
      ).toMatchObject({ ok: true });

      vi.spyOn(services.app.settings, "add_recent_project").mockImplementationOnce(() => {
        throw new Error("Cannot add the recent project.");
      });
      expect(
        await post("/api/session/project/save-temporary", {
          projectId: updated.id,
          path: path.join(temp.path, "promoted.lg"),
        }),
      ).toMatchObject({ ok: false });
      const restored = services.projects.find(updated.path)!; // 转正失败后已重开，授权使用新周期。
      expect(restored.id).not.toBe(updated.id);
      expect(await open_saved(restored.id)).toMatchObject({ ok: true });
      expect(fs.existsSync(updated.path)).toBe(true);
    } finally {
      await bootstrap.stop();
    }
  });

  it("已打开工程按预检、提交与重装阶段处理失败", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-rename-recovery-"));
    const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
    try {
      const { apiBaseUrl, backendServices: services } = await bootstrap.start();
      const post = project_api(apiBaseUrl);
      const { data } = await post("/api/session/project/create", {
        path: path.join(temp.path, "original.lg"),
        source_paths: [],
      });
      const project = services.projects.require(data.project.projectId);
      await post("/api/settings/recent-projects/add", { path: project.path });
      const endpoint = "/api/session/project/rename";
      const rename = (new_name: string) => post(endpoint, { projectId: project.id, new_name });
      for (const target of [{}, { projectId: project.id, path: project.path }]) {
        expect(await post(endpoint, { ...target, new_name: "renamed" })).toMatchObject({
          error: { code: "request.validation_failed" },
        });
      }
      expect(await rename("original")).toMatchObject({
        data: { project: { projectId: project.id } },
      });
      const occupied = path.join(path.dirname(project.path), "occupied.lg");
      fs.writeFileSync(occupied, "occupied");
      expect(await rename("occupied")).toMatchObject({ error: { code: "project.already_exists" } });
      expect(services.list_projects()).toMatchObject({
        projects: [{ project: { projectId: project.id } }],
      });
      const lease = project.gate.begin_runtime("agent");
      try {
        expect(await rename("renamed")).toMatchObject({ error: { code: "runtime.busy" } });
      } finally {
        project.gate.finish_runtime(lease);
      }

      vi.spyOn(NativeFs.prototype, "write_file_atomic").mockImplementationOnce(() => {
        throw new Error("Cannot update the recent path.");
      });
      expect(await rename("renamed")).toMatchObject({ error: { code: "file.io_failed" } });
      expect(fs.existsSync(project.path)).toBe(true);
      const target_path = path.join(path.dirname(project.path), "renamed.lg");
      expect(fs.existsSync(target_path)).toBe(false);
      expect(services.app.settings.has_recent_project(project.path)).toBe(true);

      const restored = services.projects.find(project.path)!;
      expect(restored.id).not.toBe(project.id);
      vi.spyOn(services, "openAgent").mockRejectedValueOnce(new Error("Cannot restore Agent."));
      expect(await post(endpoint, { projectId: restored.id, new_name: "renamed" })).toMatchObject({
        error: {
          code: "data.committed_sync_failed",
          details: { committed: true, path: target_path, action: "reload_project" },
        },
      });
      expect(services.list_projects()).toEqual({ projects: [] });
      expect(fs.existsSync(target_path)).toBe(true);
      expect(services.app.settings.has_recent_project(target_path)).toBe(true);
    } finally {
      await bootstrap.stop();
    }
  });

  it("工程副本隔离工作区，重置更换对话身份，关闭重开保留新对话", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-multi-project-"));
    const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
    try {
      const { apiBaseUrl } = await bootstrap.start();
      const post = async (route: string, body: object) => {
        const response = await fetch(apiBaseUrl + route, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const payload = await response.json();
        expect(payload).toMatchObject({ ok: true });
        return payload.data;
      };
      const first = await post("/api/session/project/create", {
        path: path.join(temp.path, "first.lg"),
        source_paths: [],
      });
      const second = await post("/api/session/project/create", {
        path: path.join(temp.path, "second.lg"),
        source_paths: [],
      });
      const projectId = first.project.projectId;
      expect(second.project.projectId).not.toBe(projectId);
      expect(await post("/api/session/project/open", { path: first.project.path })).toMatchObject({
        project: { projectId },
      });
      const snapshot = async (id: string) => {
        const response = await fetch(`${apiBaseUrl}/api/agent/snapshot?projectId=${id}`);
        expect(response.ok).toBe(true);
        return (await response.json()).data;
      };
      const { chatId } = await snapshot(projectId);
      const other = await snapshot(second.project.projectId);
      const root = new AppPathService({
        appRoot: temp.path,
        builtinRoot: path.join(temp.path, "builtin"),
      }).get_agent_workspace_root_dir();
      await upload_workspace_fixture(apiBaseUrl, projectId);
      fs.writeFileSync(path.join(root, chatId, "work", "proof.md"), "isolated");
      const copyPath = path.join(temp.path, "copy.lg");
      fs.copyFileSync(first.project.path, copyPath);
      const copy = await post("/api/session/project/open", { path: copyPath });
      const copyChat = await snapshot(copy.project.projectId);
      expect(copyChat.chatId).not.toBe(chatId);
      expect(fs.readFileSync(path.join(root, copyChat.chatId, "work", "proof.md"), "utf8")).toBe(
        "isolated",
      );
      const ack = await post("/api/agent/reset", { projectId });
      const replacement = await snapshot(projectId);
      expect(replacement).toMatchObject({ revision: ack.revision, entries: [] });
      expect(replacement.chatId).not.toBe(chatId);
      expect(fs.existsSync(path.join(root, replacement.chatId))).toBe(false);
      await upload_workspace_fixture(apiBaseUrl, projectId);
      fs.writeFileSync(path.join(root, replacement.chatId, "work", "proof.md"), "new chat");
      const stale_preview = await fetch(apiBaseUrl + "/api/agent/workspace/document", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, chatId, path: "work/proof.md" }),
      });
      expect(await stale_preview.json()).toMatchObject({ error: { code: "runtime.cancelled" } });
      expect(await snapshot(second.project.projectId)).toEqual(other);
      expect(fs.existsSync(path.join(root, chatId))).toBe(false);
      expect(fs.existsSync(path.join(root, copyChat.chatId, "work", "proof.md"))).toBe(true);
      await post("/api/session/project/close", { projectId });
      const reopened = await post("/api/session/project/open", { path: first.project.path });
      expect(reopened.project.projectId).not.toBe(projectId);
      expect((await snapshot(reopened.project.projectId)).chatId).toBe(replacement.chatId);
    } finally {
      await bootstrap.stop();
    }
  });

  it.each(["create", "import"])(
    "%s 固化原稿期间阻止同目录字体、预览与输出，结束后可重试",
    async (operation) => {
      using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-directory-boundary-"));
      const game = path.join(temp.path, "game");
      fs.mkdirSync(game);
      fs.writeFileSync(path.join(game, "game.pck"), godot_pack_fixture(create_godot_fixture()));
      const font_path = path.join(temp.path, "font.ttf");
      fs.writeFileSync(font_path, font_fixture([{ text: "Selected" }]));
      const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let pending: Promise<unknown> | undefined;
      try {
        const { backendServices: services, apiBaseUrl } = await bootstrap.start();
        const created = await services.create_project({
          path: path.join(temp.path, "first.lg"),
          source_paths: [game],
        });
        const project = services.projects.require(read_json_record(created.project).projectId);
        const preview = await project.content.preview_import_files({
          source_paths: [game],
        });
        const manifest = await services.read_manifest(project);
        const create = GameFormat.prototype.create_container;
        vi.spyOn(GameFormat.prototype, "create_container").mockImplementationOnce(async function (
          this: GameFormat,
          ...args
        ) {
          entered.resolve();
          await release.promise;
          return create.apply(this, args);
        });
        pending =
          operation === "create"
            ? services.create_project({
                path: path.join(temp.path, "next.lg"),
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
        expect(fs.existsSync(path.join(game, ".tmp"))).toBe(false);
        for (const method of ["inspect", "apply"]) {
          const response = await fetch(apiBaseUrl + "/api/toolbox/game-font/" + method, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ game_path: game, font_path }),
          });
          expect(response.status).toBe(423);
          expect(await response.json()).toMatchObject({ error: { code: "file.busy" } });
        }
        await expect(
          project.content.preview_import_files({ source_paths: [game] }),
        ).rejects.toMatchObject({ code: "file.busy" });
        await expect(
          project.generation.generate_files_to_directory(temp.path),
        ).rejects.toMatchObject({ code: operation === "create" ? "file.busy" : "runtime.busy" });
        release.resolve();
        await pending;
        await expect(
          services.gameFont.inspect({ game_path: game, font_path }),
        ).resolves.toBeDefined();
        await expect(
          project.generation.generate_files_to_directory(temp.path),
        ).resolves.toMatchObject({ accepted: true });
      } finally {
        release.resolve();
        await Promise.allSettled(pending ? [pending] : []);
        await bootstrap.stop();
      }
    },
  );

  it.each(["import", "font"])(
    "关闭在途 %s 时等待目录回滚与清理，随后才关闭数据库和 Gateway",
    async (operation) => {
      using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-import-shutdown-"));
      const game = path.join(temp.path, "game");
      fs.mkdirSync(path.join(game, "data"), { recursive: true });
      fs.mkdirSync(path.join(game, "js"));
      fs.mkdirSync(path.join(game, "img"));
      fs.mkdirSync(path.join(game, "fonts"));
      fs.writeFileSync(path.join(game, "fonts/main.ttf"), "original font");
      const font_path = path.join(temp.path, "selected.ttf");
      fs.writeFileSync(font_path, font_fixture([{ text: "Selected" }]));
      const original = JSON.stringify({ hasEncryptedImages: true, encryptionKey: MEDIA_KEY });
      fs.writeFileSync(path.join(game, "data/System.json"), original);
      fs.writeFileSync(path.join(game, "js/rmmz_core.js"), "// fixture");
      fs.writeFileSync(path.join(game, "img/a.png_"), encrypted_media(png_fixture()));
      const committed = Promise.withResolvers<void>(),
        cleanup = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      const rename = NativeFs.prototype.rename,
        remove = NativeFs.prototype.remove_async;
      vi.spyOn(NativeFs.prototype, "rename").mockImplementation(function (
        this: NativeFs,
        from,
        to,
      ) {
        rename.call(this, from, to);
        if (
          from.startsWith(path.join(game, ".tmp", "writing") + path.sep) &&
          to === path.join(game, "img", "a.png")
        )
          committed.resolve();
      });
      vi.spyOn(NativeFs.prototype, "remove_async").mockImplementation(async function (
        this: NativeFs,
        target,
        options,
      ) {
        if (path.dirname(target) === path.join(game, ".tmp", "garbage")) {
          cleanup.resolve();
          await release.promise;
        }
        await remove.call(this, target, options);
      });
      const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
      try {
        const started = await bootstrap.start();
        const request = fetch(
          started.apiBaseUrl +
            (operation === "font" ? "/api/toolbox/game-font/apply" : "/api/session/project/create"),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
              operation === "font"
                ? { game_path: game, font_path }
                : { path: path.join(temp.path, "cancelled.lg"), source_paths: [game] },
            ),
          },
        );
        const settled = Promise.allSettled([request]);
        await committed.promise;
        let stopped = false;
        const closing = bootstrap.stop().then(() => {
          stopped = true;
        });
        await cleanup.promise;
        expect(stopped).toBe(false);
        expect(fs.readFileSync(path.join(game, "data/System.json"), "utf8")).toBe(original);
        expect(fs.existsSync(path.join(game, "img/a.png"))).toBe(false);
        expect(fs.readFileSync(path.join(game, "fonts/main.ttf"), "utf8")).toBe("original font");
        release.resolve();
        await closing;
        await settled;
        expect(bootstrap.isStopped()).toBe(true);
        expect(fs.existsSync(path.join(temp.path, "cancelled.lg"))).toBe(false);
        expect(fs.existsSync(path.join(game, ".tmp"))).toBe(false);
      } finally {
        release.resolve();
        await bootstrap.stop();
      }
    },
    15000,
  );

  it("技能管理在无工程时可用，有无工程的补全共用同名选择、启停和排序", async () => {
    using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skills-gateway-"));
    const app_root = temporary.path;
    const options = create_options(app_root);
    const paths = new AppPathService(options);
    for (const name of ["first", "second"]) {
      const directory = path.join(paths.get_agent_user_skill_dir(), name);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, "SKILL.md"),
        `---\nname: ${name}\ndescription: User skill\n---\nBody`,
      );
    }
    const builtin = path.join(paths.get_agent_builtin_skill_dir(), "first");
    fs.mkdirSync(builtin, { recursive: true });
    fs.writeFileSync(
      path.join(builtin, "SKILL.md"),
      "---\nname: first\ndescription: Built-in skill\n---\nBody",
    );
    const bootstrap = new GuiBackendBootstrap(options);
    try {
      const { apiBaseUrl } = await bootstrap.start();
      /** 通过真实 Gateway 写配置，确保路由绑定和持久化共同生效。 */
      const post = async (route: string, body: Record<string, unknown> = {}) => {
        const response = await fetch(`${apiBaseUrl}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(response.ok).toBe(true);
        return response.json();
      };
      const management = await post("/api/skills/snapshot");
      expect(management.data.skills).toContainEqual(
        expect.objectContaining({ name: "second", source: "user", enabled: true }),
      );
      const no_project = await post("/api/agent/skills");
      expect(no_project.data).toMatchObject([
        { name: "first", displayDescriptions: { "en-US": "User skill" } },
        { name: "second" },
      ]);
      const { data: created } = await post("/api/session/project/create", {
        path: path.join(app_root, "skills.lg"),
        source_paths: [],
      });
      const projectId = created.project.projectId;
      /** 从会话公开快照观察生效时机。 */
      const project_skills = async (): Promise<AgentSkillSnapshot[]> => {
        const response = await fetch(`${apiBaseUrl}/api/agent/snapshot?projectId=${projectId}`);
        const payload = (await response.json()) as { data: { skills: AgentSkillSnapshot[] } };
        return payload.data.skills;
      };
      const names = async () => (await project_skills()).map((skill) => skill.name);
      expect(await project_skills()).toEqual(no_project.data);
      await post("/api/skills/reorder", { names: ["second", "first"] });
      expect(await names()).toEqual(["second", "first"]);
      await post("/api/skills/enabled", { source: "user", name: "second", enabled: false });
      expect(await names()).toEqual(["first"]);
      await post("/api/agent/reset", { projectId });
      expect(await names()).toEqual(["first"]);
      await post("/api/skills/enabled", { source: "user", name: "second", enabled: true });
      expect(await names()).toEqual(["second", "first"]);
      // 文件 API 与真实磁盘贯通，普通参考文件不改变技能候选。
      const skill = { source: "user", name: "first" };
      await expect(post("/api/skills/tree", skill)).resolves.toMatchObject({
        data: { entries: [{ path: "SKILL.md", kind: "file" }] },
      });
      await post("/api/skills/file/change", {
        ...skill,
        operation: "create_file",
        path: "reference.md",
      });
      const read = await post("/api/skills/file/read", { ...skill, path: "reference.md" });
      await post("/api/skills/file/save", {
        ...skill,
        path: "reference.md",
        revision: read.data.revision,
        text: "Reference\n",
      });
      expect(
        fs.readFileSync(
          path.join(paths.get_agent_user_skill_dir(), "first", "reference.md"),
          "utf8",
        ),
      ).toBe("Reference\n");
      const main = await post("/api/skills/file/read", { ...skill, path: "SKILL.md" });
      await post("/api/skills/file/save", {
        ...skill,
        path: "SKILL.md",
        revision: main.data.revision,
        document: { ...main.data.document, name: "renamed", description: "Updated fixture" },
      });
      const after_rename = await project_skills();
      expect(after_rename).toMatchObject([
        { name: "first", displayDescriptions: { "en-US": "Built-in skill" } },
        { name: "second" },
        { name: "renamed" },
      ]);
      await expect(post("/api/agent/skills")).resolves.toMatchObject({ data: after_rename });
      const personality = await post("/api/agent/personality/read");
      const customized = await post("/api/agent/personality/save", {
        revision: personality.data.revision,
        body: "Custom integration role",
      });
      expect(customized.data.body).toBe("Custom integration role");
      const reset = await post("/api/agent/personality/save", {
        revision: customized.data.revision,
        body: null,
      });
      expect(reset.data.body).toBe("Test personality.");
      await post("/api/skills/delete", { source: "user", name: "renamed" });
      expect(await names()).toEqual(["first", "second"]);
    } finally {
      await bootstrap.stop();
    }
  });

  it.for(["关闭 Gateway", "工程改名"])(
    "%s时取消流式上传并清理半成品",
    async (operation, { onTestFinished }) => {
      const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-file-upload-"));
      onTestFinished(() => fs.rmSync(app_root, { recursive: true, force: true }));
      const bootstrap = new GuiBackendBootstrap(create_options(app_root));
      try {
        const { apiBaseUrl, backendServices: services } = await bootstrap.start();
        const post = project_api(apiBaseUrl);
        const created = await post("/api/session/project/create", {
          path: path.join(app_root, "test.lg"),
          source_paths: [],
        });
        expect(created).toMatchObject({ ok: true });
        const projectId = created.data.project.projectId;
        const agent_snapshot = await fetch(
          `${apiBaseUrl}/api/agent/snapshot?projectId=${projectId}`,
        );
        const { chatId } = (await agent_snapshot.json()).data;
        const uploads = path.join(
          services.app.paths.get_agent_workspace_root_dir(),
          chatId,
          "uploads",
        );
        const pending = new Promise<void>((resolve) => {
          const request = http.request(
            `${apiBaseUrl}/api/agent/uploads?name=unfinished.bin&projectId=${projectId}`,
            { method: "POST", headers: { "Content-Type": "application/octet-stream" } },
            (response) => {
              response.resume();
              response.on("end", resolve);
            },
          );
          request.on("error", () => resolve());
          request.write(Buffer.from([0, 255, 1]));
          onTestFinished(() => {
            request.destroy();
          });
        });
        await vi.waitFor(() =>
          expect(
            fs.existsSync(uploads) &&
              fs.readdirSync(uploads).some((name) => name.endsWith(".part")),
          ).toBe(true),
        );
        if (operation === "工程改名") {
          expect(
            await post("/api/session/project/rename", { projectId, new_name: "renamed" }),
          ).toMatchObject({
            ok: true,
          });
        } else {
          await bootstrap.stop();
          expect(bootstrap.isStopped()).toBe(true);
        }
        await pending;
        expect(fs.readdirSync(uploads)).toEqual([]);
      } finally {
        await bootstrap.stop();
      }
    },
  );
  it("关闭真实 Gateway 时取消在途接口测试并完成请求排空", async ({ onTestFinished }) => {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-gateway-model-test-"));
    onTestFinished(() => fs.rmSync(app_root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(app_root, "version.txt"), "1.2.3", "utf8");
    let started_request!: () => void;
    const ready = new Promise<void>((resolve) => {
      started_request = resolve;
    });
    const cancelled = vi.fn();
    const request = vi
      .spyOn(LLMClient.prototype, "request")
      .mockImplementation(async (_input, signal) => {
        started_request();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              cancelled();
              reject(signal.reason);
            },
            { once: true },
          );
        });
      });
    onTestFinished(() => request.mockRestore());
    const bootstrap = new GuiBackendBootstrap(create_options(app_root));
    try {
      const started = await bootstrap.start();
      const provider_id = "shutdown-provider";
      const model_id = "shutdown-fixture";
      started.backendServices.app.settings.save_setting({
        providers: [
          {
            id: provider_id,
            provider: "custom",
            name: "Shutdown Test",
            protocol: "openai-completions",
            api_url: "https://example.test/v1",
            api_key: "test-key",
            models: [
              {
                id: model_id,
                model_id: "test-model",
              },
            ],
          },
        ],
      });
      const pending = Promise.allSettled([
        fetch(`${started.apiBaseUrl}/api/models/entries/test`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider_id, id: model_id }),
        }),
      ]);
      await ready;
      await bootstrap.stop();
      await pending;
      expect(cancelled).toHaveBeenCalledOnce();
      expect(bootstrap.isStopped()).toBe(true);
    } finally {
      await bootstrap.stop();
    }
  });

  it("启动真实 Agent 与 Gateway，公开 API 保存工作区文件并打开目录", async ({ onTestFinished }) => {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-gui-backend-"));
    onTestFinished(() => fs.rmSync(app_root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(app_root, "version.txt"), "1.2.3", "utf8");
    const destination = path.join(app_root, "saved.md");
    const pick_save_path = vi.fn(async () => destination);
    const open_directory = vi.fn(async () => undefined);
    const bootstrap = new GuiBackendBootstrap({
      ...create_options(app_root),
      openDirectory: open_directory,
      pickSavePath: pick_save_path,
    });

    try {
      const started = await bootstrap.start();
      expect(check_catalog).toHaveBeenCalledOnce();
      const health = await fetch(`${started.apiBaseUrl}/api/health`);
      const agent = await fetch(started.apiBaseUrl + "/api/session/projects");

      await expect(health.json()).resolves.toMatchObject({ ok: true });
      await expect(agent.json()).resolves.toMatchObject({
        ok: true,
        data: { projects: [] },
      });
      const paths = new AppPathService({
        appRoot: app_root,
        builtinRoot: path.join(app_root, "builtin"),
      });
      const source = path.join(app_root, "source.txt");
      fs.writeFileSync(source, "source");
      const project = await fetch(started.apiBaseUrl + "/api/session/project/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: path.join(app_root, "test.lg"),
          source_paths: [source],
          languages: { source_language: "EN", target_language: "ZH" },
        }),
      });
      const created = await project.json();
      expect(created).toMatchObject({ ok: true });
      const projectId = created.data.project.projectId;
      const snapshot = await fetch(
        `${started.apiBaseUrl}/api/agent/snapshot?projectId=${projectId}`,
      );
      await upload_workspace_fixture(started.apiBaseUrl, projectId);
      const scope = { projectId, chatId: (await snapshot.json()).data.chatId };
      const directory = path.join(
        paths.get_agent_workspace_root_dir(),
        scope.chatId,
        "work",
        "报告",
      );
      fs.mkdirSync(directory, { recursive: true });
      const file = path.join(directory, "结果 # 1.md");
      fs.writeFileSync(file, "报告");
      const open = await fetch(`${started.apiBaseUrl}/api/agent/workspace/activate-path`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...scope, path: "work/报告/结果%20%23%201.md" }),
      });
      await expect(open.json()).resolves.toEqual({ ok: true, data: { status: "saved" } });
      expect(fs.readFileSync(destination).equals(fs.readFileSync(file))).toBe(true);
      expect(pick_save_path).toHaveBeenCalledWith("结果 # 1.md");
      const folder = await fetch(started.apiBaseUrl + "/api/agent/workspace/activate-path", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...scope, path: "work/报告/" }),
      });
      await expect(folder.json()).resolves.toEqual({ ok: true, data: { status: "opened" } });
      expect(open_directory).toHaveBeenCalledWith(directory);
      const missing = await fetch(`${started.apiBaseUrl}/api/agent/workspace/activate-path`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...scope, path: "work/missing.md" }),
      });
      expect(missing.status).toBe(404);
      await expect(missing.json()).resolves.toMatchObject({
        ok: false,
        error: { code: "file.not_found" },
      });
    } finally {
      await bootstrap.stop();
    }

    expect(bootstrap.isStopped()).toBe(true);
  });

  it("资源加载失败回滚网络入口，修复资源后可重新启动", async () => {
    using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-bootstrap-failure-"));
    const options = create_options(directory.path);
    const paths = new AppPathService(options);
    fs.writeFileSync(paths.get_agent_system_prompt_path(), "invalid template");
    const original_fetch = globalThis.fetch;
    const bootstrap = new GuiBackendBootstrap(options);
    try {
      await expect(bootstrap.start()).rejects.toMatchObject({ code: "file.invalid_structure" });
      expect(bootstrap.isStopped()).toBe(true);
      expect(globalThis.fetch).toBe(original_fetch);
      create_options(directory.path);
      const started = await bootstrap.start();
      await expect((await fetch(started.apiBaseUrl + "/api/health")).json()).resolves.toMatchObject(
        { ok: true },
      );
    } finally {
      await bootstrap.stop();
    }
    expect(globalThis.fetch).toBe(original_fetch);
  });

  it("本地化 system.md 损坏时在启动阶段立即失败，修复后可重新启动", async () => {
    using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-bootstrap-locale-fail-"));
    const options = create_options(directory.path);
    const paths = new AppPathService(options);
    const localized_system = path.join(
      path.dirname(paths.get_agent_system_prompt_path()),
      "locales",
      "en-US",
      "system.md",
    );
    fs.mkdirSync(path.dirname(localized_system), { recursive: true });
    fs.writeFileSync(localized_system, "corrupted english template without slot");
    const bootstrap = new GuiBackendBootstrap(options);
    try {
      await expect(bootstrap.start()).rejects.toMatchObject({ code: "file.invalid_structure" });
      expect(bootstrap.isStopped()).toBe(true);
      fs.writeFileSync(localized_system, "English prompt.\n{{agent_personality}}");
      const started = await bootstrap.start();
      await expect((await fetch(started.apiBaseUrl + "/api/health")).json()).resolves.toMatchObject(
        { ok: true },
      );
    } finally {
      await bootstrap.stop();
    }
  });

  it("启动期间并发停止等待资源就绪并关闭完整生命周期", async () => {
    using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-bootstrap-stop-"));
    const original_fetch = globalThis.fetch;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const start_resources = BackendResources.start;
    vi.spyOn(BackendResources, "start").mockImplementationOnce(async (options) => {
      const resources = await start_resources(options);
      entered.resolve();
      await release.promise;
      return resources;
    });
    const bootstrap = new GuiBackendBootstrap(create_options(directory.path));
    const starting = bootstrap.start();
    const rejected = expect(starting).rejects.toMatchObject({ code: "runtime.disposed" });
    try {
      await entered.promise;
      const stopping = Promise.all([bootstrap.stop(), bootstrap.stop()]);
      await expect(bootstrap.start()).rejects.toMatchObject({ code: "runtime.internal_invariant" });
      expect(bootstrap.isStopped()).toBe(false);
      release.resolve();
      await rejected;
      await stopping;
      expect(bootstrap.isStopped()).toBe(true);
      expect(globalThis.fetch).toBe(original_fetch);
    } finally {
      release.resolve();
      await bootstrap.stop();
    }
  });

  it("多个关闭阶段失败仍释放监听器和网络入口，并汇总全部异常", async () => {
    using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-bootstrap-cleanup-"));
    const original_fetch = globalThis.fetch;
    const bootstrap = new GuiBackendBootstrap(create_options(directory.path));
    const started = await bootstrap.start();
    const failures = [new Error("gateway cleanup")];
    const stop_gateway = ApiGatewayServer.prototype.stop;
    vi.spyOn(ApiGatewayServer.prototype, "stop").mockImplementationOnce(async function (
      this: ApiGatewayServer,
    ) {
      await stop_gateway.call(this);
      throw failures[0];
    });
    for (const prototype of [BackendServices.prototype, BackendResources.prototype]) {
      const failure = new Error(`${prototype.constructor.name} cleanup`);
      failures.push(failure);
      fail_after_dispose(prototype, failure);
    }
    try {
      await expect(bootstrap.stop()).rejects.toMatchObject({ errors: failures });
      expect(bootstrap.isStopped()).toBe(true);
      expect(globalThis.fetch).toBe(original_fetch);
      await expect(fetch(started.apiBaseUrl + "/api/health")).rejects.toThrow();
      await expect(bootstrap.stop()).resolves.toBeUndefined();
    } finally {
      await bootstrap.stop();
    }
  });
});

function project_api(base_url: string) {
  return async (route: string, body: object) => {
    const response = await fetch(base_url + route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.json();
  };
}

/** 用测试自有资源启动真实服务，避免动态内置技能影响生命周期验证。 */
function create_options(app_root: string) {
  const builtin_root = path.join(app_root, "builtin");
  const paths = new AppPathService({ appRoot: app_root, builtinRoot: builtin_root });
  fs.mkdirSync(paths.get_builtin_path("providers"), { recursive: true });
  fs.copyFileSync(
    "builtin/providers/custom.json",
    paths.get_builtin_path("providers", "custom.json"),
  );
  fs.writeFileSync(path.join(app_root, "version.txt"), "1.2.3");
  fs.writeFileSync(
    paths.get_agent_system_prompt_path(),
    "Test system prompt.\n{{agent_personality}}",
  );
  fs.writeFileSync(path.join(builtin_root, "personality.md"), "Test personality.");
  return {
    appRoot: app_root,
    defaultAppLanguage: "ZH" as const,
    builtinRoot: builtin_root,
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
    workerExecution: { kind: "in_process" as const },
  };
}

/** 真实清理完成后注入故障，避免故障测试本身遗留监听器、线程或网络入口。 */
function fail_after_dispose(
  prototype: { dispose(drained?: Promise<void>): Promise<void> },
  failure: Error,
): void {
  const dispose = prototype.dispose;
  vi.spyOn(prototype, "dispose").mockImplementationOnce(async function (
    this: typeof prototype,
    drained,
  ) {
    await dispose.call(this, drained);
    throw failure;
  });
}

/** 首次上传建立真实工作区，供文件预览与工程搬迁用例写入样本。 */
async function upload_workspace_fixture(apiBaseUrl: string, projectId: string): Promise<void> {
  const response = await fetch(
    apiBaseUrl + "/api/agent/uploads?name=fixture.txt&projectId=" + projectId,
    { method: "POST", body: "fixture" },
  );
  expect(response.ok).toBe(true);
}
