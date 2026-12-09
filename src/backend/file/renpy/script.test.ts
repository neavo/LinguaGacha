import { setImmediate } from "node:timers";
import { expect, it } from "vitest";
import {
  compiled_slots,
  dictionary,
  object,
  opcode,
  strings_fixture,
  tuple,
} from "../../../test/renpy-fixture";
import { read_compiled } from "./compiled";
import { class_name, pickle_string } from "./pickle";
import {
  menu_item_lines,
  script_codes,
  script_consumers,
  script_excluded,
  script_identities,
  statement_identity,
} from "./script";

it.each(["排除子图", "身份", "代码上下文", "消费者"] as const)(
  "%s遍历中响应取消",
  async (stage) => {
    const slots = await read_compiled(
      strings_fixture(
        Array.from({ length: 2048 }, (_, index) => ({
          language: null,
          old: String(index),
          text: String(index),
        })),
      ),
    );
    const controller = new AbortController();
    const reason = new Error("cancel graph traversal");
    setImmediate(() => controller.abort(reason));
    const signal = controller.signal;
    const task =
      stage === "排除子图"
        ? script_excluded(slots, signal)
        : stage === "身份"
          ? script_identities(slots, new Set(), signal)
          : stage === "代码上下文"
            ? script_codes({ slots }, new Map(), signal)
            : script_consumers(slots[0]!.graph.root, new Map(), signal);
    await expect(task.then(() => "completed")).rejects.toBe(reason);
  },
);

it("菜单项行号按子块首行和前项推导", async () => {
  const pass = (line: number) => object("Pass", dictionary({ linenumber: opcode(0x4b, line) }));
  const item = (label: string, block: Buffer) =>
    tuple(pickle_string(label), pickle_string("True"), block);
  const menu = object(
    "Menu",
    dictionary({
      linenumber: opcode(0x4b, 10),
      items: tuple(
        item("Caption", opcode(0x4e)),
        item("A", tuple(pass(13))),
        item("B", tuple(pass(16), pass(17))),
        item("After", opcode(0x4e)),
      ),
    }),
  );
  const nodes = (await read_compiled(compiled_slots([[menu]])))[0]!.graph.nodes;
  expect(await menu_item_lines(nodes.find((n) => class_name(n) === "renpy.ast.Menu")!)).toEqual([
    11, 12, 15, 18,
  ]);
});

it("身份协调在正文不符、语言不符、重复或混合稳定身份时保留原身份", async () => {
  const dialogue = (cls: string, fields: Record<string, Buffer> = {}) =>
    object(
      cls,
      dictionary({
        filename: pickle_string("game/dialogue.rpy"),
        linenumber: opcode(0x4b, 10),
        what: pickle_string("Dialogue"),
        ...fields,
      }),
    );

  const cases: ReadonlyArray<readonly [Buffer[], Buffer[]]> = [
    [[dialogue("TranslateSay")], [dialogue("TranslateSay")]],
    [[dialogue("Say")], [dialogue("TranslateSay", { what: pickle_string("Different") })]],
    [[dialogue("Say")], []],
    [[dialogue("Say")], [dialogue("TranslateSay", { language: pickle_string("translated") })]],
    [
      [dialogue("Say")],
      [
        object(
          "Translate",
          dictionary({
            language: pickle_string("translated"),
            block: tuple(dialogue("TranslateSay")),
          }),
        ),
      ],
    ],
    [[dialogue("Say")], [dialogue("TranslateSay"), dialogue("TranslateSay")]],
    [
      [dialogue("Say", { name: tuple(pickle_string("stable"), opcode(0x4b, 7)) })],
      [dialogue("TranslateSay")],
    ],
  ];
  for (const [first, second] of cases) {
    const slots = await read_compiled(compiled_slots([first, second]));
    const identities = await script_identities(slots);
    const original = slots.flatMap((slot) =>
      slot.graph.nodes.flatMap((node) => {
        const id = statement_identity(node);
        return id === null ? [] : [[node, id] as const];
      }),
    );
    expect([...identities]).toEqual(original);
  }
});
