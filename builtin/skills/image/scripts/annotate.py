"""单页轻参考大图与邻区扣减高清切片图集生成，供阶段一并发识图兼预译消费。"""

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

# 单页独立装箱切片参数。
SHEET_MIN_WIDTH = 480  # 窄切片也要为页眉留出空间。
SHEET_MAX_EDGE = (
    1600  # 切片图集成品（含页眉）最大边长，对齐全局 `AGENT_IMAGE_MAX_EDGE`。
)
SHEET_BODY_MAX_HEIGHT = SHEET_MAX_EDGE - PAGE_BANNER_H  # 扣除页眉后的内容区最大高度。
SHEET_MAX_TILES = 20  # 约九成漫画页可收入单张图集，避免多图膨胀载荷。
SHEET_GAP = 8  # 切片之间与画布外缘的像素间距。
HEADER_HEIGHT = 26  # 切片顶部编号色栏高度。
MIN_TILE_BOX_WIDTH = 64  # 普通切片最小显示宽度，确保短号顶栏完整可见。
DENSE_MIN_BOX_WIDTH = 120  # 高密块切片最小宽度，容纳 `DENSE` 顶栏标记。

TILE_TARGET_SHORT = 160.0  # 小尺寸区域温和放大的目标短边，兼顾小字清晰度与载荷。
MAX_UPSCALE = 3.0  # 小图切片放大倍率上限，抑制插值模糊。
SHARPEN_MIN_SCALE = 1.5  # 显著放大时叠加轻锐化抑制笔画粘连。

BLOCK_PAD_RATIO = 0.08  # 无框 `block` 切片相对短边的温和外扩比例。
BLOCK_PAD_MIN = 4  # 无框外扩下限（像素）。
BLOCK_PAD_MAX = 16  # 无框外扩上限（像素）。
NEIGHBOR_GUARD_RADIUS = 2  # 扣减邻区时的安全外扩像素，斩断紧邻气泡与无框渗字。
TILE_CROP_MARGIN = 6  # 切片有效区四周额外留白像素。

DARK_BG_LUMA_THRESHOLD = 95.0  # 低于该亮度视为暗底文字，非保留区填暗色纯底。
DEFAULT_LUMA = 200.0  # 无保留像素时的默认亮度回退值。
DARK_MASK_FILL = 35  # 暗底非保留区纯色遮蔽灰度。
LIGHT_MASK_FILL = 225  # 亮底非保留区纯色遮蔽灰度。

DENSE_AREA_RATIO = 0.12  # 高密正文块占页面积比例下限，避免 4K 普通大气泡误独占图集。
DENSE_MIN_SHORT_EDGE = 220  # 高密正文块最小短边（像素），排除细长单列台词与单行字幕条。
DENSE_MIN_AREA = 120_000  # 高密正文块最小像素面积，避免小 UI 图标因占比高被抑制放大。

BOX_THICKNESS = 2  # 参考大图候选框线宽。
TAG_FONT_SCALE = 0.58  # 参考大图短号角标字号缩放。
TAG_FONT_THICKNESS = 2  # 参考大图短号角标笔画粗细。
TAG_PAD_X = 3  # 短号角标左右内边距。
TAG_PAD_Y = 2  # 短号角标上下内边距。

CANVAS_BG_BGR = (245, 245, 245)  # 切片图集浅灰画布底色。
BUBBLE_COLOR_BGR = (210, 110, 20)  # 气泡细框与角标底色（蓝）。
BLOCK_COLOR_BGR = (20, 125, 240)  # 无框细框与角标底色（橙）。
BUBBLE_HEADER_BGR = (140, 70, 20)  # 切片图集气泡顶栏（深蓝）。
BLOCK_HEADER_BGR = (30, 110, 210)  # 切片图集无框顶栏（暖橙）。
BANNER_BG_BGR = (30, 30, 30)  # 图面顶部页眉深底。
WHITE_BGR = (255, 255, 255)  # 角标与页眉前景白字。


def _is_dense_candidate(candidate, page_w, page_h):
    """大片多行正文块标记为高密块，独占切片并只缩不放；排除小 UI 图与细长单列条。"""
    _, _, aw, ah = candidate["area"]
    area = aw * ah
    return (
        area >= DENSE_MIN_AREA
        and min(aw, ah) >= DENSE_MIN_SHORT_EDGE
        and area / max(1, page_w * page_h) >= DENSE_AREA_RATIO
    )


def _place_tag_rect(
    box, tag_w, tag_h, img_w, img_h, area_boxes, tag_occupied, self_idx
):
    """将短号角标贴在框外缘，避让已有角标与其他候选框内部区域。"""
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
    best = None
    best_cost = None
    for cx, cy in candidates:
        rx0 = max(0, min(img_w - tag_w, cx))
        ry0 = max(0, min(img_h - tag_h, cy))
        rect = (rx0, ry0, rx0 + tag_w, ry0 + tag_h)
        tag_ov = sum(layout.overlap_area(rect, prev) for prev in tag_occupied)
        other_ov = sum(
            layout.overlap_area(rect, area_box)
            for idx, area_box in enumerate(area_boxes)
            if idx != self_idx
        )
        cost = tag_ov * 100 + other_ov * 10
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
    scale = min(1.0, REF_MAX_EDGE / max(page_h, page_w))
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

    area_boxes = []
    for candidate in candidates:
        ax, ay, aw, ah = candidate["area"]
        x0 = max(0, min(cw - 1, round(ax * scale)))
        y0 = max(0, min(ch - 1, round(ay * scale)))
        x1 = max(x0 + 1, min(cw - 1, round((ax + aw - 1) * scale)))
        y1 = max(y0 + 1, min(ch - 1, round((ay + ah - 1) * scale)))
        area_boxes.append((x0, y0, x1, y1))

    tag_occupied = []
    for idx, (candidate, box) in enumerate(zip(candidates, area_boxes, strict=True)):
        num = idx + 1
        color = BUBBLE_COLOR_BGR if candidate["kind"] == "bubble" else BLOCK_COLOR_BGR
        x0, y0, x1, y1 = box
        cv2.rectangle(canvas, (x0, y0), (x1, y1), color, BOX_THICKNESS, cv2.LINE_AA)

        label = str(num)
        (tw, th), baseline = cv2.getTextSize(
            label, cv2.FONT_HERSHEY_SIMPLEX, TAG_FONT_SCALE, TAG_FONT_THICKNESS
        )
        tag_w = tw + 2 * TAG_PAD_X
        tag_h = th + baseline + 2 * TAG_PAD_Y
        tx0, ty0, tx1, ty1 = _place_tag_rect(
            box, tag_w, tag_h, cw, ch, area_boxes, tag_occupied, idx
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
    """裁出单个候选区高清切片：气泡按物理轮廓外扩还原泡壁，无框温和外扩，统一扣减邻区。"""
    page_h, page_w = page["height"], page["width"]
    ax, ay, aw, ah = candidate["area"]
    is_bubble = candidate["kind"] == "bubble"
    pad = (
        candidate["inset"]
        if is_bubble
        else min(
            BLOCK_PAD_MAX, max(BLOCK_PAD_MIN, round(min(aw, ah) * BLOCK_PAD_RATIO))
        )
    )

    wx0 = max(0, ax - pad - TILE_CROP_MARGIN)
    wy0 = max(0, ay - pad - TILE_CROP_MARGIN)
    wx1 = min(page_w, ax + aw + pad + TILE_CROP_MARGIN)
    wy1 = min(page_h, ay + ah + pad + TILE_CROP_MARGIN)
    wh, ww = wy1 - wy0, wx1 - wx0

    # 收集窗口内同页其他气泡掩码与无框矩形，阻断邻泡边框与邻区文字渗漏。
    other_bubbles = np.zeros((wh, ww), np.uint8)
    other_blocks = np.zeros((wh, ww), np.uint8)
    for other in page["candidates"]:
        if other["regionId"] == candidate["regionId"]:
            continue
        ox, oy, ow, oh = other["area"]
        ix0, iy0 = max(wx0, ox), max(wy0, oy)
        ix1, iy1 = min(wx1, ox + ow), min(wy1, oy + oh)
        if ix0 >= ix1 or iy0 >= iy1:
            continue
        dst_slice = np.s_[iy0 - wy0 : iy1 - wy0, ix0 - wx0 : ix1 - wx0]
        if other["kind"] == "bubble":
            other_bubbles[dst_slice] |= bubble_masks[other["regionId"]][
                iy0 - oy : iy1 - oy, ix0 - ox : ix1 - ox
            ]
        else:
            other_blocks[dst_slice] = 255

    self_core = np.zeros((wh, ww), np.uint8)
    by0, bx0 = ay - wy0, ax - wx0
    if is_bubble:
        self_core[by0 : by0 + ah, bx0 : bx0 + aw] = bubble_masks[candidate["regionId"]]
        keep = cv2.dilate(self_core, fill.ellipse(pad))
    else:
        self_core[by0 : by0 + ah, bx0 : bx0 + aw] = 255
        keep = fill.dilate_circle(self_core, pad)

    other_all = other_bubbles | other_blocks
    if np.any(other_all):
        guard = cv2.dilate(other_all, fill.ellipse(NEIGHBOR_GUARD_RADIUS))
        keep &= ~guard
    # 始终保留自身核心（无框块避让已占气泡本体防渗入气泡字）。
    keep |= self_core if is_bubble else (self_core & ~other_bubbles)

    kx, ky, kw, kh = cv2.boundingRect(keep)
    if not kw or not kh:
        kx, ky, kw, kh = bx0, by0, aw, ah
        keep = self_core
    cx0 = max(0, kx - TILE_CROP_MARGIN)
    cy0 = max(0, ky - TILE_CROP_MARGIN)
    cx1 = min(ww, kx + kw + TILE_CROP_MARGIN)
    cy1 = min(wh, ky + kh + TILE_CROP_MARGIN)

    crop = image[wy0 + cy0 : wy0 + cy1, wx0 + cx0 : wx0 + cx1]
    keep_crop = keep[cy0:cy1, cx0:cx1] > 0

    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    med_luma = float(np.median(gray[keep_crop])) if np.any(keep_crop) else DEFAULT_LUMA
    mask_fill = DARK_MASK_FILL if med_luma < DARK_BG_LUMA_THRESHOLD else LIGHT_MASK_FILL
    masked = crop.copy()
    masked[~keep_crop] = mask_fill

    ch, cw = masked.shape[:2]
    max_w = SHEET_MAX_EDGE - 2 * SHEET_GAP
    max_h = SHEET_BODY_MAX_HEIGHT - HEADER_HEIGHT - 2 * SHEET_GAP
    fit_scale = min(max_w / max(1, cw), max_h / max(1, ch))
    if is_dense:
        scale = min(1.0, fit_scale)
    else:
        short = min(cw, ch)
        upscale = (
            min(MAX_UPSCALE, TILE_TARGET_SHORT / max(1.0, short))
            if short < TILE_TARGET_SHORT
            else 1.0
        )
        scale = min(upscale, fit_scale)

    nw = max(1, min(max_w, round(cw * scale)))
    nh = max(1, min(max_h, round(ch * scale)))
    interp = cv2.INTER_CUBIC if scale > 1.0 else cv2.INTER_AREA
    resized = cv2.resize(masked, (nw, nh), interpolation=interp)

    if scale > SHARPEN_MIN_SCALE:
        blurred = cv2.GaussianBlur(resized, (0, 0), 1.0)
        resized = cv2.addWeighted(resized, 1.35, blurred, -0.35, 0)

    return resized


def _draw_sheet(items, relative_path, index):
    """普通区和高密区共用同一套编号与类型顶栏色标。"""
    width = max(x + w for _, x, _, w in items) + SHEET_GAP
    height = max(y + HEADER_HEIGHT + tile["img"].shape[0] for tile, _, y, _ in items)
    canvas = np.full(
        (height + SHEET_GAP, max(SHEET_MIN_WIDTH, width), 3), CANVAS_BG_BGR, np.uint8
    )
    for tile, x, y, w in items:
        color = BUBBLE_HEADER_BGR if tile["kind"] == "bubble" else BLOCK_HEADER_BGR
        label = f"#{tile['num']}" + (" DENSE" if tile["dense"] else "")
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
    items = []
    x = y = bottom = SHEET_GAP
    for tile in tiles:
        h, w = tile["img"].shape[:2]
        w = max(DENSE_MIN_BOX_WIDTH if tile["dense"] else MIN_TILE_BOX_WIDTH, w)
        if x + w + SHEET_GAP > SHEET_MAX_EDGE:
            x, y = SHEET_GAP, bottom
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
    }
    if not candidates:
        return entry

    (root / ANNOTATED_DIR).mkdir(parents=True, exist_ok=True)
    page_h, page_w = page["height"], page["width"]
    ref_rel = f"{ANNOTATED_DIR}/{page_id}.ref.webp"
    _encode_webp(
        root / ref_rel,
        _build_reference_image(image, page),
        REF_WEBP_QUALITY,
    )
    entry["refFile"] = ref_rel

    tiles = []
    for num, candidate in enumerate(candidates, 1):
        dense = _is_dense_candidate(candidate, page_w, page_h)
        region = {
            "num": num,
            "regionId": candidate["regionId"],
            "kind": candidate["kind"],
            "dense": dense,
        }
        entry["regions"].append(region)
        tile = _crop_region_tile(image, page, candidate, dense, bubble_masks)
        tiles.append({**region, "img": tile})

    for sheet_idx, items in enumerate(_pack_page_sheets(tiles), 1):
        sheet_img = _draw_sheet(items, page["relativePath"], sheet_idx)
        sheet_rel = f"{ANNOTATED_DIR}/{page_id}.s{sheet_idx}.webp"
        _encode_webp(root / sheet_rel, sheet_img, SHEET_WEBP_QUALITY)
        entry["sheetFiles"].append(sheet_rel)

    return entry
