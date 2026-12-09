import { expect, it } from "vitest";
import { read_config_title, read_tyrano_config, write_config_title } from "./config";

it("标题往返保留外围语法，同名配置以末行为准并拒绝非法字符", () => {
  for (const [source, output] of [
    [';System.title = "ゲームの題名";\n', ';System.title = "Game Title";\n'],
    [";System.title = ゲームの題名\n", ";System.title = Game Title\n"],
    [';System.title = "ゲームの題名"; // 注释\n', ';System.title = "Game Title"; // 注释\n'],
  ]) {
    const config = ";projectID = game\n" + source + ";chSpeed = 30\n";
    expect(read_config_title(config)?.value).toBe("ゲームの題名");
    const written = write_config_title(config, "Game Title");
    expect(written).toBe(";projectID = game\n" + output + ";chSpeed = 30\n");
    expect([...read_tyrano_config(written)]).toEqual([
      ["projectID", "game"],
      ["System.title", "Game Title"],
      ["chSpeed", "30"],
    ]);
  }
  expect(write_config_title(";System.title = 旧\n;System.title = 新\n", "New")).toBe(
    ";System.title = 旧\n;System.title = New\n",
  );
  for (const value of ['a"b', "a;b", "a=b", "a//b", "a\nb", " a"])
    expect(() => write_config_title(";System.title = 旧\n", value)).toThrow(/cannot represent/u);
});
