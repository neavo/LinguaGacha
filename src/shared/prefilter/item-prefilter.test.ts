import { describe, expect, it } from "vitest";
import { read_item_translation_candidates } from "./item-prefilter";

const skipped = (src: string) => read_item_translation_candidates({ src }).length === 0;

describe("item-prefilter", () => {
  it("区分正文/姓名候选边界，RPG Maker 豁免元数据外观规则但保留资源检查", () => {
    expect(
      read_item_translation_candidates({ src: "……", name_src: "data:image/png;base64,AAAA" }),
    ).toEqual([]);
    expect(read_item_translation_candidates({ src: "EV12", name_src: "Alice image.png" })).toEqual([
      { field: "name_src", text: "Alice image.png" },
    ]);
    for (const file_type of ["RPGMAKER_MV_MZ", "RPGMAKER_RGSS"]) {
      expect(read_item_translation_candidates({ src: "EV001", file_type })).toEqual([
        { field: "src", text: "EV001" },
      ]);
      expect(read_item_translation_candidates({ src: "voice.ogg", file_type })).toEqual([]);
    }
    expect(read_item_translation_candidates({ src: "EV001", file_type: "TXT" })).toEqual([]);
  });

  it("纯空白/数字标点/附属字符/资源路径/URI/EV 编号与全跳过多行会被过滤，正文不受误杀", () => {
    for (const src of [
      "",
      "\t\n　",
      "123, 456.",
      "・･ー",
      "  MAPDATA/MAP001  ",
      "  MUSIC.MP3  ",
      "https://example.com/guide?id=1",
      "data:image/png;base64,AAAA",
      "EV001",
      "123!!!\nvoice.ogg",
    ]) {
      expect(skipped(src), src).toBe(true);
    }
    for (const src of [
      "你好！！",
      "カーテン",
      "请查看 https://example.com/guide",
      "123!!!\nplain text",
      "EV001abc",
      "file.mp3 is good",
      "go to MapData/map",
    ]) {
      expect(skipped(src), src).toBe(false);
    }
  });
});
