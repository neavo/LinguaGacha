import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { create_agent_workspace_runtime_api } from "./api";

let directory = "";
let previous_cwd = "";

beforeEach(() => {
  previous_cwd = process.cwd();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "lg-ws-api-"));
  process.chdir(directory);
});

afterEach(() => {
  process.chdir(previous_cwd);
  fs.rmSync(directory, { recursive: true, force: true });
});

function create_api(skill_directories: Record<string, string> = {}) {
  return create_agent_workspace_runtime_api({
    userSkillDirectory: path.join(directory, "user-skills"),
    fontsDirectory: path.join(directory, "fonts"),
    modelsDirectory: path.join(directory, "models"),
    acquireResource: vi.fn(),
    emitImage: vi.fn(),
    setDoing: vi.fn(),
    skillDirectories: skill_directories,
  });
}

describe("AgentWorkspaceRuntimeApi 数据与技能原语", () => {
  it("readDataset 区分 JSON 与 JSONL，iterDataset 流式逐行读取并拒绝 JSON 数据集", async () => {
    const ws = create_api();
    fs.writeFileSync(
      path.join(directory, ws.contract.datasets.project_meta!.path),
      JSON.stringify({ target_language: "ZH" }),
    );
    fs.mkdirSync(path.dirname(path.join(directory, ws.contract.datasets.items!.path)), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(directory, ws.contract.datasets.items!.path),
      '{"item_id":1,"src":"a\\u2028b"}\n\n{"item_id":2,"src":"c"}\n',
    );

    await expect(ws.readDataset("project_meta")).resolves.toEqual({
      target_language: "ZH",
    });
    await expect(ws.readDataset("items")).resolves.toEqual([
      { item_id: 1, src: "a\u2028b" },
      { item_id: 2, src: "c" },
    ]);

    const stream = ws.iterDataset("items");
    expect((await stream.next()).value).toEqual({ item_id: 1, src: "a\u2028b" });
    await stream.return(undefined);
    await expect(ws.readDataset("nonexistent")).rejects.toThrow(TypeError);
    await expect(ws.iterDataset("project_meta").next()).rejects.toThrow(TypeError);
  });

  it("writeChanges 自动创建父目录并支持覆写、追加与空集合", async () => {
    const ws = create_api();
    const target = path.join(directory, ws.contract.changes.items!.updates!.path);
    const first = { item_id: 1, fp: "a", dst: "译" };
    const second = { item_id: 2, fp: "b", dst: "文" };
    expect(await ws.writeChanges("items", "updates", [first])).toBe(1);
    const original = fs.readFileSync(target, "utf8");
    fs.writeFileSync(target, original.trimEnd()); // 外部脚本可省略末尾换行。
    await ws.writeChanges("items", "updates", [second], { append: true });
    await expect(ws.writeChanges("items", "updates", [undefined])).rejects.toThrow(TypeError);
    expect(
      fs
        .readFileSync(target, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([first, second]);
    await ws.writeChanges("items", "updates", []);
    expect(fs.readFileSync(target, "utf8")).toBe("");
    await expect(ws.writeChanges("items", "creates", [])).rejects.toThrow(TypeError);
  });

  it("skillPath 返回当前生效包路径并拒绝越界路径或未知技能", () => {
    const skill_dir = path.join(directory, "skills", "demo");
    const ws = create_api({ demo: skill_dir });
    expect(ws.skillPath("demo")).toBe(skill_dir);
    expect(ws.skillPath("demo", "scripts/tool.py")).toBe(
      path.resolve(skill_dir, "scripts", "tool.py"),
    );
    expect(() => ws.skillPath("missing")).toThrow();
    expect(() => ws.skillPath("demo", "../escape.js")).toThrow();
  });

  it("受限子代理模式硬移除写回与状态汇报接口，仅保留只读数据集、看图与专属目录", async () => {
    const work_dir = path.join(directory, "work", "subagents", "yuzu-1");
    const emit_image = vi.fn(async () => undefined);
    const ws = create_agent_workspace_runtime_api({
      skillDirectories: {},
      userSkillDirectory: path.join(directory, "user-skills"),
      fontsDirectory: path.join(directory, "fonts"),
      modelsDirectory: path.join(directory, "models"),
      acquireResource: vi.fn(),
      emitImage: emit_image,
      workDirectory: work_dir,
      restricted: true,
    });

    expect(ws.workDirectory).toBe(work_dir);
    expect("writeChanges" in ws).toBe(false);
    expect("setDoing" in ws).toBe(false);
    expect("generateFiles" in ws).toBe(false);
    expect(typeof ws.readDataset).toBe("function");
    expect(typeof ws.iterDataset).toBe("function");
    await ws.emitImage("work/preview.png");
    expect(emit_image).toHaveBeenCalledOnce();
  });
});
