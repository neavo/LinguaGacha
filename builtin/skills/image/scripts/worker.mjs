import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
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
 * 输入输出形状、概率图或 CTC 去重规则变更时，须同步修改 `media/scripts/worker.mjs`，并核对两端的 `ocr.py`。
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

// 主通道与轻量 CPU 通道各自按需懒加载模型会话；同一通道内串行执行，避免 WebGPU 并发冲突。
const config = workerData;
const port = parentPort;
const loaded = await import(config.ort);
const ort = loaded.default ?? loaded;
const pending = {}; // 创建中的会话也共享，失败后交给宿主结束本次作业。
let recognitionVocabulary; // 懒加载的识别词典数组，与模型类别维度核对。

/** 固定显式后端，初始化失败不切换设备重试。 */
function session(kind) {
  return (pending[kind] ??= ort.InferenceSession.create(config.models[kind], {
    executionProviders: [config.device],
    intraOpNumThreads: 4,
    interOpNumThreads: 1,
    logSeverityLevel: 3,
    ...(config.extra ? { extra: config.extra } : {}),
  }));
}

/** 只把已核对布局与有限值的张量传给 Python，成功或失败都释放原生输出。 */
async function run_bubble(input, shape) {
  if (
    shape.length !== 4 ||
    shape[0] !== 1 ||
    shape[1] !== 3 ||
    shape[2] % 32 !== 0 ||
    shape[3] % 32 !== 0
  )
    throw new Error("Invalid image tensor");
  const model = await session("bubble");
  const outputs = await infer(model, {
    [model.inputNames[0]]: new ort.Tensor("float32", input, shape),
  });
  try {
    const shapes = [
      [1, 37, 21 * (shape[2] / 32) * (shape[3] / 32)],
      [1, 32, shape[2] / 4, shape[3] / 4],
    ];
    const buffers = shapes.map((dims, i) => {
      const tensor = outputs[`output${i}`];
      if (!tensor || tensor.dims.join() !== dims.join())
        throw new Error("Invalid bubble model output shape");
      const data = float(tensor.data);
      if (data.length !== dims.reduce((a, b) => a * b, 1))
        throw new Error("Invalid bubble model output length");
      check_finite(data);
      return data;
    });
    // Python 按两个形状依次读取检测框与掩码原型。
    const [boxes, masks] = buffers;
    const data = new Float32Array(boxes.length + masks.length);
    data.set(boxes);
    data.set(masks, boxes.length);
    return { header: { shapes }, payload: data.buffer };
  } finally {
    for (const tensor of Object.values(outputs)) tensor.dispose();
  }
}

/** 将共享文字检测结果装入图片通道的张量列表。 */
async function run_detection(input, shape) {
  const result = await detect_text(ort, await session("detection"), input, shape);
  return { header: { shapes: [result.shape] }, payload: result.data.buffer };
}

/** 用共享 CTC 结果和图片词典生成原文。 */
async function run_recognition(input, shape) {
  const { tokens, classes } = await recognize_tokens(
    ort,
    await session("recognition"),
    input,
    shape,
  );
  const vocabulary = (recognitionVocabulary ??= [
    "",
    ...readFileSync(config.models.dictionary, "utf8").split(/\r?\n/u).filter(Boolean),
    " ",
  ]);
  if (classes !== vocabulary.length)
    throw new Error("Recognition dictionary does not match model output");
  return { header: { text: tokens.map((token) => vocabulary[token]).join("") } };
}

/** 两种模型接收同一份四通道载荷。LGTextMask 直接读取提示通道，LaMa 单独接收掩码。 */
async function run_repair(kind, input, shape) {
  const segment = kind === "text_mask";
  const stride = segment ? 32 : 64; // 分割按卷积步长对齐，修复还要满足 FFT 尺寸要求。
  const [batch, channels, height, width] = shape;
  if (shape.length !== 4 || batch !== 1 || channels !== 4 || height % stride || width % stride)
    throw new Error(`Invalid ${kind} tensor`);

  const model = await session(kind);
  const plane = height * width;
  const rgb = [1, 3, height, width];
  const mask = [1, 1, height, width];
  const feeds = segment
    ? { [model.inputNames[0]]: new ort.Tensor("float32", input, shape) }
    : {
        image: new ort.Tensor("float32", input.subarray(0, 3 * plane), rgb),
        mask: new ort.Tensor("float32", input.subarray(3 * plane), mask),
      };
  const outputs = await infer(model, feeds);
  try {
    const output = outputs[model.outputNames[0]];
    const dims = segment ? mask : rgb;
    if (!output || output.dims.join() !== dims.join())
      throw new Error(`Invalid ${kind} output shape`);
    const data = float(output.data);
    if (data.length !== dims[1] * plane) throw new Error(`Invalid ${kind} output length`);
    if (segment) {
      // 同时拒绝 NaN 和无穷值，避免坏概率图在二值化时被当作无字。
      for (const value of data)
        if (!(value >= 0 && value <= 1))
          throw new Error("Text mask output is not a probability map.");
    } else check_finite(data);
    return { header: { shapes: [dims] }, payload: data.slice().buffer };
  } finally {
    for (const tensor of Object.values(outputs)) tensor.dispose();
  }
}

const TASKS = Object.freeze({
  bubble: run_bubble,
  detection: run_detection,
  recognition: run_recognition,
  inpaint: run_repair.bind(null, "inpaint"),
  text_mask: run_repair.bind(null, "text_mask"),
}); // 按请求类型分发的模型推理入口表。

/** 创建失败时没有会话可释放，成功创建的会话必须释放后才能关闭通道。 */
async function shutdown() {
  const sessions = await Promise.allSettled(Object.values(pending));
  const releases = await Promise.allSettled(
    sessions.flatMap((result) => (result.status === "fulfilled" ? [result.value.release()] : [])),
  );
  for (const result of releases) if (result.status === "rejected") throw result.reason;
  port.close();
}

let queue = Promise.resolve(); // close 在当前推理与张量释放之后执行。

port.on("message", (message) => {
  queue = queue.then(async () => {
    if (message.type === "close") {
      await shutdown();
      return;
    }
    try {
      const shape = tensor_shape(message.header, message.payload.byteLength);
      const input = new Float32Array(message.payload);
      const runner = Object.hasOwn(TASKS, message.kind) ? TASKS[message.kind] : undefined;
      if (!runner) throw new Error(`Unknown image task: ${message.kind}`);
      const result = await runner(input, shape);
      if ("payload" in result) port.postMessage({ id: message.id, ...result }, [result.payload]);
      else port.postMessage({ id: message.id, ...result });
    } catch (error) {
      port.postMessage({
        id: message.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
});
