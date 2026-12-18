"""CG 漫画与游戏 UI 的 0 Token 确定性硬门禁与去字底图残字 OCR 复扫。"""

import json
import re
from pathlib import Path

import codec
import numpy as np
from triage import OCR_DEFAULT_MAX_EDGE, _run_ocr_on_bgr

KANA_RE = re.compile(r"[\u3040-\u309f\u30a0-\u30ff]")  # 日文平假名与片假名码段。
BRACKET_PAIRS = (("「", "」"), ("『", "』"), ("（", "）"), ("【", "】"), ("《", "》"))  # 整页成对校验的全角括号。
LOSSY_FORMATS = frozenset(("JPEG", "JPG", "WEBP", "AVIF"))  # 重编码存在轻微量化误差的有损格式。
VALID_DELIVERY_MODES = frozenset(("full", "changed-only"))  # 交付目录文件覆盖口径。

OVERLAP_TOLERANCE = 2  # 判定相邻文字渲染框实质重叠的最小交集像素边长。
RESIDUAL_MATCH_PAD = 8  # 已擦区域关联残字检出的外扩邻域半径（像素）。
DEFAULT_MIN_FONT_WARN = 10.0  # 触发字号过小告警的默认像素字号阈值。
ALPHA_VISIBLE_THRESHOLD = 127  # 统计透明素材可见像素面积的 alpha 分界值。
ALPHA_SHIFT_MIN_PIXELS = 80  # 触发透明面积比异动检查的最少原图可见像素数。
ALPHA_SHIFT_MIN_RATIO, ALPHA_SHIFT_MAX_RATIO = 0.25, 3.5  # 译后可见透明面积相对原图的正常波动范围。
LOSSY_PROTECTED_MAX_MAE = 2.5  # 有损格式保护区允许的最大平均绝对像素偏差。
LOSSY_PROTECTED_MAX_P99 = 16.0  # 有损格式保护区允许的第 99 分位偏差（拦截局部笔画误擦）。
LOSSY_PROTECTED_MAX_ABS = 36.0  # 有损格式保护区允许的单像素 4:2:0 色度重编码振铃上限。


def _boxes_overlap(a, b, *, tol=OVERLAP_TOLERANCE):
    """判断两个 `[x, y, w, h]` 矩形在两个方向上的交集是否均超过容差像素。"""
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    ix0, iy0 = max(ax, bx), max(ay, by)
    ix1, iy1 = min(ax + aw, bx + bw), min(ay + ah, by + bh)
    return (ix1 - ix0) > tol and (iy1 - iy0) > tol


def audit_residual(args, runtime):
    """对去字底图重跑 `PP-OCRv6-Manga`（自适应反差底），拦截漏擦残字与列尾残破折号。"""
    pages = args["pages"]
    max_edge = int(args.get("maxEdge", OCR_DEFAULT_MAX_EDGE))
    findings = []

    try:
        for page in pages:
            clean_path = Path(page["clean"])
            erased_boxes = page.get("erasedBoxes") or []
            bgr = codec.contrast_matte_bgr(codec.load_rgba(clean_path))
            hits = _run_ocr_on_bgr(bgr, runtime, max_edge=max_edge)
            residual = []
            for hit in hits:
                pts = np.asarray(hit["box"], np.float32)
                hb = [
                    int(round(pts[:, 0].min())),
                    int(round(pts[:, 1].min())),
                    max(1, int(round(pts[:, 0].max() - pts[:, 0].min()))),
                    max(1, int(round(pts[:, 1].max() - pts[:, 1].min()))),
                ]
                if erased_boxes:  # 仅拦截落入已擦区域邻域的检出，避免将保留拟声词误报为残字。
                    pad = RESIDUAL_MATCH_PAD
                    matched = any(
                        _boxes_overlap(
                            hb, [eb[0] - pad, eb[1] - pad, eb[2] + pad * 2, eb[3] + pad * 2], tol=0
                        )
                        for eb in erased_boxes
                    )
                    if not matched:
                        continue
                residual.append({"box": hb, "text": hit["text"], "score": round(hit["score"], 4)})
            if residual:
                findings.append(
                    {
                        "relativePath": codec.safe_relative_path(page["relativePath"]),
                        "residuals": residual,
                    }
                )
    finally:
        if runtime is not None:
            runtime.finish_scan()

    return {
        "passed": len(findings) == 0,
        "pagesChecked": len(pages),
        "pagesWithResidual": len(findings),
        "findings": findings,
    }


def _mode_compatible(expected_mode, actual_mode, fmt, rel, palette_upgraded_set):
    """核对输出图像通道模式：禁止 `RGBA -> RGB` 等静默降级，仅豁免已登记的调色板超色升级。"""
    if actual_mode == expected_mode:
        return True
    if fmt == "PNG" and expected_mode == "P" and rel in palette_upgraded_set:
        return actual_mode in ("RGB", "RGBA")
    if fmt == "GIF" and expected_mode in ("P", "L") and actual_mode == "P":
        return True
    return False


def _audit_output_files(
    files,
    output_dir,
    *,
    delivery_mode,
    jpeg_sub_mode,
    isolated_set,
    expected_subset,
    palette_upgraded_set,
    protected_map,
    issues,
    warnings,
):
    """逐文件核验原稿只读、格式/通道模式/元数据/透明契约、重复一致与保护区像素锁。"""
    expected_rels = set()
    out_sha_by_id = {}
    checked_count = 0

    for entry in files:
        rel = codec.safe_relative_path(entry["relativePath"])
        orig_path = Path(entry["path"])
        out_path = output_dir / rel

        if not orig_path.exists() or codec.sha256_file(orig_path) != entry["sha256"]:
            issues["sourceModified"].append(rel)
            continue

        # 隔离文件不加入 expected_rels，若误落入 output_dir 将由下方目录遍历唯一捕获为 unexpectedOutput。
        if rel in isolated_set:
            continue

        if delivery_mode == "changed-only":
            if expected_subset is not None:
                if rel not in expected_subset:
                    continue
            elif not out_path.exists():
                continue

        expected_rels.add(rel)
        if not out_path.exists():
            issues["missingOutput"].append(rel)
            continue

        checked_count += 1
        out_sha = codec.sha256_file(out_path)
        out_sha_by_id[entry["id"]] = out_sha
        dup_of = entry.get("duplicateOf")
        if dup_of is not None and dup_of in out_sha_by_id and out_sha_by_id[dup_of] != out_sha:
            issues["duplicateMismatch"].append({"relativePath": rel, "reason": "content_differs"})
        elif dup_of is not None and delivery_mode == "full" and dup_of not in out_sha_by_id:
            issues["duplicateMismatch"].append({"relativePath": rel, "reason": "primary_missing"})

        try:
            out_rgba, meta = codec.decode_image_with_meta(out_path)
        except Exception as err:
            issues["decodeError"].append({"relativePath": rel, "error": str(err)})
            continue

        oh, ow = out_rgba.shape[:2]
        if (ow, oh) != (entry["width"], entry["height"]) or meta["frames"] != entry["frames"]:
            issues["geometryMismatch"].append(
                {
                    "relativePath": rel,
                    "expected": [entry["width"], entry["height"], entry["frames"]],
                    "actual": [ow, oh, meta["frames"]],
                }
            )
        if meta["format"] != entry["format"]:
            issues["formatMismatch"].append(
                {"relativePath": rel, "expected": entry["format"], "actual": meta["format"]}
            )
        if not _mode_compatible(
            entry["mode"], meta["mode"], entry["format"], rel, palette_upgraded_set
        ):
            issues["modeMismatch"].append(
                {"relativePath": rel, "expected": entry["mode"], "actual": meta["mode"]}
            )

        out_alpha_min = int(out_rgba[:, :, 3].min())
        if not entry["hasTransparency"] and out_alpha_min < 255:
            issues["alphaViolation"].append({"relativePath": rel, "minAlpha": out_alpha_min})
        if entry["hasTransparency"] and out_alpha_min == 255:
            issues["transparencyLost"].append({"relativePath": rel})

        orig_rgba = None
        if entry["hasTransparency"] and out_sha != entry["sha256"]:
            orig_rgba = codec.load_rgba(orig_path)
            orig_vis = int(np.count_nonzero(orig_rgba[:, :, 3] > ALPHA_VISIBLE_THRESHOLD))
            out_vis = int(np.count_nonzero(out_rgba[:, :, 3] > ALPHA_VISIBLE_THRESHOLD))
            if orig_vis >= ALPHA_SHIFT_MIN_PIXELS:
                ratio = out_vis / orig_vis
                if ratio < ALPHA_SHIFT_MIN_RATIO or ratio > ALPHA_SHIFT_MAX_RATIO:
                    warnings["alphaAreaShift"].append(
                        {"relativePath": rel, "ratio": round(ratio, 3)}
                    )

        if entry["format"] == "PNG" and entry.get("pngChunks"):
            orig_chunks = dict(codec.read_png_display_chunks(orig_path))
            out_chunks = dict(codec.read_png_display_chunks(out_path))
            bad_chunks = [
                name for name, payload in orig_chunks.items() if out_chunks.get(name) != payload
            ]
            if bad_chunks:
                issues["chunkMismatch"].append({"relativePath": rel, "mismatch": bad_chunks})

        if entry["format"] == "JPEG" and "jpegSubsampling" in entry:
            expected_sub = (
                0
                if (jpeg_sub_mode == "4:4:4" and out_sha != entry["sha256"])
                else entry["jpegSubsampling"]
            )
            if meta["subsampling"] != expected_sub:
                issues["subsamplingMismatch"].append(
                    {"relativePath": rel, "expected": expected_sub, "actual": meta["subsampling"]}
                )

        if entry["format"] == "GIF":
            gif_expected = entry.get("gif") or {}
            if not set(np.unique(out_rgba[:, :, 3]).tolist()).issubset({0, 255}):
                issues["gifViolation"].append({"relativePath": rel, "reason": "non_binary_alpha"})
            exp_dur, exp_loop = gif_expected.get("duration"), gif_expected.get("loop")
            if (exp_dur is not None and exp_dur != meta["gifDuration"]) or (
                exp_loop is not None and exp_loop != meta["gifLoop"]
            ):
                issues["gifViolation"].append({"relativePath": rel, "reason": "meta_mismatch"})

        protected_boxes = protected_map.get(rel) or []
        if protected_boxes:
            if orig_rgba is None:
                orig_rgba = codec.load_rgba(orig_path)
            ph, pw = orig_rgba.shape[:2]
            for box in protected_boxes:
                x, y, bw, bh = [int(v) for v in box]
                if x < 0 or y < 0 or bw <= 0 or bh <= 0 or x + bw > pw or y + bh > ph:
                    issues["protectedChanged"].append(
                        {"relativePath": rel, "box": box, "reason": "invalid_box"}
                    )
                    continue
                patch_orig = orig_rgba[y : y + bh, x : x + bw]
                patch_out = out_rgba[y : y + bh, x : x + bw]
                if entry["format"] in LOSSY_FORMATS:
                    diff = np.abs(patch_orig.astype(np.float32) - patch_out.astype(np.float32))
                    p99 = float(np.percentile(diff, 99))
                    if (
                        float(diff.mean()) > LOSSY_PROTECTED_MAX_MAE
                        or p99 > LOSSY_PROTECTED_MAX_P99
                        or float(diff.max()) > LOSSY_PROTECTED_MAX_ABS
                    ):
                        issues["protectedChanged"].append(
                            {
                                "relativePath": rel,
                                "box": box,
                                "mae": round(float(diff.mean()), 3),
                                "p99": round(p99, 1),
                                "maxAbs": round(float(diff.max()), 1),
                            }
                        )
                elif not np.array_equal(patch_orig, patch_out):
                    issues["protectedChanged"].append({"relativePath": rel, "box": box})

    if output_dir.exists():
        for actual in output_dir.rglob("*"):
            if actual.is_file():
                rel = str(actual.relative_to(output_dir)).replace("\\", "/")
                if rel not in expected_rels:
                    issues["unexpectedOutput"].append(rel)

    return expected_rels, checked_count


def _audit_layout(layout_path, *, check_kana, min_font_warn, issues, warnings):
    """核验 `layout.json` 中的画布越界、邻框重叠、小字号告警、残余假名与整页括号配对。"""
    if not layout_path.exists():
        issues["missingLayout"].append(str(layout_path))
        return
    layout_data = json.loads(layout_path.read_text(encoding="utf-8"))
    for page in layout_data.get("pages") or ():
        rel = page["relativePath"]
        rendered_boxes = []
        page_texts = []
        for item in page.get("items") or ():
            rid = item.get("regionId", "")
            text = item.get("text", "")
            page_texts.append(text)
            if item.get("clipped"):
                issues["layoutEdge"].append(
                    {"relativePath": rel, "regionId": rid, "box": item.get("renderedBox")}
                )
            if check_kana and KANA_RE.search(text):
                issues["residualSourceChars"].append(
                    {"relativePath": rel, "regionId": rid, "text": text}
                )
            if float(item.get("fontSize", 99)) < min_font_warn:
                warnings["smallFont"].append(
                    {"relativePath": rel, "regionId": rid, "fontSize": item.get("fontSize")}
                )
            rb = item.get("renderedBox")
            if rb:
                for prev_rid, prev_box in rendered_boxes:
                    if _boxes_overlap(prev_box, rb):
                        issues["layoutOverlap"].append(
                            {"relativePath": rel, "a": prev_rid, "b": rid}
                        )
                rendered_boxes.append((rid, rb))

        joined_page = "".join(page_texts)
        for left_b, right_b in BRACKET_PAIRS:
            if joined_page.count(left_b) != joined_page.count(right_b):
                issues["unbalancedBrackets"].append(
                    {"relativePath": rel, "pair": left_b + right_b}
                )


def _audit_compares(compare_files, expected_rels, issues):
    """核验双语对比图文件均存在且完整覆盖本次交付集合。"""
    covered = set()
    for cf in compare_files:
        cpath = Path(cf["comparePath"])
        if not cpath.exists():
            issues["compareMissing"].append(str(cpath))
        for item_rel in cf.get("items") or ():
            covered.add(codec.safe_relative_path(item_rel))
    for rel in sorted(expected_rels - covered):
        issues["compareMissing"].append(f"uncovered:{rel}")


def audit_delivery(args, _runtime=None):
    """0 Token 全量成品硬门禁：原稿只读、集合口径、格式/模式/chunk/GIF/Alpha、保护区锁与排版审计。

    注意：本门禁核验对比图文件存在与路径覆盖，不替代前置 `makeCropSheet` 成对核对表防逻辑错行。
    """
    index_data = json.loads(Path(args["indexPath"]).read_text(encoding="utf-8"))
    output_dir = Path(args["outputDir"])
    layout_path = Path(args["layoutPath"]) if args.get("layoutPath") else None
    delivery_mode = args.get("deliveryMode", "full")
    if delivery_mode not in VALID_DELIVERY_MODES:
        raise ValueError(f"Unsupported deliveryMode: {delivery_mode}")
    jpeg_sub_mode = args.get("jpegSubsampling", "preserve")
    if jpeg_sub_mode not in codec.VALID_JPEG_SUBSAMPLING:
        raise ValueError(f"Unsupported jpegSubsampling: {jpeg_sub_mode}")

    isolated_set = {codec.safe_relative_path(p) for p in (args.get("isolatedPaths") or ())}
    expected_subset = (
        {codec.safe_relative_path(p) for p in args["expectedPaths"]}
        if args.get("expectedPaths") is not None
        else None
    )
    palette_upgraded_set = {
        codec.safe_relative_path(p) for p in (args.get("paletteUpgraded") or ())
    }
    protected_map = {
        codec.safe_relative_path(k): v for k, v in (args.get("protectedByPath") or {}).items()
    }

    issues = {
        "sourceModified": [],
        "missingOutput": [],
        "unexpectedOutput": [],
        "missingLayout": [],
        "decodeError": [],
        "geometryMismatch": [],
        "formatMismatch": [],
        "modeMismatch": [],
        "alphaViolation": [],
        "transparencyLost": [],
        "chunkMismatch": [],
        "subsamplingMismatch": [],
        "gifViolation": [],
        "duplicateMismatch": [],
        "protectedChanged": [],
        "layoutEdge": [],
        "layoutOverlap": [],
        "residualSourceChars": [],
        "unbalancedBrackets": [],
        "compareMissing": [],
    }
    warnings = {"alphaAreaShift": [], "smallFont": []}

    expected_rels, checked_count = _audit_output_files(
        index_data["files"],
        output_dir,
        delivery_mode=delivery_mode,
        jpeg_sub_mode=jpeg_sub_mode,
        isolated_set=isolated_set,
        expected_subset=expected_subset,
        palette_upgraded_set=palette_upgraded_set,
        protected_map=protected_map,
        issues=issues,
        warnings=warnings,
    )
    if layout_path is not None:
        _audit_layout(
            layout_path,
            check_kana=bool(args.get("checkResidualKana", False)),
            min_font_warn=float(args.get("minFontWarn", DEFAULT_MIN_FONT_WARN)),
            issues=issues,
            warnings=warnings,
        )
    if args.get("compareFiles") is not None:
        _audit_compares(args["compareFiles"], expected_rels, issues)

    hard_fail_count = sum(len(v) for v in issues.values())
    return {
        "passed": hard_fail_count == 0,
        "deliveryMode": delivery_mode,
        "checkedFiles": checked_count,
        "hardFailCount": hard_fail_count,
        "issues": {k: v for k, v in issues.items() if v},
        "warnings": {k: v for k, v in warnings.items() if v},
    }
