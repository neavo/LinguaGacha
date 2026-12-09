import { setImmediate } from "node:timers";
import { expect, it } from "vitest";
import {
  code_fixture,
  compiled_nodes,
  compiled_slots,
  dictionary,
  extract_fixture,
  menu_fixture as menu,
  menu_option_fixture as option,
  object,
  opcode,
  strings_fixture,
  tuple,
} from "../../../test/renpy-fixture";
import { extract_script } from "./extract";
import { read_member } from "./member";
import { pickle_string } from "./pickle";
import { PythonSession } from "./python-syntax";

it("纯字符串表提取在开始前或提取中取消时拒绝交付候选", async () => {
  using session = await PythonSession.create();
  const member = await read_member(
    strings_fixture(
      Array.from({ length: 2048 }, (_, index) => ({
        language: null,
        old: String(index),
        text: String(index),
      })),
    ),
    false,
  );
  for (const when of ["before", "during"] as const) {
    const controller = new AbortController();
    const reason = new Error("cancel extraction");
    if (when === "before") controller.abort(reason);
    else setImmediate(() => controller.abort(reason));
    await expect(extract_script(member, session, controller.signal)).rejects.toBe(reason);
  }
});

it("跨槽位诊断去重归类、共享未知消费者阻止开放并准确计算原始行号", async () => {
  const python = (source: string) =>
    object(
      "Python",
      dictionary({
        name: tuple(pickle_string("game/test.rpy"), opcode(0x4b, 1), opcode(0x4b, 1)),
        code: object(
          "PyCode",
          tuple(opcode(0x4b, 1), pickle_string(source), tuple(), pickle_string("exec")),
        ),
      }),
    );
  for (const [source, code] of [
    ["x = b'bytes'", "script_extraction_incomplete"],
    ["x = (", "script_syntax_error"],
  ] as const) {
    const script = await extract_fixture(compiled_slots([[python(source)], [python(source)]]));
    expect(script.warnings).toEqual([
      expect.objectContaining({ code, message: expect.stringContaining("slot 1, 2") }),
    ]);
  }

  // 共享容器的未知消费者阻止写回。
  const shared = Buffer.concat([option(), opcode(0x71, 0)]);
  const unknown = object(
    "UserStatement",
    dictionary({
      name: tuple(pickle_string("game/shared.rpy"), opcode(0x4b, 1), opcode(0x4b, 2)),
      parsed: opcode(0x68, 0),
    }),
  );
  const blocked = await extract_fixture(compiled_nodes([menu(1, shared), unknown]));
  expect(blocked.candidates).toEqual([]);
  expect(blocked.warnings.map((e) => e.message).join("\n")).toMatch(/consumer/u);

  // 代码字面量按源码内换行偏移，对白取语句行号。
  const id = (serial: number) =>
    tuple(pickle_string("game/test.rpy"), opcode(0x4b, 1), opcode(0x4b, serial));
  const lined = await extract_fixture(
    compiled_nodes([
      object(
        "Python",
        dictionary({
          name: id(1),
          code: object(
            "PyCode",
            tuple(
              opcode(0x4b, 1),
              pickle_string('a = 1\nb = Text("Second")'),
              tuple(pickle_string("game/test.rpy"), opcode(0x4b, 10)),
              pickle_string("exec"),
            ),
          ),
        }),
      ),
      object(
        "Say",
        dictionary({ name: id(2), linenumber: opcode(0x4b, 20), what: pickle_string("Line") }),
      ),
    ]),
  );
  expect(Object.fromEntries(lined.candidates.map((e) => [e.text, e.line]))).toEqual({
    Second: 11,
    Line: 20,
  });
});

it("Character 姓名默认资格区分静态与动态（含早期 Python AST）", async () => {
  for (const [expr, usage] of [
    ["Character('Name')", "display"],
    ["Character(_('Name'), dynamic=True)", "code"],
  ] as const) {
    expect((await extract_fixture(code_fixture(`a = ${expr}`))).candidates).toMatchObject([
      { text: "Name", usage },
    ]);
  }

  const ast = (name: string, fields: Record<string, Buffer>) =>
    Buffer.concat([
      Buffer.from("c_ast\n" + name + "\n"),
      opcode(0x29, 0x81),
      dictionary(fields),
      opcode(0x62),
    ]);
  const ref = (name: string) => ast("Name", { id: pickle_string(name) });
  const kw = (name: string, value: Buffer) => ast("keyword", { arg: pickle_string(name), value });
  const lit = ast("Str", { s: pickle_string("Alice") });

  for (const [mode, usage] of [
    ["positional", "display"],
    ["keyword", "display"],
    ["dynamic", "code"],
    ["unknown-kind", "code"],
    ["explicit-static", "display"],
    ["expanded", "code"],
    ["dynamic-marker", "code"],
  ] as const) {
    const name =
      mode === "dynamic-marker" ? ast("Call", { func: ref("_"), args: tuple(lit) }) : lit;
    const keywords: Buffer[] = [];
    if (mode === "keyword") keywords.push(kw("name", name));
    if (mode === "dynamic" || mode === "dynamic-marker") keywords.push(kw("dynamic", ref("True")));
    if (mode === "unknown-kind" || mode === "explicit-static")
      keywords.push(kw("kind", ref("unknown")));
    if (mode === "explicit-static") keywords.push(kw("dynamic", ref("False")));
    const call = ast("Call", {
      func: ref("Character"),
      args: mode === "keyword" ? tuple() : tuple(name),
      keywords: tuple(...keywords),
      ...(mode === "expanded" ? { kwargs: ref("options") } : {}),
    });
    const code = object(
      "PyCode",
      tuple(
        opcode(0x4b, 1),
        ast("Module", { body: tuple(call) }),
        tuple(pickle_string("game/legacy.rpy"), opcode(0x4b, 1)),
        pickle_string("exec"),
      ),
    );
    const script = await extract_fixture(
      compiled_nodes([object("Screen", dictionary({ name: pickle_string("legacy"), code }))]),
      true,
    );
    expect(script.candidates).toMatchObject([{ text: "Alice", usage }]);
  }
});
