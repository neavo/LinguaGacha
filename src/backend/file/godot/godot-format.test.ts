import { expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import {
  build_resource,
  create_godot_fixture,
  godot_nested_scene_fixture,
  godot_project_fixture,
} from "../../../test/godot-fixture";
import { write_zip } from "../../../test/zip-fixture";
import { GameFormat, read_game_container } from "../shared/game/format";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import { u32 } from "./binary";
import { read_gdsc } from "./gdsc";
import { create_godot_adapter } from "./godot-format";
import { read_godot_metadata } from "./item";
import { read_po } from "./po";
import { read_project } from "./project";
import { read_resource, resource_string } from "./resource";
import { read_scene, scene_strings } from "./scene";
import { read_translation } from "./translation";
import { variant_strings } from "./variant";

async function handler_for(files: ReadonlyMap<string, Buffer>) {
  const container = read_game_container(
    write_zip(new Map<string, string | Uint8Array>(files)),
    "game.zip",
  );
  return create_godot_adapter().create_members(container.members);
}

it.each(["4.3", "4.6"] as const)(
  "%s 容器读写、GDSC 人工放行、Resource/GD 空译文与 project.binary fallback",
  async (engine) => {
    const files = create_godot_fixture(engine);
    files.set(
      "data.res",
      build_resource("Resource", new Map([["caption", resource_string("Hello world")]])),
    );
    files.set("main.gd", Buffer.from('var text = "Hello world"\n'));
    const format = new GameFormat(
      new GameDirectoryOperations(),
      create_godot_adapter(),
      new NativeFs(),
    );
    const result = await format.read_from_stream(
      write_zip(new Map<string, string | Uint8Array>(files)),
      "game.zip",
    );
    expect(result.warnings).toEqual([]);
    expect(
      result.items.every(
        (item) =>
          item.file_type === "GODOT" && item.file_path === "game.zip" && item.name_src === null,
      ),
    ).toBe(true);

    const handler = await handler_for(files);
    const trans_bytes = files.get("messages.translation")!;
    const trans_item = result.items.find(
      (i) => read_godot_metadata(i.extra_field).internal_file_path === "messages.translation",
    )!;
    const rendered_trans = await handler.render(trans_bytes, "messages.translation", [
      { ...trans_item, status: "PROCESSED", dst: "中文译文" },
    ]);
    expect(
      read_translation(read_resource(Buffer.from(rendered_trans))).slots.some(
        (s) => s.text === "中文译文",
      ),
    ).toBe(true);
    expect(
      Buffer.from(await handler.render(trans_bytes, "messages.translation", [])).equals(
        trans_bytes,
      ),
    ).toBe(true);
    await expect(
      handler.render(trans_bytes, "messages.translation", [
        { ...trans_item, src: "stale", status: "PROCESSED", dst: "中文" },
      ]),
    ).rejects.toMatchObject({ code: "file.invalid_structure" });

    // project.binary 在零条目时改写 locale fallback。
    const project = await handler.render(files.get("project.binary")!, "project.binary", []);
    expect(
      read_project(Buffer.from(project)).find(
        (s) => s.name === "internationalization/locale/fallback",
      )!.value.value,
    ).toBe("en");

    // GDSC 人工放行不依赖 row，Resource 与 .gd 支持空译文并校验定位。
    const gdsc_bytes = files.get("main.gdc")!;
    const gdsc_item = (await handler.read_file(gdsc_bytes, "main.gdc")).items.find(
      (i) => i.src === "Shared",
    )!;
    expect(gdsc_item.status).toBe("RULE_SKIPPED");
    const gdsc_loc = read_godot_metadata(gdsc_item.extra_field).location;
    if (gdsc_loc.kind !== "gdsc") throw new Error("Expected gdsc token");
    const gdsc_after = read_gdsc(
      Buffer.from(
        await handler.render(gdsc_bytes, "main.gdc", [
          { ...gdsc_item, row: 999, status: "PROCESSED", dst: "人工译文" },
        ]),
      ),
    );
    expect(gdsc_after.constants[gdsc_after.tokens[gdsc_loc.token]!.reference]!.value).toBe(
      "人工译文",
    );

    for (const name of ["main.gd", "data.res"] as const) {
      const bytes = files.get(name)!;
      const item = (await handler.read_file(bytes, name)).items[0]!;
      const cleared = Buffer.from(
        await handler.render(bytes, name, [{ ...item, status: "PROCESSED", dst: "" }]),
      );
      expect(
        name === "main.gd" ? cleared.toString() : read_resource(cleared).properties[0]!.value.value,
      ).toBe(name === "main.gd" ? 'var text = ""\n' : "");
      await expect(
        handler.render(bytes, name, [
          {
            ...item,
            status: "PROCESSED",
            dst: "译文",
            extra_field: {
              godot: {
                ...read_godot_metadata(item.extra_field),
                location: { kind: "gd", start: 0, end: 1 },
              },
            },
          },
        ]),
      ).rejects.toMatchObject({ code: "file.invalid_structure" });
    }
  },
);

it("PO 与 TranslationPO/Translation 保留键/context/复数规则，坏/空语言表隔离处理", async () => {
  // 1) 文本 PO 写回保留 header/context/plural。
  const po_source =
    'msgid ""\nmsgstr ""\n"Language: en\\n"\n"Plural-Forms: nplurals=2; plural=(n != 1);\\n"\n\nmsgctxt "fruit"\nmsgid "apple"\nmsgid_plural "apples"\nmsgstr[0] "one"\nmsgstr[1] "many"\n';
  const po_handler = await handler_for(
    new Map([
      [
        "project.binary",
        godot_project_fixture(
          new Map([["internationalization/locale/translations", variant_strings(["res://en.po"])]]),
        ),
      ],
      ["en.po", Buffer.from(po_source)],
    ]),
  );
  const po_item = (await po_handler.read_file(Buffer.from(po_source), "en.po")).items[0]!;
  const po_out = Buffer.from(
    await po_handler.render(Buffer.from(po_source), "en.po", [
      { ...po_item, status: "PROCESSED", dst: "一个" },
    ]),
  ).toString();
  expect(
    read_po(po_out)
      .filter((f) => f.kind === "msgstr")
      .map((f) => f.text),
  ).toEqual(["Language: en\nPlural-Forms: nplurals=2; plural=(n != 1);\n", "一个", "many"]);
  expect(po_out).toContain('msgctxt "fruit"\nmsgid "apple"\nmsgid_plural "apples"');

  // 2) 4.3 TranslationPO / 4.6 Translation 写回保留消息键和复数规则。
  for (const engine of ["4.3", "4.6"] as const) {
    const files = create_godot_fixture(engine);
    files.set(
      "project.binary",
      godot_project_fixture(
        new Map([
          ["internationalization/locale/translations", variant_strings(["res://po.translation"])],
        ]),
      ),
    );
    const handler = await handler_for(files);
    const bytes = files.get("po.translation")!;
    const parsed = await handler.read_file(bytes, "po.translation");
    expect(parsed.items.map((i) => i.src).sort()).toEqual(["many", "old", "one"]);
    const one = parsed.items.find((i) => i.src === "one")!;
    const before = read_resource(bytes);
    const after = read_resource(
      Buffer.from(
        await handler.render(bytes, "po.translation", [
          { ...one, status: "PROCESSED", dst: "一个" },
        ]),
      ),
    );
    const orig_vals = before.properties.find((p) => p.name === "messages")!.value.children!;
    const next_vals = after.properties.find((p) => p.name === "messages")!.value.children!;
    for (let i = 0; i < orig_vals.length; i += 2) {
      expect(
        after.body
          .subarray(next_vals[i]!.start, next_vals[i]!.end)
          .equals(before.body.subarray(orig_vals[i]!.start, orig_vals[i]!.end)),
      ).toBe(true);
    }
    expect(after.properties.find((p) => p.name === "plural_rules_override")!.value.value).toEqual(
      before.properties.find((p) => p.name === "plural_rules_override")!.value.value,
    );
  }

  // 3) 损坏或空哈希表语言文件独立隔离，不影响其余成员。
  const orig_trans = read_resource(create_godot_fixture().get("messages.translation")!);
  const empty_props = new Map(
    orig_trans.properties.map((p) => [
      p.name,
      orig_trans.body.subarray(p.value.start, p.value.end),
    ]),
  );
  empty_props.set("hash_table", Buffer.concat([u32(32), u32(0)]));
  for (const kind of ["broken", "empty-hash"] as const) {
    const bad =
      kind === "broken"
        ? Buffer.from("broken")
        : build_resource("OptimizedTranslation", empty_props);
    const files = new Map([
      [
        "project.binary",
        godot_project_fixture(
          new Map([
            [
              "internationalization/locale/translations",
              variant_strings(["res://bad.translation"]),
            ],
          ]),
        ),
      ],
      ["bad.translation", bad],
      ["main.gd", Buffer.from('var text = "Hello world"\n')],
    ]);
    const parsed = await new GameFormat(
      new GameDirectoryOperations(),
      create_godot_adapter(),
      new NativeFs(),
    ).read_from_stream(write_zip(new Map<string, string | Uint8Array>(files)), "game.zip");
    expect(parsed.warnings.map((w) => w.internal_file_path)).toEqual(
      kind === "broken" ? ["bad.translation"] : [],
    );
    expect(parsed.items.map((i) => i.src)).toEqual(["Hello world"]);
    expect(
      Buffer.from(await (await handler_for(files)).render(bad, "bad.translation", [])).equals(bad),
    ).toBe(true);
  }
});

it("两种场景坐标均可导出，拒绝重复坐标、别名冲突、过期原文与 NUL 字符", async () => {
  const files = new Map([
    ["scene.scn", create_godot_fixture().get("scene.scn")!],
    ["nested.scn", godot_nested_scene_fixture()],
  ]);
  const handler = await handler_for(files);
  for (const [file, bytes] of files) {
    const parsed = await handler.read_file(bytes, file);
    const items = parsed.items
      .filter((item) => {
        const loc = read_godot_metadata(item.extra_field).location;
        return (loc.kind === "scene" || loc.kind === "scene_value") && loc.node === 1;
      })
      .map((item) => ({ ...item, status: "PROCESSED" as const, dst: `译文 ${item.src}` }));
    const after = read_scene(read_resource(Buffer.from(await handler.render(bytes, file, items))));
    const strings = [...scene_strings(after.properties[0]!)].map((s) => s.value.value);
    for (const item of items) expect(strings).toContain(item.dst);

    const item = items[0]!;
    for (const invalid of [[item, item], [{ ...item, dst: "a\0b" }], [{ ...item, src: "stale" }]]) {
      await expect(handler.render(bytes, file, invalid)).rejects.toMatchObject({
        code: "file.invalid_structure",
      });
    }
    if (file === "scene.scn") {
      const value = read_scene(read_resource(bytes)).properties[0]!.value;
      await expect(
        handler.render(bytes, file, [
          item,
          {
            ...item,
            extra_field: {
              godot: {
                ...read_godot_metadata(item.extra_field),
                location: { kind: "scene_value", node: 1, property: "text", offset: value.start },
              },
            },
          },
        ]),
      ).rejects.toMatchObject({ code: "file.invalid_structure" });
    }
  }
});
