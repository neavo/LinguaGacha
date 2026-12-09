import { randomBytes } from "node:crypto";
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { expect, it } from "vitest";
import { create_godot_fixture, godot_reference_fixture } from "../../../test/godot-fixture";
import { string, u32, u64 } from "./binary";
import {
  decode_resource,
  encode_resource,
  patch_resource,
  read_resource,
  read_resource_type,
  resource_string,
} from "./resource";

it("资源改写修正后续子资源偏移、保留内部引用与未修改属性，拒绝重叠区间与越界引用", () => {
  const bodies = ["first", "second"].map((text) =>
    Buffer.concat([string("Resource", true), u32(1), u32(0), resource_string(text)]),
  );
  const header = Buffer.concat([
    u32(0),
    u32(0),
    u32(4),
    u32(0),
    u32(3),
    string("Resource", true),
    u64(0),
    u32(0),
    Buffer.alloc(8, 255),
    Buffer.alloc(44),
    u32(1),
    string("text", true),
    u32(0),
    u32(2),
  ]);
  const names = [string("local://1", true), string("local://2", true)];

  for (const compressed of [false, true]) {
    const first =
      header.length + names.reduce((n, b) => n + b.length + 8, 0) + (compressed ? 0 : 4);
    const bytes = encode_resource(
      Buffer.concat([
        header,
        names[0]!,
        u64(first),
        names[1]!,
        u64(first + bodies[0]!.length),
        ...bodies,
        Buffer.from("RSRC"),
      ]),
      compressed,
    );
    const before = read_resource(bytes);
    expect(patch_resource(before, [])).toBe(bytes);
    const target = before.properties[0]!.value;
    const replacement = resource_string("更长的第一个资源🙂");
    const after = read_resource(
      patch_resource(before, [{ start: target.start, end: target.end, bytes: replacement }]),
    );
    expect(after.internal[1]!.offset).toBe(
      before.internal[1]!.offset + replacement.length - (target.end - target.start),
    );
    expect(after.properties.map((p) => p.value.value)).toEqual(["更长的第一个资源🙂", "second"]);
    expect(() =>
      patch_resource(before, [
        { start: target.start, end: target.end, bytes: Buffer.alloc(0) },
        { start: target.start + 1, end: target.end, bytes: Buffer.alloc(0) },
      ]),
    ).toThrow();
  }

  // 资源版本 3~6 内部引用归一与非法引用拒绝。
  for (const version of [3, 4, 5, 6]) {
    for (const named of [false, true]) {
      const bytes = godot_reference_fixture(named, version);
      const doc = read_resource(bytes);
      expect(doc.properties[1]!.value.ref).toEqual({ internal: 0 });
      expect(doc.internal[0]!.path).toBe(named ? "local://Resource_target" : "local://42");
      const target = doc.properties[0]!.value;
      const patched = read_resource(
        patch_resource(doc, [
          { start: target.start, end: target.end, bytes: resource_string("更长的目标") },
        ]),
      );
      expect(patched.properties[1]!.value.ref).toEqual({ internal: 0 });
      const invalid = Buffer.from(bytes);
      invalid.writeUInt32LE(999, doc.origin + doc.properties[1]!.value.start + 8);
      expect(() => read_resource(invalid)).toThrow("Invalid internal resource reference");
    }
  }
});

it("RSCC 全部压缩模式有界解压，顶层类型仅读前缀即可识别", () => {
  const body = Buffer.from("0123456789abcdef");
  for (const mode of [0, 1, 2, 3, 4]) {
    const compressed =
      mode === 0
        ? Buffer.concat([Buffer.from([body.length - 1]), body])
        : [deflateSync, zstdCompressSync, gzipSync, brotliCompressSync][mode - 1]!(body);
    const bytes = Buffer.concat([
      Buffer.from("RSCC"),
      u32(mode),
      u32(64),
      u32(body.length),
      u32(compressed.length),
      compressed,
      Buffer.from("RSCC"),
    ]);
    expect(decode_resource(bytes).body.equals(body)).toBe(true);
    const invalid = Buffer.from(bytes);
    invalid.writeUInt32LE(body.length + 1, 12);
    expect(() => decode_resource(invalid)).toThrow();
  }

  const large_body = Buffer.concat([
    decode_resource(create_godot_fixture().get("scene.scn")!).body,
    randomBytes(300_000),
  ]);
  for (const compressed of [false, true]) {
    const bytes = encode_resource(large_body, compressed);
    const requested: number[] = [];
    const type = read_resource_type((len) => {
      requested.push(len);
      return bytes.subarray(0, len);
    });
    expect(type).toBe("PackedScene");
    expect(Math.max(...requested)).toBeLessThan(bytes.length / 2);
  }
});
