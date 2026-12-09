import { describe, expect, it } from "vitest";

import {
  is_json_record,
  read_json_boolean,
  read_json_integer,
  read_json_number,
  read_json_record,
  read_json_string,
} from "./json";

describe("JSON 领域值", () => {
  it("仅接受非空且非数组的对象载荷", () => {
    const record = { ok: true };

    expect(is_json_record(record)).toBe(true);
    expect(read_json_record(record)).toEqual(record);
    expect(is_json_record(null)).toBe(false);
    expect(read_json_record(null)).toEqual({});
    expect(is_json_record(["not-record"])).toBe(false);
    expect(read_json_record(["not-record"])).toEqual({});
  });

  it.each([
    [4.8, 4.8, 4],
    ["7", 7, 7],
    [" 1.8 ", 1.8, 1],
  ])("读取有限数值 %j，只在需要整数时截断", (value, number, integer) => {
    expect(read_json_number(value, 2)).toBe(number);
    expect(read_json_integer(value, 2)).toBe(integer);
  });

  it("拒绝会被 JavaScript 隐式转换的值与非有限数值", () => {
    for (const value of [" ", false, [], null, Infinity, "invalid"]) {
      expect(read_json_number(value, 2.5)).toBe(2.5);
    }
    expect(read_json_integer(" ", 2.5)).toBe(2.5); // 回退值保持原样。
  });

  it.each([
    [true, false, true],
    [0, true, false],
    [" 1 ", false, true],
    ["false", true, false],
    ["invalid", true, true],
  ])("将持久化边界值 %j 收窄为布尔值 %j", (value, fallback, expected) => {
    expect(read_json_boolean(value, fallback)).toBe(expected);
  });

  it("仅将标量值转为字符串，拒绝对象、数组、空值与非有限数值", () => {
    expect(read_json_string("abc", "fallback")).toBe("abc");
    expect(read_json_string("", "fallback")).toBe("");
    expect(read_json_string(42, "fallback")).toBe("42");
    expect(read_json_string(false, "fallback")).toBe("false");
    for (const value of [null, undefined, {}, ["a"], Number.NaN, Infinity]) {
      expect(read_json_string(value, "fallback")).toBe("fallback");
    }
    expect(read_json_string(undefined)).toBe("");
  });
});
