import { expect, it } from "vitest";
import type { JsonValue } from "../../../domain/json";
import { read_rpgmaker_json } from "./json";

const command = (code: number, parameters: JsonValue[], indent = 0) => ({
  code,
  parameters,
  indent,
});

it("条件/变量/路线/插件展开与数据库子目录隔离按规则分类", () => {
  const { items } = read_rpgmaker_json(
    [
      {
        list: [
          command(111, [12, 'x === "条件"']),
          command(122, [1, 1, 0, 4, '"变量"']),
          command(205, [0, { list: [{ code: 45, parameters: ['say("路线")'] }] }]),
          command(357, ["plugin", "command", "label", { data: '{"text":"嵌套"}' }]),
        ],
      },
    ],
    "data/CommonEvents.json",
  );
  expect(items.map((i) => [i.src, i.status])).toEqual(
    ["条件", "变量", "路线", "plugin", "command", "label", "嵌套"].map((s) => [s, "RULE_SKIPPED"]),
  );

  const visible = JSON.stringify({ 開始: 1, 終了: 2 });
  const plugin = JSON.stringify({ message: "こんにちは", image: "Actor1" });
  const source = [null, { name: visible, note: plugin }];
  expect(
    read_rpgmaker_json(source, "www/data/Items.JSON").items.map((i) => [i.src, i.status]),
  ).toEqual([
    [visible, "NONE"],
    ["こんにちは", "RULE_SKIPPED"],
    ["Actor1", "RULE_SKIPPED"],
  ]);
  expect(
    read_rpgmaker_json(source, "data/plugin/Items.json").items.map((i) => [i.src, i.status]),
  ).toEqual([
    ["こんにちは", "RULE_SKIPPED"],
    ["Actor1", "RULE_SKIPPED"],
  ]);
});

it("事件脚本整块保留且不产生语法警告（含非法 JS、内嵌 JSON、空白与空块）", () => {
  const cases = [
    ['  say("テキスト-表示"); // 注释', "", "  // 尾行  "],
    ["$gameSwitches.setValue(1, true);", "counter++;"],
    ['say("テキスト-表示");', "if()array.push;"],
    ["CBR-設定", "テキスト-本文"],
    ['{"text":"テキスト-本文","nested":"{\\"label\\":\\"テキスト-内部\\"}"}'],
    ["  \t"],
    ["", ""],
    [""],
  ];
  for (const lines of cases) {
    const list = [
      command(0, []),
      ...lines.map((line, i) => command(i === 0 ? 355 : 655, [line], 2)),
      command(0, []),
    ];
    const { items, warnings } = read_rpgmaker_json([null, { list }], "data/CommonEvents.json");
    const src = lines.join("\n");
    expect(warnings).toEqual([]);
    expect(items).toHaveLength(src === "" ? 0 : 1);
    if (src !== "") {
      expect(items[0]).toMatchObject({
        src,
        status: "RULE_SKIPPED",
        extra_field: {
          rpgmaker_mv_mz: {
            usage: "metadata",
            location: {
              kind: "block",
              path: [1, "list"],
              start: 1,
              end: 1 + lines.length,
              code: 355,
            },
          },
        },
      });
    }
  }
});
