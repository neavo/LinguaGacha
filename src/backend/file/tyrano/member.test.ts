import { expect, it } from "vitest";
import type { Item } from "../../../domain/item";
import { read_tyrano_member, render_tyrano_member } from "./member";
import type { SceneSyntax } from "./scene";

const LEGACY: SceneSyntax = { parser: "legacy", keep_space: "" };
const MODERN: SceneSyntax = { parser: "modern", keep_space: "" };
const FILE = "data/scenario/a.ks";

const read = (source: string, syntax: SceneSyntax, file = FILE) =>
  read_tyrano_member(Buffer.from(source), file, syntax);
const usage = (item: Item) => (item.extra_field as { tyrano: { usage: string } }).tyrano.usage;

function render(
  source: string,
  syntax: SceneSyntax,
  translations: Record<string, string>,
  file = FILE,
): string {
  const items = read(source, syntax, file).items.map((item): Item =>
    item.src in translations
      ? { ...item, status: "PROCESSED", dst: translations[item.src]! }
      : item,
  );
  return Buffer.from(render_tyrano_member(Buffer.from(source), file, syntax, items)).toString();
}

it("用途决定默认状态，ASCII 程序参数与宏参数引用不进入条目", () => {
  const source = [
    '[chara_new name="あかね" jname="アカネ" storage="a.png"]',
    "#アカネ:smile",
    '[glink text="開始" target=*start exp="f.a=\'甲\'" color=red]',
    '[mymacro label="ラベル" ref=%label code=&f.name]',
    "台詞[p]",
    "[iscript]\nalert('通知');\n[endscript]",
    "[html]<b>強調</b>[endhtml]",
    '[voconfig name="Akane" vostorage="a_{number}.ogg" number=1]',
    "#Akane",
    "[bg storage=room.jpg time=1000]",
  ].join("\n");
  const { items, warnings } = read(source, MODERN);
  expect(warnings).toEqual([]);
  expect(items.map((item) => [item.src, usage(item), item.status])).toEqual([
    ["あかね", "parameter", "RULE_SKIPPED"],
    ["アカネ", "name", "RULE_SKIPPED"],
    ["アカネ", "name", "RULE_SKIPPED"],
    ["開始", "text", "NONE"],
    ["f.a='甲'", "code", "RULE_SKIPPED"],
    ["ラベル", "parameter", "RULE_SKIPPED"],
    ["台詞", "text", "NONE"],
    ["<b>強調</b>", "code", "RULE_SKIPPED"],
    ["Akane", "parameter", "RULE_SKIPPED"],
    ["Akane", "name", "RULE_SKIPPED"],
    ["通知", "code", "RULE_SKIPPED"],
  ]);
  expect(read("&f.text[p]", LEGACY).items.map(usage)).toEqual(["code"]);
});

it("优先普通写法，无法无损表示时改用静态字符表达式并可稳定往返，支持普通 JS 脚本写回", () => {
  const source = '#名前\n台詞[r]\n[glink text="開始"]\n';
  const translations = { 名前: "#Name", 台詞: "Line [one]", 開始: "Start game" };
  const modern = render(source, MODERN, translations);
  expect(modern).toBe('##Name\nLine \\[one][r]\n[glink text="Start game"]\n');
  const legacy = render(source, LEGACY, translations);
  expect(legacy).toMatch(
    /^##Name\n\[text val="&String\.fromCharCode\(.*\)"\]\[r\]\n\[glink text="&String/u,
  );
  for (const [syntax, output] of [
    [MODERN, modern],
    [LEGACY, legacy],
  ] as const) {
    expect(read(output, syntax).items.map((item) => item.src)).toEqual(Object.values(translations));
    expect(render(source, syntax, translations)).toBe(output);
  }
  expect(render(source, LEGACY, { 台詞: "译文" })).toBe('#名前\n译文[r]\n[glink text="開始"]\n');
  expect(render('alert("通知");', MODERN, { 通知: '完"成' }, "data/others/plugin/a.js")).toBe(
    'alert("完\\"成");',
  );
});

it("脚本保留场景结构与 BOM，拒绝破坏结构、非法编码与过期/重复定位", () => {
  const script_src = "[iscript]\nalert('通知');\n[endscript]\n[eval exp=\"f.a='甲'\"]\n";
  const script_out = render(script_src, MODERN, { 通知: "endscript 完成" });
  expect(script_out).toContain('alert("\\x65ndscript 完成")');
  expect(read(script_out, MODERN).items.map((item) => item.src)).toEqual([
    "f.a='甲'",
    "endscript 完成",
  ]);
  expect(() =>
    render("[iscript]\nf.a = `第一行\n第二行`;\n[endscript]\n*after\n", MODERN, {
      "第一行\n第二行": "line",
    }),
  ).toThrow(/scene structure/u);
  expect(() => render(script_src, MODERN, { "f.a='甲'": "f.a='乙\\n'" })).toThrow(
    /cannot be represented/u,
  );

  const bom_src = "\uFEFF台詞[p]\r\n  其他  [p]\r\n";
  expect(render(bom_src, MODERN, { 台詞: "译文" })).toBe("\uFEFF译文[p]\r\n  其他  [p]\r\n");
  const [item] = read(bom_src, MODERN).items;
  const translated: Item = { ...item!, status: "PROCESSED", dst: "新" };
  expect(() =>
    render_tyrano_member(Buffer.from(bom_src), FILE, MODERN, [
      { ...item!, src: "旧", status: "PROCESSED", dst: "新" },
    ]),
  ).toThrow(`Stale Tyrano location: ${FILE}:1`);
  expect(() =>
    render_tyrano_member(Buffer.from(bom_src), FILE, MODERN, [translated, translated]),
  ).toThrow(`Duplicate Tyrano location: ${FILE}:1`);
  expect(() =>
    render_tyrano_member(Buffer.from("改变范围[p]"), FILE, MODERN, [translated]),
  ).toThrow(`Stale Tyrano location: ${FILE} text:0:2`);
});
