import { expect, it, vi } from "vitest";
import { create_text_resolver } from "../../shared/i18n";
import { format_log_readable_text, type LogAppendPayload } from "../../shared/log";
import { log_batch_request_failure, log_batch_task_start } from "./batch-task-log";

const t = create_text_resolver("zh-CN");

it("启动日志分别输出供应商名称与模型标识", () => {
  const append = vi.fn<(entry: LogAppendPayload) => void>();
  log_batch_task_start(
    { append },
    "test",
    {
      provider_name: "My OpenAI",
      name: "gpt-4.1",
      protocol: "openai-responses",
      api_url: "https://api.openai.com/v1",
      model_id: "gpt-4.1",
    },
    t,
  );
  const content = format_log_readable_text({ content: append.mock.calls[0]![0].content });
  expect(content).toContain(`${t("app.log.provider")} - My OpenAI`);
  expect(content).toContain(`${t("app.log.model_id")} - gpt-4.1`);
});

it("请求失败保留调用栈，控制台正文只展示简要原因", () => {
  const append = vi.fn<(entry: LogAppendPayload) => void>();
  const error = { message: "rate limited", stack: "provider stack" };
  log_batch_request_failure({ append }, "test", error, t);
  const entry = append.mock.calls[0]![0];
  expect(entry).toMatchObject({ level: "warning", source: "test", error });
  const text = format_log_readable_text({ content: entry.content, error });
  expect(text).toContain(error.message);
  expect(text).not.toContain(error.stack);
});
