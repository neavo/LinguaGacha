import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import * as mupdf from "mupdf";
import {
  extract_pdf_image_boxes_from_document,
  render_pdf_page_from_document,
} from "./document.mjs";
import {
  err_msg,
  index_project_items,
  is_non_empty,
  read_package_meta,
  validate_dst_markdown,
} from "./shared.mjs";

const SESSION_FILE = "session.json"; // 单页并发识译会话元数据。
const PROBE_MIN_REQUESTS = 5; // 待译页数达到 5 页时先拆 1 页探针，提前拦截拒图通道。
const BOUNDARY_PREVIEW_CHARS = 120; // 紧缩前后页只读边界预览，仅作断句消歧，防越界偷译邻页。
const CROP_ROUNDING_SLACK_PT = 1; // 仅容忍模型按整数页尺寸圆整产生的 ≤1pt 边界尾差。
const DETAIL_MAX_CHARS = 200; // 失败详情摘要长度上限。
const LITERAL_BR_PATTERN = /<br\s*\/?>/iu; // 正文/表格中误用的 HTML 换行标签（在 PDF Markdown 中按字面显示）。
const SENTENCE_END_CHARS = new Set("。！？.!?…」』”’\"'》»】）)>`|:：;；*"); // 常见多语种句末/块尾字符。
const BLOCK_START_PATTERN = /^(?:#|!\[|\||```|\$\$|\[\^|>|- |\* |\d+\.)/u; // 新独立块起始标记，不视为承接上页半句。
const BLOCK_END_PATTERN = /^(?:#|!\[|\||```|\$\$)/u; // 独立块结尾标记，不视为未闭合正文句。
const CONTINUATION_START_PATTERN = /^(?:……|\.\.\.|[，、。；：]|[a-z])/u; // 典型跨页续句或残留省略号开头。

/** 去掉导入占位前缀，提取干净文本用于原页提示与邻页只读边界预览。 */
function strip_placeholder(text) {
  if (typeof text !== "string") return "";
  const trimmed = text.trim();
  if (/^\[PAGE \d+ - NO TEXT\]$/u.test(trimmed)) return "";
  return trimmed.replace(/^\[PAGE \d+ - DUPLICATED PAGE\]\r?\n?/u, "").trim();
}

/** 压缩空白并截断异常摘要，便于主代理定位单页失败原因。 */
function summarize_detail(text) {
  if (typeof text !== "string") return null;
  const compact = text.replace(/\s+/gu, " ").trim();
  if (!compact) return null;
  return compact.length <= DETAIL_MAX_CHARS ? compact : `${compact.slice(0, DETAIL_MAX_CHARS)}…`;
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

/** 原子发布会话目录，避免中途失败留下半成品目录阻塞重试。 */
async function publish_directory(targetDir, build) {
  const stageDir = path.join(path.dirname(targetDir), `.pdf-translate-${randomUUID()}`); // 同级临时暂存目录，完成后原子改名。
  mkdirSync(stageDir, { recursive: true });
  try {
    await build(stageDir);
    await rename(stageDir, targetDir);
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * 构造共享系统提示词：固定前半段结构复用前缀缓存，采用极简 `<why>` + 零转义头部 + 原始 Markdown 输出。
 * 单页图片引用统一写作 `pdf-crop:X,Y,W,H`，由收集阶段绑定原稿 `digest` 与 `page` 展开为正式 `pdf-image:`。
 */
function build_system_prompt({ targetLanguage, context }) {
  const target = is_non_empty(targetLanguage) ? targetLanguage.trim() : "目标语言"; // 目标语言标签。
  const lines = [
    `你是专业 PDF 视觉版面识别与${target}译者。每条请求附带单个 PDF 原页整页图像、页面尺寸（pt）、可选位图参考框（imageBlocks）、可选原页提取文本及前后页只读边界预览。`,
    `请以整页图像为视觉事实基准（提取文本仅作辅助，可能存在双栏错序、公式乱码、遗漏艺术字标题或首字下沉缺字母等问题），将该页准确识别并预译为${target} Markdown。`,
    "",
    "### 处置规则",
    "- **EXCLUDED（保留原页）**：纯封面/封底、空白/纯底纹页、纯插画/装饰页、纯地图页（仅有数字标号与比例尺、无成段正文）。此时仅输出状态头，不输出正文。",
    "- **PROCESSED（输出译稿）**：含正文、摘要、目录、章节扉页正文、表格、属性数据块、参考文献、作者简介等需翻译内容的页面。",
    "- **严禁抄写占位符**：输入中的 `[PAGE N - NO TEXT]` / `[PAGE N - DUPLICATED PAGE]` 是系统占位符，严禁翻译或写入译稿。",
    "",
    "### Markdown 与排版规范",
    "1. **阅读顺序、去噪与完整覆盖**：按视觉顺序（多栏先左后右、先上后下）完整翻译标题、正文、列表、侧边栏（用 `> [!NOTE]` 引用块）、表格、图注、脚注与参考文献；跳过重复页眉与孤立页码。跨栏续接段落或数据块合并后只写一次，严禁重复、漏译或截断。表格与属性数据块转标准 GFM 表格或列表，严禁当插图截走；看图补全缺失的艺术字标题与首字下沉字母，严禁把只读邻页预览写入本页译文。",
    "2. **原稿嵌图**：页面含插图、架构图、流程图或头像等需保留的视觉区域时，写作 `![译文图注](pdf-crop:X,Y,WIDTH,HEIGHT)`（原页左上角起算的整数 pt 坐标，须落在页边界内，严禁截整页底纹或装饰点）。",
    "   - `alt` 自动渲染为 `<figcaption>`，**正文任何位置严禁重复写图注**。",
    "   - `imageBlocks` 已自动涵盖位图与矢量图形并避开正文与图注；对需保留的插图、架构图、流程图或头像，**优先直接采用对应 `imageBlocks` 坐标**，仅在视觉确认明显缺漏图内标注、比例尺或图例时才微调；若 `imageBlocks` 为空或未覆盖（如纯扫描页内嵌图），再按图估算坐标。图内含待译标签时，可在图片下方用单行引用块补充译文（`> 图内标注：...`）。",
    "3. **排版与防折叠**：Markdown 中 HTML 标签按字面显示，排版换行勿用 `<br>`；连续 3 行及以上 `**字段**：内容` 会软换行折叠，**必须**改用 `- **字段**：内容` 无序列表或 GFM 表格。",
    "4. **表格与公式**：GFM 表格保留表头、对齐与图例符号；行内公式 `$...$`，独立公式单独成行 `$$...$$`（确保 KaTeX 语法合法，乱码公式对照图像还原）；美元货币写 `\\$`。",
    `5. **译文质量**：忠实准确、自然贴合${target}表达习惯，消除翻译腔；不输出解释性废话或自我修正。`,
    "",
    "### 输出格式（严禁代码块包裹整体输出）",
    "先在 `<why></why>` 内写出极简结构化思考（限 2–3 行）：",
    "<why>",
    "- 版面：处置（PROCESSED/EXCLUDED）、栏序与跨栏衔接（防重复）、插图坐标估算/表/公式/缺失首字或艺术字",
    "- 避坑：去页眉页码、勿用 `<br>` 换行、防键值折叠、图注只写 alt 不重复、严禁偷译邻页预览",
    "</why>",
    "紧接 `</why>` 换行后输出正式结果：",
    "- 第 1 行：`STATUS: PROCESSED` 或 `STATUS: EXCLUDED`（未收到图像时仅输出 `STATUS: NO_IMAGE`）",
    "- 可选第 2 行：`BOUNDARY: <一句话说明页首/页尾跨页断句或跨页表格衔接>`（仅存在明显跨页衔接时输出）",
    "- 若为 `PROCESSED`：空一行后直接输出本页完整最终 Markdown 正文；若为 `EXCLUDED` 到此结束。",
  ];
  if (is_non_empty(context)) {
    lines.push("", "### 术语与背景约定", context.trim());
  }
  return lines.join("\n");
}

/** 格式化单页用户提示词：附页尺寸、页码标签、位图参考框、紧缩邻页只读预览与原页提取文本。 */
function format_page_prompt(page) {
  const labelPart = page.label ? ` | label=${page.label}` : ""; // 原稿逻辑页码标签（如前言罗马数字）。
  const lines = [
    `文件：${page.asset_path} | page=${page.page}/${page.totalPages}${labelPart} | size=${Math.round(page.width)}x${Math.round(page.height)}pt`,
  ];
  if (page.imageBlocks?.length) {
    lines.push(
      `imageBlocks(x,y,w,h in pt): ${page.imageBlocks.map((b) => `${b.x},${b.y},${b.width},${b.height}`).join(" ; ")}`,
    );
  } else {
    lines.push("imageBlocks: 无（若本页确含未检出的扫描嵌图，再看图估算 pt 坐标）");
  }
  if (page.notes) lines.push(`notes: ${page.notes}`);
  if (page.prevPreview) {
    lines.push(
      `[上页尾只读参考-严禁输出或翻译] p.${page.page - 1}: ${page.prevPreview.replace(/\s+/gu, " ")}`,
    );
  }
  lines.push("--- 原页提取文本（仅作辅助，请以图像为准） ---");
  lines.push(page.isNoText ? "(无内嵌文字，请完全按原页图像识别并翻译)" : page.srcText);
  if (page.nextPreview) {
    lines.push(
      `[下页首只读参考-严禁输出或翻译] p.${page.page + 1}: ${page.nextPreview.replace(/\s+/gu, " ")}`,
    );
  }
  return lines.join("\n");
}

/**
 * 为待译 PDF 资产逐页打包 `batch_llm_request` 请求文件（单页 1600px PNG，发送时由宿主统一转 WebP/JPEG）。
 * 省略 `target.pages` 默认选取工程快照中 `NONE` 条目；传入 `target.pages` 精准限定局部翻译或重译。
 * 单次打开 PDF 完成参考框提取与逐页流式写盘，避免整书双重解析或 PNG 常驻内存。
 */
export async function prepareTranslate(targetsInput, items, workDir, options = {}) {
  const targets = Array.isArray(targetsInput) ? targetsInput : [targetsInput]; // 归一化后的资产目标列表。
  if (!targets.length) throw new Error("Expected at least one PDF asset target.");
  const assetPaths = new Set(targets.map((target) => target?.asset_path).filter(is_non_empty)); // 去重后的资产路径集合。
  if (assetPaths.size !== targets.length)
    throw new Error("Each translate target requires a unique non-empty asset_path.");
  if (!is_non_empty(workDir)) throw new Error("Expected a non-empty workDir.");

  const targetDir = path.resolve(workDir); // 本次批量翻译会话目录，必须尚不存在。
  if (existsSync(targetDir))
    throw new Error(`Translate work directory already exists: ${targetDir}`);

  const { targetLanguage = "", context = "" } = options;
  const itemByKey = index_project_items(items, assetPaths); // 工程条目索引，用于筛选 `NONE` 及读取原文。
  const assets = {}; // 写入 `session.json` 的资产只读校验元数据（按 `asset_path` 索引）。
  const assetTasks = []; // 含待译页的资产打包任务队列。
  let totalPages = 0; // 待译总页数。

  for (const target of targets) {
    const pkg = await read_package_meta(target.asset_path, target.source_dir);
    assets[pkg.asset_path] = {
      source_pdf: pkg.source_pdf,
      digest: pkg.digest,
      totalPages: pkg.totalPages,
      pageBounds: pkg.pageBounds,
    };

    const explicitPages = Array.isArray(target.pages)
      ? new Set(
          target.pages.map((page) => {
            if (!Number.isInteger(page) || page < 1 || page > pkg.totalPages)
              throw new Error(`Invalid page ${String(page)} for ${pkg.asset_path}.`);
            return page;
          }),
        )
      : null; // 显式指定的局部翻译/重译页码集合。

    const selected = pkg.records.filter((record, row) =>
      explicitPages
        ? explicitPages.has(record.page)
        : itemByKey.get(`${pkg.asset_path}\0${row}`)?.status === "NONE",
    ); // 本资产实际纳入批量的原页列表。
    if (!selected.length) continue;
    assetTasks.push({ pkg, selected });
    totalPages += selected.length;
  }

  if (!totalPages) {
    return { directory: null, totalPages: 0, probeFile: null, requestFile: null, assets };
  }

  const systemPrompt = build_system_prompt({ targetLanguage, context }); // 全部请求共享的系统提示词。
  let probeFile = null; // 探针清单路径（待译页 >= 5 时生成）。
  let requestFile = null; // 主批量清单路径（`rest.json` 或 `all.json`）。

  await publish_directory(targetDir, async (stageDir) => {
    const inputsDir = path.join(stageDir, "inputs"); // 逐页请求体目录。
    const manifestsDir = path.join(stageDir, "manifests"); // 探针、主批次与续跑清单目录。
    mkdirSync(inputsDir);
    mkdirSync(manifestsDir);

    const sessionPages = []; // 写入 `session.json` 的最小页映射（`requestId -> asset_path/page`）。
    for (const { pkg, selected } of assetTasks) {
      const pdfBytes = await readFile(pkg.source_pdf);
      const pdf = new mupdf.PDFDocument(pdfBytes); // 单次打开整本 PDF，复用提取参考框与逐页渲染。
      try {
        const imageBoxes = extract_pdf_image_boxes_from_document(
          pdf,
          selected.map((record) => record.page),
        );
        for (const record of selected) {
          const item = itemByKey.get(`${pkg.asset_path}\0${record.page - 1}`);
          const src = item?.src ?? record.message;
          const isNoText = /^\[PAGE \d+ - NO TEXT\]$/u.test(src.trim()); // 原页是否无内嵌文字。
          const prevRec = record.page > 1 ? pkg.records[record.page - 2] : null;
          const nextRec = record.page < pkg.totalPages ? pkg.records[record.page] : null;
          const prevRaw = prevRec ? strip_placeholder(prevRec.message) : "";
          const nextRaw = nextRec ? strip_placeholder(nextRec.message) : "";
          const requestId = `p${String(sessionPages.length + 1).padStart(4, "0")}`; // 稳定单页请求 ID。

          const promptText = format_page_prompt({
            asset_path: pkg.asset_path,
            page: record.page,
            totalPages: pkg.totalPages,
            width: record.width,
            height: record.height,
            label: record.label ?? null,
            notes: record.notes ?? "",
            isNoText,
            imageBlocks: imageBoxes[record.page] ?? [],
            srcText: isNoText ? "" : strip_placeholder(src),
            prevPreview: prevRaw
              ? prevRaw.length > BOUNDARY_PREVIEW_CHARS
                ? `…${prevRaw.slice(-BOUNDARY_PREVIEW_CHARS)}`
                : prevRaw
              : null,
            nextPreview: nextRaw
              ? nextRaw.length > BOUNDARY_PREVIEW_CHARS
                ? `${nextRaw.slice(0, BOUNDARY_PREVIEW_CHARS)}…`
                : nextRaw
              : null,
          });
          const png = render_pdf_page_from_document(pdf, { page: record.page });
          const payload = {
            messages: [
              { role: "system", content: systemPrompt },
              {
                role: "user",
                content: [
                  { type: "text", text: promptText },
                  {
                    type: "image",
                    mime_type: "image/png",
                    data: Buffer.from(png).toString("base64"),
                  },
                ],
              },
            ],
          };
          writeFileSync(path.join(inputsDir, `${requestId}.json`), JSON.stringify(payload));
          sessionPages.push({ requestId, asset_path: pkg.asset_path, page: record.page });
        }
      } finally {
        pdf.destroy();
      }
    }

    const ids = sessionPages.map((page) => page.requestId);
    if (ids.length >= PROBE_MIN_REQUESTS) {
      probeFile = path.join(targetDir, "manifests", "probe.json");
      requestFile = path.join(targetDir, "manifests", "rest.json");
      writeFileSync(path.join(manifestsDir, "probe.json"), format_manifest([ids[0]]));
      writeFileSync(path.join(manifestsDir, "rest.json"), format_manifest(ids.slice(1)));
    } else {
      requestFile = path.join(targetDir, "manifests", "all.json");
      writeFileSync(path.join(manifestsDir, "all.json"), format_manifest(ids));
    }

    writeFileSync(
      path.join(stageDir, SESSION_FILE),
      JSON.stringify({ assets, pages: sessionPages }, null, 2),
    );
  });

  return {
    directory: targetDir,
    totalPages,
    probeFile,
    requestFile,
    assets,
  };
}

/** 仅剥离模型误套在最外层的单个 `markdown`/`md` 代码围栏，不影响正文内嵌代码块。 */
function unwrap_outer_markdown_fence(text) {
  const match = /^```(?:markdown|md)[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/iu.exec(text);
  return match ? match[1].trim() : text;
}

/** 检查非代码区域（跳过围栏代码块与行内反引号）是否存在误用的 `<br>` 换行标签。 */
function has_literal_br_outside_code(markdown) {
  let inFence = false; // 位于围栏代码块内时跳过检查。
  for (const line of markdown.split(/\r?\n/u)) {
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const withoutInlineCode = line.replace(/`[^`]*`/gu, "");
    if (LITERAL_BR_PATTERN.test(withoutInlineCode)) return true;
  }
  return false;
}

/** 将模型输出的 `pdf-crop:X,Y,W,H`（兼容前导 `/`）展开为正式 `pdf-image:DIGEST/PAGE/X,Y,W,H`，仅修补 ≤1pt 整数圆整越界。 */
function expand_pdf_crops(markdown, page, asset) {
  const bounds = asset.pageBounds[page.page]; // 当前原页可见尺寸边界。
  return markdown.replace(
    /\]\(\s*\/?pdf-crop:\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/giu,
    (_match, xs, ys, ws, hs) => {
      let x = Number(xs);
      let y = Number(ys);
      let w = Number(ws);
      let h = Number(hs);
      if ([x, y, w, h].every(Number.isFinite) && bounds) {
        if (x < 0 && x >= -CROP_ROUNDING_SLACK_PT) x = 0;
        if (y < 0 && y >= -CROP_ROUNDING_SLACK_PT) y = 0;
        if (x + w > bounds.width && x + w <= bounds.width + CROP_ROUNDING_SLACK_PT)
          w = Math.floor((bounds.width - x) * 100) / 100;
        if (y + h > bounds.height && y + h <= bounds.height + CROP_ROUNDING_SLACK_PT)
          h = Math.floor((bounds.height - y) * 100) / 100;
      }
      return `](pdf-image:${asset.digest}/${page.page}/${x},${y},${w},${h})`;
    },
  );
}

/** 解析并离线校验单页批量响应；未闭合 `<why>`、非法状态头、误用 `<br>` 或 Markdown 校验失败只触发该页续跑。 */
function parse_page_response(rawText, page, asset) {
  let text = typeof rawText === "string" ? rawText : "";
  if (!text.trim()) return { ok: false, reason: "empty_response", detail: null };

  // 分离开头 `<why>...</why>` 思考块；未闭合时拒收，避免思考内容泄漏为译文。
  const openWhy = /^\s*<why>/i.exec(text);
  if (openWhy) {
    const rest = text.slice(openWhy[0].length);
    const closeWhy = /<\/why>/i.exec(rest);
    if (!closeWhy) {
      return { ok: false, reason: "unclosed_why", detail: summarize_detail(text) };
    }
    text = rest.slice(closeWhy.index + closeWhy[0].length);
  }

  // 先剥除可能包住整个输出（含 `STATUS:` 头）的单个外层 `markdown` 围栏，避免尾部残留围栏符号。
  const trimmed = unwrap_outer_markdown_fence(text.trim());
  const statusMatch = /^STATUS:\s*(PROCESSED|EXCLUDED|NO_IMAGE)\b[^\r\n]*/i.exec(trimmed);
  if (!statusMatch) {
    return { ok: false, reason: "missing_status", detail: summarize_detail(trimmed) };
  }
  const status = statusMatch[1].toUpperCase();
  if (status === "NO_IMAGE") return { ok: false, noImage: true, reason: "no_image", detail: null };

  let rest = trimmed.slice(statusMatch[0].length).replace(/^\r?\n/, "");
  let boundaryNote = null; // 模型上报的跨页衔接线索。
  const boundaryMatch = /^BOUNDARY:\s*([^\r\n]*)/i.exec(rest);
  if (boundaryMatch) {
    boundaryNote = boundaryMatch[1].trim() || null;
    rest = rest.slice(boundaryMatch[0].length).replace(/^\r?\n/, "");
  }
  const rawDst = unwrap_outer_markdown_fence(rest.replace(/^\s*\r?\n/, "").trim()); // 兼容仅正文外层套围栏。

  if (status === "EXCLUDED") {
    if (rawDst) {
      return {
        ok: false,
        reason: "excluded_non_empty",
        detail: `EXCLUDED returned ${rawDst.length} chars of body`,
      };
    }
    return { ok: true, status, dst: "", boundaryNote };
  }

  if (!rawDst) return { ok: false, reason: "empty_dst", detail: "PROCESSED returned empty dst" };
  const dst = expand_pdf_crops(rawDst, page, asset).trim();
  if (/\]\(\s*\/?pdf-crop:/iu.test(dst)) {
    return { ok: false, reason: "malformed_crop", detail: "Malformed pdf-crop coordinate syntax" };
  }
  if (has_literal_br_outside_code(dst)) {
    return {
      ok: false,
      reason: "literal_br",
      detail: "HTML <br> outside code is rendered literally in PDF Markdown",
    };
  }
  try {
    validate_dst_markdown(dst, page.page, asset);
  } catch (error) {
    return { ok: false, reason: "invalid_markdown", detail: summarize_detail(err_msg(error)) };
  }
  return { ok: true, status, dst, boundaryNote };
}

/** 按结果索引读取单页响应；坏结果只影响本页，保留排查摘要。 */
function read_page_result(page, item, indexDir, asset) {
  if (!item.result_file) return { ok: false, reason: item.status ?? "unfinished", detail: null };
  let payload;
  try {
    payload = JSON.parse(readFileSync(path.resolve(indexDir, item.result_file), "utf8"));
  } catch (error) {
    return { ok: false, reason: "unreadable_result", detail: summarize_detail(err_msg(error)) };
  }
  if (item.status !== "succeeded") {
    return {
      ok: false,
      reason: item.status,
      detail: summarize_detail(payload?.error?.message ?? payload?.error),
    };
  }
  return parse_page_response(payload?.response?.text, page, asset);
}

/** 扫描同一资产相邻非空译稿原页的跨页断句线索，交主代理提交前一次性纯文本缝合。 */
function detect_cross_page_breaks(assets, itemByKey, updatesById) {
  const breaks = []; // 疑似未闭合跨页断句清单。
  for (const [assetPath, asset] of Object.entries(assets)) {
    /** 合并工程原快照与本轮待提交译文，读取原页生效中的非空译稿。 */
    const effective = (pageNum) => {
      const item = itemByKey.get(`${assetPath}\0${pageNum - 1}`);
      if (!item) return null;
      const patch = updatesById.get(item.item_id);
      const status = patch?.status ?? item.status;
      const dst = patch?.dst !== undefined ? patch.dst : item.dst;
      if (status !== "PROCESSED" || typeof dst !== "string" || !dst.trim()) return null;
      return { page: pageNum, item_id: item.item_id, dst };
    };
    for (let p = 1; p < asset.totalPages; p++) {
      const cur = effective(p);
      const nxt = effective(p + 1);
      if (!cur || !nxt) continue;
      const curLines = cur.dst
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
      const nxtLines = nxt.dst
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
      if (!curLines.length || !nxtLines.length) continue;
      const lastLine = curLines.at(-1);
      const firstLine = nxtLines[0];
      if (BLOCK_START_PATTERN.test(firstLine) || BLOCK_END_PATTERN.test(lastLine)) continue;
      const lastChar = [...lastLine].at(-1);
      const unclosedEnd = lastChar !== undefined && !SENTENCE_END_CHARS.has(lastChar);
      const contStart = CONTINUATION_START_PATTERN.test(firstLine);
      if (unclosedEnd || contStart) {
        breaks.push({
          asset_path: assetPath,
          prevPage: cur.page,
          nextPage: nxt.page,
          prevTail: lastLine.slice(-24),
          nextHead: firstLine.slice(0, 24),
        });
      }
    }
  }
  return breaks;
}

/**
 * 汇总一次或多次 `batch_llm_request` 结果索引（探针 + 余量 + 续跑），按页严格校验并自动产出失败页续跑清单。
 * 绑定最新 `items` 快照的 `fp` 直接输出可提交的 `itemUpdates`、跨页衔接提示与断句线索。
 */
export function collectTranslate(sessionDir, resultFiles, items) {
  const dir = path.resolve(sessionDir); // 批量识译会话目录。
  const sessionPath = path.join(dir, SESSION_FILE);
  if (!existsSync(sessionPath)) throw new Error(`Missing translate session: ${sessionPath}`);
  const session = JSON.parse(readFileSync(sessionPath, "utf8"));
  const { assets, pages } = session;

  const files = typeof resultFiles === "string" ? [resultFiles] : resultFiles; // 归一化后的结果索引路径列表。
  if (!Array.isArray(files)) throw new Error("Expected result file path or array of paths.");

  const itemByKey = index_project_items(items, new Set(Object.keys(assets))); // 最新工程条目索引，用于绑定 `fp`。
  const pageById = new Map(pages.map((page) => [page.requestId, page])); // `requestId -> 页映射`。
  const states = new Map(); // `requestId -> 校验状态`，已校验通过的页面不再被旧失败覆盖。

  for (const file of files) {
    const indexPath = path.resolve(file);
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    const indexDir = path.dirname(indexPath);
    if (!Array.isArray(index?.requests))
      throw new Error(`Invalid batch_llm_request result index: ${indexPath}`);
    for (const item of index.requests) {
      const page = pageById.get(item?.id);
      if (!page || states.get(item.id)?.ok) continue;
      states.set(item.id, read_page_result(page, item, indexDir, assets[page.asset_path]));
    }
  }

  const noImage = [...states.values()].some((state) => state.noImage); // 任一页声明拒图即中止整批。
  // 仅检查探针时其余页尚未发出，不将其写入续跑清单，也不跑全书断句扫描。
  const probeOnly =
    pages.length >= PROBE_MIN_REQUESTS && states.size === 1 && states.has(pages[0].requestId);

  const failedPages = []; // 本轮未通过校验的失败页明细，用于生成续跑清单或兜底补齐。
  const updatesById = new Map(); // `item_id -> 可提交的 items.updates 载荷`。
  const boundaryNotes = []; // 模型主动上报的跨页断句/跨页表提示列表。
  let succeededPages = 0; // 通过校验的页面总数。
  let processedPages = 0; // 判为输出译稿（`PROCESSED`）的页面数。
  let excludedPages = 0; // 判为保留原页（`EXCLUDED`）的页面数。

  for (const page of pages) {
    const state = states.get(page.requestId);
    if (probeOnly && !state) continue;
    const item = itemByKey.get(`${page.asset_path}\0${page.page - 1}`);
    const sourcePdf = assets[page.asset_path]?.source_pdf ?? null;
    if (!state?.ok) {
      failedPages.push({
        requestId: page.requestId,
        asset_path: page.asset_path,
        source_pdf: sourcePdf,
        page: page.page,
        item_id: item?.item_id ?? null,
        reason: state?.reason ?? "missing_result",
        detail: state?.detail ?? null,
      });
      continue;
    }
    if (!item) {
      failedPages.push({
        requestId: page.requestId,
        asset_path: page.asset_path,
        source_pdf: sourcePdf,
        page: page.page,
        item_id: null,
        reason: "unbound_item",
        detail: `No project item matched ${page.asset_path} row ${page.page - 1}`,
      });
      continue;
    }
    succeededPages++;
    if (state.status === "PROCESSED") {
      processedPages++;
      updatesById.set(item.item_id, {
        item_id: item.item_id,
        fp: item.fp,
        status: "PROCESSED",
        dst: state.dst,
      });
    } else {
      excludedPages++;
      updatesById.set(item.item_id, {
        item_id: item.item_id,
        fp: item.fp,
        status: "EXCLUDED",
      });
    }
    if (state.boundaryNote) {
      boundaryNotes.push({
        asset_path: page.asset_path,
        page: page.page,
        note: state.boundaryNote,
      });
    }
  }

  let retryFile = null; // 失败页自动续跑清单路径。
  if (!noImage && failedPages.length > 0) {
    retryFile = path.join(dir, "manifests", `retry-${randomUUID()}.json`);
    writeFileSync(retryFile, format_manifest(failedPages.map((page) => page.requestId)));
  }

  const crossPageBreaks = probeOnly ? [] : detect_cross_page_breaks(assets, itemByKey, updatesById);

  return {
    complete: succeededPages === pages.length,
    noImage,
    stats: {
      totalPages: pages.length,
      succeededPages,
      failedPages: failedPages.length,
      processedPages,
      excludedPages,
      boundaryNotes: boundaryNotes.length,
      crossPageBreaks: crossPageBreaks.length,
    },
    retryFile,
    failedPages,
    itemUpdates: [...updatesById.values()],
    boundaryNotes,
    crossPageBreaks,
  };
}
