import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  change_skill_file,
  read_skill_file,
  read_skill_tree,
  skill_existing_path,
  write_skill_file,
} from "./agent-skill-files";

const skill = { source: "user" as const, name: "sample" };

function fixture() {
  const temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-files-"));
  const root = fs.realpathSync(temporary.path);
  fs.writeFileSync(
    path.join(root, "SKILL.md"),
    "---\nname: sample\ndescription: example\n---\n\nBody",
  );
  return { root, [Symbol.dispose]: () => temporary[Symbol.dispose]() };
}

describe("技能文件", () => {
  it("目录树按目录优先排序、二进制只返回信息，支持读写移动删除并保护入口与 ui.json", async () => {
    using f = fixture();
    fs.mkdirSync(path.join(f.root, "z-folder/nested"), { recursive: true });
    fs.mkdirSync(path.join(f.root, "a-folder"));
    fs.writeFileSync(path.join(f.root, "a.md"), "");
    fs.writeFileSync(path.join(f.root, "z-folder/a.md"), "");
    fs.writeFileSync(path.join(f.root, "ui.json"), "{}");
    fs.writeFileSync(path.join(f.root, "asset.bin"), Buffer.from([0, 255, 1]));

    expect(read_skill_tree(f.root).map((e) => e.path)).toEqual([
      "a-folder",
      "z-folder",
      "z-folder/nested",
      "z-folder/a.md",
      "a.md",
      "asset.bin",
      "SKILL.md",
    ]);
    expect(read_skill_file(f.root, skill, "asset.bin").text).toBeNull();

    await change_skill_file(f.root, { operation: "create_directory", path: "references" });
    await change_skill_file(f.root, { operation: "create_file", path: "references/note.md" });
    write_skill_file(skill_existing_path(f.root, "references/note.md"), "  text\n\n");
    await expect(
      change_skill_file(f.root, {
        operation: "move",
        path: "references/note.md",
        destination: "a.md",
      }),
    ).rejects.toMatchObject({ code: "file.already_exists" });
    expect(fs.readFileSync(path.join(f.root, "a.md"), "utf8")).toBe("");
    await change_skill_file(f.root, {
      operation: "move",
      path: "references/note.md",
      destination: "note.md",
    });
    expect(read_skill_file(f.root, skill, "note.md").text).toBe("  text\n\n");
    await change_skill_file(f.root, { operation: "delete", path: "references" });
    expect(fs.existsSync(path.join(f.root, "references"))).toBe(false);

    for (const rel of ["ui.json", "UI.JSON", "../outside.md", "skill.md"]) {
      expect(() => read_skill_file(f.root, skill, rel)).toThrow();
    }
    for (const operation of ["create_file", "delete", "move"] as const) {
      for (const rel of ["SKILL.md", "ui.json"]) {
        await expect(
          change_skill_file(f.root, { operation, path: rel, destination: "other.md" }),
        ).rejects.toThrow();
      }
    }
  });

  it("包内链接不参与读取或创建，父目录删除保护隐藏后代", async () => {
    using f = fixture();
    using outside = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-outside-"));
    fs.writeFileSync(path.join(outside.path, "secret.md"), "private");
    fs.symlinkSync(outside.path, path.join(f.root, "linked"), "junction");
    expect(read_skill_tree(f.root).some((e) => e.path === "linked")).toBe(false);
    expect(() => read_skill_file(f.root, skill, "linked/secret.md")).toThrow();
    await expect(
      change_skill_file(f.root, { operation: "create_file", path: "linked/new.md" }),
    ).rejects.toThrow();
    fs.mkdirSync(path.join(f.root, "nested"));
    fs.writeFileSync(path.join(f.root, "nested/ui.json"), "{}");
    await expect(
      change_skill_file(f.root, { operation: "delete", path: "nested" }),
    ).rejects.toThrow();
    expect(fs.readFileSync(path.join(outside.path, "secret.md"), "utf8")).toBe("private");
  });
});
