import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { JsonRecord } from "../../../../domain/json";
import { normalize_model_config } from "../../../../domain/model";
import {
  build_project_execution_settings,
  read_project_language_settings,
} from "../../../../domain/project-settings";
import { create_text_resolver } from "../../../../shared/i18n";
import { read_text_quality_snapshot } from "../../../../shared/text/text-processing";
import type { LLMRequestBody, LLMRequestResult } from "../../../llm/llm-types";
import type { TranslationRequestPort } from "../../protocol/translation-request";
import type { TranslationWorkUnit, WorkUnitLogEntry } from "../../protocol/work-unit";
import { TranslationWorkUnitRunner } from "./translation-runner";

const t = create_text_resolver("zh-CN");
let template_root = "";

beforeAll(async () => {
  template_root = await mkdtemp(path.join(tmpdir(), "lg-tr-runner-"));
  const dir = path.join(template_root, "translation_prompt", "template", "zh");
  const preset = path.join(template_root, "translation_prompt", "preset");
  await mkdir(dir, { recursive: true });
  await mkdir(preset, { recursive: true });
  await writeFile(path.join(dir, "prefix.txt"), "前缀", "utf-8");
  await writeFile(
    path.join(preset, "中文.txt"),
    "从 {source_language} 到 {target_language}",
    "utf-8",
  );
  await writeFile(path.join(dir, "thinking.txt"), "提示词增强", "utf-8");
  await writeFile(
    path.join(dir, "suffix.txt"),
    "输出 JSONLINE\n{translation_output_format}",
    "utf-8",
  );
});

afterAll(async () => {
  if (template_root) await rm(template_root, { force: true, recursive: true });
});

afterEach(() => vi.useRealTimers());

function read_translation_log(entry: WorkUnitLogEntry | undefined) {
  if (entry?.content.kind !== "translation_result") throw new Error("期望翻译结果日志");
  return entry.content;
}

function create_llm(
  overrides: Partial<LLMRequestResult>,
  captured: LLMRequestBody[] = [],
): TranslationRequestPort {
  return {
    request: async (body) => {
      captured.push(body);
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

function create_unit(args: {
  model?: JsonRecord;
  src?: string;
  items?: Array<JsonRecord>;
  config_overrides?: JsonRecord;
  quality?: JsonRecord;
}): TranslationWorkUnit {
  const cfg = {
    app_language: "ZH",
    source_language: "JA",
    target_language: "ZH",
    ...args.config_overrides,
  };
  return {
    kind: "translation",
    unit_id: "unit-1",
    run_id: "run-1",
    model: normalize_model_config(args.model ?? { protocol: "openai-completions" }, "test"),
    config_snapshot: build_project_execution_settings(cfg, read_project_language_settings(cfg)),
    quality_snapshot: read_text_quality_snapshot(args.quality ? { quality: args.quality } : {}),
    payload: {
      items: args.items ?? [{ id: 1, src: args.src ?? "こんにちは", dst: "", status: "NONE" }],
      precedings: [],
      followings: [],
    },
  };
}

describe("TranslationWorkUnitRunner", () => {
  it("空条目直接返回 failed 且不发起请求", async () => {
    const request = vi.fn();
    const result = await new TranslationWorkUnitRunner(template_root, { request }).execute_unit(
      create_unit({ items: [] }),
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      outcome: "failed",
      metrics: { input_tokens: 0, reasoning_tokens: 0, output_tokens: 0 },
      output: { kind: "translation", items: [] },
      logs: [],
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("普通模式完整走完 actor/text、保护行恢复、前后文与引用投影及还原，且不修改输入", async () => {
    const captured: LLMRequestBody[] = [];
    const runner = new TranslationWorkUnitRunner(
      template_root,
      create_llm(
        {
          response_result: [
            JSON.stringify({
              id: 0,
              actor: "爱丽丝 lg-uri/2",
              text: "<b>查看 lg-uri/3</b>",
            }),
            JSON.stringify({ id: 1, actor: null, text: "图片 lg-uri/4" }),
          ].join("\n"),
          input_tokens: 4,
          reasoning_tokens: 2,
          output_tokens: 5,
        },
        captured,
      ),
    );
    const unit = create_unit({
      config_overrides: { prompt_enhancement_enable: false },
      quality: {
        text_preserve: { mode: "custom", entries: [{ entry_id: "tag", src: "<[^>]+>", info: "" }] },
      },
      items: [
        {
          id: 1,
          src: "  <b>打开 https://example.com</b>  \n<skip>",
          name_src: "Alice data:image/png;base64,AAAA",
          dst: "",
          status: "NONE",
        },
        {
          id: 2,
          src: "查看 image.png",
          name_src: null,
          name_dst: "既有译名",
          dst: "",
          status: "NONE",
        },
      ],
    });
    unit.payload.precedings = [{ id: 9, src: "前文 https://prev.example", status: "PROCESSED" }];
    unit.payload.followings = [{ id: 10, src: "后文 https://next.example", status: "NONE" }];
    const snapshot = structuredClone(unit);

    const result = await runner.execute_unit(unit, new AbortController().signal);
    expect(unit).toEqual(snapshot);
    expect(captured[0]?.messages[0]?.content).not.toContain("提示词增强");
    const prompt = captured[0]?.messages[1]?.content as string;
    expect(prompt).toContain("前文 lg-uri/0");
    expect(prompt).toContain("后文 lg-uri/1");
    expect(result.metrics).toEqual({ input_tokens: 4, reasoning_tokens: 2, output_tokens: 5 });
    expect(result.output.items).toMatchObject([
      {
        id: 1,
        dst: "  <b>查看 https://example.com</b>  \n<skip>",
        name_dst: "爱丽丝 data:image/png;base64,AAAA",
        status: "PROCESSED",
      },
      { id: 2, dst: "图片 image.png", name_dst: "既有译名", status: "PROCESSED" },
    ]);
  });

  it("仅姓名条目原样保留正文，缺少期望姓名时保持待处理与既有译文", async () => {
    for (const [src, response_text] of [
      ["「…………」", ""],
      ["", "模型添加的正文"],
    ] as const) {
      const result = await new TranslationWorkUnitRunner(
        template_root,
        create_llm({
          response_result: JSON.stringify({ id: 0, actor: "眼镜美少女", text: response_text }),
        }),
      ).execute_unit(
        create_unit({
          items: [
            { id: 1, src, name_src: "眼鏡の美少女", dst: "", status: "NONE", text_type: "KAG" },
          ],
        }),
        new AbortController().signal,
      );
      expect(result.output.items).toMatchObject([
        { dst: src, name_dst: "眼镜美少女", status: "PROCESSED" },
      ]);
    }

    const missing = await new TranslationWorkUnitRunner(
      template_root,
      create_llm({ response_result: '{"id":0,"actor":null,"text":"你好"}' }),
    ).execute_unit(
      create_unit({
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
    expect(missing.output.items).toMatchObject([
      { dst: "旧译文", name_dst: "旧译名", status: "NONE" },
    ]);
  });

  it("乱序响应按请求 ID 独立提交，缺失、重复、未知与空白只影响对应条目", async () => {
    const result = await new TranslationWorkUnitRunner(
      template_root,
      create_llm({
        response_result: [
          { id: 2, text: "译文丙" },
          { id: 1, text: "候选乙" },
          { id: 99, text: "未知" },
          { id: 0, text: "译文甲" },
          { id: 1, text: "重复乙" },
          { id: 3, text: " " },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n"),
      }),
    ).execute_unit(
      create_unit({
        items: ["甲", "乙", "丙", "丁", "戊"].map((src, i) => ({
          id: 101 + i,
          src,
          dst: "",
          status: "NONE",
        })),
      }),
      new AbortController().signal,
    );
    expect(result.outcome).toBe("success");
    expect(result.logs[0]?.level).toBe("warning");
    expect(result.output.items).toMatchObject([
      { id: 101, dst: "译文甲", status: "PROCESSED" },
      { id: 102, dst: "", status: "NONE" },
      { id: 103, dst: "译文丙", status: "PROCESSED" },
      { id: 104, dst: "", status: "NONE" },
      { id: 105, dst: "", status: "NONE" },
    ]);
  });

  it("术语按预处理前原文与姓名激活并忽略空译文；全局关闭时普通与专用模型均不注入", async () => {
    const captured: LLMRequestBody[] = [];
    const res = await new TranslationWorkUnitRunner(
      template_root,
      create_llm({ response_result: '{"id":0,"actor":"爱丽丝","text":"生命值"}' }, captured),
    ).execute_unit(
      create_unit({
        config_overrides: { prompt_enhancement_enable: false },
        quality: {
          glossary: {
            enabled: true,
            entries: [
              { entry_id: "hp", src: "HP", dst: "生命值", info: "", case_sensitive: true },
              { entry_id: "mana", src: "Mana", dst: "魔力", info: "", case_sensitive: true },
              { entry_id: "alice", src: "Alice", dst: "爱丽丝", info: "", case_sensitive: false },
              { entry_id: "empty", src: "HP", dst: "   ", info: "", case_sensitive: true },
            ],
          },
          pre_replacement: {
            enabled: true,
            entries: [
              { entry_id: "hp", src: "HP", dst: "Mana", regex: false, case_sensitive: true },
            ],
          },
        },
        items: [{ id: 1, src: "HP", name_src: "Alice", dst: "", status: "NONE" }],
      }),
      new AbortController().signal,
    );
    const prompt = captured[0]?.messages[1]?.content as string;
    expect(prompt).toContain("HP -> 生命值");
    expect(prompt).toContain("Alice -> 爱丽丝");
    expect(prompt).not.toContain("Mana -> 魔力");
    expect(prompt).not.toContain("HP ->    ");
    expect(res.logs[0]?.content.summary.join("\n")).toContain("HP -> 生命值");

    for (const provider of ["custom", "sakura", "index-translate", "hy-mt3"]) {
      const reqs: LLMRequestBody[] = [];
      await new TranslationWorkUnitRunner(
        template_root,
        create_llm(
          { response_result: provider === "custom" ? '{"id":0,"text":"译文"}' : "译文" },
          reqs,
        ),
      ).execute_unit(
        create_unit({
          model: { provider },
          src: "HP",
          quality: {
            glossary: {
              enabled: false,
              entries: [
                { entry_id: "hp", src: "HP", dst: "生命值", info: "", case_sensitive: false },
              ],
            },
          },
        }),
        new AbortController().signal,
      );
      expect(reqs[0]?.messages.at(-1)?.content).not.toContain("生命值");
    }
  });

  it("SakuraLLM 支持保护行跳过、同批姓名去重与单项失败隔离，取消姓名请求不提交半成品", async () => {
    const reqs: LLMRequestBody[] = [];
    const replies = ["准备甲译\n续行\n \n丙译", "虎铁", "  "];
    const runner = new TranslationWorkUnitRunner(template_root, {
      request: async (body) => {
        reqs.push(body);
        return {
          response_result: replies.shift() ?? "",
          response_think: "",
          input_tokens: 2,
          reasoning_tokens: 1,
          output_tokens: 3,
          cancelled: false,
          timeout: false,
        };
      },
    });
    const res = await runner.execute_unit(
      create_unit({
        model: { provider: "sakura", protocol: "openai-responses" },
        quality: {
          text_preserve: {
            mode: "custom",
            entries: [{ entry_id: "tag", src: "<[^>]+>", info: "" }],
          },
          pre_replacement: {
            enabled: true,
            entries: [
              { entry_id: "s", src: "甲", dst: "准备甲", regex: false, case_sensitive: true },
            ],
          },
        },
        items: [
          { id: 1, src: "<skip>", name_src: "虎鉄", dst: "", name_dst: "旧", status: "NONE" },
          {
            id: 2,
            src: "\n\n  甲  \r\n\r\n续行\n　",
            name_src: "虎鉄",
            dst: "旧",
            name_dst: "旧",
            status: "NONE",
          },
          { id: 3, src: "乙", name_src: "虎鉄", dst: "旧", name_dst: "旧", status: "NONE" },
          {
            id: 4,
            src: "\n丙\n<skip>",
            name_src: "美咲",
            dst: "旧",
            name_dst: "旧",
            status: "NONE",
          },
        ],
      }),
      new AbortController().signal,
    );
    expect(reqs).toHaveLength(3);
    expect(reqs[0]?.messages[0]?.content).toMatch(/\n准备甲\n续行\n乙\n丙$/u);
    expect(res.output.items).toMatchObject([
      { id: 1, dst: "<skip>", name_dst: "虎铁", status: "PROCESSED" },
      { id: 2, dst: "\n\n  准备甲译  \n\n续行\n　", name_dst: "虎铁", status: "PROCESSED" },
      { id: 3, dst: "旧", name_dst: "旧", status: "NONE" },
      { id: 4, dst: "旧", name_dst: "旧", status: "NONE" },
    ]);
    expect(res.metrics).toEqual({ input_tokens: 6, reasoning_tokens: 3, output_tokens: 9 });

    // 取消姓名请求立即停止并不提交半条译文
    let calls = 0;
    const stopped = await new TranslationWorkUnitRunner(template_root, {
      request: async () => ({
        response_result: "正文译文",
        response_think: "",
        input_tokens: 1,
        reasoning_tokens: 0,
        output_tokens: 1,
        cancelled: ++calls === 2,
        timeout: false,
      }),
    }).execute_unit(
      create_unit({
        model: { provider: "sakura", protocol: "openai-responses" },
        items: [
          { id: 1, src: "こんにちは", name_src: "虎鉄", dst: "", status: "NONE" },
          { id: 2, src: "", name_src: "美咲", dst: "", status: "NONE" },
        ],
      }),
      new AbortController().signal,
    );
    expect(calls).toBe(2);
    expect(stopped).toMatchObject({
      outcome: "stopped",
      output: { items: [] },
      metrics: { input_tokens: 2, output_tokens: 2 },
    });
  });

  it("日志记录耗时、分离思考/规则分析/译文并保留正文同名 why 标签", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1000));
    const res = await new TranslationWorkUnitRunner(template_root, {
      request: async () => {
        vi.setSystemTime(new Date(3500));
        return {
          response_think: "真实思考链",
          response_result: '<why>[约束]：保持行数</why>\n{"id":0,"text":"<why>正文</why>"}',
          input_tokens: 4,
          reasoning_tokens: 0,
          output_tokens: 5,
          cancelled: false,
          timeout: false,
        };
      },
    }).execute_unit(create_unit({}), new AbortController().signal);

    expect(res.logs[0]?.content.summary.join("\n")).toContain("任务耗时 2.50 秒");
    expect(res.logs[0]?.content).toMatchObject({
      started_at: "1970-01-01T00:00:01.000Z",
      ended_at: "1970-01-01T00:00:03.500Z",
    });
    expect(read_translation_log(res.logs[0]).sections).toEqual([
      { title: t("app.log.thinking_process"), text: "真实思考链" },
      { title: t("app.log.rule_analysis"), text: "[约束]：保持行数" },
      { title: t("app.log.model_response"), text: '{"id":0,"text":"<why>正文</why>"}' },
    ]);
    expect(res.output.items).toMatchObject([{ dst: "<why>正文</why>", status: "PROCESSED" }]);
  });

  it("请求异常、超时、无法解析与未闭合分析均返回 failed 并保留诊断日志", async () => {
    const err_res = await new TranslationWorkUnitRunner(
      template_root,
      create_llm({
        request_error: {
          name: "ProviderError",
          message: "供应商爆炸",
          stack: "ProviderError: 供应商爆炸\n at req",
          context: { provider: "openai-compatible" },
        },
      }),
    ).execute_unit(create_unit({}), new AbortController().signal);
    expect(err_res.outcome).toBe("failed");
    expect(err_res.logs[0]).toMatchObject({
      level: "error",
      error: { name: "ProviderError", message: "供应商爆炸" },
    });
    expect(err_res.logs[0]?.content.summary.join("\n")).toContain("供应商爆炸");
    expect(err_res.logs[0]?.content.summary.join("\n")).not.toContain("ProviderError:");

    for (const overrides of [
      { timeout: true },
      { response_result: "not a json response" },
      { response_result: '<why>决策\n{"id":0,"text":"候选译文"}' },
    ]) {
      const r = await new TranslationWorkUnitRunner(
        template_root,
        create_llm(overrides),
      ).execute_unit(create_unit({}), new AbortController().signal);
      expect(r.outcome).toBe("failed");
      expect(r.output.items).toMatchObject([{ dst: "", status: "NONE" }]);
      expect(r.logs[0]?.level).toBe("error");
    }
  });
});
