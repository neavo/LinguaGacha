import { expect, it } from "vitest";
import { AGENT_IMAGE_MAX_COUNT } from "../../../shared/agent-image";
import { create_image_output } from "./emit-image";

it("按调用顺序保留输出，失败释放槽位，超上限时拒绝", async () => {
  const first_gate = Promise.withResolvers<void>();
  const output = create_image_output(async (path) => {
    if (path === "0") await first_gate.promise;
    if (path === "failed") throw new Error("boom");
    return { data: path, mimeType: "image/jpeg", width: 1, height: 1 };
  });
  const signal = new AbortController().signal;

  const paths = Array.from({ length: AGENT_IMAGE_MAX_COUNT }, (_, i) => String(i));
  await expect(output.emitImage("failed", signal)).rejects.toThrow("boom");
  const pending = paths.map((path) => output.emitImage(path, signal));
  await expect(output.emitImage("overflow", signal)).rejects.toThrow("overflow");
  first_gate.resolve();
  await Promise.all(pending);
  expect(output.read().map(({ path }) => path)).toEqual(paths);
});
