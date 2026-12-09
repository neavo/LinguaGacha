import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { QUALITY_RULE_KINDS, QualityRule } from "../../../domain/quality";
import { NativeFs } from "../../../native/native-fs";
import { prepare_agent_workspace_changes } from "./changes";
import { AGENT_WORKSPACE_CHANGE_OPERATIONS, AGENT_WORKSPACE_CHANGE_PATHS } from "./paths";

const workspaces: string[] = [];

afterEach(() => {
  for (const ws of workspaces.splice(0)) fs.rmSync(ws, { recursive: true, force: true });
});

function create_workspace(): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-agent-parser-"));
  workspaces.push(ws);
  for (const rel of [
    AGENT_WORKSPACE_CHANGE_PATHS.items.updates,
    AGENT_WORKSPACE_CHANGE_PATHS.prompts.updates,
    ...QUALITY_RULE_KINDS.flatMap((k) =>
      AGENT_WORKSPACE_CHANGE_OPERATIONS.map((op) => AGENT_WORKSPACE_CHANGE_PATHS[k][op]),
    ),
  ]) {
    const file = path.join(ws, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "", "utf8");
  }
  return ws;
}

function write(ws: string, rel: string, rows: Array<string | Record<string, unknown>>): void {
  const file = path.join(ws, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n")}\n`,
    "utf8",
  );
}

describe("Agent workspace change parser", () => {
  it("条目更新保留合法行并拒绝坏 JSON、非人工状态、非法指纹与空变更", async () => {
    const ws = create_workspace();
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS.items.updates, [
      { item_id: 1, fp: "opaque-fp", dst: "" },
      "{broken",
      { item_id: 2, fp: "ghij", status: "NONE" },
      { item_id: 3, fp: "ghij", status: "RULE_SKIPPED" },
      { item_id: 4, fp: 42, dst: "X" },
      { item_id: 5, fp: "abcd" },
      { item_id: 6, fp: "", dst: "X" },
    ]);
    const parsed = await prepare_agent_workspace_changes({
      nativeFs: new NativeFs(),
      workspacePath: ws,
    });
    expect(parsed.batch.items).toEqual([
      { line: 1, item_id: 1, fp: "opaque-fp", update: { dst: "" } },
      { line: 3, item_id: 2, fp: "ghij", update: { status: "NONE" } },
    ]);
    expect(parsed.rejected).toMatchObject([
      {
        scope: "items",
        line: 2,
        reason: "invalid_change",
        message: "Change line contains invalid JSON.",
      },
      { scope: "items", id: 3, line: 4, reason: "invalid_change" },
      { id: 4, line: 5, path: "/fp", reason: "invalid_change" },
      { id: 5, line: 6, path: "/", reason: "invalid_change" },
      { id: 6, line: 7, path: "/fp", reason: "invalid_change" },
    ]);
  });

  it("文件与知识记录保留行号并收窄字段，拒绝缺字段、非整数排序与旧结构", async () => {
    const ws = create_workspace();
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS.knowledge.updates, [
      { fp: "abcd", text: "多行\n正文" },
      { path: "notes.md", fp: "abcd", text: "旧结构" },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS.files.creates, [
      {
        source_path: "work/game",
        file_path: "chapter/game.godot",
        godot_pack_orders: [{ game_root: "D:/game", ordered_pcks: ["a.pck", "b.pck"] }],
        inheritance_mode: "inherit",
      },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS.files.updates, [
      { file_path: "a.txt", new_file_path: "folder/a.txt", sort: -1 },
      { file_path: "b.txt" },
      { file_path: "c.txt", sort: 1.5 },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS.files.replaces, [
      { file_path: "book.image", source_path: "work/book.image", inheritance_mode: "inherit" },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS.files.deletes, [{ file_path: "b.txt" }]);

    const parsed = await prepare_agent_workspace_changes({
      nativeFs: new NativeFs(),
      workspacePath: ws,
    });
    expect(parsed.batch.knowledge).toEqual([{ fp: "abcd", text: "多行\n正文", line: 1 }]);
    expect(parsed.files.creates).toMatchObject([
      {
        line: 1,
        source_path: "work/game",
        file_path: "chapter/game.godot",
        inheritance_mode: "inherit",
      },
    ]);
    expect(parsed.files.replaces).toEqual([
      {
        line: 1,
        file_path: "book.image",
        source_path: "work/book.image",
        inheritance_mode: "inherit",
      },
    ]);
    expect(parsed.files.updates).toEqual([
      { line: 1, file_path: "a.txt", new_file_path: "folder/a.txt", sort: -1 },
    ]);
    expect(parsed.files.deletes).toEqual([{ line: 1, file_path: "b.txt" }]);
    expect(parsed.rejected.map((r) => [r.scope, r.line])).toEqual([
      ["files", 2],
      ["files", 3],
      ["knowledge", 2],
    ]);
  });

  it("提示词与质量规则按契约解析，拒绝缺失指纹、未知字段与非法值", async () => {
    const ws = create_workspace();
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS.prompts.updates, [
      { kind: "translation", fp: "a", text: "正文" },
      { kind: "translation", fp: "b", text: null },
      { kind: "translation", fp: "c", text: "" },
      { kind: "translation", fp: "d", text: 42 },
      { kind: "translation", text: "缺指纹" },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS.glossary.creates, [
      { src: "甲", dst: "X", info: "", case_sensitive: false, sort: 0, extra: true },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS.glossary.updates, [
      { id: "term-1", fp: "ghij", sort: -1 },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS.glossary.deletes, [{ id: "term-2", fp: "mnop" }]);

    const parsed = await prepare_agent_workspace_changes({
      nativeFs: new NativeFs(),
      workspacePath: ws,
    });
    expect(parsed.batch.prompts.map((p) => p.text)).toEqual(["正文", null, ""]);
    expect(parsed.batch.quality.glossary.updates).toEqual([
      { line: 1, kind: "glossary", id: "term-1", fp: "ghij", fields: {}, sort: -1 },
    ]);
    expect(parsed.batch.quality.glossary.deletes).toEqual([
      { line: 1, kind: "glossary", id: "term-2", fp: "mnop" },
    ]);
    expect(parsed.rejected).toMatchObject([
      { scope: "prompts", line: 4, reason: "invalid_change" },
      { scope: "prompts", line: 5, reason: "invalid_change" },
      { scope: "quality", kind: "glossary", op: "create", src: "甲", reason: "invalid_change" },
    ]);
  });

  it.each(QUALITY_RULE_KINDS)("%s 创建与更新拒绝非法 src，更新允许省略 src", async (kind) => {
    const ws = create_workspace();
    const fields = QualityRule.from_json(kind).normalize_entry({ src: "合法" });
    const invalid_sources = ["", " \t\n\u3000", 12, null, false];
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS[kind].creates, [
      ...invalid_sources.map((src) => ({ ...fields, src, sort: -1 })),
      { ...fields, sort: -1 },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGE_PATHS[kind].updates, [
      ...invalid_sources.map((src) => ({ id: "rule", fp: "abcd", src })),
      { id: "rule", fp: "abcd", sort: -1 },
      { id: "rule", fp: "abcd", src: " 合法 " },
    ]);
    const parsed = await prepare_agent_workspace_changes({
      nativeFs: new NativeFs(),
      workspacePath: ws,
    });
    expect(parsed.batch.quality[kind].creates).toHaveLength(1);
    expect(parsed.batch.quality[kind].updates.map((r) => r.fields)).toEqual([
      {},
      { src: " 合法 " },
    ]);
    expect(parsed.rejected).toHaveLength(invalid_sources.length * 2);
  });
});
