import { expect, it } from "vitest";
import {
  build_resource,
  create_godot_fixture,
  godot_project_fixture,
} from "../../../test/godot-fixture";
import { read_project } from "./project";
import { read_resource, resource_string } from "./resource";
import {
  patch_translation,
  patch_translation_fallback,
  plan_translation_locale,
  read_translation,
  translation_slot,
} from "./translation";
import { variant_string, variant_strings } from "./variant";

it("优化表保留哈希身份、按槽位查改并拒绝过期原文", () => {
  const bytes = create_godot_fixture().get("messages.translation")!;
  const before = read_translation(read_resource(bytes));
  expect(patch_translation(before, new Map())).toBe(bytes);
  expect(() =>
    patch_translation(
      before,
      new Map([[before.slots[0]!.index, { original: "stale", text: "译文" }]]),
    ),
  ).toThrow();
  expect(before.slots.find((s) => s.index === translation_slot(before)("KEY"))!.text).toBe(
    "Translated message",
  );
  expect(translation_slot(before)("missing")).toBeUndefined();

  const target = before.slots.find((s) => s.text === "Translated message")!;
  const after = read_translation(
    read_resource(
      patch_translation(
        before,
        new Map([[target.index, { original: target.text, text: "翻译后的消息" }]]),
      ),
    ),
  );
  expect(after.hash.value).toEqual(before.hash.value);
  expect(after.slots.map((s) => [s.bucket, s.seed, s.key])).toEqual(
    before.slots.map((s) => [s.bucket, s.seed, s.key]),
  );
  expect(after.slots.find((s) => s.index === target.index)!.text).toBe("翻译后的消息");
  expect(after.slots.find((s) => s.index !== target.index)!.text).toBe(
    before.slots.find((s) => s.index !== target.index)!.text,
  );
});

it("locale 规划与 fallback 改写覆盖既有/首表/无表与 PO 单行 header，保留无关设置原字节", () => {
  const bytes = create_godot_fixture().get("messages.translation")!;
  const doc = read_resource(bytes);
  const props = new Map(
    doc.properties.map((p) => [p.name, doc.body.subarray(p.value.start, p.value.end)]),
  );
  props.set("locale", resource_string("ja"));
  const japanese = build_resource("OptimizedTranslation", props);

  for (const kind of ["existing", "first", "none"] as const) {
    const fallback = kind === "existing" ? "en" : "fr";
    const original = godot_project_fixture(
      new Map([
        ["internationalization/locale/fallback", variant_string(fallback)],
        [
          "internationalization/locale/translations",
          variant_strings(kind === "none" ? [] : ["res://ja.translation", "res://en.translation"]),
        ],
        ["unrelated", variant_string("keep")],
      ]),
    );
    const plan = plan_translation_locale(
      new Map([
        ["project.binary", original],
        ["ja.translation", japanese],
        ["en.translation", bytes],
      ]),
    );
    expect(plan.locale).toBe(kind === "existing" ? "en" : kind === "first" ? "ja" : null);
    expect([...plan.tables]).toEqual(
      kind === "existing" ? ["en.translation"] : kind === "first" ? ["ja.translation"] : [],
    );

    const settings = read_project(patch_translation_fallback(original, plan));
    expect(
      settings.find((s) => s.name === "internationalization/locale/fallback")!.value.value,
    ).toBe(kind === "first" ? "ja" : fallback);
    expect(
      settings
        .find((s) => s.name === "unrelated")!
        .bytes.equals(read_project(original).find((s) => s.name === "unrelated")!.bytes),
    ).toBe(true);
  }

  const po_project = godot_project_fixture(
    new Map([["internationalization/locale/translations", variant_strings(["res://ja.po"])]]),
  );
  const po = Buffer.from('msgid ""\nmsgstr "Language: ja\\n"\n\nmsgid "apple"\nmsgstr "一つ"\n');
  expect(
    plan_translation_locale(
      new Map([
        ["project.binary", po_project],
        ["ja.po", po],
      ]),
    ).locale,
  ).toBe("ja");
});
