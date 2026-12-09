import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { write_zip, read_zip_fixture, zip_text } from "../../../test/zip-fixture";

import { create_epub_fixture, read_epub_entry_text } from "../../../test/epub-fixture";
import { type Item, create_item } from "../../../domain/item";
import { read_json_string } from "../../../domain/json";
import { EpubAst, read_epub_extra } from "./epub-ast";
import { distribute_text_to_slots, EpubWriter } from "./epub-writer";

const CONTAINER_XML = `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
const create_writer = (target_language = "ZH") => new EpubWriter({ target_language });
const create_custom_epub = (files: Record<string, string | Uint8Array>) =>
  write_zip(
    new Map<string, string | Uint8Array>([
      ["META-INF/container.xml", CONTAINER_XML],
      ...Object.entries(files),
    ]),
  );
const make_legacy_item = (src: string, dst: string): Item =>
  create_item({
    src,
    dst,
    row: 0,
    file_type: "EPUB",
    file_path: "book.epub",
    tag: "OPS/chapter.xhtml",
    status: "PROCESSED",
  });

async function build_text(
  writer: EpubWriter,
  asset: Buffer,
  items: Item[],
  out: string,
  bilingual: boolean,
  entry?: string,
): Promise<string> {
  await writer.build_epub(asset, items, out, bilingual);
  return read_epub_entry_text(fs.readFileSync(out), entry);
}

async function create_translated_item(
  epub_asset: Buffer,
  dst: string,
  src?: string,
): Promise<Item> {
  const items = await new EpubAst().read_from_stream(epub_asset, "book.epub");
  const item = src === undefined ? items[0] : items.find((c) => c.src === src);
  if (!item) throw new Error(`missing item: ${src ?? "first"}`);
  return create_item({ ...item, dst, status: "PROCESSED" });
}

const layout_epub = () =>
  create_custom_epub({
    "OPS/package.opf": `<?xml version="1.0" encoding="UTF-8"?><package version="3.0" xmlns="http://www.idpf.org/2007/opf"><metadata/><manifest><item id="style" href="style.css" media-type="text/css"/><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine page-progression-direction="rtl"><itemref idref="chapter"/></spine></package>`,
    "OPS/style.css": ".vrtl { writing-mode: vertical-rl; color: red; }",
    "OPS/chapter.xhtml": `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p class="vrtl keep" style="writing-mode: vertical-rl; color: red;">章节</p></body></html>`,
  });

const nbsp_epub = () =>
  create_custom_epub({
    "OPS/package.opf": `<package version="3.0" xmlns="http://www.idpf.org/2007/opf"><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>`,
    "OPS/chapter.xhtml": `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>\u00a0</p><p>章节</p></body></html>`,
  });

describe("EpubWriter", () => {
  it("槽位分配与 AST 基础写回：双语、补充平面、NBSP、普通 HTML 及空译文/未完成策略", async () => {
    expect(distribute_text_to_slots("甲", 3)).toEqual(["甲", "", ""]);
    expect(distribute_text_to_slots("甲\n乙", 2)).toEqual(["甲", "乙"]);
    expect(distribute_text_to_slots("甲\n乙\n丙", 2)).toEqual(["甲", "乙\n丙"]);

    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-epub-writer-"));
    const writer = create_writer();
    const out = path.join(temp.path, "out.epub");
    const asset = await create_epub_fixture("章节");
    const item = await create_translated_item(asset, "译文😀𠀀");
    expect(await build_text(writer, asset, [item], out, false)).toContain("译文😀𠀀");
    const bi = await build_text(writer, asset, [item], out, true);
    expect(bi).toContain("章节");
    expect(bi).toContain("译文😀𠀀");

    const empty = await create_translated_item(asset, "");
    expect(await build_text(writer, asset, [empty], out, false)).not.toContain("章节");
    expect(await build_text(writer, asset, [empty], out, true)).toContain("章节");
    empty.dst = "暂存译文";
    empty.status = "NONE";
    expect(await build_text(writer, asset, [empty], out, false)).toContain("章节");

    const nbsp = nbsp_epub();
    const nbsp_text = await build_text(
      writer,
      nbsp,
      [await create_translated_item(nbsp, "译文", "章节")],
      out,
      false,
    );
    expect(nbsp_text).not.toContain("&nbsp;");
    expect(nbsp_text).toMatch(/&#x?a0;|&#160;|\u00a0/iu);
    expect(() => new EpubAst().parse_xml_document(nbsp_text)).not.toThrow();

    const plain = create_custom_epub({
      "OPS/package.opf": `<package version="3.0"><manifest><item id="c" href="chapter.html" media-type="text/html"/></manifest><spine><itemref idref="c"/></spine></package>`,
      "OPS/chapter.html": "<html><body><p>章节</p></body></html>",
    });
    const plain_text = await build_text(
      writer,
      plain,
      [await create_translated_item(plain, "译文", "章节")],
      out,
      false,
      "OPS/chapter.html",
    );
    expect(plain_text).toContain("译文");
    expect(plain_text).not.toMatch(/^<\?xml/iu);
  });

  it("legacy 回退写回（双语 ruby、NBSP、美元字面量）与旧 slot_per_line 槽位写回", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-epub-legacy-"));
    const writer = create_writer();
    const ast = new EpubAst();
    const out = path.join(temp.path, "out.epub");
    const legacy_item = make_legacy_item("章节", "译文");
    expect(writer.has_epub_ast_metadata(legacy_item)).toBe(false);

    const ruby_text = await build_text(
      writer,
      await create_epub_fixture("　<ruby>章<rt>しょう</rt></ruby>节"),
      [legacy_item],
      out,
      true,
    );
    const [orig, trans] = ast.find_descendants(ast.parse_xml_document(ruby_text), "p");
    expect(ast.find_descendants(orig!, "ruby")).toHaveLength(1);
    expect(ast.build_canonical_block_text(trans!)).toBe("译文");
    expect(ast.flatten_elements(trans!).map((n) => n.name)).toEqual(["p"]);

    const nbsp_text = await build_text(writer, nbsp_epub(), [legacy_item], out, false);
    expect(nbsp_text).not.toContain("&nbsp;");
    expect(nbsp_text).toMatch(/&#x?a0;|&#160;|\u00a0/iu);
    expect(() => ast.parse_xml_document(nbsp_text)).not.toThrow();

    const dollar = await build_text(
      writer,
      await create_epub_fixture("章节"),
      [make_legacy_item("章节", "译文$& $1 $$")],
      out,
      false,
    );
    expect(dollar).toContain("译文$&amp; $1 $$");
    expect(dollar).not.toContain("译文章节");

    const slot_asset = await create_epub_fixture("<ruby>漢<rt>かん</rt></ruby>字");
    for (const dst of ["汉\n字", "漢\n字"]) {
      const slot = create_item({
        src: "漢\n字",
        dst,
        status: "PROCESSED",
        file_type: "EPUB",
        file_path: "book.epub",
        tag: "OPS/chapter.xhtml",
        extra_field: {
          epub: {
            mode: "slot_per_line",
            doc_path: "OPS/chapter.xhtml",
            block_path: "/html[1]/body[1]/p[1]",
            parts: [
              { slot: "text", path: "/html[1]/body[1]/p[1]/ruby[1]" },
              { slot: "tail", path: "/html[1]/body[1]/p[1]/ruby[1]" },
            ],
            src_digest: ast.sha1_hex_with_null_separator(["漢", "字"]),
          },
        },
      });
      const text = await build_text(writer, slot_asset, [slot], out, true);
      expect(text).toContain(`<ruby>${dst.split("\n")[0]}<rt>かん</rt></ruby>字`);
      expect(ast.find_descendants(ast.parse_xhtml_or_html(Buffer.from(text)), "p")).toHaveLength(
        dst === slot.src ? 1 : 2,
      );
    }
  });

  it("block_text 解除注音、空白归一口径与各模式双语同文去重", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-epub-ruby-"));
    const writer = create_writer();
    const ast = new EpubAst();
    const out = path.join(temp.path, "out.epub");
    const translation = "这是一段比原底字更长的译文，后半段也需要完整写入普通正文。";

    for (const prefix of ["　", "前文"]) {
      const asset = await create_epub_fixture(
        `${prefix}<ruby>女男爵<rt>バロネス</rt></ruby>ということだが……`,
      );
      const item = await create_translated_item(asset, translation);
      const t_text = await build_text(writer, asset, [item], out, false);
      const b_text = await build_text(writer, asset, [item], out, true);
      expect(t_text.split(translation)).toHaveLength(2);
      expect(b_text.split(translation)).toHaveLength(2);
      const [t_block] = ast.find_descendants(ast.parse_xml_document(t_text), "p");
      const [orig_block, b_block] = ast.find_descendants(ast.parse_xml_document(b_text), "p");
      for (const block of [t_block!, b_block!]) {
        expect(ast.build_canonical_block_text(block)).toBe(translation);
        expect(ast.flatten_elements(block).map((n) => ast.local_name(n.name))).toEqual(["p"]);
      }
      expect(ast.read_text_slot(ast.find_descendants(orig_block!, "rt")[0]!)).toBe("バロネス");
    }

    const space_asset = await create_epub_fixture("<ruby>A <rt>x</rt></ruby> B");
    expect(
      await build_text(
        writer,
        space_asset,
        [await create_translated_item(space_asset, "译文")],
        out,
        false,
      ),
    ).toContain("译文");

    for (const mode of ["block_text", "text_run", "legacy"] as const) {
      const zip = read_zip_fixture(await create_epub_fixture("正文"));
      const content =
        mode === "block_text"
          ? '<ruby class="italic">同文<rt>どうぶん</rt></ruby>'
          : '<span class="italic">同文</span>';
      zip.set(
        "OPS/chapter.xhtml",
        `<html><body>${mode === "text_run" ? content : `<p>${content}</p>`}</body></html>`,
      );
      const asset = write_zip(zip);
      const items = await ast.read_from_stream(asset, "book.epub");
      const item = items[0]!;
      if (mode === "legacy") item.extra_field = null;
      else expect(read_epub_extra(item)?.["mode"]).toBe(mode);
      item.dst = item.src;
      item.status = "PROCESSED";
      const text = await build_text(writer, asset, items, out, true);
      expect(text).toContain(content);
      expect(text.match(/同文/gu)).toHaveLength(1);
    }
  });

  it("含命名空间 ruby 的块在未译、有译文与空译文写回时保留锚点、链接、图片与 code", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-epub-anchors-"));
    const asset = await create_epub_fixture(
      `<x:ruby xmlns:x="http://www.w3.org/1999/xhtml" id="anchor" class="reading" style="color:red" data-note="keep"><x:rb name="base">原</x:rb><x:rp id="open">（</x:rp><x:rt id="reading"><span name="note">yuan</span></x:rt><x:rp>）</x:rp><x:rtc name="group"><x:rt>extra</x:rt></x:rtc><img src="inside.png"/></x:ruby><a href="#anchor">链接</a><img src="after.png"/><ruby><rb>文</rb></ruby><code><ruby>code<rt>skip</rt></ruby></code>`,
    );
    const ast = new EpubAst();
    const out = path.join(dir.path, "x.epub");
    for (const dst of [undefined, "译文", ""]) {
      const items = await ast.read_from_stream(asset, "book.epub");
      if (dst !== undefined) {
        items[0]!.dst = dst;
        items[0]!.status = "PROCESSED";
      }
      const text = await build_text(create_writer(), asset, items, out, false);
      const block = ast.find_descendants(ast.parse_xml_document(text), "p")[0]!;
      const elements = ast.flatten_elements(block);
      const container = elements.find((n) => n.attribs["id"] === "anchor");
      expect(container?.attribs).toMatchObject({
        id: "anchor",
        class: "reading",
        style: "color:red",
        "data-note": "keep",
      });
      expect(elements.filter((n) => ["a", "img"].includes(n.name)).map((n) => n.attribs)).toEqual([
        { src: "inside.png" },
        { href: "#anchor" },
        { src: "after.png" },
      ]);
      expect(text).toContain("<ruby>code<rt>skip</rt></ruby>");
      if (dst === undefined) expect(text).toContain('<x:rt id="reading">');
      else {
        expect(ast.build_canonical_block_text(block)).toBe(dst);
        expect(container?.name).toBe("span");
        for (const id of ["base", "open", "reading", "note", "group"]) {
          const anchor = elements.find((n) => n.attribs["id"] === id || n.attribs["name"] === id);
          expect(anchor).toMatchObject({ name: "span" });
          if (id !== "base") expect(anchor!.children).toEqual([]);
        }
        expect(
          elements
            .filter((n) => ["ruby", "rb", "rt", "rp", "rtc"].includes(ast.local_name(n.name)))
            .map((n) => n.name),
        ).toEqual(["ruby", "rt"]);
      }
    }
  });

  it("排版策略：JA/ZH-HANT 保留直排右翻页（含 AST），ZH/ZH_HANT 清洗方向与竖排", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-epub-layout-"));
    const asset = layout_epub();
    const out = path.join(temp.path, "book.epub");
    for (const [lang, keep, use_ast] of [
      ["JA", true, false],
      ["ZH-HANT", true, false],
      [" zh-hant ", true, false],
      ["ZH-HANT", true, true],
      ["ZH", false, false],
      ["ZH_HANT", false, false],
    ] as const) {
      const item = use_ast
        ? await create_translated_item(asset, "译文")
        : make_legacy_item("章节", "译文");
      await create_writer(lang).build_epub(asset, [item], out, false);
      const written = fs.readFileSync(out);
      expect(
        (await read_epub_entry_text(written, "OPS/package.opf")).includes(
          'page-progression-direction="rtl"',
        ),
      ).toBe(keep);
      expect(
        (await read_epub_entry_text(written, "OPS/style.css")).includes(
          "writing-mode: vertical-rl",
        ),
      ).toBe(keep);
      const xhtml = await read_epub_entry_text(written);
      expect(xhtml.includes("writing-mode: vertical-rl")).toBe(keep);
      expect(xhtml).toContain(keep ? 'class="vrtl keep"' : 'class="keep"');
    }
  });

  it("manifest 编码 href 读写回原文件名、OPF 书名同步与目录链接/空标签保护", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "epub-meta-"));
    const ast = new EpubAst();
    const writer = create_writer();
    const out = path.join(temp.path, "book.epub");
    for (const [href, file_name] of [
      ["chapter%20%28one%29.xhtml", "chapter (one).xhtml"],
      ["China%E2%80%99s.xhtml", "China’s.xhtml"],
      ["literal%2520.xhtml", "literal%20.xhtml"],
      ["100%.xhtml", "100%.xhtml"],
      ["one+two.xhtml", "one+two.xhtml"],
    ]) {
      const zip = read_zip_fixture(await create_epub_fixture("正文"));
      zip.set(`OPS/${file_name}`, zip_text(zip, "OPS/chapter.xhtml"));
      zip.delete("OPS/chapter.xhtml");
      zip.set(
        "OPS/package.opf",
        zip_text(zip, "OPS/package.opf").replace('href="chapter.xhtml"', `href="${href}"`),
      );
      const bytes = write_zip(zip);
      const items = await ast.read_from_stream(bytes, "book.epub");
      expect(items[0]).toMatchObject({ src: "正文", tag: `OPS/${file_name}` });
      expect(read_epub_extra(items[0]!)).toMatchObject({ doc_path: `OPS/${file_name}` });
      items[0]!.dst = "译文";
      items[0]!.status = "PROCESSED";
      for (const bilingual of [false, true]) {
        await writer.build_epub(bytes, items, out, bilingual);
        const output = read_zip_fixture(fs.readFileSync(out));
        expect(zip_text(output, `OPS/${file_name}`)).toContain("译文");
        expect(zip_text(output, `OPS/${file_name}`).includes("正文")).toBe(bilingual);
        expect(zip_text(output, "OPS/package.opf")).toContain(`href="${href}"`);
        expect([...output.keys()].sort()).toEqual([...zip.keys()].sort());
      }
    }

    const title_zip = read_zip_fixture(await create_epub_fixture("正文"));
    title_zip.set(
      "OPS/package.opf",
      zip_text(title_zip, "OPS/package.opf").replace(
        "<metadata/>",
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Book</dc:title></metadata>',
      ),
    );
    title_zip.set(
      "OPS/chapter.xhtml",
      zip_text(title_zip, "OPS/chapter.xhtml").replace(
        "<body>",
        "<head><title>Book</title></head><body>",
      ),
    );
    const title_asset = write_zip(title_zip);
    const title_items = await ast.read_from_stream(title_asset, "book.epub");
    const title = title_items.find((i) => read_epub_extra(i)?.["is_opf_metadata"] === true)!;
    title.status = "PROCESSED";
    for (const [dst, expected] of [
      ["新书名", "新书名"],
      ["", "Book"],
    ] as const) {
      title.dst = dst;
      await writer.build_epub(title_asset, title_items, out, false);
      const written = fs.readFileSync(out);
      expect(await read_epub_entry_text(written)).toContain(`<title>${expected}</title>`);
      expect(await read_epub_entry_text(written, "OPS/package.opf")).toContain(expected);
    }

    const nav_asset = create_custom_epub({
      "OPS/package.opf": `<package version="3.0"><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>`,
      "OPS/nav.xhtml": `<html><body><nav epub:type="toc"><ol><li><a href="chapter.xhtml">第一章</a></li></ol></nav></body></html>`,
      "OPS/chapter.xhtml": "<html><body><p>章节</p></body></html>",
    });
    const nav_items = await ast.read_from_stream(nav_asset, "book.epub");
    expect(
      await build_text(
        writer,
        nav_asset,
        nav_items.map((item, i) => create_item({ ...item, dst: `译文-${i}`, status: "PROCESSED" })),
        out,
        true,
        "OPS/nav.xhtml",
      ),
    ).toContain('href="chapter.xhtml"');
    const nav = nav_items.find((i) => read_epub_extra(i)?.["is_nav"] === true)!;
    nav.status = "PROCESSED";
    nav.dst = "";
    await writer.build_epub(nav_asset, nav_items, out, false);
    expect(
      zip_text(
        read_zip_fixture(fs.readFileSync(out)),
        read_json_string(read_epub_extra(nav)!["doc_path"]),
      ),
    ).toContain(nav.src);
    expect(nav.dst).toBe("");
  });

  it("text_run 连续片段与旧块联合写回、资源锚点保留与摘要不匹配回退", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "epub-runs-"));
    const ast = new EpubAst();
    const writer = create_writer();
    const out = path.join(temp.path, "book.epub");
    const zip = read_zip_fixture(await create_epub_fixture("旧段落"));
    const [old_item] = await ast.read_from_stream(write_zip(zip), "book.epub");
    zip.set(
      "OPS/chapter.xhtml",
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>第一<span>片段</span><p> </p>前<ruby>漢<rt>かん</rt></ruby>后<img src="cover.png" alt=""/><span id="target">锚点</span><a href="#target">链接</a><blockquote><span>引文</span>尾文</blockquote><p>旧段落</p><br/>结尾</body></html>`,
    );
    const bytes = write_zip(zip);
    const items = await ast.read_from_stream(bytes, "book.epub");
    const sources = ["第一片段", "前漢后", "锚点", "链接", "引文尾文", "旧段落", "结尾"];
    expect(items.map((i) => i.src.trim())).toEqual(sources);
    items.forEach((item, i) => {
      item.dst = `译文${i}<ruby>`;
      item.status = "PROCESSED";
    });
    for (const bilingual of [false, true]) {
      const text = await build_text(writer, bytes, items, out, bilingual);
      const root = ast.parse_xhtml_or_html(Buffer.from(text));
      expect(ast.find_descendants(root, "body")).toHaveLength(1);
      expect(ast.find_descendants(root, "img")[0]?.attribs).toEqual({ src: "cover.png", alt: "" });
      expect(text).toContain('alt=""');
      expect(ast.find_descendants(root, "a")[0]?.attribs["href"]).toBe("#target");
      expect(ast.flatten_elements(root).filter((n) => n.attribs["id"] === "target")).toHaveLength(
        1,
      );
      const visible = ast.build_canonical_block_text(ast.find_descendants(root, "body")[0]!);
      sources.forEach((s, i) => {
        expect(visible).toContain(`译文${i}<ruby>`);
        expect(visible.includes(s)).toBe(bilingual);
      });
    }

    zip.set(
      "OPS/chapter.xhtml",
      '<html><body><span class="italic">新片段</span><p>旧段落</p>尾文</body></html>',
    );
    const updated = write_zip(zip);
    const runs = (await ast.read_from_stream(updated, "book.epub")).filter(
      (i) => read_epub_extra(i)?.["mode"] === "text_run",
    );
    read_epub_extra(runs[1]!)!["src_digest"] = "mismatch";
    Object.assign(runs[1]!, { dst: "错误译文", status: "PROCESSED" });
    Object.assign(old_item!, { dst: "旧译文", status: "PROCESSED" });
    const text = await build_text(writer, updated, [old_item!, ...runs], out, false);
    expect(text).toContain('<span class="italic">新片段</span>');
    expect(text).toContain("旧译文");
    expect(text).toContain("尾文");
    expect(text).not.toContain("错误译文");
  });
});
