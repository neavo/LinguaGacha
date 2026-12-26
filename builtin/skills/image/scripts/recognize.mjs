import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { index_project_items, publish_directory } from "./pages.mjs";

import {
  read_image_package_manifest,
  resolve_raster_image_mime,
  select_image_regions,
} from "@lg/image";
import { JsonTool } from "@lg/utils/json";

const SESSION_FILE = "session.json"; // 单页并发识图会话元数据。
const PROBE_MIN_REQUESTS = 5; // 候选页数超过 4 页时拆分 1 页探针清单，提前拦截纯文本模型或拒图通道。
const DETAIL_MAX_CHARS = 200; // 异常详情最大摘要长度。

/** 判断值是否为普通键值对象（排除 null 与数组）。 */
const is_record = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** 判断值是否为非空白字符串。 */
const is_non_empty_string = (value) => typeof value === "string" && value.trim() !== "";

/** 中日文与全角标点跨行直接相连，其余语言按词界补空格；与 layout.py 一致。 */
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

/** 多行无框或高密区按空行保留段落，气泡与单行区折叠全部物理折行。 */
function preserves_paragraphs(region) {
  return Boolean(region.dense) || (region.kind === "unframed" && (region.lineCount ?? 0) >= 2);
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
 * 构造共享系统提示词：固定前半段结构复用前缀缓存，并采用跨协议 JSONL 逐行输出。
 * 阶段一专注视觉转写与预译（不筛选译或不译），内容取舍统一收口到 `SKILL.md` 的视觉 QA。
 */
function build_system_prompt({ targetLanguage, context }) {
  const target = is_non_empty_string(targetLanguage) ? targetLanguage.trim() : "目标语言";
  const lines = [
    `你是漫画与图片识字及${target}译者，将每页有文字的编号区域忠实转写为 \`src\` 并预译为${target} \`dst\`。`,
    "",
    "### 图像约定",
    '每页附两类同编号（1、2…）图片；未收到图片时仅输出一行 `{"_error":"no_image"}`：',
    "- `REF`（整页参考图）：提供整页语境、阅读顺序与画面关联。",
    "- `CROPS`（高清切片集）：顶栏为蓝（`bubble`）或橙（`unframed`）编号，非本区已纯色遮蔽；认字严格以对应切片内可见文字为准，禁止脑补。",
    "",
    "### 识字与预译",
    "1. **有字全翻**：不区分蓝橙栏、不判断是否需要翻译；只要切片内存在清晰可读文字（对白、旁白、独白、拟声词、招牌、标题、短信、页码、边栏等），一律输出 `src` 与 `dst`。",
    '2. **无字标空**：仅当切片内全是画稿线条、草丛、手部/人物图案、阴影、网点或孤立噪点、**没有明确字符**时输出 `{"id":编号,"empty":true}`；严禁把线条或图案臆想为假名、字母、拟声词或标点。',
    "3. **连体独立**：连体气泡已拆为多个相邻编号时，各编号仅转写并翻译本切片内可见文字，严禁抄入相邻切片或跨框合并。",
    "4. **转写（`src`）**：按阅读顺序转写，保留原文字体系、浊点/小假名、标点与星号；省去常规振假名，仅词义不同的创意注音写为 `主体(读音)`。",
    `5. **预译（\`dst\`）**：忠实原意与口吻，含粗俗、露骨或过激描写亦如实直译，不回避或淡化；拟声词与短标识给出简明自然的${target}对应词；只写最终译文，不加括号注释或自我修正；省略号统一 \`……\`，句末无句逗号不补。`,
    "6. **换行约定**：同一段内连续输出，不按原图视觉折行插入换行；仅当切片内存在明显段落空隙、换人说话或独立条目换行时，在 `src` 与 `dst` 对应处用空行 `\\n\\n` 分隔。",
    "",
    "### 输出格式",
    "按编号顺序逐号输出严格 `JSONL`（禁漏号、重号、增号、合并、代码块、解释或行尾逗号）：",
    '- 无字误检：`{"id":1,"empty":true}`',
    '- 有字区域：`{"id":2,"src":"原文","dst":"译文"}`',
  ];
  if (is_non_empty_string(context)) {
    lines.push("", "### 术语与背景约定", context.trim());
  }
  return lines.join("\n");
}

/** 格式化单页用户提示词：列出完整 1..N 编号及类型与方向。 */
function format_page_prompt(page) {
  const items = page.regions.map((region) => {
    const dir = region.direction === "vertical-rl" ? "V" : "H";
    return `${region.num}[${region.kind},${dir}]`;
  });
  return [`页面：${page.path}（共 ${page.regions.length} 行 JSONL）`, items.join(" ")].join("\n");
}

/** 按会话目录布局生成 `batch_llm_request` 清单 JSON。 */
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

  const names = new Set(); // 资产主名去重集合。
  const batches = []; // 各资产批次的扫描摘要，写入会话元数据。
  const pages = []; // 全部非空候选页的请求元数据列表。
  let skippedEmptyPages = 0; // 零候选页数，直接跳过识图。
  let probeFile = null; // 探针请求清单路径（页数达门槛时生成）。
  let requestFile = null; // 主请求清单路径（余量或全量）。

  await publish_directory(targetDir, (stageDir) => {
    const inputsDir = path.join(stageDir, "inputs");
    const manifestsDir = path.join(stageDir, "manifests");
    mkdirSync(inputsDir);
    mkdirSync(manifestsDir);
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

      const pageIds = new Set(); // 页编号在单个扫描包内唯一。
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

    const ids = pages.map((page) => page.requestId);
    if (ids.length >= PROBE_MIN_REQUESTS) {
      probeFile = path.join(targetDir, "manifests", "probe.json");
      requestFile = path.join(targetDir, "manifests", "rest.json");
      writeFileSync(path.join(manifestsDir, "probe.json"), format_manifest([ids[0]]));
      writeFileSync(path.join(manifestsDir, "rest.json"), format_manifest(ids.slice(1)));
    } else if (ids.length > 0) {
      requestFile = path.join(targetDir, "manifests", "all.json");
      writeFileSync(path.join(manifestsDir, "all.json"), format_manifest(ids));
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
    probeFile,
    requestFile,
    batches,
  };
}

/** 逐行解析并校验单页 JSONL 响应：严格解析优先、破损行自动走 `JsonTool.repairParse` 容错，坏行/重号/越界/缺号只触发该页续跑。 */
async function parse_page_jsonl(text, page) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return { ok: false, reason: "empty_response", detail: null };
  const lines = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("```"));
  if (!lines.length) return { ok: false, reason: "empty_response", detail: null };

  const regionByNum = new Map(page.regions.map((region) => [region.num, region])); // 页内短号到区域元数据的索引。
  const seen = new Set(); // 已校验的短号集合，用于检测重号与缺号。
  const kept = new Map(); // 保留区域的 `regionId -> { src, dst }` 映射。

  for (const [index, line] of lines.entries()) {
    let record;
    try {
      record = await JsonTool.repairParse(line);
    } catch {
      record = undefined;
    }
    // 行尾夹带 HTML 标签等噪点（如 `{"id":1,...}</br>`）时，截取首个 `{` 至末个 `}` 再修复一次。
    if (!is_record(record)) {
      const start = line.indexOf("{");
      const end = line.lastIndexOf("}");
      if (start !== -1 && end > start && (start > 0 || end < line.length - 1)) {
        try {
          record = await JsonTool.repairParse(line.slice(start, end + 1));
        } catch {
          record = undefined;
        }
      }
    }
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

    // 仅纯画稿无字误检滤除（`empty: true` 或空 `src`）；拒绝旧版 `skip`，防止有字区被静默丢弃。
    if (record.empty === true || (typeof record.src === "string" && record.src.trim() === "")) {
      continue;
    }
    const { src, dst } = record;
    if (!is_non_empty_string(src) || !is_non_empty_string(dst)) {
      return {
        ok: false,
        reason: "invalid_entry",
        detail: `invalid text for region #${id}`,
      };
    }
    // 多行无框与高密区用空行切段并转为单换行，气泡与单行区统一压平交由排版引擎自动折行。
    const clean = (value) =>
      preserves_paragraphs(region) ? normalize_paragraphs(value) : collapse_line_wraps(value);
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

/**
 * 汇总一次或多次 `batch_llm_request` 结果索引（探针 + 余量 + 续跑），按页严格校验并自动产出失败页续跑清单。
 */
export async function collectRecognize(sessionDir, resultFiles) {
  const dir = path.resolve(sessionDir);
  const sessionPath = path.join(dir, SESSION_FILE);
  if (!existsSync(sessionPath)) throw new Error(`Missing recognize session: ${sessionPath}`);
  const session = JSON.parse(readFileSync(sessionPath, "utf8"));
  const { batches, pages } = session;

  const files = typeof resultFiles === "string" ? [resultFiles] : resultFiles;
  if (!Array.isArray(files)) throw new Error("Expected result file path or array of paths");

  const pageById = new Map(pages.map((page) => [page.requestId, page])); // `requestId` 到页元数据的索引。
  const states = new Map(); // 已校验成功的页面不再被旧失败覆盖。
  for (const file of files) {
    const indexPath = path.resolve(file);
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    const indexDir = path.dirname(indexPath);
    if (!Array.isArray(index?.requests)) {
      throw new Error(`Invalid batch_llm_request result index: ${indexPath}`);
    }
    for (const item of index.requests) {
      const page = pageById.get(item?.id);
      if (!page || states.get(item.id)?.ok) continue;
      states.set(item.id, await read_page_result(page, item, indexDir));
    }
  }

  const noImage = [...states.values()].some((state) => state.noImage); // 任一页声明拒图即中止。
  // 仅检查探针时其余页尚未发出，不应把它们写入续跑清单。
  const probeOnly =
    pages.length >= PROBE_MIN_REQUESTS && states.size === 1 && states.has(pages[0].requestId);
  const batchOutputs = batches.map(({ name, directory }) => ({
    name,
    directory,
    selected: [],
    translations: [],
  })); // 按资产批次聚合的选区与预译列表。
  const failedPages = []; // 本轮未通过校验的失败页，用于生成续跑清单。
  let succeededPages = 0; // 已通过严格校验的候选页数。
  let selectedRegions = 0; // 保留入包的有字区域总数。
  let emptyRegions = 0; // 滤除的无字画稿误检总数。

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

  let retryFile = null;
  if (!noImage && failedPages.length > 0) {
    retryFile = path.join(dir, "manifests", `retry-${randomUUID()}.json`);
    writeFileSync(retryFile, format_manifest(failedPages.map((page) => page.requestId)));
  }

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
 * 跳过备用整泡，并完整保留已继承的非空译文与状态。
 */
export function buildImportUpdates(packedBatches, merged, projectItems) {
  if (!Array.isArray(packedBatches)) throw new Error("Expected packedBatches array");
  if (!Array.isArray(merged?.batches)) {
    throw new Error("Expected recognize result with batches");
  }
  const itemByKey = index_project_items(
    projectItems,
    new Set(packedBatches.map((batch) => batch.asset_path)),
  ); // `(file_path, row_number)` 到工程条目快照的索引。

  const updates = []; // 待写入 `items.updates` 的回填记录。
  const unmatched = []; // 资产与识别结果未能对齐的区域明细。
  const mismatched = []; // 原文不一致或译文为空的异常明细。
  let totalMatched = 0; // 成功对齐的活跃区域总数。
  let skippedInherited = 0; // 因已继承非空译文而原样保留的条目数。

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
    const activeRegions = select_image_regions(book); // 当前版式实际入库的活跃区域集合（不含备用整泡）。
    const transByKey = new Map(
      (mergedBatch.translations ?? []).map((entry) => [`${entry.pageId}/${entry.regionId}`, entry]),
    ); // `pageId/regionId` 到阶段一预译记录的索引。

    for (const [row, record] of records.entries()) {
      const regionKey = `${record.pageId}/${record.regionId}`;
      const region = activeRegions.get(regionKey);
      if (!region) continue; // 备用整泡不入工程条目。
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
      // 替换资产已继承非空译文时，保留既有译文与启禁状态不覆写。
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
    // 反向核对选区，避免拿错包时只遍历包内记录却报告全部匹配。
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
