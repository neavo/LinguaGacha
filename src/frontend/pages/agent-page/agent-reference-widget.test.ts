import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import {
  mention_tokens_field,
  read_token_reference,
  resolve_token_range,
} from "./agent-reference-widget";

describe("agent-reference-widget", () => {
  let host: HTMLDivElement | null = null;
  let view: EditorView | null = null;

  afterEach(() => {
    view?.destroy();
    host?.remove();
    view = null;
    host = null;
  });

  /** 挂载最小 CodeMirror 视图，验证装饰字段与坐标解析。 */
  function create_view(doc: string): EditorView {
    host = document.createElement("div");
    document.body.append(host);
    view = new EditorView({
      parent: host,
      state: EditorState.create({ doc, extensions: [mention_tokens_field] }),
    });
    return view;
  }

  it("相邻引用块按 DOM 独立映射，且前方文档变动后仍可实时定位", () => {
    const first = '@skill("review")';
    const second = '@image("uploads/shot.png")';
    const editor = create_view(first + second);
    const tokens = [...editor.contentDOM.querySelectorAll<HTMLElement>(".agent-mention-token")];
    expect(tokens).toHaveLength(2);
    expect(read_token_reference(tokens[0]!)).toEqual({ kind: "skill", name: "review" });
    expect(read_token_reference(tokens[1]!)).toEqual({ kind: "image", path: "uploads/shot.png" });
    expect(resolve_token_range(editor, tokens[0]!)).toMatchObject({
      from: 0,
      to: first.length,
      reference: { kind: "skill", name: "review" },
    });
    expect(resolve_token_range(editor, tokens[1]!)).toMatchObject({
      from: first.length,
      to: first.length + second.length,
      reference: { kind: "image", path: "uploads/shot.png" },
    });

    // 前方插入文本后，原 DOM 节点应返回更新后的区间；脱离文档后返回 null。
    editor.dispatch({ changes: { from: 0, insert: "前缀 " } });
    expect(resolve_token_range(editor, tokens[1]!)).toMatchObject({
      from: 3 + first.length,
      to: 3 + first.length + second.length,
    });
    expect(resolve_token_range(editor, document.createElement("span"))).toBeNull();
  });
});
