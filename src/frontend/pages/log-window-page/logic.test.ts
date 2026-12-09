import { describe, expect, it } from "vitest";
import type { LogEntry } from "@frontend/app/desktop/desktop-api";
import {
  filter_log_entries,
  sort_log_entries_latest_first,
} from "@frontend/pages/log-window-page/logic";

function build_event(overrides: Partial<LogEntry>): LogEntry {
  return {
    id: "log-1",
    date: "20260426",
    revision: "rev",
    line: 1,
    created_at: "2026-04-26T08:30:15.000+00:00",
    level: "info",
    source: "test",
    message_preview: "hello",
    message_length: 5,
    ...overrides,
  };
}

describe("log-window logic", () => {
  it("按位置倒序排列并支持按级别、关键词与正则过滤", () => {
    const events = [
      build_event({ id: "log-1", line: 1, level: "info", message_preview: "ready 12" }),
      build_event({ id: "log-3", line: 3, level: "error", message_preview: "task boom" }),
      build_event({ id: "log-2", line: 2, level: "info", message_preview: "ready 99" }),
    ];
    expect(sort_log_entries_latest_first(events).map((e) => e.id)).toEqual([
      "log-3",
      "log-2",
      "log-1",
    ]);
    expect(
      filter_log_entries({ events, level_filter: "error", keyword: "task" }).map((e) => e.id),
    ).toEqual(["log-3"]);
    expect(
      filter_log_entries({
        events,
        level_filter: "all",
        keyword: "ready\\s+9\\d",
        is_regex: true,
      }).map((e) => e.id),
    ).toEqual(["log-2"]);
  });
});
