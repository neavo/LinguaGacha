import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { uv } from "@lg/uv";

const STDERR_MAX_CHARS = 64 * 1024; // 按字符串字符数保留诊断尾部，限制长转码日志占用。

/** 外部工具共用日志与收尾，返回 stderr 尾部。工作区宿主负责停止进程树和控制超时。 */
export async function execute(binary, args, options = {}) {
  const { check = true, consume, stdout = "ignore" } = options;
  const child = spawn(binary, args, {
    shell: false,
    windowsHide: true,
    stdio: ["ignore", consume ? "pipe" : stdout, "pipe"],
  });
  let stderr = "",
    failure;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (text) => {
    stderr = (stderr + text).slice(-STDERR_MAX_CHARS);
  });
  const closed = new Promise((resolve) => {
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", (code) => resolve(code));
  });
  try {
    if (consume) await consume(child.stdout);
    const code = await closed;
    if (failure) throw new Error(`${path.basename(binary)} could not start.`, { cause: failure });
    if (code === null || (check && code !== 0))
      throw new Error(`${path.basename(binary)} failed (${code}): ${stderr}`);
    return stderr;
  } finally {
    // 消费输出失败时也等待原生进程退出，再允许调用者继续处理文件。
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

/** 按跨平台 `.venv` 布局定位 `imageio_ffmpeg/binaries` 目录，缺失时返回 null。 */
function locate_binaries_dir(directory) {
  if (process.platform === "win32") {
    const dir = path.join(directory, ".venv", "Lib", "site-packages", "imageio_ffmpeg", "binaries");
    return existsSync(dir) ? dir : null;
  }
  const lib = path.join(directory, ".venv", "lib");
  if (!existsSync(lib)) return null;
  for (const entry of readdirSync(lib, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("python")) continue;
    const dir = path.join(lib, entry.name, "site-packages", "imageio_ffmpeg", "binaries");
    if (existsSync(dir)) return dir;
  }
  return null;
}

/**
 * 解析 FFmpeg 可执行文件路径，Node 与 Python 两侧共用。
 * 优先采用环境变量 `LG_FFMPEG`；否则在共享 `.venv` 的 `imageio-ffmpeg` 中定位唯一随包二进制。
 */
export function ffmpeg_path() {
  const override = process.env.LG_FFMPEG?.trim();
  if (override) return override;
  const dir = locate_binaries_dir(uv.directory);
  // 随包二进制统一以 `ffmpeg-` 开头；`throwIfNoEntry: false` 同时过滤目录与悬空符号链接。
  const matches = dir
    ? readdirSync(dir).filter(
        (name) =>
          name.startsWith("ffmpeg-") &&
          (process.platform !== "win32" || name.toLowerCase().endsWith(".exe")) &&
          statSync(path.join(dir, name), { throwIfNoEntry: false })?.isFile() === true,
      )
    : [];
  if (matches.length === 1) return path.join(dir, matches[0]);
  throw new Error(
    matches.length > 1
      ? `Multiple bundled ffmpeg binaries found in ${dir}: ${matches.join(", ")}. Reinstall imageio-ffmpeg via @lg/uv or set LG_FFMPEG.`
      : `Bundled ffmpeg binary is missing in ${uv.directory}. Install imageio-ffmpeg (FFMPEG_DEPENDENCIES) via @lg/uv first, or set LG_FFMPEG.`,
  );
}

/**
 * 截帧、提取字幕与转码共用入口。按 `ffmpeg_path()` 解析二进制并自动添加 `-hide_banner`、`-nostdin`。
 * 返回 `stderr` 尾部字符串。默认非零退出抛错。输出文件由 `args` 指定。
 */
export function ffmpeg(args, options) {
  return execute(ffmpeg_path(), ["-hide_banner", "-nostdin", ...args], options);
}

/** 读取时间轴与流信息，封面图片不算视频画面。 */
export async function inspect(source) {
  // 无输出目标时 ffmpeg 返回非零，仍须检查实际读出的媒体信息。
  const text = await ffmpeg(["-i", source], { check: false });
  const duration = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/u.exec(text);
  if (!duration) throw new Error("Cannot read media duration: " + text);
  const streams = text
    .split(/\r?\n/u)
    .filter((line) => /Stream #\d+:\d+/u.test(line))
    .map((line) => line.trim());
  const video = video_stream(streams);
  const size = video && /\b(\d{2,})x(\d{2,})\b/u.exec(video);
  if (video && !size) throw new Error("Cannot read video dimensions.");
  return {
    duration: Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]),
    video: size ? { width: Number(size[1]), height: Number(size[2]) } : null,
    audio: streams.filter((line) => line.includes("Audio:")),
    subtitles: streams.filter((line) => line.includes("Subtitle:")),
    streams,
  };
}

/** 第一条真正的视频流，包含编码、像素格式与分辨率。 */
export function video_stream(streams) {
  return streams.find((line) => line.includes("Video:") && !line.includes("attached pic"));
}
