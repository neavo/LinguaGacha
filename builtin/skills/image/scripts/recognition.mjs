import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const DETAIL_MAX_CHARS = 240; // 单条原始错误或异常正文在摘要中的最大展示长度，供主控判断且不刷屏。
const PROBE_MIN_SHEETS = 5; // 总图集数达到该值（> 4 张）时拆分探针与余量两份清单。
const SESSION_FILE = "session.json"; // 识字会话索引文件名，统一承接单批与多批扫描目录映射。

/** 压缩空白并截断原始文本，便于主控直接结合语义裁决异常原因。 */
function summarize_detail(text) {
  if (typeof text !== "string") return null;
  const compact = text.replace(/\s+/gu, " ").trim();
  if (!compact) return null;
  return compact.length <= DETAIL_MAX_CHARS ? compact : `${compact.slice(0, DETAIL_MAX_CHARS)}…`;
}

/** 剥离模型偶发包裹的 Markdown 代码块围栏并解析为普通 JSON 对象。 */
function parse_sheet_json(text) {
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

/** 生成符合 `batch_llm_request` 路径基准的 POSIX `input_file` 路径（跨盘符时保持绝对路径）。 */
function format_input_path(requestsDir, inputFile) {
  return path.relative(requestsDir, inputFile).replaceAll("\\", "/");
}

/** 构造统一的 `batch_llm_request` 请求清单 JSON 文本（覆盖全量、探针、余量与重试）。 */
function format_manifest(requestsDir, sheetIds, sheets) {
  return JSON.stringify(
    {
      format: "messages",
      requests: sheetIds.map((id) => ({
        id,
        input_file: format_input_path(requestsDir, sheets[id].inputFile),
      })),
    },
    null,
    2,
  );
}

/** 通过临时文件原子落盘，避免中断产生半截 JSON。 */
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
function write_retry_manifest(requestsDir, sheetIds, sheets) {
  mkdirSync(requestsDir, { recursive: true });
  const content = format_manifest(requestsDir, sheetIds, sheets);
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
 * 汇总单个或多个扫描目录的识字图集索引，原子创建统一识字会话与 `batch_llm_request` 请求清单。
 * 清单直接引用各扫描目录的原始输入文件（零拷贝），单批与多批共享同一套契约。
 */
export function createRecognition(scanDirs, directory) {
  const dirs = normalize_scan_dirs(scanDirs);
  if (typeof directory !== "string" || !directory.trim()) {
    throw new Error("Recognition session directory must be a non-empty path");
  }
  const target = path.resolve(directory);
  if (existsSync(target)) {
    throw new Error("Recognition work directory already exists");
  }

  const batches = []; // 按传入顺序记录各扫描目录及图集张数。
  const sheets = {}; // 全局顺序请求编号 `s0001..sNNNN` -> 批次下标、原图集编号、输入文件路径与切片映射。
  let nextIndex = 0;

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
      const absInputFile = path.resolve(recognizeDir, info.inputFile);
      if (!existsSync(absInputFile)) {
        throw new Error(`Missing recognition input file: ${absInputFile}`);
      }
      nextIndex++;
      const sheetId = `s${String(nextIndex).padStart(4, "0")}`;
      sheets[sheetId] = {
        batchIndex,
        sourceSheetId,
        inputFile: absInputFile,
        tiles: info.tiles ?? {},
      };
    }
  }

  const sheetIds = Object.keys(sheets);
  const stage = path.join(path.dirname(target), `.${path.basename(target)}-${randomUUID()}`);
  try {
    mkdirSync(stage, { recursive: true });
    writeFileSync(
      path.join(stage, SESSION_FILE),
      JSON.stringify({ batches, sheets }, null, 2),
      "utf8",
    );

    let requestFile = null;
    let probeRequestFile = null;
    let restRequestFile = null;
    if (sheetIds.length > 0) {
      const stageRequestsDir = path.join(stage, "requests");
      const finalRequestsDir = path.join(target, "requests"); // 相对路径按最终发布目录计算。
      mkdirSync(stageRequestsDir, { recursive: true });
      const write_stage_manifest = (name, ids) => {
        writeFileSync(
          path.join(stageRequestsDir, name),
          format_manifest(finalRequestsDir, ids, sheets),
          "utf8",
        );
        return path.join(finalRequestsDir, name);
      };
      requestFile = write_stage_manifest("all.json", sheetIds);
      if (sheetIds.length >= PROBE_MIN_SHEETS) {
        probeRequestFile = write_stage_manifest("probe.json", sheetIds.slice(0, 1));
        restRequestFile = write_stage_manifest("rest.json", sheetIds.slice(1));
      }
    }

    renameSync(stage, target);
    return {
      directory: target,
      sheets: sheetIds.length,
      requestFile,
      probeRequestFile,
      restRequestFile,
      batches,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * 解析并合并一份或多份 `batch_llm_request` 结果索引，按原扫描目录分发有效区域并按需生成统一重试清单。
 * 脚本仅做确定性协议解析并保留原始错误或异常回复摘要，是否回退主控由主控结合 `issues` 语义裁决。
 */
export function readRecognition(directory, resultFiles) {
  const files = typeof resultFiles === "string" ? [resultFiles] : resultFiles;
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("Expected one or more batch_llm_request result files");
  }

  const root = path.resolve(directory);
  const sessionPath = path.join(root, SESSION_FILE);
  const session = JSON.parse(readFileSync(sessionPath, "utf8"));
  if (!Array.isArray(session?.batches) || !session?.sheets || typeof session.sheets !== "object") {
    throw new Error(`Invalid image recognition session: ${sessionPath}`);
  }
  const sheets = session.sheets;
  const sheetIds = Object.keys(sheets);

  const latestBySheet = new Map(); // 已提交图集的最新批次状态、原因与摘要。
  const resolvedText = new Map(); // 跨批累积的合法区域原文（`batchIndex/pageId/regionId` -> 字符串）。

  for (const file of files) {
    const resultPath = path.resolve(file);
    const resultDir = path.dirname(resultPath);
    const batch = JSON.parse(readFileSync(resultPath, "utf8"));
    if (!Array.isArray(batch.requests)) {
      throw new Error(`Invalid batch_llm_request result index: ${resultPath}`);
    }
    for (const entry of batch.requests) {
      const sheet = sheets[entry.id];
      if (!sheet) {
        throw new Error(`Unknown recognition sheet ID in result file: ${entry.id}`);
      }
      if (entry.status === "unfinished" || !entry.result_file) {
        const failed = entry.status === "failed";
        latestBySheet.set(entry.id, {
          status: failed ? "failed" : "unfinished",
          reason: failed ? "missing_result_file" : "unfinished",
          detail: null,
        });
        continue;
      }

      const item = JSON.parse(readFileSync(path.resolve(resultDir, entry.result_file), "utf8"));
      if (item.status !== "succeeded" || item.response?.format !== "messages") {
        latestBySheet.set(entry.id, {
          status: "failed",
          reason: "request_failed",
          detail: summarize_detail(typeof item.error === "string" ? item.error : "request_failed"),
        });
        continue;
      }

      const parsed = parse_sheet_json(item.response.text);
      if (parsed.ok && parsed.value._error === "no_image") {
        latestBySheet.set(entry.id, {
          status: "succeeded",
          reason: "no_image",
          detail: summarize_detail(parsed.rawText),
        });
        continue;
      }
      if (!parsed.ok) {
        latestBySheet.set(entry.id, {
          status: "succeeded",
          reason: parsed.reason,
          detail: summarize_detail(parsed.rawText),
        });
        continue;
      }

      // 合法 JSON 对象中逐键采纳字符串结果，后序批次可补齐前序缺失键并覆盖旧值。
      const missingKeys = [];
      for (const [cid, tile] of Object.entries(sheet.tiles)) {
        const value = parsed.value[cid];
        if (typeof value === "string") {
          resolvedText.set(`${sheet.batchIndex}/${tile.pageId}/${tile.regionId}`, value);
        } else {
          missingKeys.push(cid);
        }
      }
      latestBySheet.set(entry.id, {
        status: "succeeded",
        reason: missingKeys.length > 0 ? "missing_or_invalid_key" : null,
        detail:
          missingKeys.length > 0 ? `missing or invalid keys: ${missingKeys.join(", ")}` : null,
      });
    }
  }

  // 与创建会话时的扫描目录列表 1:1 对应，避免调用方依赖路径字符串键查表。
  const batchResults = session.batches.map((item) => ({
    directory: item.directory,
    sheetsTotal: item.sheets,
    sheetsResolved: 0,
    recognized: 0,
    droppedEmpty: { unframed: 0, bubble: 0 },
    selected: [],
  }));
  const droppedEmpty = { unframed: 0, bubble: 0 }; // 全局合法返回空串被滤除的区域分类计数。
  const droppedEmptyBubbles = []; // 全局被判空气泡明细，供主控排查连体子格或异常空页。
  const issues = []; // 未完全结算的异常图集摘要。
  const unresolved = []; // 缺失有效文本的区域明细，严禁填占位符。
  const retrySheetIds = []; // 跨批次汇总的待补跑图集编号。
  let recognized = 0; // 全局有效非空区域总数。
  let sheetsResolved = 0; // 全局已完整解出全部切片的图集数。
  let pendingSheets = 0; // 尚未出现在任何结果文件中的图集数（如仅检查探针时）。

  for (const sheetId of sheetIds) {
    const sheet = sheets[sheetId];
    const targetBatch = batchResults[sheet.batchIndex];
    const batchDirectory = targetBatch.directory; // 从唯一事实来源 `session.batches` 读取所属扫描目录。
    const tiles = Object.values(sheet.tiles);
    const state = latestBySheet.get(sheetId);
    if (!state) {
      pendingSheets++;
      continue;
    }
    const isNoImage = state.reason === "no_image"; // 最新批次命中丢图哨兵时不沿用旧批缓存。
    let sheetComplete = !isNoImage;
    for (const tile of tiles) {
      const key = `${sheet.batchIndex}/${tile.pageId}/${tile.regionId}`;
      if (!isNoImage && resolvedText.has(key)) {
        const text = resolvedText.get(key).trim();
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
            sheetId,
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
          sheetId,
          sourceSheetId: sheet.sourceSheetId,
          reason: state.reason ?? "missing_or_invalid_key",
        });
      }
    }
    if (sheetComplete) {
      targetBatch.sheetsResolved++;
      sheetsResolved++;
    } else {
      issues.push({
        sheetId,
        directory: batchDirectory,
        sourceSheetId: sheet.sourceSheetId,
        status: state.status,
        reason: state.reason ?? "missing_or_invalid_key",
        detail: state.detail,
      });
      retrySheetIds.push(sheetId);
    }
  }

  // 命中丢图哨兵属于通道能力问题，不生成局部补跑清单，交主控整体回退或停止。
  const hasNoImageSentinel = issues.some((issue) => issue.reason === "no_image");
  const retryRequestFile =
    !hasNoImageSentinel && retrySheetIds.length > 0
      ? write_retry_manifest(path.join(root, "requests"), retrySheetIds, sheets)
      : null;

  return {
    status: pendingSheets === 0 && issues.length === 0 ? "complete" : "partial",
    sheetsTotal: sheetIds.length,
    sheetsResolved,
    pendingSheets,
    recognized,
    droppedEmpty,
    droppedEmptyBubbles,
    issues,
    unresolved,
    retryRequestFile,
    batches: batchResults,
  };
}
