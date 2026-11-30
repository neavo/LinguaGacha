import { expect, it, vi } from "vitest";
import { compiled_nodes, dictionary, object, opcode, tuple } from "../../../test/renpy-fixture";
import { write_zip } from "../../../test/zip-fixture";
import { GAME_METADATA_MEMBER, read_game_container } from "../shared/game/format";
import { read_renpy_metadata } from "./item";
import { pickle_string } from "./pickle";
import { read_renpy_projections } from "./readable";
import { create_renpy_adapter } from "./renpy-format";

type Projection = {
  strings: {
    key: string;
    text: string;
    write_mode: string;
    line: number | null;
    source_line: number | null;
  }[];
};

/** 第 3 行起的 Python 块与同在第 7 行的两句对白（三引号对白拆分），行号来自编译数据。 */
function lines_fixture(): Buffer {
  const identity = (serial: number) =>
    tuple(pickle_string("game/lines.rpy"), opcode(0x4b, 1), opcode(0x4b, serial));
  const code = object(
    "PyCode",
    tuple(
      opcode(0x4b, 1),
      pickle_string("\nx = f'{n}'\ny = Text('Hi')"),
      tuple(pickle_string("game/lines.rpy"), opcode(0x4b, 3)),
      pickle_string("exec"),
    ),
  );
  return compiled_nodes([
    object("Python", dictionary({ name: identity(1), linenumber: opcode(0x4b, 3), code })),
    object(
      "Say",
      dictionary({
        name: identity(2),
        linenumber: opcode(0x4b, 7),
        who: pickle_string("e"),
        what: pickle_string("Hello"),
      }),
    ),
    object(
      "Say",
      dictionary({
        name: identity(3),
        linenumber: opcode(0x4b, 7),
        who: pickle_string("e"),
        what: pickle_string("World"),
      }),
    ),
  ]);
}

it("可读视图按原行号还原脚本，字符串的视图行与原稿行分开给出，键与条目一致", async () => {
  const file = "game/lines.rpyc";
  const container = write_zip(
    new Map<string, string | Uint8Array>([
      [file, lines_fixture()],
      ["game/script_version.txt", "(8, 3, 0)\n"],
      [
        GAME_METADATA_MEMBER,
        JSON.stringify({
          schema: "linguagacha-renpy-1",
          engine_version: "8.3.0",
          python_major: 3,
          old_substitutions: false,
          common: [],
        }),
      ],
    ]),
  );
  const { input } = read_game_container(container, "demo.renpy", true);
  const report = vi.fn();
  const outputs = new Map<string, string>();
  for await (const [name, bytes] of read_renpy_projections(input, report))
    outputs.set(name, Buffer.from(bytes).toString());
  expect(report).not.toHaveBeenCalled();
  expect([...outputs.keys()].sort()).toEqual([file + ".reference.json", file + ".reference.rpy"]);

  const script = outputs.get(file + ".reference.rpy")!.split("\n");
  expect(script.slice(2, 8)).toEqual([
    "python:",
    "    x = f'{n}'",
    "    y = Text('Hi')",
    "",
    'e "Hello"',
    'e "World"',
  ]);
  const { strings } = JSON.parse(outputs.get(file + ".reference.json")!) as Projection;
  expect(
    strings.map(({ text, write_mode, line, source_line }) => [text, write_mode, line, source_line]),
  ).toEqual([
    ["f'{n}'", "source", 4, 4],
    ["Hi", "text", 5, 5],
    ["Hello", "text", 7, 7],
    ["World", "text", 8, 7],
  ]);

  const read = (await create_renpy_adapter().read_asset(input)).find(
    (entry) => entry.name === file,
  );
  if (!read?.ok) throw new Error("Expected Ren’Py script items");
  expect(strings.map((entry) => entry.key).sort()).toEqual(
    read.read.items.map((item) => read_renpy_metadata(item.extra_field).key).sort(),
  );
});
