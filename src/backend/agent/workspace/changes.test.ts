import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, describe, expect, it } from "vitest";

import { QUALITY_RULE_KINDS, QualityRule } from "../../../domain/quality";
import { NativeFs } from "../../../native/native-fs";
import { prepare_agent_workspace_changes } from "./changes";
import { AGENT_WORKSPACE_CHANGES } from "./paths";

function create_workspace(): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-agent-parser-"));
  onTestFinished(() => fs.rmSync(ws, { recursive: true, force: true }));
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
    write(ws, AGENT_WORKSPACE_CHANGES.items.updates.path, [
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
      { scope: "items", line: 2, reason: "invalid_change", path: "/" },
      { scope: "items", id: 3, line: 4, reason: "invalid_change" },
      { id: 4, line: 5, path: "/fp", reason: "invalid_change" },
      { id: 5, line: 6, path: "/", reason: "invalid_change" },
      { id: 6, line: 7, path: "/fp", reason: "invalid_change" },
    ]);
  });

  it("文件与知识记录保留行号并收窄字段，拒绝缺字段、非整数排序与旧结构", async () => {
    const ws = create_workspace();
    const document = "多行\n正文".repeat(30_000); // 同批覆盖跨块长行和小文件直读。
    write(ws, AGENT_WORKSPACE_CHANGES.knowledge.updates.path, [
      { fp: "abcd", text: document },
      { path: "notes.md", fp: "abcd", text: "旧结构" },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGES.files.creates.path, [
      {
        source_path: "work/game",
        file_path: "chapter/game.godot",
        godot_pack_orders: [{ game_root: "D:/game", ordered_pcks: ["a.pck", "b.pck"] }],
        inheritance_mode: "inherit",
      },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGES.files.updates.path, [
      { file_path: "a.txt", new_file_path: "folder/a.txt", sort: -1 },
      { file_path: "b.txt" },
      { file_path: "c.txt", sort: 1.5 },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGES.files.replaces.path, [
      { file_path: "book.image", source_path: "work/book.image", inheritance_mode: "inherit" },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGES.files.deletes.path, [{ file_path: "b.txt" }]);

    const parsed = await prepare_agent_workspace_changes({
      nativeFs: new NativeFs(),
      workspacePath: ws,
    });
    expect(parsed.batch.knowledge).toEqual([{ fp: "abcd", text: document, line: 1 }]);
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
    write(ws, AGENT_WORKSPACE_CHANGES.prompts.updates.path, [
      { kind: "translation", fp: "a", text: "正文" },
      { kind: "translation", fp: "b", text: null },
      { kind: "translation", fp: "c", text: "" },
      { kind: "translation", fp: "d", text: 42 },
      { kind: "translation", text: "缺指纹" },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGES.quality_rules.updates.path, [
      { fp: "qr01", text_preserve: "custom", translation_prompt: true },
      { fp: "qr01" },
      { fp: "qr01", text_preserve: "invalid" },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGES.glossary.creates.path, [
      { src: "甲", dst: "X", info: "", case_sensitive: false, sort: 0, extra: true },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGES.glossary.updates.path, [
      { id: "term-1", fp: "ghij", sort: -1 },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGES.glossary.deletes.path, [{ id: "term-2", fp: "mnop" }]);

    const parsed = await prepare_agent_workspace_changes({
      nativeFs: new NativeFs(),
      workspacePath: ws,
    });
    expect(parsed.batch.prompts.map((p) => p.text)).toEqual(["正文", null, ""]);
    expect(parsed.batch.quality_rules).toEqual([
      { line: 1, fp: "qr01", update: { text_preserve: "custom", translation_prompt: true } },
    ]);
    expect(parsed.batch.quality.glossary.updates).toEqual([
      { line: 1, kind: "glossary", id: "term-1", fp: "ghij", fields: {}, sort: -1 },
    ]);
    expect(parsed.batch.quality.glossary.deletes).toEqual([
      { line: 1, kind: "glossary", id: "term-2", fp: "mnop" },
    ]);
    expect(parsed.rejected).toMatchObject([
      { scope: "prompts", line: 4, reason: "invalid_change" },
      { scope: "prompts", line: 5, reason: "invalid_change" },
      { scope: "quality_rules", line: 2, reason: "invalid_change" },
      { scope: "quality_rules", line: 3, reason: "invalid_change" },
      { scope: "quality", kind: "glossary", op: "create", src: "甲", reason: "invalid_change" },
    ]);
  });

  it.each(QUALITY_RULE_KINDS)("%s 创建与更新拒绝非法 src，更新允许省略 src", async (kind) => {
    const ws = create_workspace();
    const fields = QualityRule.from_json(kind).normalize_entry({ src: "合法" });
    const invalid_sources = ["", " \t\n\u3000", 12, null, false];
    write(ws, AGENT_WORKSPACE_CHANGES[kind].creates.path, [
      ...invalid_sources.map((src) => ({ ...fields, src, sort: -1 })),
      { ...fields, sort: -1 },
    ]);
    write(ws, AGENT_WORKSPACE_CHANGES[kind].updates.path, [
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
