"""Cohere Transcribe 2.0 Nano Python 推理模块。

提供 NeMo 128 维 Log-Mel 前端、v3 融合双图微批推理（含 Decoder 动态缩批）
与 Layer-8 80ms CTC 词级/带状走廊对齐。
"""

from __future__ import annotations

import json
import math
import re
import unicodedata
from itertools import pairwise
from pathlib import Path

import numpy as np

SAMPLE_RATE = 16000  # 输入音频采样率（Hz）。
N_FFT = 512  # STFT 点数。
BINS = (N_FFT >> 1) + 1  # 实数 FFT 单边频点数（257）。
WIN_LENGTH = 400  # 25 ms 窗长（采样数）。
HOP_LENGTH = 160  # 10 ms 帧移（采样数）。
MEL_BINS = 128  # Mel 滤波通道数。
PREEMPHASIS = np.float32(0.97)  # 一阶预加重系数。
LOG_FLOOR = 2.0**-24  # 对数下限，防止零能量取对数溢出。
NORM_EPS = 1e-5  # 逐句方差归一化分母平滑项。
SUBSAMPLING = 8  # 编码器下采样倍率，每帧对应 80 ms。
CTC_HOP_SAMPLES = SUBSAMPLING * HOP_LENGTH  # 单帧 CTC 对应的采样数（1280）。
CTC_HOP_SECONDS = CTC_HOP_SAMPLES / SAMPLE_RATE  # 80 ms CTC 帧步长（秒）。
ALIGN_WINDOW_SECONDS = 20  # 对齐滑窗上限（秒），与编码器训练及本地分段上限一致。
ALIGN_OVERLAP_SECONDS = 1  # 滑窗左右上下文重叠（秒），避免长音频切缝截断发音。
ALIGN_BAND_MIN_SECONDS = 12  # 带状走廊最小单边容差（秒），防止漏句时短台词漂移进缺口。
ALIGN_BAND_DRIFT_RATIO = (
    0.25  # 随相对时刻放宽的漂移容差比例，覆盖 10% 级纯音频时间压缩。
)
ALIGN_CLUSTER_GAP_SECONDS = (
    2.5  # 同句内相邻词元间隔超限时切簇，取主发声簇防跨静音拉宽。
)
ALIGN_TAIL_SECONDS = (
    0.6  # 句尾留白上限（秒），与 `speech.mjs` 一致，受下句起点与片段时长截断。
)
ALIGN_BATCH_SIZE = 4  # 对齐滑窗微批大小。
EOS_ID = 3  # `<|endoftext|>` 终止符编号。
DECODER_LAYERS = 4  # 解码器 Transformer 层数。
KV_HEADS = 4  # 解码器自注意力 KV 头数（GQA 8/4）。
HEAD_DIM = 128  # 解码器单头维度。
MAX_DECODE_STEPS = 442  # 单窗解码步数上限（448 减去 6 位提示词）。
REPEAT_MAX_PERIOD = 8  # 按 token 检测短语和带标点的重复片段。
REPEAT_LIMIT = 24  # 给真实台词中连续十几到二十遍的重复留出余量。
# 固定 5 位提示前缀：`<|startofaudio|> <|startofcontext|> <|startoftranscript|> <|pnc|> <|verbatim|>`。
PROMPT_PREFIX = (13764, 7, 4, 5, 221)
BYTE_TOKEN = re.compile(
    r"^<0x([0-9A-Fa-f]{2})>$"
)  # SentencePiece 字节回退 token 模式。


def _hz_to_mel(hz: float) -> float:
    """Slaney 标度 Hz -> Mel（与 NeMo / librosa `htk=False` 一致）。"""
    return (
        (3.0 * hz) / 200.0
        if hz < 1000.0
        else 15.0 + (27.0 * math.log(hz / 1000.0)) / math.log(6.4)
    )


def _mel_to_hz(mel: float) -> float:
    """Slaney 标度 Mel -> Hz 逆映射。"""
    return (
        (200.0 * mel) / 3.0
        if mel < 15.0
        else 1000.0 * math.exp((math.log(6.4) / 27.0) * (mel - 15.0))
    )


def _create_frontend() -> tuple[np.ndarray, np.ndarray]:
    """构造 NeMo 居中补零对称 Hann 窗（400 -> 512）与 257×128 Slaney Mel 滤波矩阵。"""
    full_win = np.zeros(N_FFT, dtype=np.float32)
    left = (N_FFT - WIN_LENGTH) >> 1  # 左侧补零偏移（56）。
    full_win[left : left + WIN_LENGTH] = np.hanning(WIN_LENGTH)

    mel_min = _hz_to_mel(0.0)
    mel_max = _hz_to_mel(SAMPLE_RATE / 2.0)
    points = MEL_BINS + 2
    hz_pts = np.array(
        [
            _mel_to_hz(mel_min + ((mel_max - mel_min) * i) / (points - 1))
            for i in range(points)
        ],
        dtype=np.float64,
    )
    freqs = np.arange(BINS, dtype=np.float64) * (SAMPLE_RATE / N_FFT)
    mel = np.zeros((MEL_BINS, BINS), dtype=np.float32)
    for m in range(MEL_BINS):
        f_left, f_center, f_right = hz_pts[m], hz_pts[m + 1], hz_pts[m + 2]
        enorm = 2.0 / (f_right - f_left)  # Slaney 等面积归一化因子。
        lower = (freqs - f_left) / (f_center - f_left)
        upper = (f_right - freqs) / (f_right - f_center)
        mel[m] = (np.maximum(0.0, np.minimum(lower, upper)) * enorm).astype(np.float32)
    return full_win, np.ascontiguousarray(mel.T)


_FULL_WIN, _MEL_T = _create_frontend()


def compute_features(audio: np.ndarray) -> np.ndarray | None:
    """计算单段 16kHz PCM 的归一化 128 维 Log-Mel 特征；短于 2 帧返回 None。"""
    audio = np.asarray(audio, dtype=np.float32)
    count = len(audio)
    valid_frames = count // HOP_LENGTH
    if valid_frames < 2:
        return None

    pad = N_FFT >> 1  # 中心对齐补零（左右各 256 采样）。
    padded = np.zeros(count + N_FFT, dtype=np.float32)
    padded[pad] = audio[0]
    padded[pad + 1 : pad + count] = audio[1:] - PREEMPHASIS * audio[:-1]

    frames = np.lib.stride_tricks.sliding_window_view(padded, N_FFT)[::HOP_LENGTH]
    windowed = frames * _FULL_WIN
    spectrum = np.fft.rfft(windowed, n=N_FFT, axis=-1)
    power = (spectrum.real * spectrum.real + spectrum.imag * spectrum.imag).astype(
        np.float32
    )
    spec = np.log(power @ _MEL_T + np.float32(LOG_FLOOR)).astype(np.float32)

    # 逐通道统计有效帧均值与无偏标准差（ddof=1 贝塞尔修正），与 NeMo 前端一致。
    valid_spec = spec[:valid_frames].astype(np.float64)
    mean = valid_spec.mean(axis=0)
    inv_std = (
        1.0 / (valid_spec.std(axis=0, ddof=1, mean=mean[None]) + NORM_EPS)
    ).astype(np.float32)
    spec[:valid_frames] = (valid_spec - mean) * inv_std
    spec[valid_frames:] = 0.0  # 居中补零多出一帧，编码器掩码不计入这帧。
    return spec


class CohereTokenizers:
    """主分词器与 80ms 对齐分词器，提供语种提示词、片段还原与对齐编码。"""

    def __init__(
        self, tokenizer_path: str | Path, alignment_tokenizer_path: str | Path
    ):
        """两套词表的编号独立，不能用解码编号直接做强制对齐。"""
        tok = json.loads(Path(tokenizer_path).read_text(encoding="utf-8"))
        self._id_to_piece: dict[int, str] = {}
        self._special_ids: set[int] = set()
        self._special_map: dict[str, int] = {}
        for piece, idx in tok["model"]["vocab"].items():
            self._id_to_piece[int(idx)] = piece
        for added in tok.get("added_tokens") or []:
            idx = int(added["id"])
            content = added["content"]
            self._id_to_piece[idx] = content
            self._special_map[content] = idx
            if added.get("special"):
                self._special_ids.add(idx)

        align_tok = json.loads(
            Path(alignment_tokenizer_path).read_text(encoding="utf-8")
        )
        self._align_vocab: dict[str, int] = {
            k: int(v) for k, v in align_tok["model"]["vocab"].items()
        }
        self.blank_id: int = self._align_vocab["▁"]
        self._max_key_len = max(map(len, self._align_vocab))

    def prompt_for(self, language: str) -> list[int]:
        """返回指定语种（或 `auto` 自动检测）的 6 位解码提示词编号序列。"""
        tag = "<|unklang|>" if language == "auto" else f"<|{language}|>"
        lang_id = self._special_map.get(tag)
        if lang_id is None:
            raise ValueError(f"Unsupported ASR language: {language}")
        return [*PROMPT_PREFIX, lang_id]

    def decode_pieces(self, ids: list[int]) -> list[str]:
        """将生成的 token 序列还原为展示片段，合并 `<0x..>` 字节回退并保留 `▁` 词首空格与标点。"""
        pieces: list[str] = []
        byte_buf = bytearray()

        def flush() -> None:
            """连续字节拼成完整字符后再解码。"""
            if not byte_buf:
                return
            text = byte_buf.decode("utf-8", errors="replace")
            if text:
                pieces.append(text)
            byte_buf.clear()

        for token_id in ids:
            if token_id in self._special_ids:
                continue
            piece = self._id_to_piece.get(token_id)
            if piece is None:
                continue
            match = BYTE_TOKEN.match(piece)
            if match:
                byte_buf.append(int(match.group(1), 16))
            else:
                flush()
                pieces.append(piece.replace("▁", " "))
        flush()
        return pieces

    def encode_align(self, piece: str) -> list[int]:
        """将单个展示片段做 NFKC 小写归一化后，按最长匹配切分为对齐词表编号。"""
        text = unicodedata.normalize("NFKC", piece).lower()
        ids: list[int] = []
        i, length = 0, len(text)
        vocab, blank_id, max_key = self._align_vocab, self.blank_id, self._max_key_len
        while i < length:
            for span in range(min(max_key, length - i), 0, -1):
                token_id = vocab.get(text[i : i + span])
                if token_id is not None:
                    if token_id != blank_id:
                        ids.append(token_id)
                    i += span
                    break
            else:
                i += 1  # 对齐词表不认识的字符仍保留在展示文本中。
        return ids


def viterbi_align(
    ctc_logits: np.ndarray,
    num_frames: int,
    labels: list[int],
    blank_id: int,
    *,
    split: int = 1,
    min_frames: list[int] | None = None,
    max_frames: list[int] | None = None,
) -> tuple[np.ndarray, np.ndarray] | None:
    """CTC Viterbi 强制对齐核心，返回 `(first, last)` 帧索引数组；不可达返回 None。"""
    total_t = num_frames * split
    num_labels = len(labels)
    num_states = 2 * num_labels + 1
    states = np.full(num_states, blank_id, dtype=np.int32)
    states[1::2] = labels

    can_skip = (states[2:] != blank_id) & (states[2:] != states[:-2])
    prev = np.full(num_states, -np.inf, dtype=np.float32)
    back = np.zeros((total_t, num_states), dtype=np.uint8)

    prev[0] = ctc_logits[0, states[0]]
    if min_frames is None or (min_frames[0] <= 0 <= max_frames[0]):
        prev[1] = ctc_logits[0, states[1]]

    min_arr = np.asarray(min_frames, dtype=np.int32) if min_frames is not None else None
    max_arr = np.asarray(max_frames, dtype=np.int32) if max_frames is not None else None

    for t in range(1, total_t):
        emit = ctc_logits[t // split, states]
        best = prev.copy()
        step = back[t]
        # 只在分数严格更高时前进。平分时优先停留，其次前进一步，最后才跨 blank。
        step[1:] = prev[:-1] > best[1:]
        np.maximum(best[1:], prev[:-1], out=best[1:])
        skip = can_skip & (prev[:-2] > best[2:])
        np.copyto(best[2:], prev[:-2], where=skip)
        step[2:][skip] = 2
        prev = best + emit
        if min_arr is not None:
            # 只限制标签发射时间，blank 可以吸收静音与漏句。
            prev[1::2][(t < min_arr) | (t > max_arr)] = -np.inf

    state = num_states - 1 if prev[-1] > prev[-2] else num_states - 2
    if not np.isfinite(prev[state]):
        return None

    # 逆序回溯时首次到达的是末帧，最后一次才是起点，无需保存完整路径。
    first = np.empty(num_labels, dtype=np.int32)
    last = np.full(num_labels, -1, dtype=np.int32)
    for t in range(total_t - 1, -1, -1):
        if state & 1:
            index = state // 2
            first[index] = t
            if last[index] == -1:
                last[index] = t
        state -= int(back[t, state])
    return first, last


def _align_pieces(
    ctc_logits: np.ndarray,
    num_frames: int,
    pieces: list[str],
    tokenizers: CohereTokenizers,
    pad_lead: float,
    duration: float,
) -> dict[str, list]:
    """80ms CTC Viterbi 强制对齐，保留标点片段并输出与 `tokens` 等长的相对起点秒数。"""
    if not pieces:
        return {"tokens": [], "timestamps": []}

    labels: list[int] = []
    offsets = []  # 片段对应的首个对齐标签，标点等无标签片段沿用前一时间。
    for piece in pieces:
        ids = tokenizers.encode_align(piece)
        offsets.append(len(labels) if ids else None)
        labels.extend(ids)

    def fallback() -> dict[str, list]:
        """没有可达路径时按时长均分，保留所有已识别片段。"""
        n = len(pieces)
        return {
            "tokens": pieces,
            "timestamps": [duration * i / n for i in range(n)],
        }

    if not labels or num_frames == 0:
        return fallback()

    repeats = sum(left == right for left, right in pairwise(labels))
    needed = len(labels) + repeats
    split = 1 if num_frames >= needed else (2 if num_frames * 2 >= needed else 0)
    if split == 0:
        return fallback()

    aligned = viterbi_align(
        ctc_logits, num_frames, labels, tokenizers.blank_id, split=split
    )
    if aligned is None:
        return fallback()

    first, _ = aligned
    hop_sec = CTC_HOP_SECONDS / split
    timestamps: list[float] = []
    last_time = 0.0
    for offset in offsets:
        if offset is not None:
            last_time = max(0.0, min(duration, int(first[offset]) * hop_sec - pad_lead))
        timestamps.append(last_time)
    return {"tokens": pieces, "timestamps": timestamps}


def _align_utterance_logits(
    ctc_logits: np.ndarray,
    num_frames: int,
    rows: list[dict],
    tokenizers: CohereTokenizers,
    duration: float,
) -> list[dict]:
    """利用整段 80ms CTC logits 对外部对白行执行带状走廊强制对齐。"""
    if not rows or num_frames == 0:
        return rows

    labels: list[int] = []
    min_frames: list[int] = []
    max_frames: list[int] = []
    row_ranges: list[tuple[int, int]] = []
    for row in rows:
        ids = tokenizers.encode_align(row["message"])
        start_idx = len(labels)
        margin = max(
            ALIGN_BAND_MIN_SECONDS,
            ALIGN_BAND_DRIFT_RATIO * max(row["start"], row["end"]),
        )
        min_t = max(0, math.floor((row["start"] - margin) / CTC_HOP_SECONDS))
        max_t = min(num_frames - 1, math.ceil((row["end"] + margin) / CTC_HOP_SECONDS))
        labels.extend(ids)
        min_frames.extend([min_t] * len(ids))
        max_frames.extend([max_t] * len(ids))
        row_ranges.append((start_idx, len(labels)))
    if not labels:
        return rows

    # 走廊上下界强制单调非降，避免相邻粗时间局部倒挂阻断合法路径。
    for i in range(1, len(labels)):
        min_frames[i] = max(min_frames[i], min_frames[i - 1])
    for i in range(len(labels) - 2, -1, -1):
        max_frames[i] = min(max_frames[i], max_frames[i + 1])

    repeats = sum(left == right for left, right in pairwise(labels))
    if num_frames < len(labels) + repeats:
        return rows

    aligned = viterbi_align(
        ctc_logits,
        num_frames,
        labels,
        tokenizers.blank_id,
        min_frames=min_frames,
        max_frames=max_frames,
    )
    if aligned is None:
        return rows

    first, last = aligned
    bounds: list[dict[str, float] | None] = []
    for a, b in row_ranges:
        if a >= b:
            bounds.append(None)
            continue
        # 跨长静音时取词元最多的连续簇，数量相同保留最早一簇。
        cuts = [a]
        for k in range(a + 1, b):
            if (
                int(first[k]) - int(last[k - 1])
            ) * CTC_HOP_SECONDS > ALIGN_CLUSTER_GAP_SECONDS:
                cuts.append(k)
        cuts.append(b)
        begin, end = max(pairwise(cuts), key=lambda pair: pair[1] - pair[0])
        bounds.append(
            {
                "start": int(first[begin]) * CTC_HOP_SECONDS,
                "last_start": int(first[end - 1]) * CTC_HOP_SECONDS,
                "last_end": (int(last[end - 1]) + 1) * CTC_HOP_SECONDS,
            }
        )

    out_rows: list[dict] = []
    for index, row in enumerate(rows):
        bound = bounds[index]
        if bound is None:
            out_rows.append(row)
            continue
        next_start = duration
        for j in range(index + 1, len(bounds)):
            if bounds[j] is not None:
                next_start = bounds[j]["start"]
                break
        start = round(max(0.0, min(duration - 0.01, bound["start"])), 2)
        raw_end = min(
            next_start,
            max(bound["last_end"], bound["last_start"] + ALIGN_TAIL_SECONDS),
        )
        end = round(min(duration, max(start + 0.01, raw_end)), 2)
        out_rows.append({**row, "start": start, "end": end})
    return out_rows


def _encode_batch(encoder, chunks: list[np.ndarray]):
    """批量提取 Log-Mel 特征并执行编码器，返回编码结果与各样本有效帧数。"""
    batch = len(chunks)
    feat_list = [compute_features(chunk) for chunk in chunks]
    max_frames = max((len(f) for f in feat_list if f is not None), default=0)
    if not max_frames:
        return None

    batch_feats = np.zeros((batch, max_frames, MEL_BINS), dtype=np.float32)
    batch_mask = np.zeros((batch, max_frames), dtype=bool)
    for b, feat in enumerate(feat_list):
        if feat is None:
            continue
        batch_feats[b, : len(feat)] = feat
        batch_mask[b, : len(feat) - 1] = True

    outputs = encoder.run(
        None, {"input_features": batch_feats, "attention_mask": batch_mask}
    )
    enc = {out.name: arr for out, arr in zip(encoder.get_outputs(), outputs)}
    return enc, enc["encoder_mask"].sum(axis=1).tolist()


def _trim_repeat_loop(tokens: list[int]) -> bool:
    """从最短周期查找末尾循环。命中时保留首遍供上下文校对，并通知解码器停止。"""
    for period in range(1, REPEAT_MAX_PERIOD + 1):
        start = len(tokens) - period * REPEAT_LIMIT
        if start < 0:
            break
        if tokens[start:] == tokens[-period:] * REPEAT_LIMIT:
            del tokens[start + period :]
            return True
    return False


def _decode_batch(
    decoder, enc: dict[str, np.ndarray], batch: int, prompt: list[int]
) -> list[list[int]]:
    """逐步贪心解码，每轮移除已生成终止符或陷入重复循环的序列。"""
    enc_mask = enc["encoder_mask"]
    enc_frames = int(enc_mask.shape[1])
    cross_bias = np.where(enc_mask, np.float32(0.0), np.float32(-1e4)).reshape(
        batch, 1, 1, enc_frames
    )
    # 交叉注意力复用编码器输出。自注意力缓存初始长度为零，每步换成模型返回的新缓存。
    feeds = {
        "input_ids": np.tile(np.asarray(prompt, dtype=np.int64), (batch, 1)),
        "cross_bias": cross_bias,
    }
    for layer in range(DECODER_LAYERS):
        for key in ("k", "v"):
            feeds[f"c{key}{layer}"] = enc[f"c{key}{layer}"]
            feeds[f"p{key}{layer}"] = np.empty(
                (batch, KV_HEADS, 0, HEAD_DIM), dtype=np.float32
            )

    generated: list[list[int]] = [[] for _ in range(batch)]
    active = generated.copy()  # 只缩减外层列表，各序列仍写入原批次对应的结果。
    dec_out_names = [out.name for out in decoder.get_outputs()]

    for _ in range(MAX_DECODE_STEPS):
        out = dict(zip(dec_out_names, decoder.run(None, feeds), strict=True))
        best = out["logits"].argmax(axis=1)
        keep: list[int] = []
        for i, (seq, token) in enumerate(zip(active, best.tolist(), strict=True)):
            if token == EOS_ID:
                continue
            seq.append(token)
            if not _trim_repeat_loop(seq):
                keep.append(i)
        if not keep:
            break
        for layer in range(DECODER_LAYERS):
            feeds[f"pk{layer}"] = out[f"nk{layer}"]
            feeds[f"pv{layer}"] = out[f"nv{layer}"]

        # 序列、注意力缓存和下一步输入必须按同一组行号缩批。
        if len(keep) < len(active):
            active = [active[i] for i in keep]
            feeds = {
                key: value[keep] for key, value in feeds.items() if key != "input_ids"
            }
            best = best[keep]
        feeds["input_ids"] = best.astype(np.int64, copy=False)[:, None]

    return generated


def recognize_batch(
    encoder,
    decoder,
    tokenizers: CohereTokenizers,
    chunks: list[np.ndarray],
    *,
    pad_leads: list[float],
    durations: list[float],
    language: str,
) -> list[dict[str, list]]:
    """对一批 16kHz PCM 切片执行编码、带动态缩批的自回归解码与 80ms CTC 对齐。"""
    prompt = tokenizers.prompt_for(language)
    encoded = _encode_batch(encoder, chunks)
    if encoded is None:
        return [{"tokens": [], "timestamps": []} for _ in chunks]

    enc, valid_lens = encoded
    generated = _decode_batch(decoder, enc, len(chunks), prompt)
    ctc_logits = enc["ctc_logits"]
    results = []
    for b in range(len(chunks)):
        pieces = tokenizers.decode_pieces(generated[b])
        results.append(
            _align_pieces(
                ctc_logits[b],
                valid_lens[b],
                pieces,
                tokenizers,
                pad_leads[b],
                durations[b],
            )
        )
    return results


def align_utterances(
    encoder,
    tokenizers: CohereTokenizers,
    pcm: np.ndarray,
    rows: list[dict],
    duration: float,
) -> list[dict]:
    """仅运行编码器以 1s 重叠滑窗提取整段 80ms CTC logits，并对外部对白行执行带状走廊强制对齐。"""
    pcm = np.asarray(pcm, dtype=np.float32)
    if not rows or len(pcm) == 0:
        return rows

    pad = ALIGN_OVERLAP_SECONDS * SAMPLE_RATE
    core = (ALIGN_WINDOW_SECONDS - 2 * ALIGN_OVERLAP_SECONDS) * SAMPLE_RATE
    windows = []
    for core_start in range(0, len(pcm), core):
        core_end = min(len(pcm), core_start + core)
        win_start = max(0, core_start - pad)
        win_end = min(len(pcm), core_end + pad)
        windows.append(
            (
                pcm[win_start:win_end],
                # 1 秒上下文是 12.5 帧，按原时间轴向上取整，避免后续片段错开 80 ms。
                (core_start - win_start + CTC_HOP_SAMPLES // 2) // CTC_HOP_SAMPLES,
                math.ceil((core_end - core_start) / CTC_HOP_SAMPLES),
            )
        )

    parts: list[np.ndarray] = []
    for pos in range(0, len(windows), ALIGN_BATCH_SIZE):
        group = windows[pos : pos + ALIGN_BATCH_SIZE]
        encoded = _encode_batch(encoder, [item[0] for item in group])
        if encoded is None:
            continue
        enc, valid_lens = encoded
        ctc_logits = enc["ctc_logits"]
        for b, (_, lead_frames, want_frames) in enumerate(group):
            keep = max(0, min(valid_lens[b] - lead_frames, want_frames))
            if keep == 0:
                continue
            parts.append(ctc_logits[b, lead_frames : lead_frames + keep].copy())

    if not parts:
        return rows
    full_logits = parts[0] if len(parts) == 1 else np.concatenate(parts, axis=0)
    return _align_utterance_logits(
        full_logits, int(full_logits.shape[0]), rows, tokenizers, duration
    )
