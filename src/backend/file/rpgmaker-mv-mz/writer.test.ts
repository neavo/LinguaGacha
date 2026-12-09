import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import { create_item } from "../../../domain/item";
import type { RPGMakerLocation } from "./types";
import { write_rpgmaker_items } from "./writer";

const command = (code: number, text: string, indent = 0) => ({ code, indent, parameters: [text] });
function translated(location: RPGMakerLocation, dst = "译文") {
  return create_item({
    src: "原文",
    dst,
    status: "PROCESSED",
    extra_field: {
      rpgmaker_mv_mz: { usage: "historical", internal_file_path: "data/Test.json", location },
    },
  });
}

describe("持久 RPG Maker 定位写回", () => {
  it("字段与镜像字段按路径写回，非法/越界/原型污染/容器冲突均拒绝且原稿不变", () => {
    expect(
      write_rpgmaker_items({ choices: ["原文", "保留"], branch: "原文" }, [
        translated({ kind: "field", path: ["choices", 0], mirrors: [["branch"]] }),
      ]),
    ).toEqual({ choices: ["译文", "保留"], branch: "译文" });

    const invalid_fields: RPGMakerLocation[] = [
      { kind: "field", path: ["missing"] },
      { kind: "field", path: ["count"] },
      { kind: "field", path: ["text"], mirrors: [["missing"]] },
      { kind: "field", path: ["text"], mirrors: [["text"]] },
      { kind: "field", path: ["array", -1] },
      { kind: "field", path: ["array", "0"] },
      { kind: "field", path: ["__proto__", "text"] },
    ];
    for (const loc of invalid_fields) {
      const root = { text: "原文", count: 1, array: ["原文"] };
      expect(() => write_rpgmaker_items(root, [translated(loc)])).toThrow();
      expect(root).toEqual({ text: "原文", count: 1, array: ["原文"] });
    }

    for (const key of ["missing", "count", "__proto__"]) {
      const root = { before: "原文", settings: '{"text":"原文","count":1}' };
      const snap = structuredClone(root);
      expect(() =>
        write_rpgmaker_items(root, [
          translated({ kind: "field", path: ["before"] }),
          translated({
            kind: "json",
            container: { kind: "field", path: ["settings"] },
            path: [key],
          }),
        ]),
      ).toThrow();
      expect(root).toEqual(snap);
    }

    const container: RPGMakerLocation = { kind: "field", path: ["settings"] };
    const nested: RPGMakerLocation = { kind: "json", container, path: ["inner"] };
    const leaf = translated({ kind: "json", container: nested, path: ["text"] });
    for (const reverse of [false, true]) {
      for (const conflict of [translated(container), translated(nested), leaf]) {
        const root = { settings: JSON.stringify({ inner: JSON.stringify({ text: "原文" }) }) };
        const snap = structuredClone(root);
        expect(() =>
          write_rpgmaker_items(root, reverse ? [conflict, leaf] : [leaf, conflict]),
        ).toThrow();
        expect(root).toEqual(snap);
      }
    }
  });

  it("事件块按列表倒序重建，支持空对话带姓名及与相邻脚本共用起点", () => {
    const root = {
      list: [
        command(101, "头"),
        command(401, "甲"),
        command(401, "乙"),
        command(108, "备注"),
        command(408, "续行"),
        command(0, ""),
      ],
      other: [command(105, "头"), command(405, "滚动"), command(0, "")],
    };
    write_rpgmaker_items(root, [
      translated({ kind: "block", path: ["list"], start: 1, end: 3, code: 401 }, "合并"),
      translated({ kind: "block", path: ["list"], start: 3, end: 5, code: 108 }, "一\n二\n三"),
      translated({ kind: "block", path: ["other"], start: 1, end: 2, code: 405 }, "滚一\n滚二"),
    ]);
    expect(root.list).toEqual([
      command(101, "头"),
      command(401, "合并"),
      command(108, "一"),
      command(408, "二"),
      command(408, "三"),
      command(0, ""),
    ]);
    expect(root.other).toEqual([
      command(105, "头"),
      command(405, "滚一"),
      command(405, "滚二"),
      command(0, ""),
    ]);

    const empty_and_script = {
      list: [
        { code: 101, indent: 0, parameters: ["", 0, 0, 2, "原名"] },
        command(355, 'say("旧");'),
        command(0, ""),
      ],
    };
    const named = translated(
      {
        kind: "block",
        path: ["list"],
        start: 1,
        end: 1,
        code: 401,
        name_path: ["list", 0, "parameters", 4],
      },
      "对白",
    );
    named.name_src = "原名";
    named.name_dst = "译名";
    write_rpgmaker_items(empty_and_script, [
      named,
      translated(
        {
          kind: "script",
          container: { kind: "block", path: ["list"], start: 1, end: 2, code: 355 },
          start: 4,
          end: 7,
          template: false,
        },
        "脚本",
      ),
    ]);
    expect(empty_and_script.list).toEqual([
      { code: 101, indent: 0, parameters: ["", 0, 0, 2, "译名"] },
      command(401, "对白"),
      command(355, 'say("脚本");'),
      command(0, ""),
    ]);
  });

  it("拒绝损坏事件范围、重复块、块与字段交叠及缩进不一致", () => {
    const base = () => ({ list: [command(101, "头"), command(401, "甲"), command(401, "乙")] });
    for (const range of [
      { start: -1, end: 3, code: 401 },
      { start: 1.5, end: 3, code: 401 },
      { start: 1, end: 99, code: 401 },
      { start: 2, end: 1, code: 401 },
      { start: 1, end: 2, code: 401 },
      { start: 2, end: 3, code: 401 },
      { start: 1, end: 3, code: 405 },
      { start: 1, end: 3, code: 999 },
    ]) {
      expect(() =>
        write_rpgmaker_items(base(), [translated({ kind: "block", path: ["list"], ...range })]),
      ).toThrow();
    }
    const one = { list: [command(101, "头"), command(401, "甲")] };
    const block = translated({ kind: "block", path: ["list"], start: 1, end: 2, code: 401 });
    expect(() => write_rpgmaker_items(one, [block, block])).toThrow();
    expect(() =>
      write_rpgmaker_items(one, [
        block,
        translated({ kind: "field", path: ["list", 1, "parameters", 0] }),
      ]),
    ).toThrow();
    one.list[1]!.indent = 1;
    expect(() => write_rpgmaker_items(one, [block])).toThrow();
  });

  it("JS 偏移按容器独立替换并保留模板，拒绝越界/畸形/重叠范围", () => {
    const root = { first: 'say("同文", "同文");', second: "const x = `前${name}后`;" };
    write_rpgmaker_items(root, [
      translated(
        {
          kind: "script",
          container: { kind: "field", path: ["first"] },
          start: 4,
          end: 8,
          template: false,
        },
        '引号"\n😀',
      ),
      translated(
        {
          kind: "script",
          container: { kind: "field", path: ["first"] },
          start: 10,
          end: 14,
          template: false,
        },
        "独立",
      ),
      translated(
        {
          kind: "script",
          container: { kind: "field", path: ["second"] },
          start: 11,
          end: 12,
          template: true,
        },
        "`前${字}",
      ),
      translated(
        {
          kind: "script",
          container: { kind: "field", path: ["second"] },
          start: 19,
          end: 20,
          template: true,
        },
        "尾",
      ),
    ]);
    expect(root.first).toBe('say("引号\\"\\n😀", "独立");');
    expect(root.second).toBe("const x = `\\`前\\${字}${name}尾`;");
    expect(parseSync("output.js", root.first + root.second).errors).toEqual([]);

    for (const range of [
      { start: -1, end: 8 },
      { start: 4.5, end: 8 },
      { start: 4, end: 80 },
      { start: 8, end: 4 },
      { start: 4, end: 4 },
      { start: 5, end: 8 },
    ]) {
      expect(() =>
        write_rpgmaker_items('say("原文");', [
          translated({
            kind: "script",
            container: { kind: "field", path: [] },
            ...range,
            template: false,
          }),
        ]),
      ).toThrow();
    }
    expect(() =>
      write_rpgmaker_items("const x = `一二三`;", [
        translated({
          kind: "script",
          container: { kind: "field", path: [] },
          start: 11,
          end: 13,
          template: true,
        }),
        translated({
          kind: "script",
          container: { kind: "field", path: [] },
          start: 12,
          end: 14,
          template: true,
        }),
      ]),
    ).toThrow();
  });
});
