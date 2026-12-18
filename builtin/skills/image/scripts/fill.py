"""二值掩码原语、背景形态分析、纯色平滑填充与原文文字主色提取。

像素数组使用 OpenCV 通道序（3 通道 BGR 或 4 通道 BGRA），返回的文字主色为 3 通道 RGB。
"""

import math

import cv2
import numpy as np

INSET_RATIO, INSET_MIN, INSET_MAX = 0.008, 2, 6  # 气泡选区内缩比例与像素上下限。
COLOR_BIN, COLOR_DISTANCE, FILL_COVERAGE = (
    8,
    12,
    0.80,
)  # 聚类取色分箱步长、容差与透明/实底占比下限。
# 严格纯平背景判据：同时约束覆盖率、内点离散度与空间渐变漂移，防止微渐变 UI 或阴影气泡被误判纯色。
FLAT_COVERAGE, FLAT_DISTANCE = 0.85, 10
FLAT_MAX_STD, FLAT_MAX_DRIFT = 4.2, 6.0
FLAT_MIN_SAMPLES, FLAT_HALF_MIN_SAMPLES = 24, 12
BUBBLE_CORE_COVERAGE = 0.50  # 含文字的气泡中，底色至少占一半才按色差提取笔画。
BUBBLE_INK_DILATE = 2  # 补齐笔画的抗锯齿边缘（像素）。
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

# 局部前景分离常量：供原文文字取色构建界内 CIELAB 背景调色板。
RING_RATIO, RING_MIN, RING_MAX = 0.25, 3, 10  # 外环半径相对行短边比例与上下限。
RING_MIN_SAMPLES = 16  # 局部界内环带有效样本下限。
DESCREEN_KERNEL = (5, 5)  # 复杂底采样前的高斯去网点核，把黑白网点折叠为单一中灰。
DESCREEN_PAD = DESCREEN_KERNEL[0] // 2  # 单行 ROI 预留卷积余量，保证外环采样一致。
PALETTE_BIN, PALETTE_MAX_COLORS, PALETTE_MIN_RATIO, PALETTE_MERGE_DE = (
    16,
    3,
    0.12,
    16.0,
)  # 背景调色板分箱步长、色数上限、占比门槛与合并色差。
DEFAULT_BG_LAB = np.array([[100.0, 0.0, 0.0]], np.float32)  # 无底色样本时回退纯白。

# 文字取色常量：逐行双层剥离描边与黑白稳态吸附。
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


def ellipse(radius):
    """构造奇数尺寸的椭圆形态学核。"""
    return cv2.getStructuringElement(
        cv2.MORPH_ELLIPSE, (2 * radius + 1, 2 * radius + 1)
    )


def fill_holes(mask):
    """填满封闭孔洞，保留外轮廓凹陷与连通外部的字间背景。"""
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    result = np.zeros_like(mask)
    cv2.drawContours(result, contours, -1, 255, cv2.FILLED)
    return result


def _ring_radius(short):
    """按文字行短边计算局部背景采样外环半径（像素）。"""
    return min(RING_MAX, max(RING_MIN, round(short * RING_RATIO)))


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


def _dominant_color(pixels, *, bin_size=COLOR_BIN, distance=COLOR_DISTANCE):
    """在主色分箱邻域内取中位色，抵抗少量离群噪点。"""
    keys, unique_keys, counts = _dominant_bins(pixels, bin_size)
    dominant = unique_keys[int(np.argmax(counts))]  # 像素数最多的主色桶。
    seed = np.median(pixels[keys == dominant], axis=0)
    nearby = pixels[np.max(np.abs(pixels - seed), axis=1) <= distance]
    return _median_color(nearby)


def _has_flat_color(samples, difference, coverage):
    """用所有通道筛选近色像素，只计算 BGR 离散度，避免恒定的透明度稀释噪声。"""
    inliers = np.max(difference, axis=1) <= FLAT_DISTANCE
    if np.mean(inliers) < coverage:
        return False
    return float(np.mean(np.std(samples[inliers, :3], axis=0))) <= FLAT_MAX_STD


def _is_strict_flat(pixels, ys, xs):
    """按覆盖率、内点离散度与横纵空间漂移严格判定样本是否为纯平底色。"""
    samples = pixels.astype(np.float32)
    median = np.median(samples, axis=0)
    target = np.rint(median).astype(np.uint8)
    if len(samples) < FLAT_MIN_SAMPLES:
        return False, target
    if not _has_flat_color(samples, np.abs(samples - median), FLAT_COVERAGE):
        return False, target
    # 局部离散度小的缓慢渐变仍可能横跨整块背景，分别比较上下、左右两半的中位色。
    for axis in (ys, xs):
        half = axis <= np.median(axis)
        count = np.count_nonzero(half)
        if min(count, len(samples) - count) < FLAT_HALF_MIN_SAMPLES:
            continue
        drift = np.median(samples[half], axis=0) - np.median(samples[~half], axis=0)
        if np.max(np.abs(drift)) > FLAT_MAX_DRIFT:
            return False, target
    return True, target


def analyze_background(image, selection, occupied):
    """返回背景类型、目标像素和是否仅允许修改不透明像素。

    采样时排除已占用区域。透明底无需估色，复杂底的目标像素仍供
    原文取色和修复后的透明度恢复使用。
    """
    selected = selection > 0
    ys, xs = np.nonzero(selected & (occupied == 0))
    if not ys.size:
        return "complex", _median_color(image[selected]), False
    background = image[ys, xs]

    opaque_only = False
    if image.shape[2] == 4:
        alpha = background[:, 3]
        if np.mean(alpha <= TRANSPARENT_ALPHA_MAX) >= FILL_COVERAGE:
            return "transparent", None, False
        opaque = alpha == 255
        opaque_only = np.mean(opaque) >= FILL_COVERAGE
        if opaque_only:
            background = background[opaque]
            ys, xs = ys[opaque], xs[opaque]

    solid, target = _is_strict_flat(background, ys, xs)
    return "solid" if solid else "complex", target, opaque_only


def bubble_ink_mask(image, selected, occupied):
    """模型把气泡当成笔画时，只在可写区内按主色色差提取 OCR 框里的文字。"""
    pixels = image[selected]
    if len(pixels) < FLAT_MIN_SAMPLES:
        return None
    target = _dominant_color(pixels)
    samples = pixels.astype(np.float32)
    difference = np.abs(samples - target)
    if not _has_flat_color(samples, difference, BUBBLE_CORE_COVERAGE):
        return None

    ink = np.zeros_like(occupied)
    contrast = np.max(difference[:, :3], axis=1) > COLOR_DISTANCE
    ink[selected] = np.where(contrast, occupied[selected], 0)
    ink = cv2.dilate(ink, ellipse(BUBBLE_INK_DILATE))
    ink[~selected] = 0  # 膨胀不能越过泡缘或半透明边缘。
    return target, ink


def sample_ring_color(image, mask, excluded, fallback, *, opaque_only=False):
    """避开 OCR 框，依次尝试近环、外环和组背景色。"""
    background = (mask == 0) & (excluded == 0)
    if opaque_only:
        background &= image[:, :, 3] == 255
    for radius in CONTOUR_RING_RADII:
        ring = cv2.dilate(mask, ellipse(radius)) > 0
        pixels = image[ring & background]
        if len(pixels):
            return _dominant_color(pixels)
    return fallback


def _bgr_to_lab(pixels_bgr):
    """将 `(N, 3)` uint8 BGR 像素转为 float32 CIELAB。"""
    if not len(pixels_bgr):
        return np.zeros((0, 3), np.float32)
    normalized = pixels_bgr.reshape(-1, 1, 3).astype(np.float32) / 255.0
    return cv2.cvtColor(normalized, cv2.COLOR_BGR2Lab).reshape(-1, 3)


def _extract_palette_lab(pixels_bgr):
    """提取背景样本中最多 3 个显著主色（CIELAB），自然吸收双色纹理与外溢光晕。"""
    keys, unique_keys, counts = _dominant_bins(pixels_bgr, PALETTE_BIN)
    total = len(pixels_bgr)
    palette = []
    for index in np.argsort(-counts, kind="stable"):
        if counts[index] < max(4, total * PALETTE_MIN_RATIO) and palette:
            break
        median_bgr = _median_color(pixels_bgr[keys == unique_keys[index]])
        lab = _bgr_to_lab(median_bgr[None])[0]
        if any(
            float(np.linalg.norm(lab - kept)) < PALETTE_MERGE_DE for kept in palette
        ):
            continue
        palette.append(lab)
        if len(palette) >= PALETTE_MAX_COLORS:
            break
    return np.asarray(palette, np.float32)


def _descreen_bgr(image_bgr, *, opaque_mask=None, fill_bgr=None):
    """对复杂底做 5×5 高斯去网点，避免黑白网点同时落入纯黑与纯白调色板而吞掉文字。"""
    source = image_bgr
    # 实底透明图先用底色填平透明像素，防止卷积把全黑透明区渗入不透明底色边缘。
    if opaque_mask is not None and fill_bgr is not None and not np.all(opaque_mask):
        source = np.where(opaque_mask[:, :, None], image_bgr, fill_bgr)
    return cv2.GaussianBlur(source, DESCREEN_KERNEL, 0)


class _BackgroundPalette:
    """按需提供纯色目标或界内局部外环去网点 CIELAB 背景调色板。"""

    def __init__(
        self,
        image_bgr,
        selection,
        all_boxes,
        *,
        use_ring,
        target,
        opaque_mask=None,
    ):
        """初始化纯色兜底调色板，并记录复杂底局部外环采样所需的界内上下文。"""
        self._image_bgr = image_bgr
        self._selection = selection
        self._all_boxes = all_boxes
        self._use_ring = use_ring  # 仅复杂底按局部外环采样；纯色底直接复用目标底色。
        self._opaque_mask = opaque_mask
        self._fill_bgr = (
            target[:3] if (opaque_mask is not None and target is not None) else None
        )  # 实底透明图去网点前的透明区填补色。
        self._default = (
            _bgr_to_lab(target[:3][None]) if target is not None else DEFAULT_BG_LAB
        )  # 目标单色调色板，缺失时回退白底。
        self._bg_mask = None  # 懒构建的界内无字背景掩码。
        self._fallback_bgr = None  # 小气泡局部外环样本不足时复用一次整区去网点底色。

    @property
    def default_lightness(self):
        """返回默认背景调色板主色的 CIELAB 明度。"""
        return float(self._default[0, 0])

    def sample(self, roi, box_mask, radius):
        """在单行界内局部外环按需去网点采样背景调色板，样本不足时回退整区背景或目标底色。"""
        if not self._use_ring:
            return self._default
        if self._bg_mask is None:
            bg = (self._selection > 0) & (self._all_boxes == 0)
            if self._opaque_mask is not None:
                bg &= self._opaque_mask
            self._bg_mask = bg
        # 仅在选区内部采样背景，小气泡样本不足时复用整区无字底色或目标底色，绝不越界泡外。
        ring = (cv2.dilate(box_mask, ellipse(radius)) > 0) & self._bg_mask[roi]
        if np.count_nonzero(ring) >= RING_MIN_SAMPLES:
            sub_opaque = (
                self._opaque_mask[roi] if self._opaque_mask is not None else None
            )
            pixels = _descreen_bgr(
                self._image_bgr[roi], opaque_mask=sub_opaque, fill_bgr=self._fill_bgr
            )[ring]
        else:
            if self._fallback_bgr is None:
                self._fallback_bgr = _descreen_bgr(
                    self._image_bgr,
                    opaque_mask=self._opaque_mask,
                    fill_bgr=self._fill_bgr,
                )[self._bg_mask]
            pixels = self._fallback_bgr
        if len(pixels) >= RING_MIN_SAMPLES:
            return _extract_palette_lab(pixels)
        return self._default


def _delta_e_otsu(pix_lab, palette, in_support):
    """计算像素相对背景调色板的最小 CIELAB 色差，并在核区内求 Otsu 前景门槛。"""
    de = np.linalg.norm(pix_lab[:, None, :] - palette[None, :, :], axis=-1).min(axis=1)
    de_support = de[in_support]  # 调用方已按文字核或整框保证最少样本数。
    otsu, _ = cv2.threshold(
        np.clip(de_support * 2.0, 0, 255).astype(np.uint8).reshape(-1, 1),
        0,
        255,
        cv2.THRESH_BINARY + cv2.THRESH_OTSU,
    )
    return de, max(TEXT_FG_MIN_DE, otsu / 2.0)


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
def _split_foreground_layers(line_bgrs, line_dists, bg_lightness):
    """按内层骨架深度与背景明度反差，将单块前景像素拆分为 `(core_mask, has_outer_layer)`。"""
    count = len(line_bgrs)
    max_d = max(1.0, float(line_dists.max()))
    if count < TEXT_SPLIT_MIN_SAMPLES:
        return np.ones(count, bool), False
    labs = _bgr_to_lab(line_bgrs)
    sample_idx = np.linspace(
        0, count - 1, min(count, TEXT_SPLIT_SAMPLE_CAP), dtype=np.int32
    )
    c0, c1 = _deterministic_two_means(labs[sample_idx])
    if float(np.linalg.norm(c0 - c1)) < TEXT_SPLIT_MIN_DE:
        return np.ones(count, bool), False
    labels = (
        np.sum((labs - c1) ** 2, axis=1) < np.sum((labs - c0) ** 2, axis=1)
    ).astype(np.int32)
    cnt0, cnt1 = int(np.sum(labels == 0)), int(np.sum(labels == 1))
    if min(cnt0, cnt1) / count < TEXT_SPLIT_MIN_RATIO:
        return np.ones(count, bool), False

    m0, m1 = labels == 0, labels == 1
    norm_dists = line_dists / max_d
    touches = line_dists <= TEXT_EDGE_TOUCH_DIST
    inner0 = float(np.median(norm_dists[m0])) - float(np.mean(touches[m0]))
    inner1 = float(np.median(norm_dists[m1])) - float(np.mean(touches[m1]))
    if abs(inner0 - inner1) >= TEXT_SPLIT_DEPTH_GAP:
        return (m0 if inner0 > inner1 else m1), True
    # 深度接近时（如细深字配宽白晕），优先取与局部底色明度反差更显著的一层。
    gap0 = abs(float(c0[0]) - bg_lightness)
    gap1 = abs(float(c1[0]) - bg_lightness)
    if abs(gap0 - gap1) >= 20.0:
        return (m0 if gap0 > gap1 else m1), True
    return np.ones(count, bool), False


def _pick_line_core(line_bgrs, line_dists, bg_lightness):
    """在单行前景内按距离场深度剥离外层描边或光晕，提取字芯像素。"""
    core_mask, _ = _split_foreground_layers(line_bgrs, line_dists, bg_lightness)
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
    needs_ring = mode == "complex"  # 纯色直接使用目标色，透明底按 Alpha 分离文字。
    bg_palette = _BackgroundPalette(
        src_bgr,
        selection,
        all_boxes,
        use_ring=needs_ring,
        target=target,
        opaque_mask=(src_alpha == 255) if (is_rgba and opaque_only) else None,
    )

    core_chunks = []  # 逐行剥离描边后的稳态字芯像素。
    semi_transparent = is_rgba and not opaque_only and mode != "transparent"
    semi_alpha_cut = (
        min(250, int(target[3]) + SEMI_ALPHA_DELTA) if semi_transparent else 255
    )  # 半透明底上判定前景文字所需的最低 alpha。

    for line in lines:
        core_poly = np.asarray(line["coreBox"], np.int32) - np.array([ox, oy], np.int32)
        box_poly = np.asarray(line["box"], np.int32) - np.array([ox, oy], np.int32)
        # 局部 ROI 至少外扩 1px 保证 distanceTransform 边界与整组画布一致；复杂底预留去网点卷积余量。
        if needs_ring:
            short = max(4.0, min(cv2.minAreaRect(core_poly)[1]))
            radius = _ring_radius(short)
            pad = radius + DESCREEN_PAD
        else:
            radius = 0
            pad = 1
        pts = np.concatenate((box_poly, core_poly), axis=0)
        rx0 = max(0, int(pts[:, 0].min()) - pad)
        ry0 = max(0, int(pts[:, 1].min()) - pad)
        rx1 = min(sw, int(pts[:, 0].max()) + 1 + pad)
        ry1 = min(sh, int(pts[:, 1].max()) + 1 + pad)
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
        support = (core_mask > 0) & box_area  # 收在框内，过小时退回整框。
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

        if alpha_cut is not None:
            fg_full = box_area & (sub_alpha >= alpha_cut)
            bg_lightness = bg_palette.default_lightness
        else:
            palette = bg_palette.sample(roi, box_mask, radius)
            ys, xs = np.nonzero(box_area)
            de, threshold = _delta_e_otsu(
                _bgr_to_lab(sub_bgr[ys, xs]),
                palette,
                support[ys, xs],
            )
            fg_full = np.zeros(roi_shape, bool)
            fg_full[ys[de >= threshold], xs[de >= threshold]] = True
            bg_lightness = float(palette[0, 0])

        fg = fg_full & support
        if np.count_nonzero(fg) < TEXT_MIN_FG:
            continue

        distance = cv2.distanceTransform(
            fg_full.astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        core_chunks.append(_pick_line_core(sub_bgr[fg], distance[fg], bg_lightness))

    if not core_chunks:
        return _fallback_text_color(target)

    ink_bgr = _dominant_color(
        np.concatenate(core_chunks, axis=0),
        bin_size=TEXT_CORE_BIN,
        distance=TEXT_CORE_DISTANCE,
    )
    return _snap_text_rgb(ink_bgr)


def render_fill(image, mask, color):
    """透明底直接清零，纯色底在选区边缘向内平滑混合 1 像素。"""
    result = image.copy()
    selected = mask > 0
    if color is None:  # 透明底没有可供混合的背景色。
        result[selected] = 0
        return result
    result[selected] = color
    # 调用方在选区外预留 CONTEXT_BORDER；贴近画布边沿时沿图内距离渐变，不产生额外透明带。
    distance = cv2.distanceTransform(mask, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
    edge = selected & (distance < TRANSITION_DISTANCE)
    alpha = np.clip((distance[edge] - 0.5) / TRANSITION_WIDTH, 0, 1)[:, None]
    result[edge] = np.floor(
        image[edge] * (1 - alpha) + result[edge] * alpha + 0.5
    ).astype(np.uint8)
    return result


# CG/UI 双色采样与确定性渐变及 Alpha 残影修复常量。
DUAL_COLOR_PAD, DUAL_COLOR_RING_RADIUS = 6, 5  # 双色采样裁窗外扩像素与背景环半径。
GRADIENT_RING_WIDTH = 6  # 线性渐变采样的环带像素宽度。
ALPHA_TEXT_RING_RADIUS, ALPHA_TEXT_MIN_RING = 5, 16  # Alpha 残影检测外环半径与最少环带像素。
ALPHA_TEXT_DELTA, ALPHA_TEXT_MIN_RATIO = 12, 0.04  # 判定 Alpha 通道存在文字痕迹的差值门槛与占比。
ALPHA_INPAINT_RADIUS = 3  # OpenCV 局部流形修补默认邻域半径（像素）。


def sample_text_and_stroke_colors(image_bgr, box_mask):
    """在单列或单框内分离文字字芯主色与可选描边色，返回 `(text_rgb, stroke_rgb | None)`。"""
    h, w = image_bgr.shape[:2]
    ys, xs = np.nonzero(box_mask > 0)
    if ys.size < TEXT_MIN_SUPPORT:
        return [255, 255, 255], None
    y0 = max(0, int(ys.min()) - DUAL_COLOR_PAD)
    y1 = min(h, int(ys.max()) + DUAL_COLOR_PAD + 1)
    x0 = max(0, int(xs.min()) - DUAL_COLOR_PAD)
    x1 = min(w, int(xs.max()) + DUAL_COLOR_PAD + 1)
    sub = image_bgr[y0:y1, x0:x1, :3]
    local_box = box_mask[y0:y1, x0:x1] > 0
    ring = (
        cv2.dilate(local_box.astype(np.uint8) * 255, ellipse(DUAL_COLOR_RING_RADIUS)) > 0
    ) & ~local_box
    bg_pixels = sub[ring]
    palette = (
        _extract_palette_lab(bg_pixels)
        if len(bg_pixels) >= RING_MIN_SAMPLES
        else DEFAULT_BG_LAB
    )
    fg_ys, fg_xs = np.nonzero(local_box)
    pix_bgr = sub[fg_ys, fg_xs]
    de, threshold = _delta_e_otsu(
        _bgr_to_lab(pix_bgr), palette, np.ones(len(pix_bgr), bool)
    )
    fg_sel = de >= threshold
    if np.count_nonzero(fg_sel) < TEXT_MIN_FG:
        bg_med = _median_color(bg_pixels) if len(bg_pixels) else None
        return _fallback_text_color(bg_med), None

    fg_map = np.zeros(local_box.shape, np.uint8)
    fg_map[fg_ys[fg_sel], fg_xs[fg_sel]] = 1
    dist = cv2.distanceTransform(fg_map, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
    fg_bgr = sub[fg_map > 0]
    fg_dist = dist[fg_map > 0]
    core_mask, has_outer = _split_foreground_layers(
        fg_bgr, fg_dist, float(palette[0, 0])
    )
    stroke_rgb = None
    if has_outer and np.count_nonzero(~core_mask) >= TEXT_MIN_FG:
        stroke_bgr = _dominant_color(
            fg_bgr[~core_mask], bin_size=TEXT_CORE_BIN, distance=TEXT_CORE_DISTANCE
        )
        stroke_rgb = _snap_text_rgb(stroke_bgr)
    ink_bgr = _dominant_color(
        fg_bgr[core_mask], bin_size=TEXT_CORE_BIN, distance=TEXT_CORE_DISTANCE
    )
    return _snap_text_rgb(ink_bgr), stroke_rgb


def _interpolate_vertical_gradient(image, mask_bool, ring_width):
    """沿纵轴在掩码左右环带采样中位色并逐行线性插值（水平渐变经转置复用同一实现）。"""
    h, w, ch = image.shape
    ys, xs = np.nonzero(mask_bool)
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    lx0, lx1 = max(0, x0 - ring_width), x0
    rx0, rx1 = x1, min(w, x1 + ring_width)
    known_y, known_c = [], []
    for y in range(max(0, y0 - 2), min(h, y1 + 2)):
        samples = [
            image[y, sx0:sx1][~mask_bool[y, sx0:sx1]]
            for sx0, sx1 in ((lx0, lx1), (rx0, rx1))
            if sx1 > sx0
        ]
        samples = [s for s in samples if len(s)]
        if samples:
            known_y.append(y)
            known_c.append(np.median(np.concatenate(samples, axis=0), axis=0))
    if not known_y:
        return image.copy()
    result = image.copy()
    ky = np.asarray(known_y, np.float32)
    kc = np.asarray(known_c, np.float32)
    for y in range(y0, y1):
        row_mask = mask_bool[y, x0:x1]
        if np.any(row_mask):
            color = np.array([np.interp(y, ky, kc[:, c]) for c in range(ch)], np.float32)
            result[y, x0:x1][row_mask] = np.rint(color).clip(0, 255).astype(np.uint8)
    return result


def fill_linear_gradient(image, mask, *, axis="auto", ring_width=GRADIENT_RING_WIDTH):
    """按掩码周边背景检测水平或垂直线性渐变并插值重建，支持 BGR 与 BGRA。"""
    m = mask > 0
    if not np.any(m):
        return image.copy()
    h, w, ch = image.shape
    ys, xs = np.nonzero(m)
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    if axis == "auto":  # 比较上下环与左右环的中位色差自动选定主渐变轴。
        top = image[max(0, y0 - ring_width) : y0, x0:x1]
        bot = image[y1 : min(h, y1 + ring_width), x0:x1]
        lft = image[y0:y1, max(0, x0 - ring_width) : x0]
        rgt = image[y0:y1, x1 : min(w, x1 + ring_width)]
        v_diff = (
            float(
                np.linalg.norm(
                    np.median(top.reshape(-1, ch), axis=0)
                    - np.median(bot.reshape(-1, ch), axis=0)
                )
            )
            if top.size and bot.size
            else 0.0
        )
        h_diff = (
            float(
                np.linalg.norm(
                    np.median(lft.reshape(-1, ch), axis=0)
                    - np.median(rgt.reshape(-1, ch), axis=0)
                )
            )
            if lft.size and rgt.size
            else 0.0
        )
        axis = "vertical" if v_diff >= h_diff else "horizontal"
    if axis == "vertical":
        return _interpolate_vertical_gradient(image, m, ring_width)
    return _interpolate_vertical_gradient(
        image.swapaxes(0, 1), m.swapaxes(0, 1), ring_width
    ).swapaxes(0, 1)


def detect_alpha_text(image_bgra, mask, *, delta=ALPHA_TEXT_DELTA):
    """检测 BGRA 掩码内是否存在写入 Alpha 通道的文字残影，返回 `(是否命中, 周边底板 Alpha)`。"""
    if image_bgra.shape[2] != 4 or not np.any(mask):
        return False, 255
    m = mask > 0
    ring = (
        cv2.dilate(m.astype(np.uint8) * 255, ellipse(ALPHA_TEXT_RING_RADIUS)) > 0
    ) & ~m
    if np.count_nonzero(ring) < ALPHA_TEXT_MIN_RING:
        return False, 255
    bg_alpha = int(np.rint(np.median(image_bgra[:, :, 3][ring])))
    if bg_alpha <= TRANSPARENT_ALPHA_MAX:
        return False, bg_alpha
    inner_alpha = image_bgra[:, :, 3][m]
    ratio = float(np.mean(np.abs(inner_alpha.astype(np.int32) - bg_alpha) >= delta))
    return ratio >= ALPHA_TEXT_MIN_RATIO, bg_alpha


def inpaint_with_alpha(
    image, mask, *, radius=ALPHA_INPAINT_RADIUS, method="telea", lock_alpha=None
):
    """OpenCV 局部修补；BGRA 同步修复 RGB 与 Alpha 通道（可选锁定底板 Alpha 消除透明鬼影）。"""
    flag = cv2.INPAINT_NS if method == "ns" else cv2.INPAINT_TELEA
    m_u8 = (mask > 0).astype(np.uint8) * 255
    if image.shape[2] == 3:
        return cv2.inpaint(image, m_u8, radius, flag)
    rgb = cv2.inpaint(image[:, :, :3], m_u8, radius, flag)
    if lock_alpha is not None:
        alpha = image[:, :, 3].copy()
        alpha[m_u8 > 0] = int(lock_alpha)
    else:
        alpha = cv2.inpaint(image[:, :, 3], m_u8, radius, flag)
    return np.dstack((rgb, alpha))
