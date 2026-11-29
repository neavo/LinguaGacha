import { setImmediate } from "node:timers/promises";
import { inject, expect, it } from "vitest";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { configure_python_parser, PythonSession } from "./python-syntax";

configure_python_parser(inject("appResources").backendParsersDirectory);

it("UTF-16 坐标覆盖括号、缩进、CRLF 和相邻常量，调用位置来自语法结构", async () => {
  using session = await PythonSession.create();
  const source = "  renpy.say(actor(a, b), (u'中文🙂' # comment\r\n    '续行'))\r\n";
  const facts = await session.analyze({ source, mode: "hide" });
  expect(facts.diagnostics).toEqual([]);
  expect(facts.constants).toHaveLength(1);
  const constant = facts.constants[0]!;
  expect(constant).toMatchObject({
    value: "中文🙂续行",
    call: "renpy.say",
    argument: { kind: "positional", index: 1 },
  });
  expect(source.slice(constant.start, constant.end)).toBe("u'中文🙂' # comment\r\n    '续行'");
  const expression = await session.analyze({ source: " ('🙂' '中') ", mode: "eval" });
  expect(expression.constants[0]).toMatchObject({ start: 2, end: 10, value: "🙂中", whole: true });
});
it.each([
  "print >>out, 'text'\nexec value in scope\nx = `value`\ny = 1L",
  "match value:\n    case 1:\n        text = 'matched'",
])("Python 兼容语法：%s", async (source) => {
  using session = await PythonSession.create();
  expect((await session.analyze({ source, mode: "exec" })).constants).toHaveLength(1);
});
it("加载赋值保留逻辑根与用户条件，字符串和注释不冒充配置访问", async () => {
  using session = await PythonSession.create();
  const facts = await session.analyze({
    source:
      "    config.archives = ['a', 'b']\n    if enabled:\n        config.force_archives = True\n    x = 'config.searchpath' # config.file_open_callback",
    mode: "exec",
  });
  expect(facts.assignments.slice(0, 2)).toMatchObject([
    { target: "config.archives", root: true, value: ["a", "b"] },
    { target: "config.force_archives", root: false, value: true },
  ]);
  expect(facts.references).not.toContain("config.searchpath");
  expect(facts.references).not.toContain("config.file_open_callback");
});
it("动态判断只看字面量到用途位置之间的运算，外层拼接不影响完整参数", async () => {
  using session = await PythonSession.create();
  const source = 'a = _("Hello") + name\nrenpy.say(None, prefix + "text")';
  const facts = await session.analyze({ source, mode: "exec" });
  expect(
    facts.constants.map(({ start, end, call, argument, dynamic }) => ({
      text: source.slice(start, end),
      call,
      argument,
      dynamic,
    })),
  ).toEqual([
    { text: '"Hello"', call: "_", argument: { kind: "positional", index: 0 }, dynamic: false },
    {
      text: '"text"',
      call: "renpy.say",
      argument: { kind: "positional", index: 1 },
      dynamic: true,
    },
  ]);
});

it.each([
  [String.raw`rF'C:\{d}' + 'tail'`, [String.raw`rF'C:\{d}'`], ["tail"]],
  ['f"""第一行\n{a!r:>{w}}"""', ['f"""第一行\n{a!r:>{w}}"""'], []],
  [`("Hello " # note\n f"{name}" '!')`, [`"Hello " # note\n f"{name}" '!'`], []],
  [`f"{d['k']} {f'{y}'}" + "x"`, [`f"{d['k']} {f'{y}'}"`], ["x"]],
])("f-string 记录完整源码范围，嵌套字符串不另行记录：%s", async (expression, spans, values) => {
  using session = await PythonSession.create();
  const source = "x = " + expression;
  const facts = await session.analyze({ source, mode: "exec" });
  expect(facts.formatted.map(({ start, end }) => source.slice(start, end))).toEqual(spans);
  expect(facts.constants.map((token) => token.value)).toEqual(values);
  expect(facts.diagnostics).toEqual([]);
});
it.each(["if True:\npass", "def f():", "'unclosed"])(
  "拒绝容错恢复的无效源码：%s",
  async (source) => {
    using session = await PythonSession.create();
    await expect(session.analyze({ source, mode: "exec" })).rejects.toThrow(
      "Invalid Python syntax",
    );
  },
);
it("解析让出事件循环，取消后同一会话可以重用，独立操作互不占用解析器", async () => {
  using session = await PythonSession.create();
  const controller = new AbortController();
  const pending = session.analyze(
    { source: "x = 'text'\n".repeat(100000), mode: "exec" },
    false,
    controller.signal,
  );
  const rejection = expect(pending).rejects.toThrow("cancelled");
  await setImmediate();
  controller.abort(new Error("cancelled"));
  await rejection;
  expect((await session.analyze({ source: "'reused'", mode: "eval" })).constants[0]?.value).toBe(
    "reused",
  );
  using other = await PythonSession.create();
  const results = await Promise.all([
    session.analyze({ source: "'first'", mode: "eval" }),
    other.analyze({ source: "'second'", mode: "eval" }),
  ]);
  expect(results.map((result) => result.constants[0]?.value)).toEqual(["first", "second"]);
  const cached_cancel = new AbortController();
  const cancellation = setImmediate().then(() =>
    cached_cancel.abort(new Error("cached cancelled")),
  );
  await expect(async () => {
    for (let index = 0; index < 10_000; index++)
      await session.analyze({ source: "'first'", mode: "eval" }, false, cached_cancel.signal);
  }).rejects.toThrow("cached cancelled");
  await cancellation;
});

it("旧式百分号保留可写常量和调用用途，转义反斜线不冒充 Unicode 转义", async () => {
  using session = await PythonSession.create();
  const facts = await session.analyze(
    { source: String.raw`Text(u'Hello %s' % name); x = '\\u0061'`, mode: "exec" },
    true,
  );
  expect(facts.constants).toMatchObject([
    { value: "Hello %s", call: "Text", dynamic: false },
    { value: "\\u0061", dynamic: false },
  ]);
  expect(facts.diagnostics).toEqual([]);
});

it("运行资源缺失报告配置路径，恢复配置后可以继续操作", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-python-missing-"));
  configure_python_parser(temp.path);
  try {
    await expect(PythonSession.create()).rejects.toThrow(
      path.join(temp.path, "node_modules/tree-sitter-python/tree-sitter-python.wasm"),
    );
  } finally {
    configure_python_parser(inject("appResources").backendParsersDirectory);
  }
  using session = await PythonSession.create();
  expect((await session.analyze({ source: "'available'", mode: "eval" })).constants[0]?.value).toBe(
    "available",
  );
});

it("参数绑定区分关键字、确定位置和展开后的未知位置，嵌套调用保持所属关系", async () => {
  using session = await PythonSession.create();
  const facts = await session.analyze(
    {
      source:
        'Text(font="f", text="t"); Text("p", *args, "uncertain", text="known"); Text(inner("nested"))',
      mode: "exec",
    },
    false,
  );
  expect(facts.constants.map(({ value, call, argument }) => ({ value, call, argument }))).toEqual([
    { value: "f", call: "Text", argument: { kind: "keyword", name: "font" } },
    { value: "t", call: "Text", argument: { kind: "keyword", name: "text" } },
    { value: "p", call: "Text", argument: { kind: "positional", index: 0 } },
    { value: "uncertain", call: "Text", argument: undefined },
    { value: "known", call: "Text", argument: { kind: "keyword", name: "text" } },
    { value: "nested", call: "inner", argument: { kind: "positional", index: 0 } },
  ]);
});

it("会话复用分析事实，模式和 Python 代际分别缓存", async () => {
  using session = await PythonSession.create();
  const input = { source: "'hello'", mode: "eval" as const };
  const facts = await session.analyze(input, false);
  expect(await session.analyze(input, false)).toBe(facts);
  expect((await session.analyze({ ...input, mode: "exec" }, false)).expression).toBeUndefined();
  const bytes = { source: String.raw`'\u0061'`, mode: "eval" as const };
  expect((await session.analyze(bytes, false)).constants.map((entry) => entry.value)).toEqual([
    "a",
  ]);
  expect((await session.analyze(bytes, true)).constants).toEqual([]);
  using next = await PythonSession.create();
  expect(await next.analyze(input, false)).not.toBe(facts);
});
