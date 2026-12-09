import type { TranslationRequestPort } from "../../protocol/translation-request";
import { create_text_resolver } from "../../../../shared/i18n";
import { normalize_model_config } from "../../../../domain/model";
import {
  build_project_execution_settings,
  read_project_language_settings,
} from "../../../../domain/project-settings";
import { read_text_quality_snapshot } from "../../../../shared/text/text-processing";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../../../domain/json";
import { TranslationWorkUnitRunner } from "./translation-runner";
import type { LLMClientPort, LLMRequestBody, LLMRequestResult } from "../../../llm/llm-types";
import type { TranslationWorkUnit, WorkUnitLogEntry } from "../../protocol/work-unit";

const cleanup_roots: string[] = [];
const t = create_text_resolver("zh-CN");

/** 日志状态断言只读取用户可见摘要，不依赖纯文本投影格式。 */
function read_log_summary(entry: WorkUnitLogEntry | undefined): string {
  return entry?.content.summary.join("\n") ?? "";
}

/** 收窄翻译日志判别联合，测试随后只断言公开结构化结果。 */
function read_translation_log(
  entry: WorkUnitLogEntry | undefined,
): Extract<WorkUnitLogEntry["content"], { kind: "translation_result" }> {
  if (entry?.content.kind !== "translation_result") {
    throw new Error("期望翻译结果日志");
  }
  return entry.content;
}

/**
 * 构造无条目的翻译 work unit，验证 runner 不会为无效 chunk 请求模型。
 */
function create_empty_translation_unit(): TranslationWorkUnit {
  return {
    kind: "translation",
    unit_id: "translation-unit-1",
    run_id: "run-1",
    model: normalize_model_config({}, "test"),
    config_snapshot: create_execution_settings({}),
    quality_snapshot: read_text_quality_snapshot({}),
    payload: {
      items: [],
      precedings: [],
      followings: [],
    },
  };
}

describe("TranslationWorkUnitRunner", () => {
  it.each([
    ["「…………」", ""],
    ["", "模型添加的正文"],
  ])("仅翻译姓名时原样保留正文：%j", async (src, response_text) => {
    const requests: LLMRequestBody[] = [];
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client(
        {
          response_result: JSON.stringify({ id: 0, actor: "眼镜美少女", text: response_text }),
        },
        requests,
      ),
    );
    const result = await runner.execute_unit(
      create_translation_unit({
        model: { protocol: "openai-completions" },
        items: [
          { id: 1, src, name_src: "眼鏡の美少女", dst: "", status: "NONE", text_type: "KAG" },
        ],
      }),
      new AbortController().signal,
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]?.messages[1]?.content).toContain('"actor":"眼鏡の美少女"');
    expect(result.output.items).toMatchObject([
      { dst: src, name_dst: "眼镜美少女", status: "PROCESSED" },
    ]);
  });

  it("请求的姓名结果缺失时保留待处理状态和既有译文", async () => {
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({
        response_result: '{"id":0,"actor":null,"text":"你好"}',
      }),
    );
    const result = await runner.execute_unit(
      create_translation_unit({
        model: { protocol: "openai-completions" },
        items: [
          {
            id: 1,
            src: "こんにちは",
            name_src: "虎鉄",
            name_dst: "旧译名",
            dst: "旧译文",
            status: "NONE",
          },
        ],
      }),
      new AbortController().signal,
    );
    expect(result.output.items).toMatchObject([
      { dst: "旧译文", name_dst: "旧译名", status: "NONE" },
    ]);
  });

  it("SakuraLLM 仅姓名任务独立请求，保留正文并替换旧译名", async () => {
    const requests: LLMRequestBody[] = [];
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({ response_result: "虎铁" }, requests),
    );
    const result = await runner.execute_unit(
      create_translation_unit({
        model: { provider: "sakura", protocol: "openai-responses" },
        items: [
          { id: 1, src: "「…………」", name_src: "虎鉄", name_dst: "旧译名", dst: "", status: "NONE" },
        ],
      }),
      new AbortController().signal,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.messages).toHaveLength(1);
    expect(requests[0]?.messages[0]?.content).toMatch(/\n虎鉄$/u);
    expect(result.output.items).toMatchObject([
      { dst: "「…………」", name_dst: "虎铁", status: "PROCESSED" },
    ]);
  });

  it("SakuraLLM 同批姓名复用，失败姓名只阻止相关条目并汇总用量", async () => {
    const requests: LLMRequestBody[] = [];
    const responses = ["甲译文\n乙译文\n丙译文", "虎铁", "  "];
    const client = {
      request: vi.fn(async (body: LLMRequestBody) => {
        requests.push(body);
        return {
          response_result: responses.shift() ?? "",
          response_think: "",
          input_tokens: 2,
          reasoning_tokens: 1,
          output_tokens: 3,
          cancelled: false,
          timeout: false,
        };
      }),
    };
    const runner = new TranslationWorkUnitRunner(await create_template_root(), client);
    const result = await runner.execute_unit(
      create_translation_unit({
        model: { provider: "sakura", protocol: "openai-responses" },
        items: ["虎鉄", "虎鉄", "美咲"].map((name_src, index) => ({
          id: index + 1,
          src: ["甲", "乙", "丙"][index]!,
          name_src,
          dst: "旧正文",
          name_dst: "旧译名",
          status: "NONE",
        })),
      }),
      new AbortController().signal,
    );
    expect(requests).toHaveLength(3);
    expect(requests[0]?.messages[0]?.content).toMatch(/\n甲\n乙\n丙$/u);
    expect(requests.slice(1).map((body) => body.messages[0]?.content)).toEqual([
      expect.stringMatching(/\n虎鉄$/u),
      expect.stringMatching(/\n美咲$/u),
    ]);
    expect(result.output.items).toMatchObject([
      { dst: "甲译文", name_dst: "虎铁", status: "PROCESSED" },
      { dst: "乙译文", name_dst: "虎铁", status: "PROCESSED" },
      { dst: "旧正文", name_dst: "旧译名", status: "NONE" },
    ]);
    expect(result.metrics).toEqual({ input_tokens: 6, reasoning_tokens: 3, output_tokens: 9 });
    expect(result.logs.map((log) => log.level)).toEqual(["info", "info", "error"]);
    expect(read_translation_log(result.logs[1]).pairs).toEqual([{ src: "虎鉄", dst: "虎铁" }]);
  });

  it("SakuraLLM 姓名请求取消后停止后续请求且不提交半条译文", async () => {
    const client = {
      request: vi.fn(async () => ({
        response_result: "正文译文",
        response_think: "",
        input_tokens: 1,
        reasoning_tokens: 0,
        output_tokens: 1,
        cancelled: client.request.mock.calls.length === 2,
        timeout: false,
      })),
    };
    const runner = new TranslationWorkUnitRunner(await create_template_root(), client);
    const result = await runner.execute_unit(
      create_translation_unit({
        model: { provider: "sakura", protocol: "openai-responses" },
        items: [
          { id: 1, src: "こんにちは", name_src: "虎鉄", dst: "", status: "NONE" },
          { id: 2, src: "", name_src: "美咲", dst: "", status: "NONE" },
        ],
      }),
      new AbortController().signal,
    );
    expect(client.request).toHaveBeenCalledTimes(2);
    expect(result.outcome).toBe("stopped");
    expect(result.output.items).toEqual([]);
    expect(result.metrics).toEqual({ input_tokens: 2, reasoning_tokens: 0, output_tokens: 2 });
  });

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanup_roots.length > 0) {
      await rm(cleanup_roots.pop()!, { force: true, recursive: true });
    }
  });

  it("没有可翻译条目时返回 failed 空结果且不请求 LLM", async () => {
    const llm_client: LLMClientPort = {
      request: vi.fn(),
    };
    const runner = new TranslationWorkUnitRunner(process.cwd(), llm_client);

    await expect(
      runner.execute_unit(create_empty_translation_unit(), new AbortController().signal),
    ).resolves.toMatchObject({
      unit_id: "translation-unit-1",
      kind: "translation",
      outcome: "failed",
      metrics: {
        input_tokens: 0,
        reasoning_tokens: 0,
        output_tokens: 0,
      },
      output: {
        kind: "translation",
        items: [],
      },
      logs: [],
    });
    expect(llm_client.request).not.toHaveBeenCalled();
  });

  it("SakuraLLM 按实际发送正文对应，独立提交有效条目", async () => {
    const captured_requests: LLMRequestBody[] = [];
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({ response_result: "甲译文\n续行\n \n丙译文" }, captured_requests),
    );
    const quality = create_quality_payload();
    const quality_block = quality["quality"] as JsonRecord;
    quality_block["text_preserve"] = {
      mode: "custom",
      entries: [{ entry_id: "tag", src: "<[^>]+>", info: "" }],
    };
    quality_block["pre_replacement"] = {
      enabled: true,
      entries: [
        { entry_id: "source", src: "甲", dst: "准备甲", regex: false, case_sensitive: true },
      ],
    };
    const result = await runner.execute_unit(
      create_translation_unit({
        model: { provider: "sakura", protocol: "openai-responses" },
        quality_snapshot: quality,
        items: ["<skip>", "甲\r\n续行", "乙", "丙"].map((src, index) => ({
          id: index + 1,
          src,
          dst: "",
          status: "NONE",
        })),
      }),
      new AbortController().signal,
    );

    expect(captured_requests).toHaveLength(1);
    expect(captured_requests[0]?.messages[0]?.content).toMatch(/\n准备甲\n续行\n乙\n丙$/u);
    expect(result.output.items).toMatchObject([
      { id: 1, dst: "<skip>", status: "PROCESSED" },
      { id: 2, dst: "甲译文\n续行", status: "PROCESSED" },
      { id: 3, dst: "", status: "NONE" },
      { id: 4, dst: "丙译文", status: "PROCESSED" },
    ]);
  });

  it("实际请求发送完整保护文本，译后按行恢复保留行", async () => {
    const captured_requests: LLMRequestBody[] = [];
    const source = "  <b>こんにちは</b>  \n<skip>";
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client(
        { response_result: JSON.stringify({ id: 0, text: "<b>你好</b>\n<changed>" }) },
        captured_requests,
      ),
    );
    const quality = create_quality_payload();
    const quality_block = quality["quality"] as JsonRecord;
    quality_block["text_preserve"] = {
      mode: "custom",
      entries: [{ entry_id: "tag", src: "<[^>]+>", info: "" }],
    };

    const result = await runner.execute_unit(
      create_translation_unit({
        model: { protocol: "openai-completions" },
        src: source,
        quality_snapshot: quality,
      }),
      new AbortController().signal,
    );

    expect(captured_requests[0]?.messages[1]?.content).toContain(
      JSON.stringify({ id: 0, text: source }),
    );
    expect(result.output).toMatchObject({
      kind: "translation",
      items: [{ dst: "  <b>你好</b>  \n<skip>", status: "PROCESSED" }],
    });
  });

  it("含姓名请求走完整 pipeline 并分别写回正文和姓名", async () => {
    const captured_requests: LLMRequestBody[] = [];
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client(
        {
          response_result:
            '{"id":0,"actor":"虎铁","text":"你好"}\n{"id":1,"actor":null,"text":"旁白译文"}',
          input_tokens: 4,
          reasoning_tokens: 2,
          output_tokens: 5,
        },
        captured_requests,
      ),
    );

    const result = await runner.execute_unit(
      create_translation_unit({
        model: { protocol: "openai-completions" },
        config_overrides: { prompt_enhancement_enable: false },
        items: [
          {
            id: 1,
            src: "こんにちは",
            name_src: "虎鉄",
            dst: "",
            status: "NONE",
          },
          {
            id: 2,
            src: "地の文",
            name_src: null,
            name_dst: "既有译名",
            dst: "",
            status: "NONE",
          },
        ],
      }),
      new AbortController().signal,
    );

    expect(result.output).toMatchObject({
      kind: "translation",
      items: [
        { id: 1, dst: "你好", name_dst: "虎铁", status: "PROCESSED" },
        { id: 2, dst: "旁白译文", name_dst: "既有译名", status: "PROCESSED" },
      ],
    });
    expect(result.metrics).toMatchObject({
      input_tokens: 4,
      reasoning_tokens: 2,
      output_tokens: 5,
    });
    expect(result.logs[0]?.level).toBe("info");
    expect(read_translation_log(result.logs[0]).pairs).toEqual([
      { src: "こんにちは", dst: "你好", actor_src: "虎鉄", actor_dst: "虎铁" },
      { src: "地の文", dst: "旁白译文", actor_src: null, actor_dst: null },
    ]);
    expect(captured_requests[0]?.messages[1]?.content).toContain(
      '{"id":0,"actor":"虎鉄","text":"こんにちは"}',
    );
    expect(captured_requests[0]?.messages[1]?.content).toContain(
      '{"id":1,"actor":null,"text":"地の文"}',
    );
    expect(captured_requests[0]?.messages[0]?.content).not.toContain("提示词增强");
  });

  it("按 work unit 顺序投影前后文和请求引用并在提交前恢复", async () => {
    const captured_requests: LLMRequestBody[] = [];
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client(
        {
          response_result:
            '{"id":0,"actor":"爱丽丝 lg-uri/2","text":"查看 lg-uri/3"}\n{"id":1,"actor":null,"text":"图片 lg-uri/4"}',
        },
        captured_requests,
      ),
    );
    const unit = create_translation_unit({
      model: { protocol: "openai-completions" },
      items: [
        {
          id: 1,
          src: "打开 https://example.com/guide",
          name_src: "Alice data:image/png;base64,AAAA",
          dst: "",
          status: "NONE",
        },
        {
          id: 2,
          src: "查看 image.png",
          dst: "",
          status: "NONE",
        },
      ],
    });
    unit.payload.precedings = [
      { id: 9, src: "前文 https://previous.example", status: "PROCESSED", text_type: "TXT" },
    ];

    unit.payload.followings = [{ id: 10, src: "后文 https://following.example", status: "NONE" }];
    const original = structuredClone(unit);
    const result = await runner.execute_unit(unit, new AbortController().signal);
    expect(unit).toEqual(original);
    expect(result.output.items.map((item) => item.id)).toEqual([1, 2]);
    expect(captured_requests[0]?.messages[1]?.content).toContain("后文 lg-uri/1");
    expect(read_translation_log(result.logs[0]).summary.join("\n")).toContain("后文 lg-uri/1");

    expect(captured_requests[0]?.messages[1]?.content).toContain("前文 lg-uri/0");
    expect(captured_requests[0]?.messages[1]?.content).toContain(
      '{"id":0,"actor":"Alice lg-uri/2","text":"打开 lg-uri/3"}',
    );
    expect(result.output).toMatchObject({
      kind: "translation",
      items: [
        {
          dst: "查看 https://example.com/guide",
          name_dst: "爱丽丝 data:image/png;base64,AAAA",
        },
        { dst: "图片 image.png" },
      ],
    });
  });

  it("术语只按预处理前的原始正文与姓名激活，并忽略空译文", async () => {
    const captured_requests: LLMRequestBody[] = [];
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client(
        { response_result: '{"id":0,"actor":"爱丽丝","text":"生命值"}' },
        captured_requests,
      ),
    );
    const quality = create_quality_payload();
    const quality_block = quality["quality"] as JsonRecord;
    quality_block["glossary"] = {
      enabled: true,
      entries: [
        { entry_id: "hp", src: "HP", dst: "生命值", info: "", case_sensitive: true },
        { entry_id: "mana", src: "Mana", dst: "魔力", info: "", case_sensitive: true },
        { entry_id: "alice", src: "Alice", dst: "爱丽丝", info: "", case_sensitive: false },
        { entry_id: "empty", src: "HP", dst: "   ", info: "", case_sensitive: true },
      ],
    };
    quality_block["pre_replacement"] = {
      enabled: true,
      entries: [{ entry_id: "hp", src: "HP", dst: "Mana", regex: false, case_sensitive: true }],
    };

    const result = await runner.execute_unit(
      create_translation_unit({
        model: { protocol: "openai-completions" },
        quality_snapshot: quality,
        config_overrides: { prompt_enhancement_enable: false },
        items: [
          {
            id: 1,
            src: "HP",
            name_src: "Alice",
            dst: "",
            status: "NONE",
          },
        ],
      }),
      new AbortController().signal,
    );

    const prompt = captured_requests[0]?.messages[1]?.content ?? "";
    expect(prompt).toContain("HP -> 生命值");
    expect(prompt).toContain("Alice -> 爱丽丝");
    expect(prompt).not.toContain("Mana -> 魔力");
    expect(prompt).not.toContain("HP ->    ");
    expect(prompt).toContain("Mana");
    expect(read_log_summary(result.logs[0])).toContain("HP -> 生命值");
  });

  it("术语全局关闭时普通与专用翻译模型请求都不注入术语", async () => {
    for (const provider of ["custom", "sakura", "index-translate", "hy-mt3"]) {
      const captured_requests: LLMRequestBody[] = [];
      const quality = create_quality_payload();
      (quality["quality"] as JsonRecord)["glossary"] = {
        enabled: false,
        entries: [{ entry_id: "hp", src: "HP", dst: "生命值", info: "", case_sensitive: false }],
      };
      const runner = new TranslationWorkUnitRunner(
        await create_template_root(),
        create_llm_client(
          { response_result: provider === "custom" ? '{"id":0,"text":"译文"}' : "译文" },
          captured_requests,
        ),
      );

      await runner.execute_unit(
        create_translation_unit({
          model: { provider },
          quality_snapshot: quality,
          config_overrides: { prompt_enhancement_enable: false },
          src: "HP",
        }),
        new AbortController().signal,
      );

      expect(captured_requests[0]?.messages.at(-1)?.content).not.toContain("生命值");
    }
  });

  it("翻译日志的请求用时覆盖 LLM 等待时间", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1000));
    const runner = new TranslationWorkUnitRunner(await create_template_root(), {
      request: async () => {
        vi.setSystemTime(new Date(3500));
        return {
          response_think: "",
          response_result: '{"id":0,"text":"你好"}',
          input_tokens: 4,
          reasoning_tokens: 0,
          output_tokens: 5,
          cancelled: false,
          timeout: false,
        };
      },
    });

    const result = await runner.execute_unit(
      create_translation_unit({ model: { protocol: "openai-completions" } }),
      new AbortController().signal,
    );

    expect(read_log_summary(result.logs[0])).toContain("任务耗时 2.50 秒");
    expect(result.logs[0]?.content).toMatchObject({
      started_at: "1970-01-01T00:00:01.000Z",
      ended_at: "1970-01-01T00:00:03.500Z",
    });
  });

  it.each([true, false])(
    "增强开关为 %s 时日志分离模型思考、规则分析和译文",
    async (prompt_enhancement_enable) => {
      const runner = new TranslationWorkUnitRunner(
        await create_template_root(),
        create_llm_client({
          response_think: "真实思考链",
          response_result: '<why>[核心约束]：保持行数</why>\n{"id":0,"text":"你好"}',
        }),
      );

      const result = await runner.execute_unit(
        create_translation_unit({
          model: { protocol: "openai-completions" },
          config_overrides: { prompt_enhancement_enable },
        }),
        new AbortController().signal,
      );

      expect(read_translation_log(result.logs[0]).sections).toEqual([
        { title: t("app.log.thinking_process"), text: "真实思考链" },
        { title: t("app.log.rule_analysis"), text: "[核心约束]：保持行数" },
        { title: t("app.log.model_response"), text: '{"id":0,"text":"你好"}' },
      ]);
      expect(result.output).toMatchObject({
        kind: "translation",
        items: [{ dst: "你好", status: "PROCESSED" }],
      });
    },
  );

  it("未闭合分析中的候选译文留在日志并进入既有失败重试流程", async () => {
    const analysis = '决策\n{"id":0,"text":"候选译文"}';
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({ response_result: `<why>${analysis}` }),
    );

    const result = await runner.execute_unit(
      create_translation_unit({ model: { protocol: "openai-completions" } }),
      new AbortController().signal,
    );

    expect(result.outcome).toBe("failed");
    expect(result.output).toMatchObject({
      kind: "translation",
      items: [{ dst: "", status: "NONE" }],
    });
    expect(read_translation_log(result.logs[0]).sections).toEqual([
      { title: t("app.log.rule_analysis"), text: analysis },
    ]);
  });

  it.each(["custom", "sakura"])("%s 译文保留正文中的 why 标签", async (provider) => {
    const text = "<why>正文标签</why>";
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({
        response_result: provider === "sakura" ? text : JSON.stringify({ id: 0, text }),
      }),
    );

    const result = await runner.execute_unit(
      create_translation_unit({ model: { provider } }),
      new AbortController().signal,
    );

    expect(result.output).toMatchObject({
      kind: "translation",
      items: [{ dst: text, status: "PROCESSED" }],
    });
    expect(read_translation_log(result.logs[0]).sections).toEqual([
      {
        title: t("app.log.model_response"),
        text: provider === "sakura" ? text : JSON.stringify({ id: 0, text }),
      },
    ]);
  });

  it("LLM 请求失败时显示实际错误并在结构化字段保留诊断", async () => {
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({
        request_error: {
          name: "ProviderError",
          message: "供应商爆炸",
          stack: "ProviderError: 供应商爆炸\n    at request",
          context: { provider: "openai-compatible" },
        },
      }),
    );

    const result = await runner.execute_unit(
      create_translation_unit({ model: { protocol: "openai-completions" } }),
      new AbortController().signal,
    );

    expect(result.outcome).toBe("failed");
    expect(result.logs[0]).toMatchObject({
      level: "error",
      error: {
        name: "ProviderError",
        message: "供应商爆炸",
        stack: "ProviderError: 供应商爆炸\n    at request",
        context: { provider: "openai-compatible" },
      },
    });
    expect(read_log_summary(result.logs[0])).toContain("供应商爆炸");
    expect(read_log_summary(result.logs[0])).not.toContain("ProviderError:");
  });

  it("零有效译文时记录错误结果", async () => {
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({
        response_result: "not a json response",
      }),
    );

    const result = await runner.execute_unit(
      create_translation_unit({
        model: { protocol: "openai-completions" },
        src: "こんにちは\n世界",
      }),
      new AbortController().signal,
    );

    expect(result.outcome).toBe("failed");
    expect(result.logs[0]?.level).toBe("error");
  });

  it("模型请求超时时记录错误结果", async () => {
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({ timeout: true }),
    );

    const result = await runner.execute_unit(
      create_translation_unit({ model: { protocol: "openai-completions" } }),
      new AbortController().signal,
    );

    expect(result.outcome).toBe("failed");
    expect(result.logs[0]?.level).toBe("error");
  });

  it("item 内换行数量变化时仍按完整译文提交", async () => {
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({
        response_result: "你好",
      }),
    );

    const result = await runner.execute_unit(
      create_translation_unit({
        model: { provider: "sakura", protocol: "openai-responses" },
        src: "こんにちは\n世界",
      }),
      new AbortController().signal,
    );

    expect(result.outcome).toBe("success");
    expect(result.output).toMatchObject({
      kind: "translation",
      items: [{ dst: "你好", status: "PROCESSED" }],
    });
  });

  it("乱序响应按请求 ID 独立提交，缺失、重复、未知和空白记录只影响对应条目", async () => {
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({
        response_result: [
          { id: 2, text: "译文丙" },
          { id: 1, text: "候选乙" },
          { id: 99, text: "未知条目" },
          { id: 0, text: "译文甲" },
          { id: 1, text: "重复乙" },
          { id: 3, text: " " },
        ]
          .map((item) => JSON.stringify(item))
          .join("\n"),
      }),
    );

    const result = await runner.execute_unit(
      create_translation_unit({
        model: { protocol: "openai-completions" },
        items: ["甲", "乙", "丙", "丁", "戊"].map((src, item_index) => ({
          id: item_index + 101,
          src,
          dst: "",
          status: "NONE",
        })),
      }),
      new AbortController().signal,
    );

    expect(result.output).toMatchObject({
      kind: "translation",
      items: [
        { id: 101, dst: "译文甲", status: "PROCESSED" },
        { id: 102, dst: "", status: "NONE" },
        { id: 103, dst: "译文丙", status: "PROCESSED" },
        { id: 104, dst: "", status: "NONE" },
        { id: 105, dst: "", status: "NONE" },
      ],
    });
    expect(result.outcome).toBe("success");
    expect(result.logs[0]?.level).toBe("warning");
    expect(read_translation_log(result.logs[0]).pairs).toEqual([
      { src: "甲", dst: "译文甲" },
      { src: "乙", dst: "" },
      { src: "丙", dst: "译文丙" },
      { src: "丁", dst: "" },
      { src: "戊", dst: "" },
    ]);
  });

  it("无法解析的响应保持条目待处理，交由任务规划器重试", async () => {
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({
        response_result: "not a json response",
      }),
    );

    const result = await runner.execute_unit(
      create_translation_unit({
        model: { protocol: "openai-completions" },
        src: "こんにちは",
      }),
      new AbortController().signal,
    );

    expect(result.outcome).toBe("failed");
    expect(result.output).toMatchObject({
      kind: "translation",
      items: [
        {
          id: 1,
          dst: "",
          status: "NONE",
        },
      ],
    });
  });

  it("item 内尾部空行不阻止译文提交", async () => {
    const runner = new TranslationWorkUnitRunner(
      await create_template_root(),
      create_llm_client({
        response_result: "你好\n",
      }),
    );

    const result = await runner.execute_unit(
      create_translation_unit({
        model: { provider: "sakura", protocol: "openai-responses" },
        src: "こんにちは\n世界",
      }),
      new AbortController().signal,
    );

    expect(result.outcome).toBe("success");
    expect(result.output).toMatchObject({
      kind: "translation",
      items: [
        {
          id: 1,
          status: "PROCESSED",
        },
      ],
    });
    expect((result.output as { items: Array<{ dst?: string }> }).items[0]?.dst).toContain("你好");
  });
});

/**
 * 构造 runner 所需配置快照，字段名对齐任务启动载荷。
 */
function create_config_payload(overrides: JsonRecord = {}): JsonRecord {
  return {
    app_language: "ZH",
    source_language: "JA",
    target_language: "ZH",
    ...overrides,
  };
}

/**
 * 构造关闭高级规则的质量快照，避免单测依赖真实项目质量设置。
 */
function create_quality_payload(): JsonRecord {
  return {
    quality: {
      glossary: { enabled: false, entries: [] },
      text_preserve: { mode: "OFF", entries: [] },
      pre_replacement: { enabled: false, entries: [] },
      post_replacement: { enabled: false, entries: [] },
    },
    prompts: {
      translation: { enabled: false, text: "" },
    },
  };
}

/**
 * 构造可覆盖响应字段的 LLM 边界 stub，测试只断言 runner 公开结果。
 */
function create_llm_client(
  overrides: Partial<LLMRequestResult>,
  captured_requests: LLMRequestBody[] = [],
): TranslationRequestPort {
  return {
    request: async (body) => {
      captured_requests.push(body);
      return {
        response_think: "",
        response_result: "",
        input_tokens: 1,
        reasoning_tokens: 0,
        output_tokens: 1,
        cancelled: false,
        timeout: false,
        ...overrides,
      };
    },
  };
}

/**
 * 构造单条或多条翻译 work unit，便于测试请求和 chunk 形状差异。
 */
function create_translation_unit(args: {
  model: JsonRecord;
  src?: string;
  items?: Array<JsonRecord>;
  config_overrides?: JsonRecord;
  quality_snapshot?: JsonRecord;
}): TranslationWorkUnit {
  return {
    kind: "translation",
    unit_id: "translation-unit-1",
    run_id: "run-1",
    model: normalize_model_config(args.model, "test"),
    config_snapshot: create_execution_settings(create_config_payload(args.config_overrides)),
    quality_snapshot: read_text_quality_snapshot(args.quality_snapshot ?? create_quality_payload()),
    payload: {
      items: args.items ?? [
        {
          id: 1,
          src: args.src ?? "こんにちは",
          dst: "",
          status: "NONE",
        },
      ],
      precedings: [],
      followings: [],
    },
  };
}

/**
 * 构造临时提示词资源根，覆盖 SakuraLLM 专用提示词路径。
 */
async function create_template_root(): Promise<string> {
  const builtin_root = await mkdtemp(path.join(tmpdir(), "linguagacha-translation-runner-"));
  cleanup_roots.push(builtin_root);
  const dir = path.join(builtin_root, "translation_prompt", "template", "zh");
  const preset_dir = path.join(builtin_root, "translation_prompt", "preset");
  await mkdir(dir, { recursive: true });
  await mkdir(preset_dir, { recursive: true });
  await writeFile(path.join(dir, "prefix.txt"), "前缀", "utf-8");
  await writeFile(
    path.join(preset_dir, "中文.txt"),
    "从 {source_language} 到 {target_language}",
    "utf-8",
  );
  await writeFile(path.join(dir, "thinking.txt"), "提示词增强", "utf-8");
  await writeFile(
    path.join(dir, "suffix.txt"),
    "输出 JSONLINE\n{translation_output_format}",
    "utf-8",
  );
  return builtin_root;
}

/** 测试执行快照与生产一致：应用设置组合项目语言，语言缺省时使用项目默认值。 */
function create_execution_settings(value: Record<string, unknown>) {
  return build_project_execution_settings(value, read_project_language_settings(value));
}
