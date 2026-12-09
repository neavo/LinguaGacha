import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { VTTFormat } from "./vtt-format";

const format = new VTTFormat({ target_language: "ZH" });

it("保留结构/换行/实体/ruby 双语，处理空译文省略 cue 与零正文文件", async () => {
  const styled =
    "WEBVTT\r\n\r\nSTYLE\r\n::cue { color: red }\r\n\r\nREGION\r\nid:bottom\r\n\r\nNOTE before\r\nkept\r\n\r\nfirst\r\n00:01.000 --> 00:03.000 line:90%\r\n<v Alice><b><00:01.100>Hello</b>, world.\r\nGoodbye.\r\n\r\nNOTE tail\r\nkept\r\n";
  const items = await format.read_from_stream(Buffer.from(styled), "sub.vtt");
  expect(items.map((item) => item.src)).toEqual(["Hello", ", world.\nGoodbye."]);
  items[0]!.status = "PROCESSED";
  items[0]!.dst = "你好\n朋友";
  items[1]!.status = "PROCESSED";
  items[1]!.dst = "，世界。\n再见。";
  const out = format.render_text(styled, items, "sub.vtt");
  expect(out.translated).toContain("<v Alice><b>你好\r\n朋友</b>，世界。\r\n再见。");
  expect(out.translated).not.toContain("<00:01.100>");
  expect(out.bilingual).toContain(
    "<v Alice><b>Hello</b>, world.\r\nGoodbye.</v>\r\n<v Alice><b>你好",
  );
  expect(out.translated.slice(0, styled.indexOf("first"))).toBe(
    styled.slice(0, styled.indexOf("first")),
  );
  expect(out.translated).toMatch(/NOTE tail\r\nkept\r\n$/u);

  // 实体与尖括号往返
  const entity_src = "WEBVTT\n\n00:00.000 --> 00:01.000\nA &amp; B <unknown>\n&nbsp;\nend\n";
  const e_items = await format.read_from_stream(Buffer.from(entity_src), "sub.vtt");
  expect(e_items[0]?.src).toBe("A & B <unknown>\n\u00a0\nend");
  e_items[0]!.status = "PROCESSED";
  const target = "A --> <b> & B\n\u00a0\nend";
  e_items[0]!.dst = target + "\n";
  const e_out = format.render_text(entity_src, e_items, "sub.vtt");
  expect(e_out.translated).toContain("A --&gt; &lt;b&gt; &amp; B");
  expect((await format.read_from_stream(Buffer.from(e_out.translated), "sub.vtt"))[0]?.src).toBe(
    target,
  );

  // ruby 与 lang 展开、暂存未完成不输出
  const ruby_src = "WEBVTT\n\n00:00.000 --> 00:02.000\n<lang ja><ruby>漢<rt>かん</ruby></lang>字\n";
  const r_items = await format.read_from_stream(Buffer.from(ruby_src), "sub.vtt");
  expect(r_items.map((item) => item.src)).toEqual(["漢", "字"]);
  r_items[0]!.status = "NONE";
  r_items[0]!.dst = "暂存译文";
  expect(format.render_text(ruby_src, r_items, "sub.vtt").translated).toBe(ruby_src);
  r_items[0]!.status = "PROCESSED";
  r_items[0]!.dst = "汉";
  const r_out = format.render_text(ruby_src, r_items, "sub.vtt");
  expect(r_out.translated).toContain("<lang zh>汉</lang>字");
  expect(r_out.translated).not.toContain("<rt>");
  expect(r_out.bilingual).toContain("<ruby>漢<rt>かん</rt></ruby>");

  // 部分空译文清空槽位、整块空译文省略 cue、零正文文件原样保留
  const clear_src =
    "WEBVTT\n\nNOTE before\n\nid\n00:00.000 --> 00:02.000\n<b>A</b>B\n\nNOTE tail\n";
  const c_items = await format.read_from_stream(Buffer.from(clear_src), "sub.vtt");
  c_items[0]!.status = "PROCESSED";
  c_items[0]!.dst = "";
  expect(format.render_text(clear_src, c_items, "sub.vtt").translated).toContain("<b></b>B");
  c_items[1]!.status = "PROCESSED";
  c_items[1]!.dst = "";
  expect(format.render_text(clear_src, c_items, "sub.vtt")).toEqual({
    translated: "WEBVTT\n\nNOTE before\n\n\nNOTE tail\n",
    bilingual: clear_src,
  });

  const empty_src = "WEBVTT\n\nSTYLE\n::cue { color: red }\n\n00:00.000 --> 00:01.000\n\nNOTE tail";
  expect(await format.read_from_stream(Buffer.from(empty_src), "empty.vtt")).toEqual([]);
  expect(format.render_text(empty_src, [], "empty.vtt")).toEqual({
    translated: empty_src,
    bilingual: empty_src,
  });
});

it("标签不闭合、时间错误与正文空行在写盘前拒绝", async () => {
  const text = "WEBVTT\n\n00:00.000 --> 00:01.000\nA\n";
  const fresh = await format.read_from_stream(Buffer.from(text), "sub.vtt");
  fresh[0]!.status = "PROCESSED";
  fresh[0]!.dst = "a\n\nb";
  expect(() => format.render_text(text, fresh, "sub.vtt")).toThrow("empty cue line");
  for (const invalid of [text.replace("A\n", "<b>A\n"), text.replace("00:01.000", "00:00.000")])
    await expect(format.read_from_stream(Buffer.from(invalid), "bad.vtt")).rejects.toMatchObject({
      code: "file.invalid_structure",
    });
});

it("Chromium 原生解析保留同标识字幕，并接受逐字降级与双语注音输出", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "linguagacha-vtt-native-"));
  try {
    const source =
      "WEBVTT\n\nSTYLE\n::cue { color: red }\n\ncue\n00:01.000 --> 00:02.000\n<v Alice><b><00:01.100>Hello</b> &amp; <ruby>漢<rt>かん</ruby> <lang en>world</lang>\n\ncue\n00:00.000 --> 00:01.000\nSecond\n";
    const items = await format.read_from_stream(Buffer.from(source), "sub.vtt");
    const translations: Readonly<Record<string, string>> = {
      Hello: "你好",
      漢: "汉",
      world: "世界",
    };
    for (const item of items) {
      if (translations[item.src] === undefined) continue;
      item.status = "PROCESSED";
      item.dst = translations[item.src]!;
    }
    const output = format.render_text(source, items, "sub.vtt");
    const entry = path.join(directory, "main.mjs");
    await fs.writeFile(
      entry,
      `
      import { app, BrowserWindow } from 'electron';
      app.commandLine.appendSwitch('disable-gpu');
      void (async () => {
      await app.whenReady();
      try {
        const window = new BrowserWindow({show:false,webPreferences:{nodeIntegration:false,contextIsolation:true}});
        await window.loadURL('data:text/html,<html><body></body></html>');
        const result = await window.webContents.executeJavaScript(${JSON.stringify(`
          Promise.all(${JSON.stringify([output.translated, output.bilingual])}.map(text => new Promise((resolve,reject) => {
            const video = document.createElement('video');
            const track = document.createElement('track');
            track.kind = 'subtitles';
            const timeout = setTimeout(() => reject(new Error('Subtitle loading timed out')), 5000);
            track.onload = () => {
              clearTimeout(timeout);
              resolve(Array.from(track.track.cues, cue => {
                const body = document.createElement('div');
                body.append(cue.getCueAsHTML());
                return {id:cue.id,start:cue.startTime,end:cue.endTime,text:body.textContent,bold:Array.from(body.querySelectorAll('b'),b=>b.textContent),ruby:body.querySelectorAll('ruby').length};
              }));
            };
            track.onerror = () => { clearTimeout(timeout); reject(new Error('Subtitle loading failed')); };
            video.append(track); document.body.append(video);
            track.track.mode = 'hidden';
            track.src = URL.createObjectURL(new Blob([text], {type:'text/vtt'}));
          })))
        `)});
        console.log('VTT_RESULT:' + JSON.stringify(result));
        app.exit(0);
      } catch(error) { console.error(error); app.exit(1); }
      })();
    `,
    );
    const electron = createRequire(import.meta.url)("electron") as string;
    const environment: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "" };
    delete environment.ELECTRON_RUN_AS_NODE;
    const result = await promisify(execFile)(electron, [entry], {
      env: environment,
      timeout: 15000,
      windowsHide: true,
    });
    const record = result.stdout.split(/\r?\n/u).find((line) => line.startsWith("VTT_RESULT:"));
    expect(record).toBeDefined();
    const parsed = JSON.parse(record!.slice("VTT_RESULT:".length));
    expect(parsed[0]).toEqual([
      { id: "cue", start: 0, end: 1, text: "Second", bold: [], ruby: 0 },
      { id: "cue", start: 1, end: 2, text: "你好 & 汉 世界", bold: ["你好"], ruby: 0 },
    ]);
    expect(parsed[1]).toHaveLength(2);
    expect(parsed[1][1]).toMatchObject({ id: "cue", bold: ["Hello", "你好"], ruby: 1 });
    expect(parsed[1][1].text).toContain("你好 & 汉 世界");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}, 20000);
