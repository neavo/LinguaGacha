import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { remove, rename } from "@lg/utils/fs";
import { execute, ffmpeg_path, inspect } from "./ffmpeg.mjs";
import { python } from "./inference.mjs";
import { locate_source, read_package_manifest } from "./media.mjs";

const DURATION_TOLERANCE = 0.15; // MP4 封装取整允许的时长差（秒）。
const script = new URL("./visualize.py", import.meta.url);

/**
 * 用包内来源身份找回原音频，以技能自带背景和已生成的双语 ASS 合成成片。
 * `source` 是含 `media.json` 的包目录或工作目录，`fonts` 传 `ws.fontsDirectory`。
 */
export async function visualize({ source, bilingual, fonts, output }) {
  const manifest = await read_package_manifest(path.join(source, "media.json"));
  if (manifest.video !== null) throw new Error("纯音频资产才能生成可视化成片");
  const audio = await locate_source(manifest.source);
  const { track } = manifest.source;
  const info = await inspect(audio);
  if (info.video !== null) throw new Error("Visualization requires audio-only media.");
  if (!Number.isInteger(track) || !info.audio[track])
    throw new Error(`Audio track ${track} does not exist.`);
  output = path.resolve(output);
  const inputs = {
    source: path.resolve(audio),
    background: fileURLToPath(new URL("../assets/audio-background.webp", import.meta.url)),
    subtitles: path.resolve(bilingual),
  };
  // 比较真实路径，避免经符号链接指定了输入文件。
  const identity = (file) => {
    const resolved = existsSync(file) ? realpathSync(file) : file;
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const output_identity = identity(output);
  if (Object.values(inputs).some((file) => identity(file) === output_identity))
    throw new Error("Output must not replace an input file.");
  await mkdir(path.dirname(output), { recursive: true });
  const directory = await mkdtemp(path.join(path.dirname(output), ".lg-visualize-"));
  try {
    const job = path.join(directory, "job.json");
    await writeFile(
      job,
      JSON.stringify({
        ...inputs,
        fonts: path.resolve(fonts),
        track,
        ffmpeg: ffmpeg_path(),
      }),
    );
    await execute(python(), ["-I", "-B", "-X", "utf8", fileURLToPath(script), job]);
    const temporary = path.join(directory, "result.mp4");
    const result = JSON.parse(await readFile(path.join(directory, "result.json"), "utf8"));
    const checked = await inspect(temporary);
    if (
      checked.video === null ||
      checked.audio.length !== 1 ||
      Math.abs(checked.duration - result.duration) > DURATION_TOLERANCE
    )
      throw new Error("Visualization output has an invalid picture, audio stream or duration.");
    await rename(temporary, output); // 同一文件系统原子替换，检查失败时旧成片仍在。
    return { ...result, output };
  } finally {
    await remove(directory, { recursive: true, force: true });
  }
}
