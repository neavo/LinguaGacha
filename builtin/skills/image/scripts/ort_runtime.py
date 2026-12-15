"""本地 ONNX 推理。两个技能可独立覆盖，设备策略、租约和 OCR 契约须同步维护。"""

import ctypes
import importlib.metadata
import json
import os
import re
import shutil
import struct
import sys
import tempfile
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from itertools import groupby
from pathlib import Path

import numpy as np
import onnxruntime as ort

VISION_THREADS = 4  # 主通道单次推理线程数，WebGPU 未接管的算子也使用此配置。
MIN_DXC = (1, 10)  # Windows EP 0.6.0 随附的 DXC 1.8 无法编译 Dawn 请求的着色器。
REASON_LIMIT = 160  # 完整异常写入 stderr，工具回执只保留单行摘要。


def _debug(message):
    """工作区将诊断写入 stderr 日志，stdout 只传递 JSON。"""
    print(f"[ort] {message}", file=sys.stderr, flush=True)


def _version(path):
    """从 Windows 文件版本资源的 VS_FIXEDFILEINFO 读取四段版本号。"""
    api = ctypes.windll.version
    size = api.GetFileVersionInfoSizeW(str(path), None)
    buf = ctypes.create_string_buffer(size)
    ptr, length = ctypes.c_void_p(), ctypes.c_uint()
    if (
        not size
        or not api.GetFileVersionInfoW(str(path), 0, size, buf)
        or not api.VerQueryValueW(buf, "\\", ctypes.byref(ptr), ctypes.byref(length))
        or length.value < 16
    ):
        return None
    # 签名和结构版本之后是 dwFileVersionMS、dwFileVersionLS，各含两段。
    high, low = struct.unpack_from("<II", ctypes.string_at(ptr, 16), 8)
    return high >> 16, high & 0xFFFF, low >> 16, low & 0xFFFF


def _machine(path):
    """直接比较 EP 与宿主 DLL 的 PE Machine，避免仿真进程误用系统架构。"""
    try:
        with path.open("rb") as file:
            file.seek(60)
            offset_bytes = file.read(4)
            if len(offset_bytes) < 4:
                return None
            file.seek(int.from_bytes(offset_bytes, "little"))
            header = file.read(6)
            if len(header) < 6:
                return None
            signature, machine = struct.unpack("<4sH", header)
            return machine if signature == b"PE\0\0" else None
    except OSError:
        return None


def _ep_library(library, version, host_dir, cache_dir):
    """只在 Windows 随包 DXC 过旧时借用同架构宿主 DLL，不改写 uv 硬链接缓存。"""
    if sys.platform != "win32" or not host_dir or not cache_dir:
        return library
    source = library.parent
    host = Path(host_dir) / "dxcompiler.dll"
    bundled = _version(source / host.name)
    if not bundled or bundled[:2] >= MIN_DXC:
        _debug(f"DXC: bundled={bundled}, using original EP")
        return library
    replacement = _version(host)
    machine = _machine(library)
    if (
        not replacement
        or replacement[:2] < MIN_DXC
        or machine is None
        or _machine(host) != machine
    ):
        _debug(f"DXC: bundled={bundled}, no compatible host DLL ({replacement})")
        return library

    cache = Path(cache_dir)
    tag = ".".join(map(str, replacement))
    target = cache / f"{version}-dxc-{tag}-{machine:04x}"
    _debug(f"DXC: {bundled} -> {tag}, EP={target}")
    if not target.exists():
        cache.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache) as temp:
            staging = Path(temp) / "ep"
            for dll in source.rglob("*.dll"):
                dest = staging / dll.relative_to(source)
                dest.parent.mkdir(parents=True, exist_ok=True)
                original = host if dll == source / host.name else dll
                try:
                    os.link(original, dest)
                except OSError:  # 跨卷或文件系统不支持硬链接时单独复制。
                    shutil.copy2(original, dest)
            try:
                staging.rename(target)
            except FileExistsError:  # Windows 同卷重命名原子发布，另一工程已先完成。
                pass
    return target / library.name


def _vram(meta):
    """统一 DXGI 的字节数和带单位的显存值，缺失时保留枚举顺序。"""
    match = re.fullmatch(
        r"(\d+(?:\.\d+)?)\s*([KMGT]?)I?B?",
        str(meta.get("DxgiVideoMemory", "")).strip().upper(),
    )
    if not match:
        return 0
    return int(float(match[1]) * 1024 ** ("", "K", "M", "G", "T").index(match[2]))


def _select_device(devices, platform):
    """macOS 接受统一内存硬件，其余平台只选独显，同容量优先首张。"""
    candidates = []
    for device in devices:
        meta = device.device.metadata
        if platform == "darwin":
            name = meta.get("Description") or device.device.vendor or ""
            if meta.get("AdapterType", "").lower() == "cpu" or any(
                tag in name.lower() for tag in ("software", "llvmpipe", "swiftshader")
            ):
                continue
        elif meta.get("Discrete") != "1":
            continue
        candidates.append(device)
    return max(candidates, key=lambda d: _vram(d.device.metadata), default=None)


def _probe(host_dir, cache_dir):
    """注册 EP 后枚举真实设备，D3D12 的适配器索引与高性能偏好配套使用。"""
    import onnxruntime_ep_webgpu as ep

    version = importlib.metadata.version("onnxruntime-ep-webgpu")
    _debug(f"onnxruntime={ort.__version__} webgpu={version} platform={sys.platform}")
    library = _ep_library(Path(ep.get_library_path()), version, host_dir, cache_dir)
    ort.register_execution_provider_library("webgpu", str(library))
    devices = [d for d in ort.get_ep_devices() if d.ep_name == ep.get_ep_name()]
    _debug(f"devices: {[d.device.metadata for d in devices]}")
    device = _select_device(devices, sys.platform)
    if device is None:
        return None
    options = {"powerPreference": "high-performance"}
    if sys.platform == "win32":
        options["dawnBackendType"] = "D3D12"
        index = device.device.metadata.get("DxgiHighPerformanceIndex")
        if index not in (None, ""):  # "0" 和 0 都是有效适配器索引。
            options["adapterIndex"] = str(index)
    _debug(f"selected: {device.device.metadata} options={options}")
    return device, options


def _session(path, threads, gpu=None):
    """只允许本层处理设备故障。ORT 自带重试会向 stdout 打印错误并隐式切到 CPU。"""
    options = ort.SessionOptions()
    options.intra_op_num_threads = threads
    options.inter_op_num_threads = 1
    options.log_severity_level = 3
    if gpu:
        device, settings = gpu
        options.add_provider_for_devices([device], settings)
    elif threads > 1:
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        options.add_session_config_entry("session.set_denormal_as_zero", "1")
    start = time.perf_counter()
    session = ort.InferenceSession(
        path,
        sess_options=options,
        providers=None if gpu else ["CPUExecutionProvider"],
        enable_fallback=False,
    )
    if gpu and device.ep_name not in session.get_providers():
        raise RuntimeError("WebGPU provider was not enabled")
    elapsed = (time.perf_counter() - start) * 1000
    _debug(
        f"loaded {path} ({'webgpu' if gpu else 'cpu'}, {threads} threads, {elapsed:.0f}ms)"
    )
    return session


def _check(array, shape, *, probability=False):
    """模型输出进入后处理前拒绝形状、类型与数值异常，坏概率图不能当成空白。"""
    if array.shape != shape or array.dtype != np.float32:
        raise ValueError(f"Expected float32 {shape}, got {array.dtype} {array.shape}")
    if probability:
        if not (array.min() >= 0 and array.max() <= 1):  # NaN 也不能通过比较。
            raise ValueError("Invalid probability map")
    elif not np.isfinite(array).all():
        raise ValueError("Non-finite model output")


def _detect(session, data):
    """每个输入像素对应一个文字概率。"""
    batch, _, height, width = data.shape
    output = session.run(None, {session.get_inputs()[0].name: data})[0]
    _check(output, (batch, 1, height, width), probability=True)
    return output


class VisionRuntime:
    """CPU 线程各自缓存会话，WebGPU 会话串行使用。降级直接复用当前线程池。"""

    def __init__(self, *, models, device, host_dir, ep_cache_dir, workers, send):
        """首次主模型请求才探测设备，纯 CPU 任务无需租约。"""
        self.models = models
        self.device = device
        self.host_dir = host_dir
        self.cache_dir = ep_cache_dir
        self.workers = workers
        self.send = send
        self.primary = ThreadPoolExecutor(max_workers=workers)
        self.light = ThreadPoolExecutor(
            max_workers=1
        )  # 动态宽度 OCR 单独执行，避免阻塞检测。
        self.cpu = threading.local()
        self.lock = threading.Lock()
        self.used_primary = self.used_light = (
            False  # 常驻进程按命令记录实际用过的通道。
        )
        self.gpu = None
        self.sessions = {}  # WebGPU 会话只在主通道锁内创建和使用。
        self.selection = None  # 进程内只选卡一次，降级后不再探测。

    def _fallback(self, stage, error):
        """保留完整堆栈供排查，避免把长篇驱动错误写进工具回执。"""
        _debug(f"WebGPU failed: {stage}")
        traceback.print_exc()
        reason = " ".join(str(error).split())[:REASON_LIMIT] or type(error).__name__
        self.selection = {"device": "cpu", "fallback": reason}
        self.send(event="log", text=f"WebGPU 不可用，已切换至 CPU（{reason}）")

    def _select(self):
        """租约失败属于宿主错误，不能当作设备故障绕过排队或取消。"""
        reason = "手动指定"
        if self.device == "auto":
            try:
                self.gpu = _probe(self.host_dir, self.cache_dir)
            except Exception as error:  # noqa: BLE001 可选 EP 的原生异常没有公共基类。
                self._fallback("probe", error)
                return
            reason = (
                "未检测到可用 GPU" if sys.platform == "darwin" else "未检测到独立显卡"
            )
        if self.gpu:
            # Node 逐条发命令，当前命令结束前，stdin 只可能收到这一次租约应答。
            self.send(event="acquire_gpu")
            line = sys.stdin.readline()
            if not line or not json.loads(line).get("lease_ack"):
                raise EOFError("GPU lease channel closed")
            meta = self.gpu[0].device.metadata
            name = meta.get("Description") or self.gpu[0].device.vendor or "WebGPU"
            self.selection = {"device": "webgpu", "adapter": name}
            memory = _vram(meta)
            suffix = f"，{memory / 1024**3:.1f} GB" if memory else ""
            self.send(event="log", text=f"推理设备：WebGPU（{name}{suffix}）")
        else:
            self.selection = {"device": "cpu"}
            text = f"推理设备：CPU（{reason}，{self.workers}×{VISION_THREADS} 并发）"
            _debug(text)
            self.send(event="log", text=text)

    def _cpu(self, kind, run, data, threads):
        """线程池负责分派任务，同一线程逐次复用本模型会话。"""
        sessions = vars(self.cpu)
        if kind not in sessions:
            sessions[kind] = _session(self.models[kind], threads)
        return run(sessions[kind], data)

    def _run(self, kind, run, data):
        """锁内完成一次 GPU 推理或切换，排队任务出锁后可并行重试 CPU。"""
        with self.lock:
            if self.selection is None:
                if self.gpu:  # 已选卡却未取得租约，宿主已中止本次命令。
                    raise EOFError("GPU lease channel closed")
                self._select()
            if self.gpu:
                try:
                    if kind not in self.sessions:
                        self.sessions[kind] = _session(
                            self.models[kind], VISION_THREADS, self.gpu
                        )
                    return run(self.sessions[kind], data)
                except Exception as error:  # noqa: BLE001 仅捕获 GPU 会话与输出错误，CPU 重试原样抛出。
                    self._fallback(kind, error)
                # 必须先离开 except，避免异常堆栈仍引用会话时提前归还租约。
                self.sessions.clear()
                self.gpu = None
                self.send(event="release_gpu")
        return self._cpu(kind, run, data, VISION_THREADS)

    def close(self):
        """正常退出由 Node 确认进程结束后归还租约，清理超时交给宿主监管。"""
        self.primary.shutdown()
        self.light.shutdown()
        self.sessions.clear()

    def take_summary(self):
        """只反映本条命令。仅填色或调整版式时不沿用上次扫描的设备。"""
        summary = self.selection if self.used_primary else None
        if self.used_light and not self.used_primary:
            summary = {"device": "cpu"}
        self.used_primary = self.used_light = False
        return summary

    def finish_scan(self):
        """所有页已结算，释放检测与气泡缓存，避免与下一阶段 LaMa 争用内存。"""
        self.sessions.clear()
        self.cpu = threading.local()
        _debug("released scan sessions")

    def submit(self, kind, data):
        """在进入设备重试边界前核对单页输入，轻量模型始终交给独立 CPU 线程。"""
        channels, stride = INPUTS[kind]
        if (
            data.ndim != 4
            or data.dtype != np.float32
            or data.shape[:2] != (1, channels)
            or not data.size
            or data.shape[2] % stride
            or data.shape[3] % stride
        ):
            raise ValueError(f"Invalid {kind} input: {data.shape}")
        if kind in ("recognition", "text_mask"):
            if kind == "recognition" and data.shape[2] != RECOGNITION_HEIGHT:
                raise ValueError(f"Invalid recognition input: {data.shape}")
            self.used_light = True  # 不等待主通道，扫描时可与下一页检测重叠。
            run = self._text if kind == "recognition" else _mask
            return self.light.submit(self._cpu, kind, run, data, VISION_THREADS)
        self.used_primary = True
        return self.primary.submit(self._run, kind, PRIMARY[kind], data)

    def _text(self, session, data):
        """仅识别线程读取词典。首尾分别补 blank 和空格，与模型类别逐项对应。"""
        if not hasattr(self, "vocabulary"):
            lines = (
                Path(self.models["dictionary"]).read_text(encoding="utf-8").splitlines()
            )
            self.vocabulary = ["", *filter(None, lines), " "]
        logits = session.run(None, {session.get_inputs()[0].name: data})[0]
        _, steps, _ = logits.shape
        if not steps:
            raise ValueError("Empty recognition output")
        _check(logits, (1, steps, len(self.vocabulary)))
        # CTC 先合并连续编号再去 blank，保留被 blank 隔开的同字。
        tokens = logits[0].argmax(axis=-1).tolist()
        return "".join(
            self.vocabulary[token] for token, _ in groupby(tokens) if token
        ).strip()


def _bubble(session, data):
    """输出顺序固定为三个检测尺度合并的候选框与四分之一分辨率的掩码原型。"""
    height, width = data.shape[2:]
    boxes, masks = session.run(
        ["output0", "output1"], {session.get_inputs()[0].name: data}
    )
    _check(boxes, (1, 37, 21 * (height // 32) * (width // 32)))
    _check(masks, (1, 32, height // 4, width // 4))
    return boxes, masks


def _mask(session, data):
    """分割模型直接接收 RGB 和提示掩码四通道。"""
    mask = session.run(None, {session.get_inputs()[0].name: data})[0]
    _check(mask, (1, 1, *data.shape[2:]), probability=True)
    return mask


def _inpaint(session, data):
    """LaMa 分开接收图像和掩码。无效输出先重试 CPU，再由 repair 决定填色。"""
    image = data[:, :3]
    output = session.run(None, {"image": image, "mask": data[:, 3:]})[0]
    _check(output, image.shape)
    return output


# 输入通道数与空间步长。LaMa 的 FFT 要求比笔画分割更严格。
INPUTS = {
    "bubble": (3, 32),
    "detection": (3, 1),
    "recognition": (3, 1),
    "text_mask": (4, 32),
    "inpaint": (4, 64),
}
RECOGNITION_HEIGHT = 48
PRIMARY = {"bubble": _bubble, "detection": _detect, "inpaint": _inpaint}
