import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import { read_agent_skill_document, write_agent_skill_document } from "./agent-skill-document";

describe("技能主文件编辑", () => {
  it("往返保留 YAML 特殊字符、额外字段与注释，支持缺省名称规范化与坏 YAML 报错", () => {
    const original =
      '---\r\nname: sample\r\ndescription: "Original"\r\n# 注释\r\ndisable-model-invocation: true\r\nextra: [one, two]\r\n---\r\n\n  Body  \n';
    const doc = {
      name: "changed",
      description: 'A: "quote" # tag' + "💡".repeat(1025),
      body: "body\n",
    };
    const written = write_agent_skill_document(original, doc);
    expect(read_agent_skill_document(written)).toEqual(doc);
    expect(written).toContain("disable-model-invocation: true");
    expect(written).toContain("# 注释");
    expect(parse(written.split("---")[1]!).extra).toEqual(["one", "two"]);

    const fallback = "---\ndescription: |\n  多行   描述\n  第二行\nextra: keep\n---\nbody";
    const parsed = read_agent_skill_document(fallback, " 中文  Skill ");
    expect(parsed).toEqual({ name: "中文 Skill", description: "多行 描述 第二行", body: "body" });
    expect(write_agent_skill_document(fallback, { ...parsed, body: "changed" }, "中文 Skill")).toBe(
      fallback.replace(/body$/, "changed"),
    );
    expect(() => read_agent_skill_document("---\nname: [broken\n---\ntext")).toThrow();
  });

  it("保留正文首尾空白与空正文结束标记边界", () => {
    const header = "---\r\nname: sample\r\ndescription: description\r\n---\r\n";
    for (const sep of ["", "\n \t\r\n\n"]) {
      const text = `${header}${sep}    indented\n\nparagraph\n\n`;
      const value = read_agent_skill_document(text);
      expect(value.body).toBe(`${sep}    indented\n\nparagraph\n\n`);
      expect(write_agent_skill_document(text, value)).toBe(text);
      expect(write_agent_skill_document(text, { ...value, body: `${sep}  changed\n\n` })).toBe(
        `${header}${sep}  changed\n\n`,
      );
    }
    const empty = "---\nname: sample\ndescription: description\n---";
    const parsed = read_agent_skill_document(empty);
    expect(parsed.body).toBe("");
    expect(write_agent_skill_document(empty, parsed)).toBe(empty);
    expect(write_agent_skill_document(empty, { ...parsed, body: "body" })).toBe(`${empty}\nbody`);
  });
});
