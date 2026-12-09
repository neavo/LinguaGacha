import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { create_epub_fixture, read_epub_entry_text } from "../../../test/epub-fixture";
import { create_item } from "../../../domain/item";
import { EPUBFormat } from "./epub-format";

describe("EPUBFormat", () => {
  it("缺失原资产时拒绝导出，长文件名正常写出单语与双语产物", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-epub-format-"));
    const format = new EPUBFormat({ target_language: "ZH" });

    await expect(
      format.write_to_path(
        [create_item({ file_type: "EPUB", file_path: "book.epub", src: "原文", dst: "译文" })],
        { translated_path: temp.path, bilingual_path: path.join(temp.path, "bilingual") },
        () => null,
      ),
    ).rejects.toMatchObject({ code: "file.not_found", public_details: { file: "book.epub" } });
    expect(fs.readdirSync(temp.path)).toEqual([]);

    const file_name =
      "Stalingradas tragedija prie Volgos -- Joachim Wieder -- Anna Archive sample.epub";
    const epub_asset = await create_epub_fixture("章节");
    const [parsed] = await format.read_from_stream(epub_asset, file_name);
    const paths = {
      translated_path: path.join(temp.path, "translated"),
      bilingual_path: path.join(temp.path, "bilingual"),
    };
    await format.write_to_path(
      [create_item({ ...parsed!, dst: "译文", status: "PROCESSED" })],
      paths,
      (file_path) => (file_path === file_name ? epub_asset : null),
    );

    const translated = await read_epub_entry_text(
      fs.readFileSync(path.join(paths.translated_path, file_name)),
    );
    const bilingual = await read_epub_entry_text(
      fs.readFileSync(path.join(paths.bilingual_path, file_name)),
    );
    expect(translated).toContain("译文");
    expect(translated).not.toContain("章节");
    expect(bilingual).toContain("译文");
    expect(bilingual).toContain("章节");
  });
});
