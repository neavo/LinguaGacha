import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ZipBuffer } from "node:zlib";

import { expect, it } from "vitest";

import { create_item } from "../../../domain/item";
import { ProjectDatabase } from "../../database/database-operations";
import { GenericFormat } from "../../file/generic/generic-format";
import type { ProjectOpenMigrationInput } from "../migration-types";
import { build_project_open_writes } from "../project-migrations";

async function with_project(
  prefix: string,
  run: (input: ProjectOpenMigrationInput) => Promise<void>,
) {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), prefix));
  const database = new ProjectDatabase("1.0.0");
  try {
    await run({ database, project_path: path.join(temp.path, "old.lg") });
  } finally {
    await database.close();
  }
}

async function commit_open_writes(input: ProjectOpenMigrationInput) {
  const writes = await build_project_open_writes(input);
  await input.database.transaction(input.project_path, (w) => {
    for (const write of writes) write(w);
  });
}

it("单文件与空历史资产封存为通用包、避让冲突路径、支持写回且重复打开幂等", async () => {
  await with_project("lg-legacy-item-assets-", async (input) => {
    const { database, project_path } = input;
    const source = Buffer.from([0, 255, 170, 1]);
    const trans_ref = { file_key: "data/Actors.json", row_index: 1 };
    const renpy_rpy_ref = {
      block: { lang: "schinese", label: "start", kind: "LABEL" },
      pair: { template_line: 3, target_line: 4 },
      slots: [
        { role: "NAME", lit_index: 0 },
        { role: "DIALOGUE", lit_index: 1 },
      ],
    };
    await database.create_project(project_path, (w) => {
      w.add_asset(project_path, "book.xlsx", source, "PDF", 4);
      w.add_asset(project_path, "Book.XLSX", source, "XLSX", 4);
      w.add_asset(project_path, "BOOK.XLSX.generic.wolfrpg", source, "WOLFRPG", 4);
      w.add_asset(project_path, "wolf.xlsx", source, "WOLFXLSX", 6);
      w.add_asset(project_path, "game.trans", source, "TRANS", 7);
      w.add_asset(project_path, "script.rpy", source, "RENPY_RPY", 8);
      w.add_asset(project_path, "empty.xlsx", source, "NONE", 9);
      w.add_asset(project_path, "empty.TRANS", source, "NONE", 10);
      w.set_items(project_path, [
        { id: 1, file_path: "Book.XLSX", row: 5, src: "后", dst: "Later", status: "NONE" },
        { id: 2, file_path: "Book.XLSX", row: 2, src: "先", dst: "First", status: "PROCESSED" },
        { id: 8, file_path: "Book.XLSX", row: 2, src: "同一行", dst: "", status: "PROCESSED" },
        { id: 5, file_path: "wolf.xlsx", row: 3, src: "对白", status: "RULE_SKIPPED" },
        {
          id: 3,
          file_path: "game.trans",
          row: 7,
          src: "原文",
          dst: "译文",
          name_src: "原名",
          name_dst: "译名",
          status: "PROCESSED",
          extra_field: { trans_ref },
          tag: "data/Actors.json",
        },
        { id: 4, file_path: "game.trans", row: 8, src: "缺定位", tag: "data/Actors.json" },
        {
          id: 6,
          file_path: "script.rpy",
          row: 12,
          src: "旧模板",
          dst: "",
          status: "PROCESSED",
          extra_field: '    # "Hello"',
        },
        {
          id: 7,
          file_path: "script.rpy",
          row: 3,
          src: "Hello",
          dst: "你好",
          name_src: "Alice",
          name_dst: "爱丽丝",
          status: "PROCESSED",
          extra_field: { renpy_rpy: { v: 2, ...renpy_rpy_ref } },
        },
        { id: 9, file_path: "script.rpy", row: 20, src: "无定位", dst: "未完成", status: "NONE" },
      ]);
    });

    await commit_open_writes(input);

    const book = "Book.XLSX_3.generic";
    const rpy = "script.rpy.generic";
    expect(await database.get_all_asset_records(project_path)).toEqual([
      { path: "book.xlsx_2.generic", file_type: "GENERIC", sort_order: 4 },
      { path: book, file_type: "GENERIC", sort_order: 4 },
      { path: "BOOK.XLSX.generic.wolfrpg", file_type: "WOLFRPG", sort_order: 4 },
      { path: "wolf.xlsx.generic", file_type: "GENERIC", sort_order: 6 },
      { path: "game.trans.generic", file_type: "GENERIC", sort_order: 7 },
      { path: rpy, file_type: "GENERIC", sort_order: 8 },
      { path: "empty.xlsx.generic", file_type: "GENERIC", sort_order: 9 },
      { path: "empty.TRANS.generic", file_type: "GENERIC", sort_order: 10 },
    ]);

    for (const [file, member, count] of [
      [book, "source.xlsx", 3],
      ["wolf.xlsx.generic", "source.xlsx", 1],
      ["game.trans.generic", "source.trans", 2],
      [rpy, "files/script.rpy", 3],
      ["empty.xlsx.generic", "source.xlsx", 0],
      ["empty.TRANS.generic", "source.trans", 0],
    ] as const) {
      const zip = new ZipBuffer((await database.read_asset_content(project_path, file))!);
      expect(zip.get(member).contentSync()).toEqual(source);
      expect(JSON.parse(zip.get("items.json").contentSync().toString("utf8"))).toHaveLength(count);
      expect(zip.get("README.md").contentSync().byteLength).toBeGreaterThan(0);
    }

    const migrated = await database.get_all_items(project_path);
    const rpy_bytes = (await database.read_asset_content(project_path, rpy))!;
    expect(
      JSON.parse(
        await new GenericFormat().render_text(
          rpy_bytes,
          migrated.filter((i) => i["file_path"] === rpy).map(create_item),
          rpy,
        ),
      ),
    ).toMatchObject([
      { message: "你好", name: "爱丽丝", file: "script.rpy", renpy_rpy_ref, legacy_row: 3 },
      {
        message: "",
        file: "script.rpy",
        renpy_rpy_ref: null,
        legacy_template: '    # "Hello"',
        legacy_row: 12,
      },
      { message: "无定位", file: "script.rpy", renpy_rpy_ref: null, legacy_row: 20 },
    ]);
    await database.close_project(project_path);
    expect(await build_project_open_writes(input)).toEqual([]);
  });
});

it("多文件 .rpy 按公共父目录合并，无公共目录回退 renpy.generic 并避让大小写与保留名冲突", async () => {
  await with_project("lg-legacy-rpy-merge-", async (input) => {
    const { database, project_path } = input;
    await database.create_project(project_path, (w) => {
      w.add_asset(project_path, "notes.txt", Buffer.from("keep"), "TXT", 1);
      w.add_asset(project_path, "tl/chinese/common.rpy", Buffer.from("# common"), "RENPY_RPY", 3);
      w.add_asset(
        project_path,
        "tl/chinese/ch1/scene1.rpy",
        Buffer.from("# scene1"),
        "RENPY_RPY",
        6,
      );
      w.add_asset(project_path, "tl/chinese/empty.rpy", Buffer.from("# empty"), "NONE", 9);
      w.set_items(project_path, [
        { id: 1, file_path: "notes.txt", row: 0, src: "备注", dst: "Note", status: "PROCESSED" },
        {
          id: 10,
          file_path: "tl/chinese/ch1/scene1.rpy",
          row: 5,
          src: "二",
          dst: "Line 2",
          status: "PROCESSED",
        },
        {
          id: 11,
          file_path: "tl/chinese/common.rpy",
          row: 2,
          src: "开始",
          dst: "Start",
          status: "PROCESSED",
        },
        {
          id: 12,
          file_path: "tl/chinese/ch1/scene1.rpy",
          row: 1,
          src: "一",
          dst: "",
          status: "NONE",
        },
      ]);
    });
    await commit_open_writes(input);
    const merged = "tl/chinese.generic";
    expect(await database.get_all_asset_records(project_path)).toEqual([
      { path: "notes.txt", file_type: "TXT", sort_order: 1 },
      { path: merged, file_type: "GENERIC", sort_order: 3 },
    ]);
    const bytes = (await database.read_asset_content(project_path, merged))!;
    const zip = new ZipBuffer(bytes);
    expect(zip.get("files/tl/chinese/empty.rpy").contentSync().toString()).toBe("# empty");
    const items = await database.get_all_items(project_path);
    expect(
      JSON.parse(
        await new GenericFormat().render_text(
          bytes,
          items.filter((i) => i["file_path"] === merged).map(create_item),
          merged,
        ),
      ).map((e: { file: string; message: string; legacy_row: number }) => [
        e.file,
        e.message,
        e.legacy_row,
      ]),
    ).toEqual([
      ["tl/chinese/common.rpy", "Start", 2],
      ["tl/chinese/ch1/scene1.rpy", "一", 1],
      ["tl/chinese/ch1/scene1.rpy", "Line 2", 5],
    ]);
  });

  await with_project("lg-legacy-rpy-fallback-", async (input) => {
    const { database, project_path } = input;
    await database.create_project(project_path, (w) => {
      w.add_asset(project_path, "renpy.generic.wolfrpg", Buffer.from("wolf"), "WOLFRPG", 0);
      w.add_asset(project_path, "Script.rpy", Buffer.from("# u"), "RENPY_RPY", 2);
      w.add_asset(project_path, "script.rpy", Buffer.from("# l"), "RENPY_RPY", 3);
      w.add_asset(project_path, "sub/aux.rpy", Buffer.from("# r"), "RENPY_RPY", 4);
      w.set_items(project_path, [
        { id: 1, file_path: "Script.rpy", row: 1, src: "A", dst: "甲", status: "PROCESSED" },
        { id: 2, file_path: "script.rpy", row: 1, src: "B", dst: "乙", status: "PROCESSED" },
        { id: 3, file_path: "sub/aux.rpy", row: 1, src: "C", dst: "丙", status: "PROCESSED" },
      ]);
    });
    await commit_open_writes(input);
    const merged = "renpy_2.generic";
    expect(await database.get_all_asset_records(project_path)).toEqual([
      { path: "renpy.generic.wolfrpg", file_type: "WOLFRPG", sort_order: 0 },
      { path: merged, file_type: "GENERIC", sort_order: 2 },
    ]);
    const bytes = (await database.read_asset_content(project_path, merged))!;
    const zip = new ZipBuffer(bytes);
    expect(zip.get("files/Script.rpy").contentSync().toString()).toBe("# u");
    expect(zip.get("files/script_2.rpy").contentSync().toString()).toBe("# l");
    expect(zip.get("files/sub/_aux.rpy").contentSync().toString()).toBe("# r");
    const items = await database.get_all_items(project_path);
    expect(
      JSON.parse(await new GenericFormat().render_text(bytes, items.map(create_item), merged)),
    ).toMatchObject([
      { message: "甲", file: "Script.rpy" },
      { message: "乙", file: "script_2.rpy", legacy_file_path: "script.rpy" },
      { message: "丙", file: "sub/_aux.rpy", legacy_file_path: "sub/aux.rpy" },
    ]);
  });
});
