import { ZipBuffer } from "node:zlib";
import { describe, expect, it } from "vitest";
import { write_zip } from "../../../test/zip-fixture";

import { create_epub_fixture } from "../../../test/epub-fixture";
import { type Item, create_item } from "../../../domain/item";
import { EpubAst, read_epub_extra } from "./epub-ast";

const CONTAINER = `<container><rootfiles><rootfile full-path="OPS/package.opf"/></rootfiles></container>`;

describe("EpubAst", () => {
  it("读取单/多 spine、OPF 标题与 NCX 目录，跳过非 HTML，拒绝损坏结构", async () => {
    const ast = new EpubAst();
    const [single] = await ast.read_from_stream(await create_epub_fixture("章节"), "book.epub");
    expect(single).toMatchObject({
      src: "章节",
      dst: "",
      row: 0,
      file_type: "EPUB",
      file_path: "book.epub",
      tag: "OPS/chapter.xhtml",
      status: "NONE",
    });
    expect(read_epub_extra(single!)).toMatchObject({
      mode: "slot_per_line",
      doc_path: "OPS/chapter.xhtml",
      block_path: "/html[1]/body[1]/p[1]",
      src_digest: expect.any(String),
      is_nav: false,
      parts: [{ slot: "text", path: "/html[1]/body[1]/p[1]" }],
    });

    const multi = write_zip(
      new Map<string, string | Uint8Array>([
        ["META-INF/container.xml", CONTAINER],
        [
          "OPS/package.opf",
          `<package version="x" xmlns:dc="http://purl.org/dc/elements/1.1/">
            <metadata><dc:title>  Book  Title  </dc:title></metadata>
            <manifest>
              <item id="intro" href="intro.xhtml" media-type="application/xhtml+xml"/>
              <item id="bin" href="asset.bin" media-type="application/octet-stream"/>
              <item id="chap" href="chapter.xhtm" media-type="application/xhtml+xml"/>
              <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
            </manifest>
            <spine toc="ncx"><itemref idref="intro"/><itemref idref="bin"/><itemref idref="chap"/></spine>
          </package>`,
        ],
        ["OPS/intro.xhtml", "<html><body><p>前言</p></body></html>"],
        ["OPS/chapter.xhtm", "<html><body><p>正文</p><p>第二段</p></body></html>"],
        [
          "OPS/toc.ncx",
          "<ncx><navMap><navPoint><navLabel><text>A&B</text></navLabel></navPoint></navMap></ncx>",
        ],
      ]),
    );
    const items = await ast.read_from_stream(multi, "book.epub");
    expect(items.map((item) => item.src)).toEqual([
      " Book Title ",
      "前言",
      "正文",
      "第二段",
      "A&B",
    ]);
    expect(items.map((item) => item.row)).toEqual([
      EpubAst.ROW_BASE_OPF_TITLE,
      0,
      2 * EpubAst.ROW_MULTIPLIER,
      2 * EpubAst.ROW_MULTIPLIER + 1,
      EpubAst.ROW_BASE_NCX,
    ]);

    expect(() => ast.parse_xhtml_or_html(new Uint8Array())).toThrow(
      expect.objectContaining({ code: "file.parse_failed" }),
    );
    const bad = new ZipBuffer(
      write_zip(
        new Map([["META-INF/container.xml", "<container><rootfiles></rootfiles></container>"]]),
      ),
    );
    expect(() => ast.parse_container_opf_path(bad)).toThrow(
      expect.objectContaining({ code: "file.invalid_structure" }),
    );
  });

  it("提取未闭合 br、div 直出正文与 body/blockquote 内联片段，归一路径与空白", () => {
    const ast = new EpubAst();
    const br_items = ast.extract_items_from_document(
      "chapter.xhtml",
      Buffer.from(
        "<html><body><div><p>首段<br>换行后正文<p>后续段落</p><p>末段</p></div></body></html>",
      ),
      0,
      "book.epub",
    );
    expect(br_items.map((item) => item.src.trim())).toEqual([
      "首段",
      "换行后正文",
      "后续段落",
      "末段",
    ]);

    const div_items = ast.extract_items_from_document(
      "OPS/chapter.xhtml",
      new TextEncoder().encode(
        "<html><body><div>Chapter 2</div><div>正文直接放在 div 中</div></body></html>",
      ),
      0,
      "book.epub",
    );
    expect(div_items.map((item) => item.src)).toEqual(["Chapter 2", "正文直接放在 div 中"]);

    const run_items = ast.extract_items_from_document(
      "chapter.xhtml",
      Buffer.from(`<html><head><title>元信息</title></head><body>
        开头<span>文字</span><p> </p>前<ruby>漢<rt>かん</rt></ruby>后
        <img src="picture.png"/><span id="target">锚点正文</span><a href="#target">链接正文</a>
        <blockquote><span>引文</span>尾文</blockquote><p>已有段落</p><script>隐藏</script>结尾
      </body></html>`),
      0,
      "book.epub",
    );
    expect(run_items.map((item) => item.src.trim())).toEqual([
      "开头文字",
      "前漢后",
      "锚点正文",
      "链接正文",
      "引文尾文",
      "已有段落",
      "结尾",
    ]);
    expect(read_epub_extra(run_items[0] as Item)?.["mode"]).toBe("text_run");
    expect(read_epub_extra(run_items[5] as Item)).toMatchObject({
      mode: "slot_per_line",
      block_path: "/html[1]/body[1]/p[2]",
    });

    expect(ast.normalize_slot_text("a\n\tb  c")).toBe("a b c");
    expect(ast.normalize_slot_text("不变")).toBe("不变");
    expect(ast.normalize_epub_path("OPS\\chapter.xhtml")).toBe("OPS/chapter.xhtml");
    expect(
      read_epub_extra(
        create_item({ src: "原文", file_type: "TXT", file_path: "script.txt", extra_field: null }),
      ),
    ).toBeNull();
  });

  it("处理 ruby/code/span 混排去注音、规范空白与 HTML/NCX 实体及 CDATA", async () => {
    const ast = new EpubAst();
    const skip_items = ast.extract_items_from_document(
      "OPS/chapter.xhtml",
      new TextEncoder().encode(
        "<html><body><p>Head<code>skip</code>Tail<ruby>漢<rt>かん</rt></ruby>End</p></body></html>",
      ),
      0,
      "book.epub",
    );
    expect(skip_items.map((item) => item.src)).toEqual(["HeadTail漢End"]);
    expect(read_epub_extra(skip_items[0] as Item)).toMatchObject({
      mode: "block_text",
      block_path: "/html[1]/body[1]/p[1]",
    });

    const [calibre] = await ast.read_from_stream(
      await create_epub_fixture(
        '<ruby class="calibre3">宝<rt>ほう</rt>條<rt>じょう</rt>直<rt>なお</rt>希<rt>き</rt></ruby>',
      ),
      "book.epub",
    );
    expect(calibre?.src).toBe("宝條直希");
    expect(read_epub_extra(calibre!)).toMatchObject({
      mode: "block_text",
      doc_path: "OPS/chapter.xhtml",
    });
    expect(read_epub_extra(calibre!)).not.toHaveProperty("ruby_clean_candidate");

    const [mixed] = await ast.read_from_stream(
      await create_epub_fixture(
        "「<span>希</span><ruby>美<rt>み</rt></ruby>も行くわ！　何かしてないと落ち着かないし！」",
      ),
      "book.epub",
    );
    expect(mixed?.src).toBe("「希美も行くわ！　何かしてないと落ち着かないし！」");
    expect(read_epub_extra(mixed!)).toMatchObject({ mode: "block_text" });

    const [spaced] = await ast.read_from_stream(
      await create_epub_fixture("<ruby>A <rt>x</rt></ruby> B"),
      "book.epub",
    );
    expect(spaced?.src).toBe("A B");

    const [entity_item] = await ast.read_from_stream(
      await create_epub_fixture("好&nbsp;不好"),
      "book.epub",
    );
    expect(entity_item?.src).toContain("好");
    expect(entity_item?.src).toContain("不好");

    const fixed_html = ast.normalize_html_named_entities_for_xml(
      "<p>&nbsp; &foo; <![CDATA[&nbsp;]]></p>",
    );
    expect(fixed_html).toContain("&#160;");
    expect(fixed_html).toContain("&amp;foo;");
    expect(fixed_html).toContain("<![CDATA[&nbsp;]]>");

    const fixed_ncx = ast.fix_ncx_bare_ampersands("<text>a&b <![CDATA[c&d]]> e&amp;f</text>");
    expect(fixed_ncx).toContain("a&amp;b");
    expect(fixed_ncx).toContain("<![CDATA[c&d]]>");
    expect(fixed_ncx).toContain("e&amp;f");
  });
});
