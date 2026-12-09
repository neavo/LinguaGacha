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

/** 在隔离临时目录中创建旧工程并自动收尾数据库连接。 */
async function with_migration_project(
  prefix: string,
  run: (input: ProjectOpenMigrationInput) => Promise<void>,
): Promise<void> {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), prefix));
  const database = new ProjectDatabase("1.0.0");
  try {
    await run({ database, project_path: path.join(temp.path, "old.lg") });
  } finally {
    await database.close();
  }
}

/** 使用工程打开期的同一批写入操作，观察数据库和包内容。 */
async function commit_open_writes(input: ProjectOpenMigrationInput): Promise<void> {
  const writes = await build_project_open_writes(input);
  await input.database.transaction(input.project_path, (writer) => {
    for (const write of writes) write(writer);
  });
}

it("迁移保留条目和原稿，避让其他迁移包及游戏输出目录", async () => {
  await with_migration_project("lg-legacy-item-assets-", async (input) => {
    const { database, project_path } = input;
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

    for (const [file, member, messages] of [
      [
        book,
        "source.xlsx",
        [
          { message: "先", legacy_file_type: "XLSX", sheet_row: 2 },
          { message: "同一行", legacy_file_type: "XLSX", sheet_row: 2 },
          { message: "后", legacy_file_type: "XLSX", sheet_row: 5 },
        ],
      ],
      [wolf, "source.xlsx", [{ message: "对白", legacy_file_type: "WOLFXLSX", sheet_row: 3 }]],
      [
        game,
        "source.trans",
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
        "files/script.rpy",
        [
          {
            message: "Hello",
            name: "Alice",
            file: "script.rpy",
            legacy_file_type: "RENPY_RPY",
            renpy_rpy_ref,
            legacy_row: 3,
          },
          {
            message: "旧模板对白",
            file: "script.rpy",
            legacy_file_type: "RENPY_RPY",
            renpy_rpy_ref: null,
            legacy_template: '    # "Hello"',
            legacy_row: 12,
          },
          {
            message: "无定位",
            file: "script.rpy",
            legacy_file_type: "RENPY_RPY",
            renpy_rpy_ref: null,
            legacy_row: 20,
          },
        ],
      ],
    ] as const) {
      const zip = new ZipBuffer((await database.read_asset_content(project_path, file))!);
      expect(zip.get(member).contentSync()).toEqual(source);
      expect(JSON.parse(zip.get("items.json").contentSync().toString("utf8"))).toEqual(messages);
      expect(zip.get("README.md").contentSync().byteLength).toBeGreaterThan(0);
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
        file: "script.rpy",
        legacy_file_type: "RENPY_RPY",
        renpy_rpy_ref,
        legacy_row: 3,
      },
      {
        message: "",
        file: "script.rpy",
        legacy_file_type: "RENPY_RPY",
        renpy_rpy_ref: null,
        legacy_template: '    # "Hello"',
        legacy_row: 12,
      },
      {
        message: "无定位",
        file: "script.rpy",
        legacy_file_type: "RENPY_RPY",
        renpy_rpy_ref: null,
        legacy_row: 20,
      },
    ]);
    await database.close_project(project_path);
    expect(await build_project_open_writes(input)).toEqual([]);
    expect(await database.get_all_items(project_path)).toEqual(migrated);
  });
});

it("多文件旧 .rpy 按公共父目录合并为单个通用包并保留全部底稿与条目顺序", async () => {
  await with_migration_project("lg-legacy-rpy-merge-", async (input) => {
    const { database, project_path } = input;
    const common_source = Buffer.from("# common");
    const scene_source = Buffer.from("# scene1");
    const empty_source = Buffer.from("# empty");
    await database.create_project(project_path, (writer) => {
      writer.add_asset(project_path, "notes.txt", Buffer.from("keep"), "TXT", 1);
      writer.add_asset(project_path, "tl/chinese/common.rpy", common_source, "RENPY_RPY", 3);
      writer.add_asset(project_path, "tl/chinese/ch1/scene1.rpy", scene_source, "RENPY_RPY", 6);
      writer.add_asset(project_path, "tl/chinese/empty.rpy", empty_source, "NONE", 9);
      writer.set_items(project_path, [
        { id: 1, file_path: "notes.txt", row: 0, src: "备注", dst: "Note", status: "PROCESSED" },
        {
          id: 10,
          file_path: "tl/chinese/ch1/scene1.rpy",
          row: 5,
          src: "第二句",
          dst: "Line 2",
          status: "PROCESSED",
        },
        {
          id: 11,
          file_path: "tl/chinese/common.rpy",
          row: 2,
          src: "开始游戏",
          dst: "Start",
          status: "PROCESSED",
        },
        {
          id: 12,
          file_path: "tl/chinese/ch1/scene1.rpy",
          row: 1,
          src: "第一句",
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
    const items = await database.get_all_items(project_path);
    expect(
      items.map((item) => ({
        id: item["id"],
        file_path: item["file_path"],
        row: item["row"],
        file_type: item["file_type"],
      })),
    ).toEqual([
      { id: 1, file_path: "notes.txt", row: 0, file_type: "TXT" },
      { id: 10, file_path: merged, row: 2, file_type: "GENERIC" },
      { id: 11, file_path: merged, row: 0, file_type: "GENERIC" },
      { id: 12, file_path: merged, row: 1, file_type: "GENERIC" },
    ]);

    const bytes = (await database.read_asset_content(project_path, merged))!;
    const zip = new ZipBuffer(bytes);
    expect(zip.get("files/tl/chinese/common.rpy").contentSync()).toEqual(common_source);
    expect(zip.get("files/tl/chinese/ch1/scene1.rpy").contentSync()).toEqual(scene_source);
    expect(zip.get("files/tl/chinese/empty.rpy").contentSync()).toEqual(empty_source);
    expect(
      JSON.parse(
        await new GenericFormat().render_text(
          bytes,
          items.filter((item) => item["file_path"] === merged).map(create_item),
          merged,
        ),
      ).map((entry: { file: string; message: string; legacy_row: number }) => [
        entry.file,
        entry.message,
        entry.legacy_row,
      ]),
    ).toEqual([
      ["tl/chinese/common.rpy", "Start", 2],
      ["tl/chinese/ch1/scene1.rpy", "第一句", 1],
      ["tl/chinese/ch1/scene1.rpy", "Line 2", 5],
    ]);
  });
});

it("无公共目录的多 .rpy 回退 renpy.generic 并避让包名与成员路径冲突", async () => {
  await with_migration_project("lg-legacy-rpy-fallback-", async (input) => {
    const { database, project_path } = input;
    const upper_source = Buffer.from("# upper");
    const lower_source = Buffer.from("# lower");
    const reserved_source = Buffer.from("# reserved");
    await database.create_project(project_path, (writer) => {
      writer.add_asset(project_path, "renpy.generic.wolfrpg", Buffer.from("wolf"), "WOLFRPG", 0);
      writer.add_asset(project_path, "Script.rpy", upper_source, "RENPY_RPY", 2);
      writer.add_asset(project_path, "script.rpy", lower_source, "RENPY_RPY", 3);
      writer.add_asset(project_path, "sub/aux.rpy", reserved_source, "RENPY_RPY", 4);
      writer.set_items(project_path, [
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
    expect(zip.get("files/Script.rpy").contentSync()).toEqual(upper_source);
    expect(zip.get("files/script_2.rpy").contentSync()).toEqual(lower_source);
    expect(zip.get("files/sub/_aux.rpy").contentSync()).toEqual(reserved_source);
    // 经 GenericFormat 读取确认清洗与避让后的成员路径满足 ZIP 便携路径校验。
    const items = await database.get_all_items(project_path);
    expect(
      JSON.parse(await new GenericFormat().render_text(bytes, items.map(create_item), merged)),
    ).toEqual([
      {
        message: "甲",
        file: "Script.rpy",
        legacy_file_type: "RENPY_RPY",
        renpy_rpy_ref: null,
        legacy_row: 1,
      },
      {
        message: "乙",
        file: "script_2.rpy",
        legacy_file_path: "script.rpy",
        legacy_file_type: "RENPY_RPY",
        renpy_rpy_ref: null,
        legacy_row: 1,
      },
      {
        message: "丙",
        file: "sub/_aux.rpy",
        legacy_file_path: "sub/aux.rpy",
        legacy_file_type: "RENPY_RPY",
        renpy_rpy_ref: null,
        legacy_row: 1,
      },
    ]);
  });
});

it("无条目的历史 NONE 资产按后缀封存为空通用包", async () => {
  await with_migration_project("lg-legacy-empty-", async (input) => {
    const { database, project_path } = input;
    const source = Buffer.from("old source");
    await database.create_project(project_path, (writer) => {
      writer.add_asset(project_path, "empty.xlsx", source, "NONE", 0);
      writer.add_asset(project_path, "empty.TRANS", source, "NONE", 1);
      writer.add_asset(project_path, "empty.RPY", source, "NONE", 2);
    });
    await commit_open_writes(input);
    for (const [file, member] of [
      ["empty.xlsx.generic", "source.xlsx"],
      ["empty.TRANS.generic", "source.trans"],
      ["empty.RPY.generic", "files/empty.RPY"],
    ] as const) {
      const zip = new ZipBuffer((await database.read_asset_content(project_path, file))!);
      expect(zip.get(member).contentSync()).toEqual(source);
      expect(zip.get("items.json").contentSync().toString("utf8")).toBe("[]");
    }
    expect(await database.get_all_items(project_path)).toEqual([]);
  });
});
