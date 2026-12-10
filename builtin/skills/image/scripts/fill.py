"""二值选区内缩、背景形态判定、纯色平滑填充与原文文字主色提取。

像素数组使用 OpenCV 通道序（3 通道 BGR 或 4 通道 BGRA），返回的文字主色为 3 通道 RGB。
"""

import math

import cv2
import numpy as np
from repair import ellipse, fill_holes

INSET_RATIO, INSET_MIN, INSET_MAX = 0.008, 2, 6  # 气泡选区内缩比例与像素上下限。
COLOR_BIN, COLOR_DISTANCE, FILL_COVERAGE = (
    8,
    12,
    0.80,
)  # 纯色判定分箱步长、容差与占比下限。
TRANSPARENT_ALPHA_MAX, VISIBLE_TEXT_ALPHA, OPAQUE_TEXT_ALPHA = (
    16,
    32,
    96,
)  # 透明底与可见文字 alpha 门槛。
SEMI_ALPHA_DELTA = 24  # 半透明底上前景相对底色的最小 alpha 增量。
CONTOUR_RING_RADII = (4, 8)  # 优先取邻近底色，近环被文字占满时扩大取样范围。
TRANSITION_WIDTH = 1.0  # 纯色填充边缘向内平滑混合宽度。
TRANSITION_DISTANCE = 0.5 + TRANSITION_WIDTH  # 向内平滑混合的距离上限（像素）。
CONTEXT_BORDER = math.ceil(
    TRANSITION_DISTANCE
)  # 调用方裁窗预留的边界像素，确保边缘距离场准确。

# 文字取色常量：界内调色板、逐行双层剥离描边与黑白稳态吸附。
TEXT_RING_RATIO, TEXT_RING_MIN, TEXT_RING_MAX = (
    0.25,
    3,
    10,
)  # 外环半径相对行短边比例与上下限。
TEXT_RING_MIN_SAMPLES = 16  # 局部界内环带有效样本下限。
PALETTE_BIN, PALETTE_MAX_COLORS, PALETTE_MIN_RATIO, PALETTE_MERGE_DE = (
    16,
    3,
    0.12,
    16.0,
)  # 背景调色板分箱步长、色数上限、占比门槛与合并色差。
TEXT_FG_MIN_DE, TEXT_MIN_SUPPORT, TEXT_MIN_FG = 12.0, 8, 6  # 前景最小色差与样本数门槛。
TEXT_SPLIT_MIN_SAMPLES, TEXT_SPLIT_SAMPLE_CAP = 20, 2000  # 单行双层聚类样本门槛与上限。
TEXT_SPLIT_MIN_DE, TEXT_SPLIT_MIN_RATIO, TEXT_SPLIT_DEPTH_GAP = (
    24.0,
    0.06,
    0.08,
)  # 描边剥离的最小簇色差、子簇占比与内外深度差门槛。
TEXT_EDGE_TOUCH_DIST = 1.5  # 贴近背景外缘的距离阈值（像素）。
TEXT_THICK_STROKE_DIST, TEXT_CORE_DIST_PCT = (
    2.5,
    50,
)  # 仅较粗笔画去外缘过渡，保留细字笔画。
TEXT_CORE_BIN, TEXT_CORE_DISTANCE = 12, 18  # 字芯主色分箱步长与容差。
SNAP_BLACK_L, SNAP_BLACK_C = (
    24.0,
    20.0,
)  # 极暗低彩度吸附纯黑，消除扫图发灰与 JPEG 4:2:0 底色溢色。
SNAP_WHITE_L, SNAP_WHITE_C = 84.0, 12.0  # 极亮低彩度吸附纯白。


def inset_radius(width, height):
    """按气泡外接尺寸计算内缩半径（像素）。"""
    return max(INSET_MIN, min(INSET_MAX, round(min(width, height) * INSET_RATIO)))


def _median_color(pixels):
    """把颜色中位数舍入到原图像素格式。"""
    return np.median(pixels, axis=0).round().astype(np.uint8)


def median_luma(pixels):
    """计算 BGR 像素样本的中位灰度亮度（0–255）。"""
    return np.median(cv2.cvtColor(pixels.reshape(-1, 1, 3), cv2.COLOR_BGR2GRAY))


def _dominant_bins(pixels_u8, bin_size):
    """将像素量化到 1D 词典序桶编号，返回 `(桶编号, 升序唯一桶, 对应计数)`。"""
    bins = (pixels_u8 // bin_size).astype(np.int32)
    stride = 255 // bin_size + 1
    keys = bins[:, 0]
    for channel in range(1, bins.shape[1]):
        keys = keys * stride + bins[:, channel]
    if bins.shape[1] == 3:
        # 3 通道桶空间不超过 32^3，用 bincount O(N) 计数；4 通道达百万级改用 1D unique 控内存。
        counts = np.bincount(keys)
        active = np.flatnonzero(counts)
        return keys, active, counts[active]
    unique_keys, counts = np.unique(keys, return_counts=True)
    return keys, unique_keys, counts


def _cluster_background(pixels, *, bin_size=COLOR_BIN, distance=COLOR_DISTANCE):
    """在主色分箱邻域内统计覆盖率，判断样本是否可视为纯色。"""
    keys, unique_keys, counts = _dominant_bins(pixels, bin_size)
    dominant = unique_keys[int(np.argmax(counts))]
    pixels = pixels.astype(np.int16)
    seed = np.median(pixels[keys == dominant], axis=0)
    nearby = pixels[np.max(np.abs(pixels - seed), axis=1) <= distance]
    color = _median_color(nearby)
    coverage = float(np.mean(np.max(np.abs(pixels - color), axis=1) <= distance))
    return coverage >= FILL_COVERAGE, color


def analyze_background(image, selection, text_mask):
    """判定选区消字背景形态并返回 `(mode, target_pixel, opaque_only)`。

    - 3 通道不透明图：直接按主色聚簇在 `fill` 与 `lama` 间分流。
    - 4 通道透明图：先识别全透明底（`transparent`）与实底占优区（`opaque_only=True`，只改写不透明像素）；
      其余半透明背景按 4 通道聚簇确定填充或修复后的目标 alpha。
    """
    selected = selection > 0
    background = image[selected & (text_mask == 0)]
    if not len(background):
        return "lama", _median_color(image[selected]), False

    opaque_only = False
    if image.shape[2] == 4:
        alpha = background[:, 3]
        if np.mean(alpha <= TRANSPARENT_ALPHA_MAX) >= FILL_COVERAGE:
            return "transparent", None, False
        opaque = alpha == 255
        opaque_only = np.mean(opaque) >= FILL_COVERAGE
        if opaque_only:
            background = background[opaque]

    use_fill, target = _cluster_background(background)
    if not use_fill and image.shape[2] == 4:
        target[3] = np.median(background[:, 3]).round()
    return "fill" if use_fill else "lama", target, opaque_only


def sample_ring_color(image, mask, excluded, fallback, *, opaque_only=False):
    """避开 OCR 框，依次尝试近环、外环和组背景色。"""
    background = (mask == 0) & (excluded == 0)
    if opaque_only:
        background &= image[:, :, 3] == 255
    for radius in CONTOUR_RING_RADII:
        ring = cv2.dilate(mask, ellipse(radius)) > 0
        pixels = image[ring & background]
        if len(pixels):
            _, color = _cluster_background(pixels)
            return color
    return fallback


def _bgr_to_lab(pixels_bgr):
    """将 `(N, 3)` uint8 BGR 像素转为 float32 CIELAB。"""
    if not len(pixels_bgr):
        return np.zeros((0, 3), np.float32)
    normalized = pixels_bgr.reshape(-1, 1, 3).astype(np.float32) / 255.0
    return cv2.cvtColor(normalized, cv2.COLOR_BGR2Lab).reshape(-1, 3)


def _background_palette_lab(pixels_bgr):
    """提取外环最多 3 个显著背景主色（CIELAB），自然吸收双色纹理与外溢光晕。"""
    keys, unique_keys, counts = _dominant_bins(pixels_bgr, PALETTE_BIN)
    pixels = pixels_bgr.astype(np.int16)
    total = len(pixels_bgr)
    palette = []
    for index in np.argsort(-counts, kind="stable"):
        if counts[index] < max(4, total * PALETTE_MIN_RATIO) and palette:
            break
        median_bgr = _median_color(pixels[keys == unique_keys[index]])
        lab = _bgr_to_lab(median_bgr[None])[0]
        if any(
            float(np.linalg.norm(lab - kept)) < PALETTE_MERGE_DE for kept in palette
        ):
            continue
        palette.append(lab)
        if len(palette) >= PALETTE_MAX_COLORS:
            break
    return np.asarray(palette, np.float32)


def _deterministic_two_means(points):
    """确定性 2-means 聚类，以最远两极点初始化，保证相同图像跨次运行结果逐位一致。"""
    mean = points.mean(axis=0)
    c0 = points[int(np.argmax(np.sum((points - mean) ** 2, axis=1)))]
    c1 = points[int(np.argmax(np.sum((points - c0) ** 2, axis=1)))]
    for _ in range(12):
        assign = np.sum((points - c1) ** 2, axis=1) < np.sum((points - c0) ** 2, axis=1)
        if not np.any(assign) or np.all(assign):
            break
        next_c0 = points[~assign].mean(axis=0)
        next_c1 = points[assign].mean(axis=0)
        if np.allclose(c0, next_c0, atol=0.25) and np.allclose(c1, next_c1, atol=0.25):
            return next_c0, next_c1
        c0, c1 = next_c0, next_c1
    return c0, c1


def _fallback_text_color(target):
    """无可用前景像素时，按背景亮度回退到高对比纯黑或纯白。"""
    if target is None:
        return [0, 0, 0]
    return [0, 0, 0] if median_luma(target[:3]) >= 128 else [255, 255, 255]


def _pick_line_core(line_bgrs, line_dists, bg_lightness):
    """在单行前景内剥离外环描边/白晕，避免跨行混合距离场导致细笔画被误判。"""
    count = len(line_bgrs)
    max_d = max(1.0, float(line_dists.max()))
    core_mask = np.ones(count, bool)
    if count >= TEXT_SPLIT_MIN_SAMPLES:
        labs = _bgr_to_lab(line_bgrs)
        sample_idx = np.linspace(
            0, count - 1, min(count, TEXT_SPLIT_SAMPLE_CAP), dtype=np.int32
        )
        c0, c1 = _deterministic_two_means(labs[sample_idx])
        if float(np.linalg.norm(c0 - c1)) >= TEXT_SPLIT_MIN_DE:
            labels = (
                np.sum((labs - c1) ** 2, axis=1) < np.sum((labs - c0) ** 2, axis=1)
            ).astype(np.int32)
            cnt0, cnt1 = int(np.sum(labels == 0)), int(np.sum(labels == 1))
            if min(cnt0, cnt1) / count >= TEXT_SPLIT_MIN_RATIO:
                m0, m1 = labels == 0, labels == 1
                norm_dists = line_dists / max_d
                touches = line_dists <= TEXT_EDGE_TOUCH_DIST
                inner0 = float(np.median(norm_dists[m0])) - float(np.mean(touches[m0]))
                inner1 = float(np.median(norm_dists[m1])) - float(np.mean(touches[m1]))
                if abs(inner0 - inner1) >= TEXT_SPLIT_DEPTH_GAP:
                    core_mask = m0 if inner0 > inner1 else m1
                else:
                    # 深度接近时（如细深字配宽白晕），优先取与局部底色明度反差更显著的一层。
                    gap0 = abs(float(c0[0]) - bg_lightness)
                    gap1 = abs(float(c1[0]) - bg_lightness)
                    if abs(gap0 - gap1) >= 20.0:
                        core_mask = m0 if gap0 > gap1 else m1

    core_bgrs = line_bgrs[core_mask]
    core_dists = line_dists[core_mask]
    # 仅粗笔画去外缘过渡，细笔画（1-2px）保留全部字芯像素以免被滤空。
    if len(core_bgrs) >= 12 and float(core_dists.max()) >= TEXT_THICK_STROKE_DIST:
        d_cut = np.percentile(core_dists, TEXT_CORE_DIST_PCT)
        deep = core_dists >= d_cut
        if np.count_nonzero(deep) >= TEXT_MIN_FG:
            core_bgrs = core_bgrs[deep]
    return core_bgrs


def _snap_text_rgb(ink_bgr):
    """对极暗/极亮低彩度字色吸附纯黑或纯白，返回 RGB 三元组。"""
    lightness, a_val, b_val = _bgr_to_lab(ink_bgr[None])[0]
    chroma = math.hypot(float(a_val), float(b_val))
    lightness = float(lightness)
    if lightness < SNAP_BLACK_L and chroma < SNAP_BLACK_C:
        return [0, 0, 0]
    if lightness > SNAP_WHITE_L and chroma < SNAP_WHITE_C:
        return [255, 255, 255]
    return ink_bgr[::-1].tolist()


def sample_text_color(
    original,
    selection,
    lines,
    origin,
    all_boxes,
    *,
    mode,
    target,
    opaque_only,
):
    """提取区域内原文文字的稳态字芯 RGB 颜色。

    - 透明与半透明底优先以显著不透明像素作为前景，避免脱离底层画面误判。
    - 界内背景调色板严格限定在 `selection` 内，避免小气泡越界采到泡外深色背景。
    - 在单行内部独立完成双层描边/白晕剥离，避免跨行混合距离变换拉偏细字拓扑。
    """
    sh, sw = selection.shape[:2]
    is_rgba = original.shape[2] == 4
    ox, oy = origin
    src_bgr = original[:, :, :3]
    src_alpha = original[:, :, 3] if is_rgba else None
    target_lab = (
        _bgr_to_lab(target[:3][None])
        if target is not None
        else np.array([[100.0, 0.0, 0.0]], np.float32)
    )
    needs_ring = (
        mode == "lama"
    )  # 仅复杂底按外环采样局部背景调色板；纯色用 target，透明底走 alpha。
    in_selection_bg = None  # 复杂底且按颜色分离时懒计算整组无字底色。
    fallback_bg_pixels = None  # 小气泡局部外环样本不足时复用一次整组无字底色。

    core_chunks = []  # 逐行剥离描边后的稳态字芯像素。
    semi_transparent = is_rgba and not opaque_only and mode != "transparent"
    semi_alpha_cut = (
        min(250, int(target[3]) + SEMI_ALPHA_DELTA)
        if semi_transparent and target is not None
        else 255
    )

    for line in lines:
        core_poly = np.asarray(line["coreBox"], np.int32) - np.array([ox, oy], np.int32)
        box_poly = np.asarray(line["box"], np.int32) - np.array([ox, oy], np.int32)
        # 局部 ROI 至少外扩 1px 保证 distanceTransform 边界与整组画布一致；复杂底扩至外环半径。
        if needs_ring:
            short = max(4.0, min(cv2.minAreaRect(core_poly)[1]))
            ring_radius = min(
                TEXT_RING_MAX, max(TEXT_RING_MIN, round(short * TEXT_RING_RATIO))
            )
            pad = ring_radius
        else:
            ring_radius = 0
            pad = 1
        pts_x = np.concatenate((box_poly[:, 0], core_poly[:, 0]))
        pts_y = np.concatenate((box_poly[:, 1], core_poly[:, 1]))
        rx0 = max(0, int(pts_x.min()) - pad)
        ry0 = max(0, int(pts_y.min()) - pad)
        rx1 = min(sw, int(pts_x.max()) + 1 + pad)
        ry1 = min(sh, int(pts_y.max()) + 1 + pad)
        if rx0 >= rx1 or ry0 >= ry1:
            continue
        roi = np.s_[ry0:ry1, rx0:rx1]
        roi_shape = (ry1 - ry0, rx1 - rx0)
        offset = np.array([rx0, ry0], np.int32)
        sub_selection = selection[roi] > 0
        sub_bgr = src_bgr[roi]
        sub_alpha = src_alpha[roi] if is_rgba else None

        core_mask = np.zeros(roi_shape, np.uint8)
        cv2.fillConvexPoly(core_mask, core_poly - offset, 255)
        box_mask = np.zeros(roi_shape, np.uint8)
        cv2.fillConvexPoly(box_mask, box_poly - offset, 255)

        box_area = (box_mask > 0) & sub_selection
        support = (core_mask > 0) & sub_selection
        if np.count_nonzero(support) < TEXT_MIN_SUPPORT:
            support = box_area
        if np.count_nonzero(support) < TEXT_MIN_SUPPORT:
            continue

        # 透明或半透明底上若存在足够不透明像素，直接按 alpha 门槛分离前景。
        alpha_cut = None
        if mode == "transparent":
            alpha_cut = (
                OPAQUE_TEXT_ALPHA
                if np.count_nonzero(support & (sub_alpha >= OPAQUE_TEXT_ALPHA))
                >= TEXT_MIN_SUPPORT
                else VISIBLE_TEXT_ALPHA + 1
            )
        elif (
            semi_transparent
            and np.count_nonzero(support & (sub_alpha >= semi_alpha_cut))
            >= TEXT_MIN_SUPPORT
        ):
            alpha_cut = semi_alpha_cut

        palette = target_lab
        if alpha_cut is not None:
            fg_full = box_area & (sub_alpha >= alpha_cut)
        else:
            if needs_ring:
                if in_selection_bg is None:
                    in_selection_bg = (selection > 0) & (all_boxes == 0)
                    if is_rgba and opaque_only:
                        in_selection_bg &= src_alpha == 255
                # 仅在选区内部采样背景，小气泡样本不足时复用整区无字底色或 target，绝不越界泡外。
                inner_ring = (
                    cv2.dilate(box_mask, ellipse(ring_radius)) > 0
                ) & in_selection_bg[roi]
                if np.count_nonzero(inner_ring) >= TEXT_RING_MIN_SAMPLES:
                    ring_pixels = sub_bgr[inner_ring]
                else:
                    if fallback_bg_pixels is None:
                        fallback_bg_pixels = src_bgr[in_selection_bg]
                    ring_pixels = fallback_bg_pixels
                if len(ring_pixels) >= TEXT_RING_MIN_SAMPLES:
                    palette = _background_palette_lab(ring_pixels)

            ys, xs = np.nonzero(box_area)
            if len(ys) < TEXT_MIN_SUPPORT:
                continue
            de = np.linalg.norm(
                _bgr_to_lab(sub_bgr[ys, xs])[:, None, :] - palette[None, :, :], axis=-1
            ).min(axis=1)
            in_support = support[ys, xs]
            de_support = (
                de[in_support]
                if np.count_nonzero(in_support) >= TEXT_MIN_SUPPORT
                else de
            )
            otsu, _ = cv2.threshold(
                np.clip(de_support * 2.0, 0, 255).astype(np.uint8).reshape(-1, 1),
                0,
                255,
                cv2.THRESH_BINARY + cv2.THRESH_OTSU,
            )
            threshold = max(TEXT_FG_MIN_DE, otsu / 2.0)
            fg_full = np.zeros(roi_shape, bool)
            fg_full[ys[de >= threshold], xs[de >= threshold]] = True

        fg = fg_full & support
        if np.count_nonzero(fg) < TEXT_MIN_FG:
            continue

        distance = cv2.distanceTransform(
            fg_full.astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        core_chunks.append(
            _pick_line_core(sub_bgr[fg], distance[fg], float(palette[0, 0]))
        )

    if not core_chunks:
        return _fallback_text_color(target)

    _, ink_bgr = _cluster_background(
        np.concatenate(core_chunks, axis=0),
        bin_size=TEXT_CORE_BIN,
        distance=TEXT_CORE_DISTANCE,
    )
    return _snap_text_rgb(ink_bgr)


def render_fill(image, mask, color):
    """向选区填充纯色（BGR 或 BGRA），并在选区外缘向内平滑混合 1 像素。"""
    result = image.copy()
    selected = mask > 0
    result[selected] = color
    # 调用方在选区外预留 CONTEXT_BORDER；贴近画布边沿时沿图内距离渐变，不产生额外透明带。
    distance = cv2.distanceTransform(mask, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
    edge = selected & (distance < TRANSITION_DISTANCE)
    alpha = np.clip((distance[edge] - 0.5) / TRANSITION_WIDTH, 0, 1)[:, None]
    result[edge] = np.floor(
        image[edge] * (1 - alpha) + result[edge] * alpha + 0.5
    ).astype(np.uint8)
    return result
