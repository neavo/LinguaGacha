import { parentPort, workerData } from "node:worker_threads";
import { align_utterances, load_tokenizers, recognize_batch } from "./cohere.mjs";
/** 请求张量只允许 float32，形状乘积必须与字节数一致。 */
function tensor_shape(header, bytes) {
  const { dtype, shape } = header;
  if (dtype !== "float32") throw new Error(`Unsupported tensor dtype: ${String(dtype)}`);
  if (
    !Array.isArray(shape) ||
    shape.length === 0 ||
    !shape.every((value) => Number.isSafeInteger(value) && value > 0) ||
    4 * shape.reduce((total, value) => total * value, 1) !== bytes
  )
    throw new Error(`Tensor shape does not match ${bytes} bytes: ${JSON.stringify(shape)}`);
  return shape;
}

/** 原生输出通过类型校验后才能交给解码与检测。 */
const float = (data) => {
  if (!(data instanceof Float32Array)) throw new Error("Model output is not float32.");
  return data;
};

/** GPU 输出可能因设备故障出现 NaN，必须当作失败而不是空结果。 */
function check_finite(data) {
  for (const value of data)
    if (!Number.isFinite(value)) throw new Error("Model output is not finite.");
}

/** 运行一次，输入张量用后即释放。 */
async function infer(session, feeds) {
  try {
    return await session.run(feeds);
  } finally {
    for (const tensor of Object.values(feeds)) tensor.dispose();
  }
}
/**
 * `detect_text` 和 `recognize_tokens` 对应与 `image` 技能共用的 OCR 权重。
 * 模型数学规则、概率图语义或 CTC 去重规则变更时，须同步核对 `image/scripts/worker.mjs` 与两端的 `ocr.py`；
 * 媒体侧原生支持 `batch >= 1` 合批推理。
 */
async function detect_text(ort, session, input, shape) {
  if (shape.length !== 4 || shape[0] < 1 || shape[1] !== 3)
    throw new Error(`Unexpected detection input: ${JSON.stringify(shape)}`);
  const outputs = await infer(session, {
    [session.inputNames[0]]: new ort.Tensor("float32", input, shape),
  });
  try {
    const output = outputs[session.outputNames[0]];
    const data = new Float32Array(float(output.data));
    const [batch, , height, width] = shape;
    if (output.dims.join() !== [batch, 1, height, width].join())
      throw new Error(`Unexpected detection output: ${output.dims}`);
    for (let i = 0; i < data.length; i++) {
      const value = data[i];
      if (!Number.isFinite(value)) throw new Error("Model output is not finite.");
      if (value < 0 || value > 1) throw new Error("Detection output is not a probability map.");
    }
    return { shape: output.dims, data };
  } finally {
    for (const tensor of Object.values(outputs)) tensor.dispose();
  }
}

/** 按 CTC 规则批量返回去重字符编号；`valid_steps` 截断各样本右侧补零步，避免补零区产出噪点。 */
async function recognize_tokens(ort, session, input, shape, valid_steps) {
  if (shape.length !== 4 || shape[0] < 1 || shape[1] !== 3 || shape[2] !== 48)
    throw new Error(`Unexpected recognition input: ${JSON.stringify(shape)}`);
  if (
    valid_steps !== undefined &&
    (!Array.isArray(valid_steps) ||
      valid_steps.length !== shape[0] ||
      !valid_steps.every((step) => Number.isSafeInteger(step) && step >= 1))
  )
    throw new Error(`Unexpected recognition valid_steps: ${JSON.stringify(valid_steps)}`);
  const outputs = await infer(session, {
    [session.inputNames[0]]: new ort.Tensor("float32", input, shape),
  });
  try {
    const output = outputs[session.outputNames[0]];
    const data = float(output.data);
    const [batch, length, classes] = output.dims;
    if (
      output.dims.length !== 3 ||
      batch !== shape[0] ||
      !length ||
      !classes ||
      classes < 2 ||
      data.length !== batch * length * classes
    )
      throw new Error(`Unexpected recognition output: ${output.dims}`);
    const results = [];
    for (let b = 0; b < batch; b++) {
      const limit = valid_steps ? Math.min(length, valid_steps[b]) : length;
      const tokens = [];
      let previous = -1;
      const batch_base = b * length * classes;
      for (let step = 0; step < limit; step++) {
        const base = batch_base + step * classes;
        let best = 0;
        let best_value = data[base];
        if (!Number.isFinite(best_value)) throw new Error("Model output is not finite.");
        for (let index = 1; index < classes; index++) {
          const value = data[base + index];
          if (!Number.isFinite(value)) throw new Error("Model output is not finite.");
          if (value > best_value) {
            best_value = value;
            best = index;
          }
        }
        // blank 也更新 previous，使两侧相同字符分别保留。
        if (best !== 0 && best !== previous) tokens.push(best);
        previous = best;
      }
      results.push(tokens);
    }
    return { tokens: results, classes };
  } finally {
    for (const tensor of Object.values(outputs)) tensor.dispose();
  }
}

/**
 * 媒体推理 Worker：独占原生会话，避免同步推理阻塞根线程。
 * 本入口只使用 Node 标准解析，不依赖工作区 SDK 钩子。
 */

// FSMN 契约与 `fsmn_vad.py` 一致：LFR 400 维特征，每帧 248 个 pdf 得分。
const VAD_FEATURES = 400;
const VAD_PDFS = 248;
const VAD_BLOCK = 6000; // 单次请求的特征帧上限，沿用上游离线约 60 秒分块。
const VAD_STATE = [1, 128, 19, 1]; // 每个循环缓存的形状。
const VAD_CACHES = 4; // `in_cache0..3` 与 `out_cache0..3` 一一对应。
const config = workerData;
const port = parentPort;
const loaded = await import(config.ort);
const ort = loaded.default ?? loaded;

/** 创建会话。WebGPU 不支持的算子回退 CPU，线程数同样生效。 */
function create(file, device, threads, extra) {
  const options = {
    executionProviders: [device],
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    logSeverityLevel: 3, // 只记录错误。算子分配到 CPU 的提示属于预期。
  };
  if (extra) options.extra = extra;
  return ort.InferenceSession.create(file, options);
}

/** 每个 Worker 独占当前作业的会话与 VAD 状态，按消息顺序执行。 */
async function serve() {
  const models = config.models;
  const sessions = new Map(); // 按任务首次请求时创建。
  let vad_state; // 四个 FSMN 循环缓存跨音频块复用。
  let tokenizers; // Cohere 分词器首次 ASR、对齐或预热时读取。
  /** 同一任务共用一个会话，并发首请求共享同一个创建过程。 */
  const session = (task) => {
    let current = sessions.get(task);
    if (!current) {
      const { file, device, threads, extra } = models[task];
      current = create(file, device, threads, extra);
      sessions.set(task, current);
    }
    return current;
  };
  /** 并行初始化 Cohere 编码器、解码器与分词器。 */
  const asr_runtime = async () => {
    tokenizers ??= load_tokenizers(config.asr_tokenizer, config.asr_alignment_tokenizer);
    const [encoder, decoder] = await Promise.all([session("asr_encoder"), session("asr_decoder")]);
    return { encoder, decoder, tokenizers };
  };
  /** 对齐只需编码器与分词器，不加载自回归解码器权重。 */
  const align_runtime = async () => {
    tokenizers ??= load_tokenizers(config.asr_tokenizer, config.asr_alignment_tokenizer);
    const encoder = await session("asr_encoder");
    return { encoder, tokenizers };
  };

  /** 推理失败或关闭时结束当前音频序列。 */
  const reset_vad = () => {
    for (const tensor of vad_state ?? []) tensor.dispose();
    vad_state = undefined;
  };
  /** 首块从零缓存开始，成功后才用新缓存替换旧缓存。 */
  const vad = async (input, rows) => {
    const model = await session("vad");
    vad_state ??= Array.from(
      { length: VAD_CACHES },
      () =>
        new ort.Tensor(
          "float32",
          new Float32Array(VAD_STATE.reduce((size, n) => size * n)),
          VAD_STATE,
        ),
    );
    const speech = new ort.Tensor("float32", input, [1, rows, VAD_FEATURES]);
    let outputs = {};
    const owned = new Set();
    try {
      outputs = await model.run({
        speech,
        ...Object.fromEntries(vad_state.map((tensor, i) => [`in_cache${i}`, tensor])),
      });
      const logits = outputs.logits;
      if (Object.keys(outputs).length !== VAD_CACHES + 1)
        throw new Error("Unexpected FSMN output count.");
      if (!logits || logits.dims.join() !== [1, rows, VAD_PDFS].join())
        throw new Error("Unexpected FSMN logits shape.");
      const scores = float(logits.data);
      check_finite(scores);
      const next = Array.from({ length: VAD_CACHES }, (_, i) => {
        const tensor = outputs[`out_cache${i}`];
        if (!tensor || tensor.dims.join() !== VAD_STATE.join())
          throw new Error("Unexpected FSMN cache shape.");
        check_finite(float(tensor.data));
        return tensor;
      });
      const result = new Float32Array(scores); // 输出张量释放前复制供通道传输。
      reset_vad();
      vad_state = next;
      for (const tensor of next) owned.add(tensor);
      return result;
    } catch (error) {
      reset_vad();
      throw error;
    } finally {
      speech.dispose();
      for (const tensor of Object.values(outputs)) if (!owned.has(tensor)) tensor.dispose();
    }
  };

  /** 推理请求总有应答，模型错误转为失败应答。 */
  const handle = async (message) => {
    const { id, kind, header } = message;
    try {
      const input = new Float32Array(message.payload);
      const shape = tensor_shape(header, message.payload.byteLength);
      if (kind === "vad") {
        if (
          shape.length !== 3 ||
          shape[0] !== 1 ||
          shape[2] !== VAD_FEATURES ||
          shape[1] < 1 ||
          shape[1] > VAD_BLOCK
        )
          throw new Error(`Unexpected VAD input: ${JSON.stringify(shape)}`);
        const probs = await vad(input, shape[1]);
        return {
          id,
          header: { dtype: "float32", shape: [1, shape[1], VAD_PDFS] },
          payload: probs.buffer,
        };
      }
      if (kind === "asr") {
        const { lengths, pad_leads, durations, language } = header;
        if (shape.length !== 1 || !lengths?.length)
          throw new Error(`Unexpected ASR input: ${JSON.stringify(shape)}`);
        const chunks = []; // 按采样长度表将扁平 PCM 切回各窗独立视图。
        let cursor = 0;
        for (const length of lengths) {
          chunks.push(input.subarray(cursor, cursor + length));
          cursor += length;
        }
        const { encoder, decoder, tokenizers: tok } = await asr_runtime();
        const results = await recognize_batch(ort, { encoder, decoder }, tok, chunks, {
          pad_leads,
          durations,
          language: String(language),
        });
        return {
          id,
          header: { results },
        };
      }
      if (kind === "align") {
        const { rows, duration } = header;
        if (
          shape.length !== 1 ||
          !Array.isArray(rows) ||
          !Number.isFinite(duration) ||
          duration <= 0
        )
          throw new Error(`Unexpected align input: ${JSON.stringify(shape)}`);
        const { encoder, tokenizers: tok } = await align_runtime();
        const aligned = await align_utterances(ort, encoder, tok, input, rows, duration);
        return { id, header: { rows: aligned } };
      }
      if (kind === "recognition") {
        const { tokens } = await recognize_tokens(
          ort,
          await session("recognition"),
          input,
          shape,
          header.valid_steps,
        );
        return { id, header: { tokens } };
      }
      if (kind !== "detection") throw new Error(`Unknown media task: ${kind}`);
      const result = await detect_text(ort, await session("detection"), input, shape);
      return { id, header: { dtype: "float32", shape: result.shape }, payload: result.data.buffer };
    } catch (error) {
      return { id, error: error instanceof Error ? error.message : String(error) };
    }
  };

  // 原生推理本身同步执行，消息逐条排队，保证 VAD 状态按帧推进且 GPU 调用串行。
  let queue = Promise.resolve();
  port.on("message", (message) => {
    queue = queue.then(async () => {
      if (message.type === "warmup") {
        // 预热失败不吞掉异常：sessions 已缓存拒绝态，首次真实请求会原样返回给调用方。
        await asr_runtime().catch(() => undefined);
        return;
      }
      if (message.type === "close") {
        reset_vad();
        await shutdown(sessions);
        return;
      }
      const reply = await handle(message);
      port.postMessage(reply, "payload" in reply && reply.payload ? [reply.payload] : []);
    });
  });
}

/** 释放全部会话后关闭端口，事件循环排空即自然退出。 */
async function shutdown(sessions) {
  const created = await Promise.allSettled(sessions.values());
  sessions.clear();
  for (const result of created) if (result.status === "fulfilled") await result.value.release();
  port.close();
}

await serve();
