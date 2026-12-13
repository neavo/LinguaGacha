import { afterEach, describe, expect, it, vi } from "vitest";
import {
  confirm_antigravity_risk,
  is_antigravity_risk_open,
  settle_antigravity_risk,
  should_confirm_antigravity_risk,
  subscribe_antigravity_risk,
} from "./antigravity-risk";

afterEach(() => {
  settle_antigravity_risk(false);
});

describe("antigravity-risk", () => {
  it("仅在从其他供应商或空状态切入 Antigravity 时要求确认", () => {
    expect(should_confirm_antigravity_risk("openai", "antigravity")).toBe(true);
    expect(should_confirm_antigravity_risk(null, "antigravity")).toBe(true);
    expect(should_confirm_antigravity_risk(undefined, "antigravity")).toBe(true);
    // 已在 Antigravity 内部换模型/改思考等级、或切往其他供应商均不重复打扰。
    expect(should_confirm_antigravity_risk("antigravity", "antigravity")).toBe(false);
    expect(should_confirm_antigravity_risk("antigravity", "openai")).toBe(false);
    expect(should_confirm_antigravity_risk("openai", null)).toBe(false);
  });

  it("挂起确认时通知订阅者并拒绝并发重入，确认与取消按结果结算", async () => {
    const on_change = vi.fn();
    const unsubscribe = subscribe_antigravity_risk(on_change);
    try {
      const first = confirm_antigravity_risk();
      expect(is_antigravity_risk_open()).toBe(true);
      expect(on_change).toHaveBeenCalledTimes(1);

      // 重入请求直接拒绝且不覆盖当前挂起中的确认框。
      expect(await confirm_antigravity_risk()).toBe(false);
      expect(is_antigravity_risk_open()).toBe(true);

      settle_antigravity_risk(true);
      expect(is_antigravity_risk_open()).toBe(false);
      expect(await first).toBe(true);
      expect(on_change).toHaveBeenCalledTimes(2);

      const second = confirm_antigravity_risk();
      settle_antigravity_risk(false);
      expect(await second).toBe(false);
    } finally {
      unsubscribe();
    }
  });
});
