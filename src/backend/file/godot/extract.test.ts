import { expect, it } from "vitest";
import {
  build_resource,
  create_godot_fixture,
  gdsc_fixture,
  godot_nested_scene_fixture,
} from "../../../test/godot-fixture";
import { create_text_extractor } from "./extract";
import { resource_string } from "./resource";

it.each([100, 101])("GDSC %s 候选漏斗按 COLON 编号、语法上下文与过滤规则分类", (version) => {
  const colon = version === 100 ? 83 : 84;
  const cases: [string, readonly [number, number][], readonly string[], boolean | null][] = [
    [
      "Dictionary key",
      [
        [3, 0],
        [colon, 0],
      ],
      [],
      false,
    ],
    [
      "Hello world",
      [
        [2, 0],
        [28, 0],
        [3, 0],
      ],
      ["text"],
      true,
    ],
    [
      "print text",
      [
        [2, 0],
        [77, 0],
        [3, 0],
        [78, 0],
      ],
      ["print"],
      false,
    ],
    [
      "Hello",
      [
        [2, 0],
        [77, 0],
        [3, 0],
        [78, 0],
      ],
      ["tr"],
      true,
    ],
    [
      "Comparison text",
      [
        [8, 0],
        [3, 0],
      ],
      [],
      false,
    ],
    [
      "Index text",
      [
        [2, 0],
        [73, 0],
        [3, 0],
        [74, 0],
      ],
      ["data"],
      false,
    ],
    [
      "Enum text",
      [
        [1, 0],
        [77, 0],
        [3, 0],
        [78, 0],
      ],
      ["export_enum"],
      false,
    ],
    ["Hello world", [[3, 0]], [], true],
    ["你好", [[3, 0]], [], true],
    ["ASCII_TOKEN", [[3, 0]], [], false],
    ["res://file", [[3, 0]], [], null],
    ["#ff0011", [[3, 0]], [], null],
    ["[b]%s[/b]", [[3, 0]], [], null],
    ["\ue001test", [[3, 0]], [], null],
  ];
  const extractor = create_text_extractor(new Map());
  for (const [text, tokens, identifiers, eligible] of cases) {
    const entries = extractor.extract(
      "main.gdc",
      gdsc_fixture(version, tokens, [text], identifiers),
    );
    expect(
      entries.map((e) => e.eligible),
      text,
    ).toEqual(eligible === null ? [] : [eligible]);
  }
});

it("语言表消息键跳过、源码/Resource 提取筛选与场景字典键子树保护", () => {
  const files = create_godot_fixture();
  const extractor = create_text_extractor(files);
  expect(extractor.extract("main.gd", Buffer.from('var text = "Shared"'))[0]!.eligible).toBe(false);
  expect(
    extractor
      .extract("main.gdc", files.get("main.gdc")!)
      .filter((e) => e.original === "Shared")
      .every((e) => !e.eligible),
  ).toBe(true);
  expect(
    extractor
      .extract("messages.translation", files.get("messages.translation")!)
      .map((e) => e.original)
      .sort(),
  ).toEqual(["Shared message", "Translated message"]);
  expect(
    extractor
      .extract("scene.scn", files.get("scene.scn")!)
      .filter((e) => e.original === "Shared")
      .every((e) => !e.eligible),
  ).toBe(true);
  expect(
    create_text_extractor(new Map())
      .extract("scene.scn", files.get("scene.scn")!)
      .filter((e) => e.original === "Shared")
      .every((e) => e.eligible),
  ).toBe(true);

  const standalone = create_text_extractor(new Map());
  expect(
    standalone
      .extract(
        "main.gd",
        Buffer.from(
          'var x = {"Dictionary key": "Hello world"}\nvar key = &"Identifier"\n# "comment"\n',
        ),
      )
      .map((e) => [e.original, e.eligible]),
  ).toEqual([
    ["Dictionary key", false],
    ["Hello world", true],
  ]);
  const props = new Map([["caption", resource_string("Hello world")]]);
  expect(
    standalone.extract("data.res", build_resource("Resource", props)).map((e) => e.original),
  ).toEqual(["Hello world"]);
  expect(standalone.extract("font.res", build_resource("FontFile", props))).toEqual([]);

  const nested = extractor.extract("nested.scn", godot_nested_scene_fixture());
  expect(
    nested
      .filter((e) => e.location.kind === "scene_value" && e.location.node === 1)
      .map((e) => [e.original, e.eligible]),
  ).toEqual([
    ["text", false],
    ["Token", false],
    ["Inner key", false],
    ["Key child", false],
    ["Hello world", true],
    ["names", false],
    ["Alice", false],
    ["Bob Smith", true],
    ["Named value", false],
    ["Shared", false],
  ]);
  expect(nested).toHaveLength(20);
});
