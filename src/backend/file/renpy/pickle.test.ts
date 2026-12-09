import { setImmediate } from "node:timers";
import { expect, it } from "vitest";
import { splice } from "../shared/splice";
import { edge_edit, node_string, pickle_string, read_pickle, resolve_node } from "./pickle";

it("共享 memo 的键值可独立修改，不执行 reducer 且拒绝畸形流", async () => {
  const raw = Buffer.from(
    "80027d710028580400000073616d657101680158050000006f7468657271026801752e",
    "hex",
  );
  const entries = resolve_node((await read_pickle(raw)).root).children;
  const edits = [
    edge_edit(entries[0]!, pickle_string("key")),
    edge_edit(entries[1]!, pickle_string("value")),
    edge_edit(entries[2]!, pickle_string("other key")),
  ];
  const output = splice(raw, edits);
  expect(resolve_node((await read_pickle(output)).root).children.map(node_string)).toEqual([
    "key",
    "value",
    "other key",
    "same",
  ]);
  expect(output.subarray(0, edits[0]!.start).equals(raw.subarray(0, edits[0]!.start))).toBe(true);

  const single = await read_pickle(splice(raw, [edge_edit(entries[3]!, pickle_string("译文🙂"))]));
  expect(resolve_node(single.root).children.map(node_string)).toEqual([
    "same",
    "same",
    "other",
    "译文🙂",
  ]);

  expect((await read_pickle(Buffer.from("cos\nsystem\n)R.", "ascii"))).root.kind).toBe("object");
  for (const bad of [
    Buffer.from([0x80, 2, 0xff]),
    Buffer.from([0x68, 1, 0x2e]),
    Buffer.from([0x58, 0xff]),
  ]) {
    await expect(read_pickle(bad)).rejects.toThrow();
  }
});

it("大索引解析让出事件循环并响应取消", async () => {
  const bytes = Buffer.concat([
    Buffer.from([0x80, 2, 0x5d, 0x28]),
    Buffer.alloc(100_000, 0x4e),
    Buffer.from([0x65, 0x2e]),
  ]);
  const controller = new AbortController();
  setImmediate(() => controller.abort());
  await expect(read_pickle(bytes, controller.signal)).rejects.toThrow();
  expect((await read_pickle(bytes)).root.children).toHaveLength(100_000);
});
