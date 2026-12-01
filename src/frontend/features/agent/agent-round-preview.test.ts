import { expect, it } from "vitest";
import { truncate_notification_text } from "./agent-round-preview";

it("通知长度计入省略号并保留完整 Unicode 码点", () => {
  expect(truncate_notification_text("😀".repeat(160))).toBe("😀".repeat(160));
  expect(truncate_notification_text("😀".repeat(161))).toBe("😀".repeat(159) + "…");
});
