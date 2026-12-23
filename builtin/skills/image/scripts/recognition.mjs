import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const SESSION_FILE = "session.json"; // 识字批量会话索引文件名。
const PROBE_MIN_REQUESTS = 5; // 图集数达到该值（> 4 张）时拆分探针与余量两份清单。
const DETAIL_MAX_CHARS = 240; // 单条原始错误或异常正文在摘要中的最大展示长度，供主控判断且不刷屏。
const SHEET_IMAGE_MIME_TYPES = Object.freeze({
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
}); // 允许直接打包进识字批量请求的磁盘静态图格式。

// 识字系统提示词：固定前缀利于自动缓存；不提及简繁区分，避免跨体字干扰。
const RECOGNITION_SYSTEM_PROMPT = [
  "你是漫画与图片文本的视觉识字转写器。",
  "每张图集包含多个带顶部编号栏（如 c01、c02）的切片；切片外围已做浅灰或深炭灰淡化遮罩，请忽略淡化边缘，仅转写内部清晰文字。",
  '未收到图片时，仅回复：{"_error":"no_image"}',
  "",
  "请按以下规则逐字转写每个切片的可见文字：",
  "1. 按阅读顺序完整抄写全部可见行或列（竖排由右向左），不得遗漏首尾行、不得翻译、不得意译或编造文字。",
  "2. 严格保留原图文字体系、字形、拼写、大小写、标点与附加符号（如变音符、日语浊点/半浊点与小假名 っ/ッ），禁止自行替换字形。",
  "3. 将同一自然段内的物理折行合并为连续文本（按空格分词的语言在词间补空格，无空格语言直接相连）；明显分段处可保留 \\n。",
  "4. 日语汉字旁的细小振假名（ルビ）：常规字典读音一律不输出，只转写主体汉字且不加括号（如 学校 旁注 がっこう -> 学校）；仅当旁注赋予不同含义、外来词或双关读法时，才写作 主体(读音)（如 宇宙 旁注 そら -> 宇宙(そら)，仲間 旁注 フレンド -> 仲間(フレンド)）。",
  '5. 手写或艺术化的感叹词、语气词、符号与拟声词（如 !?、♡、手写拟声）属于有效文字，须照实转写；仅当切片完全是无字画面、线条或噪点时才返回 ""。',
  "",
  "不要过度思考，仅输出严格合法的 JSON 对象，不加代码块或多余说明，键必须与给定切片编号完全一致：",
  '{"c01":"转写文本","c02":""}',
].join("\n");

/** 压缩空白并截断原始文本，便于主控直接结合语义裁决异常原因。 */
function summarize_detail(text) {
  if (typeof text !== "string") return null;
  const compact = text.replace(/\s+/gu, " ").trim();
  if (!compact) return null;
  return compact.length <= DETAIL_MAX_CHARS ? compact : `${compact.slice(0, DETAIL_MAX_CHARS)}…`;
}

/** 读取磁盘识字图集并编码为 `batch_llm_request` 图像内容块，保持原始字节零转码。 */
function read_sheet_image_block(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`Missing recognition sheet image: ${filePath}`);
  }
  const mimeType = SHEET_IMAGE_MIME_TYPES[path.extname(filePath).toLowerCase()];
  if (!mimeType) {
    throw new Error(`Unsupported recognition sheet image format: ${filePath}`);
  }
  return {
    type: "image",
    mime_type: mimeType,
    data: readFileSync(filePath).toString("base64"),
  };
}

/** 剥离模型偶发包裹的 Markdown 代码块围栏并解析为普通 JSON 对象。 */
function parse_json_object(text) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return { ok: false, reason: "empty_response", rawText: trimmed };
  const fenced = trimmed.match(/^```(?:[a-zA-Z0-9_-]+)?\s*([\s\S]*?)\s*```$/u);
  const body = fenced ? fenced[1].trim() : trimmed;
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    return { ok: false, reason: "invalid_json", rawText: trimmed };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "invalid_json_type", rawText: trimmed };
  }
  return { ok: true, value, rawText: trimmed };
}

/** 按识字会话目录布局构造 `batch_llm_request` 请求清单 JSON 文本。 */
function format_manifest(ids) {
  return JSON.stringify(
    {
      format: "messages",
      requests: ids.map((id) => ({ id, input_file: `../inputs/${id}.json` })),
    },
    null,
    2,
  );
}

/**
 * 在同父目录创建临时暂存目录，写出 `session.json`、逐项 `inputs/<id>.json` 与 `requests/*.json`，
 * 全部写完后原子重命名发布；请求数大于 4 时自动附带探针与余量清单。
 */
function publish_session(directory, { requests, session }) {
  if (typeof directory !== "string" || !directory.trim()) {
    throw new Error("Recognition session directory must be a non-empty path");
  }
  const target = path.resolve(directory); // 最终原子发布的会话目录。
  if (existsSync(target)) {
    throw new Error("Recognition session directory already exists");
  }
  const stage = path.join(path.dirname(target), `.${path.basename(target)}-${randomUUID()}`); // 同父目录临时暂存目录，写完后原子重命名。
  try {
    mkdirSync(stage, { recursive: true });
    writeFileSync(path.join(stage, SESSION_FILE), JSON.stringify(session, null, 2), "utf8");

    let requestFile = null; // 全量图集请求清单路径。
    let probeRequestFile = null; // 超过 4 张图集时的单张探针清单路径。
    let restRequestFile = null; // 探针通过后的余量请求清单路径。
    if (requests.length > 0) {
      const stageInputsDir = path.join(stage, "inputs");
      const stageRequestsDir = path.join(stage, "requests");
      const finalRequestsDir = path.join(target, "requests"); // 返回路径按最终发布目录计算。
      mkdirSync(stageInputsDir, { recursive: true });
      mkdirSync(stageRequestsDir, { recursive: true });

      const ids = []; // 顺序汇总已落盘请求编号，供生成总清单与探针/余量清单。
      for (const { id, payload } of requests) {
        writeFileSync(path.join(stageInputsDir, `${id}.json`), JSON.stringify(payload), "utf8");
        ids.push(id);
      }
      const write_stage_manifest = (name, subset) => {
        writeFileSync(path.join(stageRequestsDir, name), format_manifest(subset), "utf8");
        return path.join(finalRequestsDir, name);
      };
      requestFile = write_stage_manifest("all.json", ids);
      if (ids.length >= PROBE_MIN_REQUESTS) {
        probeRequestFile = write_stage_manifest("probe.json", ids.slice(0, 1));
        restRequestFile = write_stage_manifest("rest.json", ids.slice(1));
      }
    }

    renameSync(stage, target);
    return { directory: target, requestFile, probeRequestFile, restRequestFile };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** 按顺序读取并解析一份或多份 `batch_llm_request` 结果索引，统一处理协议错误、丢图哨兵与 JSON 解析。 */
function read_result_entries(resultFiles, knownIds) {
  const files = typeof resultFiles === "string" ? [resultFiles] : resultFiles;
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("Expected one or more batch_llm_request result files");
  }
  const parsedEntries = []; // 保留多批读取顺序，调用方按序覆盖得到每项最新结算状态。
  for (const file of files) {
    const resultPath = path.resolve(file);
    const resultDir = path.dirname(resultPath);
    const batch = JSON.parse(readFileSync(resultPath, "utf8"));
    if (!Array.isArray(batch.requests)) {
      throw new Error(`Invalid batch_llm_request result index: ${resultPath}`);
    }
    for (const entry of batch.requests) {
      if (!knownIds.has(entry.id)) {
        throw new Error(`Unknown recognition sheet request ID in result file: ${entry.id}`);
      }
      if (entry.status === "unfinished" || !entry.result_file) {
        const failed = entry.status === "failed";
        parsedEntries.push({
          id: entry.id,
          status: failed ? "failed" : "unfinished",
          reason: failed ? "missing_result_file" : "unfinished",
          detail: null,
          value: null,
        });
        continue;
      }
      const item = JSON.parse(readFileSync(path.resolve(resultDir, entry.result_file), "utf8"));
      if (item.status !== "succeeded" || item.response?.format !== "messages") {
        parsedEntries.push({
          id: entry.id,
          status: "failed",
          reason: "request_failed",
          detail: summarize_detail(typeof item.error === "string" ? item.error : "request_failed"),
          value: null,
        });
        continue;
      }
      const parsed = parse_json_object(item.response.text);
      const reason = !parsed.ok
        ? parsed.reason
        : parsed.value._error === "no_image"
          ? "no_image"
          : null;
      parsedEntries.push({
        id: entry.id,
        status: "succeeded",
        reason,
        detail: reason ? summarize_detail(parsed.rawText) : null,
        value: reason ? null : parsed.value,
      });
    }
  }
  return parsedEntries;
}

/** 中日文与全角标点跨行直接相连，其余语言（含空格分词的拉丁/谚文）按词界补空格；与 layout.py 一致。 */
function is_cjk_join_char(character) {
  const code = character.codePointAt(0);
  return (
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/** 折叠非密集切片中模型偶发吐出的物理换行，避免进入批译后锁死排版引擎自动折行。 */
function collapse_line_wraps(text) {
  let result = "";
  for (const raw of text.split(/\r?\n/u)) {
    const piece = raw.trim();
    if (!piece) continue;
    if (!result) {
      result = piece;
      continue;
    }
    const left = [...result].at(-1);
    const right = [...piece][0];
    const needsSpace =
      !is_cjk_join_char(left) &&
      !is_cjk_join_char(right) &&
      !"([{'\"-–—".includes(left) &&
      !".,;:!?)]}'\"".includes(right);
    result = needsSpace ? `${result} ${piece}` : `${result}${piece}`;
  }
  return result;
}

/** 归一化并校验扫描目录列表，统一单批与多批入参并拒绝重复目录。 */
function normalize_scan_dirs(scanDirs) {
  const raw = typeof scanDirs === "string" ? [scanDirs] : scanDirs;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("Expected one or more image scan directories");
  }
  const seen = new Set();
  const normalized = [];
  for (const dir of raw) {
    if (typeof dir !== "string" || !dir.trim()) {
      throw new Error("Image scan directory must be a non-empty path");
    }
    const resolved = path.resolve(dir);
    const dedupeKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(dedupeKey)) {
      throw new Error(`Duplicate image scan directory: ${resolved}`);
    }
    seen.add(dedupeKey);
    normalized.push(resolved);
  }
  return normalized;
}

/** 通过临时文件原子落盘，避免中断产生半截重试清单 JSON。 */
function write_text_atomic(target, content) {
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, "utf8");
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** 原子写出合并重试请求清单；若最近一次清单与本次完全一致则直接复用，避免重复调用产生垃圾副本。 */
function write_retry_manifest(requestsDir, sheetIds) {
  const content = format_manifest(sheetIds);
  let attempt = 1;
  while (existsSync(path.join(requestsDir, `retry-${attempt}.json`))) attempt++;
  if (attempt > 1) {
    const previous = path.join(requestsDir, `retry-${attempt - 1}.json`);
    if (readFileSync(previous, "utf8") === content) return previous;
  }
  const target = path.join(requestsDir, `retry-${attempt}.json`);
  write_text_atomic(target, content);
  return target;
}

/**
 * 汇总单个或多个扫描目录的识字图集索引，直接读取磁盘图集编码为 `batch_llm_request` 请求载荷，
 * 并原子发布统一识字会话与清单（超过 4 张自动附带探针与余量清单）。
 */
export function createRecognition(scanDirs, directory) {
  const dirs = normalize_scan_dirs(scanDirs); // 去重后的扫描目录列表。
  const batches = []; // 按入参顺序记录各扫描目录的图集数，供读取阶段 1:1 回填。
  const sheets = {}; // `requestId` -> 所属批次与切片索引的元数据映射。
  const requests = []; // 待发布到 `inputs/<id>.json` 的请求载荷列表。
  let nextIndex = 0; // 跨扫描目录递增的图集请求序号。

  for (let batchIndex = 0; batchIndex < dirs.length; batchIndex++) {
    const scanDir = dirs[batchIndex];
    const recognizeDir = path.join(scanDir, "recognize");
    const indexPath = path.join(recognizeDir, "index.json");
    if (!existsSync(indexPath)) {
      throw new Error(`Missing image recognition index: ${indexPath}`);
    }
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    const sourceSheets = index?.sheets;
    if (!sourceSheets || typeof sourceSheets !== "object" || Array.isArray(sourceSheets)) {
      throw new Error(`Invalid image recognition index: ${indexPath}`);
    }
    const sourceIds = Object.keys(sourceSheets);
    batches.push({ directory: scanDir, sheets: sourceIds.length });

    for (const sourceSheetId of sourceIds) {
      const info = sourceSheets[sourceSheetId];
      if (typeof info?.sheetFile !== "string" || !info.sheetFile.trim()) {
        throw new Error(`Invalid recognition sheet entry: ${sourceSheetId}`);
      }
      const tiles = info.tiles ?? {};
      const imageBlock = read_sheet_image_block(path.resolve(recognizeDir, info.sheetFile));
      nextIndex++;
      const requestId = `s${String(nextIndex).padStart(4, "0")}`;
      sheets[requestId] = { batchIndex, sourceSheetId, tiles };
      requests.push({
        id: requestId,
        payload: {
          messages: [
            { role: "system", content: RECOGNITION_SYSTEM_PROMPT },
            {
              role: "user",
              content: [
                { type: "text", text: `切片编号：${Object.keys(tiles).join(",")}` },
                imageBlock,
              ],
            },
          ],
        },
      });
    }
  }

  const published = publish_session(directory, { requests, session: { batches, sheets } });
  return { ...published, sheets: requests.length, batches };
}

/**
 * 解析并合并一份或多份 `batch_llm_request` 结果索引，按原扫描目录分发有效区域并按需生成统一重试清单。
 * 脚本仅做确定性协议解析并保留原始错误或异常回复摘要，是否回退主控由主控结合 `noImage` 与 `issues` 裁决。
 */
export function readRecognition(directory, resultFiles) {
  const root = path.resolve(directory);
  const sessionPath = path.join(root, SESSION_FILE);
  const session = JSON.parse(readFileSync(sessionPath, "utf8"));
  if (!Array.isArray(session?.batches) || !session?.sheets || typeof session.sheets !== "object") {
    throw new Error(`Invalid image recognition session: ${sessionPath}`);
  }
  const sheets = session.sheets;
  const requestIds = Object.keys(sheets);

  const latestByRequest = new Map(); // 已提交图集的最新批次状态、原因与摘要。
  const resolvedText = new Map(); // 跨批累积的合法区域原文（`batchIndex/pageId/regionId` -> 字符串）。

  for (const entry of read_result_entries(resultFiles, new Set(requestIds))) {
    if (entry.reason !== null) {
      latestByRequest.set(entry.id, {
        status: entry.status,
        reason: entry.reason,
        detail: entry.detail,
      });
      continue;
    }

    // 合法 JSON 对象中逐键采纳字符串结果，后序批次可补齐前序缺失键并覆盖旧值。
    const sheet = sheets[entry.id];
    const missingKeys = []; // 本图集中缺失或非字符串类型的切片编号。
    for (const [cid, tile] of Object.entries(sheet.tiles)) {
      const value = entry.value[cid];
      if (typeof value === "string") {
        resolvedText.set(`${sheet.batchIndex}/${tile.pageId}/${tile.regionId}`, value);
      } else {
        missingKeys.push(cid);
      }
    }
    latestByRequest.set(entry.id, {
      status: "succeeded",
      reason: missingKeys.length > 0 ? "missing_or_invalid_key" : null,
      detail: missingKeys.length > 0 ? `missing or invalid keys: ${missingKeys.join(", ")}` : null,
    });
  }

  // 与创建会话时的扫描目录列表 1:1 对应，避免调用方依赖路径字符串键查表。
  const batchResults = session.batches.map((item) => ({
    directory: item.directory,
    totalSheets: item.sheets,
    resolvedSheets: 0,
    recognized: 0,
    droppedEmpty: { unframed: 0, bubble: 0 },
    selected: [],
  }));
  const droppedEmpty = { unframed: 0, bubble: 0 }; // 全局合法返回空串被滤除的区域分类计数。
  const droppedEmptyBubbles = []; // 全局被判空气泡明细，供主控排查连体子格或异常空页。
  const issues = []; // 未完全结算的异常图集摘要。
  const unresolved = []; // 缺失有效文本的区域明细，严禁填占位符。
  const retryRequestIds = []; // 跨批次汇总的待补跑图集请求编号。
  let recognized = 0; // 全局有效非空区域总数。
  let resolvedSheets = 0; // 全局已完整解出全部切片的图集数。
  let pendingSheets = 0; // 尚未出现在任何结果文件中的图集数（如仅检查探针时）。

  for (const requestId of requestIds) {
    const sheet = sheets[requestId];
    const targetBatch = batchResults[sheet.batchIndex];
    const batchDirectory = targetBatch.directory; // 从唯一事实来源 `session.batches` 读取所属扫描目录。
    const tiles = Object.values(sheet.tiles);
    const state = latestByRequest.get(requestId);
    if (!state) {
      pendingSheets++;
      continue;
    }
    const isNoImage = state.reason === "no_image"; // 最新批次命中丢图哨兵时不沿用旧批缓存。
    let sheetComplete = !isNoImage;
    for (const tile of tiles) {
      const key = `${sheet.batchIndex}/${tile.pageId}/${tile.regionId}`;
      if (!isNoImage && resolvedText.has(key)) {
        const rawText = resolvedText.get(key);
        const text =
          tile.dense === true
            ? rawText.replace(/\r\n?/gu, "\n").trim()
            : collapse_line_wraps(rawText);
        if (text) {
          targetBatch.selected.push({
            pageId: tile.pageId,
            regionId: tile.regionId,
            message: text,
          });
          targetBatch.recognized++;
          recognized++;
        } else if (tile.kind === "bubble") {
          targetBatch.droppedEmpty.bubble++;
          droppedEmpty.bubble++;
          droppedEmptyBubbles.push({
            directory: batchDirectory,
            pageId: tile.pageId,
            regionId: tile.regionId,
            requestId,
            sourceSheetId: sheet.sourceSheetId,
          });
        } else {
          targetBatch.droppedEmpty.unframed++;
          droppedEmpty.unframed++;
        }
      } else {
        sheetComplete = false;
        unresolved.push({
          directory: batchDirectory,
          pageId: tile.pageId,
          regionId: tile.regionId,
          kind: tile.kind,
          requestId,
          sourceSheetId: sheet.sourceSheetId,
          reason: state.reason ?? "missing_or_invalid_key",
        });
      }
    }
    if (sheetComplete) {
      targetBatch.resolvedSheets++;
      resolvedSheets++;
    } else {
      issues.push({
        requestId,
        status: state.status,
        reason: state.reason ?? "missing_or_invalid_key",
        detail: state.detail,
        directory: batchDirectory,
        sourceSheetId: sheet.sourceSheetId,
      });
      retryRequestIds.push(requestId);
    }
  }

  // 命中丢图哨兵属于通道能力问题，不生成局部补跑清单，交主控整体回退或停止。
  const noImage = issues.some((issue) => issue.reason === "no_image");
  const retryRequestFile =
    !noImage && retryRequestIds.length > 0
      ? write_retry_manifest(path.join(root, "requests"), retryRequestIds)
      : null;

  return {
    complete: pendingSheets === 0 && issues.length === 0,
    totalSheets: requestIds.length,
    resolvedSheets,
    pendingSheets,
    recognized,
    droppedEmpty,
    droppedEmptyBubbles,
    noImage,
    issues,
    unresolved,
    retryRequestFile,
    batches: batchResults,
  };
}
