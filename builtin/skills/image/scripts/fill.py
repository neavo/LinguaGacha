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
TRANSITION_DISTANCE = 0.5 + TRANSITION_WIDTH
CONTEXT_BORDER = math.ceil(TRANSITION_DISTANCE)

# 文字取色常量：外环调色板、双层拓扑剥离描边与黑白稳态吸附。
TEXT_RING_RATIO, TEXT_RING_MIN, TEXT_RING_MAX = (
    0.25,
    3,
    10,
)  # 外环半径相对行短边比例与上下限。
TEXT_RING_MIN_SAMPLES = 16  # 局部外环有效样本下限。
PALETTE_BIN, PALETTE_MAX_COLORS, PALETTE_MIN_RATIO, PALETTE_MERGE_DE = 16, 3, 0.12, 16.0
TEXT_FG_MIN_DE, TEXT_MIN_SUPPORT, TEXT_MIN_FG = 12.0, 8, 6  # 前景最小色差与样本数门槛。
TEXT_SPLIT_MIN_SAMPLES, TEXT_SPLIT_SAMPLE_CAP = 24, 4000  # 双层聚类样本门槛与上限。
TEXT_SPLIT_MIN_DE, TEXT_SPLIT_MIN_RATIO, TEXT_SPLIT_DEPTH_GAP = 24.0, 0.06, 0.12
TEXT_EDGE_TOUCH_DIST = 1.5  # 贴近背景外缘的距离阈值（像素）。
TEXT_CORE_DIST_PCT, TEXT_CORE_GRAD_PCT = 50, 65  # 字芯采样深度与低梯度分位门槛。
TEXT_CORE_BIN, TEXT_CORE_DISTANCE = 12, 18  # 字芯主色分箱步长与容差。
SNAP_BLACK_L, SNAP_BLACK_C = (
    24.0,
    20.0,
)  # 极暗低彩度吸附纯黑，消除扫图发灰与 JPEG 4:2:0 底色溢色。
SNAP_WHITE_L, SNAP_WHITE_C = 84.0, 12.0  # 极亮低彩度吸附纯白。


def inset_selection(mask):
    """填满文字与装饰留下的孔洞，再从气泡边缘内缩。"""
    filled = fill_holes(mask)
    _, _, w, h = cv2.boundingRect(filled)
    inset = max(INSET_MIN, min(INSET_MAX, round(min(w, h) * INSET_RATIO)))
    return cv2.erode(filled, ellipse(inset))


def _median_color(pixels):
    """把颜色中位数舍入到原图像素格式。"""
    return np.median(pixels, axis=0).round().astype(np.uint8)


def median_luma(pixels):
    """计算 BGR 像素样本的中位灰度亮度（0–255）。"""
    return np.median(cv2.cvtColor(pixels.reshape(-1, 1, 3), cv2.COLOR_BGR2GRAY))


def _cluster_background(pixels, *, bin_size=COLOR_BIN, distance=COLOR_DISTANCE):
    """在主色分箱邻域内统计覆盖率，判断样本是否可视为纯色。"""
    pixels = pixels.astype(np.int16)
    _, inverse, counts = np.unique(
        pixels // bin_size, axis=0, return_inverse=True, return_counts=True
    )
    seed = np.median(pixels[inverse == np.argmax(counts)], axis=0)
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
    pixels = pixels_bgr.astype(np.int16)
    _, inverse, counts = np.unique(
        pixels // PALETTE_BIN, axis=0, return_inverse=True, return_counts=True
    )
    total = len(pixels_bgr)
    palette = []
    for index in np.argsort(-counts, kind="stable"):
        if counts[index] < max(4, total * PALETTE_MIN_RATIO) and palette:
            break
        median_bgr = _median_color(pixels[inverse == index])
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
    - 纯色底直接使用已确认的 `target` 背景色；复杂底取完整字框 `box` 外环多模态调色板，
      在单次 `box` 区域 CIELAB 色差计算中同时分离前景与外扩深度支撑。
    - 对前景执行距离变换与确定性 2-means 拓扑分层，剥离外环描边/光晕并滤除高梯度抗锯齿边缘。
    - 对极暗/极亮低彩度颜色吸附到纯黑或纯白，避免黑白漫扫图发灰与 JPEG 4:2:0 底色溢色。
    """
    shape = selection.shape[:2]
    is_rgba = original.shape[2] == 4
    ox, oy = origin
    src_bgr = original[:, :, :3]
    gray = cv2.cvtColor(src_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    grad_mag = np.hypot(
        cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3),
        cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3),
    )  # 抗锯齿边缘梯度幅值，用于取芯时过滤混合过渡像素。
    target_lab = (
        _bgr_to_lab(target[:3][None])
        if target is not None
        else np.array([[100.0, 0.0, 0.0]], np.float32)
    )

    fg_bgrs, fg_dists, fg_norm_dists, fg_touches, fg_grads = [], [], [], [], []
    semi_transparent = is_rgba and not opaque_only and mode != "transparent"
    semi_alpha_cut = (
        min(250, int(target[3]) + SEMI_ALPHA_DELTA)
        if semi_transparent and target is not None
        else 255
    )

    for line in lines:
        core_poly = np.asarray(line["coreBox"], np.int32) - np.array([ox, oy], np.int32)
        box_poly = np.asarray(line["box"], np.int32) - np.array([ox, oy], np.int32)
        core_mask = np.zeros(shape, np.uint8)
        cv2.fillConvexPoly(core_mask, core_poly, 255)
        box_mask = np.zeros(shape, np.uint8)
        cv2.fillConvexPoly(box_mask, box_poly, 255)

        box_area = (box_mask > 0) & (selection > 0)
        support = (core_mask > 0) & (selection > 0)
        if np.count_nonzero(support) < TEXT_MIN_SUPPORT:
            support = box_area
        if np.count_nonzero(support) < TEXT_MIN_SUPPORT:
            continue

        # 透明或半透明底上若存在足够不透明像素，直接按 alpha 门槛分离前景。
        alpha_cut = None
        if mode == "transparent":
            alpha = original[:, :, 3]
            alpha_cut = (
                OPAQUE_TEXT_ALPHA
                if np.count_nonzero(support & (alpha >= OPAQUE_TEXT_ALPHA))
                >= TEXT_MIN_SUPPORT
                else VISIBLE_TEXT_ALPHA + 1
            )
        elif (
            semi_transparent
            and np.count_nonzero(support & (original[:, :, 3] >= semi_alpha_cut))
            >= TEXT_MIN_SUPPORT
        ):
            alpha_cut = semi_alpha_cut

        if alpha_cut is not None:
            fg_full = box_area & (original[:, :, 3] >= alpha_cut)
        else:
            if mode == "fill":
                palette = target_lab  # 纯色底已确认，避免外环越界采样气泡边框线。
            else:
                short = max(4.0, min(cv2.minAreaRect(core_poly)[1]))
                ring_radius = min(
                    TEXT_RING_MAX, max(TEXT_RING_MIN, round(short * TEXT_RING_RATIO))
                )
                ring = (cv2.dilate(box_mask, ellipse(ring_radius)) > 0) & (
                    all_boxes == 0
                )
                if is_rgba and opaque_only:
                    ring &= original[:, :, 3] == 255
                # 优先取选区内部外环以避开气泡边框，样本不足时回退完整外环。
                inner_ring = ring & (selection > 0)
                ring_pixels = src_bgr[
                    inner_ring
                    if np.count_nonzero(inner_ring) >= TEXT_RING_MIN_SAMPLES
                    else ring
                ]
                palette = (
                    _background_palette_lab(ring_pixels)
                    if len(ring_pixels) >= TEXT_RING_MIN_SAMPLES
                    else target_lab
                )

            # 单次计算完整字框内 CIELAB 色差，再以紧包框子集求 Otsu 阈值。
            ys, xs = np.nonzero(box_area)
            if len(ys) < TEXT_MIN_SUPPORT:
                continue
            de = np.linalg.norm(
                _bgr_to_lab(src_bgr[ys, xs])[:, None, :] - palette[None, :, :], axis=-1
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
            fg_full = np.zeros(shape, bool)
            fg_full[ys[de >= threshold], xs[de >= threshold]] = True

        fg = fg_full & support
        if np.count_nonzero(fg) < TEXT_MIN_FG:
            continue

        distance = cv2.distanceTransform(
            fg_full.astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )  # 像素到背景外缘的欧氏距离，字芯显著大于外环描边。
        d_values = distance[fg]
        max_d = max(1.0, float(d_values.max()))
        fg_bgrs.append(src_bgr[fg])
        fg_dists.append(d_values)
        fg_norm_dists.append(d_values / max_d)
        fg_touches.append(d_values <= TEXT_EDGE_TOUCH_DIST)
        fg_grads.append(grad_mag[fg])

    if not fg_bgrs:
        return _fallback_text_color(target)

    bgrs = np.concatenate(fg_bgrs, axis=0)
    dists = np.concatenate(fg_dists, axis=0)
    norm_dists = np.concatenate(fg_norm_dists, axis=0)
    touches = np.concatenate(fg_touches, axis=0)
    grads = np.concatenate(fg_grads, axis=0)
    labs = _bgr_to_lab(bgrs)

    count = len(bgrs)
    core_indices = np.arange(count)
    # 前景存在显著双色层时，按「归一化深度 - 背景接触率」挑出内嵌字芯，剥离外环描边或光晕。
    if count >= TEXT_SPLIT_MIN_SAMPLES:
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
                inner0 = float(np.median(norm_dists[m0])) - float(np.mean(touches[m0]))
                inner1 = float(np.median(norm_dists[m1])) - float(np.mean(touches[m1]))
                if abs(inner0 - inner1) >= TEXT_SPLIT_DEPTH_GAP:
                    core_indices = np.flatnonzero(
                        labels == (0 if inner0 > inner1 else 1)
                    )

    core_bgrs = bgrs[core_indices]
    core_dists = dists[core_indices]
    core_grads = grads[core_indices]
    if len(core_bgrs) >= 12:
        d_cut = np.percentile(core_dists, TEXT_CORE_DIST_PCT)
        g_cut = np.percentile(core_grads, TEXT_CORE_GRAD_PCT)
        pure = (core_dists >= d_cut) & (core_grads <= g_cut)
        if np.count_nonzero(pure) >= TEXT_MIN_FG:
            core_bgrs = core_bgrs[pure]
        elif np.count_nonzero(core_dists >= d_cut) >= TEXT_MIN_FG:
            core_bgrs = core_bgrs[core_dists >= d_cut]

    _, ink_bgr = _cluster_background(
        core_bgrs, bin_size=TEXT_CORE_BIN, distance=TEXT_CORE_DISTANCE
    )
    lightness, a_val, b_val = _bgr_to_lab(ink_bgr[None])[0]
    chroma = math.hypot(float(a_val), float(b_val))
    lightness = float(lightness)
    if lightness < SNAP_BLACK_L and chroma < SNAP_BLACK_C:
        return [0, 0, 0]
    if lightness > SNAP_WHITE_L and chroma < SNAP_WHITE_C:
        return [255, 255, 255]
    return ink_bgr[::-1].tolist()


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
