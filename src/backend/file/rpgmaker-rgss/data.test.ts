import { deflateSync, inflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { create_item } from "../../../domain/item";
import {
  ruby_array as a,
  ruby_command as c,
  ruby_integer as n,
  ruby_object as o,
  ruby_string as s,
  ruby_symbol,
} from "../../../test/rgss-fixture";
import { read_rgss_data, write_rgss_data } from "./data";
import { read_rgss_metadata } from "./item";
import { base, decode, encode, field } from "./marshal";
import type { RGSSVersion } from "./source";
import { array, bytes, integer, text } from "./value";

it("xp/vx/ace 多行对白分页、嵌套选项写回、脚本排除与变量操作数", async () => {
  for (const version of ["xp", "vx", "ace"] as RGSSVersion[]) {
    const list = a([
      c(101, version === "xp" ? [s("first")] : [s("face"), n(0), n(0), n(2)]),
      c(401, [s("second")]),
      c(102, [a([s("outer A"), s("outer B")])]),
      c(402, [n(0), s("outer A")]),
      c(102, [a([s("inner")])], 1),
      c(402, [n(0), s("inner")], 1),
      c(404, [], 1),
      c(402, [n(1), s("outer B")]),
      c(404, []),
      c(355, [s('table = {"key" => "value"}; puts table["key"]')]),
      c(655, [s("# custom script")]),
      c(111, [n(12), s('name == "condition"')]),
      c(122, [n(1), n(1), n(0), n(4), version === "ace" ? s('"variable"') : n(1), n(0)]),
      c(0, []),
    ]);
    const root = decode(
      encode(
        o("RPG::Event::Page", {
          "@list": list,
          "@route": a([
            o("RPG::MoveCommand", { "@code": n(45), "@parameters": a([s('puts "move"')]) }),
          ]),
        }),
      ),
    );
    const parsed = await read_rgss_data(root, "Data/Map001.rvdata2", version, false);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.items[0]!.src).toBe(version === "xp" ? "first\nsecond" : "second");
    expect(parsed.items.find((i) => i.src === "condition")!.status).toBe("RULE_SKIPPED");
    expect(parsed.items.find((i) => i.src === "move")!.status).toBe("RULE_SKIPPED");
    expect(parsed.items.some((i) => i.src === "variable")).toBe(version === "ace");

    const changes = parsed.items.filter((i) =>
      ["first\nsecond", "second", "outer B"].includes(i.src),
    );
    for (const item of changes) item.dst = item.src === "outer B" ? "外二" : "一\n二\n三\n四\n五";
    await write_rgss_data(root, changes.reverse(), version);
    const cmds = array(field(decode(encode(root)), "@list")!);
    expect(
      cmds.slice(0, version === "xp" ? 5 : 7).map((nd) => integer(field(nd, "@code")!)),
    ).toEqual(version === "xp" ? [101, 401, 401, 401, 101] : [101, 401, 401, 401, 401, 101, 401]);
    const branch = cmds.find(
      (nd) =>
        integer(field(nd, "@code")!) === 402 && integer(array(field(nd, "@parameters")!)[0]!) === 1,
    )!;
    expect(text(array(field(branch, "@parameters")!)[1]!)).toBe("外二");
  }
});

it("事件脚本块与脚本归档读写回、条件/变量/移动语法错及历史 ruby 定位", async () => {
  for (const source of [
    'profile = "unfinished',
    "",
    " \t ",
    '  puts "hello #{name}"\n\tplugin\n',
  ]) {
    const parsed = await read_rgss_data(
      a(source.split("\n").map((l, i) => c(i === 0 ? 355 : 655, [s(l)], 2))),
      "Data/Map001.rvdata2",
      "ace",
      false,
    );
    expect(parsed.warnings).toEqual([]);
    expect(parsed.items.map((i) => [i.src, i.status])).toEqual(
      source === "" ? [] : [[source, "RULE_SKIPPED"]],
    );
  }
  const broken = () => s('puts "unfinished');
  const err_parsed = await read_rgss_data(
    a([
      c(111, [n(12), broken()]),
      c(122, [n(1), n(1), n(0), n(4), broken()]),
      o("RPG::MoveCommand", { "@code": n(45), "@parameters": a([broken()]) }),
    ]),
    "Data/Map001.rvdata2",
    "ace",
    false,
  );
  expect(err_parsed.items).toEqual([]);
  expect(err_parsed.warnings.map((w) => [w.code, JSON.parse(w.location!)])).toEqual(
    [1, 4, 0].map((slot, i) => [
      "script_syntax_error",
      { kind: "field", path: [i, { field: "@parameters" }, slot] },
    ]),
  );

  const source = s('puts "first"');
  source.pairs = [[ruby_symbol("encoding"), s("Shift_JIS")]];
  const list = a([
    o("RPG::EventCommand", {
      "@code": n(355),
      "@indent": n(2),
      "@parameters": a([source]),
      "@custom": n(7),
    }),
    c(655, [s("# tail")], 2),
    c(655, [s("different indent")], 1),
    c(355, [s('puts "last"')], 1),
    c(655, [s("# remove")], 1),
    c(0, []),
  ]);
  const root = decode(encode(o("Fixture", { "@first": list, "@alias": list })));
  const blocks = (await read_rgss_data(root, "Data/Map001.rvdata2", "ace", false)).items.filter(
    (i) => read_rgss_metadata(i.extra_field).location.kind === "block",
  );
  blocks[0]!.dst = "custom 訳文\n  # retained\n";
  blocks[1]!.dst = 'puts "末尾"';
  await write_rgss_data(root, blocks, "ace");
  const output = decode(encode(root));
  expect(base(field(output, "@first")!)).toBe(base(field(output, "@alias")!));
  const cmds = array(field(output, "@first")!);
  expect(cmds.map((nd) => [integer(field(nd, "@code")!), integer(field(nd, "@indent")!)])).toEqual([
    [355, 2],
    [655, 2],
    [655, 2],
    [655, 1],
    [355, 1],
    [0, 0],
  ]);
  expect(integer(field(cmds[0]!, "@custom")!)).toBe(7);
  expect(text(array(field(cmds[0]!, "@parameters")!)[0]!.pairs![0]![1])).toBe("Shift_JIS");

  const legacy_root = a([c(355, [s('puts "old"')]), c(655, [s('puts "tail"')]), c(0, [])]);
  await write_rgss_data(
    legacy_root,
    [
      create_item({
        src: "old",
        dst: "中文",
        file_type: "RPGMAKER_RGSS",
        extra_field: {
          rpgmaker_rgss: {
            internal_file_path: "Data/Map001.rvdata2",
            usage: "metadata",
            location: {
              kind: "ruby",
              container: { kind: "block", path: [], start: 0, end: 2, code: 355 },
              span: { start: 5, end: 10 },
            },
          },
        },
      }),
    ],
    "ace",
  );
  expect(
    array(legacy_root)
      .slice(0, 2)
      .map((nd) => text(array(field(nd, "@parameters")!)[0]!)),
  ).toEqual(['puts "中文"', 'puts "tail"']);

  const comp = (src: string) => ({ t: '"', data: deflateSync(Buffer.from(src)) });
  const archive = a([
    a([n(1), s("name"), comp('puts "one", "two"')]),
    a([n(2), s("broken"), comp('puts "broken')]),
    a([n(3), s("keep"), comp('puts "keep"')]),
  ]);
  const orig_ref = bytes(array(array(archive)[2]!)[2]!);
  const ap = await read_rgss_data(archive, "Data/Scripts.rvdata2", "ace", true);
  expect(ap.warnings).toMatchObject([
    { code: "script_syntax_error", location: JSON.stringify({ kind: "archive", path: [1, 2] }) },
  ]);
  const changes = ap.items.filter((i) => i.src !== "keep");
  for (const item of changes) item.dst = "译" + item.src;
  await write_rgss_data(archive, changes, "ace");
  expect(inflateSync(bytes(array(array(archive)[0]!)[2]!)).toString()).toBe(
    'puts "译one", "译two"',
  );
  expect(bytes(array(array(archive)[2]!)[2]!)).toBe(orig_ref);
});

it("共享别名/事件列表/选项同步写回与冲突回滚，数据库/伪事件与顺序无关资格", async () => {
  const shared = s("shared");
  const parent = o("RPG::Actor", { "@name": shared, "@description": shared });
  const root = decode(encode(a([parent, parent, o("RPG::Actor", { "@name": s("other") })])));
  const [name_item, desc_item, other_item] = (
    await read_rgss_data(root, "Data/Actors.rvdata2", "ace", false)
  ).items;
  name_item!.dst = "姓名";
  desc_item!.dst = "描述";
  other_item!.dst = "其他";
  const conflict = structuredClone(name_item!);
  (read_rgss_metadata(conflict.extra_field).location as { path: unknown[] }).path = [
    1,
    { field: "@name" },
  ];
  conflict.dst = "冲突";
  const before = encode(root);
  await expect(write_rgss_data(root, [other_item!, name_item!, conflict], "ace")).rejects.toThrow(
    "Conflicting",
  );
  expect(encode(root).equals(before)).toBe(true);
  conflict.dst = "姓名";
  await write_rgss_data(root, [conflict, name_item!, desc_item!, other_item!], "ace");
  const out = decode(encode(root));
  expect(base(array(out)[0]!)).toBe(base(array(out)[1]!));
  expect(text(field(array(out)[0]!, "@name")!)).toBe("姓名");
  expect(text(field(array(out)[1]!, "@description")!)).toBe("描述");

  const choices = a([s("choice")]);
  const list = a([
    c(101, [s("face"), n(0), n(0), n(2)]),
    c(401, [s("first")]),
    c(102, [choices]),
    c(402, [n(0), s("choice")]),
    c(404, []),
    c(102, [choices]),
    c(402, [n(0), s("choice")]),
    c(404, []),
    c(0, []),
  ]);
  const shared_list = decode(encode(o("Fixture", { "@first": list, "@second": list })));
  const lp = await read_rgss_data(shared_list, "Data/Map001.rvdata2", "ace", false);
  const msg = lp.items.find((i) => i.src === "first")!;
  const opt = lp.items.find((i) => i.src === "choice")!;
  msg.dst = "一\n二\n三\n四\n五";
  opt.dst = "选项";
  const alias_msg = structuredClone(msg);
  (read_rgss_metadata(alias_msg.extra_field).location as { path: unknown[] }).path = [
    { field: "@second" },
  ];
  await write_rgss_data(shared_list, [opt, alias_msg, msg], "ace");
  expect(base(field(shared_list, "@first")!)).toBe(base(field(shared_list, "@second")!));
  expect(
    array(field(shared_list, "@first")!)
      .filter((nd) => integer(field(nd, "@code")!) === 402)
      .map((nd) => text(array(field(nd, "@parameters")!)[1]!)),
  ).toEqual(["选项", "选项"]);

  const ascii = s("name");
  ascii.pairs![0]![1] = { t: "F" };
  const hash = {
    t: "{",
    pairs: [
      [s("key"), s("value")],
      [n(1), s("number")],
    ] as [ReturnType<typeof s>, ReturnType<typeof s>][],
  };
  const db = a([
    { t: "0" },
    o("RPG::Actor", { "@name": ascii, "@character_name": s("asset"), "@custom": a([hash]) }),
  ]);
  expect(
    (await read_rgss_data(db, "Data/plugin/Actors.rvdata2", "ace", false)).items.every(
      (i) => i.status === "RULE_SKIPPED",
    ),
  ).toBe(true);
  const parsed_db = await read_rgss_data(db, "Data/Actors.rvdata2", "ace", false);
  expect(parsed_db.items.map((i) => [i.src, i.status])).toEqual([
    ["name", "NONE"],
    ["asset", "RULE_SKIPPED"],
    ["value", "RULE_SKIPPED"],
    ["number", "RULE_SKIPPED"],
  ]);
  parsed_db.items[0]!.dst = "中文";
  await write_rgss_data(db, [parsed_db.items[0]!], "ace");
  expect(text(field(array(db)[1]!, "@name")!)).toBe("中文");
  expect(field(array(db)[1]!, "@name")!.pairs![0]![1].t).toBe("T");

  const mixed = o("Fixture", {
    "@data": a([o("Fixture", { "@code": n(355), "@parameters": a([s('puts "ordinary"')]) })]),
    "@route": a([o("RPG::MoveCommand", { "@code": n(45), "@parameters": a([s('puts "move"')]) })]),
    "@event": a([c(355, [s('puts "event"')])]),
  });
  expect(
    (await read_rgss_data(mixed, "Data/Map001.rvdata2", "ace", false)).items.map((i) => [
      i.src,
      read_rgss_metadata(i.extra_field).location.kind,
    ]),
  ).toEqual([
    ['puts "ordinary"', "field"],
    ["move", "ruby"],
    ['puts "event"', "block"],
  ]);

  for (const first of [false, true]) {
    const label = s("term");
    const dict = o("RPG::System::Terms", { "@basic": a([label]) });
    const sys = decode(
      encode(
        o("RPG::System", {
          ...(first ? { "@terms": dict, "@p": dict } : { "@p": dict, "@terms": dict }),
          "@res": label,
        }),
      ),
    );
    expect(
      (await read_rgss_data(sys, "Data/System.rvdata2", "ace", false)).items.map((i) => i.status),
    ).toEqual(["NONE", "RULE_SKIPPED"]);
    const ev = c(320, [n(1), s("actor")]);
    const params = field(ev, "@parameters")!;
    const holder = o(
      "Fixture",
      first ? { "@events": a([ev]), "@p": params } : { "@p": params, "@events": a([ev]) },
    );
    expect(
      (await read_rgss_data(holder, "Data/Map001.rvdata2", "ace", false)).items.map(
        (i) => i.status,
      ),
    ).toEqual(["NONE"]);
  }
});
