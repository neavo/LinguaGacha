import { Writable } from "node:stream";
import { expect, it } from "vitest";
import { format_agent_translation_request } from "../shared/agent-input-steps";
import { create_text_resolver } from "../shared/i18n";
import { build_cli_help, flush_cli_output } from "./cli-output";

it("帮助按原顺序展示与实际翻译共用的中英文指令", () => {
  const help = build_cli_help().replace(/^  /gmu, "");
  for (const locale of ["zh-CN", "en-US"] as const) {
    const request = format_agent_translation_request(create_text_resolver(locale), ["<path>"]);
    expect(help).toContain(request.text);
  }
});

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
