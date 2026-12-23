import { readFileSync } from "node:fs";
import path from "node:path";

import { read_image_package_manifest, read_image_writeback, select_image_regions } from "@lg/image";

import {
  SESSION_FILE,
  publish_batch_session,
  read_batch_entries,
  read_image_block,
  summarize_detail,
} from "./batch.mjs";

const QA_PAGES_PER_REQUEST = 3; // 同资产连续 3 页合批，抑制长思考并保留 180s 超时裕度。

// 视觉 QA 系统提示词：固定前缀利于自动缓存；与识图提示词共用哨兵与输出收尾句式。
const QA_SYSTEM_PROMPT = [
  "你是漫画与图片翻译的整册视觉 QA 巡检器。",
  "每张图为左右对照图：左原图，右译图（右图仅框出未出图区域：青细框=排除或保留原图，黄粗框=缺译文，红粗框=消字或排版失败）。",
  '未收到图片时，仅回复：{"_error":"no_image"}',
  "",
  "请对照画面与对应页面条目表，仅挑出必须由主控精查修复的明显问题，直接放行轻微碰边、细小瑕疵、无框手绘拟声拟态、广告、页码、版权与装饰艺术字：",
  "1. enable_unframed：青细框中承载有效信息的无框文字（如对白、独白、旁白、标题、简介、界面/图注文字，或对理解剧情与画面有用的招牌、屏幕、纸条、海报等），排除纯拟声拟态与出版杂项。",
  "2. failure_box：黄粗框或红粗框，简述画面成因（如复杂背景致消字失败、框体过窄致排版失败，或实际属可排除的拟声/杂项）。",
  "3. bubble_split_error：明显的连体气泡错判（单气泡被误拆导致语句断裂或字号突兀，或多连体气泡未拆导致多泡挤排或错位）。",
  "4. text_or_layout_defect：明显漏检或漏译应译正文、误译杂项、严重原文错漏，以及影响阅读的异常挤压、错行、缺字、跨框、重影、严重残字、误擦、融色或遮挡。",
  "",
  "不要过度思考，仅输出严格合法的 JSON 对象，不加代码块或多余说明（每张输入页均须在 pages 中输出一项，无问题页设 status 为 ok 且 findings 为 []；漏检无编号区域 regionId 填 null）：",
  '{"pages":[{"path":"<与条目表一致的页面 path>","status":"ok"|"issue","findings":[{"regionId":"r0001","type":"enable_unframed"|"failure_box"|"bubble_split_error"|"text_or_layout_defect","note":"简短依据与建议"}]}]}',
].join("\n");

/** 校验并归一化待巡检目标列表，承接 `render({ mode: 'qa' })` 产出与对应 `source`/`input`。 */
function normalize_targets(targets) {
  const list = Array.isArray(targets) ? targets : [targets];
  if (list.length === 0) {
    throw new Error("Expected one or more rendered QA targets");
  }
  return list.map((item) => {
    const reportPath = item?.report?.path;
    if (
      !item ||
      typeof item.source !== "string" ||
      !item.source.trim() ||
      typeof item.input !== "string" ||
      !item.input.trim() ||
      typeof item.qa_path !== "string" ||
      !item.qa_path.trim() ||
      typeof reportPath !== "string" ||
      !reportPath.trim()
    ) {
      throw new Error(
        "Each QA inspection target requires source, input, qa_path, and report.path from render({ mode: 'qa' })",
      );
    }
    return {
      source: path.resolve(item.source),
      input: path.resolve(item.input),
      qaPath: path.resolve(item.qa_path),
      reportPath: path.resolve(reportPath),
    };
  });
}

/** 构造单页紧凑条目表，供视觉巡检直接核对原文、译文、字号与失败原因。 */
function format_page_manifest(file, textsByRegion) {
  const lines = [`### Page: ${file.path}`];
  if (file.entries.length === 0) {
    lines.push("- (无检出区域)");
    return lines.join("\n");
  }
  for (const entry of file.entries) {
    const tags = [entry.kind, entry.output];
    if (entry.fontSize !== undefined) tags.push(`fs=${entry.fontSize}`);
    if (entry.reason) tags.push(`ERR=${entry.reason}`);
    const text = textsByRegion.get(`${file.pageId}/${entry.regionId}`) ?? { src: "", dst: "" };
    const prefix = `- ${entry.regionId}(${tags.join(",")}) src=${JSON.stringify(text.src)}`;
    lines.push(
      entry.output === "original" ? prefix : `${prefix} => dst=${JSON.stringify(text.dst)}`,
    );
  }
  return lines.join("\n");
}

/** 规范化单页巡检 finding 列表，过滤非法项并保留空编号漏检线索。 */
function normalize_findings(raw) {
  if (!Array.isArray(raw)) return [];
  const findings = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const regionId =
      typeof item.regionId === "string" && item.regionId.trim() ? item.regionId.trim() : null;
    const type = typeof item.type === "string" && item.type.trim() ? item.type.trim() : "unknown";
    const note = typeof item.note === "string" ? item.note.trim() : "";
    findings.push({ regionId, type, note });
  }
  return findings;
}

/** 根据所属请求解析状态与单页路径，统一裁决该页是否通过、命中问题或触发兜底。 */
function resolve_page_verdict(state, pagePath) {
  if (!state) return { fallback: true, fallbackReason: "pending", isIssue: false, findings: [] };
  if (!state.ok)
    return { fallback: true, fallbackReason: state.reason, isIssue: false, findings: [] };
  const judged = state.byPath.get(pagePath);
  if (!judged) {
    return {
      fallback: true,
      fallbackReason: "missing_or_invalid_page",
      isIssue: false,
      findings: [],
    };
  }
  return {
    fallback: false,
    fallbackReason: null,
    isIssue: judged.status === "issue",
    findings: judged.findings,
  };
}

/**
 * 读取一组 QA 渲染结果与对应原稿/写回快照，按同资产连续 3 页打包为 `batch_llm_request` 巡检会话
 * （超过 4 个请求自动附带探针与余量清单）。直接读取磁盘 QA 图片字节编码，零二次转码。
 */
export function createQaInspection(targets, directory) {
  const normalized = normalize_targets(targets);
  const pages = []; // 按资产与页序记录全部待巡检页元数据，供读取阶段保底与直出路径。
  const requestPages = {}; // `requestId` -> 该请求涵盖的页面路径数组，供读取阶段检测漏页。
  const requestPayloads = []; // 待发布到 `inputs/<id>.json` 的请求载荷列表。
  let requestSeq = 0;

  for (const target of normalized) {
    const report = JSON.parse(readFileSync(target.reportPath, "utf8"));
    if (typeof report?.asset_path !== "string" || !Array.isArray(report.files)) {
      throw new Error(`Invalid image QA report: ${target.reportPath}`);
    }
    const { book, records } = read_image_package_manifest(target.source);
    const selected = select_image_regions(book);
    const activeRecords = records.filter(({ pageId, regionId }) =>
      selected.has(`${pageId}/${regionId}`),
    );
    const writeback = read_image_writeback(
      JSON.parse(readFileSync(target.input, "utf8")),
      activeRecords,
    );
    const textsByRegion = new Map(); // `pageId/regionId` -> 当前快照原文与译文。
    for (let i = 0; i < activeRecords.length; i++) {
      const record = activeRecords[i];
      const decision = writeback[i];
      textsByRegion.set(`${record.pageId}/${record.regionId}`, {
        src: record.message,
        dst: decision.output === "translated" ? decision.text : "",
      });
    }

    for (let offset = 0; offset < report.files.length; offset += QA_PAGES_PER_REQUEST) {
      const group = report.files.slice(offset, offset + QA_PAGES_PER_REQUEST);
      requestSeq++;
      const requestId = `q${String(requestSeq).padStart(4, "0")}`;
      const content = []; // 单请求内按页交替组装的条目表文本块与对照图块。
      const pagePaths = []; // 本请求覆盖的页面 path 列表，供读取阶段校验漏页。

      for (const file of group) {
        const qaFile = path.resolve(target.qaPath, file.qa);
        const imageBlock = read_image_block(qaFile, "QA preview image");
        content.push({ type: "text", text: format_page_manifest(file, textsByRegion) });
        content.push(imageBlock);
        pagePaths.push(file.path);

        // 从报告抽取硬失败项（红/黄框），无论视觉巡检结果如何都强制进入精查。
        const hardFailures = (file.entries ?? [])
          .filter((entry) => entry.reason)
          .map(({ regionId, reason }) => ({ regionId, reason }));
        pages.push({
          asset_path: report.asset_path,
          pageId: file.pageId,
          path: file.path,
          qaFile,
          requestId,
          hardFailures,
        });
      }

      requestPages[requestId] = pagePaths;
      requestPayloads.push({
        id: requestId,
        payload: {
          messages: [
            { role: "system", content: QA_SYSTEM_PROMPT },
            { role: "user", content },
          ],
        },
      });
    }
  }

  if (requestPayloads.length === 0) {
    throw new Error("QA inspection requires at least one rendered page");
  }

  const published = publish_batch_session(directory, "QA inspection", {
    requests: requestPayloads,
    session: { pages, requests: requestPages },
  });
  return { ...published, pages: pages.length, requests: requestPayloads.length };
}

/**
 * 解析并合并一份或多份批量视觉 QA 巡检结果，并集汇总「硬红黄框页 + 巡检命中页 + 异常/未查兜底页」。
 * 支持单独核验探针结果（未提交请求计入 `pendingRequests` 而不记入 `issues`），不发起局部重试。
 */
export function readQaInspection(directory, resultFiles) {
  const root = path.resolve(directory);
  const sessionPath = path.join(root, SESSION_FILE);
  const session = JSON.parse(readFileSync(sessionPath, "utf8"));
  if (
    !Array.isArray(session?.pages) ||
    !session?.requests ||
    typeof session.requests !== "object"
  ) {
    throw new Error(`Invalid QA inspection session: ${sessionPath}`);
  }

  const requestIds = Object.keys(session.requests);
  const latestByRequest = new Map(); // `requestId` -> 最新一次协议解析状态及各合法页判定映射。

  for (const entry of read_batch_entries(resultFiles, new Set(requestIds), "QA inspection")) {
    if (entry.reason !== null) {
      latestByRequest.set(entry.id, {
        ok: false,
        status: entry.status,
        reason: entry.reason,
        detail: entry.detail,
        byPath: null,
      });
      continue;
    }

    if (!Array.isArray(entry.value.pages)) {
      latestByRequest.set(entry.id, {
        ok: false,
        status: "succeeded",
        reason: "invalid_pages_field",
        detail: summarize_detail(JSON.stringify(entry.value)),
        byPath: null,
      });
      continue;
    }

    const expectedPaths = new Set(session.requests[entry.id]);
    const byPath = new Map(); // 仅收录路径合法且状态有效的页面；缺失或非法页留空以触发统一兜底。
    for (const item of entry.value.pages) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const pagePath = typeof item.path === "string" ? item.path.trim() : "";
      if (!expectedPaths.has(pagePath)) continue;
      const findings = normalize_findings(item.findings);
      const rawStatus = typeof item.status === "string" ? item.status.trim() : "";
      const isIssue = findings.length > 0 || rawStatus === "issue";
      if (!isIssue && rawStatus !== "ok") continue;
      byPath.set(pagePath, { status: isIssue ? "issue" : "ok", findings });
    }
    latestByRequest.set(entry.id, {
      ok: true,
      status: "succeeded",
      reason: null,
      detail: null,
      byPath,
    });
  }

  const issues = []; // 已提交请求中的异常与漏页摘要，供探针核验、回退与汇报使用。
  let resolvedRequests = 0; // 已完整返回全部页面合法判定的请求数。
  let pendingRequests = 0; // 尚未出现在任何结果文件中的请求数（如仅检查探针时）。
  for (const requestId of requestIds) {
    const pagePaths = session.requests[requestId];
    const state = latestByRequest.get(requestId);
    if (!state) {
      pendingRequests++;
      continue;
    }
    if (!state.ok) {
      issues.push({
        requestId,
        status: state.status,
        reason: state.reason,
        detail: state.detail,
        pages: pagePaths,
      });
    } else {
      const missing = pagePaths.filter((pagePath) => !state.byPath.has(pagePath)); // 请求成功但漏回或状态非法的页面。
      if (missing.length > 0) {
        issues.push({
          requestId,
          status: "succeeded",
          reason: "missing_or_invalid_page",
          detail: `missing or invalid pages: ${missing.join(", ")}`,
          pages: missing,
        });
      } else {
        resolvedRequests++;
      }
    }
  }

  const inspectPages = []; // 需交主控精查的页面清单（按原资产页序保持顺序）。
  for (const page of session.pages) {
    const verdict = resolve_page_verdict(latestByRequest.get(page.requestId), page.path);
    if (page.hardFailures.length > 0 || verdict.fallback || verdict.isIssue) {
      inspectPages.push({
        asset_path: page.asset_path,
        pageId: page.pageId,
        path: page.path,
        qaFile: page.qaFile,
        hardFailures: page.hardFailures,
        findings: verdict.findings,
        fallback: verdict.fallback,
        fallbackReason: verdict.fallbackReason,
      });
    }
  }

  return {
    complete: pendingRequests === 0 && issues.length === 0,
    totalPages: session.pages.length,
    passedPages: session.pages.length - inspectPages.length,
    resolvedRequests,
    pendingRequests,
    inspectPages,
    noImage: issues.some((issue) => issue.reason === "no_image"),
    issues,
  };
}
