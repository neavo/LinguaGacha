import { expect, it, vi } from "vitest";
import { create_text_resolver } from "../../shared/i18n";
import { format_log_readable_text, type LogAppendPayload } from "../../shared/log";
import { log_batch_request_failure } from "./batch-task-log";

const t = create_text_resolver("zh-CN");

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
