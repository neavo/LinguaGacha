import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, inject, it } from "vitest";
import { AgentExecutionRuntime } from "../execution/runtime";
import { AgentWorkspaceRunner } from "../workspace/runtime/runner";
import { AGENT_WORKSPACE_RUN_ROOT } from "../workspace/runtime/policy";
import { AgentPackageSources } from "../package-source";
import { t_main_log } from "../../log/log-text";

it.runIf(process.env.LINGUAGACHA_VISUALIZE_REPORT)(
  "deployed visualization preserves audio, output and cancellation boundaries without recognition models",
  async () => {
    const root = path.resolve(process.env.LINGUAGACHA_VISUALIZE_REPORT!);
    const workspace = path.join(root, "workspace");
    const resources = inject("appResources");
    await mkdir(path.join(workspace, AGENT_WORKSPACE_RUN_ROOT), { recursive: true });
    await writeFile(path.join(workspace, "package.json"), '{"type":"module"}');
    await cp(path.resolve("public/fonts"), path.join(root, "fonts"), { recursive: true });
    const execution = new AgentExecutionRuntime({
      binDirectory: resources.binDirectory,
      agentRuntimeDirectory: resources.agentRuntimeDirectory,
      agentNodeSeedDirectory: resources.agentNodeSeedDirectory,
      agentNpmCliDirectory: resources.agentNpmCliDirectory,
      fontsDirectory: path.join(root, "fonts"),
      executablePath:
        process.env.LINGUAGACHA_TEST_ELECTRON ??
        (createRequire(import.meta.url)("electron") as string),
      electronVersion: createRequire(import.meta.url)("electron/package.json").version as string,
      paths: {
        get_agent_node_root_dir: () => path.join(root, "node"),
        get_agent_models_dir: () => path.join(root, "models"),
        get_agent_media_cache_dir: () => path.join(root, "cache/media"),
        get_aria2_cache_dir: () => path.join(root, "cache/aria2"),
        get_agent_python_root_dir: () => path.join(root, "python"),
        get_agent_preparation_lock_path: () => path.join(root, "node.lock"),
      },
      proxyResolver: { resolveProxy: async () => "DIRECT" },
    });
    const runner = new AgentWorkspaceRunner({
      execution,
      paths: {
        get_agent_user_skill_dir: () => path.join(root, "skills"),
        get_agent_builtin_skill_dir: () => path.join(root, "builtin"),
      },
    });
    const package_sources = new AgentPackageSources({ log: console.log, t: t_main_log }); // 验收使用真实地区判定。
    const visualize_script = JSON.stringify(
      new URL("../../../../builtin/skills/media/scripts/visualize.py", import.meta.url).href,
    );
    let sequence = 0;
    /** 每次调用拥有日志，所有分支共用同一套成片输入。 */
    const run = async (body: string, signal = AbortSignal.timeout(900_000)) => {
      const scriptPath = `${AGENT_WORKSPACE_RUN_ROOT}/visual-${++sequence}.mjs`;
      await writeFile(
        path.join(workspace, scriptPath),
        `
        import { visualize as render } from '@lg/media';
        const script = new URL(${visualize_script});
        const visualize = (source, output, options) => render(script, source, {
          track: 0, background: 'work/background.png', subtitles: 'work/subtitles.ass',
          fonts: ws.fontsDirectory, output, ...options
        });
        ${body}
        `,
      );
      return runner.run(
        {
          workspacePath: workspace,
          scriptPath,
          stdoutPath: `${scriptPath}.stdout.log`,
          stderrPath: `${scriptPath}.stderr.log`,
          timeoutMs: 900_000,
          packageSource: (source_signal) => package_sources.resolve(source_signal),
        },
        signal,
      );
    };
    try {
      const prepared = await run(`
      import { ffmpeg } from '@lg/media';
      import { uv } from '@lg/uv';
      import { npm } from '@lg/npm';
      import fs from 'node:fs/promises';
      import assert from 'node:assert/strict';
      // 成片只需要 FFmpeg 与 Python 包，不准备识别模型。
      await npm.run(['install', '--save-exact', \`ffmpeg-static-electron-v5-\${process.platform}-\${process.arch}@5.2.5\`]);
      await uv.run(['add', 'numpy==2.5.5', 'opencv-python-headless==5.1.0.95']);
      await ffmpeg(['-v','error','-y','-f','lavfi','-i','color=c=white:s=1920x1080','-frames:v','1','work/background.png']);
      await fs.writeFile('work/subtitles.ass', '[Script Info]\\nScriptType: v4.00+\\nPlayResX: 1920\\nPlayResY: 1080\\n[V4+ Styles]\\nFormat: Name, Fontname, Fontsize, PrimaryColour, Alignment\\nStyle: Default,LGBaseFont,48,&H002C2725,2\\n[Events]\\nFormat: Layer, Start, End, Style, Text\\nDialogue: 0,0:00:00.00,0:00:02.00,Default,字幕テスト 한글 Latin\\n');
      const cases = [
        ['aac','sine=frequency=440:duration=2','aac'],
        ['fallback','sine=frequency=440:duration=2','pcm_mulaw'],
        ['short','anullsrc=r=24000:cl=stereo:d=0.02','pcm_s16le'],
        ['surround','anullsrc=r=24000:cl=5.1:d=0.2','aac'],
      ];
      const reports = [];
      for (const [name, input, codec] of cases) {
        const source = 'work/' + name + (codec === 'aac' ? '.m4a' : '.wav');
        await ffmpeg(['-v','error','-y','-f','lavfi','-i',input,'-c:a',codec,source]);
        const output = 'work/' + name + '.mp4';
        const result = await visualize(source, output);
        assert.equal(result.audio, name === 'fallback' ? 'aac' : 'copy');
        await ffmpeg(['-v','error','-i',output,'-f','null','-']);
        reports.push(result);
      }
      await ffmpeg(['-v','error','-y','-i','work/aac.m4a','-f','lavfi','-i','sine=frequency=880:duration=2','-i','work/background.png','-map','0:a:0','-map','1:a:0','-map','2:v:0','-c','copy','-c:a:1','aac','-disposition:v','attached_pic','work/covered.m4a']);
      await visualize('work/covered.m4a','work/selected.mp4',{track:1});
      // 提取裸 AAC，直接比较第二条音轨与成片音轨的编码字节。
      const audio = async (source, track) => {
        const chunks = [];
        await ffmpeg(['-v','error','-i',source,'-map','0:a:'+track,'-c:a','copy','-f','adts','pipe:1'], {
          consume: async (stdout) => { for await (const chunk of stdout) chunks.push(chunk); }
        });
        return Buffer.concat(chunks);
      };
      assert.deepEqual(await audio('work/selected.mp4',0),await audio('work/covered.m4a',1));
      const old = await fs.readFile('work/aac.mp4');
      await assert.rejects(visualize('work/aac.m4a','work/aac.mp4',{background:'work/absent.png'}));
      assert.deepEqual(await fs.readFile('work/aac.mp4'),old);
      await ffmpeg(['-v','error','-y','-stream_loop','-1','-i','work/aac.m4a','-t','1800','-c:a','copy','work/long.m4a']);
      await fs.writeFile('work/report.json',JSON.stringify(reports,null,2));
    `);
      expect(prepared.exitCode).toBe(0);
      const original = await readFile(path.join(workspace, "work/aac.mp4"));
      await expect(
        run("await visualize('work/long.m4a','work/aac.mp4');", AbortSignal.timeout(3000)),
      ).rejects.toThrow();
      expect(await readFile(path.join(workspace, "work/aac.mp4"))).toEqual(original);
      const retried = await run(`
      const result = await visualize('work/aac.m4a','work/aac.mp4');
      console.log(JSON.stringify(result));
    `);
      expect(retried.exitCode).toBe(0);
    } finally {
      package_sources.close();
      await execution.close();
    }
  },
  960_000,
);
