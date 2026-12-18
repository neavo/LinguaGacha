"""轻量盘点分型、CG 列聚类与双取色、局部放大/防错位核对拼图与智能拼接对比图。"""

import json
import math
from collections import Counter, defaultdict
from pathlib import Path

import codec
import cv2
import fill
import numpy as np
import ocr
from PIL import Image, ImageDraw, ImageFont

# 画布视觉配色常量。
HEADER_BG, TILE_BG, CANVAS_BG = (24, 26, 32), (32, 35, 42), (18, 20, 26)  # 拼图页眉、格底与画布背景 RGB。
LABEL_TEXT_COLOR, SUB_TEXT_COLOR = (235, 238, 245), (140, 225, 175)  # 拼图主标题与译图副标题文字 RGB。
GRID_LINE_COLOR, GRID_TEXT_COLOR = (255, 220, 60), (255, 240, 120)  # 坐标网格线与刻度数字 RGB。
PANEL_DIVIDER_GRAY, PANEL_DIVIDER_WIDTH = 90, 4  # 双面板并排局部核对图的中缝颜色与像素宽度。

# 盘点抽样、OCR 列聚类与对比图布局常量。
CONTACT_DEFAULT_TILES = 12  # 分型代表拼图默认抽样张数。
CONTACT_MAX_COLS = 4  # 代表拼图最大列数。
CONTACT_TILE_W, CONTACT_TILE_H = 360, 270  # 代表拼图单格缩略区宽高（像素）。
CONTACT_WEBP_QUALITY = 88  # 代表拼图导出 WebP 质量。
PIXEL_NEAREST_MAX_EDGE = 160  # 小尺寸素材放大时启用最近邻插值保持锐利像素边的上限。
CLUSTER_DIRECTION_VOTE_RATIO = 1.2  # 判定页面主排版方向的长短边投票阈值。
CLUSTER_VERTICAL_ASPECT = 1.15  # 单行归入竖排的高宽比门槛。
CLUSTER_SQUARE_MIN_ASPECT = 0.75  # 竖排主导页中短文本近方框归入竖排的最小高宽比。
CLUSTER_COL_GAP, CLUSTER_ROW_GAP = 18, 14  # 竖列中心 x 与横行中心 y 聚类的基础像素容差。
CLUSTER_MINOR_AXIS_RATIO = 0.55  # 次轴聚类容差随平均字宽或行高放大的比例。
CLUSTER_MAJOR_MIN_GAP, CLUSTER_MAJOR_SPAN_FACTOR = 96.0, 3.0  # 同列/同行沿主轴合并的最大像素间隙。
OCR_DEFAULT_MAX_EDGE = 1280  # 批量 OCR 默认检测长边像素预算。
OCR_LOW_SCORE_DEFAULT = 0.78  # 标记低置信度待复核文本区域的默认识别分数下限。
OCR_PALETTE_TOP_K, OCR_PALETTE_RETURN_K = 20, 12  # 落盘与摘要返回的高频字色数量。
CROP_DEFAULT_MAX_COLS = 3  # 局部核对拼图默认最大列数。
CROP_AUTO_ZOOM_EDGE = 180  # 未显式指定倍率时自动 2× 放大的裁切长边上限。
CROP_SMALL_GRID_STEP, CROP_LARGE_GRID_STEP = 16, 50  # 小控件与大图的默认像素网格刻度步长。
SMALL_COMPARE_EDGE = 560  # 长边不超过该像素值的素材在对比图中默认同尺寸多拼一。
COMPARE_DEFAULT_MAX_PER_SHEET = 8  # 小图多拼一对比图单张默认最大行数。
COMPARE_DEFAULT_MAX_SIDE_EDGE = 1600  # 大图单页对比图单侧长边缩放上限，防视觉模型重压缩发糊。
COMPARE_JPEG_QUALITY = 92  # 大图单页对比图导出 JPEG 质量。

UI_FONT_CANDIDATES = (
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "C:/Windows/Fonts/arial.ttf",
    "/System/Library/Fonts/PingFang.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
)  # 拼图页眉与核对表标签的跨平台无衬线字体候选。


def _ui_font(size, extra_dirs=None):
    """加载拼图标签用无衬线字体，优先命中项目随附字体，全部缺失时回退 Pillow 默认字体。"""
    for raw_dir in extra_dirs or ():
        cand = Path(raw_dir) / "LGBaseFont-Regular.ttf"
        if cand.is_file():
            try:
                return ImageFont.truetype(str(cand), size)
            except OSError:
                break
    for path in UI_FONT_CANDIDATES:
        if Path(path).is_file():
            try:
                return ImageFont.truetype(path, size)
            except OSError:  # 损坏或无权限的系统字体文件直接跳过尝试下一候选。
                continue
    return ImageFont.load_default()


def _truncate(text, limit=34):
    """超长路径或标签保留尾部关键文件名，前缀以省略号折叠。"""
    return text if len(text) <= limit else f"...{text[-(limit - 3):]}"


def _build_contact_sheet(
    entries,
    output_path,
    *,
    max_tiles=CONTACT_DEFAULT_TILES,
    tile_w=CONTACT_TILE_W,
    tile_h=CONTACT_TILE_H,
    font_dirs=None,
):
    """按顶层子目录与分辨率分桶轮转抽样，拼装 1 张代表性总览拼图。"""
    if not entries:
        return None
    buckets = defaultdict(list)
    for item in entries:
        rel = item["relativePath"]
        top_dir = rel.split("/")[0] if "/" in rel else ""
        buckets[(top_dir, f"{item['width']}x{item['height']}")].append(item)

    # 按桶规模降序轮转各桶取样，确保每个主要子目录与尺寸规格均有代表入选。
    picked = []
    keys = sorted(buckets.keys(), key=lambda k: (-len(buckets[k]), k))
    round_idx = 0
    target_count = min(max_tiles, len(entries))
    while len(picked) < target_count:
        progressed = False
        for key in keys:
            group = buckets[key]
            if round_idx < len(group):
                picked.append(group[round_idx])
                progressed = True
                if len(picked) >= target_count:
                    break
        if not progressed:
            break
        round_idx += 1

    cols = min(CONTACT_MAX_COLS, max(1, math.ceil(math.sqrt(len(picked)))))
    rows = math.ceil(len(picked) / cols)
    pad, head = 12, 34  # 格间外边距与顶部标签栏像素高度。
    canvas = Image.new(
        "RGB",
        (cols * tile_w + (cols + 1) * pad, rows * (tile_h + head) + (rows + 1) * pad),
        CANVAS_BG,
    )
    draw = ImageDraw.Draw(canvas)
    font = _ui_font(14, font_dirs)

    for idx, item in enumerate(picked):
        r, c = divmod(idx, cols)
        x0 = pad + c * (tile_w + pad)
        y0 = pad + r * (tile_h + head + pad)
        draw.rectangle([x0, y0, x0 + tile_w, y0 + head], fill=HEADER_BG)
        label = f"#{item['id']} {_truncate(item['relativePath'], 28)} ({item['width']}x{item['height']})"
        draw.text((x0 + 6, y0 + 8), label, fill=LABEL_TEXT_COLOR, font=font)

        vis = codec.composite_on_checker(codec.load_rgba(item["path"], to_srgb=True))
        ih, iw = vis.shape[:2]
        scale = min(tile_w / iw, tile_h / ih, 2.0)
        nw, nh = max(1, round(iw * scale)), max(1, round(ih * scale))
        interp = (
            cv2.INTER_NEAREST
            if scale > 1.0 and max(iw, ih) <= PIXEL_NEAREST_MAX_EDGE
            else cv2.INTER_AREA
        )
        thumb = cv2.resize(vis, (nw, nh), interpolation=interp)
        draw.rectangle([x0, y0 + head, x0 + tile_w, y0 + head + tile_h], fill=TILE_BG)
        canvas.paste(
            Image.fromarray(thumb),
            (x0 + (tile_w - nw) // 2, y0 + head + (tile_h - nh) // 2),
        )

    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out, format="WEBP", quality=CONTACT_WEBP_QUALITY)
    return str(out)


def triage_sources(args, _runtime=None):
    """纯 CPU 盘点输入图片元数据、SHA-256 重复指针、唯一字节总大小与分桶统计，并按需生成代表拼图。"""
    sources = args["sources"]
    out_dir = Path(args["outputDir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    make_sheet = bool(args.get("contactSheet", True))
    font_dirs = args.get("fontDirs") or []

    entries = []
    skipped_unsupported = []
    animated_files = []
    seen_sha = {}  # 首个唯一文件的 SHA-256 -> 1 基条目 id 映射。
    fmt_counter, size_counter, mode_counter, dir_counter = (
        Counter(),
        Counter(),
        Counter(),
        Counter(),
    )
    transparent_count = small_count = 0
    unique_bytes = total_bytes = 0

    for src in sources:
        src_path = Path(src["path"])
        rel = codec.safe_relative_path(src["relativePath"])
        if src_path.suffix.lower() not in codec.SUPPORTED_EXTENSIONS:
            skipped_unsupported.append(rel)
            continue

        idx = len(entries) + 1
        file_bytes = src_path.stat().st_size
        total_bytes += file_bytes
        digest = codec.sha256_file(src_path)
        dup_of = seen_sha.get(digest)
        if dup_of is None:
            seen_sha[digest] = idx
            unique_bytes += file_bytes

        with Image.open(src_path) as im:
            fmt = (im.format or src_path.suffix.lstrip(".")).upper()
            mode = im.mode
            frames = int(getattr(im, "n_frames", 1))
            subsampling = codec.jpeg_subsampling(im)
            width, height = codec.oriented_size(im)
            if im.has_transparency_data:
                im.load()
                has_alpha = im.convert("RGBA").getchannel("A").getextrema()[0] < 255
            else:
                has_alpha = False
            png_chunks = (
                [name for name, _ in codec.read_png_display_chunks(src_path)]
                if fmt == "PNG"
                else []
            )
            gif_info = (
                {
                    "loop": im.info.get("loop"),
                    "duration": im.info.get("duration"),
                    "transparency": "transparency" in im.info,
                }
                if fmt == "GIF"
                else None
            )

        if frames > 1:
            animated_files.append({"relativePath": rel, "frames": frames})
        fmt_counter[fmt] += 1
        size_counter[f"{width}x{height}"] += 1
        mode_counter[mode] += 1
        dir_counter[rel.split("/")[0] if "/" in rel else "."] += 1
        transparent_count += int(has_alpha)
        small_count += int(max(width, height) <= SMALL_COMPARE_EDGE)

        entries.append(
            {
                "id": idx,
                "path": str(src_path),
                "relativePath": rel,
                "bytes": file_bytes,
                "sha256": digest,
                "duplicateOf": dup_of,
                "format": fmt,
                "mode": mode,
                "width": width,
                "height": height,
                "frames": frames,
                "hasTransparency": has_alpha,
                **({"jpegSubsampling": subsampling} if subsampling is not None else {}),
                **({"pngChunks": png_chunks} if png_chunks else {}),
                **({"gif": gif_info} if gif_info else {}),
            }
        )

    total = len(entries)
    unique_count = len(seen_sha)
    summary = {
        "total": total,
        "unique": unique_count,
        "duplicates": total - unique_count,
        "totalBytes": total_bytes,
        "uniqueBytes": unique_bytes,
        "formats": dict(fmt_counter),
        "modes": dict(mode_counter),
        "topDirectories": dict(dir_counter.most_common(12)),
        "topSizes": [{"size": s, "count": c} for s, c in size_counter.most_common(8)],
        "transparentCount": transparent_count,
        "smallCount": small_count,
        "skippedUnsupported": skipped_unsupported,
        "animatedFiles": animated_files,
    }

    sheet_path = (
        _build_contact_sheet(
            [e for e in entries if e["duplicateOf"] is None],
            out_dir / "triage-sheet.webp",
            max_tiles=int(args.get("maxTiles", CONTACT_DEFAULT_TILES)),
            font_dirs=font_dirs,
        )
        if make_sheet and entries
        else None
    )

    index_path = out_dir / "index.json"
    payload = {"summary": summary, "contactSheet": sheet_path, "files": entries}
    index_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"indexPath": str(index_path), "contactSheet": sheet_path, "summary": summary}


def _box_rect(poly):
    """将四点或多点坐标换算为整数外接矩形 `[x, y, width, height]`。"""
    pts = np.asarray(poly, np.float32)
    x0, y0 = float(pts[:, 0].min()), float(pts[:, 1].min())
    x1, y1 = float(pts[:, 0].max()), float(pts[:, 1].max())
    return [int(round(x0)), int(round(y0)), max(1, int(round(x1 - x0))), max(1, int(round(y1 - y0)))]


def _group_axis(items, *, direction, minor_gap):
    """沿单轴方向将共线且间距合理的 OCR 碎片合并为完整竖列或横行。"""
    is_vert = direction == "vertical-rl"
    center_key = "cx" if is_vert else "cy"  # 次轴对齐中心键（竖排对齐 x，横排对齐 y）。
    minor_dim = 2 if is_vert else 3  # 次轴尺寸下标（竖排取宽，横排取高）。
    major_pos, major_dim = (1, 3) if is_vert else (0, 2)  # 主轴起点与跨度下标。

    ordered = sorted(
        items,
        key=(lambda m: (-m["cx"], m["box"][1])) if is_vert else (lambda m: (m["cy"], m["box"][0])),
    )
    groups = []
    for item in ordered:
        placed = False
        i0 = item["box"][major_pos]
        i1 = i0 + item["box"][major_dim]
        for grp in groups:
            members = grp["items"]
            avg_center = sum(m[center_key] for m in members) / len(members)
            avg_span = sum(m["box"][minor_dim] for m in members) / len(members)
            if abs(item[center_key] - avg_center) > max(minor_gap, avg_span * CLUSTER_MINOR_AXIS_RATIO):
                continue
            g0 = min(m["box"][major_pos] for m in members)
            g1 = max(m["box"][major_pos] + m["box"][major_dim] for m in members)
            if max(0, max(g0 - i1, i0 - g1)) <= max(
                CLUSTER_MAJOR_MIN_GAP, avg_span * CLUSTER_MAJOR_SPAN_FACTOR
            ):
                members.append(item)
                placed = True
                break
        if not placed:
            groups.append({"direction": direction, "items": [item]})
    return groups


def _cluster_lines(lines, image_bgr, *, col_gap=CLUSTER_COL_GAP, row_gap=CLUSTER_ROW_GAP):
    """将无框 OCR 行按竖列或横行聚类，并同时采样每列字芯主色与描边色。"""
    if not lines:
        return []
    h, w = image_bgr.shape[:2]
    v_votes = h_votes = 0  # 统计整页明显竖排与横排行的数量，决定近方形短词的归属倾向。
    parsed = []
    for line in lines:
        x, y, bw, bh = _box_rect(line["box"])
        if bh >= bw * CLUSTER_DIRECTION_VOTE_RATIO:
            v_votes += 1
        elif bw >= bh * CLUSTER_DIRECTION_VOTE_RATIO:
            h_votes += 1
        parsed.append(
            {
                "box": [x, y, bw, bh],
                "poly": line["box"],
                "text": line["text"],
                "score": float(line.get("score", 1.0)),
                "cx": x + bw * 0.5,
                "cy": y + bh * 0.5,
            }
        )
    prefer_vertical = v_votes >= h_votes

    vertical_lines, horizontal_lines = [], []
    for item in parsed:
        _, _, bw, bh = item["box"]
        is_vert_short = (
            prefer_vertical
            and CLUSTER_SQUARE_MIN_ASPECT * bw <= bh <= CLUSTER_VERTICAL_ASPECT * bw
            and len(item["text"]) <= 2
        )
        if bh >= bw * CLUSTER_VERTICAL_ASPECT or is_vert_short:
            vertical_lines.append(item)
        else:
            horizontal_lines.append(item)

    groups = _group_axis(vertical_lines, direction="vertical-rl", minor_gap=col_gap) + _group_axis(
        horizontal_lines, direction="horizontal-tb", minor_gap=row_gap
    )

    results = []
    for idx, grp in enumerate(groups, start=1):
        items = grp["items"]
        items.sort(
            key=(lambda m: m["box"][1])
            if grp["direction"] == "vertical-rl"
            else (lambda m: m["box"][0])
        )
        x0 = min(m["box"][0] for m in items)
        y0 = min(m["box"][1] for m in items)
        x1 = max(m["box"][0] + m["box"][2] for m in items)
        y1 = max(m["box"][1] + m["box"][3] for m in items)
        mask = np.zeros((h, w), np.uint8)
        for m in items:
            cv2.fillConvexPoly(mask, np.asarray(m["poly"], np.int32), 255)
        text_rgb, stroke_rgb = fill.sample_text_and_stroke_colors(image_bgr, mask)
        results.append(
            {
                "regionId": f"c{idx:03d}",
                "direction": grp["direction"],
                "box": [x0, y0, max(1, x1 - x0), max(1, y1 - y0)],
                "polygons": [m["poly"] for m in items],
                "text": "".join(m["text"] for m in items),
                "score": round(min(m["score"] for m in items), 4),
                "textColor": text_rgb,
                "strokeColor": stroke_rgb,
                "colorHex": "#{:02x}{:02x}{:02x}".format(*text_rgb),
                "lineCount": len(items),
            }
        )
    return results


def _run_ocr_on_bgr(image_bgr, runtime, *, max_edge=OCR_DEFAULT_MAX_EDGE):
    """复用共享 `ocr` 模块与 `VisionRuntime` 执行单页文字检测和识别。"""
    h, w = image_bgr.shape[:2]
    det_tensor = ocr.image_detection_input(image_bgr, side=int(max_edge or OCR_DEFAULT_MAX_EDGE))
    pred = runtime.submit("detection", det_tensor).result()
    records = ocr.image_detection_records(pred[0, 0], h, w)
    if not records:
        return []
    futures = []
    for rec in records:
        rec_tensor = ocr.recognition_input(image_bgr, rec["box"])
        if rec_tensor is not None:
            futures.append((rec, runtime.submit("recognition", rec_tensor)))
    out = []
    for rec, fut in futures:
        cleaned = fut.result().strip()
        if cleaned:
            out.append({"box": rec["box"].tolist(), "text": cleaned, "score": float(rec["score"])})
    return out


def ocr_batch(args, runtime):
    """批量运行 `PP-OCRv6-Manga`（透明图垫高反差纯灰底），可选执行 CG 列聚类与双色采样。"""
    files = args["files"]
    out_path = Path(args["output"])
    cluster = bool(args.get("clusterColumns", True))
    max_edge = int(args.get("maxEdge", OCR_DEFAULT_MAX_EDGE))
    low_score = float(args.get("lowScoreThreshold", OCR_LOW_SCORE_DEFAULT))

    pages = []
    color_counts = Counter()
    low_confidence = []

    try:
        for item in files:
            path = item["path"]
            rel = codec.safe_relative_path(item["relativePath"])
            rgba = codec.load_rgba(path)
            bgr = codec.contrast_matte_bgr(rgba)
            raw_lines = _run_ocr_on_bgr(bgr, runtime, max_edge=max_edge)
            if cluster:
                regions = _cluster_lines(raw_lines, bgr)
            else:
                regions = []
                for i, line in enumerate(raw_lines, start=1):
                    rect = _box_rect(line["box"])
                    regions.append(
                        {
                            "regionId": f"r{i:03d}",
                            "direction": (
                                "vertical-rl"
                                if rect[3] >= rect[2] * CLUSTER_VERTICAL_ASPECT
                                else "horizontal-tb"
                            ),
                            "box": rect,
                            "polygons": [line["box"]],
                            "text": line["text"],
                            "score": round(line["score"], 4),
                        }
                    )
            for reg in regions:
                if "colorHex" in reg:
                    color_counts[reg["colorHex"]] += 1
                if reg["score"] < low_score:
                    low_confidence.append(
                        {
                            "relativePath": rel,
                            "regionId": reg["regionId"],
                            "box": reg["box"],
                            "text": reg["text"],
                            "score": reg["score"],
                        }
                    )
            pages.append(
                {
                    "id": item.get("id"),
                    "path": path,
                    "relativePath": rel,
                    "width": int(rgba.shape[1]),
                    "height": int(rgba.shape[0]),
                    "regions": regions,
                }
            )
    finally:
        if runtime is not None:  # 及时卸载检测/识别会话，释放显存供后续 LaMa 修复使用。
            runtime.finish_scan()

    out_path.parent.mkdir(parents=True, exist_ok=True)
    result = {
        "pages": pages,
        "colorPalette": [
            {"hex": h, "count": c} for h, c in color_counts.most_common(OCR_PALETTE_TOP_K)
        ],
        "lowConfidence": low_confidence,
        "summary": {
            "pages": len(pages),
            "pagesWithText": sum(1 for p in pages if p["regions"]),
            "totalRegions": sum(len(p["regions"]) for p in pages),
            "lowConfidenceCount": len(low_confidence),
        },
    }
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return {
        "output": str(out_path),
        "summary": result["summary"],
        "colorPalette": result["colorPalette"][:OCR_PALETTE_RETURN_K],
        "lowConfidenceCount": len(low_confidence),
    }


def _draw_coord_grid(tile_rgb, x0, y0, orig_w, orig_h, scale, step, font):
    """在单幅局部放大图上叠加原图像素坐标网格。"""
    nh, nw = tile_rgb.shape[:2]
    pil_tile = Image.fromarray(tile_rgb)
    draw = ImageDraw.Draw(pil_tile)
    for gx in range(0, orig_w, step):
        px = min(nw - 1, round(gx * scale))
        draw.line([(px, 0), (px, nh - 1)], fill=GRID_LINE_COLOR, width=1)
        draw.text((px + 2, 2), str(x0 + gx), fill=GRID_TEXT_COLOR, font=font)
    for gy in range(0, orig_h, step):
        py = min(nh - 1, round(gy * scale))
        draw.line([(0, py), (nw - 1, py)], fill=GRID_LINE_COLOR, width=1)
        draw.text((2, py + 2), str(y0 + gy), fill=GRID_TEXT_COLOR, font=font)
    return np.array(pil_tile)


def _prepare_crop_panel(panel_rgba, light_opt, *, size, interp, grid_args):
    """将单幅面板合成到指定棋盘格并按需绘制像素坐标网格。"""
    vis = codec.composite_on_checker(panel_rgba, light=light_opt)
    scaled = cv2.resize(vis, size, interpolation=interp)
    if grid_args is None:
        return scaled
    return _draw_coord_grid(scaled, *grid_args)


def make_crop_sheet(args, _runtime=None):
    """拼装高清核对拼图：统一支持局部放大、坐标网格、深浅双底色、原译并排及小按钮成对核对表。"""
    crops = args["crops"]
    if not crops:
        raise ValueError("make_crop_sheet requires at least one crop")
    out_path = Path(args["output"])
    cols = int(args.get("columns", min(CROP_DEFAULT_MAX_COLS, max(1, len(crops)))))
    show_grid = bool(args.get("grid", False))
    dual_bg = bool(args.get("dualBg", False))
    default_scale = args.get("scale")
    min_cell_w = int(args.get("minCellWidth", 0))
    font_dirs = args.get("fontDirs") or []

    rendered_tiles = []
    font = _ui_font(13, font_dirs)
    measure_draw = ImageDraw.Draw(Image.new("RGB", (1, 1)))

    for spec in crops:
        rgba = codec.load_rgba(spec["path"], to_srgb=True)
        h, w = rgba.shape[:2]
        box = spec.get("box")
        if box:
            x, y, bw, bh = [int(v) for v in box]
            x0, y0 = max(0, min(w, x)), max(0, min(h, y))
            x1, y1 = max(0, min(w, x + bw)), max(0, min(h, y + bh))
            if x1 <= x0 or y1 <= y0:
                raise ValueError(f"Crop box out of image bounds: {box} for {w}x{h}")
            sub = rgba[y0:y1, x0:x1]
        else:
            x0, y0, x1, y1 = 0, 0, w, h
            sub = rgba

        sh, sw = sub.shape[:2]
        auto_scale = 2.0 if max(sh, sw) <= CROP_AUTO_ZOOM_EDGE else 1.0
        scale = float(
            spec.get("scale", default_scale if default_scale is not None else auto_scale)
        )
        step = int(
            spec.get(
                "gridStep",
                CROP_SMALL_GRID_STEP
                if max(sh, sw) <= PIXEL_NEAREST_MAX_EDGE
                else CROP_LARGE_GRID_STEP,
            )
        )
        interp = (
            cv2.INTER_NEAREST
            if scale >= 2.0 and max(sh, sw) <= PIXEL_NEAREST_MAX_EDGE
            else cv2.INTER_AREA
        )
        nh, nw = max(1, round(sh * scale)), max(1, round(sw * scale))
        panel_size = (nw, nh)
        grid_args = (x0, y0, sw, sh, scale, step, font) if show_grid else None

        panels = []
        if spec.get("comparePath"):
            comp_full = codec.load_rgba(spec["comparePath"], to_srgb=True)
            if comp_full.shape[:2] != (h, w):
                raise ValueError(
                    f"comparePath size {comp_full.shape[1]}x{comp_full.shape[0]} != {w}x{h}: {spec['comparePath']}"
                )
            comp_rgba = comp_full[y0:y1, x0:x1]
            use_light = (
                codec.should_use_light_checker(sub)
                if spec.get("lightChecker") is None
                else spec["lightChecker"]
            )
            panels.extend(
                (
                    _prepare_crop_panel(
                        sub, use_light, size=panel_size, interp=interp, grid_args=grid_args
                    ),
                    _prepare_crop_panel(
                        comp_rgba, use_light, size=panel_size, interp=interp, grid_args=grid_args
                    ),
                )
            )
        elif dual_bg and np.any(sub[:, :, 3] < 255):
            panels.extend(
                (
                    _prepare_crop_panel(
                        sub, False, size=panel_size, interp=interp, grid_args=grid_args
                    ),
                    _prepare_crop_panel(
                        sub, True, size=panel_size, interp=interp, grid_args=grid_args
                    ),
                )
            )
        else:
            panels.append(
                _prepare_crop_panel(
                    sub,
                    spec.get("lightChecker"),
                    size=panel_size,
                    interp=interp,
                    grid_args=grid_args,
                )
            )

        if len(panels) == 2:
            sep = np.full((nh, PANEL_DIVIDER_WIDTH, 3), PANEL_DIVIDER_GRAY, dtype=np.uint8)
            tile = np.concatenate((panels[0], sep, panels[1]), axis=1)
        else:
            tile = panels[0]

        label = str(spec.get("label", ""))
        label_w = int(math.ceil(measure_draw.textlength(label, font=font))) + 16 if label else 0
        rendered_tiles.append((label, label_w, tile))

    # 统一列宽同时兼容图片与长标签，避免小按钮核对表标签被截断。
    cell_w = max(
        min_cell_w,
        max(max(tile.shape[1], min(label_w, 640)) for _, label_w, tile in rendered_tiles),
    )
    cell_h = max(tile.shape[0] for _, _, tile in rendered_tiles)
    pad, head = 12, 28
    rows = math.ceil(len(rendered_tiles) / cols)
    canvas = Image.new(
        "RGB",
        (cols * cell_w + (cols + 1) * pad, rows * (cell_h + head) + (rows + 1) * pad),
        CANVAS_BG,
    )
    draw = ImageDraw.Draw(canvas)
    for idx, (label, _, tile) in enumerate(rendered_tiles):
        r, c = divmod(idx, cols)
        x0 = pad + c * (cell_w + pad)
        y0 = pad + r * (cell_h + head + pad)
        draw.rectangle([x0, y0, x0 + cell_w, y0 + head], fill=HEADER_BG)
        draw.text((x0 + 6, y0 + 6), _truncate(label, 72), fill=LABEL_TEXT_COLOR, font=font)
        draw.rectangle([x0, y0 + head, x0 + cell_w, y0 + head + cell_h], fill=TILE_BG)
        canvas.paste(Image.fromarray(tile), (x0, y0 + head))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path, format="PNG")
    return {"output": str(out_path), "count": len(rendered_tiles)}


def _render_compare_row(
    orig_path,
    trans_path,
    label,
    *,
    pad=12,
    head=36,
    max_side_edge=COMPARE_DEFAULT_MAX_SIDE_EDGE,
    font_dirs=None,
):
    """渲染单条左原右译对比行（页眉外置、深色透明切浅色棋盘格、尺寸失配直接报错）。"""
    orig_rgba = codec.load_rgba(orig_path, to_srgb=True)
    trans_rgba = codec.load_rgba(trans_path, to_srgb=True)
    h, w = orig_rgba.shape[:2]
    if trans_rgba.shape[:2] != (h, w):
        raise ValueError(
            f"Translated size {trans_rgba.shape[1]}x{trans_rgba.shape[0]} != original {w}x{h}: {label}"
        )
    use_light = codec.should_use_light_checker(orig_rgba)
    left = codec.composite_on_checker(orig_rgba, light=use_light)
    right = codec.composite_on_checker(trans_rgba, light=use_light)
    if max_side_edge and max(w, h) > max_side_edge:
        scale = max_side_edge / max(w, h)
        nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
        left = cv2.resize(left, (nw, nh), interpolation=cv2.INTER_AREA)
        right = cv2.resize(right, (nw, nh), interpolation=cv2.INTER_AREA)
        h, w = nh, nw

    row_w, row_h = w * 2 + pad * 3, h + head + pad
    canvas = Image.new("RGB", (row_w, row_h), CANVAS_BG)
    draw = ImageDraw.Draw(canvas)
    font = _ui_font(15, font_dirs)
    draw.rectangle([0, 0, row_w, head], fill=HEADER_BG)
    draw.text((pad, 9), f"原图  |  {_truncate(label, 60)}", fill=LABEL_TEXT_COLOR, font=font)
    draw.text((pad * 2 + w, 9), "译图", fill=SUB_TEXT_COLOR, font=font)
    canvas.paste(Image.fromarray(left), (pad, head))
    canvas.paste(Image.fromarray(right), (pad * 2 + w, head))
    return np.array(canvas, dtype=np.uint8)


def build_compare(args, _runtime=None):
    """生成智能拼接对比图：大图按原相对路径单页左原右译（防同名异后缀覆盖），小图保序同尺寸多拼一。"""
    pairs = args["pairs"]
    out_dir = Path(args["outputDir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    pack_small = bool(args.get("packSmall", True))
    small_edge = int(args.get("smallEdge", SMALL_COMPARE_EDGE))
    max_per_sheet = int(args.get("maxPerSheet", COMPARE_DEFAULT_MAX_PER_SHEET))
    max_side_edge = int(args.get("maxSideEdge", COMPARE_DEFAULT_MAX_SIDE_EDGE))
    font_dirs = args.get("fontDirs") or []

    # 统计忽略大小写的去后缀路径计数，同名异后缀文件保留原扩展名以防互相覆盖。
    stem_counts = Counter()
    normalized = []
    for pair in pairs:
        rel = codec.safe_relative_path(pair["relativePath"])
        stem_key = str(Path(rel).with_suffix("")).lower()
        stem_counts[stem_key] += 1
        normalized.append({**pair, "relativePath": rel, "_stemKey": stem_key})

    outputs = []
    small_buckets = {}  # 保持输入分桶与页序，不打乱书页阅读顺序。

    for pair in normalized:
        orig = Path(pair["original"])
        trans = Path(pair["translated"])
        rel = pair["relativePath"]
        with Image.open(orig) as im:
            w, h = codec.oriented_size(im)
        if pack_small and small_edge > 0 and max(w, h) <= small_edge:
            parent = str(Path(rel).parent).replace("\\", "/")
            small_buckets.setdefault((parent, w, h), []).append(pair)
        else:
            row = _render_compare_row(
                orig, trans, rel, max_side_edge=max_side_edge, font_dirs=font_dirs
            )
            target = (
                out_dir / f"{rel}.jpg"
                if stem_counts[pair["_stemKey"]] > 1
                else (out_dir / Path(rel)).with_suffix(".jpg")
            )
            target.parent.mkdir(parents=True, exist_ok=True)
            Image.fromarray(row).save(
                target, format="JPEG", quality=COMPARE_JPEG_QUALITY, subsampling=0
            )
            outputs.append(
                {
                    "comparePath": str(target),
                    "relativePath": str(target.relative_to(out_dir)).replace("\\", "/"),
                    "items": [rel],
                }
            )

    for (parent, w, h), group in small_buckets.items():
        for chunk_idx in range(0, len(group), max_per_sheet):
            chunk = group[chunk_idx : chunk_idx + max_per_sheet]
            rows = [
                _render_compare_row(
                    Path(p["original"]),
                    Path(p["translated"]),
                    p["relativePath"],
                    max_side_edge=0,
                    font_dirs=font_dirs,
                )
                for p in chunk
            ]
            merged = np.concatenate(rows, axis=0)
            sheet_no = chunk_idx // max_per_sheet + 1
            base_name = f"_sheet_{w}x{h}_{sheet_no:03d}.png"
            target = (
                (out_dir / parent / base_name)
                if parent not in ("", ".")
                else (out_dir / base_name)
            )
            target.parent.mkdir(parents=True, exist_ok=True)
            Image.fromarray(merged).save(target, format="PNG")
            outputs.append(
                {
                    "comparePath": str(target),
                    "relativePath": str(target.relative_to(out_dir)).replace("\\", "/"),
                    "items": [p["relativePath"] for p in chunk],
                }
            )

    return {"outputDir": str(out_dir), "count": len(outputs), "files": outputs}
