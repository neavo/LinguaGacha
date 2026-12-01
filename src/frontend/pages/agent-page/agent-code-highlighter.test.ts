import { expect, it } from "vitest";
import type { HighlightResult } from "streamdown";
import { code } from "./agent-code-highlighter";

/** 通过 Streamdown 的同步与异步入口读取同一个高亮结果。 */
function highlight(source: string, incomplete: boolean): Promise<HighlightResult> {
  return new Promise((resolve) => {
    const cached = code.highlight(
      { code: source, language: "js", themes: code.getThemes(), isIncomplete: incomplete },
      resolve,
    );
    if (cached) resolve(cached);
  });
}

it("流式续写跨行注释时与整块分词的颜色和字符位置一致", async () => {
  const prefix = "/* 多行 🌸\n";
  const text = prefix + "注释结束 */\nconst translated = true;";
  const reference = await highlight(text + "\n", false);
  await highlight(prefix + "注", true);
  const finished = await highlight(text, false);
  expect(finished.tokens).toEqual(reference.tokens.slice(0, -1));
});
