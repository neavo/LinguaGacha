"""区域文字的笔画掩码与 LaMa 修复；排版选区始终只限定归属边界。"""

import cv2
import fill
import numpy as np

MIN_FG_DE = 10.0  # 相对背景调色板的最小 CIELAB 色差下限。
HYSTERESIS_LOW_RATIO = 0.45  # 滞后连接低阈值系数，连通吸收抗锯齿与描边过渡带。
COMPONENT_AREA_RATIO = 0.0005  # 按文字框短边过滤框内孤立噪点。
HALO_RATIO, HALO_MAX, HALO_MIN_CONTRAST_L = (
    0.12,
    12,
    35.0,
)  # 跨底高反差黑白描边收口半径、上限与字芯明度反差门槛。
SMALL_TEXT_MAX, SMALL_TEXT_EDGE, DEFAULT_EDGE = 16, 2, 3  # 小字附近常有紧贴边线。
EDGE_RATIO, EDGE_MAX = 0.05, 5  # 大字按短边自适应膨胀，覆盖宽抗锯齿边防 LaMa 鬼影。
TAIL_ASPECT_MIN, TAIL_EXTENSION_RATIO, TAIL_EXTENSION_MIN, TAIL_EXTENSION_MAX = (
    1.2,
    0.45,
    3,
    24,
)  # 沿 OCR 框长边延伸两端补尾的纵横比与长度上下限。
CONTEXT_RATIO, CONTEXT_MIN, INPUT_EDGE, STRIDE = (
    0.35,
    64,
    1024,
    64,
)  # LaMa 上下文与输入约束。


def _reading_extension_polygon(polygon, extension):
    """沿 OCR 框长边延伸两端，近方形框缺少可靠的阅读方向。"""
    points = polygon.astype(np.float32)
    e0, e1 = points[1] - points[0], points[3] - points[0]
    len0, len1 = float(np.linalg.norm(e0)), float(np.linalg.norm(e1))
    short, long = min(len0, len1), max(len0, len1)
    if short <= 0 or long < short * TAIL_ASPECT_MIN:
        return None
    extended = points.copy()
    if len0 >= len1:
        axis = e0 / len0 * extension
        extended[[0, 3]] -= axis
        extended[[1, 2]] += axis
    else:
        axis = e1 / len1 * extension
        extended[[0, 1]] -= axis
        extended[[2, 3]] += axis
    return np.rint(extended).astype(np.int32)


def _collect_reading_tail(weak, scope, support, keep, kernel3):
    """在延伸尾区仅保留连通框内且未触碰外边界的断尾笔画。"""
    tail_area = weak & scope & ~support
    if not np.any(tail_area):
        return None

    count, labels = cv2.connectedComponents(tail_area.astype(np.uint8), connectivity=8)
    touch_keep = cv2.dilate(keep.astype(np.uint8), kernel3) > 0
    roi_edge = np.zeros(scope.shape, bool)
    roi_edge[0, :] = roi_edge[-1, :] = roi_edge[:, 0] = roi_edge[:, -1] = True
    # 触碰扩展区外边界的连通分量多为分格线或背景线稿，一律截断避免沿画框蔓延。
    touch_out = (cv2.dilate((~scope).astype(np.uint8), kernel3) > 0) | roi_edge

    joins = np.zeros(count, bool)
    runs_on = np.zeros(count, bool)
    joins[labels[touch_keep]] = True
    runs_on[labels[touch_out]] = True
    cut_off = joins & ~runs_on
    cut_off[0] = False
    if not np.any(cut_off):
        return None
    return np.where(cut_off[labels], 255, 0).astype(np.uint8)


def _reclaim_outline_halo(ink, ys, xs, pix_lab, short):
    """跨白底与深色画面时，纯白会进入背景调色板；按字芯明度反差补收紧邻的高反差黑白描边。"""
    ink_idx = ink[ys, xs] > 0
    ink_l = float(np.median(pix_lab[ink_idx, 0]))
    if ink_l <= fill.SNAP_WHITE_L - HALO_MIN_CONTRAST_L:
        want_white = True  # 暗字补收紧邻高反差白描边。
    elif ink_l >= fill.SNAP_BLACK_L + HALO_MIN_CONTRAST_L:
        want_white = False  # 亮字补收紧邻高反差黑描边。
    else:
        return  # 中灰字芯与黑白反差均不足，跳过收口。

    halo_radius = min(HALO_MAX, max(1, round(short * HALO_RATIO)))
    nearby = cv2.dilate(ink, fill.ellipse(halo_radius)) > 0
    near_idx = nearby[ys, xs] & ~ink_idx
    if not np.any(near_idx):
        return
    near_l = pix_lab[near_idx, 0]
    near_c = np.hypot(pix_lab[near_idx, 1], pix_lab[near_idx, 2])
    halo_hit = (
        (near_l >= fill.SNAP_WHITE_L) & (near_c <= fill.SNAP_WHITE_C)
        if want_white
        else (near_l <= fill.SNAP_BLACK_L) & (near_c <= fill.SNAP_BLACK_C)
    )
    if np.any(halo_hit):
        ink[ys[near_idx][halo_hit], xs[near_idx][halo_hit]] = 255


def text_mask(image, selection, lines, origin, all_boxes, *, mode, target, overflow):
    """逐行提取笔画和描边。仅纯色气泡补擦时，要求前景与本行文字核心相连。"""
    x, y, w, h = cv2.boundingRect(selection)
    if not w or not h:
        return None
    crop = image[y : y + h, x : x + w]
    selected = selection[y : y + h, x : x + w]
    writable = selected > 0

    use_ring = mode == "complex"
    bg_palette = fill.BackgroundPalette(
        crop,
        selected,
        all_boxes[y : y + h, x : x + w],
        use_ring=use_ring,
        target=target,
    )
    strokes = np.zeros((h, w), np.uint8)
    offset = np.array([origin[0] + x, origin[1] + y], np.int32)
    kernel3 = np.ones((3, 3), np.uint8)

    for line in lines:
        box_poly = np.asarray(line["box"], np.int32) - offset
        short = max(2.0, float(min(cv2.minAreaRect(box_poly)[1])))
        ext_len = min(
            TAIL_EXTENSION_MAX,
            max(TAIL_EXTENSION_MIN, round(short * TAIL_EXTENSION_RATIO)),
        )
        ext_poly = _reading_extension_polygon(box_poly, ext_len)
        ring_radius = fill.ring_radius(short) if use_ring else 0
        edge_radius = (
            SMALL_TEXT_EDGE
            if short <= SMALL_TEXT_MAX
            else min(EDGE_MAX, max(DEFAULT_EDGE, round(short * EDGE_RATIO)))
        )  # 按字高自适应外扩，覆盖粗描边抗锯齿过渡带以防 LaMa 残影。
        # 预留去网点卷积与限幅膨胀余量，仅在单行 ROI 上按需模糊，避免整张大图开销。
        pad = max(ring_radius + fill.DESCREEN_PAD, edge_radius + 2)

        pts_all = (
            np.concatenate((box_poly, ext_poly), axis=0)
            if ext_poly is not None
            else box_poly
        )
        rx0 = max(0, int(pts_all[:, 0].min()) - pad)
        ry0 = max(0, int(pts_all[:, 1].min()) - pad)
        rx1 = min(w, int(pts_all[:, 0].max()) + 1 + pad)
        ry1 = min(h, int(pts_all[:, 1].max()) + 1 + pad)
        if rx0 >= rx1 or ry0 >= ry1:
            continue

        roi = np.s_[ry0:ry1, rx0:rx1]
        roi_shape = (ry1 - ry0, rx1 - rx0)
        roi_offset = np.array([rx0, ry0], np.int32)
        sub_writable = writable[roi]
        sub_bgr = crop[roi]

        box_mask = np.zeros(roi_shape, np.uint8)
        cv2.fillConvexPoly(box_mask, box_poly - roi_offset, 255)
        support = (box_mask > 0) & sub_writable  # 框内有效可写核区。
        if np.count_nonzero(support) < 4:
            continue

        if ext_poly is not None:
            ext_mask = np.zeros(roi_shape, np.uint8)
            cv2.fillConvexPoly(ext_mask, ext_poly - roi_offset, 255)
            scope = ((box_mask > 0) | (ext_mask > 0)) & sub_writable  # 含延伸尾区范围。
        else:
            scope = support

        palette = bg_palette.sample(roi, box_mask, ring_radius)
        ys, xs = np.nonzero(scope)
        pix_lab = fill.bgr_to_lab(sub_bgr[ys, xs])
        de, hi = fill.delta_e_otsu(pix_lab, palette, support[ys, xs], min_de=MIN_FG_DE)
        lo = max(MIN_FG_DE, hi * HYSTERESIS_LOW_RATIO)  # 滞后连接低阈值。

        strong = np.zeros(roi_shape, bool)
        strong[ys[de >= hi], xs[de >= hi]] = True
        weak = np.zeros(roi_shape, bool)
        weak[ys[de >= lo], xs[de >= lo]] = True

        # 框内先用强核面积过滤孤立噪点，再通过滞后连接吸收相连的抗锯齿与描边过渡带。
        minimum = max(2, round(short * short * COMPONENT_AREA_RATIO))
        _, strong_labels, strong_stats, _ = cv2.connectedComponentsWithStats(
            (strong & support).astype(np.uint8), connectivity=8
        )
        valid = strong_stats[:, cv2.CC_STAT_AREA] >= minimum
        valid[0] = False
        if not valid.any():
            continue

        weak_count, weak_labels = cv2.connectedComponents(
            (weak & support).astype(np.uint8), connectivity=8
        )
        weak_keep = np.zeros(weak_count, bool)
        # 强前景是弱前景的子集，有效强连通域只会命中非零弱标签。
        weak_keep[weak_labels[valid[strong_labels]]] = True
        if overflow:
            # 外扩框可能覆盖气泡线。膨胀前按本行核心框筛选，八邻域容纳紧贴框边的断笔。
            core = np.zeros(roi_shape, np.uint8)
            points = np.asarray(line["coreBox"], np.int32) - offset - roi_offset
            cv2.fillConvexPoly(core, points, 255)
            linked = np.zeros(weak_count, bool)
            linked[weak_labels[cv2.dilate(core, kernel3) > 0]] = True
            weak_keep &= linked
            if not weak_keep.any():
                continue
        keep = weak_keep[weak_labels]

        tail = (
            _collect_reading_tail(weak, scope, support, keep, kernel3)
            if ext_poly is not None
            else None
        )
        ink = keep.astype(np.uint8) * 255
        if tail is not None:
            ink |= tail
        if use_ring:
            _reclaim_outline_halo(ink, ys, xs, pix_lab, short)

        # 单行先膨胀覆盖抗锯齿边缘再填字形内孔，并用外扩限幅拦截跨底描边向框外白底蔓延；
        # 不做整组填洞，以免把多行间的背景区域糊成实心块。
        ink = fill.fill_holes(cv2.dilate(ink, fill.ellipse(edge_radius)))
        limit_base = box_mask if tail is None else (box_mask | tail)
        limit = cv2.dilate(limit_base, fill.ellipse(edge_radius + 1))
        strokes[roi] |= ink & limit

    strokes &= selected
    if not np.any(strokes):
        return None
    result = np.zeros_like(selection)
    result[y : y + h, x : x + w] = strokes
    return result


class InvalidInpaintOutput(ValueError):
    """模型应答无效时，自动消字可保留本组已完成的填色。"""


def inpaint(image, mask, origin, forward, *, overlay=None):
    """从原图裁取 LaMa 上下文，按掩码顺序返回修复像素。"""
    left, top = origin
    mx, my, w, h = cv2.boundingRect(mask)
    x, y = left + mx, top + my
    margin = max(CONTEXT_MIN, round(max(w, h) * CONTEXT_RATIO))  # 上下文外扩留边。
    x0, y0 = max(0, x - margin), max(0, y - margin)
    x1, y1 = min(image.shape[1], x + w + margin), min(image.shape[0], y + h + margin)
    crop = image[y0:y1, x0:x1]
    # 组范围可能超出推理窗口，掩码和同组填色只复制交集。
    ax, ay = max(left, x0), max(top, y0)
    bx, by = min(left + mask.shape[1], x1), min(top + mask.shape[0], y1)
    source = np.s_[ay - top : by - top, ax - left : bx - left]
    window = np.s_[ay - y0 : by - y0, ax - x0 : bx - x0]
    ch, cw = crop.shape[:2]
    submask = np.zeros((ch, cw), np.uint8)
    submask[window] = mask[source]
    if overlay is not None:
        filled, pixels = overlay
        crop = crop.copy()  # 整页推理图由各组共用。
        valid = filled[source] > 0
        crop[window][valid] = pixels[source][valid, :3]
    scale = min(1.0, INPUT_EDGE / max(ch, cw))  # 超出长边上限时等比缩小送入 LaMa。
    sh, sw = max(1, round(ch * scale)), max(1, round(cw * scale))
    ph, pw = (
        (sh + STRIDE - 1) // STRIDE * STRIDE,
        (sw + STRIDE - 1) // STRIDE * STRIDE,
    )  # 向上对齐模型步长。
    rgb = (
        cv2.resize(crop, (sw, sh), interpolation=cv2.INTER_AREA)[:, :, ::-1].astype(
            np.float32
        )
        / 255
    )
    scaled = (cv2.resize(submask, (sw, sh), interpolation=cv2.INTER_AREA) > 0).astype(
        np.float32
    )
    rgb = cv2.copyMakeBorder(rgb, 0, ph - sh, 0, pw - sw, cv2.BORDER_REFLECT)
    scaled = cv2.copyMakeBorder(scaled, 0, ph - sh, 0, pw - sw, cv2.BORDER_CONSTANT)
    tensor = np.concatenate([rgb.transpose(2, 0, 1), scaled[None]], axis=0)[None]
    try:
        output = forward(tensor)
    except ValueError as error:
        raise InvalidInpaintOutput("Invalid inpaint response") from error
    if output.shape != (1, 3, ph, pw):
        raise InvalidInpaintOutput("Invalid inpaint output")
    restored = output[0].transpose(1, 2, 0)[:sh, :sw, ::-1]
    restored = cv2.resize(restored, (cw, ch), interpolation=cv2.INTER_LINEAR)
    return (restored[submask > 0] * 255).clip(0, 255).round().astype(np.uint8)
