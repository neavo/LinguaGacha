import { Writable } from "node:stream";
import { expect, it } from "vitest";
import { flush_cli_output } from "./cli-output";

it("进程退出前等待管道中尚未写完的终态事件", async () => {
  const written: string[] = [];
  const pipe = new Writable({
    write(chunk: Buffer, _encoding, done) {
      setImmediate(() => {
        written.push(chunk.toString());
        done();
      });
    },
  });
  pipe.write("finished\n");
  await flush_cli_output(pipe);
  expect(written.join("")).toBe("finished\n");
});
