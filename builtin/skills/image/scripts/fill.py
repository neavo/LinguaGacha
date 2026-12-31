"""二值掩码原语、背景形态分析、纯色平滑填充与基于 LGTextMask 的文字样式取色。

像素数组使用 OpenCV 通道序（3 通道 BGR 或 4 通道 BGRA），返回的文字与描边主色为 3 通道 RGB。
"""

import math
from dataclasses import dataclass

import cv2
import numpy as np

INSET_RATIO, INSET_MIN, INSET_MAX = 0.008, 2, 6  # 气泡选区内缩比例与像素上下限。
MIN_BUBBLE_PIXELS = 64  # 扫描阶段保留的最小气泡面积。
MIN_COMPONENT_RATIO = 0.12  # 单泡相减或内缩后剔除断尾碎片的面积占比下限。
COLOR_BIN, COLOR_DISTANCE, FILL_COVERAGE = (
    8,
    12,
    0.80,
)  # 聚类取色分箱步长、容差与透明/实底占比下限。
# 严格纯平背景判据：同时约束覆盖率、内点离散度与空间渐变漂移，防止微渐变 UI 或阴影气泡被误判纯色。
FLAT_COVERAGE, FLAT_DISTANCE = 0.85, 10  # 纯平内点占比下限与单通道容差。
FLAT_MAX_STD, FLAT_MAX_DRIFT = 4.2, 6.0  # 内点 BGR 离散度上限与半区中位漂移上限。
FLAT_MIN_SAMPLES, FLAT_HALF_MIN_SAMPLES = 24, 12  # 纯平判定总样本与单半区样本下限。
# 气泡腹地纯平与像素级内腔精修常量：剥离外缘彩色内晕与黑框渗入，与笔画分割解耦。
CORE_STRIP_MAX, CORE_STRIP_RATIO = (
    10,
    0.25,
)  # 腹地采样剥离外缘的最大像素与相对内切半径比例。
CORE_RAW_SOLID_COVERAGE = 0.60  # 气泡腹地原始像素主色内点占比下限（与笔画分割解耦）。
FULL_RAW_SOLID_COVERAGE = (
    0.55  # 气泡整体原始像素主色内点占比下限，拦截强彩晕/半透明泡。
)
CAVITY_COLOR_DISTANCE = 22  # 像素级气泡内腔 4-连通同色泛洪容差（护住黑框与外晕）。
CAVITY_SEED_FALLBACK_RATIO = 0.12  # 腹地主剥离带无种子时的内切比例兜底。
TOUCHING_MIN_PIXELS = 4  # 泡内触壁字芯连通域最小外露像素数。
TOUCHING_MIN_AREA_RATIO = 0.85  # 触壁字芯落入内缩气泡核心的最小占比，拦截开口骑边字。
TOUCHING_MIN_ENCLOSURE = (
    0.55  # 触壁字芯外环被气泡内腔包围的最小占比，拦截黑框与泡外字。
)
TOUCHING_RING_RADIUS = 2  # 统计触壁字芯内腔包围度的外环像素半径。
TOUCHING_DILATE_RADIUS = 1  # 触壁字芯补擦抗锯齿外扩半径。
# 封闭气泡 1D 单轴平滑渐变常量：复用纯平覆盖率与离散度门槛，拦住纹理、网点与速度线误判。
GRADIENT_STRIP_MAX, GRADIENT_STRIP_RATIO = 6, 0.15  # 渐变拟合轻剥外缘的最大像素与比例。
GRADIENT_MIN_AXIS_SAMPLES = 4  # 单行/单列至少有 4 个无字像素才纳入轴向中位曲线。
GRADIENT_MIN_VALID_LINES = 3  # 至少 3 条有效行/列才执行 1D 插值拟合。
GRADIENT_SMOOTH_KERNEL = 11  # 1D 轴向中位曲线的高斯平滑核宽（奇数），消除逐行微小阶跃。
TRANSPARENT_ALPHA_MAX, VISIBLE_TEXT_ALPHA = (
    16,
    32,
)  # 透明底判定与可见文字采样 alpha 门槛。
CONTOUR_RING_RADII = (4, 8)  # 优先取邻近底色，近环被文字占满时扩大取样范围。
TRANSITION_WIDTH = 1.0  # 填色选区边缘向内平滑混合宽度（像素）。
CONTEXT_BORDER = math.ceil(
    0.5 + TRANSITION_WIDTH
)  # 调用方裁窗预留的边界像素，确保边缘距离场准确。

# 基于 LGTextMask 概率图的文字主色与描边色提取常量。
CORE_HIGH_PROB, CORE_MAIN_PROB, CORE_LOW_PROB = (
    0.72,
    0.55,
    0.35,
)  # 字芯优先高置信像素去抗锯齿，极细笔画不足时平滑退让。
CORE_MIN_PIXELS = 6  # 字芯取色最低有效像素数。
STROKE_HIGH_PROB, STROKE_MAIN_PROB = 0.72, 0.55  # 实色主描边置信度档位。
STROKE_MIN_PIXELS, STROKE_MIN_CORE_RATIO = (
    16,
    0.08,
)  # 描边存在判定的最低像素与相对字芯占比。
HIGH_PROB_MIN_FACTOR, HIGH_PROB_MIN_RATIO = (
    2,
    0.25,
)  # 启用高置信像素所需的最低门槛倍数与相对主档占比。
STROKE_MIN_LAB_DE = 24.0  # 描边色与字芯色的最小 CIELAB 色差，过滤同色伪描边。
MIN_TEXT_BG_LAB_DE = (
    20.0  # 已知实底区域文字主色与底色的最小 CIELAB 色差，拦截字芯采到底色。
)
TEXT_BG_EXCLUSION_DISTANCE = 25  # 字色与底色冲突时重采排除近底色像素的通道容差。
TEXT_CORE_BIN, TEXT_CORE_DISTANCE = 12, 18  # 主色分箱步长与邻域容差。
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
    """补一圈零边后计算到外边界的欧氏距离，供气泡内缩、背景采样和绘字复用。"""
    return cv2.distanceTransform(
        np.pad((mask != 0).astype(np.uint8), 1), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
    )[1:-1, 1:-1]


def fill_holes(mask):
    """填满封闭孔洞，保留外轮廓凹陷与连通外部的字间背景。"""
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    result = np.zeros_like(mask)
    cv2.drawContours(result, contours, -1, 255, cv2.FILLED)
    return result


def close_small_holes(mask, max_area):
    """填平厚描边围出的细小空洞，保留连通到裁窗边界的背景。"""
    _, labels, stats, _ = cv2.connectedComponentsWithStats((mask == 0).astype(np.uint8))
    # 按连通域判定后一次查表，避免密集正文每个字孔都重新遍历整窗。
    h, w = mask.shape
    x, y, bw, bh, area = stats.T
    keep = (area <= max_area) & (x > 0) & (y > 0) & (x + bw < w) & (y + bh < h)
    keep[0] = True  # 反相后零号标签就是原笔画。
    return keep.astype(np.uint8)[labels] * 255


def keep_major_mask(mask):
    """气泡相减或内缩后，仅保留面积达标的主体连通分量以清除断尾碎片。"""
    total = np.count_nonzero(mask)
    if total < MIN_BUBBLE_PIXELS:
        return np.zeros_like(mask)
    _, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
    threshold = max(MIN_BUBBLE_PIXELS, total * MIN_COMPONENT_RATIO)
    keep = stats[:, cv2.CC_STAT_AREA] >= threshold
    keep[0] = False
    return keep.astype(np.uint8)[labels] * 255


def keep_connected(mask, seed, *, connectivity=8):
    """仅保留 `mask` 中与 `seed` 相交的连通分量，无相交时返回全零掩码。"""
    count, labels = cv2.connectedComponents(
        mask.astype(np.uint8, copy=False), connectivity=connectivity
    )
    keep = np.zeros(count, bool)
    keep[labels[seed > 0]] = True
    keep[0] = False
    return keep.astype(np.uint8)[labels] * 255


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
    )  # 代表色 `uint8[C]`（透明底为 `None`），供回退取色与透明度恢复。
    surface: (
        np.ndarray | None
    )  # 供 `render_fill` 广播的填充像素（标量 `uint8[C]` 或 1D 数组）。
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


def _classify_alpha(alpha):
    """判定 4 通道样本是否以透明底或纯实底为主，返回 `(is_transparent, opaque_only)`。"""
    if float(np.mean(alpha <= TRANSPARENT_ALPHA_MAX)) >= FILL_COVERAGE:
        return True, False
    return False, float(np.mean(alpha == 255)) >= FILL_COVERAGE


def _raw_bubble_solid(image, selected, dist, core_strip, *, opaque_only):
    """与笔画分割解耦的气泡腹地主色复核，救回因 `LGTextMask` 过/漏分割误判的纯色泡。"""
    valid = (
        (selected & (image[:, :, 3] == 255)) if opaque_only else selected
    )  # 实底 4 通道图仅采全不透明像素。
    core_mask = valid & (dist >= core_strip)
    c_ys, c_xs = np.nonzero(core_mask)
    if len(c_ys) < FLAT_MIN_SAMPLES:
        c_ys, c_xs = np.nonzero(valid)
    if len(c_ys) < FLAT_MIN_SAMPLES:
        return None
    core_pixels = image[c_ys, c_xs]
    dom = _dominant_color(core_pixels)  # 腹地原始像素主色。
    core_diff = np.max(
        np.abs(core_pixels.astype(np.int16) - dom.astype(np.int16)), axis=1
    )
    inliers = core_diff <= FLAT_DISTANCE  # 与主色容差匹配的内点掩码。
    if float(np.mean(inliers)) < CORE_RAW_SOLID_COVERAGE:
        return None
    inlier_samples = core_pixels[inliers].astype(np.float32)
    if float(np.mean(np.std(inlier_samples[:, :3], axis=0))) > FLAT_MAX_STD:
        return None
    if _spatial_drift(inlier_samples, c_ys[inliers], c_xs[inliers]) > FLAT_MAX_DRIFT:
        return None
    all_pixels = image[valid]
    all_diff = np.max(
        np.abs(all_pixels.astype(np.int16) - dom.astype(np.int16)), axis=1
    )
    if float(np.mean(all_diff <= FLAT_DISTANCE)) < FULL_RAW_SOLID_COVERAGE:
        return None
    return dom


def detect_raw_bubble_solid(image, selection):
    """不依赖笔画分割预判气泡纯色腹地，返回 `(target, opaque_only)`；透明底或非纯色返回 `(None, False)`。"""
    selected = selection > 0
    if not np.any(selected):
        return None, False
    opaque_only = False
    if image.shape[2] == 4:
        transparent, opaque_only = _classify_alpha(image[selected, 3])
        if transparent:
            return None, False
    dist = inner_distance(selected)
    core_strip = min(
        CORE_STRIP_MAX, float(dist.max()) * CORE_STRIP_RATIO
    )  # 腹地外缘剥离宽度。
    dom = _raw_bubble_solid(image, selected, dist, core_strip, opaque_only=opaque_only)
    return (dom, opaque_only) if dom is not None else (None, False)


def analyze_background(image, selection, occupied, *, bubble=False):
    """分析区域背景形态，返回 `Background`。

    - 采样时排除已占用区域；`bubble=True` 时依次尝试严格纯平、1D 单轴渐变与原始腹地主色复核。
    - 透明底无需估色，复杂底仍提供代表色供回退取色和修复后的透明度恢复使用。
    """
    selected = selection > 0
    bg_mask = selected & (occupied == 0)
    ys, xs = np.nonzero(bg_mask)
    if not ys.size:
        if bubble:
            dom, opaque_only = detect_raw_bubble_solid(image, selected)
            if dom is not None:
                return Background("solid", dom, dom, opaque_only)
        return Background("complex", _median_color(image[selected]), None, False)
    background = image[ys, xs]

    opaque_only = False
    if image.shape[2] == 4:
        transparent, opaque_only = _classify_alpha(background[:, 3])
        if transparent:
            return Background("transparent", None, None, False)
        if opaque_only:
            bg_mask = bg_mask & (image[:, :, 3] == 255)
            ys, xs = np.nonzero(bg_mask)
            background = image[ys, xs]

    solid, target = _is_strict_flat(background, ys, xs)
    if solid:
        return Background("solid", target, target, opaque_only)

    if bubble:
        dist = inner_distance(selected)
        max_dist = float(dist.max())

        # Step A：在轻剥外缘后的无字样本上检测 1D 单轴平滑渐变（覆盖渐变旁白框与柔和渐变彩泡）。
        grad_strip = min(
            GRADIENT_STRIP_MAX, max_dist * GRADIENT_STRIP_RATIO
        )  # 渐变外缘剥离宽度。
        grad_bg = bg_mask & (dist >= grad_strip)
        if np.count_nonzero(grad_bg) < FLAT_MIN_SAMPLES:
            grad_bg = bg_mask
        surface = _fit_1d_gradient(image, grad_bg, opaque_only=opaque_only)
        if surface is not None:
            grad_target = _median_color(image[grad_bg])
            return Background("gradient", grad_target, surface, opaque_only)

        # Step B：笔画过/漏分割污染 `occupied` 或外缘有 2D 彩晕时，按原始腹地像素主色复核纯色泡。
        core_strip = min(
            CORE_STRIP_MAX, max_dist * CORE_STRIP_RATIO
        )  # 腹地外缘剥离宽度。
        dom = _raw_bubble_solid(
            image, selected, dist, core_strip, opaque_only=opaque_only
        )
        if dom is not None:
            return Background("solid", dom, dom, opaque_only)

    return Background("complex", target, None, opaque_only)


def refine_bubble_cavity(image, fence_mask, surface, *, opaque_only=False):
    """在气泡围栏内沿纯色或 1D 渐变表面执行 4-连通同色泛洪并填平内部文字孔洞。

    使用 4-连通阻止 1px 细斜线黑框被对角穿透，统一服务于纯色泡预精修与渐变泡内腔贴合。
    """
    fence = fence_mask > 0
    if opaque_only and image.shape[2] == 4:
        fence = fence & (image[:, :, 3] == 255)
    if not np.any(fence):
        return np.zeros(fence_mask.shape, np.uint8)
    dist = inner_distance(fence)
    max_d = float(dist.max())
    strip = min(CORE_STRIP_MAX, max_d * CORE_STRIP_RATIO)  # 腹地安全种子剥离宽度。
    target = (
        np.broadcast_to(surface, image.shape) if surface.ndim > 1 else surface
    )  # 广播后的参考底色面。
    diff = np.max(np.abs(image.astype(np.int16) - target.astype(np.int16)), axis=2)
    similar = fence & (diff <= CAVITY_COLOR_DISTANCE)  # 围栏内与底色面容差匹配的像素。
    seed = similar & (dist >= strip)  # 腹地中心泛洪种子。
    if not np.any(seed):
        seed = similar & (dist >= max(1.0, max_d * CAVITY_SEED_FALLBACK_RATIO))
    if not np.any(seed):
        return np.zeros(fence_mask.shape, np.uint8)
    connected = keep_connected(similar, seed, connectivity=4)
    cavity = fill_holes(connected) & fence_mask  # 填平泡内悬空文字孔洞并夹紧在围栏内。
    if opaque_only and image.shape[2] == 4:
        cavity[image[:, :, 3] != 255] = 0
    return keep_major_mask(cavity)


def add_touching_glyphs(cavity, area_mask, raw_mask, fence_mask, core_prob, erase_mask):
    """基于字芯归属与内腔包围度双门控，仅补擦戳在气泡黑框内壁的泡内触壁字。

    - `area_mask` 归属比拦截气泡开口外侧的骑边独立小字；
    - `cavity` 外环包围度拦截粗黑爆炸框误检与泡外骑边字。
    """
    cav_b = cavity > 0
    area_b = area_mask > 0
    core_mask = (core_prob >= CORE_MAIN_PROB) & (
        fence_mask > 0
    )  # 围栏内高置信字芯掩码。
    if not np.any(core_mask & ~cav_b & area_b):
        return cavity
    count, labels = cv2.connectedComponents(core_mask.astype(np.uint8), connectivity=8)
    ring_kernel = ellipse(TOUCHING_RING_RADIUS)
    dilate_kernel = ellipse(TOUCHING_DILATE_RADIUS)
    added = np.zeros_like(cavity)  # 通过双门控待补擦的触壁笔画累计掩码。
    for cid in range(1, count):
        comp = labels == cid
        out_part = comp & ~cav_b  # 戳出光滑内腔外的字芯部分。
        if np.count_nonzero(out_part) < TOUCHING_MIN_PIXELS:
            continue
        total = int(np.count_nonzero(comp))
        if np.count_nonzero(comp & area_b) < total * TOUCHING_MIN_AREA_RATIO:
            continue
        ring = (
            cv2.dilate(comp.astype(np.uint8) * 255, ring_kernel) > 0
        ) & ~comp  # 连通域紧邻外环。
        ring_px = int(np.count_nonzero(ring))
        if (
            not ring_px
            or np.count_nonzero(ring & cav_b) < ring_px * TOUCHING_MIN_ENCLOSURE
        ):
            continue
        stroke = (
            cv2.dilate(out_part.astype(np.uint8) * 255, dilate_kernel)
            & erase_mask
            & raw_mask
        )  # 仅按抗锯齿 1px 范围补擦，且严格夹紧在原始气泡领地与消字掩码内。
        added |= stroke
    if not np.any(added):
        return cavity
    return fill_holes(cavity | added) & fence_mask


def sample_ring_color(image, mask, excluded, fallback, *, opaque_only=False):
    """避开已占用区域，依次尝试近环、外环和组背景色。"""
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


def _fallback_text_color(target):
    """无可用字芯像素时，按背景亮度回退到高对比纯黑或纯白。"""
    if target is None:
        return [0, 0, 0]
    return [0, 0, 0] if median_luma(target[:3]) >= 128 else [255, 255, 255]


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


def _select_layer_bgr(src_bgr, prob, valid, *, high_th, main_th, low_th, min_pixels):
    """优先取高置信像素避开边缘抗锯齿混色，样本不足时按梯队平滑退让。"""
    main_mask = (prob >= main_th) if valid is None else (valid & (prob >= main_th))
    main_count = int(
        np.count_nonzero(main_mask)
    )  # 主档置信像素数，同时用作描边面积比基准。
    if main_count >= min_pixels:
        high_mask = (prob >= high_th) if valid is None else (valid & (prob >= high_th))
        # 高置信像素足够时仅采高置信核心，避免边缘混色；过稀时退回主档防极细笔画偏色。
        if np.count_nonzero(high_mask) >= max(
            min_pixels * HIGH_PROB_MIN_FACTOR, int(main_count * HIGH_PROB_MIN_RATIO)
        ):
            return src_bgr[high_mask], main_count
        return src_bgr[main_mask], main_count
    if low_th is not None:
        low_mask = (prob >= low_th) if valid is None else (valid & (prob >= low_th))
        low_count = int(np.count_nonzero(low_mask))
        if low_count >= min_pixels:
            return src_bgr[low_mask], low_count
    return None, main_count


def _lab_distance(rgb_a, bgr_b):
    """计算 RGB 三元组与 BGR 三元组之间的 CIELAB 欧氏色差。"""
    lab_a, lab_b = _bgr_to_lab(np.asarray([rgb_a[::-1], bgr_b[:3]], np.uint8))
    return float(np.linalg.norm(lab_a - lab_b))


def sample_text_style(
    original,
    core_prob,
    stroke_prob,
    *,
    region=None,
    target=None,
    opaque_only=False,
    solid_bg=False,
):
    """由 `LGTextMask` 的字芯与描边概率图直接提取 `(textColor, strokeColor)`。"""
    src_bgr = original[:, :, :3]
    valid = None if region is None else (region > 0)  # 可选采样范围掩码，缺省覆盖整窗。
    if original.shape[2] == 4:
        alpha = original[:, :, 3]
        # 实底 4 通道图优先仅采全不透明像素防半透明边缘混色，样本不足时回落可见文字 alpha 门槛。
        opaque = alpha == 255
        opaque_valid = opaque if valid is None else (valid & opaque)
        if opaque_only and np.count_nonzero(opaque_valid) >= CORE_MIN_PIXELS:
            valid = opaque_valid
        else:
            visible = alpha >= VISIBLE_TEXT_ALPHA
            valid = visible if valid is None else (valid & visible)

    def extract(sample_mask):
        """在指定有效采样掩码上提取字芯与可选实色主描边。"""
        core_bgr, core_count = _select_layer_bgr(
            src_bgr,
            core_prob,
            sample_mask,
            high_th=CORE_HIGH_PROB,
            main_th=CORE_MAIN_PROB,
            low_th=CORE_LOW_PROB,
            min_pixels=CORE_MIN_PIXELS,
        )
        if core_bgr is None:
            return None, None
        text = _snap_text_rgb(
            _dominant_color(
                core_bgr, bin_size=TEXT_CORE_BIN, distance=TEXT_CORE_DISTANCE
            )
        )
        # 独立 Sigmoid 头下描边与字芯互斥采样，防交界重叠混色或虚增描边面积。
        not_core = core_prob < CORE_MAIN_PROB
        stroke_mask = not_core if sample_mask is None else (sample_mask & not_core)
        stroke_bgr, stroke_count = _select_layer_bgr(
            src_bgr,
            stroke_prob,
            stroke_mask,
            high_th=STROKE_HIGH_PROB,
            main_th=STROKE_MAIN_PROB,
            low_th=None,
            min_pixels=STROKE_MIN_PIXELS,
        )
        if stroke_bgr is None or stroke_count < round(
            core_count * STROKE_MIN_CORE_RATIO
        ):
            return text, None
        stroke = _snap_text_rgb(
            _dominant_color(
                stroke_bgr, bin_size=TEXT_CORE_BIN, distance=TEXT_CORE_DISTANCE
            )
        )
        ink_lab, stroke_lab = _bgr_to_lab(
            np.asarray([text[::-1], stroke[::-1]], np.uint8)
        )
        return (
            text,
            stroke
            if float(np.linalg.norm(ink_lab - stroke_lab)) >= STROKE_MIN_LAB_DE
            else None,
        )

    text, stroke = extract(valid)
    if text is None:
        return _fallback_text_color(target), None

    # 已知实底区域若字色与底色近乎同色，说明字芯概率图被底色污染，剔除近底色像素重采或回退反色。
    if (
        solid_bg
        and target is not None
        and _lab_distance(text, target) < MIN_TEXT_BG_LAB_DE
    ):
        not_bg = (
            np.max(
                np.abs(src_bgr.astype(np.int16) - target[:3].astype(np.int16)), axis=2
            )
            > TEXT_BG_EXCLUSION_DISTANCE
        )
        retry_mask = not_bg if valid is None else (valid & not_bg)
        retry_text, retry_stroke = extract(retry_mask)
        if (
            retry_text is not None
            and _lab_distance(retry_text, target) >= MIN_TEXT_BG_LAB_DE
        ):
            return retry_text, retry_stroke
        return _fallback_text_color(target), None

    return text, stroke


def render_fill(
    image, mask, color, *, transition_width=TRANSITION_WIDTH, edge_mask=None
):
    """透明底直接清零；纯色标量或 1D 渐变广播表面按需在选区边缘向内平滑混合。"""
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
    if transition_width <= 0:
        return result
    # 相邻笔画可以共用外缘，写入仍限于本区。贴近画布边沿时沿图内距离渐变。
    distance = cv2.distanceTransform(
        mask if edge_mask is None else edge_mask, cv2.DIST_L2, cv2.DIST_MASK_PRECISE
    )
    limit = 0.5 + transition_width
    edge = selected & (distance < limit)
    alpha = np.clip((distance[edge] - 0.5) / transition_width, 0, 1)[:, None]
    result[edge] = np.floor(
        image[edge] * (1 - alpha) + result[edge] * alpha + 0.5
    ).astype(np.uint8)
    return result
