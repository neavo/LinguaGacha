"""基于字芯概率图的像素级版式测量（方向、倾角、斜框矫正、左对齐、原字号）与分镜感知阅读排序。"""

import math
import re
from dataclasses import dataclass

import cv2
import fill
import numpy as np

# 分割、取色与版式测量共用 `fill.CORE_MAIN_PROB` 与低档回退 `fill.CORE_LOW_PROB`。
CORE_ALIGN_PROB = 0.45  # 换行轴行带投影切分（原字号、左对齐与行段距）门槛。
GLYPH_MIN_AREA = 4  # 有效字块连通域最小像素面积。
GLYPH_MIN_RATIO = 0.08  # 有效字块相对最大连通域的面积占比下限（排噪与标点）。
SOURCE_FONT_SIZE_MIN = 4  # 输出原文字号估计值的下限（与绘字最小字号规则一致）。
SOURCE_FONT_SIZE_SCALE = 1.15  # 主行带墨高到绘字字号的校准倍率（对齐 LGBaseFont）。

# 方向与显著倾角门控参数（消费 LGTextMask orient 头，过滤空字芯、短文本与正立微偏）。
DIR_MIN_PIXELS = 10  # 信任模型方向与倾角所需的最少字芯像素数。
ORIENT_CONFIDENT_PROB = 0.75  # 高置信方向最低单向概率（竖排 >= 0.75 或横排 <= 0.25）。
DIR_SHORT_WORD_CHARS = 3  # 实质字数不超此值时禁自动倾角，交框形或同页共识裁决。
DIR_SHORT_SPAN_RATIO = 2.5  # 字芯外接跨度相对字号不足该倍数时按短文本处理。
DIR_BOX_RATIO = 1.15  # 缺排列轴时凭框形倾向竖排或横排的长短边比门槛。
WORD_CHAR_RE = re.compile(r"\w", re.UNICODE)  # 匹配实质字符（字母、汉字、假名、数字）。

# 倾角门控：小于死区归零滤除手写微偏，上限对齐模型 ±45° 训练域，短跨度拦截小像素 UI 误倾。
ANGLE_DEADZONE_DEG = 8.0  # 启用倾斜排版的最小绝对倾角（度）。
ANGLE_MAX_DEG = 50.0  # 允许的自动倾角上限（度）。
ANGLE_MIN_SPAN = 32  # 启用倾斜排版所需的最短字芯外接长边（像素）。

# 无框定向紧缩框留白参数。
OBBOX_EM_PAD_RATIO = 0.10  # 无框紧缩框承接 em-square 相对墨高差值的单侧留白比例。
OBBOX_ROTATION_PAD = 0.5  # 倾斜旋正距离场采样扣减的对称补偿像素。
OBBOX_STROKE_RATIO = 0.16  # 与 src/shared/image-text.ts 共用的绘字描边比例。
OBBOX_STROKE_MIN, OBBOX_STROKE_MAX = 1.5, 10.0  # 绘字描边像素上下限。
OBBOX_PIXEL_GATE_MARGIN = 1.0 + math.sqrt(2.0)  # 抗锯齿余量与像素门禁 √2 距离校正。

# 换行轴行带投影（原字号、无框左对齐与行段距）参数。
ALIGN_MIN_PIXELS = 20  # 投影切行带所需的最少字芯像素。
ALIGN_MIN_HEIGHT = 4  # 极小文字的行高与左缘容差下限（像素）。
BAND_PROJ_RATIO = 0.08  # 主行带投影门槛（相对非零投影 P75，免疫单根横杠尖峰）。
BAND_SPLIT_RATIO = 0.25  # 粘连宽带深谷切分门槛（相对非零投影 P75，拆开微倾浅谷）。
BAND_CORE_MASS_RATIO = 0.25  # 骨干行带相对最大墨量下限，防碎带拉垮行厚基准。
BAND_MAIN_RATIO = 0.60  # 过滤 0.5em 振假名与零散标点条带的相对厚度下限。
BAND_CAP_MAX_GAP = 2  # 主带吸纳紧邻窄升/降部或重音帽的最大非零浅谷宽（像素）。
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
PANEL_CUT_OVERLAP_RATIO = 0.12  # XY-cut 容许的相邻边框微重叠占比上限。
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
    """提取清单与绘字请求共用的排版及样式字段，省略未启用的可选属性。"""
    fields = {"direction": region["direction"]}
    for key in (
        "font",
        "fontWeight",
        "fontSize",
        "strokeWidth",
        "angle",
        "align",
        "sourceFontSize",
        "lineHeight",
        "paragraphGap",
    ):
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


@dataclass(slots=True)
class TextMetrics:
    """单次区域版式裁决结果，供同页气泡共识与后续原字号、紧缩框计算使用。"""

    direction: str  # 书写方向（`horizontal-tb` 或 `vertical-rl`）。
    confident: bool  # 具备稳定排列轴的高置信结果（参与气泡投票且不被共识覆盖）。
    angle: float  # 过滤短文本与死区后的顺时针倾角（度，0.0 表示正立）。


def measure(core, box_wh, *, is_vertical, raw_angle, text=""):
    """结合本区字芯尺度与 LGTextMask 方向头输出，裁决方向、置信度与有效倾角。"""
    bw, bh = box_wh
    binary = (core >= fill.CORE_MAIN_PROB).astype(np.uint8)  # 主档字芯二值图。
    if cv2.countNonZero(binary) < DIR_MIN_PIXELS:
        # 极细淡字回退至低档字芯门槛；仍不足时模型方向不可信，直接按框形兜底。
        binary = (core >= fill.CORE_LOW_PROB).astype(np.uint8)
        if cv2.countNonZero(binary) < DIR_MIN_PIXELS:
            direction = "vertical-rl" if bh > bw * DIR_BOX_RATIO else "horizontal-tb"
            return TextMetrics(direction, False, 0.0)

    _, _, stats, _ = cv2.connectedComponentsWithStats(binary)
    _, _, tw, th = cv2.boundingRect(binary)  # 有效字芯的紧凑外接宽高。
    ref_size = glyph_size(stats[1:]) or float(min(tw, th))  # 参考字芯主尺度（像素）。
    # 1~3 字或外接跨度过短时缺乏稳定排列基线，禁自动旋转并交由框形与同页共识裁决。
    short_text = (
        bool(text) and len(WORD_CHAR_RE.findall(text)) <= DIR_SHORT_WORD_CHARS
    ) or max(tw, th) < ref_size * DIR_SHORT_SPAN_RATIO

    # 模型原始方向预测与单向高置信投票门槛。
    model_dir = "vertical-rl" if is_vertical >= 0.5 else "horizontal-tb"
    if short_text:
        if bh > bw * DIR_BOX_RATIO:
            direction = "vertical-rl"
        elif bw > bh * DIR_BOX_RATIO:
            direction = "horizontal-tb"
        else:
            direction = model_dir
        return TextMetrics(direction, False, 0.0)

    confident = max(is_vertical, 1.0 - is_vertical) >= ORIENT_CONFIDENT_PROB
    angle = (
        round(raw_angle, 1)
        if (
            max(tw, th) >= ANGLE_MIN_SPAN
            and ANGLE_DEADZONE_DEG <= abs(raw_angle) <= ANGLE_MAX_DEG
        )
        else 0.0
    )
    return TextMetrics(model_dir, confident, angle)


def _block_pad(ref_font_size, angle):
    """按绘字像素门禁（描边半宽 + AA + √2）与 em-square 差值对称预留无框四周留白。"""
    # 绘字描边宽度（像素），与 `src/shared/image-text.ts` 共用同一夹紧公式。
    stroke = min(
        OBBOX_STROKE_MAX, max(OBBOX_STROKE_MIN, ref_font_size * OBBOX_STROKE_RATIO)
    )
    return math.ceil(
        stroke * 0.5
        + OBBOX_PIXEL_GATE_MARGIN
        + ref_font_size * OBBOX_EM_PAD_RATIO
        + (OBBOX_ROTATION_PAD if angle != 0.0 else 0.0)
    )


def oriented_block_mask(core, angle, origin, page_shape, *, font_size=None):
    """按倾角将无框字芯包围盒紧缩并对称预留像素门禁留白（`angle == 0` 退化为正立紧缩框）。"""
    binary = (core >= fill.CORE_MAIN_PROB).astype(np.uint8)
    _, labels, stats, _ = cv2.connectedComponentsWithStats(binary)
    stats = stats[1:]  # 去掉背景标签。
    if not len(stats):
        return None
    keep = stats[:, cv2.CC_STAT_AREA] >= GLYPH_MIN_AREA  # 滤除离散小噪点连通域。
    if not keep.any():
        return None
    # 优先用实测原字号计算门禁留白，缺失时回退字芯连通域粗尺度。
    ref_size = font_size if font_size is not None else glyph_size(stats)
    if ref_size is None:
        return None

    ox, oy = origin
    page_h, page_w = page_shape
    pad = _block_pad(float(ref_size), angle)  # 无框紧缩框四周安全留白（像素）。

    # 正立无框直接由有效连通域统计求外接框，免分配像素坐标并跳过旋转凸包；邻区避让交由下游 writable 护栏。
    if angle == 0.0:
        kept = stats[keep]
        x0 = float(kept[:, cv2.CC_STAT_LEFT].min())
        y0 = float(kept[:, cv2.CC_STAT_TOP].min())
        x1 = float((kept[:, cv2.CC_STAT_LEFT] + kept[:, cv2.CC_STAT_WIDTH]).max())
        y1 = float((kept[:, cv2.CC_STAT_TOP] + kept[:, cv2.CC_STAT_HEIGHT]).max())
        bx0 = max(0, math.floor(ox + x0 - pad))
        by0 = max(0, math.floor(oy + y0 - pad))
        bx1 = min(page_w, math.ceil(ox + x1 + pad))
        by1 = min(page_h, math.ceil(oy + y1 + pad))
        if bx1 <= bx0 or by1 <= by0:
            return None
        return [bx0, by0, bx1 - bx0, by1 - by0], np.full(
            (by1 - by0, bx1 - bx0), 255, np.uint8
        )

    # 仅倾斜无框提取有效字芯点集，旋正求定向包围盒并填成凸多边形掩码。
    ys, xs = np.nonzero(np.r_[False, keep][labels])
    cx, cy = float(xs.mean()), float(ys.mean())
    dx = xs.astype(np.float64) - cx
    dy = ys.astype(np.float64) - cy
    rad = math.radians(angle)
    c, s = math.cos(rad), math.sin(rad)
    u = c * dx + s * dy  # 旋正后水平轴坐标。
    v = -s * dx + c * dy  # 旋正后垂直轴坐标。
    u0, u1 = float(u.min()) - pad, float(u.max()) + pad
    v0, v1 = float(v.min()) - pad, float(v.max()) + pad

    # 定向紧缩框四角反旋回整页坐标系的浮点顶点。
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


def _active_runs(mask, offset=0):
    """提取布尔掩码中全部连续 `True` 游程的 `[start, end)` 区间并加上 `offset`。"""
    edges = np.diff(np.concatenate(([0], mask.astype(np.int8), [0])))
    return [
        (offset + int(s), offset + int(e))
        for s, e in zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1))
    ]


def _project_bands(proj):
    """以非零投影 P75 切出主行带 `(start, end)`，拆开浅谷粘连、按骨干 P75 过滤碎带并吸纳紧邻细帽。"""
    nz = proj[proj > 0]
    if not len(nz):
        return []
    ref = float(np.percentile(nz, 75))  # 非零投影 P75 基准，免疫单根横杠尖峰。
    initial_runs = _active_runs(proj >= max(1.0, ref * BAND_PROJ_RATIO))

    # 对内部存在显著深谷（< BAND_SPLIT_RATIO * ref）的粘连宽带做二次切分；
    # 仅在切出至少两条有效子带时替换原游程，保留单行升降部肩宽与独立细帽游程。
    split_thresh = max(1.0, ref * BAND_SPLIT_RATIO)
    runs = []
    for s, e in initial_runs:
        if e - s > ALIGN_MIN_HEIGHT * 2:
            sub_runs = [
                span
                for span in _active_runs(proj[s:e] >= split_thresh, s)
                if span[1] - span[0] >= ALIGN_MIN_HEIGHT
            ]
            if len(sub_runs) >= 2:
                runs.extend(sub_runs)
                continue
        runs.append((s, e))

    raw = [(idx, s, e) for idx, (s, e) in enumerate(runs) if e - s >= ALIGN_MIN_HEIGHT]
    if not raw:
        return []

    # 仅用墨量达标的骨干行带 P75 锚定基准行厚：既防大量碎带压垮基准，
    # 也在过半平假名瘦列场景下稳健锚定满框汉字字高以过滤 0.5em 振假名列。
    masses = [float(proj[s:e].sum()) for _, s, e in raw]
    min_core_mass = max(masses) * BAND_CORE_MASS_RATIO
    ref_width = float(
        np.percentile(
            [e - s for (_, s, e), m in zip(raw, masses) if m >= min_core_mass], 75
        )
    )
    main = [(idx, s, e) for idx, s, e in raw if (e - s) >= ref_width * BAND_MAIN_RATIO]

    # 主行带仅向紧邻的非零浅谷方向吸纳更窄的升/降部与重音帽，绝不合并两条相邻主行。
    main_indices = {idx for idx, _, _ in main}
    attached = []
    for idx, start, end in main:
        cap_limit = (end - start) * BAND_MAIN_RATIO
        new_start, new_end = start, end
        if idx > 0 and (idx - 1) not in main_indices:
            prev_s, prev_e = runs[idx - 1]
            if (
                (prev_e - prev_s) < cap_limit
                and start - prev_e <= BAND_CAP_MAX_GAP
                and np.all(proj[prev_e:start] > 0)
            ):
                new_start = prev_s
        if idx + 1 < len(runs) and (idx + 1) not in main_indices:
            next_s, next_e = runs[idx + 1]
            if (
                (next_e - next_s) < cap_limit
                and next_s - end <= BAND_CAP_MAX_GAP
                and np.all(proj[end:next_s] > 0)
            ):
                new_end = next_e
        attached.append((new_start, new_end))
    return attached


def estimate_source_font_size(core_prob, direction, angle=0.0, *, text=""):
    """沿旋正后的换行轴投影切出主行带厚度，统一估算气泡与无框的原稿字号。"""
    # 纯标点/省略号区域（如 `...`、`……`）没有正文字高信息，省略估算避免点高误压字号上界。
    if text and not WORD_CHAR_RE.search(text):
        return None
    binary = (core_prob >= CORE_ALIGN_PROB).astype(np.uint8)
    if cv2.countNonZero(binary) < DIR_MIN_PIXELS:
        return None
    vertical = direction == "vertical-rl"
    if angle != 0.0:
        ys, xs = np.nonzero(binary)
        cx, cy = float(xs.mean()), float(ys.mean())
        rad = math.radians(angle)
        c, s = math.cos(rad), math.sin(rad)
        dx = xs.astype(np.float64) - cx
        dy = ys.astype(np.float64) - cy
        # 旋正后投向换行轴并统计逐像素投影直方图。
        coord = (c * dx + s * dy) if vertical else (-s * dx + c * dy)
        bins = np.floor(coord - math.floor(float(coord.min()))).astype(np.int32)
        proj = np.bincount(bins).astype(np.float64)
    else:
        # 正立区域直接沿换行轴累加像素投影。
        proj = binary.sum(axis=0 if vertical else 1).astype(np.float64)

    bands = _project_bands(proj)
    if not bands:
        return None
    ink_size = float(
        np.percentile([e - s for s, e in bands], 75)
    )  # 主行带 P75 墨高（像素），抗假名瘦列并锚定满框字高。
    return max(SOURCE_FONT_SIZE_MIN, round(ink_size * SOURCE_FONT_SIZE_SCALE))


def measure_block_bands(core_prob, direction):
    """沿换行轴投影切行带，测算正立无框的横排左对齐与行段距。"""
    binary = (core_prob >= CORE_ALIGN_PROB).astype(np.uint8)
    if int(np.count_nonzero(binary)) < ALIGN_MIN_PIXELS:
        return None, None, None
    vertical = direction == "vertical-rl"
    proj = binary.sum(axis=0 if vertical else 1).astype(np.float64)
    spans = _project_bands(proj)
    if not spans:
        return None, None, None

    bands = []  # `(起止换行坐标, 阅读轴首尾坐标)` 主行带列表。
    for start, end in spans:
        extent = (
            np.nonzero(binary[:, start:end].any(axis=1))[0]
            if vertical
            else np.nonzero(binary[start:end, :].any(axis=0))[0]
        )
        if len(extent):
            bands.append((start, end, float(extent.min()), float(extent.max() + 1)))
    if not bands:
        return None, None, None

    band_size = float(
        np.percentile([end - start for start, end, _, _ in bands], 75)
    )  # 与原字号估算同取 P75 墨高，保持物理行距守恒。

    align = None
    if not vertical and len(bands) >= 2:
        rows = [
            (left, float(start), right, float(end)) for start, end, left, right in bands
        ]
        if _left_aligned(rows):
            align = "start"

    line_height = None
    paragraph_gap = None
    if len(bands) >= 2:
        centers = [(start + end) * 0.5 for start, end, _, _ in bands]
        # 相邻行带中心距序列：以低分位锚定段内基准行距，避免段间大距拉偏。
        pitches = np.asarray(
            [centers[i + 1] - centers[i] for i in range(len(centers) - 1)],
            dtype=np.float64,
        )
        p_low = float(np.percentile(pitches, 35))
        intra = pitches[pitches <= p_low * SPACING_INTRA_RATIO]
        intra_pitch = (
            float(np.median(intra)) if len(intra) else float(np.median(pitches))
        )
        # 与 `estimate_source_font_size` 共用同一换算尺度，保证绘字物理行步进守恒。
        font_base = band_size * SOURCE_FONT_SIZE_SCALE
        raw_lh = intra_pitch / max(1.0, font_base)
        if raw_lh > SPACING_MIN_LINE_HEIGHT:
            line_height = round(min(SPACING_MAX_LINE_HEIGHT, raw_lh), 2)
        # 超出段内正常行距的间隔归入显式段间距集群。
        inter = pitches[pitches > intra_pitch * SPACING_INTER_RATIO]
        if len(inter):
            raw_gap = (float(np.median(inter)) - intra_pitch) / max(1.0, font_base)
            if raw_gap >= SPACING_MIN_PARAGRAPH_GAP:
                paragraph_gap = round(min(SPACING_MAX_PARAGRAPH_GAP, raw_gap), 2)

    return align, line_height, paragraph_gap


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

    # 显式跨页标记优先，未指定时按宽幅留白中缝自动推断双页。
    effective_spread = is_spread or _infer_wide_spread(rects, image)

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
