import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, inject, it } from "vitest";
import { configure_python_parser, PythonSession } from "./python-syntax";

configure_python_parser(inject("appResources").backendParsersDirectory);

it("语法分析提取 UTF-16 坐标、参数绑定、动态标记、f-string 与 Py2/Py3 兼容语法", async () => {
  using session = await PythonSession.create();

  const source = "  renpy.say(actor(a, b), (u'中文🙂' # comment\r\n    '续行'))\r\n";
  const facts = await session.analyze({ source, mode: "hide" });
  expect(facts.diagnostics).toEqual([]);
  expect(facts.constants[0]).toMatchObject({
    value: "中文🙂续行",
    call: "renpy.say",
    argument: { kind: "positional", index: 1 },
  });
  expect(source.slice(facts.constants[0]!.start, facts.constants[0]!.end)).toBe(
    "u'中文🙂' # comment\r\n    '续行'",
  );
  expect(
    (await session.analyze({ source: " ('🙂' '中') ", mode: "eval" })).constants[0],
  ).toMatchObject({
    start: 2,
    end: 10,
    value: "🙂中",
    whole: true,
  });

  // Py2 与 Py3 match 兼容语法。
  for (const compat of [
    "print >>out, 'text'\nexec value in scope\nx = `value`\ny = 1L",
    "match value:\n    case 1:\n        text = 'matched'",
  ]) {
    expect((await session.analyze({ source: compat, mode: "exec" })).constants).toHaveLength(1);
  }

  // 参数绑定、展开后未知位置、动态拼接判定。
  const calls = await session.analyze({
    source:
      'a = _("Hello") + name\nrenpy.say(None, prefix + "text")\nText(font="f", *args, "u", text="k")',
    mode: "exec",
  });
  expect(
    calls.constants.map(({ value, call, argument, dynamic }) => ({
      value,
      call,
      argument,
      dynamic,
    })),
  ).toEqual([
    { value: "Hello", call: "_", argument: { kind: "positional", index: 0 }, dynamic: false },
    { value: "text", call: "renpy.say", argument: { kind: "positional", index: 1 }, dynamic: true },
    { value: "f", call: "Text", argument: { kind: "keyword", name: "font" }, dynamic: false },
    { value: "u", call: "Text", argument: undefined, dynamic: false },
    { value: "k", call: "Text", argument: { kind: "keyword", name: "text" }, dynamic: false },
  ]);

  // f-string 完整源码范围，不拆分嵌套字符串。
  for (const [expr, spans, values] of [
    [String.raw`rF'C:\{d}' + 'tail'`, [String.raw`rF'C:\{d}'`], ["tail"]],
    ['f"""第一行\n{a!r:>{w}}"""', ['f"""第一行\n{a!r:>{w}}"""'], []],
    [`f"{d['k']} {f'{y}'}" + "x"`, [`f"{d['k']} {f'{y}'}"`], ["x"]],
  ] as const) {
    const src = "x = " + expr;
    const f = await session.analyze({ source: src, mode: "exec" });
    expect(f.formatted.map(({ start, end }) => src.slice(start, end))).toEqual(spans);
    expect(f.constants.map((c) => c.value)).toEqual(values);
  }

  // 旧式百分号与反斜线转义。
  const py2 = await session.analyze(
    { source: String.raw`Text(u'Hello %s' % name); x = '\\u0061'`, mode: "exec" },
    true,
  );
  expect(py2.constants).toMatchObject([
    { value: "Hello %s", call: "Text", dynamic: false },
    { value: "\\u0061", dynamic: false },
  ]);
});

it("加载赋值区分根层级、忽略注释与字符串，并拒绝无效语法", async () => {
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

  for (const invalid of ["if True:\npass", "def f():", "'unclosed"]) {
    await expect(session.analyze({ source: invalid, mode: "exec" })).rejects.toThrow(
      "Invalid Python syntax",
    );
  }
});

it("解析响应取消后可重用会话，支持并发会话与按模式/Py代际隔离缓存", async () => {
  using session = await PythonSession.create();
  const controller = new AbortController();
  const pending = session.analyze(
    { source: "x = 'text'\n".repeat(100_000), mode: "exec" },
    false,
    controller.signal,
  );
  const rej = expect(pending).rejects.toThrow("cancelled");
  await setImmediate();
  controller.abort(new Error("cancelled"));
  await rej;

  const input = { source: "'hello'", mode: "eval" as const };
  const cached = await session.analyze(input, false);
  expect(await session.analyze(input, false)).toBe(cached);
  expect((await session.analyze({ ...input, mode: "exec" }, false)).expression).toBeUndefined();
  expect(
    (await session.analyze({ source: String.raw`'\u0061'`, mode: "eval" }, true)).constants,
  ).toEqual([]);

  using other = await PythonSession.create();
  expect(await other.analyze(input, false)).not.toBe(cached);
  const results = await Promise.all([
    session.analyze({ source: "'first'", mode: "eval" }),
    other.analyze({ source: "'second'", mode: "eval" }),
  ]);
  expect(results.map((r) => r.constants[0]?.value)).toEqual(["first", "second"]);
});

it("WASM 运行资源缺失报告配置路径，恢复后可用", async () => {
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
