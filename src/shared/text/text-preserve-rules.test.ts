import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import renpy_entries from "../../../builtin/text_preserve/preset/renpy.json";
import {
  TextPreserveRule,
  build_text_preserve_rule,
  collect_non_blank_text_preserve_segments,
} from "./text-preserve-rules";

const entry = (src: string) => ({ src, info: "" });

describe("text-preserve-rules", () => {
  it("所有内置文本保护预设均包含合法可编译的 JS Unicode 正则", () => {
    const preset_dir = path.join(process.cwd(), "builtin", "text_preserve", "preset");
    for (const name of fs.readdirSync(preset_dir).filter((f) => f.endsWith(".json"))) {
      const parsed = JSON.parse(fs.readFileSync(path.join(preset_dir, name), "utf-8")) as Array<{
        src?: unknown;
      }>;
      expect(Array.isArray(parsed), name).toBe(true);
      for (const [i, item] of parsed.entries()) {
        expect(typeof item.src === "string" && item.src.trim() !== "", `${name}[${i}]`).toBe(true);
        expect(() => new RegExp(item.src as string, "iu"), `${name}[${i}]`).not.toThrow();
      }
    }
  });

  it("所有模式均启用基础保护；custom 支持 Unicode 属性、按序裁决重叠、保留词边界且仅转换未保护区", () => {
    for (const mode of ["OFF", "SMART", "CUSTOM"]) {
      const rule = build_text_preserve_rule({
        mode,
        text_type: "NONE",
        entries: [entry("[a-z-]+")],
      });
      expect(rule.collect("<br> lg-uri/12正文")).toEqual(["<br>", " ", "lg-uri/12"]);
    }

    expect(() =>
      build_text_preserve_rule({ mode: "CUSTOM", text_type: "NONE", entries: [entry("(")] }),
    ).toThrow();

    const unicode = build_text_preserve_rule({
      mode: "CUSTOM",
      text_type: "NONE",
      entries: [entry("\\p{Script=Han}+")],
    });
    expect(collect_non_blank_text_preserve_segments("Alice 与 Bob", unicode)).toEqual(["与"]);

    // 忽略空命中，重叠按起点与同起点条目顺序裁决。
    expect(
      new TextPreserveRule([entry(""), entry("bc"), entry("ab"), entry("abc")]).collect("abc"),
    ).toEqual(["ab"]);

    const custom = new TextPreserveRule([entry("<[^>]+>"), entry("\\s+")]);
    expect(collect_non_blank_text_preserve_segments(" \t<A>\n ", custom)).toEqual(["<A>"]);
    const analysis = new TextPreserveRule([entry("<[^>]+>"), entry("\\s")]).analyze(
      "one<tag>two\nthree <A\nB>four",
    );
    expect(analysis.unpreserved_text.split("\n").map((l) => l.trim().split(/\s+/u))).toEqual([
      ["one", "two"],
      ["three"],
      ["four"],
    ]);
    expect(
      build_text_preserve_rule({
        mode: "custom",
        text_type: "NONE",
        entries: [entry("<[^>]+>")],
      }).transform_unpreserved("a<X>b", (t) => t.toUpperCase()),
    ).toBe("A<X>B");
  });

  it("Godot、Wolf 与 RPG Maker 智能规则完整保护控制符与格式占位符", () => {
    const godot = build_text_preserve_rule({ mode: "SMART", text_type: "GODOT", entries: [] });
    expect(
      collect_non_blank_text_preserve_segments("[b]玩家 {name}：%s %.2f %-5d[/b]", godot),
    ).toEqual(["[b]", "{name}", "%s", "%.2f", "%-5d", "[/b]"]);
    expect(godot.analyze("[b]玩家[/b]").unpreserved_text).toContain("玩家");

    const wolf = build_text_preserve_rule({ mode: "smart", text_type: "WOLF", entries: [] });
    expect(wolf.collect("@12こんにちは")).toContain("@12");

    const rm = build_text_preserve_rule({ mode: "smart", text_type: "RPGMAKER", entries: [] });
    for (const [text, expected] of [
      ["%sHP、%02dDamage", ["%s", "%02d"]],
      ["%.*f と %1$*2$s", ["%.*f", "%1$*2$s"]],
      [
        "%s %02d %1$s %<name>s %{count} %1が%2 %%",
        ["%s", "%02d", "%1$s", "%<name>s", "%{count}", "%1", "%2", "%%"],
      ],
      [String.raw`\C[2]所持金\.\G`, [String.raw`\C[2]`, String.raw`\.`, String.raw`\G`]],
      [String.raw`100%です、50% off、C:\\`, []],
    ] as const) {
      expect(collect_non_blank_text_preserve_segments(text, rm), text).toEqual(expected);
    }
  });

  it.each([
    { text: "{{ [[ {#menu}{#菜单}", segments: ["{{", "[[", "{#menu}", "{#菜单}"], body: "" },
    {
      text: "{b}{/b}{a=[url]}{=style}{0}",
      segments: ["{b}", "{/b}", "{a=[url]}", "{=style}", "{0}"],
      body: "",
    },
    { text: "{普通正文}{font=中文.ttf}", segments: [], body: "{普通正文}{font=中文.ttf}" },
    { text: '[items[0].get("]")]', segments: ['[items[0].get("]")]'], body: "" },
    {
      text: String.raw`[fn("a\"b]c")] [obj.fn("日本")]`,
      segments: [String.raw`[fn("a\"b]c")]`, '[obj.fn("日本")]'],
      body: "",
    },
    { text: "[名前] [fn(日本)] [a\nb]", segments: [], body: "[名前] [fn(日本)] [a b]" },
    { text: "[name] Hello [other]", segments: ["[name]", "[other]"], body: "Hello" },
    { text: "[a[b[0]]]", segments: ["[b[0]]"], body: "[a ]" },
    {
      text: "%s %(name)s %.2f %.*f %% %(name\n)s",
      segments: ["%s", "%(name)s", "%.2f", "%.*f", "%%"],
      body: "%(name )s",
    },
  ])("Ren’Py 预设按字符边界保护，smart 与 custom 等价：$text", ({ text, segments, body }) => {
    const smart = build_text_preserve_rule({ mode: "smart", text_type: "RENPY", entries: [] });
    const custom = build_text_preserve_rule({
      mode: "custom",
      text_type: "RENPY",
      entries: renpy_entries,
    });
    const analysis = smart.analyze(text);
    expect(analysis).toEqual(custom.analyze(text));
    expect(analysis.segments.filter((s) => s.trim())).toEqual(segments);
    expect(analysis.unpreserved_text.replace(/\s+/gu, " ").trim()).toBe(body);
  });
});
