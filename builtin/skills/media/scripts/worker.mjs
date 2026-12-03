import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { ASR_LANGUAGE_IDS, ASR_TEXT_NORM, ctc_decode } from "./speech.mjs";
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
 * `detect_text` 和 `recognize_tokens` 对应两个技能共用的 OCR 权重。
 * 输入输出形状、概率图或 CTC 去重规则变更时，须同步修改 `image/scripts/worker.mjs`，并核对两端的 `ocr.py`。
 */
async function detect_text(ort, session, input, shape) {
  if (shape.length !== 4 || shape[0] !== 1 || shape[1] !== 3)
    throw new Error(`Unexpected detection input: ${JSON.stringify(shape)}`);
  const outputs = await infer(session, {
    [session.inputNames[0]]: new ort.Tensor("float32", input, shape),
  });
  try {
    const output = outputs[session.outputNames[0]];
    const data = new Float32Array(float(output.data));
    if (output.dims.join() !== [1, 1, ...shape.slice(-2)].join())
      throw new Error(`Unexpected detection output: ${output.dims}`);
    for (const value of data) {
      if (!Number.isFinite(value)) throw new Error("Model output is not finite.");
      if (value < 0 || value > 1) throw new Error("Detection output is not a probability map.");
    }
    return { shape: output.dims.slice(-2), data };
  } finally {
    for (const tensor of Object.values(outputs)) tensor.dispose();
  }
}

/** 按 CTC 规则返回去重字符编号；文字映射由需要字典的图片领域完成。 */
async function recognize_tokens(ort, session, input, shape) {
  if (shape.length !== 4 || shape[0] !== 1 || shape[1] !== 3 || shape[2] !== 48)
    throw new Error(`Unexpected recognition input: ${JSON.stringify(shape)}`);
  const outputs = await infer(session, {
    [session.inputNames[0]]: new ort.Tensor("float32", input, shape),
  });
  try {
    const output = outputs[session.outputNames[0]];
    const data = float(output.data);
    const [batch, length, classes] = output.dims;
    if (
      output.dims.length !== 3 ||
      batch !== 1 ||
      !length ||
      !classes ||
      classes < 2 ||
      data.length !== length * classes
    )
      throw new Error(`Unexpected recognition output: ${output.dims}`);
    const tokens = [];
    let previous = -1;
    for (let step = 0; step < length; step++) {
      const base = step * classes;
      let best = 0;
      if (!Number.isFinite(data[base])) throw new Error("Model output is not finite.");
      for (let index = 1; index < classes; index++) {
        const value = data[base + index];
        if (!Number.isFinite(value)) throw new Error("Model output is not finite.");
        if (value > data[base + best]) best = index;
      }
      // blank 也更新 previous，使两侧相同字符分别保留。
      if (best !== 0 && best !== previous) tokens.push(best);
      previous = best;
    }
    return { tokens, classes };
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
function create(file, device, threads) {
  return ort.InferenceSession.create(file, {
    executionProviders: [device],
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    logSeverityLevel: 3, // 只记录错误。算子分配到 CPU 的提示属于预期。
  });
}

/** 识别：输出含四个控制位置，按有效长度解码，只回传 token 与时间。 */
async function recognize_speech(session, vocabulary, input, shape, language) {
  const id = ASR_LANGUAGE_IDS[language];
  if (id === undefined) throw new Error(`Unsupported ASR language: ${language}`);
  const outputs = await infer(session, {
    speech: new ort.Tensor("float32", input, shape),
    speech_lengths: new ort.Tensor("int32", Int32Array.of(shape[1]), [1]),
    language: new ort.Tensor("int32", Int32Array.of(id), [1]),
    textnorm: new ort.Tensor("int32", Int32Array.of(ASR_TEXT_NORM), [1]),
  });
  try {
    const logits = outputs.ctc_logits;
    const data = float(logits.data);
    const length = Number(outputs.encoder_out_lens.data[0]);
    if (logits.dims.length !== 3 || !(length > 0 && length <= logits.dims[1]))
      throw new Error(`Unexpected ASR output: ${JSON.stringify(logits.dims)} / ${length}`);
    return ctc_decode(data, logits.dims[2], length, vocabulary);
  } finally {
    for (const tensor of Object.values(outputs)) tensor.dispose();
  }
}

/** 每个 Worker 独占当前作业的会话与 VAD 状态，按消息顺序执行。 */
async function serve() {
  const models = config.models;
  const sessions = new Map(); // 按任务首次请求时创建。
  let vad_state; // 四个 FSMN 循环缓存跨音频块复用。
  let vocabulary; // ASR 首次请求时读取。
  /** 同一任务共用一个会话，并发首请求共享同一个创建过程。 */
  const session = (task) => {
    let current = sessions.get(task);
    if (!current) {
      const { file, device, threads } = models[task];
      current = create(file, device, threads);
      sessions.set(task, current);
    }
    return current;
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
        if (shape.length !== 3) throw new Error(`Unexpected ASR input: ${JSON.stringify(shape)}`);
        vocabulary ??= read_vocabulary(config.tokens);
        const model = await session("asr");
        const result = await recognize_speech(
          model,
          vocabulary,
          input,
          shape,
          String(header.language),
        );
        return {
          id,
          header: result,
        };
      }
      if (kind === "recognition") {
        const { tokens } = await recognize_tokens(ort, await session("recognition"), input, shape);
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

/** tokens.txt 每行是 `<token> <id>`，token 本身可能含空格以外的任意字符。 */
function read_vocabulary(file) {
  const vocabulary = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/u)) {
    if (!line) continue;
    const split = line.lastIndexOf(" ");
    vocabulary[Number(line.slice(split + 1))] = line.slice(0, split);
  }
  return vocabulary;
}

await serve();
