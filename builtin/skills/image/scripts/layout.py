"""基于字芯概率图的像素级版式测量（方向、倾角、斜框矫正、左对齐、原字号）与分镜感知阅读排序。"""

import math
import re
from dataclasses import dataclass

import cv2
import fill
import numpy as np

# 分割、取色与版式测量共用 `fill.CORE_MAIN_PROB`，淡字仅在方向判断时降低门槛。
CORE_FALLBACK_PROB = 0.42  # 极细淡字芯不足时的回退门槛。
CORE_ALIGN_PROB = 0.45  # 行带投影切分（对齐、行段距与西文字号校准）门槛。
GLYPH_MIN_AREA = 4  # 有效字块连通域最小像素面积。
GLYPH_MIN_RATIO = 0.08  # 有效字块相对最大连通域的面积占比下限（排噪与标点）。
SOURCE_FONT_SIZE_MIN = 4  # 输出原文字号估计值的下限（与绘字最小字号规则一致）。
SOURCE_FONT_SIZE_SCALE = 1.30  # 字芯尺寸到原稿排字字号的实测校准倍率。

# 各向异性定向连带横竖排分类参数。
DIR_MIN_PIXELS = 10  # 像素级方向判断所需的最少字芯像素。
DIR_SINGLE_LINE_RATIO = 1.85  # 跨轴宽度不超该倍数且显长时直接判单行/单列。
DIR_SINGLE_ASPECT = 1.25  # 单行/单列直接判定的最小长宽比。
DIR_CLOSE_SCALE = (
    0.50  # 沿阅读轴焊合字距的核长比例：覆盖紧邻字距同时避免跨列/跨行误焊。
)
DIR_BAND_MIN_AREA = 12.0  # 参与条带伸长率统计的最小连通块面积。
DIR_BLOB_MAX_CROSS = 2.0  # 条带中位厚度超过字号此倍数时施加胖块惩罚。
DIR_VALLEY_WEIGHT = 1.5  # 投影空谷分离度评分权重。
DIR_CONFIDENT_MARGIN = 0.18  # 纵横分差达此值才视为高置信结果。
DIR_SINGLE_LINE_MARGIN = 9.0  # 明确单行/单列多字区的高置信分差。
DIR_SHORT_WORD_CHARS = 3  # 实质字数不超过此值时不具备稳定排列方向，不参与高置信投票。
DIR_SHORT_SPAN_RATIO = 2.5  # 无文本时以字芯跨度相对字号的倍数判别极短文本。
DIR_FALLBACK_RATIO = 1.30  # 像素不足时凭框形判竖排的高宽比下限。
DIR_TIE_BUBBLE_RATIO = 1.15  # 低置信气泡凭泡形打破平局的高宽比门槛。
WORD_CHAR_RE = re.compile(
    r"\w", re.UNICODE
)  # 统计文本中的实质字符（字母、汉字、假名、数字）。

# 显著倾斜角度自动检测与定向文本框矫正参数（优先避免将正立文本判斜）。
ANGLE_MAX_DEG = 40.0  # 自动扫角上限（避开 45° 正交边界翻转）。
ANGLE_DEADZONE_DEG = 10.0  # 小于该倾角归零，避免扫图与手写微斜扰动普通正立排版。
ANGLE_NOISE_RATIO = 0.05  # 扫角与 OBBox 滤噪连通域面积占比下限。
ANGLE_MIN_PIXELS = 40  # 参与扫角的最少字芯像素数。
ANGLE_MAX_SAMPLES = 4000  # 扫角抽样的目标点数，按整数步长等距取点。
ANGLE_MIN_SPAN = 32  # 参与扫角的最短外接长边（像素）。
ANGLE_MIN_ASPECT = 2.0  # 单行文本触发自动倾角所需的旋正长宽比下限。
ANGLE_SINGLE_BAND_RATIO = 1.9  # 旋正后换行轴跨度不超字号此倍数视为单行。
ANGLE_MIN_GAIN_SINGLE = 1.22  # 单行相对 0° 集中度的最小增益倍率。
ANGLE_MIN_GAIN_MULTI = 1.25  # 多行相对 0° 集中度的最小增益倍率。
ANGLE_MIN_ORTH_RATIO = 1.10  # 主峰相对正交角（±90°）集中度的最小倍率。
OBBOX_PAD_MIN = 4.0  # 无框字芯紧缩矩形四周最小留白（像素）。
OBBOX_PAD_RATIO = 0.25  # 无框字芯紧缩矩形相对字号的四周留白比例。

# 无框行带测量（左对齐、西文字号校准与行段距）参数。
ALIGN_MIN_PIXELS = 20  # 投影切行带所需的最少字芯像素。
ALIGN_MIN_HEIGHT = 4  # 极小文字的行高与左缘容差下限（像素）。
BAND_MAIN_RATIO = 0.55  # 过滤振假名与零散标点条带的相对厚度下限。
BAND_MAX_CHAR_RATIO = 1.80  # 有效行带厚度相对字号的上限，拦截多列/多行粘连。
SPACING_MIN_LINE_HEIGHT = 1.12  # 不高于该值时省略 `lineHeight`，回退绘字默认行距。
SPACING_MAX_LINE_HEIGHT = 2.05  # 测算行距倍率上限，避免稀疏布局过度撑宽。
SPACING_MIN_PARAGRAPH_GAP = 0.25  # 有效段间额外留距下限（单位 em）。
SPACING_MAX_PARAGRAPH_GAP = 1.30  # 有效段间额外留距上限（单位 em）。
SPACING_INTRA_RATIO = 1.35  # 归入段内正常行距集群的最大相对倍率。
SPACING_INTER_RATIO = 1.30  # 判定为显式段间距的最小相对倍率。
ALIGN_WIDTH_SPAN_RATIO = 2.5  # 长短行宽差下限，以中位行高为单位。
ALIGN_LEFT_MAX_RATIO = 0.8  # 左缘偏差上限。
ALIGN_CENTER_MIN_RATIO = 1.2  # 中心偏差下限，避免把居中短句判作左对齐。
ALIGN_CENTER_TO_LEFT_RATIO = 2.2  # 中心偏差至少为左缘偏差的倍数。
ALIGN_FULL_PARAGRAPH_MIN_LINES = 3  # 满行宽段落左对齐判定的最少行数，排除双行居中标题。
ALIGN_FULL_PARAGRAPH_MIN_WIDTH_RATIO = 20  # 满行宽段落中位行宽相对行高的最低倍数。
ALIGN_FULL_PARAGRAPH_LEFT_MAX_RATIO = 0.5  # 满行宽段落的严格左缘偏差上限。

# 分镜感知阅读顺序与页边出版长栏暂移常量。
PANEL_MIN_COVERAGE = 0.45  # 区域至少有该比例面积落入分镜才归属该分镜。
PANEL_CUT_OVERLAP_RATIO = (
    0.12  # 顶层分镜切割容许的相邻边框微重叠占比上限，防止通栏微压边卡死切分。
)
MARGIN_STRIP_EDGE_RATIO = 1 / 8  # 左/右页边带相对单页宽度的占比。
MARGIN_STRIP_MIN_HEIGHT_RATIO = 1 / 3  # 长栏最低高度占页高比例。
AUTO_SPREAD_MIN_ASPECT = 1.5  # 自动推断双页所需的最小宽高比。
AUTO_SPREAD_GUTTER_HALF = 0.01  # 检查中轴两侧各 1% 的窄带。
AUTO_SPREAD_PAPER_LUMA = 220  # 视为留白纸底的最低灰度值。
AUTO_SPREAD_PAPER_RATIO = 0.90  # 容许少量网点、污迹或跨页笔画。


def overlap_area(a, b):
    """计算两个轴对齐矩形 `(x0, y0, x1, y1)` 的交集面积。"""
    ix = min(a[2], b[2]) - max(a[0], b[0])
    iy = min(a[3], b[3]) - max(a[1], b[1])
    return ix * iy if ix > 0 and iy > 0 else 0


def box_union(boxes):
    """返回覆盖所有 `[x, y, w, h]` 矩形的外接框。"""
    left = min(x for x, _, _, _ in boxes)
    top = min(y for _, y, _, _ in boxes)
    right = max(x + w for x, _, w, _ in boxes)
    bottom = max(y + h for _, y, _, h in boxes)
    return [left, top, right - left, bottom - top]


def layout_fields(region):
    """提取清单与绘字请求共用的排版字段，省略未启用的可选属性。"""
    fields = {"direction": region["direction"]}
    for key in ("angle", "align", "sourceFontSize", "lineHeight", "paragraphGap"):
        if key in region and region[key] is not None:
            fields[key] = region[key]
    return fields


def glyph_size(stats):
    """取有效字芯连通域长边的第 80 百分位，排除标点和零散噪点。"""
    if not len(stats):
        return None
    areas = stats[:, cv2.CC_STAT_AREA]
    valid = areas >= max(GLYPH_MIN_AREA, float(areas.max()) * GLYPH_MIN_RATIO)
    if not valid.any():
        return None
    sizes = np.maximum(
        stats[valid, cv2.CC_STAT_WIDTH], stats[valid, cv2.CC_STAT_HEIGHT]
    )
    return float(np.percentile(sizes, 80))


def _band_metrics(band_img, char_sz, *, vertical):
    """计算定向闭运算连带后的加权伸长率（带胖块惩罚）与跨轴空谷占比。"""
    count, _, stats, _ = cv2.connectedComponentsWithStats(band_img)
    if count <= 1:
        return 0.0, 0.0
    areas = stats[1:, cv2.CC_STAT_AREA].astype(np.float64)
    widths = stats[1:, cv2.CC_STAT_WIDTH].astype(np.float64)
    heights = stats[1:, cv2.CC_STAT_HEIGHT].astype(np.float64)
    keep = areas >= max(DIR_BAND_MIN_AREA, float(areas.max()) * GLYPH_MIN_RATIO)
    areas, widths, heights = areas[keep], widths[keep], heights[keep]
    if not len(areas):
        return 0.0, 0.0
    elong = (
        (heights / np.maximum(1.0, widths))
        if vertical
        else (widths / np.maximum(1.0, heights))
    )
    weighted_elong = float(np.sum(elong * areas) / np.sum(areas))
    proj = (band_img > 0).sum(axis=0 if vertical else 1).astype(np.float64)
    valley = float(np.mean(proj <= max(1.0, float(proj.max()) * 0.05)))
    med_cross = float(np.median(widths if vertical else heights))
    limit = char_sz * DIR_BLOB_MAX_CROSS
    penalty = 1.0 if med_cross <= limit else limit / med_cross
    return weighted_elong * penalty, valley


def _estimate_direction(core_prob, binary, char_sz, box_wh, kind, *, short_text=False):
    """字芯稀疏时放宽方向判断，字号和倾角仍以原置信度为准；返回 `(方向, 高置信, 分差)`。"""
    if cv2.countNonZero(binary) < DIR_MIN_PIXELS:
        binary = (core_prob >= CORE_FALLBACK_PROB).astype(np.uint8)
        if cv2.countNonZero(binary) < DIR_MIN_PIXELS:
            bw, bh = box_wh
            vertical = bh > bw * DIR_FALLBACK_RATIO
            return ("vertical-rl" if vertical else "horizontal-tb"), False, 0.0

    x, y, tw, th = cv2.boundingRect(binary)
    sub = binary[y : y + th, x : x + tw]
    char_sz = char_sz or float(min(tw, th))
    if not short_text and max(tw, th) < char_sz * DIR_SHORT_SPAN_RATIO:
        short_text = True

    # 明确单列或单行直接判定；极短文本仍置低置信，避免单字偏旁污染同页投票。
    if tw <= char_sz * DIR_SINGLE_LINE_RATIO and th > tw * DIR_SINGLE_ASPECT:
        return (
            "vertical-rl",
            not short_text,
            0.0 if short_text else DIR_SINGLE_LINE_MARGIN,
        )
    if th <= char_sz * DIR_SINGLE_LINE_RATIO and tw > th * DIR_SINGLE_ASPECT:
        return (
            "horizontal-tb",
            not short_text,
            0.0 if short_text else DIR_SINGLE_LINE_MARGIN,
        )

    # 跨轴严格锁 1px，避免日漫竖排振假名与主列横向焊死。
    k_long = max(3, round(char_sz * DIR_CLOSE_SCALE) | 1)
    v_band = cv2.morphologyEx(sub, cv2.MORPH_CLOSE, np.ones((k_long, 1), np.uint8))
    h_band = cv2.morphologyEx(sub, cv2.MORPH_CLOSE, np.ones((1, k_long), np.uint8))

    v_elong, v_val = _band_metrics(v_band, char_sz, vertical=True)
    h_elong, h_val = _band_metrics(h_band, char_sz, vertical=False)
    v_score = math.log1p(v_elong) + DIR_VALLEY_WEIGHT * v_val
    h_score = math.log1p(h_elong) + DIR_VALLEY_WEIGHT * h_val
    margin = abs(v_score - h_score)
    if not short_text and margin >= DIR_CONFIDENT_MARGIN:
        return ("vertical-rl" if v_score > h_score else "horizontal-tb"), True, margin

    bw, bh = box_wh
    if kind == "bubble":
        if bh > bw * DIR_TIE_BUBBLE_RATIO:
            return "vertical-rl", False, margin
        if bw > bh * DIR_TIE_BUBBLE_RATIO:
            return "horizontal-tb", False, margin
    return ("vertical-rl" if th >= tw else "horizontal-tb"), False, margin


@dataclass(slots=True)
class TextMetrics:
    """一次连通域分析的结果。等同页气泡方向确定后，再沿最终换行轴测倾角。"""

    direction: str
    confident: bool  # 只有方向明确的多字气泡才能参与同页投票。
    direction_margin: float  # 纵横排分差，供同页强共识覆盖边缘弱误判。
    char_size: float | None  # 字芯尺寸，换算原稿字号前也供扫角和紧缩留白使用。
    points: (
        tuple[np.ndarray, np.ndarray] | None
    )  # 滤噪字芯的局部坐标，紧缩框和扫角共用。
    align: str | None
    band_size: float | None = None  # 横排有效行带中位高度，修正拉丁小写 x-height 低估。
    line_height: float | None = None  # 实测行距倍率（超出默认门槛时输出）。
    paragraph_gap: float | None = None  # 实测段间额外留距（单位 em）。

    @property
    def source_font_size(self):
        """按原稿字号校准比例限制无框短译文的放大。"""
        base = self.char_size
        if base is None:
            return None
        if self.direction == "horizontal-tb" and self.band_size is not None:
            base = max(base, self.band_size)
        return max(SOURCE_FONT_SIZE_MIN, round(base * SOURCE_FONT_SIZE_SCALE))


def measure(core, box_wh, kind, *, text=""):
    """只分析本区字芯；不把整窗标签图带到下一阶段。"""
    binary = (core >= fill.CORE_MAIN_PROB).astype(np.uint8)
    _, labels, stats, _ = cv2.connectedComponentsWithStats(binary)
    stats = stats[1:]  # 去掉背景标签。
    size = glyph_size(stats)
    short_text = bool(text) and len(WORD_CHAR_RE.findall(text)) <= DIR_SHORT_WORD_CHARS
    direction, confident, margin = _estimate_direction(
        core, binary, size, box_wh, kind, short_text=short_text
    )
    align, band_size, line_height, paragraph_gap = (
        _measure_block_bands(core, direction, size)
        if kind == "block"
        else (None, None, None, None)
    )
    points = None
    if size is not None:
        areas = stats[:, cv2.CC_STAT_AREA]
        keep = areas >= max(GLYPH_MIN_AREA, float(areas.max()) * ANGLE_NOISE_RATIO)
        ys, xs = np.nonzero(np.r_[False, keep][labels])
        if len(xs) >= ANGLE_MIN_PIXELS:
            points = xs, ys
    return TextMetrics(
        direction,
        confident,
        margin,
        size,
        points,
        align,
        band_size,
        line_height,
        paragraph_gap,
    )


def estimate_angle(metrics):
    """沿换行轴粗扫、精扫字芯投影集中度，仅保留相对正立与正交方向均有显著增益的角度。"""
    if metrics.points is None:
        return 0.0
    xs, ys = metrics.points
    char_sz = metrics.char_size
    if len(ys) > ANGLE_MAX_SAMPLES:
        step = len(ys) // ANGLE_MAX_SAMPLES
        xs, ys = xs[::step], ys[::step]
    dx = xs.astype(np.float64) - float(xs.mean())
    dy = ys.astype(np.float64) - float(ys.mean())
    if (
        max(float(dx.max() - dx.min() + 1), float(dy.max() - dy.min() + 1))
        < ANGLE_MIN_SPAN
    ):
        return 0.0

    bin_w = max(1.5, min(6.0, char_sz * 0.20))
    vertical = metrics.direction == "vertical-rl"
    inv_n2 = 1.0 / (len(dx) ** 2)

    def score_angle(deg, *, orth=False):
        """将点集逆时针旋正 `-deg`（对应顺时针倾角 `deg`），衡量换行轴投影集中度。"""
        rad = math.radians(deg)
        c, s = math.cos(rad), math.sin(rad)
        u = c * dx + s * dy
        v = -s * dx + c * dy
        proj, read = (u, v) if vertical != orth else (v, u)
        bins = np.floor((proj - float(proj.min())) / bin_w).astype(np.int32)
        counts = np.bincount(bins)
        conc = float(np.sum(counts.astype(np.float64) ** 2)) * inv_n2
        return (
            conc,
            float(read.max() - read.min() + 1),
            float(proj.max() - proj.min() + 1),
        )

    coarse = range(-int(ANGLE_MAX_DEG), int(ANGLE_MAX_DEG) + 1, 2)
    best_coarse = max(coarse, key=lambda deg: score_angle(deg)[0])
    fine = [
        best_coarse + k * 0.5
        for k in range(-4, 5)
        if abs(best_coarse + k * 0.5) <= ANGLE_MAX_DEG
    ]
    best_deg, best_conc, best_read, best_proj = float(best_coarse), -1.0, 0.0, 0.0
    for deg in fine:
        conc, read_span, proj_span = score_angle(deg)
        if conc > best_conc:
            best_deg, best_conc, best_read, best_proj = deg, conc, read_span, proj_span

    if abs(best_deg) < ANGLE_DEADZONE_DEG:
        return 0.0
    single_line = best_proj <= char_sz * ANGLE_SINGLE_BAND_RATIO
    if single_line and best_read / max(1.0, best_proj) < ANGLE_MIN_ASPECT:
        return 0.0
    zero_conc = score_angle(0.0)[0]
    min_gain = ANGLE_MIN_GAIN_SINGLE if single_line else ANGLE_MIN_GAIN_MULTI
    if best_conc < zero_conc * min_gain:
        return 0.0
    orth_conc = score_angle(best_deg, orth=True)[0]
    if best_conc < orth_conc * ANGLE_MIN_ORTH_RATIO:
        return 0.0
    return round(best_deg, 1)


def oriented_block_mask(metrics, angle, origin, page_shape, *, clamp_box=None):
    """按倾角将无框字芯包围盒紧缩并加留白（`angle == 0` 退化为正立紧缩框）。"""
    if metrics.points is None or metrics.char_size is None:
        return None
    xs, ys = metrics.points
    char_sz = metrics.char_size
    ox, oy = origin
    page_h, page_w = page_shape
    pad = max(OBBOX_PAD_MIN, char_sz * OBBOX_PAD_RATIO)  # 四周紧缩留白像素。

    # 正立无框直接求轴对齐紧缩框并按需夹紧原框，跳过旋转三角变换与凸多边形填充。
    if angle == 0.0:
        bx0 = max(0, math.floor(ox + float(xs.min()) - pad))
        by0 = max(0, math.floor(oy + float(ys.min()) - pad))
        bx1 = min(page_w, math.ceil(ox + float(xs.max()) + 1.0 + pad))
        by1 = min(page_h, math.ceil(oy + float(ys.max()) + 1.0 + pad))
        if clamp_box is not None:
            cx, cy, cw, ch = clamp_box
            bx0, by0 = max(bx0, cx), max(by0, cy)
            bx1, by1 = min(bx1, cx + cw), min(by1, cy + ch)
        if bx1 <= bx0 or by1 <= by0:
            return None
        return [bx0, by0, bx1 - bx0, by1 - by0], np.full(
            (by1 - by0, bx1 - bx0), 255, np.uint8
        )

    cx, cy = float(xs.mean()), float(ys.mean())
    dx = xs.astype(np.float64) - cx
    dy = ys.astype(np.float64) - cy
    rad = math.radians(angle)
    c, s = math.cos(rad), math.sin(rad)
    u = c * dx + s * dy
    v = -s * dx + c * dy
    u0, u1 = float(u.min()) - pad, float(u.max()) + pad
    v0, v1 = float(v.min()) - pad, float(v.max()) + pad

    corners = np.array(
        [
            [ox + cx + c * cu - s * cv, oy + cy + s * cu + c * cv]
            for cu, cv in ((u0, v0), (u1, v0), (u1, v1), (u0, v1))
        ],
        dtype=np.float64,
    )
    bx0 = max(0, math.floor(corners[:, 0].min()))
    by0 = max(0, math.floor(corners[:, 1].min()))
    bx1 = min(page_w, math.ceil(corners[:, 0].max()))
    by1 = min(page_h, math.ceil(corners[:, 1].max()))
    if bx1 <= bx0 or by1 <= by0:
        return None

    local_pts = np.rint(corners - [bx0, by0]).astype(np.int32)
    mask = np.zeros((by1 - by0, bx1 - bx0), np.uint8)
    cv2.fillConvexPoly(mask, local_pts, 255)
    if not np.any(mask):
        return None
    return [bx0, by0, bx1 - bx0, by1 - by0], mask


def _left_aligned(rows):
    """行长参差时按左缘显著优于中心判左对齐；多行满宽正文段按严格左缘齐整判左对齐。"""
    left, top, right, bottom = np.asarray(rows).T
    height = max(ALIGN_MIN_HEIGHT, float(np.median(bottom - top)))
    widths = right - left
    center = (left + right) / 2
    left_error = float(np.max(np.abs(left - np.median(left))))
    center_error = float(np.max(np.abs(center - np.median(center))))
    if float(np.ptp(widths)) < height * ALIGN_WIDTH_SPAN_RATIO:
        return bool(
            len(rows) >= ALIGN_FULL_PARAGRAPH_MIN_LINES
            and float(np.median(widths))
            >= height * ALIGN_FULL_PARAGRAPH_MIN_WIDTH_RATIO
            and left_error
            <= max(ALIGN_MIN_HEIGHT, height * ALIGN_FULL_PARAGRAPH_LEFT_MAX_RATIO)
            and left_error <= center_error
        )
    return bool(
        left_error <= max(ALIGN_MIN_HEIGHT, height * ALIGN_LEFT_MAX_RATIO)
        and center_error
        >= max(left_error * ALIGN_CENTER_TO_LEFT_RATIO, height * ALIGN_CENTER_MIN_RATIO)
    )


def _measure_block_bands(core_prob, direction, char_size):
    """沿换行轴投影切行带，一次输出横排左对齐、有效行带厚度与行段距。"""
    binary = (core_prob >= CORE_ALIGN_PROB).astype(np.uint8)
    if int(np.count_nonzero(binary)) < ALIGN_MIN_PIXELS:
        return None, None, None, None
    vertical = direction == "vertical-rl"
    proj = binary.sum(axis=0 if vertical else 1)
    peak = int(proj.max())
    if peak == 0:
        return None, None, None, None
    active = proj >= max(1, int(peak * 0.05))
    edges = np.diff(np.concatenate(([0], active.astype(np.int8), [0])))
    raw_bands = []  # `(起止换行坐标, 阅读轴首尾坐标)` 原始投影条带列表。
    for start, end in zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)):
        if end - start < ALIGN_MIN_HEIGHT:
            continue
        span = (
            np.nonzero(binary[:, start:end].any(axis=1))[0]
            if vertical
            else np.nonzero(binary[start:end, :].any(axis=0))[0]
        )
        if len(span):
            raw_bands.append(
                (int(start), int(end), float(span.min()), float(span.max() + 1))
            )
    if not raw_bands:
        return None, None, None, None

    med_thick = float(np.median([end - start for start, end, _, _ in raw_bands]))
    bands = [
        b for b in raw_bands if (b[1] - b[0]) >= med_thick * BAND_MAIN_RATIO
    ] or raw_bands  # 剔除振假名与零散标点后的主行带列表。
    band_size = float(
        np.median([end - start for start, end, _, _ in bands])
    )  # 主行带中位厚度。

    align = None
    if not vertical and len(bands) >= 2:
        rows = [
            (left, float(start), right, float(end)) for start, end, left, right in bands
        ]
        if _left_aligned(rows):
            align = "start"

    # 仅在行带未跨行/跨列粘连时采信行带厚度与行段距。
    if char_size is not None and band_size > char_size * BAND_MAX_CHAR_RATIO:
        return align, None, None, None

    line_height = None
    paragraph_gap = None
    if len(bands) >= 2:
        centers = [(start + end) * 0.5 for start, end, _, _ in bands]
        pitches = np.asarray(
            [centers[i + 1] - centers[i] for i in range(len(centers) - 1)],
            dtype=np.float64,
        )  # 相邻行带中心距序列。
        p_low = float(
            np.percentile(pitches, 35)
        )  # 用低分位锚定段内正常行距，避免段间大距拉偏。
        intra = pitches[pitches <= p_low * SPACING_INTRA_RATIO]
        intra_pitch = (
            float(np.median(intra)) if len(intra) else float(np.median(pitches))
        )  # 段内基准行距（像素）。
        # 以最终有效字号基准换算倍率，与绘字引擎 `fontSize * lineHeight` 保持同一尺度。
        font_base = (
            max(char_size, band_size)
            if not vertical and char_size is not None
            else (char_size or band_size)
        ) * SOURCE_FONT_SIZE_SCALE
        raw_lh = intra_pitch / max(1.0, font_base)
        if raw_lh > SPACING_MIN_LINE_HEIGHT:
            line_height = round(min(SPACING_MAX_LINE_HEIGHT, raw_lh), 2)
        inter = pitches[
            pitches > intra_pitch * SPACING_INTER_RATIO
        ]  # 超出正常行距的显式段间距集群。
        if len(inter):
            raw_gap = (float(np.median(inter)) - intra_pitch) / max(1.0, font_base)
            if raw_gap >= SPACING_MIN_PARAGRAPH_GAP:
                paragraph_gap = round(min(SPACING_MAX_PARAGRAPH_GAP, raw_gap), 2)

    return align, (None if vertical else band_size), line_height, paragraph_gap


def _infer_wide_spread(rects, image):
    """左右均有独立文字且装订位置留白时才推断为双页。"""
    height, width = image.shape[:2]
    if width / height < AUTO_SPREAD_MIN_ASPECT:
        return False
    mid = width // 2
    radius = max(1, round(width * AUTO_SPREAD_GUTTER_HALF))
    if not any(x1 <= mid - radius for _, _, x1, _ in rects):
        return False
    if not any(x0 >= mid + radius for x0, _, _, _ in rects):
        return False
    gutter = cv2.cvtColor(image[:, mid - radius : mid + radius], cv2.COLOR_BGR2GRAY)
    return float(np.mean(gutter >= AUTO_SPREAD_PAPER_LUMA)) >= AUTO_SPREAD_PAPER_RATIO


def _xy_cut(ids, rects, direction, axes, *, top_level):
    """按指定轴序递归 XY-cut 排序；先试严格零重叠，切不开时允许极小边框微交叠，仍切不开按几何坐标兜底。"""
    if len(ids) < 2:
        return list(ids)
    for axis in axes:
        ordered_ids = sorted(
            ids, key=lambda i: (rects[i][axis] + rects[i][axis + 2]) * 0.5
        )
        # 顶层分镜与格内连体气泡都可能存在数像素微碰边，先试严格零重叠，再允许不超过较短边长 12% 的微交叠切分。
        for allow_overlap in (False, True):
            extent = -math.inf
            extent_span = 0.0
            blocks = []
            for idx in ordered_ids:
                start, end = rects[idx][axis], rects[idx][axis + 2]
                span = max(1.0, end - start)
                tol = (
                    min(extent_span, span) * PANEL_CUT_OVERLAP_RATIO
                    if allow_overlap
                    else 0.0
                )
                if start >= extent - tol:
                    blocks.append([])
                    extent = end
                    extent_span = span
                elif end > extent:
                    extent = end
                    extent_span = span
                blocks[-1].append(idx)
            if len(blocks) > 1:
                if axis == 0 and direction == "rtl":
                    blocks.reverse()
                return [
                    i
                    for block in blocks
                    for i in _xy_cut(block, rects, direction, axes, top_level=top_level)
                ]

    def fallback_key(idx):
        """分镜按上缘排序，格内按书写方向比较中心。"""
        x0, y0, x1, y1 = rects[idx]
        cx, cy = (x0 + x1) * 0.5, (y0 + y1) * 0.5
        if top_level:
            return (y0, -x1 if direction == "rtl" else x0)
        return (-cx, cy) if direction == "rtl" else (cy, cx)

    return sorted(ids, key=fallback_key)


def _sort_half_page(member_ids, rects, half_panels, direction):
    """单页（或双页的半页）内先按 `panel` 归组做顶层排序，再在分镜内部排气泡与无框顺序。"""
    if len(member_ids) < 2:
        return list(member_ids)
    # 单格（常为无框彩漫误检的整页大框）不构成有效分镜切分，退回顶层行优先避免整页按列切碎。
    active_panels = half_panels if len(half_panels) >= 2 else ()

    panel_groups = {}  # panel_index -> [member_ids]
    units = []  # 顶层单元：(unit_rect, [member_ids])
    for idx in member_ids:
        rx0, ry0, rx1, ry1 = rects[idx]
        r_area = max(1, (rx1 - rx0) * (ry1 - ry0))
        best_panel = None
        best_area = math.inf
        for p_idx, (px0, py0, px1, py1) in enumerate(active_panels):
            if (
                overlap_area(rects[idx], active_panels[p_idx])
                >= PANEL_MIN_COVERAGE * r_area
            ):
                p_area = (px1 - px0) * (py1 - py0)
                if p_area < best_area:
                    best_area = p_area
                    best_panel = p_idx
        if best_panel is not None:
            panel_groups.setdefault(best_panel, []).append(idx)
        else:
            units.append((rects[idx], [idx]))

    for p_idx, members in panel_groups.items():
        units.append((active_panels[p_idx], members))

    unit_rects = [rect for rect, _ in units]
    unit_order = _xy_cut(
        list(range(len(units))), unit_rects, direction, (1, 0), top_level=True
    )
    inner_axes = (0, 1) if direction == "rtl" else (1, 0)
    ordered = []
    for u_idx in unit_order:
        members = units[u_idx][1]
        if len(members) > 1:
            ordered.extend(
                _xy_cut(members, rects, direction, inner_axes, top_level=False)
            )
        else:
            ordered.extend(members)
    return ordered


def page_group_order(groups, image, direction, is_spread=False, panels=None):
    """按各区的 `(kind, box)` 与可选 `panels` 返回分镜感知阅读序下标。"""
    if len(groups) < 2:
        return list(range(len(groups)))
    height, width = image.shape[:2]
    rects = [(x, y, x + w, y + h) for _, (x, y, w, h) in groups]
    panel_rects = [tuple(p) for p in (panels or ())]

    effective_spread = is_spread or _infer_wide_spread(
        rects, image
    )  # 显式跨页优先，否则按宽幅留白中缝兜底分半。

    # 只有含气泡的分镜页才把出版长栏和同侧附着框移到页末，纯无框 CG 的首尾列仍属正文。
    page_width = width / 2 if effective_spread else width
    left_edge = page_width * MARGIN_STRIP_EDGE_RATIO
    right_edge = width - left_edge
    min_strip_height = height * MARGIN_STRIP_MIN_HEIGHT_RATIO

    def margin_side(rect):
        """只处理完全落在左右页边带内的区域。"""
        if rect[2] <= left_edge:
            return "left"
        if rect[0] >= right_edge:
            return "right"
        return None

    margin_ids = set()
    if any(kind == "bubble" for kind, _ in groups):
        margins = {"left": [], "right": []}
        for i, (kind, _) in enumerate(groups):
            side = margin_side(rects[i])
            if kind == "block" and side is not None:
                margins[side].append(i)
        for ids in margins.values():
            strips = [i for i in ids if rects[i][3] - rects[i][1] >= min_strip_height]
            for i in ids:
                if any(
                    rects[i][1] < rects[j][3] and rects[j][1] < rects[i][3]
                    for j in strips
                ):
                    margin_ids.add(i)

    main_ids = [i for i in range(len(groups)) if i not in margin_ids]
    if effective_spread:
        mid = width / 2
        halves = [
            ([i for i in main_ids if rects[i][0] + rects[i][2] < width], (0, mid)),
            ([i for i in main_ids if rects[i][0] + rects[i][2] >= width], (mid, width)),
        ]
        if direction == "rtl":
            halves.reverse()
        ordered = []
        for half_ids, (hx0, hx1) in halves:
            clipped_panels = []
            for px0, py0, px1, py1 in panel_rects:
                cx0, cx1 = max(px0, hx0), min(px1, hx1)
                if cx1 > cx0 and py1 > py0:
                    clipped_panels.append((cx0, py0, cx1, py1))
            ordered.extend(_sort_half_page(half_ids, rects, clipped_panels, direction))
    else:
        ordered = _sort_half_page(main_ids, rects, panel_rects, direction)

    return ordered + sorted(margin_ids)
