import { deflateSync } from "node:zlib";
import { expect, it } from "vitest";
import {
  ruby_array as a,
  ruby_command as c,
  ruby_integer as n,
  ruby_object as o,
  ruby_string as s,
  ruby_symbol,
} from "../../../test/rgss-fixture";
import { write_zip } from "../../../test/zip-fixture";
import { read_game_container } from "../shared/game/format";
import { decode, encode, type MarshalNode } from "./marshal";
import { read_rgss_json, read_rgss_projections } from "./readable";
import { RGSS_VERSIONS } from "./source";
import { write_text } from "./value";

it("Marshal 投影保留类/指令/Hash/二进制/编码包装及循环与转义 $ref", () => {
  const shared = s("选择");
  const raw = Buffer.from([255, 0, 128]);
  const wrapped: MarshalNode = {
    t: "I",
    child: { t: '"', data: write_text("選択", "cp932") },
    pairs: [
      [ruby_symbol("encoding"), s("cp932")],
      [ruby_symbol("@custom"), n(2)],
    ],
  };
  const root = o("RPG::Event", {
    "@a~/b": shared,
    "@list": a([c(102, [shared], 1)]),
    "@hash": {
      t: "}",
      pairs: [
        [n(1), s("one")],
        [s("1"), s("text")],
      ],
      default: { t: "F" },
    },
    "@table": { t: "u", klass: ruby_symbol("Table"), data: raw },
    "@binary": { t: '"', data: raw },
    "@wrapped": wrapped,
    "@wrapped_alias": wrapped,
    "@special": { t: "f", data: Buffer.from("nan") },
  });
  root.pairs!.push([ruby_symbol("@self"), root]);

  expect(read_rgss_json(decode(encode(root)))).toMatchObject({
    $class: "RPG::Event",
    $fields: {
      "@a~/b": "选择",
      "@list": [
        {
          $class: "RPG::EventCommand",
          $fields: { "@code": 102, "@parameters": [{ $ref: "#/$fields/@a~0~1b" }] },
        },
      ],
      "@self": { $ref: "#" },
      "@hash": {
        $type: "}",
        $entries: [
          [1, "one"],
          ["1", "text"],
        ],
        $default: false,
      },
      "@table": { $type: "u", $class: "Table", $bytes: raw.toString("base64") },
      "@binary": { $type: "string", $bytes: raw.toString("base64") },
      "@wrapped": {
        $type: "I",
        $value: "選択",
        $entries: [
          [{ $type: ":", $value: "encoding" }, "cp932"],
          [{ $type: ":", $value: "@custom" }, 2],
        ],
      },
      "@wrapped_alias": { $ref: "#/$fields/@wrapped" },
      "@special": { $type: "f", $value: "nan" },
    },
  });
});

it("三代原稿按配置输出脚本与数据投影，报告单段/单文件及缺失配置位置", async () => {
  const source = '# coding: cp932\nputs "選択"\n';
  const good: MarshalNode = { t: '"', data: deflateSync(write_text(source, "cp932")) };
  const scripts = a([
    a([n(9), s("../重复"), good]),
    a([n(10), s("../重复"), { t: '"', data: Buffer.from("broken") }]),
    a([n(11), s(""), good]),
  ]);

  for (const extension of Object.values(RGSS_VERSIONS)) {
    const { members: files } = read_game_container(
      write_zip(
        new Map<string, string | Uint8Array>([
          ["Game.ini", `[Game]\nScripts=Custom\\SCRIPTS${extension}\n`],
          [`Data/System${extension}`, encode(o("RPG::System", { "@game_title": s("标题") }))],
          [`Custom/Scripts${extension}`, encode(scripts)],
          [`Data/Broken${extension}`, Buffer.from("broken")],
        ]),
      ),
      "fixture",
    );
    const output = new Map<string, Uint8Array>();
    const errors: string[] = [];
    for await (const [name, content] of read_rgss_projections(files, (n) => errors.push(n)))
      output.set(name, content);
    const read = (name: string) => Buffer.from(output.get(name)!).toString("utf8");
    expect(read(`Custom/Scripts${extension}.reference/0000.rb`)).toBe(source);
    expect(output.has(`Custom/Scripts${extension}.reference/0001.rb`)).toBe(false);
    expect(JSON.parse(read(`Custom/Scripts${extension}.reference/scripts.json`))).toEqual([
      { index: 0, id: 9, name: "../重复", encoding: "cp932", file: "0000.rb" },
      { index: 1, id: 10, name: "../重复" },
      { index: 2, id: 11, name: "", encoding: "cp932", file: "0002.rb" },
    ]);
    expect(errors).toContain(`Data/Broken${extension}`);
    for (const name of files.keys()) expect(output.has(name)).toBe(false);
  }

  for (const has_ini of [false, true]) {
    const entries = new Map<string, string | Uint8Array>([["Data/System.rvdata2", encode(a([]))]]);
    if (has_ini) entries.set("Game.ini", "[Game]\n");
    const errors: string[] = [];
    for await (const _ of read_rgss_projections(
      read_game_container(write_zip(entries), "fixture").members,
      (n) => errors.push(n),
    )) {
      // consume
    }
    expect(errors).toContain(has_ini ? "Data/Scripts.rvdata2" : "Game.ini");
  }
});
