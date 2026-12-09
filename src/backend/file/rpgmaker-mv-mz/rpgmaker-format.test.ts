import { describe, expect, it } from "vitest";
import { create_item } from "../../../domain/item";
import { read_javascript_strings } from "../shared/javascript";
import { create_rpgmaker_mv_mz_adapter } from "./rpgmaker-format";

const members = await create_rpgmaker_mv_mz_adapter().create_members(new Map());
const command = (code: number, parameters: unknown[], indent = 0) => ({ code, parameters, indent });

describe("MV/MZ 原稿写回", () => {
  it("内外层与多层嵌套 JSON 写回保持数值字面量、空白转义、类型与顺序无关性", async () => {
    // 1) 数值字面量在 JSON 与 JS 中均原样保留。
    const numbers =
      '"large":9007199254740993,"overflow":1e400,"negative":-0,"decimal":1.2300,"array":[1E+03,1e-999,-0,9007199254740995]';
    const nested_num = `{"text":"内部",${numbers}}`;
    const num_source = `{"text":"外部",${numbers},"nested":${JSON.stringify(nested_num)}}`;
    for (const file of ["data/Plugins.json", "js/plugins.js"] as const) {
      const json = file.endsWith(".json");
      const bytes = Buffer.from(
        json ? num_source : `const settings = ${JSON.stringify(num_source)};`,
      );
      const { items } = await members.read_file(bytes, file);
      for (const item of items) Object.assign(item, { status: "PROCESSED", dst: `${item.src}译` });
      const expected = `{"text":"外部译",${numbers},"nested":${JSON.stringify(nested_num.replace("内部", "内部译"))}}`;
      expect(Buffer.from(await members.render(bytes, file, items)).toString()).toBe(
        json ? expected : `const settings = ${JSON.stringify(expected)};`,
      );
    }

    // 2) 六层嵌套 JSON（含普通/模板 JS）按容器合并、顺序无关、未改/同文容器保留原始空白转义。
    const untouched = '{ "text" : "保留", "escape": "\\u65e5" }';
    const inner = {
      Text: "はい",
      Other: "いいえ",
      count: 7,
      enabled: true,
      empty: null,
      digit: "0",
      choices: JSON.stringify(["いいえ", 0, true, null]),
    };
    let nested = JSON.stringify(inner);
    for (const key of ["Command", "CommandList", "Window", "WindowList", "Scene"])
      nested = JSON.stringify({ [key]: nested });
    const payload = JSON.stringify({ nested, untouched });
    const translations = new Map([
      ["はい", '引号"\\\n😀${x}`'],
      ["いいえ", "否"],
    ]);

    for (const file of ["data/Plugins.json", "js/plugins.js", "js/plugins/template.js"] as const) {
      const json = file.endsWith(".json");
      const bytes = Buffer.from(
        json
          ? JSON.stringify({ settings: payload })
          : file.endsWith("template.js")
            ? `const settings = \`${JSON.stringify(payload).slice(1, -1)}\`;`
            : `const settings = ${JSON.stringify(payload)};`,
      );
      const { items } = await members.read_file(bytes, file);
      if (!json) expect(items.every((i) => i.status === "RULE_SKIPPED")).toBe(true);
      for (const item of items) {
        if (translations.has(item.src))
          Object.assign(item, { status: "PROCESSED", dst: translations.get(item.src) });
        else if (item.src === "保留") Object.assign(item, { status: "PROCESSED", dst: item.src });
      }
      const output = await members.render(bytes, file, items);
      expect(
        Buffer.from(await members.render(bytes, file, [...items].reverse())).equals(output),
      ).toBe(true);
      const text = Buffer.from(output).toString();
      const script = json ? null : read_javascript_strings(text);
      if (script && !script.ok) throw new Error("Output script is invalid");
      const settings = JSON.parse(json ? JSON.parse(text).settings : script!.strings[0]!.src);
      expect(settings.untouched).toBe(untouched);
      let value = JSON.parse(settings.nested);
      for (const key of ["Scene", "WindowList", "Window", "CommandList", "Command"])
        value = JSON.parse(value[key]);
      expect(value).toEqual({
        ...inner,
        Text: translations.get("はい"),
        Other: "否",
        choices: JSON.stringify(["否", 0, true, null]),
      });
    }
  });

  it("插件脚本默认排除、保留 Unicode 与模板表达式，重复定位拒绝写回", async () => {
    const file = "js/plugins/test.js";
    const source = 'const x = {"管理😀": "显示"}; const y = `你好${x}世界`;';
    const bytes = Buffer.from(source);
    const { items } = await members.read_file(bytes, file);
    expect(items.map(({ src, status }) => [src, status])).toEqual([
      ["管理😀", "RULE_SKIPPED"],
      ["显示", "RULE_SKIPPED"],
      ["你好", "RULE_SKIPPED"],
      ["世界", "RULE_SKIPPED"],
    ]);
    const translations = ['引号"\\\n😀', "展示", "`前${字}", "后"];
    items.forEach((item, i) => Object.assign(item, { status: "PROCESSED", dst: translations[i]! }));
    const result = Buffer.from(await members.render(bytes, file, items)).toString();
    expect(read_javascript_strings(result)).toMatchObject({
      ok: true,
      strings: translations.map((src) => ({ src })),
    });
    expect(result).toContain("${x}");
    await expect(members.render(bytes, file, [...items, items[0]!])).rejects.toMatchObject({
      code: "file.invalid_structure",
    });
  });

  it("事件对话/姓名/选项镜像/事件脚本与历史 script->block 按原始定位重建并保留缩进和相邻指令", async () => {
    const choice = JSON.stringify({ text: "はい" });
    const script = `const x = ${JSON.stringify(JSON.stringify({ text: "脚本" }))};`;
    const source_script = `${script}\nconsole.log(x);`;
    const translated_script = `const x = ${JSON.stringify(JSON.stringify({ text: '引号"和\\换行\n😀' }))};\n// 新增行\nconsole.log(x);`;
    const list = [
      command(101, ["Face", 0, 0, 2, "勇者"]),
      command(401, ["一行"]),
      command(102, [[choice, "いいえ"], -1, 0, 2, 0]),
      command(402, [0, choice]),
      command(402, [1, "いいえ"]),
      command(404, []),
      command(111, [12, "$dataMap."]),
      command(355, [script], 2),
      command(655, ["console.log(x);"], 2),
      command(108, ["注释"]),
      command(408, ["续行"]),
      command(0, []),
    ];
    const bytes = Buffer.from(
      JSON.stringify({ displayName: "地图", events: [null, { name: "EV001", pages: [{ list }] }] }),
    );
    const parsed = await members.read_file(bytes, "data/Map001.json");
    expect(parsed.warnings).toMatchObject([{ code: "script_syntax_error" }]);
    expect(parsed.items.find((i) => i.src === source_script)?.status).toBe("RULE_SKIPPED");

    for (const item of parsed.items) {
      if (item.src === "一行")
        Object.assign(item, {
          status: "PROCESSED",
          dst: "第一行\n第二行\n第三行",
          name_dst: "英雄",
        });
      if (item.src === choice)
        Object.assign(item, { status: "PROCESSED", dst: JSON.stringify({ text: "是" }) });
      if (item.src === source_script)
        Object.assign(item, { status: "PROCESSED", dst: translated_script });
    }
    const output = JSON.parse(
      Buffer.from(await members.render(bytes, "data/Map001.json", parsed.items)).toString(),
    );
    const written = output.events[1].pages[0].list;
    expect(written[0]).toEqual(command(101, ["Face", 0, 0, 2, "英雄"]));
    expect(written.slice(1, 4)).toEqual([
      command(401, ["第一行"]),
      command(401, ["第二行"]),
      command(401, ["第三行"]),
    ]);
    expect(written[4].parameters[0]).toEqual([JSON.stringify({ text: "是" }), "いいえ"]);
    expect(written[5].parameters).toEqual([0, written[4].parameters[0][0]]);
    expect(written.slice(9, 12)).toEqual(
      translated_script.split("\n").map((line, i) => command(i === 0 ? 355 : 655, [line], 2)),
    );
    expect(written.slice(-3)).toEqual(list.slice(-3));

    // 历史 script -> block 定位继续可写回。
    const legacy_list = [
      command(355, ['say("旧文");'], 1),
      command(655, ["// 保留续行"], 1),
      command(0, []),
    ];
    const legacy_bytes = Buffer.from(JSON.stringify([null, { list: legacy_list }]));
    const legacy_dst = '历史"译文\n😀';
    const legacy_out = JSON.parse(
      Buffer.from(
        await members.render(legacy_bytes, "data/CommonEvents.json", [
          create_item({
            src: "旧文",
            dst: legacy_dst,
            status: "PROCESSED",
            extra_field: {
              rpgmaker_mv_mz: {
                internal_file_path: "data/CommonEvents.json",
                usage: "metadata",
                location: {
                  kind: "script",
                  container: { kind: "block", path: [1, "list"], start: 0, end: 2, code: 355 },
                  start: 4,
                  end: 8,
                  template: false,
                },
              },
            },
          }),
        ]),
      ).toString(),
    );
    expect(legacy_out).toEqual([
      null,
      { list: [command(355, [`say(${JSON.stringify(legacy_dst)});`], 1), ...legacy_list.slice(1)] },
    ]);
  });

  it("数据库默认翻译与排除按位置独立，历史保存定位独立于用途与顺序", async () => {
    const bytes = Buffer.from(
      JSON.stringify([
        null,
        { id: 1, name: "同文", nickname: "別名", note: "同文", faceName: "顔", legacy: "旧字段" },
      ]),
    );
    const { items } = await members.read_file(bytes, "data/Actors.json");
    expect(items.filter((i) => i.src === "同文").map((i) => i.status)).toEqual([
      "NONE",
      "RULE_SKIPPED",
    ]);
    expect(await members.render(bytes, "data/Actors.json", items)).toBe(bytes);

    const note = items.find((i) => i.src === "同文" && i.status === "RULE_SKIPPED")!;
    note.status = "PROCESSED";
    note.dst = "启用备注";
    const historical = create_item({
      src: "旧字段",
      dst: "历史译文",
      status: "PROCESSED",
      row: 99,
      extra_field: {
        rpgmaker_mv_mz: {
          internal_file_path: "data/Actors.json",
          usage: "text",
          location: { kind: "field", path: [1, "legacy"] },
        },
      },
    });
    const out = JSON.parse(
      Buffer.from(
        await members.render(bytes, "data/Actors.json", [historical, ...items]),
      ).toString(),
    );
    expect(out[1]).toMatchObject({
      name: "同文",
      note: "启用备注",
      faceName: "顔",
      legacy: "历史译文",
    });

    expect(
      await members.read_file(
        Buffer.from('{"currencyUnit":"金","terms":{"basic":["等级"]},"switches":["开关"]}'),
        "data/System.json",
      ),
    ).toMatchObject({
      items: [
        { src: "金", status: "NONE" },
        { src: "等级", status: "NONE" },
        { src: "开关", status: "RULE_SKIPPED" },
      ],
    });
  });
});
