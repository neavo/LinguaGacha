import { describe, expect, it } from "vitest";
import {
  decode_plain_text,
  decode_translation,
  split_translation_response,
} from "./response-decoder";

describe("响应解码器", () => {
  const sakura_items = [
    { request_id: 3, item_index: 1, text_src: "甲\r\n\r\n乙\r\n", actor_src: null },
    { request_id: 8, item_index: 2, text_src: "丙", actor_src: null },
  ];

  it("专用翻译模型单条允许换行变化，多条按空行结构对齐并拒绝行数不匹配", () => {
    expect(decode_plain_text("第一行\n第二行", sakura_items.slice(0, 1))).toEqual([
      { request_id: 3, text_dst: "第一行\n第二行", actor_dst: null },
    ]);
    expect(decode_plain_text(" \n ", sakura_items.slice(0, 1))).toEqual([]);
    expect(decode_plain_text("一\r\n\r\n二\r\n\r\n三", sakura_items)).toEqual([
      { request_id: 3, text_dst: "一\n\n二\n", actor_dst: null },
      { request_id: 8, text_dst: "三", actor_dst: null },
    ]);
    for (const invalid of ["一\n二", "一\n\n二\n\n三\n"]) {
      expect(decode_plain_text(invalid, sakura_items)).toEqual([]);
    }
  });

  it("纯文本 JSONLINE 支持单行/多行/空白正文，跳过坏记录、旧 index 字段和非 JSON", async () => {
    await expect(
      decode_translation('{\n  "id": "7",\n  "text": "第一行\\n第二行"\n}', "text"),
    ).resolves.toEqual([{ request_id: 7, text_dst: "第一行\n第二行", actor_dst: null }]);

    const mixed = [
      '{"id":0,"text":""}',
      '{"id":1,"text":"   "}',
      '{"id":2,"text":2}',
      '{"index":3,"text":"旧字段"}',
      '{"id":4,"text":"世界"}',
    ].join("\n");
    await expect(decode_translation(mixed, "text")).resolves.toEqual([
      { request_id: 0, text_dst: "", actor_dst: null },
      { request_id: 1, text_dst: "   ", actor_dst: null },
      { request_id: 4, text_dst: "世界", actor_dst: null },
    ]);
    await expect(decode_translation("not a json response", "text")).resolves.toEqual([]);
  });

  it("actor/text 模式解码正文与姓名，拒绝缺字段和非法姓名类型", async () => {
    const response = [
      "```jsonline",
      '{"id":0,"actor":" 虎铁 ","text":"你好"}',
      '{"id":1,"actor":[" 爱丽丝 ",""],"text":"世界"}',
      '{"id":2,"actor":null,"text":"正文\\n续行"}',
      '{"id":3,"text":"缺 actor"}',
      '{"id":4,"actor":"缺正文"}',
      "```",
    ].join("\n");
    await expect(decode_translation(response, "actor_text")).resolves.toEqual([
      { request_id: 0, text_dst: "你好", actor_dst: "虎铁" },
      { request_id: 2, text_dst: "正文\n续行", actor_dst: null },
    ]);
  });

  it.each([
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    ["0", 0],
    [-1, null],
    [1.5, null],
    [Number.MAX_SAFE_INTEGER + 1, null],
    ["9007199254740992", null],
    ["1.5", null],
  ])("请求 ID %j 按非负安全整数边界读取", async (id, expected) => {
    const result = await decode_translation(JSON.stringify({ id, text: "译文" }), "text");
    expect(result).toEqual(
      expected === null ? [] : [{ request_id: expected, text_dst: "译文", actor_dst: null }],
    );
  });

  it("分离前置分析块、保留正文同名标签，未闭合分析留在诊断中", () => {
    const translation_text = '\n```jsonline\n{"id":0,"text":"<why>正文</why>"}\n```';
    expect(
      split_translation_response(
        ` \n<WHY> 语境 </WHY>\n<why> </why>\n<why>决策</why>${translation_text}`,
      ),
    ).toEqual({ rule_analysis_text: "语境\n决策", translation_text });

    for (const plain of [
      "",
      " \n",
      ' \n{"id":0,"text":"<why>正文</why>"}\n',
      '```jsonline\n{"id":0,"text":"译文"}\n```\n<why>尾部内容</why>',
    ]) {
      expect(split_translation_response(plain)).toEqual({
        rule_analysis_text: "",
        translation_text: plain,
      });
    }

    const candidate = '{"id":0,"text":"候选译文"}';
    expect(split_translation_response(`<why>语境</why>\n<why>决策\n${candidate}`)).toEqual({
      rule_analysis_text: `语境\n决策\n${candidate}`,
      translation_text: "",
    });
  });
});
