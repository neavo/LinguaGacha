import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const SESSION_FILE = "session.json"; // 批量视觉会话索引文件名，识图与 QA 共用同一目录布局。

const PROBE_MIN_REQUESTS = 5; // 请求数达到该值（> 4 个）时拆分探针与余量两份清单。
const DETAIL_MAX_CHARS = 240; // 单条原始错误或异常正文在摘要中的最大展示长度，供主控判断且不刷屏。
const BATCH_IMAGE_MIME_TYPES = Object.freeze({
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
}); // 允许直接打包进批量视觉请求的磁盘静态图格式。

/** 压缩空白并截断原始文本，便于主控直接结合语义裁决异常原因。 */
export function summarize_detail(text) {
  if (typeof text !== "string") return null;
  const compact = text.replace(/\s+/gu, " ").trim();
  if (!compact) return null;
  return compact.length <= DETAIL_MAX_CHARS ? compact : `${compact.slice(0, DETAIL_MAX_CHARS)}…`;
}

/** 读取磁盘静态图片并编码为 `batch_llm_request` 图像内容块，保持原始字节零转码。 */
export function read_image_block(filePath, label) {
  if (!existsSync(filePath)) {
    throw new Error(`Missing ${label}: ${filePath}`);
  }
  const mimeType = BATCH_IMAGE_MIME_TYPES[path.extname(filePath).toLowerCase()];
  if (!mimeType) {
    throw new Error(`Unsupported ${label} format: ${filePath}`);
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

/** 按统一会话目录布局构造 `batch_llm_request` 请求清单 JSON 文本。 */
export function format_manifest(ids) {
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
export function publish_batch_session(directory, label, { requests, session }) {
  if (typeof directory !== "string" || !directory.trim()) {
    throw new Error(`${label} directory must be a non-empty path`);
  }
  const target = path.resolve(directory); // 最终原子发布的会话目录。
  if (existsSync(target)) {
    throw new Error(`${label} directory already exists`);
  }
  const stage = path.join(path.dirname(target), `.${path.basename(target)}-${randomUUID()}`); // 同父目录临时暂存目录，写完后原子重命名。
  try {
    mkdirSync(stage, { recursive: true });
    writeFileSync(path.join(stage, SESSION_FILE), JSON.stringify(session, null, 2), "utf8");

    let requestFile = null;
    let probeRequestFile = null;
    let restRequestFile = null;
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
export function read_batch_entries(resultFiles, knownIds, label) {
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
        throw new Error(`Unknown ${label} request ID in result file: ${entry.id}`);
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
