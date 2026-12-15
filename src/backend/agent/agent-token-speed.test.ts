import { describe, expect, it } from "vitest";

import { AgentTokenSpeed } from "./agent-token-speed";

describe("AgentTokenSpeed", () => {
  it("忽略空增量，按发布间隔累计分片，停顿计入下一批耗时", () => {
    const speed = new AgentTokenSpeed();
    speed.record("", 0);
    speed.record("a", 500);
    speed.record("bcd", 600);
    expect(speed.measure(700)).toBe(5);
    speed.record("abcd", 2700);
    expect(speed.measure(2700)).toBe(0.5);
    expect(speed.finish_round(3000)).toBe(0.8);
  });
  it("按响应校准均值、缺失 usage 保留估算、尾部结算且无耗时返回 null", () => {
    const speed = new AgentTokenSpeed();
    speed.record("abcd", 0);
    expect(speed.measure(0)).toBe(10);
    speed.record("abcd", 500);
    speed.finish_response(1000, 100);
    speed.record("你好世界", 10_000);
    speed.finish_response(11_000, 0);
    expect(speed.finish_round(20_000)).toBe(51.5);
    speed.record("abcd", 30_000);
    speed.finish_response(31_000, 47);
    expect(speed.finish_round(31_000)).toBe(50);

    speed.reset();
    speed.record("abcd", 0);
    speed.measure(0);
    speed.record("abcdefgh", 100);
    expect(speed.finish_round(200)).toBe(15);
    speed.reset();
    speed.record("abcd", 1000);
    expect(speed.finish_round(1000)).toBeNull();
  });
});
