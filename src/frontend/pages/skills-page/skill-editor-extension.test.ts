import { history, isolateHistory, redo, undo } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { EditorState, type Transaction, type TransactionSpec } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { skill_editor_extension } from "./skill-editor-extension";
import { read_skill_editor_document, skill_editor_layout } from "./skill-editor-document";

const original = "---\nname: sample\ndescription: A `value`\n---\n# Body\n";

function editor() {
  let state = EditorState.create({
    doc: original,
    extensions: [markdown(), history(), skill_editor_extension],
  });
  return {
    get state() {
      return state;
    },
    dispatch(transaction: Transaction) {
      state = transaction.state;
    },
    change(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
  };
}

describe("技能编辑事务", () => {
  it("字段与正文共用撤销历史，支持清空重填、首行空行及元数据粘贴折叠换行", () => {
    const view = editor();
    const [f0] = skill_editor_layout(view.state.doc).fields;
    view.change({
      changes: { from: f0.from, to: f0.to, insert: "longer-name" },
      annotations: isolateHistory.of("full"),
    });
    const f1 = skill_editor_layout(view.state.doc).fields[1];
    view.change({
      changes: { from: f1.from, to: f1.to, insert: "first\n\nsecond" },
      selection: { anchor: f1.from + "first\n\nsecond".length },
      userEvent: "input.paste",
      annotations: isolateHistory.of("full"),
    });
    expect(read_skill_editor_document(view.state.doc.toString()).description).toBe("first second");
    expect(view.state.selection.main.head).toBe(f1.from + "first second".length);
    view.change({ changes: { from: f1.from, insert: "\n" }, userEvent: "input" });
    expect(read_skill_editor_document(view.state.doc.toString()).description).toBe("first second");

    const { body_from } = skill_editor_layout(view.state.doc);
    view.change({
      changes: { from: body_from, insert: "\n\n" },
      annotations: isolateHistory.of("full"),
    });
    expect(read_skill_editor_document(view.state.doc.toString()).body).toBe("\n\n# Body\n");

    expect(undo(view)).toBe(true);
    expect(undo(view)).toBe(true);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(original);
    expect(redo(view)).toBe(true);
    expect(read_skill_editor_document(view.state.doc.toString()).name).toBe("longer-name");

    const name = skill_editor_layout(view.state.doc).fields[0];
    view.change({ changes: { from: name.from, to: name.to } });
    expect(read_skill_editor_document(view.state.doc.toString()).name).toBe("");
  });

  it("固定结构拒绝破坏性修改但保留跨区选区，元数据不参与 Markdown 解析", () => {
    const view = editor();
    const { fields, body_from } = skill_editor_layout(view.state.doc);
    view.change({ selection: { anchor: fields[0].from, head: body_from } });
    const selection = view.state.selection;
    for (const changes of [
      { from: 0, to: view.state.doc.length, insert: "replacement" },
      { from: fields[0].from - 1, to: fields[0].from },
      { from: fields[0].to, to: fields[0].to + 1 },
      { from: body_from - 1, to: body_from },
      [
        { from: fields[0].from, insert: "ok" },
        { from: 1, insert: "bad" },
      ],
    ]) {
      view.change({ changes, selection: { anchor: 0 } });
      expect(view.state.doc.toString()).toBe(original);
      expect(view.state.selection.eq(selection)).toBe(true);
    }
    view.change({ selection: { anchor: 0, head: view.state.doc.length } });
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      original,
    );

    const tree = syntaxTree(view.state);
    const node_names: string[] = [];
    tree.iterate({ enter: (node) => void node_names.push(node.name) });
    expect(node_names).not.toContain("InlineCode");
    expect(tree.topNode.lastChild?.name).toBe("ATXHeading1");
    expect(tree.topNode.lastChild?.from).toBe(body_from);
  });
});
