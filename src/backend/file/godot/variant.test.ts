import { expect, it } from "vitest";
import { Reader, string, u32 } from "./binary";
import { MARSHAL_VARIANT_TYPES, read_variant, variant_string, variant_strings } from "./variant";

it("Marshal 字符串/容器/数学类型按字节对齐与 64 位浮点标志读取，拒绝截断", () => {
  for (const text of ["a", "ab", "abc", "abcd", "中文🙂"]) {
    const bytes = variant_string(text);
    const reader = new Reader(bytes);
    expect(read_variant(reader).value).toBe(text);
    expect(reader.at).toBe(bytes.length);
  }
  expect(
    read_variant(new Reader(variant_strings(["one", "中文🙂"]))).children!.map((v) => v.value),
  ).toEqual(["one", "中文🙂"]);
  const dict = Buffer.concat([u32(27), u32(1), variant_string("key"), variant_string("value")]);
  expect(read_variant(new Reader(dict)).children!.map((v) => v.value)).toEqual(["key", "value"]);
  expect(() =>
    read_variant(new Reader(Buffer.concat([u32(4), u32(100), string("short")]))),
  ).toThrow();

  const reals = {
    VECTOR2: 2,
    RECT2: 4,
    VECTOR3: 3,
    TRANSFORM2D: 6,
    VECTOR4: 4,
    PLANE: 4,
    QUATERNION: 4,
    AABB: 6,
    BASIS: 9,
    TRANSFORM3D: 12,
    PROJECTION: 16,
  };
  const ints = { VECTOR2I: 2, RECT2I: 4, VECTOR3I: 3, VECTOR4I: 4 };
  const cases: [string, number, number][] = [
    ...Object.entries(reals).flatMap(([k, n]): [string, number, number][] => [
      [k, 0, n * 4],
      [k, 0x10000, n * 8],
    ]),
    ...Object.entries(ints).map(([k, n]): [string, number, number] => [k, 0, n * 4]),
  ];
  for (const [name, flag, size] of cases) {
    const reader = new Reader(
      Buffer.concat([
        u32(MARSHAL_VARIANT_TYPES.indexOf(name) | flag),
        Buffer.alloc(size),
        variant_string("next"),
      ]),
    );
    read_variant(reader);
    expect(read_variant(reader).value, name).toBe("next");
  }
});
