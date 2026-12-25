import { describe, expect, it } from "vitest";
import {
  is_agent_skill_name,
  normalize_agent_skill_text,
  validate_agent_skill_document,
} from "./agent-skills";

describe("技能名称与文档元数据规则", () => {
  it("折叠 Unicode 空白，按码点计 64 字符上限，并按字段顺序返回首个无效项", () => {
    expect(normalize_agent_skill_text("  alpha\t\n\u3000beta  ")).toBe("alpha beta");

    // 代理对 emoji 占两个 UTF-16 码元，但只计一个 Unicode 字符。
    expect(is_agent_skill_name("💡".repeat(64))).toBe(true);
    expect(is_agent_skill_name("💡".repeat(65))).toBe(false);
    expect(is_agent_skill_name("   ")).toBe(false);
    expect(is_agent_skill_name(123)).toBe(false);

    expect(validate_agent_skill_document({ name: " ", description: "" })).toBe("name");
    expect(validate_agent_skill_document({ name: "ok", description: " \n " })).toBe("description");
    expect(validate_agent_skill_document({ name: "ok", description: "desc" })).toBeNull();
  });
});
