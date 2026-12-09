import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { AppPathService, resolve_preset_file } from "./app-path-service";

describe("AppPathService", () => {
  it("区分内置根、应用根与可写数据根，打包态或不可写根回退用户目录", () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-path-"));
    const app_root = temp.path;
    const builtin_root = path.join(app_root, "builtin");
    const service = new AppPathService({
      appRoot: app_root,
      builtinRoot: builtin_root,
      env: {},
      platform: "win32",
    });

    expect(service.get_app_root()).toBe(path.resolve(app_root));
    expect(service.get_data_root()).toBe(path.resolve(app_root));
    expect(service.get_config_path()).toBe(path.join(app_root, "userdata", "config.json"));
    expect(service.get_projects_dir()).toBe(path.join(app_root, "userdata/projects"));
    expect(service.get_agent_node_root_dir()).toBe(path.join(app_root, "userdata/node"));
    expect(service.get_agent_python_root_dir()).toBe(path.join(app_root, "userdata/python"));
    expect(service.get_agent_models_dir()).toBe(path.join(app_root, "userdata/models"));
    expect(service.get_agent_preparation_lock_path()).toBe(
      path.join(app_root, "userdata/node.lock"),
    );
    expect(service.get_berserker_version_dir("1.2.4")).toBe(
      path.join(app_root, "userdata", "berserker", "v1.2.4"),
    );
    expect(service.get_agent_system_prompt_path()).toBe(path.join(builtin_root, "system.md"));
    expect(service.get_quality_rule_builtin_preset_dir("glossary")).toBe(
      path.join(builtin_root, "glossary", "preset"),
    );
    expect(service.get_prompt_template_dir("ZH")).toBe(
      path.join(builtin_root, "translation_prompt", "template", "zh"),
    );

    const home_data_root = path.join(os.homedir(), "LinguaGacha");
    const appimage = new AppPathService({
      appRoot: app_root,
      builtinRoot: builtin_root,
      env: { APPIMAGE: "/tmp/LinguaGacha.AppImage" },
      platform: "linux",
    });
    const blocked = path.join(app_root, "blocked-file");
    fs.writeFileSync(blocked, "not a dir");
    const readonly_svc = new AppPathService({
      appRoot: blocked,
      builtinRoot: builtin_root,
      env: {},
      platform: "win32",
    });
    expect(appimage.get_data_root()).toBe(home_data_root);
    expect(readonly_svc.get_data_root()).toBe(home_data_root);
  });

  it("resolve_preset_file 归一 NFC、按需兼容旧命名空间并拒绝逃逸与非法来源", () => {
    const builtin_directory = path.join("builtin", "glossary", "preset");
    const user_directory = path.join("userdata", "glossary");

    expect(
      resolve_preset_file({
        virtual_id: "user:Português.json".normalize("NFD"),
        extension: ".json",
        builtin_directory,
        user_directory,
      }),
    ).toEqual({
      source: "user",
      file_name: "Português.json",
      file_path: path.join(user_directory, "Português.json"),
    });
    expect(
      resolve_preset_file({
        virtual_id: "builtin:glossary:demo.json",
        extension: ".json",
        builtin_directory,
        user_directory,
        allow_legacy_namespace: true,
      }),
    ).toEqual({
      source: "builtin",
      file_name: "demo.json",
      file_path: path.join(builtin_directory, "demo.json"),
    });

    for (const bad of [
      "builtin:glossary:demo.txt",
      "builtin:../demo.txt",
      "builtin:folder/demo.txt",
      "builtin:folder\\demo.txt",
      "builtin:/demo.txt",
      "builtin:C:\\demo.txt",
      "builtin:demo\0.txt",
      "external:demo.txt",
      "builtin:demo.json",
    ]) {
      expect(() =>
        resolve_preset_file({
          virtual_id: bad,
          extension: ".txt",
          builtin_directory: "b",
          user_directory: "u",
        }),
      ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    }
  });
});
