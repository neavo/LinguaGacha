import { describe, expect, it } from "vitest";
import { estimate_text_tokens } from "./token-counter";

describe("estimate_text_tokens", () => {
  it("区分空串与 ASCII 边界，分片截断代理对也不影响累计值", () => {
    expect(estimate_text_tokens("")).toBe(0);
    expect(estimate_text_tokens("\x7f")).toBe(0.25);
    expect(estimate_text_tokens("\x80")).toBe(0.75);
    expect(estimate_text_tokens("\ud83d") + estimate_text_tokens("\ude0a")).toBe(
      estimate_text_tokens("😊"),
    );
  });
});
