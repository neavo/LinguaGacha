import { expect, it } from "vitest";
import { build_resource, godot_project_fixture } from "../../../test/godot-fixture";
import { u32 } from "./binary";
import {
  build_font_data,
  enable_system_fallback,
  godot_font_outputs,
  is_godot_font_file,
  remap_font_import,
} from "./font";
import { read_resource } from "./resource";

const OVERRIDE = '[gui]\ntheme/custom_font="res://lg_font.fontdata"\n';
const MAPPING = '[remap]\ntype="FontFile"\npath="res://old.fontdata"\n';
const DISABLED = new Map([
  ["application/config/disable_project_settings_override", Buffer.concat([u32(1), u32(1)])],
]);

it("字体输出维护 override.cfg、尊重禁用覆盖并准确筛选字体候选文件", () => {
  const outputs = (fonts: Record<string, string>, settings = new Map<string, Buffer>()) =>
    godot_font_outputs(
      new Map([["project.binary", godot_project_fixture(settings)]]),
      new Map(Object.entries(fonts).map(([k, v]) => [k, Buffer.from(v)])),
      Buffer.from("font"),
    );
  const read = (map: Map<string, Uint8Array>, name: string) =>
    Buffer.from(map.get(name)!).toString();

  const original = '[gui/theme]\ncustom_font="res://original.fontdata"';
  const first = outputs({ "a.ttf.import": MAPPING, "override.cfg": original });
  expect([...first.keys()].sort()).toEqual(["a.ttf.import", "lg_font.fontdata", "override.cfg"]);
  expect(read(first, "a.ttf.import")).toBe(
    MAPPING.replace("res://old.fontdata", "res://lg_font.fontdata"),
  );
  expect(read(first, "override.cfg")).toBe(original + "\n" + OVERRIDE);
  expect(read(outputs({ "override.cfg": read(first, "override.cfg") }), "override.cfg")).toBe(
    read(first, "override.cfg"),
  );
  expect(read(outputs({}), "override.cfg")).toBe(OVERRIDE);

  expect(
    [...outputs({ "a.ttf.import": MAPPING, "override.cfg": "x" }, DISABLED).keys()].sort(),
  ).toEqual(["a.ttf.import", "lg_font.fontdata"]);
  expect(() => outputs({}, DISABLED)).toThrow("No font files found");
  expect(() => outputs({ "override.cfg": "x" }, DISABLED)).toThrow("No font files found");

  const of = (v: string) => () => Buffer.from(v);
  expect(is_godot_font_file("a.ttf.import", of(MAPPING))).toBe(true);
  expect(is_godot_font_file("Override.cfg", of("[gui]\n"))).toBe(true);
  expect(is_godot_font_file("override.cfg", of(OVERRIDE))).toBe(false);
  expect(is_godot_font_file("override.cfg", of("[application]\n" + OVERRIDE))).toBe(true);
  expect(is_godot_font_file("sub/override.cfg", of("[gui]\n"))).toBe(false);
});

it("FontFile 构建、系统回退开关与 .import 重映射保持幂等且保留 CRLF/UID", () => {
  const font_bytes = Buffer.alloc(7, 123);
  const built = read_resource(build_font_data(font_bytes));
  expect(built.type).toBe("FontFile");
  expect(built.properties).toMatchObject([
    { name: "data", value: { type: 31, value: font_bytes } },
  ]);

  for (const type of ["FontFile", "SystemFont"]) {
    const raw = build_resource(
      type,
      new Map([["allow_system_fallback", Buffer.concat([u32(2), u32(0)])]]),
    );
    const next = enable_system_fallback(raw);
    expect(next.length).toBe(raw.length);
    expect(read_resource(next).properties[0]!.value.value).toBe(true);
    expect(enable_system_fallback(next)).toBe(next);
    const empty = build_resource(type, new Map());
    expect(enable_system_fallback(empty)).toBe(empty);
  }

  const crlf =
    '[remap]\r\nimporter="font_data_dynamic"\r\ntype="FontFile"\r\nuid="uid://test"\r\npath="res://old.fontdata"\r\n[deps]\r\npath="keep"\r\n';
  const remapped = remap_font_import(crlf)!;
  expect(remapped).toBe(crlf.replace('path="res://old.fontdata"', 'path="res://lg_font.fontdata"'));
  expect(remap_font_import(remapped)).toBe(remapped);
  expect(remap_font_import(crlf.replace('type="FontFile"', 'type="Texture2D"'))).toBeNull();
  expect(() => remap_font_import('[remap]\ntype="FontFile"')).toThrow("no remap path");
});
