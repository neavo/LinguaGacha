import { expect, it } from "vitest";
import {
  code_fixture,
  compiled_fixture,
  compiled_nodes,
  compiled_slots,
  dictionary,
  extract_fixture,
  menu_fixture as menu,
  menu_option_fixture as option,
  object,
  opcode,
  tuple,
} from "../../../test/renpy-fixture";
import { read_compiled, write_compiled } from "./compiled";
import { read_loading } from "./loading";
import { read_member } from "./member";
import { patch_script } from "./patch";
import { attributes, class_name, node_string, pickle_string, resolve_node } from "./pickle";
import { encode_python } from "./python";
import { PythonSession } from "./python-syntax";
import { script_codes } from "./script";

const fallback_say = (cls: string) =>
  object(
    cls,
    dictionary({
      filename: pickle_string("game/dialogue.rpy"),
      linenumber: opcode(0x4b, 10),
      what: pickle_string("Dialogue"),
    }),
  );

it("多槽位写回保持身份、同步更新 PyExpr FNV-1a 哈希、重复生成稳定且支持回退对白合并", async () => {
  using session = await PythonSession.create();
  for (const layout of ["legacy", "modern"] as const) {
    const bytes = compiled_fixture(layout);
    const script = await extract_fixture(bytes);
    const candidate = script.candidates.find((e) => e.usage === "say")!;
    const output = await patch_script(
      script.member,
      [{ candidate, text: "编译译文🙂" }],
      [],
      session,
    );
    const rendered = await extract_fixture(output);
    expect(
      new Set(
        rendered.candidates.find((e) => e.text === "编译译文🙂")!.coordinates.map((c) => c.slot),
      ),
    ).toEqual(new Set([1, 2]));
    const identities = (val: typeof script) =>
      val.member.slots.flatMap((slot) =>
        slot.graph.nodes
          .filter((n) => n.kind === "object")
          .map((n) => [
            class_name(n),
            ...["name", "_name", "name_serial", "identifier"].map((k) => {
              const f = attributes(n).get(k);
              if (!f) return null;
              const r = resolve_node(f);
              return r.children.length
                ? r.children.map((c) => String(resolve_node(c).value))
                : String(r.value);
            }),
          ]),
      );
    expect(identities(rendered)).toEqual(identities(script));
    expect(
      (await patch_script(script.member, [{ candidate, text: "编译译文🙂" }], [], session)).equals(
        output,
      ),
    ).toBe(true);
    expect(await patch_script(script.member, [], [], session)).toBe(script.member.bytes);
    expect(output.subarray(-16).equals(bytes.subarray(-16))).toBe(false);
  }

  const modern = await extract_fixture(compiled_fixture());
  for (const [original, expected_hash] of [
    ["Raw Caption", 882734746],
    ["Raw Hero", 4244509976],
  ] as const) {
    const output = await extract_fixture(
      await patch_script(
        modern.member,
        [{ candidate: modern.candidates.find((e) => e.text === original)!, text: "新文本🙂" }],
        [],
        session,
      ),
    );
    const hashes = output.member.slots.flatMap((s) =>
      s.graph.nodes
        .filter((n) => n.kind === "object" && class_name(n) === "renpy.astsupport.PyExpr")
        .map((n) => resolve_node(n.args!).children)
        .filter((a) => node_string(a[0]!).includes("65b0"))
        .map((a) => Number(resolve_node(a[4]!).value)),
    );
    expect(hashes).toEqual([expected_hash, expected_hash]);
  }

  const fallback = await extract_fixture(
    compiled_slots([[fallback_say("Say")], [fallback_say("TranslateSay")]]),
  );
  expect(fallback.candidates).toHaveLength(1);
  const patched = await extract_fixture(
    await patch_script(
      fallback.member,
      [{ candidate: fallback.candidates[0]!, text: "译文" }],
      [],
      session,
    ),
  );
  expect(patched.candidates[0]).toMatchObject({
    text: "译文",
    coordinates: [{ slot: 1 }, { slot: 2 }],
  });
});

it("共享容器与共享源码按完整写回组校验，纯字符串 memo 独立可译，不完整槽位拒绝写回", async () => {
  using session = await PythonSession.create();
  const shared_code = object(
    "PyCode",
    tuple(opcode(0x4b, 1), pickle_string('"Shared"'), tuple(), pickle_string("eval")),
  );
  const define = (name: string, code: Buffer) =>
    object("Define", dictionary({ name: pickle_string(name), varname: pickle_string(name), code }));
  const ok_shared = await extract_fixture(
    compiled_nodes([
      define("config.name", Buffer.concat([shared_code, opcode(0x71, 0)])),
      define("config.window_title", opcode(0x68, 0)),
    ]),
  );
  expect(ok_shared.candidates[0]!.owners).toHaveLength(2);
  expect(
    (
      await extract_fixture(
        await patch_script(
          ok_shared.member,
          [{ candidate: ok_shared.candidates[0]!, text: "共同标题" }],
          [],
          session,
        ),
      )
    ).candidates.map((e) => e.text),
  ).toEqual(["共同标题"]);
  const bad_shared = await extract_fixture(
    compiled_nodes([
      define("config.name", Buffer.concat([shared_code, opcode(0x71, 0)])),
      define("identifier", opcode(0x68, 0)),
    ]),
  );
  expect(bad_shared.candidates).toEqual([]);
  expect(bad_shared.warnings.some((e) => e.message.includes("shared consumer"))).toBe(true);

  const grouped = await extract_fixture(
    compiled_slots([
      [menu(1, option()), menu(2, option())],
      [menu(1, Buffer.concat([option(), opcode(0x71, 0)])), menu(2, opcode(0x68, 0))],
    ]),
  );
  const cand = grouped.candidates[0]!;
  expect(cand.coordinates).toHaveLength(3);
  await expect(
    patch_script(
      grouped.member,
      [{ candidate: { ...cand, coordinates: cand.coordinates.slice(1) }, text: "x" }],
      [],
      session,
    ),
  ).rejects.toThrow("slot consumer group");
  expect(
    (
      await extract_fixture(
        await patch_script(grouped.member, [{ candidate: cand, text: "共同译文" }], [], session),
      )
    ).candidates.map((e) => e.text),
  ).toEqual(["共同译文"]);

  const opts = (text: Buffer) => tuple(tuple(text, pickle_string("True"), tuple()));
  const memo_only = await extract_fixture(
    compiled_nodes([
      menu(1, opts(Buffer.concat([pickle_string("Shared choice"), opcode(0x71, 0)]))),
      menu(2, opts(opcode(0x68, 0))),
    ]),
  );
  expect(
    (
      await extract_fixture(
        await patch_script(
          memo_only.member,
          [{ candidate: memo_only.candidates[0]!, text: "独立译文" }],
          [],
          session,
        ),
      )
    ).candidates.map((c) => c.text),
  ).toEqual(["独立译文", "Shared choice"]);

  expect(
    (await extract_fixture(compiled_slots([[menu(1, option())], [menu(2, option())]]))).candidates,
  ).toEqual([]);
  const complete = await extract_fixture(compiled_fixture());
  const say = complete.candidates.find((c) => c.usage === "say")!;
  await expect(
    patch_script(
      complete.member,
      [
        {
          candidate: { ...say, coordinates: say.coordinates.filter((c) => c.slot === 1) },
          text: "译文",
        },
      ],
      [],
      session,
    ),
  ).rejects.toThrow(/slot/u);
});

it("代码常量/f-string/相邻区间、Py2 边界、早期 AST 与加载配置改写", async () => {
  using session = await PythonSession.create();
  const dyn = await extract_fixture(
    code_fixture('a = Text(text=prefix + " suffix")\nb = f"Hi {name}" "!"'),
  );
  expect(
    dyn.candidates.map(({ text, usage, write_mode }) => ({ text, usage, write_mode })),
  ).toEqual([
    { text: " suffix", usage: "code", write_mode: "text" },
    { text: 'f"Hi {name}" "!"', usage: "code", write_mode: "source" },
  ]);
  const [frag, fmt] = dyn.candidates;
  const dyn_out = await patch_script(
    dyn.member,
    [
      { candidate: frag!, text: " 后缀" },
      { candidate: fmt!, text: 'f"嗨 {nickname!r}"' },
    ],
    [],
    session,
  );
  expect((await script_codes({ slots: await read_compiled(dyn_out) }))[0]?.source).toBe(
    `a = Text(text=prefix + ${encode_python(" 后缀")})\nb = f"嗨 {nickname!r}"`,
  );
  await expect(
    patch_script(dyn.member, [{ candidate: { ...fmt!, text: 'f"Hi"' }, text: "x" }], [], session),
  ).rejects.toThrow("code span changed");

  const adj_src = "renpy.say(actor(a, b), (u'中文🙂' # kept\r\n '续行')) # outside\r\n";
  const adjacent = await extract_fixture(
    compiled_nodes([
      object(
        "Python",
        dictionary({
          name: tuple(pickle_string("test.rpy"), opcode(0x4b, 1)),
          code: object(
            "PyCode",
            tuple(
              opcode(0x4b, 1),
              Buffer.concat([
                Buffer.from("crenpy.ast\nPyExpr\n"),
                tuple(pickle_string(adj_src), pickle_string("test.rpy"), opcode(0x4b, 1)),
                opcode(0x52),
              ]),
              tuple(pickle_string("test.rpy"), opcode(0x4b, 1)),
              pickle_string("exec"),
            ),
          ),
        }),
      ),
    ]),
  );
  const adj = adjacent.candidates[0]!;
  expect(adj).toMatchObject({ text: "中文🙂续行", usage: "say" });
  const adj_out = await extract_fixture(
    await patch_script(adjacent.member, [{ candidate: adj, text: "新文" }], [], session),
  );
  expect(
    adj_out.member.slots[0]!.graph.nodes.filter(
      (n) => n.kind === "unicode" || n.kind === "bytes",
    ).map(node_string),
  ).toContain('renpy.say(actor(a, b), (u"\\u65b0\\u6587")) # outside\r\n');
  await expect(
    patch_script(
      adjacent.member,
      [
        {
          candidate: {
            ...adj,
            coordinates: adj.coordinates.map((c) => ({ ...c, end: c.start! + 7 })),
          },
          text: "新文",
        },
      ],
      [],
      session,
    ),
  ).rejects.toThrow("code span changed");

  const py2_bytes = compiled_nodes([
    object(
      "Python",
      dictionary({
        name: pickle_string("decode"),
        code: object(
          "PyCode",
          tuple(
            opcode(0x4b, 1),
            pickle_string(String.raw`Text(u"Known"); Text("\u0061")`),
            tuple(),
            pickle_string("exec"),
          ),
        ),
      }),
    ),
  ]);
  const py2 = await extract_fixture(py2_bytes, true);
  expect(py2.candidates.map((e) => e.text)).toEqual(["Known"]);
  expect(py2.warnings[0]?.message).toContain("Ambiguous Python 2");
  expect(
    (
      await extract_fixture(
        await patch_script(
          py2.member,
          [{ candidate: py2.candidates[0]!, text: "确定译文" }],
          [],
          session,
        ),
        true,
      )
    ).candidates[0]?.text,
  ).toBe("确定译文");
  const uncertain = (await extract_fixture(py2_bytes)).candidates.find((e) => e.text === "a")!;
  await expect(
    patch_script(py2.member, [{ candidate: uncertain, text: "unsafe" }], [], session),
  ).rejects.toThrow("code span changed");

  const ast = (name: string, fields: Record<string, Buffer>) =>
    Buffer.concat([
      Buffer.from("c_ast\n" + name + "\n"),
      opcode(0x29, 0x81),
      dictionary(fields),
      opcode(0x62),
    ]);
  const legacy_screen = await extract_fixture(
    compiled_nodes([
      object(
        "Screen",
        dictionary({
          name: pickle_string("legacy"),
          code: object(
            "PyCode",
            tuple(
              opcode(0x4b, 1),
              ast("Module", {
                body: tuple(
                  ast("Call", {
                    func: ast("Name", { id: pickle_string("text") }),
                    args: tuple(ast("Str", { s: pickle_string("Legacy caption") })),
                  }),
                ),
              }),
              tuple(pickle_string("game/legacy.rpy"), opcode(0x4b, 1)),
              pickle_string("exec"),
            ),
          ),
        }),
      ),
    ]),
  );
  expect(
    (
      await extract_fixture(
        await patch_script(
          legacy_screen.member,
          [{ candidate: legacy_screen.candidates[0]!, text: "旧界面译文" }],
          [],
          session,
        ),
      )
    ).candidates[0]!.text,
  ).toBe("旧界面译文");

  const data = (
    await read_compiled(
      code_fixture(
        "config.force_archives = (True)\nprevious = config.force_archives\nconfig.force_archives = False",
      ),
    )
  )[0]!.data;
  const member = await read_member(
    write_compiled(
      compiled_fixture(),
      [1, 2].map((slot) => ({ slot, data })),
    ),
    false,
  );
  const loading = await read_loading(member, "game/test.rpyc", { archives: "top-level" }, session);
  const output = await patch_script(member, [], loading.changes, session);
  const expected =
    "config.force_archives = False\nprevious = config.force_archives\nconfig.force_archives = False";
  expect((await script_codes({ slots: await read_compiled(output) })).map((c) => c.source)).toEqual(
    [expected, expected],
  );
  await expect(
    patch_script(
      member,
      [],
      loading.changes.map((c) => ({ ...c, original: "False" })),
      session,
    ),
  ).rejects.toThrow("loading span changed");
});
