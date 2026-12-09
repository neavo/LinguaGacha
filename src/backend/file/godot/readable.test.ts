import { expect, it } from "vitest";
import {
  create_godot_fixture,
  godot_nested_scene_fixture,
  godot_reference_fixture,
} from "../../../test/godot-fixture";
import { write_zip } from "../../../test/zip-fixture";
import { read_game_container } from "../shared/game/format";
import { create_godot_adapter } from "./godot-format";
import { read_godot_metadata } from "./item";
import { read_godot_projections } from "./readable";

type Projection = {
  selected?: boolean;
  nodes?: { path: string; groups: string[] }[];
  connections?: unknown[];
  resources?: { path: string; properties: Record<string, unknown> }[];
  strings?: { location: unknown; text: string; context: string | null }[];
};

async function read_fixture(engine: string, extra: ReadonlyMap<string, Buffer> = new Map()) {
  const files = new Map([...create_godot_fixture(engine), ...extra]);
  files.set("broken.scn", Buffer.from("RSRCbroken"));
  const { members } = read_game_container(
    write_zip(new Map<string, string | Uint8Array>(files)),
    "game.zip",
  );
  const outputs = new Map<string, Buffer>();
  for await (const [name, bytes] of read_godot_projections(members))
    outputs.set(name, Buffer.from(bytes));
  for (const name of members.keys()) expect(outputs.has(name)).toBe(false);
  return {
    files,
    members,
    outputs,
    projection: (name: string) =>
      JSON.parse(outputs.get(name + ".reference.json")!.toString()) as Projection,
  };
}

it.each(["4.3", "4.6"] as const)(
  "%s 投影坐标与适配器条目一致，语言表反查消息键并排除坏成员",
  async (engine) => {
    const { files, members, outputs, projection } = await read_fixture(
      engine,
      new Map([
        ["nested.scn", godot_nested_scene_fixture()],
        ["broken.translation", Buffer.from("RSCCbroken")],
      ]),
    );
    expect(outputs.has("broken.scn.error.reference.json")).toBe(false);
    expect(outputs.has("broken.translation.error.reference.json")).toBe(false);

    const handler = await create_godot_adapter().create_members(members);
    let checked = 0;
    for (const [name, bytes] of files) {
      if (name.startsWith("broken.")) continue;
      for (const item of (await handler.read_file(bytes, name)).items) {
        const { location } = read_godot_metadata(item.extra_field);
        expect(projection(name).strings).toContainEqual(
          expect.objectContaining({ location, text: item.src }),
        );
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);

    const table = projection("messages.translation");
    expect(table.selected).toBe(true);
    expect(table.strings).toContainEqual(
      expect.objectContaining({ text: "Shared message", context: "Shared" }),
    );
    expect(table.strings).toContainEqual(
      expect.objectContaining({ text: "Translated message", context: null }),
    );
    const other = projection("po.translation");
    expect(other.selected).toBe(false);
    expect(other.strings!.map(({ text, context }) => [text, context])).toEqual([
      ["old", "key"],
      ["one", "apple"],
      ["many", "apple"],
    ]);
    const with_po = await read_fixture(
      engine,
      new Map([["extra.po", Buffer.from('msgid "KEY"\nmsgstr "x"\n')]]),
    );
    expect(with_po.projection("messages.translation").strings).toContainEqual(
      expect.objectContaining({ text: "Translated message", context: "KEY" }),
    );
  },
);

it("场景投影包含节点路径/分组/信号连接，内部资源引用指向 resources 下标", async () => {
  const { projection } = await read_fixture(
    "4.6",
    new Map([["refs.res", godot_reference_fixture(true)]]),
  );
  const scene = projection("scene.scn");
  expect(scene.nodes!.map((n) => n.path)).toEqual([".", "Display", "Unchanged", "Display/Inner"]);
  expect(scene.nodes![3]!.groups).toEqual(["ui"]);
  expect(scene.connections).toEqual([
    { from: "Display/Inner", signal: "pressed", to: ".", method: "_on_pressed" },
  ]);
  expect(scene.strings).toContainEqual(expect.objectContaining({ context: "Display:text" }));

  const resources = projection("refs.res").resources!;
  expect(resources[1]!.properties.target).toEqual({ $sub_resource: 0 });
  expect(resources[0]!.properties.text).toBe("Target");
});
