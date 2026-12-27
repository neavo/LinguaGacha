"""二值掩码原语、背景形态分析、纯色平滑填充与原文文字主色提取。

像素数组使用 OpenCV 通道序（3 通道 BGR 或 4 通道 BGRA），返回的文字主色为 3 通道 RGB。
"""

import math
from dataclasses import dataclass

import cv2
import numpy as np

INSET_RATIO, INSET_MIN, INSET_MAX = 0.008, 2, 6  # 气泡选区内缩比例与像素上下限。
COLOR_BIN, COLOR_DISTANCE, FILL_COVERAGE = (
    8,
    12,
    0.80,
)  # 聚类取色分箱步长、容差与透明/实底占比下限。
# 严格纯平背景判据：同时约束覆盖率、内点离散度与空间渐变漂移，防止微渐变 UI 或阴影气泡被误判纯色。
FLAT_COVERAGE, FLAT_DISTANCE = 0.85, 10  # 纯平内点占比下限与单通道容差。
FLAT_MAX_STD, FLAT_MAX_DRIFT = 4.2, 6.0  # 内点 BGR 离散度上限与半区中位漂移上限。
FLAT_MIN_SAMPLES, FLAT_HALF_MIN_SAMPLES = 24, 12  # 纯平判定总样本与单半区样本下限。
# 气泡腹地纯平与保外晕填色常量：剥离外缘彩色内晕与黑框渗入，同时拦截顶部渐变框误判纯平。
CORE_STRIP_MAX, CORE_STRIP_RATIO = (
    10,
    0.25,
)  # 腹地采样剥离外缘的最大像素与相对内切半径比例。
CORE_MAX_FULL_DRIFT = 12.0  # 整区横纵漂移超限时交由 1D 渐变判定，避免抹平顶部渐变框。
CORE_FILL_DISTANCE = 16  # 腹地同色连通域扩展色差容差（保护外晕与黑框）。
CORE_TEXT_PAD = 2  # 泡内文字包络外扩像素，确保笔画抗锯齿边缘完全落入内芯填色区。
CORE_TRANSITION_WIDTH = 2.0  # 保外晕内芯填色边缘向内柔化混合宽度（像素）。
# 封闭气泡 1D 单轴平滑渐变常量：复用纯平覆盖率与离散度门槛，拦住纹理、网点与速度线误判。
GRADIENT_STRIP_MAX, GRADIENT_STRIP_RATIO = 6, 0.15  # 渐变拟合轻剥外缘的最大像素与比例。
GRADIENT_MIN_AXIS_SAMPLES = 4  # 单行/单列至少有 4 个无字像素才纳入轴向中位曲线。
GRADIENT_MIN_VALID_LINES = 3  # 至少 3 条有效行/列才执行 1D 插值拟合。
GRADIENT_SMOOTH_KERNEL = 11  # 1D 轴向中位曲线的高斯平滑核宽（奇数），消除逐行微小阶跃。
TRANSPARENT_ALPHA_MAX, VISIBLE_TEXT_ALPHA, OPAQUE_TEXT_ALPHA = (
    16,
    32,
    96,
)  # 透明底与可见文字 alpha 门槛。
SEMI_ALPHA_DELTA = 24  # 半透明底上前景相对底色的最小 alpha 增量。
CONTOUR_RING_RADII = (4, 8)  # 优先取邻近底色，近环被文字占满时扩大取样范围。
TRANSITION_WIDTH = 1.0  # 整面填色边缘向内平滑混合宽度。
TRANSITION_DISTANCE = 0.5 + CORE_TRANSITION_WIDTH  # 最大向内混合距离上限（像素）。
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
TEXT_SPLIT_CONTRAST_GAP = (
    16.0  # 深度接近或误含背景时，按相对局部背景的 3D Lab 色差优胜门槛。
)
TEXT_BG_CONTAMINATION_DE = 18.0  # 与背景调色板色差低于该值的簇视为底色渗入而非字芯。
TEXT_EDGE_TOUCH_DIST = 1.5  # 贴近背景外缘的距离阈值（像素）。
TEXT_THICK_STROKE_DIST, TEXT_CORE_DIST_PCT = (
    2.5,
    50,
)  # 粗笔画按距离中位去外缘，细笔画按相对背景色差取纯净字芯。
TEXT_CORE_BIN, TEXT_CORE_DISTANCE = 12, 18  # 字芯主色分箱步长与容差。
# 在 `LGTextMask` 笔画内区分字芯、外描边与背景。
STROKE_FRINGE_DIST = 2.5  # 剥离掩码外缘混入背景的最大距离（像素）。
STROKE_FRINGE_BG_DE = 16.0  # 外缘及连通字缝背景相对局部背景的最小 Lab 前景色差。
STROKE_MIN_PIXELS = 16  # 笔画取色所需的最少像素数。
STROKE_ENCLOSURE_GAP = 1 / 3  # 按包围关系区分内外层所需的最小比例差。
STROKE_BOUNDARY_GAP = 0.08  # 外缘接触率相差更小时，按笔画深度判定字芯。
STROKE_BG_MATCH_DE = 8.0  # 只把与局部底色近乎相同的实色当作背景，保留暗底上的深色描边。
STROKE_HOLE_MAX_RATIO = 0.25  # 接近底色的内层占两层像素的比例上限，用于识别封闭字孔。
STROKE_AA_MAX_DIST = 1.2  # 1px 抗锯齿毛边的中位内深度上限，避免误判为描边。
STROKE_AA_MIN_BOUNDARY = 0.70  # 1px 抗锯齿毛边的外缘接触率下限。
STROKE_AA_BLEND_PERP = 12.0  # 抗锯齿混色到字芯与背景间 Lab 线段的最大距离。
STROKE_AA_ENDPOINT = 0.05  # 线段两端接近纯色的部分不算混色。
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


def dilate_circle(mask, radius):
    """以欧氏距离场执行与圆形核近似等价的二值外扩，复杂度与半径无关。"""
    dist = cv2.distanceTransform(
        (mask == 0).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
    )
    # +0.5 对齐离散椭圆核半像素边界；适用于中大半径外扩，1~2px 精细核仍用 `ellipse`。
    return (dist <= radius + 0.5).astype(np.uint8) * 255


def inner_distance(mask):
    """补一圈零边后计算前景像素到外边界的精确欧氏距离场，供内缩、腹地剥离与分格复用。"""
    return cv2.distanceTransform(
        np.pad((mask != 0).astype(np.uint8), 1), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
    )[1:-1, 1:-1]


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


@dataclass(frozen=True, slots=True)
class Background:
    """背景分析结果，统一承载填色形态、代表色与广播填充表面。"""

    mode: str  # 背景形态：`"transparent"` / `"solid"` / `"gradient"` / `"complex"`。
    target: (
        np.ndarray | None
    )  # 代表色 `uint8[C]`（透明底为 `None`），供原文取色与透明度恢复。
    surface: (
        np.ndarray | None
    )  # 供 `render_fill` 广播的填充像素（标量 `uint8[C]` 或 1D 数组）。
    core_only: (
        bool  # 仅气泡腹地纯平、外缘含柔晕或边框渗入，填色时仅覆盖内芯与文字包络。
    )
    opaque_only: bool  # 4 通道实底图仅允许修改 `alpha == 255` 像素。


def _spatial_drift(samples, ys, xs):
    """计算样本在上下、左右两半中位色之间的最大单通道漂移。"""
    max_drift = 0.0
    for axis in (ys, xs):
        half = axis <= np.median(axis)
        count = np.count_nonzero(half)
        if min(count, len(samples) - count) < FLAT_HALF_MIN_SAMPLES:
            continue
        drift = np.median(samples[half], axis=0) - np.median(samples[~half], axis=0)
        max_drift = max(max_drift, float(np.max(np.abs(drift))))
    return max_drift


def _is_strict_flat(pixels, ys, xs):
    """按覆盖率、内点离散度与横纵空间漂移严格判定样本是否为纯平底色。"""
    samples = pixels.astype(np.float32)
    median = np.median(samples, axis=0)
    target = np.rint(median).astype(np.uint8)
    if len(samples) < FLAT_MIN_SAMPLES:
        return False, target
    if not _has_flat_color(samples, np.abs(samples - median), FLAT_COVERAGE):
        return False, target
    if _spatial_drift(samples, ys, xs) > FLAT_MAX_DRIFT:
        return False, target
    return True, target


def _fit_1d_gradient(image, sample_mask, *, opaque_only=False):
    """在无字背景样本上沿纵横两轴拟合 1D 中位平滑曲线，复用纯平门控择优返回广播表面。"""
    ys, xs = np.nonzero(sample_mask)
    if len(ys) < FLAT_MIN_SAMPLES:
        return None
    h, w, channels = image.shape
    samples = image[ys, xs].astype(np.float32)
    best = None  # `(评分键, 1D uint8 广播表面)`，优先更高覆盖率与更低残差离散度。

    for axis_index, (coords, length) in enumerate(((ys, h), (xs, w))):
        valid_pos = []
        valid_med = []
        order = np.argsort(coords, kind="stable")
        sorted_coords = coords[order]
        sorted_vals = samples[order]
        starts = np.flatnonzero(
            np.concatenate(([True], sorted_coords[1:] != sorted_coords[:-1]))
        )
        ends = np.concatenate((starts[1:], [len(sorted_coords)]))
        for start, end in zip(starts, ends):
            if end - start < GRADIENT_MIN_AXIS_SAMPLES:
                continue
            valid_pos.append(int(sorted_coords[start]))
            valid_med.append(np.median(sorted_vals[start:end], axis=0))
        if len(valid_pos) < GRADIENT_MIN_VALID_LINES:
            continue
        pos = np.asarray(valid_pos, np.float32)  # 有效采样行/列坐标序列。
        meds = np.asarray(valid_med, np.float32)  # 对应行/列的无字背景中位色。
        grid = np.arange(length, dtype=np.float32)
        curve = np.empty((length, channels), np.float32)  # 插值并平滑后的 1D 背景曲线。
        for ch in range(channels):
            curve[:, ch] = np.interp(grid, pos, meds[:, ch])
        # 平滑核夹紧在 `[3, GRADIENT_SMOOTH_KERNEL]` 奇数区间，消除逐行阶跃同时防止过拟合短边。
        ksize = min(GRADIENT_SMOOTH_KERNEL, max(3, int(pos[-1] - pos[0]) // 3 * 2 + 1))
        curve = cv2.GaussianBlur(
            curve.reshape(length, 1, channels),
            (1, ksize),
            0,
            borderType=cv2.BORDER_REPLICATE,
        ).reshape(length, channels)
        if opaque_only and channels == 4:
            curve[:, 3] = 255.0

        residual = samples - curve[coords]  # 样本相对 1D 平滑曲线的拟合残差。
        inliers = np.max(np.abs(residual), axis=1) <= FLAT_DISTANCE
        coverage = float(np.mean(inliers))
        if coverage < FLAT_COVERAGE:
            continue
        std = float(np.mean(np.std(residual[inliers, :3], axis=0)))
        if std > FLAT_MAX_STD:
            continue
        surface_u8 = np.clip(np.rint(curve), 0, 255).astype(np.uint8)
        surface = (
            surface_u8.reshape(h, 1, channels)
            if axis_index == 0
            else surface_u8.reshape(1, w, channels)
        )  # 1D 广播填充表面（纵向 `(H, 1, C)` 或横向 `(1, W, C)`）。
        key = (coverage, -std)
        if best is None or key > best[0]:
            best = (key, surface)

    return best[1] if best is not None else None


def analyze_background(image, selection, occupied, *, bubble=False):
    """分析区域背景形态，返回 `Background`。

    - 采样时排除已占用区域；`bubble=True` 时在整区纯平失败后依次尝试腹地纯平与 1D 单轴渐变。
    - 透明底无需估色，复杂底仍提供代表色供原文取色和修复后的透明度恢复使用。
    """
    selected = selection > 0
    bg_mask = selected & (occupied == 0)
    ys, xs = np.nonzero(bg_mask)
    if not ys.size:
        return Background("complex", _median_color(image[selected]), None, False, False)
    background = image[ys, xs]

    opaque_only = False
    if image.shape[2] == 4:
        alpha = background[:, 3]
        if np.mean(alpha <= TRANSPARENT_ALPHA_MAX) >= FILL_COVERAGE:
            return Background("transparent", None, None, False, False)
        opaque = alpha == 255
        opaque_only = np.mean(opaque) >= FILL_COVERAGE
        if opaque_only:
            bg_mask = bg_mask & (image[:, :, 3] == 255)
            ys, xs = np.nonzero(bg_mask)
            background = image[ys, xs]

    solid, target = _is_strict_flat(background, ys, xs)
    if solid:
        return Background("solid", target, target, False, opaque_only)

    if bubble:
        dist = inner_distance(selected)
        max_dist = float(dist.max())

        # Step A：剥离气泡外缘彩色内晕与黑边框渗入，在纯净腹地内复判严格纯平。
        core_strip = min(
            CORE_STRIP_MAX, max_dist * CORE_STRIP_RATIO
        )  # 腹地外缘剥离宽度。
        core_bg = bg_mask & (dist >= core_strip)
        c_ys, c_xs = np.nonzero(core_bg)
        if len(c_ys) >= FLAT_MIN_SAMPLES:
            core_solid, core_target = _is_strict_flat(image[c_ys, c_xs], c_ys, c_xs)
            if (
                core_solid
                and _spatial_drift(background.astype(np.float32), ys, xs)
                <= CORE_MAX_FULL_DRIFT
            ):
                return Background("solid", core_target, core_target, True, opaque_only)

        # Step B：封闭气泡在轻剥外缘后的无字样本上检测 1D 单轴平滑渐变（覆盖美漫渐变旁白框）。
        grad_strip = min(
            GRADIENT_STRIP_MAX, max_dist * GRADIENT_STRIP_RATIO
        )  # 渐变外缘剥离宽度。
        grad_bg = bg_mask & (dist >= grad_strip)
        if np.count_nonzero(grad_bg) < FLAT_MIN_SAMPLES:
            grad_bg = bg_mask
        surface = _fit_1d_gradient(image, grad_bg, opaque_only=opaque_only)
        if surface is not None:
            grad_target = _median_color(image[grad_bg])
            return Background("gradient", grad_target, surface, False, opaque_only)

    return Background("complex", target, None, False, opaque_only)


def core_fill_mask(image, fill_area, text_mask, target, *, opaque_only=False):
    """仅腹地纯平的气泡构建保外晕内芯填色掩码，覆盖同色内芯与文字包络而不吞噬彩色外晕与黑框。"""
    area = fill_area > 0
    if not np.any(area):
        return np.zeros_like(fill_area)
    dist = inner_distance(area)
    strip = min(CORE_STRIP_MAX, float(dist.max()) * CORE_STRIP_RATIO)
    diff = np.max(np.abs(image.astype(np.int16) - target.astype(np.int16)), axis=2)
    similar = area & (diff <= CORE_FILL_DISTANCE)  # 与腹地目标色相近的泡内像素。
    if opaque_only and image.shape[2] == 4:
        similar &= image[:, :, 3] == 255
    seed = similar & (dist >= strip)  # 腹地核心种子，用于排除边缘偶发同色孤岛。
    # 仅保留与腹地种子连通的同色区域并填平文字孔洞，再并入微外扩的泡内文字包络确保零残字。
    if np.any(seed):
        count, labels = cv2.connectedComponents(similar.astype(np.uint8))
        keep = np.zeros(count, bool)
        keep[labels[seed]] = True
        keep[0] = False
        core = fill_holes(np.where(keep[labels], 255, 0).astype(np.uint8))
    else:
        core = fill_holes(np.where(similar, 255, 0).astype(np.uint8))
    text_pad = cv2.dilate(
        (text_mask > 0).astype(np.uint8) * 255, ellipse(CORE_TEXT_PAD)
    )  # 覆盖泡内文字笔画抗锯齿边缘的包络掩码。
    result = (core | text_pad) & np.where(area, 255, 0).astype(np.uint8)
    if opaque_only and image.shape[2] == 4:
        result[image[:, :, 3] != 255] = 0
    return result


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
    def default_palette(self):
        """返回默认 CIELAB 背景调色板。"""
        return self._default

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
    de = _min_lab_distance(pix_lab, palette)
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


def _min_lab_distance(labs, palette):
    """计算一组 CIELAB 颜色到局部背景调色板的最小欧氏色差。"""
    return np.linalg.norm(labs[:, None, :] - palette[None, :, :], axis=-1).min(axis=1)


def _split_text_colors(labs, support=None):
    """用文字核估算两个主色，再给全部笔画像素分组，保留核外像素供描边判定。"""
    samples = labs if support is None else labs[support]
    count = len(samples)
    if count < TEXT_SPLIT_MIN_SAMPLES:
        return None
    indices = np.linspace(
        0, count - 1, min(count, TEXT_SPLIT_SAMPLE_CAP), dtype=np.int32
    )
    c0, c1 = _deterministic_two_means(samples[indices])
    if np.linalg.norm(c0 - c1) < TEXT_SPLIT_MIN_DE:
        return None
    second = np.sum((labs - c1) ** 2, axis=1) < np.sum((labs - c0) ** 2, axis=1)
    size = np.count_nonzero(second if support is None else second[support])
    if min(size, count - size) < count * TEXT_SPLIT_MIN_RATIO:
        return None
    return c0, c1, second


def _trim_core_bgrs(bgrs, scores):
    """样本充足时保留得分较高的一半像素，减少字缘混色。"""
    if len(bgrs) < 2 * TEXT_MIN_FG:
        return bgrs
    return bgrs[scores >= np.percentile(scores, TEXT_CORE_DIST_PCT)]


def _pick_line_core(line_bgrs, line_dists, bg_palette):
    """没有可靠笔画掩码时，按前景深度和背景色差选择字芯。"""
    labs = _bgr_to_lab(line_bgrs)
    core = np.ones(len(labs), bool)
    colors = _split_text_colors(labs)
    if colors is not None:
        c0, c1, second = colors
        depths = line_dists / max(1.0, float(line_dists.max()))
        touches = line_dists <= TEXT_EDGE_TOUCH_DIST
        inner0 = np.median(depths[~second]) - np.mean(touches[~second])
        inner1 = np.median(depths[second]) - np.mean(touches[second])
        de0, de1 = _min_lab_distance(np.stack((c0, c1)), bg_palette)
        # 疑似混入底色或深度接近时，优先取与背景色差更大的那一层。
        distinct = abs(inner0 - inner1) >= TEXT_SPLIT_DEPTH_GAP
        if (not distinct or min(de0, de1) < TEXT_BG_CONTAMINATION_DE) and abs(
            de0 - de1
        ) >= TEXT_SPLIT_CONTRAST_GAP:
            core = second if de1 > de0 else ~second
        elif distinct:
            core = second if inner1 > inner0 else ~second

    scores = line_dists[core]
    if scores.max() < TEXT_THICK_STROKE_DIST:
        scores = _min_lab_distance(labs[core], bg_palette)  # 细笔画按色差滤除混色。
    return _trim_core_bgrs(line_bgrs[core], scores)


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


def _is_aa_blend(core_lab, stroke_lab, bg_palette):
    """抗锯齿像素由字芯和背景混合而来，在 Lab 空间接近两色之间的线段。"""
    for bg in bg_palette:
        ab = bg - core_lab  # 字芯指向背景的 Lab 向量。
        denom = float(np.dot(ab, ab))
        if denom == 0:
            continue
        t = np.dot(stroke_lab - core_lab, ab) / denom  # 描边在线段上的投影比例。
        if (
            STROKE_AA_ENDPOINT < t < 1 - STROKE_AA_ENDPOINT
            and float(np.linalg.norm(stroke_lab - (core_lab + t * ab)))
            < STROKE_AA_BLEND_PERP
        ):
            return True
    return False


def _text_tone(pixels):
    """字芯和描边共用相同的主色分箱与邻域容差。"""
    return _dominant_color(pixels, bin_size=TEXT_CORE_BIN, distance=TEXT_CORE_DISTANCE)


def _enclosed_colors(image, strokes, core_mask, bg_palette):
    """从两种实色的包围关系识别字芯，避免粗描边和最外侧的细暗边颠倒内外层。"""
    support = strokes & core_mask
    count = np.count_nonzero(support)
    minimum = max(STROKE_MIN_PIXELS, count * TEXT_SPLIT_MIN_RATIO)
    if count < 2 * STROKE_MIN_PIXELS:
        return None

    def tone_mask(pixels):
        """在文字核内选主色，在完整笔画内找同色像素，避免裁断描边。"""
        color = _text_tone(pixels)
        center = color.astype(np.int16)
        similar = cv2.inRange(
            image, center - TEXT_CORE_DISTANCE, center + TEXT_CORE_DISTANCE
        )
        return color, strokes & (similar > 0)

    first, first_mask = tone_mask(image[support])
    remaining = support & ~first_mask
    if np.count_nonzero(remaining) < minimum:
        return None
    second, second_mask = tone_mask(image[remaining])
    colors = _bgr_to_lab(np.stack((first, second)))
    if np.linalg.norm(colors[0] - colors[1]) < TEXT_SPLIT_MIN_DE:
        return None

    # 封闭轮廓在整行上提取，被包围的像素比例只在文字核内统计。
    inside, border = first_mask & support, second_mask & support
    inner_size, outer_size = np.count_nonzero(inside), np.count_nonzero(border)
    if min(inner_size, outer_size) < minimum:
        return None
    first_enclosed = np.count_nonzero(fill_holes(second_mask.astype(np.uint8))[inside])
    second_enclosed = np.count_nonzero(fill_holes(first_mask.astype(np.uint8))[border])
    gap = first_enclosed / inner_size - second_enclosed / outer_size
    if gap < 0:
        inside, border = border, inside
        inner_size, outer_size = outer_size, inner_size
        colors = colors[::-1]
    enclosed = first_enclosed if gap > 0 else second_enclosed
    if abs(gap) < STROKE_ENCLOSURE_GAP or enclosed < minimum:
        return None

    ink_de, stroke_de = _min_lab_distance(colors, bg_palette)
    if (
        stroke_de < STROKE_BG_MATCH_DE
        or (
            ink_de < STROKE_BG_MATCH_DE
            and inner_size < (inner_size + outer_size) * STROKE_HOLE_MAX_RATIO
        )
        or _is_aa_blend(colors[0], colors[1], bg_palette)
    ):
        return None
    return image[inside], image[border]


def _clean_strokes(strokes, core_mask, low_contrast):
    """从掩码边缘与连通字缝去除背景，保留被深色描边包围的浅色字芯。"""
    depth = cv2.distanceTransform(
        strokes.astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
    )
    trimmed = strokes & ~((depth <= STROKE_FRINGE_DIST) & low_contrast)
    if np.count_nonzero(trimmed & core_mask) < STROKE_MIN_PIXELS:
        trimmed = strokes

    # 只有与掩码外部连通的近底色像素才算字缝。若剥离后文字核过小，则保留上一步结果。
    outside = ~strokes
    count, labels = cv2.connectedComponents(
        (outside | low_contrast).astype(np.uint8), connectivity=4
    )
    background = np.zeros(count, bool)
    background[labels[outside]] = True
    clean = trimmed & ~background[labels]
    return (
        clean if np.count_nonzero(clean & core_mask) >= STROKE_MIN_PIXELS else trimmed
    )


def _pick_mask_layers(sub_bgr, strokes, box_area, core_mask, bg_palette):
    """优先用实色轮廓，断边和渐变字再按笔画深度判定。掩码过小时沿用常规取色。"""
    # 排版区会裁断贴边的描边。判定包围关系时保留完整笔画，主色样本仍限于区内文字核。
    layers = _enclosed_colors(sub_bgr, strokes, core_mask, bg_palette)
    if layers is not None:
        return layers

    strokes = strokes & box_area
    if np.count_nonzero(strokes) < STROKE_MIN_PIXELS:
        return None
    labs = _bgr_to_lab(sub_bgr.reshape(-1, 3))
    contrast = _min_lab_distance(labs, bg_palette).reshape(strokes.shape)
    labs = labs.reshape(sub_bgr.shape)
    clean = _clean_strokes(strokes, core_mask, contrast < STROKE_FRINGE_BG_DE)

    depth = cv2.distanceTransform(
        clean.astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
    )[clean]
    bgrs = sub_bgr[clean]
    support = core_mask[clean]
    if np.count_nonzero(support) < STROKE_MIN_PIXELS:
        support[:] = True
    colors = _split_text_colors(labs[clean], support)
    if colors is None:
        return _trim_core_bgrs(bgrs[support], depth[support]), None

    # 接触率看整条笔画，深度只看文字核，防止裁切边界把浅色字芯误判成外层。
    c0, c1, second = colors
    edge = depth <= TEXT_EDGE_TOUCH_DIST
    touch0, touch1 = edge[~second].mean(), edge[second].mean()
    inside, border = ~second & support, second & support
    depth0, depth1 = np.median(depth[inside]), np.median(depth[border])
    distinct_edges = abs(touch0 - touch1) >= STROKE_BOUNDARY_GAP
    first_is_core = touch0 < touch1 if distinct_edges else depth0 > depth1
    if not first_is_core:
        inside, border = border, inside
        c0, c1 = c1, c0
        touch1 = touch0
        depth0, depth1 = depth1, depth0

    # 两层都接触外缘时，少量字缝底色可能比真笔画更深。此时取与背景有明显色差的多数层。
    core_de, stroke_de = _min_lab_distance(np.stack((c0, c1)), bg_palette)
    if (
        not distinct_edges
        and core_de < STROKE_FRINGE_BG_DE
        and stroke_de >= TEXT_SPLIT_MIN_DE
        and inside.sum() < border.sum()
    ):
        return _trim_core_bgrs(bgrs[border], depth[border]), None

    ink = _trim_core_bgrs(bgrs[inside], depth[inside])
    # 外层若来自字缝背景、单像素毛边或抗锯齿混色，就没有可用的实测描边。
    if (
        (stroke_de < STROKE_FRINGE_BG_DE and distinct_edges and depth1 < depth0)
        or (depth1 <= STROKE_AA_MAX_DIST and touch1 >= STROKE_AA_MIN_BOUNDARY)
        or _is_aa_blend(c0, c1, bg_palette)
    ):
        return ink, None
    return ink, bgrs[border]


def sample_text_style(
    original,
    selection,
    lines,
    origin,
    all_boxes,
    *,
    mode,
    target,
    opaque_only,
    strokes=None,
):
    """逐行提取字芯和可选描边。透明底优先按 Alpha 分离，纯色底按色差分割，复杂底复用消字掩码。"""
    sh, sw = selection.shape[:2]
    is_rgba = original.shape[2] == 4
    ox, oy = origin
    src_bgr = original[:, :, :3]
    src_alpha = original[:, :, 3] if is_rgba else None
    needs_ring = mode in (
        "complex",
        "gradient",
    )  # 复杂底与单轴渐变底逐行采局部外环，纯色直接复用目标色，透明底按 Alpha 分离。
    bg_palette = _BackgroundPalette(
        src_bgr,
        selection,
        all_boxes,
        use_ring=needs_ring,
        target=target,
        opaque_mask=(src_alpha == 255) if (is_rgba and opaque_only) else None,
    )

    core_chunks = []  # 逐行剥离描边后的稳态字芯像素。
    stroke_chunks = []  # 逐行检出的真实非抗锯齿外描边像素。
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
            line_palette = bg_palette.default_palette
        else:
            line_palette = bg_palette.sample(roi, box_mask, radius)
            if strokes is not None and needs_ring:
                layers = _pick_mask_layers(
                    sub_bgr, strokes[roi] > 0, box_area, support, line_palette
                )
                if layers is not None:
                    ink, stroke = layers
                    core_chunks.append(ink)
                    if stroke is not None:
                        stroke_chunks.append(stroke)
                    continue

            ys, xs = np.nonzero(box_area)
            de, threshold = _delta_e_otsu(
                _bgr_to_lab(sub_bgr[ys, xs]), line_palette, support[ys, xs]
            )
            fg_full = np.zeros(roi_shape, bool)
            fg_full[ys[de >= threshold], xs[de >= threshold]] = True

        fg = fg_full & support
        if np.count_nonzero(fg) < TEXT_MIN_FG:
            continue

        distance = cv2.distanceTransform(
            fg_full.astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        core_chunks.append(_pick_line_core(sub_bgr[fg], distance[fg], line_palette))

    if not core_chunks:
        return _fallback_text_color(target), None

    text = _snap_text_rgb(_text_tone(np.concatenate(core_chunks)))
    if not stroke_chunks:
        return text, None
    stroke = _snap_text_rgb(_text_tone(np.concatenate(stroke_chunks)))
    # 合并多行并吸附黑白后，两层仍须有足够色差才传递实测描边。
    ink_lab, stroke_lab = _bgr_to_lab(np.asarray([text[::-1], stroke[::-1]], np.uint8))
    return text, stroke if np.linalg.norm(
        ink_lab - stroke_lab
    ) >= TEXT_SPLIT_MIN_DE else None


def render_fill(image, mask, color, *, transition_width=TRANSITION_WIDTH):
    """透明底直接清零；纯色标量或 1D 渐变广播表面在选区边缘向内平滑混合。"""
    result = image.copy()
    selected = mask > 0
    if color is None:  # 透明底没有可供混合的背景色。
        result[selected] = 0
        return result
    if color.ndim == 1:
        result[selected] = color
    else:
        surface = np.broadcast_to(color, image.shape)
        result[selected] = surface[selected]
    # 调用方在选区外预留 CONTEXT_BORDER；贴近画布边沿时沿图内距离渐变，不产生额外透明带。
    distance = cv2.distanceTransform(mask, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
    limit = 0.5 + transition_width
    edge = selected & (distance < limit)
    alpha = np.clip((distance[edge] - 0.5) / transition_width, 0, 1)[:, None]
    result[edge] = np.floor(
        image[edge] * (1 - alpha) + result[edge] * alpha + 0.5
    ).astype(np.uint8)
    return result
