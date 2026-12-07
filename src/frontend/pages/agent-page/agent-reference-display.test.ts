import { describe, expect, it } from "vitest";
import type { AgentSkillSnapshot } from "@shared/agent";
import {
  create_reference_icon_svg,
  describe_agent_reference_tooltip,
  format_agent_reference_parts,
} from "./agent-reference-display";

const skills: AgentSkillSnapshot[] = [
  {
    name: "review",
    displayDescriptions: {
      "zh-CN": "审校译文",
      "en-US": "Review translation",
      "ja-JP": "訳文を校正",
      "ko-KR": "번역 검수",
      "de-DE": "Übersetzung prüfen",
      "pt-BR": "Revisar tradução",
      "vi-VN": "Rà soát bản dịch",
    },
  },
];

describe("agent-reference-display", () => {
  it("按是否有评论生成批注单双参分段，并折叠评论中的换行和空白", () => {
    expect(
      format_agent_reference_parts(
        { kind: "annotation", selectedText: "原文", comment: "第一行\n  第二行" },
        "原文",
      ),
    ).toEqual([
      { text: '@annotation("', value: false },
      { text: "原文", value: true },
      { text: '", "', value: false },
      { text: "第一行 第二行", value: true },
      { text: '")', value: false },
    ]);
    expect(
      format_agent_reference_parts(
        { kind: "annotation", selectedText: "原文", comment: "  " },
        "原文",
      ),
    ).toEqual([
      { text: '@annotation("', value: false },
      { text: "原文", value: true },
      { text: '")', value: false },
    ]);
  });

  it("悬停提示按类型展示本地化技能说明、完整批注或原路径", () => {
    expect(
      describe_agent_reference_tooltip({ kind: "skill", name: "review" }, skills, "en-US"),
    ).toBe("review\nReview translation");
    expect(
      describe_agent_reference_tooltip({ kind: "skill", name: "missing" }, skills, "zh-CN"),
    ).toBe("missing");
    expect(
      describe_agent_reference_tooltip(
        { kind: "annotation", selectedText: "原句", comment: "批注" },
        skills,
        "zh-CN",
      ),
    ).toBe("原句\n\n批注");
    expect(
      describe_agent_reference_tooltip(
        { kind: "annotation", selectedText: "原句", comment: "" },
        skills,
        "zh-CN",
      ),
    ).toBe("原句");
    expect(
      describe_agent_reference_tooltip({ kind: "image", path: "uploads/a.png" }, skills, "zh-CN"),
    ).toBe("uploads/a.png");
  });

  it("为 CodeMirror 构造无障碍隐藏的 SVG 图标", () => {
    const svg = create_reference_icon_svg("annotation");
    expect(svg.tagName.toLowerCase()).toBe("svg");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.childElementCount).toBeGreaterThan(0);
  });
});
