import { describe, expect, it } from "vitest";
import { format_skill_editor_document, read_skill_editor_document } from "./skill-editor-document";

describe("技能编辑文档", () => {
  it("字段与正文往返保留可见内容，并归一空字段与 CRLF 换行", () => {
    for (const body of ["", "\n\n  body\n\n", "---\nname: body text\n"]) {
      const document = { name: "sample", description: 'A: "quote" # `tag`', body };
      expect(read_skill_editor_document(format_skill_editor_document(document))).toEqual(document);
    }
    const text = format_skill_editor_document({ name: "", description: "", body: "\r\n body\r\n" });
    expect(read_skill_editor_document(text)).toEqual({
      name: "",
      description: "",
      body: "\n body\n",
    });
  });
});
