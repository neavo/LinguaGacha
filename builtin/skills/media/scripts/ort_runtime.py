"""本地 ONNX 推理。两个技能可独立覆盖，设备策略与租约契约须同步维护。"""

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
from pathlib import Path

import numpy as np
import onnxruntime as ort

VISION_THREADS = 4  # 视觉会话单次推理线程数，CPU 通道与 WebGPU 未接管算子共用。
MIN_DXC = (1, 10)  # Windows EP 0.6.0 随附的 DXC 1.8 无法编译 Dawn 请求的着色器。
DISCRETE_VRAM = 1024**3  # 缺少 `Discrete` 时，以 1 GiB 专用显存为界。
REASON_LIMIT = 160  # 完整异常写入 stderr，工具回执只保留单行摘要。
PROBABILITY_EPS = 1e-5  # 容忍 SIMD 与 GPU 超越函数近似的少量 ULP 漂移。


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


def _vram(meta, platform):
    """读取专用显存字节数：Windows 取 DXGI 元数据，Linux 按需读 amdgpu sysfs。"""
    match = re.fullmatch(
        r"(\d+(?:\.\d+)?)\s*([KMGT]?)I?B?",
        str(meta.get("DxgiVideoMemory", "")).strip().upper(),
    )
    if match:
        return int(float(match[1]) * 1024 ** ("", "K", "M", "G", "T").index(match[2]))
    bus = meta.get("pci_bus_id") if platform.startswith("linux") else None
    if not bus:
        return 0
    try:
        return int(Path("/sys/bus/pci/devices", bus, "mem_info_vram_total").read_text())
    except (OSError, ValueError):  # 非 amdgpu 驱动或容器无 sysfs 时安全回落为未知。
        return 0


def _adapter_index(meta):
    """解析 Windows 高性能适配器序号，缺失或非负整数以外的值返回 None。"""
    try:
        index = int(meta.get("DxgiHighPerformanceIndex"))
    except (TypeError, ValueError):  # 非 Windows 或元数据缺失时按无序位处理。
        return None
    return index if index >= 0 else None


def _select_device(devices, platform):
    """macOS 接受硬件 GPU，其余平台只选独显；按实证标志、显存与高性能序号稳定择优。"""
    best = best_key = None
    for device in devices:
        if device.device.type != ort.OrtHardwareDeviceType.GPU:
            continue
        meta = device.device.metadata
        vram = _vram(meta, platform)
        discrete = meta.get("Discrete")
        if platform != "darwin":
            if discrete == "0":
                continue
            if discrete != "1" and vram < DISCRETE_VRAM:
                continue
        index = _adapter_index(meta)
        # 优先 DXCore 实证独显，再比专用显存，同容量取更小的高性能序号以避开虚拟副本与无序枚举漂移。
        key = (discrete == "1", vram, -(index if index is not None else sys.maxsize))
        if best_key is None or key > best_key:
            best, best_key = device, key
    return best


def _parse_device(device):
    """校验设备策略并返回手动适配器序号，自动或 CPU 模式返回 None。"""
    if device in ("auto", "cpu"):
        return None
    if isinstance(device, str):
        match = re.fullmatch(r"gpu:(0|[1-9][0-9]*)", device)
        if match:
            return int(match[1])
    raise ValueError(
        f"Invalid device {device!r}; expected 'auto', 'cpu', or 'gpu:<index>'"
    )


def _describe_gpu(known, requested, platform):
    """构造回执中的适配器名称与面向用户的设备描述，无确切映射时不冒充硬件名。"""
    if known is None:
        if requested != "auto":
            return requested, f"WebGPU（{requested}）"
        return "WebGPU", "WebGPU"
    meta = known.device.metadata
    name = (
        meta.get("Description")
        or known.device.vendor
        or meta.get("pci_bus_id")
        or "WebGPU"
    )
    parts = [requested, name] if requested != "auto" else [name]
    memory = _vram(meta, platform)
    if memory:
        parts.append(f"{memory / 1024**3:.1f} GB")
    return name, f"WebGPU（{'，'.join(parts)}）"


def _probe(host_dir, cache_dir, adapter_index=None):
    """注册 EP 后枚举真实设备；`adapter_index` 为 None 时自动选独显，否则透传给 Dawn 后端选卡。"""
    import onnxruntime_ep_webgpu as ep

    version = importlib.metadata.version("onnxruntime-ep-webgpu")
    _debug(f"onnxruntime={ort.__version__} webgpu={version} platform={sys.platform}")
    library = _ep_library(Path(ep.get_library_path()), version, host_dir, cache_dir)
    ort.register_execution_provider_library("webgpu", str(library))
    devices = [d for d in ort.get_ep_devices() if d.ep_name == ep.get_ep_name()]
    summary = [
        {
            "type": d.device.type.name,
            "vendor": d.device.vendor,
            **(
                {"vendor_id": f"0x{d.device.vendor_id:04x}"}
                if d.device.vendor_id
                else {}
            ),
            **(
                {"device_id": f"0x{d.device.device_id:04x}"}
                if d.device.device_id
                else {}
            ),
            **d.device.metadata,
        }
        for d in devices
    ]
    _debug(f"devices: {summary}")
    gpu_devices = [d for d in devices if d.device.type == ort.OrtHardwareDeviceType.GPU]
    if adapter_index is None:
        selected = _select_device(gpu_devices, sys.platform)
        if selected is None:
            return None
        target_index = (
            _adapter_index(selected.device.metadata)
            if sys.platform == "win32"
            else None
        )
        # 仅在序号明确映射（Windows）或单卡唯一确定时透传硬件信息，多卡无映射时不冒充硬件名。
        known = selected if target_index is not None or len(gpu_devices) == 1 else None
        ep_device = selected
    else:
        if not gpu_devices:
            raise RuntimeError(f"未检测到可用 WebGPU 设备（gpu:{adapter_index}）")
        target_index = adapter_index
        if sys.platform == "win32":
            known = next(
                (
                    d
                    for d in gpu_devices
                    if _adapter_index(d.device.metadata) == adapter_index
                ),
                None,
            )
        else:
            known = (
                gpu_devices[0] if adapter_index == 0 and len(gpu_devices) == 1 else None
            )
        # EP C++ 创建后端时忽略传入的 OrtEpDevice 身份，仅按 dawnBackendType + adapterIndex 选物理卡。
        ep_device = known or gpu_devices[0]

    options = {"powerPreference": "high-performance"}
    if sys.platform == "win32":
        options["dawnBackendType"] = "D3D12"
    elif sys.platform.startswith("linux"):
        # 显式限定 Vulkan 防止 Dawn 混入 OpenGL 后端；macOS 省略（EP C++ 暂不接受 "Metal"）。
        options["dawnBackendType"] = "Vulkan"
    if target_index is not None:  # 0 也是有效适配器索引，与 Dawn 后端枚举槽位一一对应。
        options["adapterIndex"] = str(target_index)
    _debug(f"selected: {known.device.metadata if known else None} options={options}")
    return (ep_device, options), known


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
        low, high = float(array.min()), float(array.max())
        if not (
            low >= -PROBABILITY_EPS and high <= 1.0 + PROBABILITY_EPS
        ):  # NaN 也不能通过比较。
            raise ValueError(f"Invalid probability map: [{low}, {high}]")
    elif not np.isfinite(array).all():
        raise ValueError("Non-finite model output")


def _detect(session, data):
    """每个输入像素对应一个文字概率。"""
    batch, _, height, width = data.shape
    output = session.run(None, {session.get_inputs()[0].name: data})[0]
    _check(output, (batch, 1, height, width), probability=True)
    return output


def _recognize(session, data, valid_steps):
    """只读取 `feat` 与 `fg`（跳过 logits 分配），并按有效步数与前景门控裁剪特征序列。"""
    import ocr

    steps = data.shape[3] // ocr.RECOGNITION_STRIDE
    feat, fg = session.run(["feat", "fg"], {session.get_inputs()[0].name: data})
    _check(feat, (len(data), steps, ocr.RECOGNITION_DIFF_DIM))
    _check(fg, (len(data), steps), probability=True)
    return [
        ocr.trim_foreground(feat[i, :step], fg[i, :step])
        for i, step in enumerate(valid_steps)
    ]


class VisionRuntime:
    """CPU 线程各自缓存会话，WebGPU 会话串行使用。降级直接复用当前线程池。"""

    def __init__(
        self, *, models, device, host_dir, ep_cache_dir, workers, send, fallback=None
    ):
        """首次主模型请求才探测设备，纯 CPU 任务无需租约。"""
        self.models = models  # 模型键到本地 ONNX 文件路径的映射。
        self.device = device  # 推理设备策略（"auto"、"cpu" 或 "gpu:<序号>"）。
        self.adapter_index = _parse_device(device)  # 手动显卡序号，否则 None。
        self.fallback = fallback  # 原生崩溃后由 Node 传回，沿用进程内降级回执。
        self.host_dir = host_dir  # 宿主可执行文件目录，用于借用兼容 DXC DLL。
        self.cache_dir = ep_cache_dir  # WebGPU EP 修补缓存目录。
        self.workers = workers  # CPU 推理通道并发数。
        self.send = send  # 向 Node 控制管道发送 JSON 事件的回调。
        self.primary = ThreadPoolExecutor(max_workers=workers)  # 视觉主模型线程池。
        self.light = ThreadPoolExecutor(max_workers=1)  # OCR 独占一个 CPU 线程。
        self.cpu = threading.local()  # 各工作线程独占的 CPU 会话缓存。
        self.lock = threading.Lock()  # 串行化设备选卡与 WebGPU 会话访问。
        self.gpu = None  # 已选中的 WebGPU 设备与会话选项，降级或失败后清空。
        self.error = None  # 选卡、租约或手动 GPU 致命错误，供并发批次直接重抛。
        self.sessions = {}  # WebGPU 会话只在主通道锁内创建和使用。
        self.selection = None  # 已生效的设备回执摘要；WebGPU 首次建会话成功后写入。

    def _fallback(self, stage, error):
        """保留完整堆栈供排查，避免把长篇驱动错误写进工具回执。"""
        _debug(f"WebGPU failed: {stage}")
        traceback.print_exc()
        reason = " ".join(str(error).split())[:REASON_LIMIT] or type(error).__name__
        self.selection = {"device": "cpu", "fallback": reason}
        self.send(event="log", text=f"WebGPU 不可用，已切换至 CPU（{reason}）")

    def _select(self):
        """探测候选设备并按需申请租约；WebGPU 返回待发布的 `(回执摘要, 启用日志)`，等首个会话创建成功后再发送。"""
        reason = "WebGPU 降级" if self.fallback else "手动指定"
        candidate = None
        if self.device != "cpu":
            self.send(event="probe_gpu", active=True)
            try:
                candidate = _probe(self.host_dir, self.cache_dir, self.adapter_index)
            except Exception as error:  # noqa: BLE001 可选 EP 的异常没有公共基类。
                if self.device != "auto":
                    raise
                self._fallback("probe", error)
                return None
            finally:
                self.send(event="probe_gpu", active=False)
            reason = (
                "未检测到可用 GPU" if sys.platform == "darwin" else "未检测到独立显卡"
            )
        if candidate is not None:
            gpu, known = candidate
            # Node 逐条发命令，当前命令结束前，stdin 只可能收到这一次租约应答。
            self.send(event="acquire_gpu")
            line = sys.stdin.readline()
            if not line or not json.loads(line).get("lease_ack"):
                raise EOFError("GPU lease channel closed")
            adapter, detail = _describe_gpu(known, self.device, sys.platform)
            self.gpu = gpu
            return (
                {"device": "webgpu", "adapter": adapter},
                f"画面检测设备：{detail}",
            )
        self.selection = {"device": "cpu"}
        if self.fallback:
            self.selection["fallback"] = self.fallback
        text = f"画面检测设备：CPU（{reason}，{self.workers}×{VISION_THREADS} 并发）"
        _debug(text)
        self.send(event="log", text=text)
        return None

    def _cpu(self, kind, run, data):
        """线程池负责分派任务，同一线程逐次复用本模型会话。"""
        sessions = vars(self.cpu)
        if kind not in sessions:
            sessions[kind] = _session(self.models[kind], VISION_THREADS)
        return run(sessions[kind], data)

    def _run(self, kind, run, data):
        """锁内完成一次 GPU 推理或切换，排队任务出锁后可并行重试 CPU。"""
        with self.lock:
            if self.error is not None:
                raise self.error
            pending_gpu = None  # 仅首次选卡后暂存待发布的 `(回执摘要, 启用日志)`。
            if self.selection is None:
                try:
                    pending_gpu = self._select()
                except BaseException as error:
                    self.error = error
                    raise
            if self.gpu:
                try:
                    if kind not in self.sessions:
                        self.sessions[kind] = _session(
                            self.models[kind], VISION_THREADS, self.gpu
                        )
                    if pending_gpu is not None:
                        # 首个 WebGPU 会话创建成功后再落盘回执与启用日志，避免越界选卡误打成功日志。
                        selection, text = pending_gpu
                        self.selection = selection
                        _debug(text)
                        self.send(event="log", text=text)
                    return run(self.sessions[kind], data)
                except BaseException as error:
                    if self.device != "auto" or not isinstance(error, Exception):
                        self.error = error
                        self.sessions.clear()
                        self.gpu = None
                        raise
                    self._fallback(kind, error)
                # 必须先离开 except，避免异常堆栈仍引用会话时提前归还租约。
                self.sessions.clear()
                self.gpu = None
                self.send(event="release_gpu")
        return self._cpu(kind, run, data)

    def close(self):
        """正常退出由 Node 确认进程结束后归还租约，清理超时交给宿主监管。"""
        self.primary.shutdown()
        self.light.shutdown()
        self.sessions.clear()

    def submit_detection(self, data):
        """解码线程提供连续帧批次，时间校准只提交一帧。"""
        if (
            data.ndim != 4
            or data.dtype != np.float32
            or data.shape[1] != 3
            or not data.size
        ):
            raise ValueError(f"Unexpected detection input: {data.shape}")
        return self.primary.submit(self._run, "detection", _detect, data)

    def submit_recognition(self, data, *, valid_steps):
        """按步长对齐合批提交识别，单 CPU 线程返回逐行前景裁剪后的字形特征矩阵。"""
        import ocr

        if (
            data.ndim != 4
            or data.dtype != np.float32
            or data.shape[1:3] != (3, ocr.RECOGNITION_HEIGHT)
            or not data.size
            or data.shape[3] < ocr.RECOGNITION_MIN_WIDTH
            or data.shape[3] % ocr.RECOGNITION_STRIDE != 0
        ):
            raise ValueError(f"Unexpected recognition input: {data.dtype} {data.shape}")
        max_steps = data.shape[3] // ocr.RECOGNITION_STRIDE
        if (
            len(valid_steps) != len(data)
            or min(valid_steps) < 1
            or max(valid_steps) > max_steps
        ):
            raise ValueError(
                f"Unexpected recognition valid_steps: {valid_steps} (max={max_steps})"
            )
        return self.light.submit(
            self._cpu,
            "recognition",
            lambda session, batch: _recognize(session, batch, valid_steps),
            data,
        )


VAD_STATE_SHAPE = (1, 128, 19, 1)  # 每层 FSMN 跨音频块的循环缓存。
VAD_CACHES = 4


class SpeechRuntime:
    """人声检测按解码顺序推进，只有识别和对齐需要多线程。"""

    def __init__(self, *, models, workers, threads):
        """分词器只读共享，编码器和解码器按工作线程独占。"""
        import cohere

        self.models = models
        self.threads = threads
        self.workers = workers
        self.tokenizers = cohere.CohereTokenizers(
            models["asr_tokenizer"], models["asr_alignment_tokenizer"]
        )
        self.pool = ThreadPoolExecutor(max_workers=workers)
        self.local = threading.local()  # 各工作线程独占的编码器与解码器会话缓存。
        self.state = None  # FSMN-VAD 四层循环状态缓存，跨音频块传递。
        self.warmup = None  # VAD 期间提交的首份 ASR 预热任务，首次识别前结算。

    def _encoder(self):
        """对齐只用编码器，不加载解码器。"""
        if not hasattr(self.local, "encoder"):
            self.local.encoder = _session(self.models["asr_encoder"], self.threads)
        return self.local.encoder

    def _load_asr(self):
        """预热与首次请求走相同的线程本地缓存。"""
        encoder = self._encoder()
        if not hasattr(self.local, "decoder"):
            self.local.decoder = _session(self.models["asr_decoder"], self.threads)
        return encoder, self.local.decoder

    def warmup_asr(self):
        """VAD 期间预热首份识别会话；多批次时其余工作线程按需懒加载。"""
        self.warmup = self.pool.submit(self._load_asr)
        self.vad = _session(self.models["vad"], 1)

    def detect_speech(self, features):
        """四层缓存一起验收，失败后不能将半更新状态带入下一块。"""
        import fsmn_vad

        if (
            features.ndim != 3
            or features.shape[0] != 1
            or features.shape[2] != fsmn_vad.FEATURES
            or not 1 <= features.shape[1] <= fsmn_vad.BLOCK_FRAMES
        ):
            raise ValueError(f"Invalid VAD input: {features.shape}")
        state, self.state = self.state, None
        if state is None:
            state = [np.zeros(VAD_STATE_SHAPE, np.float32) for _ in range(VAD_CACHES)]
        feeds = {f"in_cache{i}": cache for i, cache in enumerate(state)}
        feeds["speech"] = features
        names = ["logits", *(f"out_cache{i}" for i in range(VAD_CACHES))]
        logits, *caches = self.vad.run(names, feeds)
        _check(logits, (1, features.shape[1], fsmn_vad.PDFS))
        for cache in caches:
            _check(cache, VAD_STATE_SHAPE)
        self.state = caches
        return logits

    def submit_asr(self, chunks, *, pad_leads, durations, language):
        """将一批时长相近的片段交给下一个空闲线程。"""
        import cohere

        if self.warmup is not None:
            self.warmup.result()
            self.warmup = None

        def recognize():
            """在线程池内取得当前线程的会话。"""
            return cohere.recognize_batch(
                *self._load_asr(),
                self.tokenizers,
                chunks,
                pad_leads=pad_leads,
                durations=durations,
                language=language,
            )

        return self.pool.submit(recognize)

    def align(self, pcm, rows, duration):
        """解码和对齐在同一工作线程完成，避免额外线程池排队等待。"""
        import cohere

        return cohere.align_utterances(
            self._encoder(), self.tokenizers, pcm, rows, duration
        )

    def close(self):
        """等待预热或已提交的语音批次退出。"""
        self.pool.shutdown()
