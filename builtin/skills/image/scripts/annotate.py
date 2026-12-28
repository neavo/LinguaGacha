"""单页轻参考大图与邻框扣减高清切片图集生成，供阶段一并发识图兼翻译消费。"""

from pathlib import Path

import cv2
import fill
import layout
import numpy as np

ANNOTATED_DIR = "annotated"  # 扫描目录下存放参考图、切片图集与索引的子目录名。

REF_MAX_EDGE = 1152  # 参考大图仅提供整页分镜与语境，压缩长边控体积。
REF_WEBP_QUALITY = 75  # 参考大图 WebP 质量。
SHEET_WEBP_QUALITY = 80  # 切片图集承载精读识字，略提高清晰度。

PAGE_BANNER_H = 24  # 参考图、切片与对照图共用的页眉高度。
BANNER_MAX_CHARS = 72  # 宽图页眉可见字符上限，窄图另按画布宽度自适应裁剪。
BANNER_CHAR_PX = 10  # OpenCV 0.52 号字体平均单字符像素宽度估算。

# 单页独立装箱切片参数（经对照实测确定）。
SHEET_MIN_WIDTH = 480  # 窄切片也要为页眉留出空间。
# 切片图集最终成品（含页眉）的最大边长，对齐全局 `AGENT_IMAGE_MAX_EDGE`。
SHEET_MAX_EDGE = 1600
SHEET_BODY_MAX_HEIGHT = SHEET_MAX_EDGE - PAGE_BANNER_H  # 扣除页眉后的内容区最大高度。
SHEET_MAX_TILES = 20  # 约九成漫画页可收入单张图集，避免多图膨胀载荷。
SHEET_GAP = 8  # 切片之间与画布外缘的像素间距。
HEADER_HEIGHT = 26  # 切片顶部编号色栏高度。
MIN_TILE_BOX_WIDTH = 64  # 普通切片最小显示宽度，确保短号顶栏完整可见。
DENSE_MIN_BOX_WIDTH = 120  # 高密块切片最小宽度，容纳 `DENSE` 顶栏标记。

MIN_FONT_SAMPLE_PX = 2.0  # 参与字高估计的最小行框短边像素。
MIN_CHAR_HEIGHT_PX = 4.0  # 估算无框容量时限制最小字高，避免极细文字核放大长宽比。
DEFAULT_FONT_PX = 20.0  # 无法估计行高时的默认字高回退值。
TARGET_FONT_PX = 36.0  # 目标字高（像素），兼顾小字放大与繁体/密排笔画辨识。
MAX_UPSCALE = 3.5  # 小字放大倍率上限，抑制过度插值模糊。
MIN_SCALE = 0.5  # 超大标题缩小倍率下限。
MIN_BUBBLE_TILE_EDGE = 96  # 气泡缩小后的最小短边像素。
SHARPEN_MIN_SCALE = 1.5  # 显著放大时叠加轻锐化抑制笔画粘连。

UNFRAMED_DET_PAD_RATIO = 0.55  # 无框文字相对字高的外扩比例。
UNFRAMED_DET_PAD_MIN = 6  # 无框文字外扩下限（像素）。
NEIGHBOR_GUARD_RADIUS = 2  # 扣减邻框文字区时的安全外扩像素，斩断紧邻气泡渗字。
TILE_CROP_MARGIN = 6  # 切片有效区四周额外留白像素。

DARK_BG_LUMA_THRESHOLD = 95.0  # 低于该亮度视为暗底文字，非保留区填暗色纯底。
DEFAULT_LUMA = 200.0  # 无保留像素时的默认亮度回退值。
DARK_MASK_FILL = 35  # 暗底非保留区纯色遮蔽灰度。
LIGHT_MASK_FILL = 225  # 亮底非保留区纯色遮蔽灰度。

DENSE_MIN_LINES = 18  # 达到该行数的长段正文标记为高密块，独占切片防缩小变糊。
DENSE_AREA_RATIO = 0.25  # 占页面积超过该比例且行数达到下限时也视为高密块。
DENSE_AREA_MIN_LINES = 10  # 配合面积占比判定高密块的最低行数。

BOX_THICKNESS = 2  # 参考大图候选框线宽。
TAG_FONT_SCALE = 0.58  # 参考大图短号角标字号缩放。
TAG_FONT_THICKNESS = 2  # 参考大图短号角标笔画粗细。
TAG_PAD_X = 3  # 短号角标左右内边距。
TAG_PAD_Y = 2  # 短号角标上下内边距。

CANVAS_BG_BGR = (245, 245, 245)  # 切片图集浅灰画布底色。
BUBBLE_COLOR_BGR = (210, 110, 20)  # 气泡细框与角标底色（蓝）。
UNFRAMED_COLOR_BGR = (20, 125, 240)  # 无框细框与角标底色（橙）。
BUBBLE_HEADER_BGR = (140, 70, 20)  # 切片图集气泡顶栏（深蓝）。
UNFRAMED_HEADER_BGR = (30, 110, 210)  # 切片图集无框顶栏（暖橙）。
BANNER_BG_BGR = (30, 30, 30)  # 图面顶部页眉深底。
WHITE_BGR = (255, 255, 255)  # 角标与页眉前景白字。


def _is_dense_candidate(candidate, page_w, page_h):
    """大面积或多行正文标记为高密块，独占切片以维持清晰度。"""
    n_lines = len(candidate["lines"])
    _, _, aw, ah = candidate["area"]
    area_ratio = (aw * ah) / max(1, page_w * page_h)
    return n_lines >= DENSE_MIN_LINES or (
        area_ratio > DENSE_AREA_RATIO and n_lines >= DENSE_AREA_MIN_LINES
    )


def _estimate_font_px(candidate):
    """以候选区全部 OCR 行框短边中位数估计原文字号像素。"""
    samples = []  # 有效行框的短边像素采样。
    for line in candidate["lines"]:
        pts = np.asarray(line["box"], np.float32).reshape(-1, 2)
        if len(pts) >= 4:
            e1 = float(np.linalg.norm(pts[1] - pts[0]))
            e2 = float(np.linalg.norm(pts[2] - pts[1]))
            short = min(e1, e2)
            if short >= MIN_FONT_SAMPLE_PX:
                samples.append(short)
    return float(np.median(samples)) if samples else DEFAULT_FONT_PX


def _rect_overlap_area(a, b):
    """计算两个轴对齐矩形 `(x0, y0, x1, y1)` 的交集面积。"""
    ix = min(a[2], b[2]) - max(a[0], b[0])
    iy = min(a[3], b[3]) - max(a[1], b[1])
    return ix * iy if ix > 0 and iy > 0 else 0


def _place_tag_rect(
    box, tag_w, tag_h, img_w, img_h, core_occupied, area_boxes, tag_occupied, self_idx
):
    """将短号角标贴在框外缘，同时避让已有角标、文字核与其他候选框内部区域。"""
    x0, y0, x1, y1 = box
    candidates = [
        (x0, y0 - tag_h),  # 左上外缘
        (x1 - tag_w, y0 - tag_h),  # 右上外缘
        (x0, y1),  # 左下外缘
        (x1 - tag_w, y1),  # 右下外缘
        (x0 - tag_w, y0),  # 左侧外缘
        (x1, y0),  # 右侧外缘
        (x0 + 1, y0 + 1),  # 兜底：框内左上
    ]
    best = None  # 代价最低的候补角标位置。
    best_cost = None  # 当前最优候补位置的重叠惩罚分。
    for cx, cy in candidates:
        rx0 = max(0, min(img_w - tag_w, cx))
        ry0 = max(0, min(img_h - tag_h, cy))
        rect = (rx0, ry0, rx0 + tag_w, ry0 + tag_h)
        tag_ov = sum(_rect_overlap_area(rect, prev) for prev in tag_occupied)
        core_ov = sum(_rect_overlap_area(rect, prev) for prev in core_occupied)
        other_area_ov = sum(
            _rect_overlap_area(rect, area_box)
            for idx, area_box in enumerate(area_boxes)
            if idx != self_idx
        )
        # 严格优先零重叠，其次严厉惩罚落入其他气泡/无框内部，根除连体泡角标互换。
        cost = tag_ov * 100 + core_ov * 20 + other_area_ov * 5
        if cost == 0:
            tag_occupied.append(rect)
            return rect
        if best_cost is None or cost < best_cost:
            best = rect
            best_cost = cost
    tag_occupied.append(best)
    return best


def _ascii_banner_text(text: str, max_chars: int) -> str:
    """OpenCV 内置字体仅支持 ASCII，按画布可用宽度保留末尾页名与编号范围。"""
    safe = "".join(ch if 32 <= ord(ch) < 127 else "_" for ch in text)
    if len(safe) > max_chars:
        return "..." + safe[-(max_chars - 3) :]
    return safe


def add_top_banner(image, text: str):
    """在预览图顶部附加高对比页眉条，供参考大图、切片图集与 QA 图共用。"""
    h, w = image.shape[:2]
    # 按画布宽度限制字符数，防止窄图右缘裁字。
    max_chars = min(BANNER_MAX_CHARS, max(16, (w - 16) // BANNER_CHAR_PX))
    out = np.full((h + PAGE_BANNER_H, w, 3), BANNER_BG_BGR, dtype=np.uint8)
    out[PAGE_BANNER_H:, :] = image
    cv2.putText(
        out,
        _ascii_banner_text(text, max_chars),
        (8, 18),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.52,
        WHITE_BGR,
        1,
        cv2.LINE_AA,
    )
    return out


def _encode_webp(file_path: Path, image, quality: int):
    """按指定质量编码并落盘 WebP 图像。"""
    ok, encoded = cv2.imencode(".webp", image, [cv2.IMWRITE_WEBP_QUALITY, quality])
    if not ok:
        raise ValueError(f"Failed to encode preview: {file_path}")
    file_path.write_bytes(encoded.tobytes())


def _build_reference_image(image, page):
    """生成轻量整页参考大图（含外缘避让角标与顶部页眉）。"""
    page_h, page_w = page["height"], page["width"]
    scale = min(1.0, REF_MAX_EDGE / max(page_h, page_w))  # 仅缩小超长页，不放大原图。
    canvas = (
        cv2.resize(
            image,
            (max(1, round(page_w * scale)), max(1, round(page_h * scale))),
            interpolation=cv2.INTER_AREA,
        )
        if scale < 1.0
        else image.copy()
    )
    ch, cw = canvas.shape[:2]
    candidates = page["candidates"]

    # 预投影文字核与候选区外框，供角标避让算法避免遮字或误落邻泡。
    core_occupied = [
        tuple(round(v * scale) for v in layout.box_bounds(line["coreBox"]))
        for candidate in candidates
        for line in candidate["lines"]
    ]
    area_boxes = []  # 各候选区在参考图画布上的缩放外接框。
    for candidate in candidates:
        ax, ay, aw, ah = candidate["area"]
        x0 = max(0, min(cw - 1, round(ax * scale)))
        y0 = max(0, min(ch - 1, round(ay * scale)))
        x1 = max(x0 + 1, min(cw - 1, round((ax + aw - 1) * scale)))
        y1 = max(y0 + 1, min(ch - 1, round((ay + ah - 1) * scale)))
        area_boxes.append((x0, y0, x1, y1))

    tag_occupied = []  # 已落位的短号角标框，防后续角标重叠。
    for idx, (candidate, box) in enumerate(zip(candidates, area_boxes, strict=True)):
        num = idx + 1
        color = (
            BUBBLE_COLOR_BGR if candidate["kind"] == "bubble" else UNFRAMED_COLOR_BGR
        )
        x0, y0, x1, y1 = box
        cv2.rectangle(canvas, (x0, y0), (x1, y1), color, BOX_THICKNESS, cv2.LINE_AA)

        label = str(num)
        (tw, th), baseline = cv2.getTextSize(
            label, cv2.FONT_HERSHEY_SIMPLEX, TAG_FONT_SCALE, TAG_FONT_THICKNESS
        )
        tag_w = tw + 2 * TAG_PAD_X
        tag_h = th + baseline + 2 * TAG_PAD_Y
        tx0, ty0, tx1, ty1 = _place_tag_rect(
            box, tag_w, tag_h, cw, ch, core_occupied, area_boxes, tag_occupied, idx
        )
        cv2.rectangle(canvas, (tx0, ty0), (tx1 - 1, ty1 - 1), color, -1)
        cv2.putText(
            canvas,
            label,
            (tx0 + TAG_PAD_X, ty0 + TAG_PAD_Y + th),
            cv2.FONT_HERSHEY_SIMPLEX,
            TAG_FONT_SCALE,
            WHITE_BGR,
            TAG_FONT_THICKNESS,
            cv2.LINE_AA,
        )

    return add_top_banner(
        canvas, f"REF | {page['relativePath']} ({len(candidates)} regions)"
    )


def _crop_region_tile(image, page, candidate, is_dense, bubble_masks):
    """裁出单个候选区高清切片：气泡保留完整物理轮廓，无框按字高外扩，均扣减邻区文字后放大锐化。"""
    page_h, page_w = page["height"], page["width"]
    lines = candidate["lines"]
    ax, ay, aw, ah = candidate["area"]
    font_px = _estimate_font_px(candidate)  # 估计原文字高，用于计算无框外扩半径与缩放比。
    is_bubble = candidate["kind"] == "bubble"  # 气泡走物理轮廓切片，无框走字高比例外扩。

    all_pts = np.asarray(
        [pt for line in lines for pt in line["box"]], np.int32
    ).reshape(-1, 2)
    dx0, dy0 = int(all_pts[:, 0].min()), int(all_pts[:, 1].min())
    dx1, dy1 = int(all_pts[:, 0].max()) + 1, int(all_pts[:, 1].max()) + 1

    # 气泡按扫描期内缩半径对称还原泡壁；无框按字高比例外扩（大字不封顶，依赖距离场控耗时）。
    pad = (
        fill.inset_radius(aw, ah)
        if is_bubble
        else max(UNFRAMED_DET_PAD_MIN, round(font_px * UNFRAMED_DET_PAD_RATIO))
    )

    # 在包含检测框与候选区的局部窗口内计算掩码，避免整页分配。
    wx0 = max(0, min(ax, dx0) - pad - TILE_CROP_MARGIN)
    wy0 = max(0, min(ay, dy0) - pad - TILE_CROP_MARGIN)
    wx1 = min(page_w, max(ax + aw, dx1) + pad + TILE_CROP_MARGIN)
    wy1 = min(page_h, max(ay + ah, dy1) + pad + TILE_CROP_MARGIN)
    wh, ww = wy1 - wy0, wx1 - wx0

    det_mask = np.zeros((wh, ww), np.uint8)  # 当前候选区全部 OCR 文字检测框掩码。
    for line in lines:
        pts = np.asarray(line["box"], np.int32) - [wx0, wy0]
        cv2.fillConvexPoly(det_mask, pts, 255)

    # 单次遍历同页邻居：气泡额外收集其他气泡掩码防共享切缝渗漏，所有类型均收集邻区文字框防串字。
    other_bmask = np.zeros((wh, ww), np.uint8) if is_bubble else None  # 窗口内其余气泡联合掩码。
    other_det = np.zeros((wh, ww), np.uint8)  # 窗口内其余候选区的文字检测框掩码。
    for other in page["candidates"]:
        if other["regionId"] == candidate["regionId"]:
            continue
        if is_bubble and other["kind"] == "bubble":
            ox, oy, ow, oh = other["area"]
            ix0, iy0 = max(wx0, ox), max(wy0, oy)
            ix1, iy1 = min(wx1, ox + ow), min(wy1, oy + oh)
            if ix0 < ix1 and iy0 < iy1:
                other_bmask[iy0 - wy0 : iy1 - wy0, ix0 - wx0 : ix1 - wx0] |= (
                    bubble_masks[other["regionId"]][
                        iy0 - oy : iy1 - oy, ix0 - ox : ix1 - ox
                    ]
                )
        for oline in other["lines"]:
            opts = np.asarray(oline["box"], np.int32) - [wx0, wy0]
            if (
                opts[:, 0].max() < 0
                or opts[:, 1].max() < 0
                or opts[:, 0].min() >= ww
                or opts[:, 1].min() >= wh
            ):
                continue
            cv2.fillConvexPoly(other_det, opts, 255)

    # 气泡保留完整物理轮廓并外扩还原泡壁（同页气泡掩码严格互斥，直接扣减 `other_bmask` 即可）。
    if is_bubble:
        bmask = np.zeros((wh, ww), np.uint8)  # 当前气泡的紧裁物理轮廓掩码。
        by0, bx0 = ay - wy0, ax - wx0
        bmask[by0 : by0 + ah, bx0 : bx0 + aw] = bubble_masks[candidate["regionId"]]
        keep = cv2.dilate(bmask, fill.ellipse(pad)) & ~other_bmask
    else:
        keep = fill.dilate_circle(det_mask, pad)

    # 扣减邻区文字安全带斩断渗字，最后统一并回自身检测框保住越界笔画。
    if np.any(other_det):
        other_guard = cv2.dilate(other_det, fill.ellipse(NEIGHBOR_GUARD_RADIUS))  # 邻框安全避让带。
        keep &= ~other_guard
    keep |= det_mask

    kx, ky, kw, kh = cv2.boundingRect(keep)
    cx0 = max(0, kx - TILE_CROP_MARGIN)
    cy0 = max(0, ky - TILE_CROP_MARGIN)
    cx1 = min(ww, kx + kw + TILE_CROP_MARGIN)
    cy1 = min(wh, ky + kh + TILE_CROP_MARGIN)

    crop = image[wy0 + cy0 : wy0 + cy1, wx0 + cx0 : wx0 + cx1]
    keep_crop = keep[cy0:cy1, cx0:cx1] > 0  # 紧裁切片内的有效保留区布尔掩码。

    # 整块转灰度再按掩码取中位亮度，比先花式索引 3 通道再转灰度显著更快；外围原地填纯色遮蔽。
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    med_luma = float(np.median(gray[keep_crop])) if np.any(keep_crop) else DEFAULT_LUMA
    mask_fill = DARK_MASK_FILL if med_luma < DARK_BG_LUMA_THRESHOLD else LIGHT_MASK_FILL
    masked = crop.copy()
    masked[~keep_crop] = mask_fill

    # 按画布净空上限约束最大缩放比，算术上保证含页眉与顶栏的成品图集长边不超过 `SHEET_MAX_EDGE`。
    ch, cw = masked.shape[:2]
    max_w = SHEET_MAX_EDGE - 2 * SHEET_GAP
    max_h = SHEET_BODY_MAX_HEIGHT - HEADER_HEIGHT - 2 * SHEET_GAP
    fit_scale = min(max_w / max(1, cw), max_h / max(1, ch))
    if is_dense:
        scale = min(1.0, fit_scale)
    else:
        scale = max(MIN_SCALE, min(MAX_UPSCALE, TARGET_FONT_PX / max(1.0, font_px)))
        if is_bubble and scale < 1.0 and min(cw, ch) * scale < MIN_BUBBLE_TILE_EDGE:
            scale = min(1.0, MIN_BUBBLE_TILE_EDGE / max(1, min(cw, ch)))
        scale = min(scale, fit_scale)

    nw = max(1, min(max_w, round(cw * scale)))
    nh = max(1, min(max_h, round(ch * scale)))
    interp = cv2.INTER_CUBIC if scale > 1.0 else cv2.INTER_AREA
    resized = cv2.resize(masked, (nw, nh), interpolation=interp)

    # 显著放大时叠加轻度反锐化掩模，抑制三次插值导致的细密笔画粘连。
    if scale > SHARPEN_MIN_SCALE:
        blurred = cv2.GaussianBlur(resized, (0, 0), 1.0)
        resized = cv2.addWeighted(resized, 1.35, blurred, -0.35, 0)

    return resized


def _draw_sheet(items, relative_path, index):
    """普通区和高密区共用同一套编号、方向和颜色标记。"""
    width = max(x + w for _, x, _, w in items) + SHEET_GAP
    height = max(y + HEADER_HEIGHT + tile["img"].shape[0] for tile, _, y, _ in items)
    canvas = np.full(
        (height + SHEET_GAP, max(SHEET_MIN_WIDTH, width), 3), CANVAS_BG_BGR, np.uint8
    )
    for tile, x, y, w in items:
        color = BUBBLE_HEADER_BGR if tile["kind"] == "bubble" else UNFRAMED_HEADER_BGR
        direction = "V" if tile["direction"] == "vertical-rl" else "H"
        label = f"#{tile['num']} {direction}" + (" DENSE" if tile["dense"] else "")
        canvas[y : y + HEADER_HEIGHT, x : x + w] = color
        cv2.putText(
            canvas,
            label,
            (x + 5, y + 18),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.52,
            WHITE_BGR,
            2,
            cv2.LINE_AA,
        )
        th, tw = tile["img"].shape[:2]
        top = y + HEADER_HEIGHT
        canvas[top : top + th, x : x + tw] = tile["img"]
        cv2.rectangle(canvas, (x, y), (x + w - 1, top + th - 1), color, 1)
    first, last = items[0][0]["num"], items[-1][0]["num"]
    return add_top_banner(
        canvas, f"CROPS {index} | {relative_path} | #{first}..#{last}"
    )


def _pack_page_sheets(tiles):
    """按页内编号逐行排放，遇到高密区时单独出图，避免缩小正文。"""
    items = []  # 当前图集已落位的 `(tile, x, y, box_w)` 列表。
    x = y = bottom = SHEET_GAP  # 当前行光标与本行底部纵坐标。
    for tile in tiles:
        h, w = tile["img"].shape[:2]
        w = max(DENSE_MIN_BOX_WIDTH if tile["dense"] else MIN_TILE_BOX_WIDTH, w)
        if x + w + SHEET_GAP > SHEET_MAX_EDGE:
            x, y = SHEET_GAP, bottom  # 当前行宽不足，折到下一行。
        if items and (
            tile["dense"]
            or len(items) >= SHEET_MAX_TILES
            or y + HEADER_HEIGHT + h + SHEET_GAP > SHEET_BODY_MAX_HEIGHT
        ):
            yield items
            items = []
            x = y = bottom = SHEET_GAP
        if tile["dense"]:
            yield [(tile, SHEET_GAP, SHEET_GAP, w)]
            continue
        items.append((tile, x, y, w))
        x += w + SHEET_GAP
        bottom = max(bottom, y + HEADER_HEIGHT + h + SHEET_GAP)
    if items:
        yield items


def _estimate_chars(candidate):
    """按无框文字核长宽比估算等效全角字数，供识图密度守门核对漏字和串框。"""
    total = 0.0
    for line in candidate["lines"]:
        width, height = layout.box_size(line["coreBox"])
        short = max(MIN_CHAR_HEIGHT_PX, min(width, height))
        total += max(1.0, max(width, height) / short)
    return round(total)


def build_page_preview(root: Path, page, image, bubble_masks):
    """为单页写出参考大图与高清切片图集，返回写入 `annotated/index.json` 的页条目。"""
    page_id = page["pageId"]
    candidates = page["candidates"]
    entry = {
        "pageId": page_id,
        "relativePath": page["relativePath"],
        "refFile": None,
        "sheetFiles": [],
        "regions": [],
    }  # 写入 `annotated/index.json` 的单页索引条目。
    if not candidates:
        return entry

    (root / ANNOTATED_DIR).mkdir(parents=True, exist_ok=True)
    page_h, page_w = page["height"], page["width"]
    ref_rel = f"{ANNOTATED_DIR}/{page_id}.ref.webp"  # 落盘与索引共用同一相对路径。
    _encode_webp(
        root / ref_rel,
        _build_reference_image(image, page),
        REF_WEBP_QUALITY,
    )
    entry["refFile"] = ref_rel

    tiles = []  # 本页待装箱的切片及其编号元数据。
    for num, candidate in enumerate(candidates, 1):
        dense = _is_dense_candidate(candidate, page_w, page_h)
        region = {
            "num": num,
            "regionId": candidate["regionId"],
            "kind": candidate["kind"],
            "direction": candidate["direction"],
            "lineCount": len(candidate["lines"]),
            "dense": dense,
        }
        # 仅无框区参与识图密度守门，气泡由完整物理轮廓切片展示、无需按残缺 OCR 框估字数。
        if candidate["kind"] == "unframed":
            region["estimatedChars"] = _estimate_chars(candidate)
        entry["regions"].append(region)
        tile = _crop_region_tile(image, page, candidate, dense, bubble_masks)
        tiles.append({**region, "img": tile})

    for sheet_idx, items in enumerate(_pack_page_sheets(tiles), 1):
        sheet_img = _draw_sheet(items, page["relativePath"], sheet_idx)
        sheet_rel = f"{ANNOTATED_DIR}/{page_id}.s{sheet_idx}.webp"
        _encode_webp(root / sheet_rel, sheet_img, SHEET_WEBP_QUALITY)
        entry["sheetFiles"].append(sheet_rel)

    return entry
