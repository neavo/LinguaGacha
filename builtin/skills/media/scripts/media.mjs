import { access, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import * as generic from "@lg/generic";
import * as sdk from "@lg/media";
import { npm } from "@lg/npm";

import * as pipeline from "./inference.mjs";
import { inspect } from "./ffmpeg.mjs";
import { ASR_LANGUAGES } from "./speech.mjs";

export { ASR_LANGUAGES, inspect };
export { describe_package } from "@lg/media";
export { ffmpeg } from "./ffmpeg.mjs";
export { missing_models, prepare_models } from "./models.mjs";

export const NPM_DEPENDENCIES = [
  `ffmpeg-static-electron-v5-${process.platform}-${process.arch}@5.2.5`,
];
// 两个技能共用 uv 环境。升级 ORT 或 OCR 时，同步更新 `image/scripts/image.mjs` 中相同包的版本。
export const PIP_DEPENDENCIES = [
  "kaldi-native-fbank==1.24.0",
  "numpy==2.5.5",
  "onnxruntime==1.32.0",
  "onnxruntime-ep-webgpu==0.6.0",
  "opencv-python-headless==5.1.0.95",
  "pyclipper==1.4.0",
];

const DURATION_TOLERANCE = 0.05; // 重新指定原文件时允许的时长误差（秒）。
const CUSTOM_RENDERER = "render.mjs"; // 包内可选的定制渲染。
export const load = async (file) => JSON.parse(await readFile(file, "utf8")); // 读取工作目录中的 JSON 材料。
export const read_work_manifest = async (file) => sdk.read_media_work_manifest(await load(file));
export const read_package_manifest = async (file) =>
  sdk.read_media_package_manifest(await load(file));
export const read_items = async (file, duration, video) =>
  sdk.read_media_items(await load(file), duration, video);

/** 旧媒体包只安全展开，字段语义由 Agent 按本技能归一化。 */
export const unpack = generic.unpack;

/** 只有缺失表示尚未生成，权限与其他 IO 错误保留。 */
export async function exists(file) {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

/** 原子发布 JSON，续跑只读取完整结果。 */
export async function save(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = file + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2));
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** 按需安装或升级本技能脚本自己的 npm 依赖。媒体计算依赖见技能「环境与设备」。 */
export async function install(name, range) {
  const missing = npm.missing([`${name}@${range}`]);
  if (missing.length) await npm.run(["install", ...missing]);
}

/** 原文件身份。纳秒用字符串保存，避免 JSON 数字丢失精度。 */
async function identify(file) {
  const details = await stat(file, { bigint: true });
  return {
    path: file,
    size: Number(details.size),
    mtime_ns: String(details.mtimeNs),
  };
}

/** 先校验调用方选择的设备，再准备计算资源。 */
function validate_device(device) {
  if (device !== "auto" && device !== "cpu") throw new Error("device 只接受 auto、cpu");
}

/**
 * 检测完成后替换裁图，由调用者发布清单；清单失败时恢复旧裁图。
 * 计算失败时保留原有裁图。
 */
async function detect(source, directory, options, commit) {
  const staging = path.join(directory, "text.staging");
  const { regions: text, runtime } = await pipeline.scan(source, { out: staging, ...options });
  const crops = path.join(directory, "text");
  const backup = path.join(directory, "text.previous");
  // 清单发布失败时恢复旧裁图，避免原区间编号指向新图片。
  await rm(backup, { recursive: true, force: true });
  const hadCrops = await exists(crops);
  if (hadCrops) await rename(crops, backup);
  try {
    await rename(staging, crops);
    await commit({ text });
  } catch (error) {
    await rm(crops, { recursive: true, force: true });
    if (hadCrops) await rename(backup, crops);
    throw error;
  }
  await rm(backup, { recursive: true, force: true });
  return runtime;
}

/**
 * 以 1 fps 检测并识别画面文字，按位置和内容分段。
 * 区间写入 `media.json` 的 `text`，代表裁图写入 `text/<id>.jpg`。
 * 准备时自动执行。复核已导入的资产时工作目录没有裁图，调用它重新生成。
 * 检测自动选卡，文字识别固定使用 CPU。区间编号和框只在本次结果内有效。
 */
export async function scan(directory, { device = "auto" } = {}) {
  validate_device(device);
  directory = path.resolve(directory);
  const manifestFile = path.join(directory, "media.json");
  const manifest = await read_work_manifest(manifestFile);
  if (manifest.video === null) throw new Error("纯音频素材没有画面");
  const source = await locate_source(manifest.source);
  const runtime = await detect(
    source,
    directory,
    { device, info: await inspect(source) },
    async (fields) => {
      await save(manifestFile, { ...manifest, ...fields });
      Object.assign(manifest, fields);
    },
  );
  return {
    text: manifest.text.length,
    ...(runtime ? { runtime } : {}),
  };
}

/**
 * 准备原文条目与证据，不请求付费模型。有音轨时只支持 `ASR_LANGUAGES` 中的原文语言。
 * 来源身份写入 `media.json` 的 `source`，之后按它找回原文件。
 * 音频识别与画面检测同时运行，各自完成后立即保存，中断后用相同参数续跑。
 * `device` 可选 `auto`（默认，独显/macOS 自动走 WebGPU 并支持降级）或 `cpu`。
 */
export async function prepare(
  source,
  directory,
  { track = 0, language, device = "auto", rerun = [] } = {},
) {
  source = path.resolve(source);
  directory = path.resolve(directory);
  if (!Array.isArray(rerun) || rerun.some((step) => !["speech", "text"].includes(step)))
    throw new Error("rerun 只接受 speech、text");
  validate_device(device);
  const info = await inspect(source);
  if (!Number.isInteger(track) || track < 0 || (info.audio.length && track >= info.audio.length))
    throw new Error("音轨不存在");
  if (info.video === null && !info.audio.length) throw new Error("素材没有音视频流");
  if (info.audio.length && !Object.hasOwn(ASR_LANGUAGES, language))
    throw new Error(
      `本地识别只支持 ${Object.keys(ASR_LANGUAGES).join("、")}，当前原文语言为 ${language}`,
    );
  const identity = {
    ...(await identify(source)),
    track,
    language: language ?? null,
  };
  const manifestFile = path.join(directory, "media.json");
  let manifest;
  if (await exists(manifestFile)) {
    manifest = await read_work_manifest(manifestFile);
    if (Object.entries(identity).some(([key, value]) => manifest.source[key] !== value))
      throw new Error("来源、音轨或语言已变化，请使用新的工作目录");
  } else {
    manifest = {
      source: identity,
      duration: info.duration,
      video: info.video,
    };
    await save(manifestFile, manifest);
  }
  // 分支只在结果完整后发布，保存排队避免同时覆盖清单。
  let saving = Promise.resolve();
  const commit = (fields) =>
    (saving = saving.then(async () => {
      await save(manifestFile, { ...manifest, ...fields });
      Object.assign(manifest, fields);
    }));
  const steps = { speech: "reused", text: "reused" };
  const results = await Promise.allSettled([
    "asr" in manifest && !rerun.includes("speech")
      ? null
      : info.audio.length
        ? pipeline
            .listen(source, {
              track,
              language,
              stream: info.audio[track],
              duration: info.duration,
            })
            .then(async (result) => {
              await commit(result);
              steps.speech = rerun.includes("speech") ? "rerun" : "executed";
            })
        : commit({ speech: null, asr: null }).then(() => {
            steps.speech = "skipped";
          }),
    "text" in manifest && !rerun.includes("text")
      ? null
      : info.video
        ? detect(source, directory, { device, info }, commit).then((runtime) => {
            steps.text = rerun.includes("text") ? "rerun" : "executed";
            return runtime;
          })
        : commit({ text: null }).then(() => {
            steps.text = "skipped";
          }),
  ]);
  // 一条支路失败后仍等另一条保存完毕，续跑才能安全复用同一目录。
  const failures = results
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  // 保留每条失败，关闭错误不能被另一支的设备或文件错误遮蔽。
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, "媒体并行处理失败，请检查全部分支错误");
  const runtime = results[1].value; // 只有本次实际执行的画面检测返回设备信息。
  const itemsFile = path.join(directory, "items.json");
  const hasItems = await exists(itemsFile); // 续跑保留已编辑的原文，包括有意清空的记录。
  const items = hasItems
    ? await read_items(itemsFile, manifest.duration, manifest.video)
    : sdk.read_media_items(
        (manifest.asr ?? []).map(({ start, end, text }) => ({
          start,
          end,
          message: text,
          kind: "dialogue",
        })),
        manifest.duration,
        manifest.video,
      );
  if (!hasItems) await save(itemsFile, items);
  return {
    steps,
    items: items.length,
    speech: manifest.speech?.length ?? null,
    asr: manifest.asr?.length ?? null,
    text: manifest.text?.length ?? null,
    ...(runtime ? { runtime } : {}),
  };
}

/**
 * 把文字区间的代表帧裁图拼成图集，供 `ws.emitImage` 查看。省略 `ids` 时包含全部区间。
 * 返回 `[{ file, ids }]`，每张图集不超过 1280×1280。
 */
export async function sheets(directory, { ids } = {}) {
  directory = path.resolve(directory);
  const { text } = await read_work_manifest(path.join(directory, "media.json"));
  if (!text) throw new Error("没有文字区间");
  const wanted = ids ? new Set(ids) : null;
  const out = path.join(directory, "sheets");
  await rm(out, { recursive: true, force: true });
  return pipeline.sheets(
    text
      .filter((region) => !wanted || wanted.has(region.id))
      .map(({ id, start }) => ({ id, start, file: path.join(directory, "text", `${id}.jpg`) })),
    out,
  );
}

/**
 * 在原文件上以 4 fps 校准带 `box` 的 `screen` 行的同内容边界，直接写回 `items.json`。
 * 边界不在原时间前后 1 秒内时保持原值，这些行在 `unresolved` 中返回。
 */
export async function refine(directory, rows, { device = "auto" } = {}) {
  validate_device(device);
  directory = path.resolve(directory);
  const manifest = await read_work_manifest(path.join(directory, "media.json"));
  if (manifest.video === null) throw new Error("纯音频素材没有画面");
  const itemsFile = path.join(directory, "items.json");
  const items = await read_items(itemsFile, manifest.duration, manifest.video);
  for (const row of rows) {
    const item = items[row];
    if (!item || item.kind !== "screen" || !item.box)
      throw new Error(`第 ${row} 行不是带 box 的 screen`);
  }
  const { bounds, runtime } = await pipeline.refine(await locate_source(manifest.source), {
    device,
    video: manifest.video,
    duration: manifest.duration,
    rows: rows.map((row) => {
      const { start, end, box } = items[row]; // 边界校准不传递字幕内容。
      return { row, start, end, box };
    }),
  });
  const unresolved = [];
  for (const { row, start, end } of bounds) {
    const next = { ...items[row], start, end };
    // 两个边界都有效才整行采用，未决行保留原时间。
    if (valid_row(next, manifest.duration, manifest.video)) items[row] = next;
    else unresolved.push(row);
  }
  await save(itemsFile, items);
  return {
    refined: rows.length - unresolved.length,
    unresolved,
    ...(runtime ? { runtime } : {}),
  };
}

/**
 * 按 `media.json` 记录的身份找回原文件。路径不存在或大小、修改时间不一致时报错，
 * 由 Agent 请用户提供新路径后调用 `relink`。
 */
export async function locate(directory) {
  const { source } = await read_work_manifest(path.join(path.resolve(directory), "media.json"));
  return locate_source(source);
}

/** 已读取清单的调用者沿用同一份来源身份和音轨。 */
export async function locate_source(source) {
  let current = null;
  try {
    current = await identify(source.path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (current?.size !== source.size || current.mtime_ns !== source.mtime_ns)
    throw new Error(`原文件 ${source.path} 不存在或已变化，请用户提供新路径后调用 media.relink()`);
  return source.path;
}

/** 改用新的原文件路径。核对时长、画面尺寸和所选音轨后更新身份。 */
export async function relink(directory, file) {
  file = path.resolve(file);
  const manifestFile = path.join(path.resolve(directory), "media.json");
  const manifest = await read_work_manifest(manifestFile);
  const info = await inspect(file);
  if (
    Math.abs(info.duration - manifest.duration) > DURATION_TOLERANCE ||
    JSON.stringify(info.video) !== JSON.stringify(manifest.video)
  )
    throw new Error("新文件的时长或画面尺寸与原素材不一致");
  if (manifest.asr !== null && !info.audio[manifest.source.track])
    throw new Error("新文件缺少原来选择的音轨");
  manifest.source = { ...manifest.source, ...(await identify(file)) };
  await save(manifestFile, manifest);
  return manifest.source;
}

/**
 * 字幕行的结构与时间是否可用。坏时间不能参与排序和区间运算，姓名须符合后端记录契约。
 * `box` 只属于 `screen`，误写到对白上会让渲染不按预期避让。
 */
export function valid_row(row, duration, video = { width: 1, height: 1 }) {
  try {
    sdk.read_media_items([row], duration, video);
    return true;
  } catch {
    return false;
  }
}

/**
 * 校验原文记录并打包，失败时保留已有完整包。包里只有 JSON 和可选的定制渲染，媒体按 `source` 找回。
 * 数组顺序即提交后的 `row_number`。
 */
export async function pack(directory, output) {
  directory = path.resolve(directory);
  output = path.resolve(output);
  const manifest = await read_package_manifest(path.join(directory, "media.json"));
  const items = await read_items(
    path.join(directory, "items.json"),
    manifest.duration,
    manifest.video,
  );
  const packageDirectory = path.join(directory, ".package");
  await rm(packageDirectory, { recursive: true, force: true });
  try {
    await save(path.join(packageDirectory, "media.json"), manifest);
    await save(path.join(packageDirectory, "items.json"), items);
    if (await exists(path.join(directory, CUSTOM_RENDERER)))
      await copyFile(
        path.join(directory, CUSTOM_RENDERER),
        path.join(packageDirectory, CUSTOM_RENDERER),
      );
    const result = await generic.pack(packageDirectory, output);
    return { package: result.output_path, items: items.length, members: result.members };
  } finally {
    await rm(packageDirectory, { recursive: true, force: true });
  }
}
