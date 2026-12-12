/**
 * Cohere Transcribe 2.0 Nano 纯 JS 推理模块：NeMo 128 维 Log-Mel 前端、
 * v3 融合双图微批推理（含 Decoder 动态缩批）与 Layer-8 80ms CTC 词级对齐。
 */
import { readFileSync } from "node:fs";

const SAMPLE_RATE = 16000; // 输入音频采样率（Hz）。
const N_FFT = 512; // STFT 点数。
const BINS = (N_FFT >> 1) + 1; // 实数 FFT 单边频点数（257）。
const WIN_LENGTH = 400; // 25 ms 窗长（采样数）。
const HOP_LENGTH = 160; // 10 ms 帧移（采样数）。
const MEL_BINS = 128; // Mel 滤波通道数。
const PREEMPHASIS = 0.97; // 一阶预加重系数。
const LOG_FLOOR = 2 ** -24; // 对数下限，防止零能量取对数溢出。
const NORM_EPS = 1e-5; // 逐句方差归一化分母平滑项。
const SUBSAMPLING = 8; // 编码器下采样倍率，每帧对应 80 ms。
const CTC_HOP_SAMPLES = SUBSAMPLING * HOP_LENGTH; // 单帧 CTC 对应的采样数（1280）。
const CTC_HOP_SECONDS = CTC_HOP_SAMPLES / SAMPLE_RATE; // 80 ms CTC 帧步长（秒）。
const ALIGN_WINDOW_SECONDS = 20; // 对齐滑窗上限（秒），与编码器训练及本地分段上限一致。
const ALIGN_OVERLAP_SECONDS = 1; // 滑窗左右上下文重叠（秒），避免长音频切缝截断发音。
const ALIGN_BAND_MIN_SECONDS = 12; // 带状走廊最小单边容差（秒），防止漏句时短台词漂移进缺口。
const ALIGN_BAND_DRIFT_RATIO = 0.25; // 随相对时刻放宽的漂移容差比例，足以覆盖 10% 级纯音频时间压缩。
const ALIGN_CLUSTER_GAP_SECONDS = 2.5; // 同句内相邻词元间隔超过该值时切簇，取主发声簇防跨静音拉宽。
const ALIGN_TAIL_SECONDS = 0.6; // 句尾留白上限（秒），与 `speech.mjs` 一致，受下句起点与片段时长截断。
const ALIGN_BATCH_SIZE = 4; // 对齐滑窗微批大小。
const EOS_ID = 3; // `<|endoftext|>` 终止符编号。
const DECODER_LAYERS = 4; // 解码器 Transformer 层数。
const KV_HEADS = 4; // 解码器自注意力 KV 头数（GQA 8/4）。
const HEAD_DIM = 128; // 解码器单头维度。
const MAX_DECODE_STEPS = 442; // 单窗解码步数上限（448 减去 6 位提示词）。
// 固定 5 位提示前缀：`<|startofaudio|> <|startofcontext|> <|startoftranscript|> <|pnc|> <|verbatim|>`。
const PROMPT_PREFIX = Object.freeze([13764, 7, 4, 5, 221]);
const BYTE_TOKEN = /^<0x([0-9A-Fa-f]{2})>$/u; // SentencePiece 字节回退 token 模式。

/** 预计算 512 点基 2 FFT 倒序表与旋转因子。 */
function make_fft(size) {
  const bits = Math.log2(size) | 0; // 位反转所需的二进制位数。
  const rev = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  const cos = new Float32Array(size >> 1);
  const sin = new Float32Array(size >> 1);
  for (let i = 0; i < size >> 1; i++) {
    const angle = (-2 * Math.PI * i) / size;
    cos[i] = Math.cos(angle);
    sin[i] = Math.sin(angle);
  }
  return { size, rev, cos, sin };
}

/** 512 点实数 FFT 功率谱，写入长度 257 的 `out`；`re` / `im` 为调用方复用的工作缓冲。 */
function rfft_power(frame, out, re, im) {
  const { size, rev, cos, sin } = FFT512;
  im.fill(0); // 复用缓冲前清空上一帧残留虚部；`re` 由下方双射倒序写满。
  for (let i = 0; i < size; i++) re[rev[i]] = frame[i];
  // 按基 2 蝶形逐级合并，单次计算完成 512 点复数变换。
  for (let len = 2; len <= size; len <<= 1) {
    const half = len >> 1;
    const step = size / len;
    for (let i = 0; i < size; i += len) {
      for (let j = 0; j < half; j++) {
        const k = j * step;
        const wr = cos[k];
        const wi = sin[k];
        const a = i + j;
        const b = a + half;
        const tr = wr * re[b] - wi * im[b];
        const ti = wr * im[b] + wi * re[b];
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  for (let i = 0; i < BINS; i++) out[i] = re[i] * re[i] + im[i] * im[i];
}

/** Slaney 标度 Hz -> Mel（与 NeMo / librosa `htk=False` 一致）。 */
function hz_to_mel(hz) {
  return hz < 1000 ? (3 * hz) / 200 : 15 + (27 * Math.log(hz / 1000)) / Math.log(6.4);
}

/** Slaney 标度 Mel -> Hz 逆映射。 */
function mel_to_hz(mel) {
  return mel < 15 ? (200 * mel) / 3 : 1000 * Math.exp((Math.log(6.4) / 27) * (mel - 15));
}

/** 构造 NeMo 居中补零对称 Hann 窗（400 -> 512）与 128×257 Slaney Mel 滤波矩阵。 */
function create_frontend() {
  const full_win = new Float32Array(N_FFT);
  const left = (N_FFT - WIN_LENGTH) >> 1; // 左侧补零偏移（56）。
  for (let n = 0; n < WIN_LENGTH; n++) {
    full_win[left + n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (WIN_LENGTH - 1));
  }

  const mel_min = hz_to_mel(0);
  const mel_max = hz_to_mel(SAMPLE_RATE / 2);
  const points = MEL_BINS + 2; // 含左右边界的三角滤波器中心频率点。
  const hz_pts = new Float64Array(points);
  for (let i = 0; i < points; i++) {
    hz_pts[i] = mel_to_hz(mel_min + ((mel_max - mel_min) * i) / (points - 1));
  }

  const mel = new Float32Array(MEL_BINS * BINS);
  const mel_start = new Int32Array(MEL_BINS); // 各通道首个非零频点下标，跳过三角滤波外的零权。
  const mel_end = new Int32Array(MEL_BINS); // 各通道末个非零频点的开区间终点。
  const freq_step = SAMPLE_RATE / N_FFT;
  for (let m = 0; m < MEL_BINS; m++) {
    const f_left = hz_pts[m];
    const f_center = hz_pts[m + 1];
    const f_right = hz_pts[m + 2];
    const enorm = 2 / (f_right - f_left); // Slaney 等面积归一化因子。
    const row = m * BINS;
    let end = 0;
    for (let k = 0; k < BINS; k++) {
      const f = k * freq_step;
      const lower = (f - f_left) / (f_center - f_left);
      const upper = (f_right - f) / (f_right - f_center);
      const weight = Math.max(0, Math.min(lower, upper)) * enorm;
      mel[row + k] = weight;
      if (weight > 0) {
        if (end === 0) mel_start[m] = k;
        end = k + 1;
      }
    }
    mel_end[m] = end;
  }
  return { full_win, mel, mel_start, mel_end };
}

const FFT512 = make_fft(N_FFT); // 512 点 FFT 预计算表。
const FRONTEND = create_frontend(); // Hann 窗与 128-Mel 滤波矩阵，模块加载时计算一次。

/** 计算单段 16kHz PCM 的归一化 128 维 Log-Mel 特征；短于 2 帧返回 null。 */
function compute_features(audio) {
  const count = audio.length;
  const valid_frames = Math.floor(count / HOP_LENGTH); // 有效帧数，用于掩码与统计归一化。
  if (valid_frames < 2) return null;

  const pad = N_FFT >> 1; // 中心对齐补零（左右各 256 采样）。
  const padded = new Float32Array(count + N_FFT);
  padded[pad] = audio[0];
  for (let i = 1; i < count; i++) padded[pad + i] = audio[i] - PREEMPHASIS * audio[i - 1];

  const num_frames = 1 + Math.floor((padded.length - N_FFT) / HOP_LENGTH);
  const { full_win, mel, mel_start, mel_end } = FRONTEND;
  const spec = new Float32Array(num_frames * MEL_BINS);
  const frame_buf = new Float32Array(N_FFT); // 加窗后的单帧时域输入缓冲。
  const power = new Float32Array(BINS); // 单帧单边功率谱缓冲。
  const fft_re = new Float32Array(N_FFT); // 帧循环复用的 FFT 实部工作缓冲。
  const fft_im = new Float32Array(N_FFT); // 帧循环复用的 FFT 虚部工作缓冲。

  for (let t = 0; t < num_frames; t++) {
    const base = t * HOP_LENGTH;
    for (let i = 0; i < N_FFT; i++) frame_buf[i] = padded[base + i] * full_win[i];
    rfft_power(frame_buf, power, fft_re, fft_im);
    const row = t * MEL_BINS;
    for (let m = 0; m < MEL_BINS; m++) {
      const m_off = m * BINS;
      const start = mel_start[m];
      const end = mel_end[m];
      let sum = 0;
      for (let b = start; b < end; b++) sum += mel[m_off + b] * power[b];
      spec[row + m] = Math.log(sum + LOG_FLOOR);
    }
  }

  // 逐通道统计有效帧均值与无偏标准差（valid_frames - 1 贝塞尔修正），与 NeMo 前端一致。
  const mean = new Float64Array(MEL_BINS);
  for (let t = 0; t < valid_frames; t++) {
    const off = t * MEL_BINS;
    for (let m = 0; m < MEL_BINS; m++) mean[m] += spec[off + m];
  }
  for (let m = 0; m < MEL_BINS; m++) mean[m] /= valid_frames;

  const variance = new Float64Array(MEL_BINS);
  for (let t = 0; t < valid_frames; t++) {
    const off = t * MEL_BINS;
    for (let m = 0; m < MEL_BINS; m++) {
      const d = spec[off + m] - mean[m];
      variance[m] += d * d;
    }
  }
  const inv_std = new Float32Array(MEL_BINS);
  for (let m = 0; m < MEL_BINS; m++) {
    inv_std[m] = 1 / (Math.sqrt(variance[m] / (valid_frames - 1)) + NORM_EPS);
  }

  const mask = new Uint8Array(num_frames);
  for (let t = 0; t < num_frames; t++) {
    const off = t * MEL_BINS;
    if (t < valid_frames) {
      mask[t] = 1;
      for (let m = 0; m < MEL_BINS; m++) spec[off + m] = (spec[off + m] - mean[m]) * inv_std[m];
    } else {
      for (let m = 0; m < MEL_BINS; m++) spec[off + m] = 0;
    }
  }
  return { features: spec, mask, num_frames };
}

/** 加载主分词器与 80ms 对齐分词器，提供语种提示词、片段还原与对齐编码。 */
export function load_tokenizers(tokenizer_path, alignment_tokenizer_path) {
  const tok = JSON.parse(readFileSync(tokenizer_path, "utf8"));
  const id_to_piece = [];
  const special_ids = new Set(); // 解码展示文本时跳过的特殊控制 token。
  const special_map = new Map(); // 特殊 token 名称到编号的索引，用于查找语种标签。
  for (const [piece, id] of Object.entries(tok.model.vocab)) id_to_piece[id] = piece;
  for (const added of tok.added_tokens ?? []) {
    id_to_piece[added.id] = added.content;
    special_map.set(added.content, added.id);
    if (added.special) special_ids.add(added.id);
  }

  /** 返回指定语种（或 `auto` 自动检测）的 6 位解码提示词编号序列。 */
  function prompt_for(language) {
    const tag = language === "auto" ? "<|unklang|>" : `<|${language}|>`;
    const lang_id = special_map.get(tag);
    if (lang_id === undefined) throw new Error(`Unsupported ASR language: ${language}`);
    return [...PROMPT_PREFIX, lang_id];
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  /** 将生成的 token 序列还原为展示片段，合并 `<0x..>` 字节回退并保留 `▁` 词首空格与标点。 */
  function decode_pieces(ids) {
    const pieces = [];
    const bytes = [];
    const flush = () => {
      if (!bytes.length) return;
      const text = decoder.decode(Uint8Array.from(bytes));
      if (text) pieces.push(text);
      bytes.length = 0;
    };
    for (const id of ids) {
      if (special_ids.has(id)) continue;
      const piece = id_to_piece[id];
      if (piece === undefined) continue;
      const match = BYTE_TOKEN.exec(piece);
      if (match) bytes.push(Number.parseInt(match[1], 16));
      else {
        flush();
        pieces.push(piece.replaceAll("▁", " "));
      }
    }
    flush();
    return pieces;
  }

  const align_tok = JSON.parse(readFileSync(alignment_tokenizer_path, "utf8"));
  const align_vocab = new Map(Object.entries(align_tok.model.vocab));
  const blank_id = align_vocab.get("▁"); // CTC blank 符号编号。
  let max_key_len = 1; // 对齐词表最长词条长度，限定最长匹配窗口。
  for (const key of align_vocab.keys()) if (key.length > max_key_len) max_key_len = key.length;

  /** 将单个展示片段做 NFKC 小写归一化后，按最长匹配切分为对齐词表编号。 */
  function encode_align(piece) {
    const text = piece.normalize("NFKC").toLowerCase();
    const ids = [];
    let i = 0;
    while (i < text.length) {
      let matched = false;
      const max_len = Math.min(max_key_len, text.length - i);
      for (let len = max_len; len >= 1; len--) {
        const id = align_vocab.get(text.slice(i, i + len));
        if (id !== undefined) {
          if (id !== blank_id) ids.push(id);
          i += len;
          matched = true;
          break;
        }
      }
      if (!matched) i++;
    }
    return ids;
  }

  return { prompt_for, decode_pieces, encode_align, blank_id };
}

/**
 * CTC Viterbi 强制对齐核心：在给定帧数与可选逐标签帧走廊 `[min_frames, max_frames]` 内，
 * 搜索单调最优路径并返回每个标签的首末出现帧；路径不可达时返回 `null`。
 */
function viterbi_align(
  ctc_logits,
  num_frames,
  vocab_size,
  labels,
  blank_id,
  { split = 1, min_frames, max_frames } = {},
) {
  const total_t = num_frames * split; // 上采样后的总时间步数。
  // 展开为 `2*L+1` 的 blank/label 交替状态；非重复标签允许跳过中间 blank（步长 2）。
  const num_states = 2 * labels.length + 1;
  const states = new Int32Array(num_states).fill(blank_id);
  for (let i = 0; i < labels.length; i++) states[2 * i + 1] = labels[i];
  const can_skip = new Uint8Array(num_states);
  for (let s = 2; s < num_states; s++) {
    if (states[s] !== blank_id && states[s] !== states[s - 2]) can_skip[s] = 1;
  }

  const NEG_INF = -1e30; // 不可达状态的对数得分下界。
  let prev = new Float32Array(num_states).fill(NEG_INF);
  let curr = new Float32Array(num_states);
  const back = new Uint8Array(total_t * num_states); // 回溯步长表（0/1/2）。
  prev[0] = ctc_logits[states[0]];
  if (!min_frames || (0 >= min_frames[0] && 0 <= max_frames[0])) {
    prev[1] = ctc_logits[states[1]];
  }

  for (let t = 1; t < total_t; t++) {
    const frame_off = Math.floor(t / split) * vocab_size;
    const back_off = t * num_states;
    for (let s = 0; s < num_states; s++) {
      // 带状走廊仅限制非 blank 标签的发射帧，blank 状态始终允许停留以吸收静音与漏句。
      if (min_frames && (s & 1) === 1) {
        const li = s >> 1;
        if (t < min_frames[li] || t > max_frames[li]) {
          curr[s] = NEG_INF;
          continue;
        }
      }
      let best = prev[s];
      let step = 0;
      if (s >= 1 && prev[s - 1] > best) {
        best = prev[s - 1];
        step = 1;
      }
      if (s >= 2 && can_skip[s] && prev[s - 2] > best) {
        best = prev[s - 2];
        step = 2;
      }
      curr[s] = best <= NEG_INF / 2 ? NEG_INF : best + ctc_logits[frame_off + states[s]];
      back[back_off + s] = step;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  let state = prev[num_states - 1] > prev[num_states - 2] ? num_states - 1 : num_states - 2;
  if (prev[state] <= NEG_INF / 2) return null;

  const path = new Int32Array(total_t); // 回溯得到的每帧最优状态序列。
  for (let t = total_t - 1; t >= 0; t--) {
    path[t] = state;
    state -= back[t * num_states + state];
  }

  const first = new Int32Array(labels.length).fill(-1); // 每个目标标签首次发射帧。
  const last = new Int32Array(labels.length).fill(-1); // 每个目标标签末次发射帧。
  for (let t = 0; t < total_t; t++) {
    const st = path[t];
    if (st & 1) {
      const idx = st >> 1;
      if (first[idx] === -1) first[idx] = t;
      last[idx] = t;
    }
  }
  return { first, last };
}

/** 80ms CTC Viterbi 强制对齐，保留标点片段并输出与 `tokens` 等长的相对起点秒数。 */
function align_pieces(ctc_logits, num_frames, vocab_size, pieces, tokenizers, pad_lead, duration) {
  if (!pieces.length) return { tokens: [], timestamps: [] };

  const aligned_indices = []; // 参与 CTC 对齐的片段在 `pieces` 中的下标。
  const counts = []; // 每个对齐片段展开出的对齐标签数。
  const labels = []; // 扁平化后的目标标签序列。
  for (let idx = 0; idx < pieces.length; idx++) {
    const al_ids = tokenizers.encode_align(pieces[idx]);
    if (!al_ids.length) continue;
    aligned_indices.push(idx);
    counts.push(al_ids.length);
    for (const id of al_ids) labels.push(id);
  }

  const clamp = (sec) => Math.max(0, Math.min(duration, sec));
  const fallback = () => ({
    tokens: pieces,
    timestamps: pieces.map((_, i) => (pieces.length > 1 ? (duration * i) / pieces.length : 0)),
  });
  if (!labels.length || num_frames === 0) return fallback();

  // 相邻重复标签间至少需 1 帧 blank；帧数不足时做 2× 帧上采样（40 ms），仍不足则线性兜底。
  let repeats = 0;
  for (let i = 1; i < labels.length; i++) if (labels[i] === labels[i - 1]) repeats++;
  const needed = labels.length + repeats;
  const split = num_frames >= needed ? 1 : num_frames * 2 >= needed ? 2 : 0;
  if (split === 0) return fallback();

  const aligned = viterbi_align(ctc_logits, num_frames, vocab_size, labels, tokenizers.blank_id, {
    split,
  });
  if (!aligned) return fallback();

  const hop_sec = CTC_HOP_SECONDS / split; // 帧步长：split=1 时 80 ms，split=2 时 40 ms。
  const piece_times = new Float64Array(pieces.length).fill(-1);
  let cursor = 0;
  for (let i = 0; i < aligned_indices.length; i++) {
    const start_frame = aligned.first[cursor];
    cursor += counts[i];
    piece_times[aligned_indices[i]] =
      start_frame >= 0 ? clamp(start_frame * hop_sec - pad_lead) : -1;
  }

  // 标点等不参与 CTC 对齐的片段沿用前一已对齐词的时间，避免丢失标点或破坏单调性。
  const timestamps = Array.from({ length: pieces.length });
  let last_time = 0;
  for (let i = 0; i < pieces.length; i++) {
    if (piece_times[i] >= 0) last_time = piece_times[i];
    timestamps[i] = last_time;
  }
  return { tokens: pieces, timestamps };
}

/**
 * 利用整段 80ms CTC logits 对外部对白行执行带状走廊强制对齐，返回更新起止时间的新数组。
 * 以模型粗时间构造宽松单调走廊，既覆盖纯音频 10% 级漂移，又阻止漏句缺口拉偏边缘短句；
 * 无法对齐（如帧数不足、空词元或走廊无可行路径）时保留原始相对时间，不破坏原结果。
 */
function align_utterance_logits(ctc_logits, num_frames, vocab_size, rows, tokenizers, duration) {
  if (!rows.length || num_frames === 0) return rows;

  const labels = []; // 全部对白行扁平化后的对齐标签序列。
  const min_frames = []; // 每个标签允许发射的最早帧界。
  const max_frames = []; // 每个标签允许发射的最晚帧界。
  const row_ranges = []; // 每条对白在 `labels` 中的起止下标 `[a, b)`。
  for (const row of rows) {
    const ids = tokenizers.encode_align(row.message);
    const start_idx = labels.length;
    // 取固定下限与相对时刻比例的较大值，同时覆盖句首短句与长片尾端累计漂移。
    const margin = Math.max(
      ALIGN_BAND_MIN_SECONDS,
      ALIGN_BAND_DRIFT_RATIO * Math.max(row.start, row.end),
    );
    const min_t = Math.max(0, Math.floor((row.start - margin) / CTC_HOP_SECONDS));
    const max_t = Math.min(num_frames - 1, Math.ceil((row.end + margin) / CTC_HOP_SECONDS));
    for (const id of ids) {
      labels.push(id);
      min_frames.push(min_t);
      max_frames.push(max_t);
    }
    row_ranges.push([start_idx, labels.length]);
  }
  if (!labels.length) return rows;

  // 走廊上下界强制单调非降，避免相邻粗时间局部倒挂阻断合法路径。
  for (let i = 1; i < labels.length; i++) {
    if (min_frames[i] < min_frames[i - 1]) min_frames[i] = min_frames[i - 1];
  }
  for (let i = labels.length - 2; i >= 0; i--) {
    if (max_frames[i] > max_frames[i + 1]) max_frames[i] = max_frames[i + 1];
  }

  let repeats = 0; // 相邻重复标签数，每对重复标签间至少需 1 帧 blank。
  for (let i = 1; i < labels.length; i++) if (labels[i] === labels[i - 1]) repeats++;
  if (num_frames < labels.length + repeats) return rows;

  const aligned = viterbi_align(ctc_logits, num_frames, vocab_size, labels, tokenizers.blank_id, {
    min_frames,
    max_frames,
  });
  if (!aligned) return rows;

  const round = (value) => Number(value.toFixed(2)); // 相对时间保留两位小数，与 `speech.mjs` 一致。
  // 按词元跨度切簇，单句跨长静音时仅保留词元最多的主发声簇。
  const bounds = row_ranges.map(([a, b]) => {
    if (a >= b) return null;
    const clusters = [];
    let current = { a, b: a + 1, count: 1 };
    for (let k = a + 1; k < b; k++) {
      if ((aligned.first[k] - aligned.last[k - 1]) * CTC_HOP_SECONDS > ALIGN_CLUSTER_GAP_SECONDS) {
        clusters.push(current);
        current = { a: k, b: k + 1, count: 1 };
      } else {
        current.b = k + 1;
        current.count++;
      }
    }
    clusters.push(current);
    let chosen = clusters[0];
    for (let i = 1; i < clusters.length; i++) {
      if (clusters[i].count > chosen.count) chosen = clusters[i];
    }
    return {
      start: aligned.first[chosen.a] * CTC_HOP_SECONDS,
      last_start: aligned.first[chosen.b - 1] * CTC_HOP_SECONDS,
      last_end: (aligned.last[chosen.b - 1] + 1) * CTC_HOP_SECONDS,
    };
  });

  return rows.map((row, index) => {
    const bound = bounds[index];
    if (!bound) return row;
    let next_start = duration; // 下一已对齐句的起点，限制本句尾留白不侵入下句。
    for (let j = index + 1; j < bounds.length; j++) {
      if (bounds[j] !== null) {
        next_start = bounds[j].start;
        break;
      }
    }
    const start = round(Math.max(0, Math.min(duration - 0.01, bound.start)));
    const raw_end = Math.min(
      next_start,
      Math.max(bound.last_end, bound.last_start + ALIGN_TAIL_SECONDS),
    );
    const end = round(Math.min(duration, Math.max(start + 0.01, raw_end)));
    return { ...row, start, end };
  });
}

/** 取 logits 第 `row_idx` 行的最大下标。 */
function argmax_row(data, row_idx, vocab_size) {
  const base = row_idx * vocab_size;
  let best = 0;
  let best_val = data[base];
  for (let i = 1; i < vocab_size; i++) {
    const v = data[base + i];
    if (v > best_val) {
      best_val = v;
      best = i;
    }
  }
  return best;
}

/** 批量释放一组 ORT 张量。 */
function dispose_tensors(tensors) {
  for (const tensor of tensors) tensor.dispose();
}

/** 沿第 0 维（batch）切片压缩张量，供 Decoder 动态缩批剔除已结束序列。 */
function compact_dim0(ort, tensor, keep_rows) {
  const dims = tensor.dims;
  const src = tensor.data;
  const stride = src.length / dims[0];
  const next_b = keep_rows.length;
  const dst = new Float32Array(next_b * stride);
  for (let i = 0; i < next_b; i++) {
    const row = keep_rows[i];
    dst.set(src.subarray(row * stride, (row + 1) * stride), i * stride);
  }
  return new ort.Tensor("float32", dst, [next_b, ...dims.slice(1)]);
}

/** 批量提取 Log-Mel 特征并执行编码器，返回编码输出、编码帧长与各样本有效帧数。 */
async function encode_batch(ort, encoder, chunks) {
  const batch = chunks.length;
  const feat_list = chunks.map((chunk) => compute_features(chunk));
  const max_frames = Math.max(0, ...feat_list.map((f) => (f ? f.num_frames : 0)));
  if (max_frames < 2) return null;

  const batch_feats = new Float32Array(batch * max_frames * MEL_BINS);
  const batch_mask = new Uint8Array(batch * max_frames);
  for (let b = 0; b < batch; b++) {
    const f = feat_list[b];
    if (!f) continue;
    batch_feats.set(f.features, b * max_frames * MEL_BINS);
    batch_mask.set(f.mask, b * max_frames);
  }

  const in_feats = new ort.Tensor("float32", batch_feats, [batch, max_frames, MEL_BINS]);
  const in_mask = new ort.Tensor("bool", batch_mask, [batch, max_frames]);
  let enc;
  try {
    enc = await encoder.run({ input_features: in_feats, attention_mask: in_mask });
  } finally {
    in_feats.dispose();
    in_mask.dispose();
  }

  const enc_frames = enc.encoder_mask.dims[1];
  const mask_data = enc.encoder_mask.data;
  const valid_lens = new Int32Array(batch);
  for (let b = 0; b < batch; b++) {
    let valid = 0;
    for (let s = 0; s < enc_frames; s++) if (mask_data[b * enc_frames + s]) valid++;
    valid_lens[b] = valid;
  }
  return { enc, enc_frames, valid_lens };
}

/** 带动态缩批的贪心自回归解码：任一序列吐出终止符后立即剔除，避免短句陪跑长句。 */
async function decode_batch(ort, decoder, enc, batch, prompt) {
  const enc_frames = enc.encoder_mask.dims[1];
  const mask_data = enc.encoder_mask.data;
  const bias_arr = new Float32Array(batch * enc_frames);
  for (let i = 0; i < bias_arr.length; i++) bias_arr[i] = mask_data[i] ? 0 : -1e4;
  let cross_bias = new ort.Tensor("float32", bias_arr, [batch, 1, 1, enc_frames]); // 交叉注意力掩码偏置，由本函数全权管理。
  let ck = [enc.ck0, enc.ck1, enc.ck2, enc.ck3];
  let cv = [enc.cv0, enc.cv1, enc.cv2, enc.cv3];
  let ck_owned = false; // 仅缩批后创建的副本由本函数释放，原始交叉缓存归 `enc`。
  let pk = Array.from(
    { length: DECODER_LAYERS },
    () => new ort.Tensor("float32", new Float32Array(0), [batch, KV_HEADS, 0, HEAD_DIM]),
  );
  let pv = Array.from(
    { length: DECODER_LAYERS },
    () => new ort.Tensor("float32", new Float32Array(0), [batch, KV_HEADS, 0, HEAD_DIM]),
  );

  const p_len = prompt.length;
  const init_ids = new BigInt64Array(batch * p_len);
  for (let b = 0; b < batch; b++) {
    for (let i = 0; i < p_len; i++) init_ids[b * p_len + i] = BigInt(prompt[i]);
  }
  let cur_ids = new ort.Tensor("int64", init_ids, [batch, p_len]);
  const generated = Array.from({ length: batch }, () => []);
  let active_slots = Array.from({ length: batch }, (_, i) => i); // 当前留在批内的原始样本下标。

  try {
    for (let step = 0; step < MAX_DECODE_STEPS; step++) {
      const out = await decoder.run({
        input_ids: cur_ids,
        pk0: pk[0],
        pk1: pk[1],
        pk2: pk[2],
        pk3: pk[3],
        pv0: pv[0],
        pv1: pv[1],
        pv2: pv[2],
        pv3: pv[3],
        ck0: ck[0],
        ck1: ck[1],
        ck2: ck[2],
        ck3: ck[3],
        cv0: cv[0],
        cv1: cv[1],
        cv2: cv[2],
        cv3: cv[3],
        cross_bias,
      });
      cur_ids.dispose();
      cur_ids = undefined;
      dispose_tensors(pk);
      dispose_tensors(pv);
      const next_pk = [out.nk0, out.nk1, out.nk2, out.nk3];
      const next_pv = [out.nv0, out.nv1, out.nv2, out.nv3];

      const vocab_size = out.logits.dims[1];
      const logits_data = out.logits.data;
      const keep_rows = [];
      const next_active = [];
      const next_toks = [];
      for (let r = 0; r < active_slots.length; r++) {
        const orig_idx = active_slots[r];
        const next_tok = argmax_row(logits_data, r, vocab_size);
        if (next_tok !== EOS_ID) {
          generated[orig_idx].push(next_tok);
          keep_rows.push(r);
          next_active.push(orig_idx);
          next_toks.push(next_tok);
        }
      }
      out.logits.dispose();

      if (keep_rows.length === 0) {
        pk = next_pk;
        pv = next_pv;
        break;
      }

      if (keep_rows.length < active_slots.length) {
        pk = next_pk.map((t) => compact_dim0(ort, t, keep_rows));
        pv = next_pv.map((t) => compact_dim0(ort, t, keep_rows));
        dispose_tensors(next_pk);
        dispose_tensors(next_pv);

        const next_ck = ck.map((t) => compact_dim0(ort, t, keep_rows));
        const next_cv = cv.map((t) => compact_dim0(ort, t, keep_rows));
        if (ck_owned) {
          dispose_tensors(ck);
          dispose_tensors(cv);
        }
        ck = next_ck;
        cv = next_cv;
        ck_owned = true;

        const next_bias = compact_dim0(ort, cross_bias, keep_rows);
        cross_bias.dispose();
        cross_bias = next_bias;
        active_slots = next_active;
      } else {
        pk = next_pk;
        pv = next_pv;
      }

      const next_ids = new BigInt64Array(next_toks.length);
      for (let i = 0; i < next_toks.length; i++) next_ids[i] = BigInt(next_toks[i]);
      cur_ids = new ort.Tensor("int64", next_ids, [next_toks.length, 1]);
    }
    return generated;
  } finally {
    cur_ids?.dispose();
    dispose_tensors(pk);
    dispose_tensors(pv);
    if (ck_owned) {
      dispose_tensors(ck);
      dispose_tensors(cv);
    }
    cross_bias.dispose();
  }
}

/** 对一批 16kHz PCM 切片执行编码、带动态缩批的自回归解码与 80ms CTC 对齐。 */
export async function recognize_batch(
  ort,
  sessions,
  tokenizers,
  chunks,
  { pad_leads, durations, language },
) {
  const prompt = tokenizers.prompt_for(language);
  const encoded = await encode_batch(ort, sessions.encoder, chunks);
  if (!encoded) return chunks.map(() => ({ tokens: [], timestamps: [] }));

  const { enc, enc_frames, valid_lens } = encoded;
  try {
    const generated = await decode_batch(ort, sessions.decoder, enc, chunks.length, prompt);
    const ctc_data = enc.ctc_logits.data;
    const ctc_vocab = enc.ctc_logits.dims[2];
    const results = Array.from({ length: chunks.length });
    for (let b = 0; b < chunks.length; b++) {
      const pieces = tokenizers.decode_pieces(generated[b]);
      const slice = ctc_data.subarray(b * enc_frames * ctc_vocab, (b + 1) * enc_frames * ctc_vocab);
      results[b] = align_pieces(
        slice,
        valid_lens[b],
        ctc_vocab,
        pieces,
        tokenizers,
        pad_leads[b],
        durations[b],
      );
    }
    return results;
  } finally {
    dispose_tensors(Object.values(enc));
  }
}

/**
 * 仅运行编码器以 1s 重叠滑窗提取整段 80ms CTC logits，并对外部对白行执行带状走廊强制对齐。
 * 跳过自回归解码器，兼顾低延迟与跨模型统一的时间轴精度。
 */
export async function align_utterances(ort, encoder, tokenizers, pcm, rows, duration) {
  if (!rows.length || !pcm.length) return rows;

  const pad = ALIGN_OVERLAP_SECONDS * SAMPLE_RATE; // 滑窗单侧重叠采样数。
  const core = (ALIGN_WINDOW_SECONDS - 2 * ALIGN_OVERLAP_SECONDS) * SAMPLE_RATE; // 滑窗核心步进采样数。
  const windows = []; // 各滑窗音频切片及核心帧截取范围。
  for (let core_start = 0; core_start < pcm.length; core_start += core) {
    const core_end = Math.min(pcm.length, core_start + core);
    const win_start = Math.max(0, core_start - pad);
    const win_end = Math.min(pcm.length, core_end + pad);
    windows.push({
      chunk: pcm.subarray(win_start, win_end),
      lead_frames: Math.round((core_start - win_start) / CTC_HOP_SAMPLES),
      want_frames: Math.ceil((core_end - core_start) / CTC_HOP_SAMPLES),
    });
  }

  const parts = []; // 各滑窗裁剪后的核心 CTC logits 片段。
  let vocab_size = 0; // 对齐词表维度，由首个有效编码结果确定。
  let total_frames = 0; // 拼接后的整段 CTC 帧总数。
  for (let pos = 0; pos < windows.length; pos += ALIGN_BATCH_SIZE) {
    const group = windows.slice(pos, pos + ALIGN_BATCH_SIZE);
    const encoded = await encode_batch(
      ort,
      encoder,
      group.map((item) => item.chunk),
    );
    if (!encoded) continue;
    const { enc, enc_frames, valid_lens } = encoded;
    try {
      const ctc_data = enc.ctc_logits.data;
      vocab_size = enc.ctc_logits.dims[2];
      for (let b = 0; b < group.length; b++) {
        const valid = valid_lens[b];
        const lead = group[b].lead_frames;
        // 丢弃前后重叠上下文，仅保留核心区间对应帧，并立即拷贝脱离原生张量生命周期。
        const keep = Math.max(0, Math.min(valid - lead, group[b].want_frames));
        if (keep === 0) continue;
        const offset = (b * enc_frames + lead) * vocab_size;
        parts.push(new Float32Array(ctc_data.subarray(offset, offset + keep * vocab_size)));
        total_frames += keep;
      }
    } finally {
      dispose_tensors(Object.values(enc));
    }
  }

  if (total_frames === 0 || vocab_size === 0) return rows;
  const full_logits = new Float32Array(total_frames * vocab_size);
  let cursor = 0;
  for (const part of parts) {
    full_logits.set(part, cursor);
    cursor += part.length;
  }
  return align_utterance_logits(full_logits, total_frames, vocab_size, rows, tokenizers, duration);
}
