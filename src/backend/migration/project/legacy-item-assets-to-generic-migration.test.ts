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

/** 使用工程打开期的同一批写入操作，观察数据库和包内容。 */
async function commit_open_writes(input: ProjectOpenMigrationInput): Promise<void> {
  const writes = await build_project_open_writes(input);
  await input.database.transaction(input.project_path, (writer) => {
    for (const write of writes) write(writer);
  });
}

it("迁移保留条目和原稿，避让其他迁移包及游戏输出目录", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-legacy-item-assets-"));
  const project_path = path.join(temp.path, "old.lg");
  const database = new ProjectDatabase("1.0.0");
  const input = { database, project_path };
  const source = Buffer.from([0, 255, 170, 1]); // 故意无法解析，迁移只依赖工程内已有条目。
  const trans_ref = { file_key: "data/Actors.json", row_index: 1 };
  const renpy_rpy_ref = {
    block: { lang: "schinese", label: "start", kind: "LABEL" },
    pair: { template_line: 3, target_line: 4 },
    slots: [
      { role: "NAME", lit_index: 0 },
      { role: "DIALOGUE", lit_index: 1 },
    ],
  };
  try {
    await database.create_project(project_path, (writer) => {
      writer.add_asset(project_path, "book.xlsx", source, "PDF", 4);
      writer.add_asset(project_path, "Book.XLSX", source, "XLSX", 4);
      writer.add_asset(project_path, "BOOK.XLSX.generic.wolfrpg", source, "WOLFRPG", 4);
      writer.add_asset(project_path, "wolf.xlsx", source, "WOLFXLSX", 6);
      writer.add_asset(project_path, "game.trans", source, "TRANS", 7);
      writer.add_asset(project_path, "script.rpy", source, "RENPY_RPY", 8);
      writer.set_items(project_path, [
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
          src: "旧模板对白",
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
          extra_field: {
            renpy_rpy: { v: 2, ...renpy_rpy_ref, digest: { template_raw_sha1: "unused" } },
          },
        },
        { id: 9, file_path: "script.rpy", row: 20, src: "无定位", dst: "未完成", status: "NONE" },
      ]);
    });
    const before = await database.get_all_items(project_path);
    await commit_open_writes(input);

    const book = "Book.XLSX_3.generic";
    const wolf = "wolf.xlsx.generic";
    const game = "game.trans.generic";
    const rpy = "script.rpy.generic";
    expect(await database.get_all_asset_records(project_path)).toEqual([
      { path: "book.xlsx_2.generic", file_type: "GENERIC", sort_order: 4 },
      { path: book, file_type: "GENERIC", sort_order: 4 },
      { path: "BOOK.XLSX.generic.wolfrpg", file_type: "WOLFRPG", sort_order: 4 },
      { path: wolf, file_type: "GENERIC", sort_order: 6 },
      { path: game, file_type: "GENERIC", sort_order: 7 },
      { path: rpy, file_type: "GENERIC", sort_order: 8 },
    ]);
    const migrated = await database.get_all_items(project_path);
    const positions = [
      [book, 2],
      [book, 0],
      [game, 0],
      [game, 1],
      [wolf, 0],
      [rpy, 1],
      [rpy, 0],
      [book, 1],
      [rpy, 2],
    ] as const;
    expect(migrated).toEqual(
      before.map((item, index) => ({
        ...create_item(item),
        file_path: positions[index]![0],
        row: positions[index]![1],
        file_type: "GENERIC",
        extra_field: "",
        tag: "",
      })),
    );

    for (const [file, member, skill_marker, messages] of [
      [
        book,
        "source.xlsx",
        "`xlsx`",
        [
          { message: "先", legacy_file_type: "XLSX", sheet_row: 2 },
          { message: "同一行", legacy_file_type: "XLSX", sheet_row: 2 },
          { message: "后", legacy_file_type: "XLSX", sheet_row: 5 },
        ],
      ],
      [
        wolf,
        "source.xlsx",
        "`WOLFXLSX`",
        [{ message: "对白", legacy_file_type: "WOLFXLSX", sheet_row: 3 }],
      ],
      [
        game,
        "source.trans",
        "`translatorpp`",
        [
          {
            message: "原文",
            name: "原名",
            legacy_file_type: "TRANS",
            trans_ref,
            tag: "data/Actors.json",
            legacy_row: 7,
          },
          {
            message: "缺定位",
            legacy_file_type: "TRANS",
            trans_ref: null,
            tag: "data/Actors.json",
            legacy_row: 8,
          },
        ],
      ],
      [
        rpy,
        "source.rpy",
        "`references/rpy.md`",
        [
          {
            message: "Hello",
            name: "Alice",
            legacy_file_type: "RENPY_RPY",
            renpy_rpy_ref,
            legacy_row: 3,
          },
          {
            message: "旧模板对白",
            legacy_file_type: "RENPY_RPY",
            renpy_rpy_ref: null,
            legacy_template: '    # "Hello"',
            legacy_row: 12,
          },
          {
            message: "无定位",
            legacy_file_type: "RENPY_RPY",
            renpy_rpy_ref: null,
            legacy_row: 20,
          },
        ],
      ],
    ] as const) {
      const bytes = (await database.read_asset_content(project_path, file))!;
      const zip = new ZipBuffer(bytes);
      expect(zip.get(member).contentSync()).toEqual(source);
      expect(JSON.parse(zip.get("items.json").contentSync().toString("utf8"))).toEqual(messages);
      expect(zip.get("README.md").contentSync().toString("utf8")).toContain(skill_marker);
    }

    // 抽验迁移包经 GenericFormat 生成写回输入：覆盖译文、译名、已完成空译文与未完成回退。
    const rpy_bytes = (await database.read_asset_content(project_path, rpy))!;
    expect(
      JSON.parse(
        await new GenericFormat().render_text(
          rpy_bytes,
          migrated.filter((item) => item["file_path"] === rpy).map(create_item),
          rpy,
        ),
      ),
    ).toEqual([
      {
        message: "你好",
        name: "爱丽丝",
        legacy_file_type: "RENPY_RPY",
        renpy_rpy_ref,
        legacy_row: 3,
      },
      {
        message: "",
        legacy_file_type: "RENPY_RPY",
        renpy_rpy_ref: null,
        legacy_template: '    # "Hello"',
        legacy_row: 12,
      },
      {
        message: "无定位",
        legacy_file_type: "RENPY_RPY",
        renpy_rpy_ref: null,
        legacy_row: 20,
      },
    ]);
    await database.close_project(project_path);
    expect(await build_project_open_writes(input)).toEqual([]);
    expect(await database.get_all_items(project_path)).toEqual(migrated);
  } finally {
    await database.close();
  }
});

it("无条目的历史 NONE 资产按后缀封存为空通用包", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-legacy-empty-"));
  const project_path = path.join(temp.path, "old.lg");
  const database = new ProjectDatabase("1.0.0");
  const input = { database, project_path };
  const source = Buffer.from("old source");
  try {
    await database.create_project(project_path, (writer) => {
      writer.add_asset(project_path, "empty.xlsx", source, "NONE", 0);
      writer.add_asset(project_path, "empty.TRANS", source, "NONE", 1);
      writer.add_asset(project_path, "empty.RPY", source, "NONE", 2);
    });
    await commit_open_writes(input);
    for (const [file, member] of [
      ["empty.xlsx.generic", "source.xlsx"],
      ["empty.TRANS.generic", "source.trans"],
      ["empty.RPY.generic", "source.rpy"],
    ] as const) {
      const bytes = (await database.read_asset_content(project_path, file))!;
      const zip = new ZipBuffer(bytes);
      expect(zip.get(member).contentSync()).toEqual(source);
      expect(zip.get("items.json").contentSync().toString("utf8")).toBe("[]");
      expect(zip.get("README.md").contentSync().toString("utf8")).toContain(`\`${member}\``);
    }
    expect(await database.get_all_items(project_path)).toEqual([]);
  } finally {
    await database.close();
  }
});
