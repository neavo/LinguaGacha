import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  index_project_items,
  is_non_empty_string,
  is_record,
  publish_directory,
  replace_json,
} from "./pages.mjs";

import {
  read_image_package_manifest,
  resolve_raster_image_mime,
  select_image_regions,
} from "@lg/image";
import { JsonTool } from "@lg/utils/json";

const SESSION_FILE = "session.json"; // 单页并发识图会话元数据。
const PROBE_MIN_REQUESTS = 5; // 候选页数超过 4 页时拆分 1 页探针清单，提前拦截纯文本模型或拒图通道。
const DETAIL_MAX_CHARS = 200; // 异常详情最大摘要长度。

/** 中日文与全角标点跨行直接相连，其余语言按词界补空格。 */
function is_cjk_join_char(character) {
  const code = character.codePointAt(0);
  return (
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/** 折叠物理换行，避免锁死排版引擎自动折行。 */
function collapse_line_wraps(text) {
  let result = "";
  for (const raw of text.split(/[\r\n]+/u)) {
    const piece = raw.trim();
    if (!piece) continue;
    if (!result) {
      result = piece;
      continue;
    }
    const left = result.at(-1);
    const right = piece[0];
    const needsSpace =
      !is_cjk_join_char(left) &&
      !is_cjk_join_char(right) &&
      !"([{'\"-–—".includes(left) &&
      !".,;:!?)]}'\"".includes(right);
    result = needsSpace ? `${result} ${piece}` : `${result}${piece}`;
  }
  return result;
}

/** 按空行切分显式段落、折叠段内物理换行，并以正常单换行输出交由排版引擎按段距排布。 */
function normalize_paragraphs(text) {
  return text
    .replace(/\r\n?/gu, "\n")
    .split(/\n[ \t]*\n+/u)
    .map(collapse_line_wraps)
    .filter(Boolean)
    .join("\n");
}

/** 压缩空白并截断原始文本，便于主代理定位单页失败原因。 */
function summarize_detail(text) {
  if (typeof text !== "string") return null;
  const compact = text.replace(/\s+/gu, " ").trim();
  if (!compact) return null;
  return compact.length <= DETAIL_MAX_CHARS ? compact : `${compact.slice(0, DETAIL_MAX_CHARS)}…`;
}

/** 读取静态图文件并按原字节编码为 `batch_llm_request` 图像内容块。 */
function read_image_block(filePath) {
  if (!existsSync(filePath)) throw new Error(`Missing recognize image: ${filePath}`);
  const mimeType = resolve_raster_image_mime(filePath);
  if (!mimeType) throw new Error(`Unsupported recognize image format: ${filePath}`);
  return {
    type: "image",
    mime_type: mimeType,
    data: readFileSync(filePath).toString("base64"),
  };
}

/**
 * 构造共享系统提示词：VLM 专注视觉转写（`src`）与预译（`dst`），不兼任版式方向或内容取舍。
 * 极少数纯画稿无字误检按统一结构输出 `src: ""`、`dst: ""`。
 */
function build_system_prompt({ targetLanguage, context }) {
  const target = is_non_empty_string(targetLanguage) ? targetLanguage.trim() : "目标语言";
  const lines = [
    `你是漫画与图片识字及${target}译者，将每页有文字的编号区域忠实转写为 \`src\` 并预译为${target} \`dst\`。`,
    "",
    "### 图像约定",
    '每页附两类同编号（1、2…）图片；未收到图片时仅输出一行 `{"_error":"no_image"}`：',
    "- `REF`（整页参考图）：提供整页语境、阅读顺序与画面关联。",
    "- `CROPS`（高清切片集）：顶栏为蓝（`bubble`）或橙（`block`）编号，非本区已纯色遮蔽；认字严格以对应切片内可见文字为准，禁止脑补。",
    "",
    "### 识字与预译",
    "1. **有字全翻**：不区分蓝橙栏、不判断是否需要翻译；只要切片内存在清晰可读文字（对白、旁白、独白、拟声词、招牌、标题、短信、页码、边栏等），一律输出 `src` 与 `dst`。",
    '2. **无字留空**：仅当切片内全是画稿线条、图案、阴影、网点或孤立噪点、**没有明确字符**时输出 `{"id":编号,"src":"","dst":""}`；严禁把线条或图案臆想为假名、字母、拟声词或标点。',
    "3. **连体独立**：连体气泡已拆为多个相邻编号时，各编号仅转写并翻译本切片内可见文字，严禁抄入相邻切片或跨框合并。",
    "4. **转写（`src`）**：按阅读顺序转写，保留原文字体系、浊点/小假名、标点与星号；一律省去振假名，不改写为括号注音（创意注音表意不同时在 `dst` 按实际语义自然翻出）。",
    `5. **预译（\`dst\`）**：忠实原意与口吻，含粗俗、露骨或过激描写亦如实直译，不回避或淡化；拟声词与短标识给出简明自然的${target}对应词；只写最终译文，不加括号注释或自我修正；省略号统一 \`……\`，句末无句逗号不补。`,
    "6. **换行约定**：同一段内连续输出，不按原图视觉折行插入换行；仅当切片内存在明显段落空隙、换人说话或独立条目换行时，在 `src` 与 `dst` 对应处用空行 `\\n\\n` 分隔。",
    "",
    "### 输出格式",
    "按编号顺序逐号输出严格 `JSONL`（禁漏号、重号、增号、合并、代码块、解释或行尾逗号）：",
    '- 有字区域：`{"id":1,"src":"原文","dst":"译文"}`',
    '- 无字误检：`{"id":2,"src":"","dst":""}`',
  ];
  if (is_non_empty_string(context)) {
    lines.push("", "### 术语与背景约定", context.trim());
  }
  return lines.join("\n");
}

/** 格式化单页用户提示词：列出完整 1..N 编号及区域类型。 */
function format_page_prompt(page) {
  const items = page.regions.map((region) => `${region.num}[${region.kind}]`);
  return [`页面：${page.path}（共 ${page.regions.length} 行 JSONL）`, items.join(" ")].join("\n");
}

/** 首轮和续跑共用清单格式，直接引用已冻结的单页输入文件。 */
function write_manifest(directory, name, pages) {
  const requests = pages.map(({ requestId }) => ({
    id: requestId,
    input_file: `../inputs/${requestId}.json`,
  }));
  const relative = path.join("manifests", `${name}.json`);
  writeFileSync(
    path.join(directory, relative),
    JSON.stringify({ format: "messages", requests }, null, 2),
  );
  return relative;
}

/**
 * 为扫描结果逐页打包 `batch_llm_request` 请求文件（每页 1 参考大图 + 1..N 高清切片图集）。
 * 候选页超过 4 页时自动拆出 1 页探针 `probe.json` 与余量 `rest.json`。
 */
export async function prepareRecognize(scans, workDir, options = {}) {
  if (!Array.isArray(scans) || !scans.length) throw new Error("Expected one or more scan results");
  const { targetLanguage = "", context = "" } = options;
  const targetDir = path.resolve(workDir);
  if (existsSync(targetDir))
    throw new Error(`Recognize work directory already exists: ${targetDir}`);

  const systemPrompt = build_system_prompt({ targetLanguage, context });

  const names = new Set();
  const batches = [];
  const pages = [];
  let skippedEmptyPages = 0;
  let probeFile = null;
  let requestFile = null;

  await publish_directory(targetDir, (stageDir) => {
    const inputsDir = path.join(stageDir, "inputs");
    mkdirSync(inputsDir);
    mkdirSync(path.join(stageDir, "manifests"));
    for (const [batchIndex, { name, scan }] of scans.entries()) {
      if (!is_non_empty_string(name) || names.has(name)) {
        throw new Error(`Invalid or duplicate scan name: ${name}`);
      }
      names.add(name);
      const directory = path.resolve(scan.directory);
      const indexPath = path.join(directory, "annotated", "index.json");
      if (!existsSync(indexPath)) throw new Error(`Missing annotated scan index: ${indexPath}`);
      const index = JSON.parse(readFileSync(indexPath, "utf8"));
      if (!Array.isArray(index?.pages))
        throw new Error(`Invalid annotated scan index: ${indexPath}`);

      const pageIds = new Set();
      let candidatePages = 0;
      for (const page of index.pages) {
        if (
          !Array.isArray(page.regions) ||
          !is_non_empty_string(page.pageId) ||
          pageIds.has(page.pageId)
        ) {
          throw new Error(`Invalid or duplicate page in ${indexPath}: ${page.pageId}`);
        }
        pageIds.add(page.pageId);
        if (!page.regions.length) {
          skippedEmptyPages++;
          continue;
        }
        if (
          !is_non_empty_string(page.refFile) ||
          !Array.isArray(page.sheetFiles) ||
          !page.sheetFiles.length
        ) {
          throw new Error(`Missing reference or sheet images for page: ${page.pageId}`);
        }

        candidatePages++;
        const requestId = `p${String(pages.length + 1).padStart(4, "0")}`;
        const refFile = path.resolve(directory, page.refFile);
        const sheetFiles = page.sheetFiles.map((file) => path.resolve(directory, file));
        const pageMeta = {
          requestId,
          batchIndex,
          batchName: name,
          pageId: page.pageId,
          path: `${name}/${page.relativePath}`,
          refFile,
          sheetFiles,
          regions: page.regions,
        };
        pages.push(pageMeta);

        const content = [
          { type: "text", text: `${format_page_prompt(pageMeta)}\n[图1: REF 参考大图]` },
          read_image_block(refFile),
        ];
        for (const [sheetIndex, sheetFile] of sheetFiles.entries()) {
          content.push({
            type: "text",
            text: `[图${sheetIndex + 2}: CROPS ${sheetIndex + 1} 高清切片图集]`,
          });
          content.push(read_image_block(sheetFile));
        }
        const payload = {
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content },
          ],
        };
        writeFileSync(path.join(inputsDir, `${requestId}.json`), JSON.stringify(payload));
      }

      batches.push({
        name,
        directory,
        totalPages: index.pages.length,
        candidatePages,
      });
    }

    if (pages.length >= PROBE_MIN_REQUESTS) {
      probeFile = write_manifest(stageDir, "probe", pages.slice(0, 1));
      requestFile = write_manifest(stageDir, "rest", pages.slice(1));
    } else if (pages.length > 0) {
      requestFile = write_manifest(stageDir, "all", pages);
    }

    writeFileSync(
      path.join(stageDir, SESSION_FILE),
      JSON.stringify({ targetLanguage, skippedEmptyPages, batches, pages }, null, 2),
    );
  });

  return {
    directory: targetDir,
    totalPages: pages.length,
    skippedEmptyPages,
    probeFile: probeFile && path.join(targetDir, probeFile),
    requestFile: requestFile && path.join(targetDir, requestFile),
    batches,
  };
}

/** 先解析完整行。模型在对象前后添加说明时，再尝试提取对象。 */
async function parse_line(line) {
  // 无法修复的行交回页级校验，保留行号和摘要供续跑。
  const record = await JsonTool.repairParse(line).catch(() => undefined);
  if (is_record(record)) return record;
  const start = line.indexOf("{");
  const end = line.lastIndexOf("}");
  if (start < 0 || end <= start || (start === 0 && end === line.length - 1)) return record;
  return JsonTool.repairParse(line.slice(start, end + 1)).catch(() => undefined);
}

/** 逐页校验 JSONL，坏行、重号、越界或缺号只触发该页续跑。 */
async function parse_page_jsonl(text, page) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  const lines = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("```"));
  if (!lines.length) return { ok: false, reason: "empty_response", detail: null };

  const regionByNum = new Map(page.regions.map((region) => [region.num, region]));
  const seen = new Set();
  const kept = new Map();

  for (const [index, line] of lines.entries()) {
    const record = await parse_line(line);
    if (!is_record(record)) {
      return {
        ok: false,
        reason: record === undefined ? "invalid_jsonl" : "invalid_jsonl_line",
        detail: `line ${index + 1}: ${summarize_detail(line)}`,
      };
    }
    if (record._error === "no_image") return { ok: false, noImage: true, reason: "no_image" };

    const id = record.id;
    const region = Number.isInteger(id) ? regionByNum.get(id) : undefined;
    if (!region) {
      return {
        ok: false,
        reason: "unknown_id",
        detail: `line ${index + 1}: unexpected id ${JSON.stringify(id)}`,
      };
    }
    if (seen.has(id)) {
      return { ok: false, reason: "duplicate_id", detail: `duplicate region #${id}` };
    }
    seen.add(id);

    const { src, dst } = record;
    // 保留既有空区回执。存在原文或预译时校验正文，避免旧标记吞掉实际文字。
    const emptySource =
      src === undefined ? record.empty === true : typeof src === "string" && !src.trim();
    if (emptySource && (dst === undefined || (typeof dst === "string" && !dst.trim()))) continue;
    if (!is_non_empty_string(src) || !is_non_empty_string(dst)) {
      return {
        ok: false,
        reason: "invalid_entry",
        detail: `invalid text for region #${id}`,
      };
    }
    // 无框和高密区保留显式段落，普通气泡折叠全部物理折行。
    const clean =
      region.dense || region.kind === "block" ? normalize_paragraphs : collapse_line_wraps;
    kept.set(region.regionId, { src: clean(src), dst: clean(dst) });
  }

  if (seen.size !== page.regions.length) {
    const missing = page.regions
      .filter((region) => !seen.has(region.num))
      .map((region) => `#${region.num}`);
    return {
      ok: false,
      reason: "missing_ids",
      detail: `missing ${missing.slice(0, 8).join(", ")}`,
    };
  }
  return { ok: true, kept };
}

/** 按索引读取一页。损坏的结果只影响本页，保留可用于排查的错误摘要。 */
async function read_page_result(page, item, indexDir) {
  if (!item.result_file) return { ok: false, reason: item.status ?? "unfinished" };
  let payload;
  try {
    payload = JSON.parse(readFileSync(path.resolve(indexDir, item.result_file), "utf8"));
  } catch (error) {
    return { ok: false, reason: "unreadable_result", detail: summarize_detail(error.message) };
  }
  if (item.status !== "succeeded") {
    return {
      ok: false,
      reason: item.status,
      detail: summarize_detail(payload?.error?.message ?? payload?.error),
    };
  }
  return await parse_page_jsonl(payload?.response?.text, page);
}

/** 在第一次异步解析前同步收拢并校验索引，避免同进程内的另一次收集用旧会话覆盖新结果。 */
function collect_indexes(sessionPath, session, resultFiles) {
  const files = typeof resultFiles === "string" ? [resultFiles] : resultFiles;
  if (!Array.isArray(files)) throw new Error("Expected result file path or array of paths");

  const saved = session.resultFiles ?? [];
  const paths = new Set(saved.filter((file) => existsSync(file)));
  for (const file of files) paths.add(path.resolve(file));
  const merged = [...paths];
  const indexes = merged.map((file) => {
    const index = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(index?.requests)) {
      throw new Error(`Invalid batch_llm_request result index: ${file}`);
    }
    return { requests: index.requests, directory: path.dirname(file) };
  });

  if (merged.length !== saved.length || merged.some((file, i) => file !== saved[i])) {
    replace_json(sessionPath, { ...session, resultFiles: merged });
  }
  return indexes;
}

/** 汇总探针、余量与续跑结果。每页只保留首次成功的响应，失败页按最新原因续跑。 */
export async function collectRecognize(sessionDir, resultFiles) {
  const dir = path.resolve(sessionDir);
  const sessionPath = path.join(dir, SESSION_FILE);
  if (!existsSync(sessionPath)) throw new Error(`Missing recognize session: ${sessionPath}`);
  const session = JSON.parse(readFileSync(sessionPath, "utf8"));
  const { batches, pages } = session;
  const indexes = collect_indexes(sessionPath, session, resultFiles);
  const pageById = new Map(pages.map((page) => [page.requestId, page]));
  const states = new Map();
  for (const { requests, directory } of indexes) {
    for (const item of requests) {
      const page = pageById.get(item?.id);
      if (!page || states.get(item.id)?.ok) continue;
      states.set(item.id, await read_page_result(page, item, directory));
    }
  }

  const noImage = [...states.values()].some((state) => state.noImage);
  const probeOnly =
    pages.length >= PROBE_MIN_REQUESTS && states.size === 1 && states.has(pages[0].requestId);
  const batchOutputs = batches.map(({ name, directory }) => ({
    name,
    directory,
    selected: [],
    translations: [],
  }));
  const failedPages = [];
  let succeededPages = 0;
  let selectedRegions = 0;
  let emptyRegions = 0;

  for (const page of pages) {
    const state = states.get(page.requestId);
    if (probeOnly && !state) continue;
    if (!state?.ok) {
      failedPages.push({
        requestId: page.requestId,
        batchName: page.batchName,
        pageId: page.pageId,
        path: page.path,
        refFile: page.refFile,
        sheetFiles: page.sheetFiles,
        reason: state?.reason ?? "missing_result",
        detail: state?.detail ?? null,
      });
      continue;
    }
    succeededPages++;
    const targetBatch = batchOutputs[page.batchIndex];
    for (const region of page.regions) {
      const picked = state.kept.get(region.regionId);
      if (!picked) {
        emptyRegions++;
        continue;
      }
      const selected = { pageId: page.pageId, regionId: region.regionId, message: picked.src };
      targetBatch.selected.push(selected);
      targetBatch.translations.push({ ...selected, kind: region.kind, dst: picked.dst });
      selectedRegions++;
    }
  }

  const retryFile =
    !noImage && failedPages.length
      ? path.join(dir, write_manifest(dir, `retry-${randomUUID()}`, failedPages))
      : null;

  return {
    complete: succeededPages === pages.length,
    noImage,
    stats: {
      totalPages: pages.length,
      succeededPages,
      failedPages: failedPages.length,
      selectedRegions,
      emptyRegions,
    },
    retryFile,
    failedPages,
    batches: batchOutputs,
  };
}

/**
 * 读取已封包目录的 `items.json` 真实行号，与工程最新 `items` 快照按 `(file_path, row_number)` 对齐，
 * 生成可直接写入 `items.updates` 的回填列表：气泡默认 `PROCESSED` 显示，无框预存译文并显式保持 `EXCLUDED`，
 * 并完整保留已继承的非空译文与状态。
 */
export function buildImportUpdates(packedBatches, merged, projectItems) {
  if (!Array.isArray(packedBatches)) throw new Error("Expected packedBatches array");
  if (!Array.isArray(merged?.batches)) {
    throw new Error("Expected recognize result with batches");
  }
  const itemByKey = index_project_items(
    projectItems,
    new Set(packedBatches.map((batch) => batch.asset_path)),
  );

  const updates = [];
  const unmatched = [];
  const mismatched = [];
  let totalMatched = 0;
  let skippedInherited = 0;

  for (const [index, packed] of packedBatches.entries()) {
    const assetPath = packed?.asset_path;
    const preparedDir = packed?.directory;
    if (!is_non_empty_string(assetPath) || !is_non_empty_string(preparedDir)) {
      throw new Error(`packedBatches[${index}] requires non-empty asset_path and directory`);
    }
    const mergedBatch = merged.batches.find((batch) => batch.name === packed.name);
    if (!mergedBatch) {
      throw new Error(`No matching recognize batch for packedBatches[${index}] (${assetPath})`);
    }

    const { book, records } = read_image_package_manifest(path.resolve(preparedDir, "package"));
    const activeRegions = select_image_regions(book);
    const transByKey = new Map(
      (mergedBatch.translations ?? []).map((entry) => [`${entry.pageId}/${entry.regionId}`, entry]),
    );

    for (const [row, record] of records.entries()) {
      const regionKey = `${record.pageId}/${record.regionId}`;
      const region = activeRegions.get(regionKey);
      if (!region) continue;
      const entry = transByKey.get(regionKey);
      transByKey.delete(regionKey);

      const item = itemByKey.get(`${assetPath}\0${row}`);
      if (!item || !entry) {
        unmatched.push({
          asset_path: assetPath,
          row,
          pageId: record.pageId,
          regionId: record.regionId,
        });
        continue;
      }
      if (
        item.src !== record.message ||
        record.message !== entry.message ||
        !is_non_empty_string(entry.dst)
      ) {
        mismatched.push({
          asset_path: assetPath,
          row,
          item_id: item.item_id,
          pageId: record.pageId,
          regionId: record.regionId,
        });
        continue;
      }

      totalMatched++;
      if (is_non_empty_string(item.dst)) {
        skippedInherited++;
        continue;
      }
      // 显式传 `status`，防止写入无框预译 `dst` 时被后端默认提升为 `PROCESSED`。
      updates.push({
        item_id: item.item_id,
        fp: item.fp,
        dst: entry.dst,
        status: region.kind === "bubble" ? "PROCESSED" : "EXCLUDED",
      });
    }
    for (const { pageId, regionId } of transByKey.values()) {
      unmatched.push({ asset_path: assetPath, pageId, regionId });
    }
  }

  return {
    updates,
    stats: {
      totalMatched,
      updates: updates.length,
      skippedInherited,
      unmatched: unmatched.length,
      mismatched: mismatched.length,
    },
    unmatched,
    mismatched,
  };
}
