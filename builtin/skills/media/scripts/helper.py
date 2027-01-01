"""媒体技能的 Python 计算与本地推理：解码、特征、检测前后处理、区间跟踪、语音识别与图集。

由同包 `inference.mjs` 以受控解释器启动，标准输入输出仅交换轻量 NDJSON 控制帧，日志写 stderr。
"""

import json
import math
import os
import queue
import subprocess
import sys
import threading
import traceback
from collections import Counter, deque
from contextlib import closing
from functools import cache
from pathlib import Path
from typing import NamedTuple

import numpy as np

# 隔离模式不含脚本目录，所有 Python 辅助模块随技能自包含分发。
sys.path.insert(0, str(Path(__file__).resolve().parent))
import ocr

IN_FLIGHT = 2  # 视觉推理分支的最少在途批数，解码、检测与后处理充分重叠；高并发 CPU 时随 worker 数放宽。

SAMPLE_RATE = 16000  # 统一单声道 16 kHz，满足 VAD 与 ASR 模型输入要求。
PCM_BLOCK = 10 * SAMPLE_RATE  # 解码读块，与 VAD 请求块无关，不构成算法边界。
# 短句共享上下文可减少自动识别时的语种漂移。实测窗内停顿达到 1 秒时，
# Cohere 可能提前结束解码，漏掉后半句，因此只合并间隔不超过 0.8 秒的人声段。
ASR_MERGE_GAP = int(0.8 * SAMPLE_RATE)
ASR_MERGE_WINDOW = 12 * SAMPLE_RATE  # 限制合窗后的总时长，包含段间停顿。
ASR_WINDOW = 20 * SAMPLE_RATE  # 单段人声可超过合窗上限，只有超过此值才均分。
ASR_PAD = 3200  # 200 ms 边界留白，避免切段边界吞字。
ASR_FLUSH_SAMPLES = (
    2 * 3600 * SAMPLE_RATE
)  # 超长音频按 2 小时（约 230 MB int16）分段结算。

MAX_EDGE = 1920  # 解码长边上限，不放大。也是裁图的分辨率。
DET_BATCH = 4  # 连续画面检测的合批大小，兼顾 GPU 吞吐与显存占用。
DET_QUEUE_MAX = 2  # 后台解码预读队列容量，限制在途原始帧内存。
REC_BATCH = 8  # 单桶文字行识别合批上限。
REC_WIDTH_STEP = 64  # 识别宽度向上对齐步长，收敛输入形状。
REC_MAX_BUCKET = 1024  # 超过该宽度的超长行按原宽单发，不截断。
REC_STRIDE = 8  # PP-OCRv6-Manga 识别主干的宽度下采样步长。
PIXEL_GATE_SIZE = (64, 24)  # 像素相似快路径的灰度缩略图尺寸。
PIXEL_GATE_MAD = 6.0  # 像素快路径平均绝对误差上限。
PIXEL_GATE_NCC = 0.96  # 像素快路径归一化相关系数下限。
PIXEL_GATE_FLAT_NORM = 1e-3  # 低对比度缩略图的去均值范数下限，低于此值改用严格 MAD。
PIXEL_GATE_FLAT_MAD = 3.0  # 低对比度缩略图的平均绝对误差上限。
PIXEL_GATE_MIN_EDGE = 2  # 生成像素快路径缩略图所需的最小文字块宽高（像素）。
PATCH_MARGIN = 2  # 局部裁图锚点四边额外像素，匹配全图 INTER_CUBIC 透视插值。
LINE_GAP = (
    0.6  # 行间距小于较矮一行高度的该倍数时视为同一块（经验值），两行硬字幕合成一块。
)
TRACK_IOU = 0.5  # 位置只用于唯一匹配候选，内容由像素快路径与按需 OCR 另行判断。
REC_VERTICAL_RATIO = 1.5  # 高竖框旋转后再交给共享 Manga 识别前处理。
TEXT_DIFFERENCE = 0.25  # 字符编号的编辑距离比例，空识别不能作为内容相同的证据。
CROP_MARGIN = 0.3  # 裁图四周留出块高的该倍数。
JPEG_QUALITY = 90  # 裁图缓存质量，供图集拼装与局部复核读取。
SHEET_WEBP_QUALITY = 75  # 对齐看图宿主首档质量，尺寸和体积达标时可复用原字节。
SHEET_EDGE = (
    1280  # 图集边长。画布越大，送进模型前被服务商缩小得越多，同一张裁图反而更模糊。
)
SHEET_CROP_HEIGHT = 160  # 裁图在图集中的最大高度。
SHEET_LABEL_HEIGHT = 24  # 裁图上方标签行的高度。
SHEET_GAP = 8  # 图集中裁图的间距。
LABEL_FONT, LABEL_SCALE, LABEL_THICKNESS = (
    0,
    0.6,
    2,
)  # 0 是 cv2.FONT_HERSHEY_SIMPLEX，模块加载时尚未导入 cv2。
REFINE_FPS = 4  # 相邻样本间隔 250 ms，边界取两个样本时间的中点。
REFINE_WINDOW = 1  # 边界前后各取的秒数，覆盖 1 fps 区间的起止误差。
REFINE_IOU = (
    0.3  # 校准时块与条目 `box` 的交并比下限。高帧率下淡入淡出的块更小，阈值放宽。
)
REFINE_DECODE_GAP = 2  # 顺序读过短空档，摊薄 FFmpeg 启动与寻帧成本。空档帧不参与推理。


def initialize(command):
    """按命令导入依赖。各用途只准备自己的 Python 包，纯音频识别不能因缺少图像依赖而失败。"""
    global cv2, pyclipper, fsmn_vad
    if command == "speech":
        import fsmn_vad
    elif command == "align":
        return
    else:
        import cv2

        # 预处理在独立线程执行，限制 OpenCV 线程数避免与同进程 ORT 推理超订。
        cv2.setNumThreads(2)
        if command in ("scan", "refine"):
            import pyclipper


def log(message):
    """进度与诊断写 stderr，stdout 只承载通道。"""
    print(message, file=sys.stderr, flush=True)


_NO_WINDOW = (
    subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
)  # Windows 隐藏窗口。
FFMPEG_STDERR_TAIL = 64 * 1024  # 保留 stderr 尾部字节上限，防管道死锁。


def ffmpeg_process(args, *, capture_stderr=False):
    """启动 FFmpeg 子进程；`capture_stderr` 为真时后台排空 stderr 尾部，避免管道死锁。"""
    process = subprocess.Popen(
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE if capture_stderr else None,
        creationflags=_NO_WINDOW,
    )
    if not capture_stderr:
        return process
    tail = bytearray()

    def drain():
        """持续排空 stderr 并保留尾部窗口。"""
        while chunk := process.stderr.read(4096):
            tail.extend(chunk)
            if len(tail) > FFMPEG_STDERR_TAIL:
                del tail[:-FFMPEG_STDERR_TAIL]

    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    return process, reader, tail


def finish(process, consumed, *, reader=None, check=True):
    """消费者提前停止时结束 FFmpeg 并释放管道；`check` 为真时要求完整消费正常退出。"""
    try:
        if not consumed and process.poll() is None:
            process.kill()
        code = process.wait()
    finally:
        process.stdout.close()
        if reader is not None:
            reader.join()
            process.stderr.close()
    if check and consumed and code != 0:
        raise RuntimeError(f"ffmpeg 解码失败 ({code})")
    return code


# ---------------------------------------------------------------- 语音


def speech(runtime, ffmpeg, source, track, center, language, batch):
    """一次解码完成人声检测，每次结算按识别窗时长降序组批，减少批内填充。

    部分容器以音轨起点为零点，补齐起点并保留画面流后与画面检测的零点一致。
    5.1、7.1 音轨的对白集中在中置声道，只取该声道识别。
    """
    runtime.warmup_asr()
    audio = "aresample=first_pts=0" + (",pan=mono|c0=FC" if center else "")
    process = ffmpeg_process(
        [ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-i", source, "-map", f"0:a:{track}", "-af", audio,
         "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "pipe:1", "-map", "0:V:0?", "-c", "copy", "-f", "null", "-"]
    )  # fmt: skip
    frontend, segmenter = (
        fsmn_vad.Frontend(runtime.models["vad_mvn"]),
        fsmn_vad.Segmenter(),
    )
    spans, windows = [], []  # 全片人声区间和识别结果均按时间顺序输出。
    pending = []  # 待识别区间，可跨 VAD 特征块合并，结算后清空。
    vad_buf, vad_offset = np.zeros(0, np.float32), 0  # VAD 滑窗波形及其首采样全局偏移。
    pcm_chunks, pcm_base, pcm_stored = (
        [],
        0,
        0,
    )  # 暂存 int16 分块、首采样偏移与累计采样数。

    def add_span(start, end):
        """用原始人声段生成 `media.json.speech`，让 `recognize.check()` 能区分人声和停顿。

        `Segmenter` 按时间顺序输出互不重叠的区间，只有待识别的末段可以延长。
        """
        spans.append([start, end])
        if pending:
            first, last = pending[-1]
            if start - last <= ASR_MERGE_GAP and end - first <= ASR_MERGE_WINDOW:
                pending[-1] = (first, end)
                return
        pending.append((start, end))

    def flush_asr(final):
        """按时长组批并回收全部结果。中途结算时还要为下一段保留音频。"""
        nonlocal pcm_chunks, pcm_base, pcm_stored
        full_i16 = pcm_chunks[0] if len(pcm_chunks) == 1 else np.concatenate(pcm_chunks)
        pcm_end = pcm_base + len(full_i16)
        # FSMN 起段至少需要 15 帧（150 ms），已满足 ASR 前端的两帧下限。
        ready = []
        for start, end in pending:
            count = math.ceil((end - start) / ASR_WINDOW)
            for i in range(count):
                begin = start + math.floor((end - start) * i / count + 0.5)
                stop = start + math.floor((end - start) * (i + 1) / count + 0.5)
                ready.append({"from": begin, "end": stop})
        pending.clear()
        # 两个列表引用同一批窗口。只排序 `ready`，让 `windows` 保持时间顺序。
        windows.extend(ready)
        ready.sort(key=lambda window: window["end"] - window["from"], reverse=True)

        inflight = deque()

        def settle(limit):
            """按提交顺序回收在途 ASR 批次，将词元与时间戳写回对应窗口。"""
            while len(inflight) > limit:
                group, future = inflight.popleft()
                for window, result in zip(group, future.result(), strict=True):
                    window["tokens"] = result["tokens"]
                    window["timestamps"] = result["timestamps"]

        for pos in range(0, len(ready), batch):
            group = ready[pos : pos + batch]
            slices, pad_leads, durations = [], [], []
            for window in group:
                begin, stop = window["from"], window["end"]
                pad_begin = max(pcm_base, begin - ASR_PAD)
                pad_stop = min(pcm_end, stop + ASR_PAD)
                chunk = (
                    full_i16[pad_begin - pcm_base : pad_stop - pcm_base].astype(
                        np.float32
                    )
                    / 32768.0
                )
                slices.append(chunk)
                pad_leads.append((begin - pad_begin) / SAMPLE_RATE)
                durations.append((stop - begin) / SAMPLE_RATE)
            # 允许比工作线程数多排一批，减少线程等待下一批音频的时间。
            settle(runtime.workers)
            future = runtime.submit_asr(
                slices, pad_leads=pad_leads, durations=durations, language=language
            )
            inflight.append((group, future))
        settle(0)
        if not final:
            # 超长音频分段结算后保留少量尾部留白，供下一段首个语音窗取左侧 200 ms 上下文。
            keep = min(pcm_end, max(pcm_base, segmenter.retained_sample - ASR_PAD))
            tail = full_i16[keep - pcm_base :].copy()
            pcm_chunks = [tail] if len(tail) else []
            pcm_base = keep
            pcm_stored = len(tail)

    def consume_vad(final):
        """推送已就绪的 VAD 特征块，释放不再需要的滑窗，超长素材按静音安全点分段结算。"""
        nonlocal vad_buf, vad_offset
        while (block := frontend.take(final)) is not None:
            frame, features, last = block
            begin = frame * fsmn_vad.FRAME_SHIFT
            end = (
                frame + features.shape[1] - 1
            ) * fsmn_vad.FRAME_SHIFT + fsmn_vad.FRAME_LENGTH
            scores = runtime.detect_speech(features)
            for start, stop in segmenter.accept(
                scores, vad_buf[begin - vad_offset : end - vad_offset], last
            ):
                add_span(start, stop)
            keep = min(
                max(0, segmenter.retained_sample),
                frontend.offset * fsmn_vad.FRAME_SHIFT,
            )
            keep = max(vad_offset, keep)
            vad_buf, vad_offset = vad_buf[keep - vad_offset :].copy(), keep
            # 中途结算须等当前人声段结束、末窗右侧留白齐备。长静音也要释放已用音频。
            if (
                not final
                and pcm_stored >= ASR_FLUSH_SAMPLES
                and segmenter.segment is None
                and (not pending or pending[-1][1] + ASR_PAD <= pcm_base + pcm_stored)
            ):
                flush_asr(False)

    consumed = False
    try:
        while data := process.stdout.read(PCM_BLOCK * 2):
            if len(data) % 2:
                raise ValueError("PCM 采样不完整")
            i16 = np.frombuffer(data, "<i2").copy()
            pcm_chunks.append(i16)
            pcm_stored += len(i16)
            samples = i16.astype(np.float32) / 32768.0
            vad_buf = np.concatenate((vad_buf, samples))
            frontend.accept(samples)
            consume_vad(False)
        frontend.accept(np.zeros(0, np.float32), final=True)
        consume_vad(True)
        if pending:
            flush_asr(True)
        consumed = True
    finally:
        finish(process, consumed)
    return {"spans": spans, "windows": windows}


def _decode_pcm_clip(ffmpeg, source, *, start, duration, track, center):
    """按区间解码 16 kHz 单声道 float32 PCM，与 `recognize.request` 裁片零点及中置声道策略一致。"""
    args = [
        ffmpeg,
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-ss",
        str(start),
        "-t",
        str(duration),
        "-i",
        source,
        "-map",
        f"0:a:{track}",
    ]
    if center:
        args += ["-af", "pan=mono|c0=FC"]
    args += ["-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "pipe:1"]
    process = ffmpeg_process(args)
    consumed = False
    try:
        raw = process.stdout.read()
        consumed = True
    finally:
        finish(process, consumed)
    if len(raw) % 2 != 0:
        raise ValueError("PCM 采样不完整")
    return np.frombuffer(raw, "<i2").astype(np.float32) / 32768.0


def align(runtime, ffmpeg, source, track, center, ranges):
    """按输入顺序返回各段对白，同时在内存中只保留工作线程正在处理的 PCM。"""

    def process_one(item):
        """空段直接保留，避免无效解码。"""
        rows = item["rows"]
        if not rows:
            return []
        duration = item["end"] - item["start"]
        pcm = _decode_pcm_clip(
            ffmpeg,
            source,
            start=item["start"],
            duration=duration,
            track=track,
            center=center,
        )
        if not len(pcm):
            return rows
        return runtime.align(pcm, rows, duration)

    return list(runtime.pool.map(process_one, ranges))


# ---------------------------------------------------------------- 画面

HWACCEL_PROBE_TIMEOUT = 10  # 探测 FFmpeg `-hwaccels` 的超时秒数。
SW_FORMAT_8BIT = "nv12"  # 8-bit 硬件帧下载目标像素格式。
SW_FORMAT_10BIT = "p010le"  # 10-bit 硬件帧下载目标像素格式。
NV12_DOWNLOAD_ERROR = "Invalid output format nv12 for hwframe download"  # 10-bit 硬件帧拒绝 nv12 的特征错误。
LINUX_DRM_DIR = Path("/dev/dri")  # Linux DRM 渲染节点目录。
LINUX_SYS_DRM_DIR = Path("/sys/class/drm")  # Linux DRM sysfs 驱动元数据目录。
LINUX_EXCLUDED_DRM_DRIVERS = frozenset(
    {"vgem", "nvidia"}
)  # VAAPI 跳过虚拟与闭源 NVIDIA 驱动。
LINUX_CUDA_DEVICES = (
    Path("/dev/nvidiactl"),  # 原生 Linux NVIDIA 驱动设备。
    Path("/dev/dxg"),  # WSL2 GPU 直通设备。
)
# 按 (ffmpeg, source, hwaccel) 缓存本进程已确认成功的解码模式 (hwaccel, hw_format, device, sw_format) 或 None。
_decode_mode_cache = {}


def frame_size(width, height):
    """解码尺寸：长边不超过 MAX_EDGE，保持比例，不放大。"""
    scale = min(1, MAX_EDGE / max(width, height))
    return round(width * scale), round(height * scale)


@cache
def _supported_hwaccels(ffmpeg):
    """查询并缓存指定 FFmpeg 支持的硬解后端集合；探测失败或超时按无硬解回落 CPU。"""
    try:
        completed = subprocess.run(
            [ffmpeg, "-hide_banner", "-nostdin", "-hwaccels"],
            check=False,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=HWACCEL_PROBE_TIMEOUT,
            creationflags=_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return frozenset()
    if completed.returncode != 0:
        return frozenset()
    # 跳过标题行（如 "Hardware acceleration methods:"），只保留纯后端名称。
    return frozenset(
        line.lower()
        for raw in completed.stdout.splitlines()
        if (line := raw.strip()) and not line.endswith(":") and " " not in line
    )


def _linux_render_nodes():
    """枚举当前进程可读写且非 vgem/nvidia 的 Linux DRM render 节点，按节点号数字升序。"""
    try:
        entries = list(LINUX_DRM_DIR.iterdir())
    except OSError:
        return []
    nodes = []
    for entry in entries:
        suffix = entry.name.removeprefix("renderD")
        if suffix == entry.name or not (suffix.isascii() and suffix.isdigit()):
            continue
        if not os.access(entry, os.R_OK | os.W_OK):
            continue
        try:
            driver = Path(
                os.readlink(LINUX_SYS_DRM_DIR / entry.name / "device" / "driver")
            ).name.lower()
        except OSError:  # 容器缺少 sysfs 或驱动链接时按未知处理，交由后续试探裁决。
            driver = None
        if driver not in LINUX_EXCLUDED_DRM_DRIVERS:
            nodes.append((int(suffix), str(entry)))
    return [node for _, node in sorted(nodes)]


def _hwaccel_candidates(ffmpeg):
    """按当前平台与 FFmpeg 实际支持的后端生成 `(hwaccel, hw_format, device)` 硬解候选。"""
    supported = _supported_hwaccels(ffmpeg)
    if sys.platform == "win32":
        return [("d3d11va", "d3d11", None)] if "d3d11va" in supported else []
    if sys.platform == "darwin":
        return (
            [("videotoolbox", "videotoolbox_vld", None)]
            if "videotoolbox" in supported
            else []
        )
    if not sys.platform.startswith("linux"):
        return []
    # 显式绑定 renderD 节点，既避开 nvidia-drm 与多卡漂移，又保留多节点回退顺序。
    candidates = (
        [("vaapi", "vaapi", node) for node in _linux_render_nodes()]
        if "vaapi" in supported
        else []
    )
    if "cuda" in supported and any(dev.exists() for dev in LINUX_CUDA_DEVICES):
        candidates.append(("cuda", "cuda", None))
    return candidates


def _use_hwaccel(runtime):
    """仅用户手动指定 CPU 时跳过硬解，自动模式（含 WebGPU 降级）仍启用视频硬解。"""
    return runtime.device != "cpu" or bool(runtime.fallback)


def _decode_args(ffmpeg, source, size, fps, start, duration, skip_noref, mode):
    """组装硬件直通或纯 CPU 的 FFmpeg 抽帧参数。"""
    width, height = size
    args = [ffmpeg, "-hide_banner", "-nostdin", "-v", "error"]
    if mode is not None:
        hwaccel, hw_format, device, sw_format = mode
        args += ["-hwaccel", hwaccel]
        if device:
            args += ["-hwaccel_device", device]
        args += ["-hwaccel_output_format", hw_format]
    if skip_noref:
        args += ["-skip_frame", "noref"]
    if start is not None:
        args += ["-ss", str(start), "-t", str(duration)]
    filters = [f"fps={fps}:start_time=0"]
    if mode is not None:
        # 硬件帧先在引擎内抽帧再回传，避免拷贝丢弃帧；单格式下载以兼容 10-bit 切换。
        filters += ["hwdownload", f"format={sw_format}"]
    filters.append(f"scale={width}:{height}")
    return args + [
        "-i",
        source,
        "-map",
        "0:V:0",
        "-an",
        "-sn",
        "-vf",
        ",".join(filters),
        "-pix_fmt",
        "bgr24",
        "-f",
        "rawvideo",
        "pipe:1",
    ]


def decode(
    ffmpeg,
    source,
    size,
    fps,
    start=None,
    duration=None,
    skip_noref=False,
    hwaccel=True,
):
    """按固定帧率逐帧产出 BGR 画面。`start_time=0` 使第 i 帧正好是第 i/fps 秒，与音频零点一致。

    按平台动态试探硬件直通（10-bit 自动切 `p010le`），首帧产出后按源缓存锁定模式；
    首帧前硬件失败静默切下一候选或回退纯 CPU，`hwaccel=False` 时直接走 CPU。
    """
    width, height = size
    frame_bytes = width * height * 3
    cache_key = (ffmpeg, source, hwaccel)
    cached = cache_key in _decode_mode_cache
    if cached:
        attempts = deque([_decode_mode_cache[cache_key]])
        had_hw = False
    else:
        candidates = _hwaccel_candidates(ffmpeg) if hwaccel else []
        had_hw = bool(candidates)
        attempts = deque((*candidate, SW_FORMAT_8BIT) for candidate in candidates)
        attempts.append(None)  # 全部硬解候选失败或禁用硬解时回退纯 CPU。

    while attempts:
        mode = attempts.popleft()
        process, reader, tail = ffmpeg_process(
            _decode_args(ffmpeg, source, size, fps, start, duration, skip_noref, mode),
            capture_stderr=True,
        )
        yielded, consumed = 0, False
        try:
            while len(data := process.stdout.read(frame_bytes)) == frame_bytes:
                yielded += 1
                if yielded == 1 and not cached:
                    _decode_mode_cache[cache_key] = mode
                    cached = True
                    if mode is not None:
                        hw, _, device, sw_format = mode
                        detail = f"{device}，{sw_format}" if device else sw_format
                        log(f"视频解码：{hw}（{detail}）")
                    elif not hwaccel:
                        log("视频解码：CPU（手动指定）")
                    else:
                        log(
                            f"视频解码：CPU（{'硬解不可用，已回退' if had_hw else '无可用硬解'}）"
                        )
                yield np.frombuffer(data, np.uint8).reshape(height, width, 3)
            consumed = True
        finally:
            code = finish(process, consumed, reader=reader, check=False)
        if code == 0:
            return
        stderr_text = tail.decode("utf-8", "replace").strip()
        if mode is None or yielded > 0 or not attempts:
            if stderr_text:
                log(stderr_text)
            raise RuntimeError(f"ffmpeg 解码失败 ({code})")
        if mode[3] == SW_FORMAT_8BIT and NV12_DOWNLOAD_ERROR in stderr_text:
            # 10-bit 硬件帧下载拒绝 nv12 时，在同一硬件候选上立刻切 p010le 重试。
            attempts.appendleft((*mode[:3], SW_FORMAT_10BIT))


class DetectedBlock(NamedTuple):
    """几何分组保留成员行四边形，供调用者筛选后识别。"""

    rect: tuple[float, float, float, float]  # 合并后的外接轴对齐矩形。
    members: tuple[np.ndarray, ...]  # 按阅读顺序排列的成员行四点坐标。


def detect_blocks(prob_map, frame):
    """由单帧概率图解析几何分组，让区域筛选与 OCR 是否成功无关。"""
    found = ocr.media_detection_boxes(prob_map, frame.shape[0], frame.shape[1])
    return group_lines(found)


def read_member_lines(runtime, items):
    """按 64px 固定桶宽合批识别多组 `(图像, 成员行四边形)`，返回各组按行对齐的字符编号元组。"""
    grouped = [
        [() for _ in members] for _, members in items
    ]  # 退化框原位保留空识别，维持与成员行一一对应。
    flat_imgs, mapping = [], []
    for index, (image, members) in enumerate(items):
        for line_index, points in enumerate(members):
            tensor = ocr.recognition_input(
                image, points, vertical_ratio=REC_VERTICAL_RATIO
            )
            if tensor is None:
                continue
            flat_imgs.append(tensor[0])  # (3, 48, W)
            mapping.append((index, line_index))
    if not flat_imgs:
        return [tuple(lines) for lines in grouped]

    # 宽度相近的行按 64px 向上分桶合批；超长行直接按原宽单发，不截断文字。
    groups, buckets = [], {}
    for pos, img in enumerate(flat_imgs):
        w = img.shape[2]
        if w > REC_MAX_BUCKET:
            groups.append((w, [(pos, img, w)]))
        else:
            bw = max(REC_WIDTH_STEP, math.ceil(w / REC_WIDTH_STEP) * REC_WIDTH_STEP)
            buckets.setdefault(bw, []).append((pos, img, w))
    for bw, group in buckets.items():
        for i in range(0, len(group), REC_BATCH):
            groups.append((bw, group[i : i + REC_BATCH]))

    height = flat_imgs[0].shape[1]
    pending = []
    for bw, sub in groups:
        if len(sub) == 1:
            # 单行无需向右补零，直接按原宽推理，避免无谓填充与截断。
            pending.append((sub, runtime.submit_recognition(sub[0][1][None])))
            continue
        batch_arr = np.zeros((len(sub), 3, height, bw), np.float32)
        valid_steps = []
        for b, (_, img, w) in enumerate(sub):
            batch_arr[b, :, :, :w] = img
            valid_steps.append(max(1, math.ceil(w / REC_STRIDE)))
        pending.append(
            (sub, runtime.submit_recognition(batch_arr, valid_steps=valid_steps))
        )

    flat_tokens = [None] * len(flat_imgs)
    for sub, future in pending:
        for (pos, _, _), tokens in zip(sub, future.result(), strict=True):
            flat_tokens[pos] = tuple(tokens)

    for (index, line_index), tokens in zip(mapping, flat_tokens):
        grouped[index][line_index] = tokens
    return [tuple(lines) for lines in grouped]


def group_lines(boxes):
    """相邻检测行组成文字块，同时保留检测排序给出的成员行归属。"""
    rects = [
        (
            float(box[:, 0].min()),
            float(box[:, 1].min()),
            float(box[:, 0].max()),
            float(box[:, 1].max()),
        )
        for box in map(np.asarray, boxes)
    ]
    members = [[i] for i in range(len(rects))]
    merged = True
    while merged:
        merged = False
        for i in range(len(rects)):
            for j in range(i + 1, len(rects)):
                a, b = rects[i], rects[j]
                gap = max(a[1], b[1]) - min(a[3], b[3])  # 负数表示上下重叠。
                if min(a[2], b[2]) > max(a[0], b[0]) and gap < LINE_GAP * min(
                    a[3] - a[1], b[3] - b[1]
                ):
                    rects[i] = (
                        min(a[0], b[0]),
                        min(a[1], b[1]),
                        max(a[2], b[2]),
                        max(a[3], b[3]),
                    )
                    members[i].extend(members.pop(j))
                    del rects[j]
                    merged = True
                    break
            if merged:
                break
    return [
        DetectedBlock(rect, tuple(boxes[i] for i in sorted(indices)))
        for rect, indices in zip(rects, members)
    ]


def similar_line(a, b):
    """保留所有字符参与容错比较。空识别总是未知。"""
    if not a or not b:
        return False
    limit = math.floor(max(len(a), len(b)) * TEXT_DIFFERENCE)
    if abs(len(a) - len(b)) > limit:
        return False
    previous = list(range(len(b) + 1))
    for i, token in enumerate(a, 1):
        current = [i]
        for j, other in enumerate(b, 1):
            current.append(
                min(
                    current[-1] + 1, previous[j] + 1, previous[j - 1] + (token != other)
                )
            )
        previous = current
    return previous[-1] <= limit


def same_content(a, b):
    """布局变化或任何成员行未知时拆开，避免整块合并吞掉局部变化。"""
    return (
        bool(a) and len(a) == len(b) and all(similar_line(x, y) for x, y in zip(a, b))
    )


def block_thumb(frame, rect):
    """提取文字块的 64×24 灰度缩略图，供相邻帧像素快路径比对。"""
    fh, fw = frame.shape[:2]
    rx0, ry0 = max(0, int(rect[0])), max(0, int(rect[1]))
    rx1, ry1 = min(fw, int(rect[2])), min(fh, int(rect[3]))
    if rx1 - rx0 <= PIXEL_GATE_MIN_EDGE or ry1 - ry0 <= PIXEL_GATE_MIN_EDGE:
        return None
    gray = cv2.cvtColor(frame[ry0:ry1, rx0:rx1], cv2.COLOR_BGR2GRAY)
    return cv2.resize(gray, PIXEL_GATE_SIZE, interpolation=cv2.INTER_AREA).astype(
        np.float32
    )


def lazy_text(frame, members):
    """截取紧凑局部小图与相对坐标作为延迟 OCR 载体，避免轨迹长期钉住整张 1080p 帧。"""
    fh, fw = frame.shape[:2]
    all_pts = np.concatenate(members, axis=0)
    x0 = max(0, math.floor(all_pts[:, 0].min()) - PATCH_MARGIN)
    y0 = max(0, math.floor(all_pts[:, 1].min()) - PATCH_MARGIN)
    x1 = min(fw, math.ceil(all_pts[:, 0].max()) + PATCH_MARGIN + 1)
    y1 = min(fh, math.ceil(all_pts[:, 1].max()) + PATCH_MARGIN + 1)
    origin = np.array([x0, y0], np.float32)
    return {
        "lines": None,
        "patch": frame[y0:y1, x0:x1].copy(),
        "members": tuple(pts - origin for pts in members),
    }


def similar_patch(thumb_a, thumb_b):
    """相邻同位置块的像素相似快路径：外观高度一致时免跑 OCR 直接延续区间。"""
    if thumb_a is None or thumb_b is None:
        return False
    mad = float(np.abs(thumb_a - thumb_b).mean())
    if mad >= PIXEL_GATE_MAD:
        return False
    sa, sb = thumb_a - thumb_a.mean(), thumb_b - thumb_b.mean()
    denom = float(np.linalg.norm(sa) * np.linalg.norm(sb))
    if denom < PIXEL_GATE_FLAT_NORM:
        return mad < PIXEL_GATE_FLAT_MAD
    return float((sa * sb).sum()) / denom > PIXEL_GATE_NCC


class TextTracker:
    """维护连续帧的内容区间：孤立框零识别，同位置先过像素快路径，变化时按需延迟 OCR。"""

    def __init__(self):
        """区间跨帧累积，匹配状态只在相邻采样帧间传递位置、缩略图与延迟 OCR 载体。"""
        self.regions = []  # 全部区间的输出元数据，供扫描结束时发布。
        self.previous = []  # 上一采样帧的活动轨迹状态。

    def update(self, runtime, second, frame, found):
        """双向唯一且内容稳定时延续区间，返回需要更新的代表裁图。"""
        candidates = [
            [
                i
                for i, old in enumerate(self.previous)
                if iou(block.rect, old["rect"]) >= TRACK_IOU
            ]
            for block in found
        ]
        uses = Counter(
            i for choices in candidates for i in choices
        )  # 一次计数，检查旧块是否被争用。

        # 同一延迟载体在单帧内只登记一次（如首帧同时作为上一帧与区间锚点）。
        pending_slots = {}

        def queue_ocr(slot):
            """登记尚未识别的延迟载体，已识别或已登记则跳过。"""
            if slot["lines"] is None and id(slot) not in pending_slots:
                pending_slots[id(slot)] = slot

        plans = []
        for block, choices in zip(found, candidates):
            thumb = block_thumb(frame, block.rect)
            old = (
                self.previous[choices[0]]
                if len(choices) == 1 and uses[choices[0]] == 1
                else None
            )
            if old is None:
                # 孤立框或竞争框不触发 OCR，待后续帧空间匹配时再按需补算。
                plans.append(
                    (block, None, thumb, lazy_text(frame, block.members), "new")
                )
            elif similar_patch(thumb, old["thumb"]):
                # 已有识别结果时直接复用载体，省去局部小图拷贝。
                slot = (
                    old["text"]
                    if old["text"]["lines"] is not None
                    else lazy_text(frame, block.members)
                )
                plans.append((block, old, thumb, slot, "pixel"))
            else:
                slot = lazy_text(frame, block.members)
                queue_ocr(slot)
                queue_ocr(old["text"])
                queue_ocr(old["anchor"])
                plans.append((block, old, thumb, slot, "ocr"))

        if pending_slots:
            slots = list(pending_slots.values())
            recognized = read_member_lines(
                runtime, [(slot["patch"], slot["members"]) for slot in slots]
            )
            for slot, lines in zip(slots, recognized):
                slot["lines"] = lines
                slot["patch"] = slot["members"] = None  # 已完成识别，立刻释放局部小图。

        current, crops = [], []
        for block, old, thumb, slot, mode in plans:
            if mode == "pixel":
                same = True
            elif mode == "new":
                same = False
            else:
                same = same_content(
                    slot["lines"], old["text"]["lines"]
                ) and same_content(slot["lines"], old["anchor"]["lines"])

            if not same:
                # 首帧锚点不随代表裁图更新，与当前帧共享同一载体，避免次帧触发时重复识别。
                old = {"id": len(self.regions), "anchor": slot}
                self.regions.append(
                    {"id": old["id"], "start": second, "box": block.rect, "size": -1}
                )

            region = self.regions[old["id"]]
            box, rect = region["box"], block.rect
            region.update(
                end=second + 1,
                box=(
                    min(box[0], rect[0]),
                    min(box[1], rect[1]),
                    max(box[2], rect[2]),
                    max(box[3], rect[3]),
                ),
            )
            size = area(rect)
            if size > region["size"]:
                region.update(size=size, at=second)
                crops.append((region["id"], rect))
            current.append({**old, "rect": rect, "thumb": thumb, "text": slot})
        self.previous = current  # 空白、未知和竞争均不能唤回更早的轨迹。
        return crops


def area(rect):
    """轴对齐矩形的面积，分离的交集按零计算。"""
    return max(0.0, rect[2] - rect[0]) * max(0.0, rect[3] - rect[1])


def iou(a, b):
    """矩形交并比，空矩形之间不匹配。"""
    inner = area([max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])])
    return inner / (area(a) + area(b) - inner or 1)


def write_image(file, image, extension, params):
    """通过 Python 编码并写出图片，避免依赖 OpenCV 的 Windows Unicode 路径支持。"""
    success, encoded = cv2.imencode(extension, image, params)
    if not success:
        raise OSError(f"无法编码图片 {file}")
    file.write_bytes(encoded.tobytes())


def crop(frame, rect, file):
    """按块裁图，四周留出块高的边距。"""
    height, width = frame.shape[:2]
    margin = CROP_MARGIN * (rect[3] - rect[1])
    x0, y0 = max(0, int(rect[0] - margin)), max(0, int(rect[1] - margin))
    x1, y1 = (
        min(width, int(rect[2] + margin + 1)),
        min(height, int(rect[3] + margin + 1)),
    )
    write_image(
        file, frame[y0:y1, x0:x1], ".jpg", [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY]
    )


def scan(runtime, ffmpeg, source, width, height, out):
    """1 fps 合批检测并按需识别整片，后台线程预读解码以打满 GPU 检测与 CPU 识别流水线。

    `start/end` 是采样区间，`box` 是匹配框的并集。最大文字框的裁图用于后续看图。
    """
    size = frame_size(width, height)
    use_hwaccel = _use_hwaccel(runtime)
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    tracker, inflight = TextTracker(), deque()
    batch_queue = queue.Queue(
        maxsize=DET_QUEUE_MAX
    )  # 后台解码线程向主线程传递合批帧的有界队列。
    stop_decode = threading.Event()  # 主线程异常中止时通知后台解码尽快退出。

    def put_item(item):
        """主线程异常中止时快速退出，避免阻塞在满队列上。"""
        while not stop_decode.is_set():
            try:
                batch_queue.put(item, timeout=0.1)
                return True
            except queue.Full:
                continue
        return False

    def decoder():
        """后台连续读取 1 fps 画面并完成融合归一化，凑成 `DET_BATCH` 送往主线程。"""
        try:
            batch_meta, batch_inputs = [], []
            with closing(
                decode(ffmpeg, source, size, 1, skip_noref=True, hwaccel=use_hwaccel)
            ) as frames:
                for second, frame in enumerate(frames):
                    if stop_decode.is_set():
                        return
                    batch_meta.append((second, frame))
                    batch_inputs.append(ocr.media_detection_input(frame)[0])
                    if len(batch_meta) == DET_BATCH:
                        if not put_item(
                            ("batch", (batch_meta, np.stack(batch_inputs)))
                        ):
                            return
                        batch_meta, batch_inputs = [], []
            if batch_meta and not stop_decode.is_set():
                put_item(("batch", (batch_meta, np.stack(batch_inputs))))
            put_item(("done", None))
        except BaseException as error:  # noqa: BLE001 解码异常转发给主线程统一失败。
            put_item(("error", error))

    def settle(limit):
        """按采样顺序结算异步检测批次，让上一帧状态始终对应真实相邻帧。"""
        while len(inflight) > limit:
            batch_meta, future = inflight.popleft()
            preds = future.result()
            for index, (second, frame) in enumerate(batch_meta):
                found = detect_blocks(preds[index, 0], frame)
                for id, rect in tracker.update(runtime, second, frame, found):
                    crop(frame, rect, out / f"{id}.jpg")
                if second % 60 == 59:
                    log(f"扫描画面 {second + 1} 秒，文字区间 {len(tracker.regions)} 个")

    inflight_limit = (
        max(IN_FLIGHT, runtime.workers) - 1
    )  # 保持至少 IN_FLIGHT 批在途，高并发 CPU 时喂满全部通道。
    thread = threading.Thread(target=decoder, daemon=True)
    thread.start()
    try:
        while True:
            kind, payload = batch_queue.get()
            if kind == "done":
                break
            if kind == "error":
                raise payload
            batch_meta, batch_tensor = payload
            settle(inflight_limit)
            inflight.append((batch_meta, runtime.submit_detection(batch_tensor)))
        settle(0)
    finally:
        stop_decode.set()
        while True:
            try:
                batch_queue.get_nowait()
            except queue.Empty:
                break
        thread.join()

    w, h = size
    regions = [
        {
            "id": region["id"],
            "start": region["start"],
            "end": region["end"],
            "at": region["at"],
            "box": [round(region["box"][0] / w, 4), round(region["box"][1] / h, 4),
                    round(region["box"][2] / w, 4), round(region["box"][3] / h, 4)],
        }
        for region in tracker.regions
    ]  # fmt: skip
    return {"regions": regions}


def refine_plan(rows, duration):
    """边界窗口共享全片采样网格。极短条目没有内部网格点时保留精确中点。"""
    references, windows, requests = [], [], {}
    last_tick = math.ceil(duration * REFINE_FPS) - 1
    for index, row in enumerate(rows):
        first = math.ceil(row["start"] * REFINE_FPS)
        last = math.ceil(row["end"] * REFINE_FPS) - 1
        middle = (row["start"] + row["end"]) / 2
        reference = (
            min(last, max(first, round(middle * REFINE_FPS))) / REFINE_FPS
            if first <= last
            else middle
        )
        references.append(reference)
        edges = {}
        for key in ("start", "end"):
            begin, end = (
                max(0.0, row[key] - REFINE_WINDOW),
                min(duration, row[key] + REFINE_WINDOW),
            )
            # 外侧样本用于夹住边界，最终估计仍须落在原始允许窗口内。
            ticks = range(
                math.floor(begin * REFINE_FPS),
                min(last_tick, math.ceil(end * REFINE_FPS)) + 1,
            )
            edges[key] = [tick / REFINE_FPS for tick in ticks]
        windows.append(edges)
        for at in {reference, *edges["start"], *edges["end"]}:
            requests.setdefault(at, set()).add(index)
    return references, windows, requests


def refine_frames(ffmpeg, source, size, duration, times, hwaccel=True):
    """合并同一采样网格的邻近窗口，只向推理提交请求帧。长空档分开读取。"""
    runs = []
    step = 1 / REFINE_FPS
    for at in sorted(times):
        # 精确中点可能偏离全片网格，只合并采样相位相同的窗口。
        if (
            runs
            and at - runs[-1][-1] <= REFINE_DECODE_GAP + step
            and ((at - runs[-1][0]) * REFINE_FPS).is_integer()
        ):
            runs[-1].append(at)
        else:
            runs.append([at])
    for run in runs:
        end = min(duration, run[-1] + step)
        wanted = set(run)
        with closing(
            decode(
                ffmpeg, source, size, REFINE_FPS, run[0], end - run[0], hwaccel=hwaccel
            )
        ) as frames:
            for i, frame in enumerate(frames):
                at = run[0] + i / REFINE_FPS
                if at in wanted:
                    yield at, frame


def refine(runtime, ffmpeg, source, width, height, duration, rows):
    """整批共享解码和检测，同一帧的唯一候选只识别一次。条目仍独立判定边界。"""
    size = frame_size(width, height)
    use_hwaccel = _use_hwaccel(runtime)
    references, windows, requests = refine_plan(rows, duration)
    boxes = [
        (
            r["box"][0] * size[0],
            r["box"][1] * size[1],
            r["box"][2] * size[0],
            r["box"][3] * size[1],
        )
        for r in rows
    ]
    observations = [
        {} for _ in rows
    ]  # False 表示无候选，None 表示未知，tuple 保存有效 OCR。
    remaining = [
        len({ref, *edges["start"], *edges["end"]})
        for ref, edges in zip(references, windows)
    ]
    result = [{"row": r["row"], "start": None, "end": None} for r in rows]
    inflight = deque()

    def complete(index):
        """两个边界使用同一内容参照，窗口取完后释放该行的观察结果。"""
        values = observations[index]
        reference = values.get(references[index])
        if reference:
            for key, times in windows[index].items():
                if not times:
                    continue
                states = []
                for at in times:
                    value = values.get(at)
                    states.append(
                        same_content(value, reference)
                        if isinstance(value, tuple)
                        else value
                    )
                end = min(duration, times[-1] + 1 / REFINE_FPS)
                bound = text_boundary(states, times[0], end, duration, key == "start")
                edge = rows[index][key]
                if bound is not None and max(0, edge - REFINE_WINDOW) <= bound <= min(
                    duration, edge + REFINE_WINDOW
                ):
                    result[index][key] = bound
        values.clear()

    def settle(limit):
        """按时间结算检测，一次性并发识别本帧全部需要的唯一候选块。"""
        while len(inflight) > limit:
            at, frame, future = inflight.popleft()
            found = detect_blocks(future.result()[0, 0], frame)
            row_indices = requests.pop(at)
            matched = {
                index: [
                    i
                    for i, block in enumerate(found)
                    if iou(block.rect, boxes[index]) >= REFINE_IOU
                ]
                for index in row_indices
            }
            unique_choices = list(
                dict.fromkeys(
                    choices[0] for choices in matched.values() if len(choices) == 1
                )
            )  # 保持首次出现顺序去重，同帧多个重叠条目共享识别结果。
            recognized = dict(
                zip(
                    unique_choices,
                    read_member_lines(
                        runtime,
                        [(frame, found[choice].members) for choice in unique_choices],
                    ),
                )
            )
            for index in row_indices:
                choices = matched[index]
                value = None
                if not choices:
                    value = False
                elif len(choices) == 1:
                    lines = recognized[choices[0]]
                    if lines and all(lines):
                        value = lines
                observations[index][at] = value
                remaining[index] -= 1
                if remaining[index] == 0:
                    complete(index)

    inflight_limit = (
        max(IN_FLIGHT, runtime.workers) - 1
    )  # 保持至少 IN_FLIGHT 批在途，高并发 CPU 时喂满全部通道。
    with closing(
        refine_frames(ffmpeg, source, size, duration, requests, hwaccel=use_hwaccel)
    ) as frames:
        for at, frame in frames:
            settle(inflight_limit)
            inflight.append(
                (
                    at,
                    frame,
                    runtime.submit_detection(ocr.media_detection_input(frame)),
                )
            )
        settle(0)
    # 未读到的采样保留为未知，避免提前结束解码时发布猜测边界。
    return {"bounds": result}


def text_boundary(states, begin, end, duration, rising):
    """只接受窗口内唯一连续的同内容区间。未知或重复出现交还调用者复核。"""
    if not states or None in states:
        return None
    present = [i for i, value in enumerate(states) if value]
    if not present or present[-1] - present[0] + 1 != len(present):
        return None
    if rising:
        if present[0] == 0:
            return 0.0 if begin == 0 else None
        return round(begin + (present[0] - 0.5) / REFINE_FPS, 3)
    if present[-1] == len(states) - 1:
        # 提前结束解码不能伪装成片尾；末样本必须覆盖窗口尾部。
        return (
            round(duration, 3)
            if end >= duration and begin + len(states) / REFINE_FPS >= end
            else None
        )
    return round(begin + (present[-1] + 0.5) / REFINE_FPS, 3)


def sheet(entries, out):
    """把裁图按给定顺序逐行从左到右排进 SHEET_EDGE 见方的图集，每张裁图上方标注 `#id mm:ss`。

    窄的招牌、人名条并排，宽的硬字幕独占一行，裁图保持原有清晰度。标签只用 ASCII，不依赖字体文件。
    """
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    sheets, cells = [], []  # 当前图集的 (条目, 标签, 裁图, x, y, 右边界)。

    def flush(height):
        """保存当前图集，记录文件路径和条目编号。"""
        canvas = np.zeros((height, max(cell[-1] for cell in cells), 3), np.uint8)
        for _, label, image, x, y, _ in cells:
            cv2.putText(
                canvas,
                label,
                (x, y + SHEET_LABEL_HEIGHT - 6),
                LABEL_FONT,
                LABEL_SCALE,
                (255, 255, 255),
                LABEL_THICKNESS,
            )
            canvas[
                y + SHEET_LABEL_HEIGHT : y + SHEET_LABEL_HEIGHT + image.shape[0],
                x : x + image.shape[1],
            ] = image
        file = out / f"{len(sheets):03d}.webp"
        write_image(
            file, canvas, ".webp", [cv2.IMWRITE_WEBP_QUALITY, SHEET_WEBP_QUALITY]
        )
        sheets.append({"file": str(file), "ids": [entry["id"] for entry, *_ in cells]})

    x = y = row = 0  # 下一格的位置；当前行的高度。
    for entry in entries:
        data = np.fromfile(entry["file"], dtype=np.uint8)
        # 空文件会触发 OpenCV 断言，统一按无法解码处理。
        image = cv2.imdecode(data, cv2.IMREAD_COLOR) if data.size else None
        if image is None:
            raise ValueError(f"无法解码裁图 {entry['file']}")
        scale = min(1, SHEET_EDGE / image.shape[1], SHEET_CROP_HEIGHT / image.shape[0])
        image = cv2.resize(image, (max(1, round(image.shape[1] * scale)), max(1, round(image.shape[0] * scale))),
                           interpolation=cv2.INTER_AREA)  # fmt: skip
        minutes, seconds = divmod(int(entry["start"]), 60)
        label = f"#{entry['id']} {minutes:02d}:{seconds:02d}"
        width = max(
            image.shape[1],
            cv2.getTextSize(label, LABEL_FONT, LABEL_SCALE, LABEL_THICKNESS)[0][0],
        )
        height = SHEET_LABEL_HEIGHT + image.shape[0]
        if x and (
            x + width > SHEET_EDGE or y + height > SHEET_EDGE
        ):  # 本行放不下就换行。
            x, y, row = 0, y + row + SHEET_GAP, 0
        if y and y + height > SHEET_EDGE:
            flush(y - SHEET_GAP)
            cells, x, y, row = [], 0, 0, 0
        cells.append((entry, label, image, x, y, x + width))
        x, row = x + width + SHEET_GAP, max(row, height)
    if cells:
        flush(y + row)
    return sheets


COMMANDS = {
    "speech": speech,
    "align": align,
    "scan": scan,
    "refine": refine,
}


def send(**message):
    """标准输出每行一个事件。命令结果在所有推理任务结束后发送。"""
    print(
        json.dumps(message, ensure_ascii=False, allow_nan=False),
        file=control,
        flush=True,
    )


def main():
    """每次进程只执行一个命令。图集不导入 ORT，纯音频不加载图像依赖。"""
    job = json.loads(sys.stdin.readline())
    command = job["command"]
    initialize(command)
    if command == "sheet":
        return sheet(**job["args"])

    from ort_runtime import SpeechRuntime, VisionRuntime

    vision = command in ("scan", "refine")
    runtime = (
        VisionRuntime(**job["runtime"], send=send)
        if vision
        else SpeechRuntime(**job["runtime"])
    )
    try:
        result = COMMANDS[command](runtime, **job["args"])
        if vision and runtime.selection:
            result["runtime"] = runtime.selection
        return result
    finally:
        runtime.close()


if __name__ == "__main__":
    # Agility SDK 会直接向文件描述符 1 写诊断。保留原管道发 JSON，再把原生日志转到 stderr。
    control = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    try:
        send(result=main())
    except Exception as error:
        traceback.print_exc()
        try:
            send(error=str(error))
        except OSError:  # 宿主已关闭管道时不再以 BrokenPipeError 覆盖原始异常。
            pass
        raise SystemExit(1) from error
