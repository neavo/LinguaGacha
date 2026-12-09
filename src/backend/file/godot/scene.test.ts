import { expect, it } from "vitest";
import { create_godot_fixture, godot_nested_scene_fixture } from "../../../test/godot-fixture";
import { read_resource } from "./resource";
import { patch_scene, read_scene, scene_strings } from "./scene";

it("共享 Variant 与共享容器多节点写回互不干扰且保留未改原字节", () => {
  const bytes = create_godot_fixture().get("scene.scn")!;
  const before = read_scene(read_resource(bytes));
  expect(patch_scene(before, [])).toBe(bytes);
  const first = before.properties.find((p) => p.path === "Display" && p.property === "text")!;
  const other = before.properties.find((p) => p.path === "Unchanged" && p.property === "text")!;
  expect(first.value.start).toBe(other.value.start);

  const single = read_scene(
    read_resource(
      patch_scene(before, [
        {
          location: { kind: "scene", node: first.node, property: "text" },
          original: "Shared",
          text: "中文🙂",
        },
      ]),
    ),
  );
  expect(
    single.properties.find((p) => p.node === first.node && p.property === "text")!.value.value,
  ).toBe("中文🙂");
  expect(
    single.properties.find((p) => p.node === other.node && p.property === "text")!.value.value,
  ).toBe("Shared");

  // 共享容器的两个节点在同一批次写入不同译文。
  const nested = read_scene(read_resource(godot_nested_scene_fixture()));
  const batch = nested.properties.flatMap((prop) =>
    [...scene_strings(prop)]
      .filter(({ value }) => value.value === "Hello world" || value.value === "Alice")
      .map(({ location, value }) => ({
        location,
        original: value.value,
        text: `${prop.node}：${value.value}`,
      })),
  );
  const patched = read_scene(read_resource(patch_scene(nested, batch.reverse())));
  expect(patched.variants.children).toHaveLength(nested.variants.children!.length + 2);
  for (const prop of patched.properties) {
    const texts = [...scene_strings(prop)].map(({ value }) => value.value);
    expect(texts).toContain(`${prop.node}：Hello world`);
    expect(texts).toContain(`${prop.node}：Alice`);
    expect(texts).toContain("Bob Smith");
  }
});

it("嵌套容器按属性合并修改（含压缩）、保留原值并拒绝重复/过期/非法偏移", () => {
  const translations = new Map([
    ["Hello world", "你好，世界🙂"],
    ["Alice", "爱丽丝"],
    ["Bob Smith", ""],
    ["Named value", "新标识"],
    ["Key child", "人工放行"],
  ]);
  for (const compressed of [false, true]) {
    const before = read_scene(read_resource(godot_nested_scene_fixture(compressed)));
    const prop = before.properties[0]!;
    const strings = [...scene_strings(prop)];
    const changes = strings
      .filter((s) => translations.has(s.value.value))
      .map((s) => ({
        location: s.location,
        original: s.value.value,
        text: translations.get(s.value.value)!,
      }));
    const after = read_scene(read_resource(patch_scene(before, changes)));
    expect(after.doc.compressed).toBe(compressed);
    expect(after.variants.children).toHaveLength(before.variants.children!.length + 1);
    expect(
      [...scene_strings(after.properties[0]!)].map((s) => [s.value.type, s.value.value]),
    ).toEqual(strings.map((s) => [s.value.type, translations.get(s.value.value) ?? s.value.value]));
    const unchanged = after.properties[1]!.value;
    expect(
      after.doc.body
        .subarray(unchanged.start, unchanged.end)
        .equals(before.doc.body.subarray(prop.value.start, prop.value.end)),
    ).toBe(true);
    expect(after.properties[0]!.value.children![3]!.value).toBe(42);

    if (!compressed) {
      expect(() => patch_scene(before, [changes[0]!, changes[0]!])).toThrow(
        "Duplicate scene string",
      );
      expect(() => patch_scene(before, [{ ...changes[0]!, original: "stale" }])).toThrow(
        "Stale scene text",
      );
      for (const offset of [
        before.doc.properties[0]!.value.children![0]!.start,
        before.variants.start,
        prop.value.children![3]!.start,
      ]) {
        expect(() =>
          patch_scene(before, [
            {
              ...changes[0]!,
              location: { kind: "scene_value", node: prop.node, property: prop.property, offset },
            },
          ]),
        ).toThrow("Invalid scene string offset");
      }
    }
  }
});
