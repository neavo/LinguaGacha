"""文字版式测量、无框分组与漫画阅读顺序。"""

import math
from dataclasses import dataclass

import cv2
import fill
import numpy as np

VERTICAL_RATIO = 1.5  # 高度明显大于宽度才按竖排计票。

ANGLE_MIN_ASPECT = 2.0  # 参与估角的最小长宽比，过滤单字与近正方形短框噪声。
ANGLE_MIN_LONG = 20.0  # 参与估角的最小长边像素。
ANGLE_AUTO_MAX = 45.0  # 自动估角上限，与 `box_size` 的横竖分界一致。
ANGLE_DEADZONE = 7.5  # 小于该倾角归零，避免扫图与手写微斜扰动普通正立气泡。
ANGLE_MAX_WMAD = 5.0  # 多行加权平均绝对偏差上限，拦截 3D 透视发散与弧形艺术字。
ANGLE_ALIGN_TOLERANCE = 8.0  # 判定与共识角一致的单行最大偏差。
ANGLE_ALIGN_RATIO = 0.75  # 与共识角同号且一致的有效行长最低占比。

OVERLAP_MERGE_RATIO = 0.25  # 手绘字或注音覆盖较小文字核的最低比例。
UNFRAMED_MAX_SHORT_RATIO = 1.55  # 相邻行最大字高比，区分标题与正文。
UNFRAMED_MAX_TILT = math.radians(15)  # 同组阅读轴允许的最大夹角。
UNFRAMED_SAME_LINE_GAP = 1.0  # 同行片段最大间距，以较大框的短边为单位。
UNFRAMED_STACKED_GAP = 1.75  # 同段横排行距上限。
UNFRAMED_VERTICAL_GAP = 1.45  # 同段竖排文字核列距上限，段落另按行距分布拆分。
LINE_OVERLAP = 0.5  # 同行片段或相邻竖列的最低纵向重叠比。
ROW_OVERLAP = 0.3  # 相邻横排行的最低横向重叠比。
DIVIDER_BG_RING_RADIUS = 4  # 文字框外环的采样半径（像素）。
DIVIDER_DARK_DELTA = 40  # 分隔线相对局部底色的最小灰度差。
DIVIDER_DARK_MAX = 155  # 排除浅灰画稿和白描边。
DIVIDER_COVERAGE = 0.80  # 暗线须贯穿大部分重叠区。
DIVIDER_MIN_SPAN = 8  # 检测分隔线所需的重叠长度（像素），兼顾窄竖列文字核跨分镜线检测。
DIVIDER_INSET = 1  # 间隙两侧避开字缘的像素数。
DIVIDER_MIN_GAP = 2  # 内缩后至少保留两条采样线。

ALIGN_BAND_OVERLAP = 0.3  # 横排碎片合为一行的最低纵向重叠比。
ALIGN_MIN_HEIGHT = 4  # 极小文字的行高与左缘容差下限（像素）。
ALIGN_WIDTH_SPAN_RATIO = 2.5  # 长短行宽差下限，以中位行高为单位。
ALIGN_LEFT_MAX_RATIO = 0.8  # 左缘偏差上限。
ALIGN_CENTER_MIN_RATIO = 1.2  # 中心偏差下限，避免把居中短句判作左对齐。
ALIGN_CENTER_TO_LEFT_RATIO = 2.2  # 中心偏差至少为左缘偏差的倍数。
ALIGN_FULL_PARAGRAPH_MIN_LINES = 3  # 满行宽段落左对齐判定的最少行数，排除双行居中标题。
ALIGN_FULL_PARAGRAPH_MIN_WIDTH_RATIO = 20  # 满行宽段落中位行宽相对行高的最低倍数。
ALIGN_FULL_PARAGRAPH_LEFT_MAX_RATIO = 0.5  # 满行宽段落的严格左缘偏差上限。
ALIGN_SINGLE_ROW_MAX_RATIO = 1.5  # 同行碎片相对中位行高的最大纵跨度。

# 无框竖排旁注贴靠归并阈值，使紧贴主体右侧的窄小假名在扫描期并入同一区域。
UNFRAMED_RUBY_MAX_TILT = math.radians(10)  # 主体与旁注允许的最大倾角差。
UNFRAMED_RUBY_BASE_MIN_ASPECT = 2.0  # 主体竖列最小高宽比，排除近正方形拟声词。
UNFRAMED_RUBY_MAX_WIDTH_RATIO = 0.68  # 旁注宽度相对主体宽度的上限。
UNFRAMED_RUBY_MAX_GAP_RATIO = 0.25  # 旁注左缘距主体右缘的最大间距比例。
UNFRAMED_RUBY_MIN_OVERLAP = 0.80  # 旁注与主体的最低纵向重叠比例。

# 无框竖排同列上下续接阈值，用于归并被 OCR 纵切的窄标点串、全角逗号停顿与近正方形单字断片。
UNFRAMED_SAME_COL_GAP = 1.60  # 文字核间距以主列宽为单位，容纳约一字停顿。
UNFRAMED_SAME_COL_OVERLAP = 0.75  # 竖排同列上下断片的最低横向重叠比例。
UNFRAMED_SAME_COL_MAX_RATIO = 2.2  # 竖排同列衔接窄标点或单字断片的最大宽度比上限。
UNFRAMED_SQUARE_MAX_WIDTH_RATIO = 1.15  # 限制单字宽度，避免把大字拟声词并入竖列。

# 竖排漏检的长破折号和连续点列，按中轴笔画相对两侧背景的色差判定。
DASH_BRIDGE_MAX_GAP = 12.0  # 允许桥接的最大纵向间隙（相对列宽）。
DASH_BRIDGE_MIN_GAP_PX = 8  # 执行中轴对比度采样所需的最小间隙像素高度。
DASH_BRIDGE_OVERLAP = 0.72  # 同列桥接所需的最低横向重叠比例。
DASH_EDGE = 2  # 采样避开框沿的像素数，补擦时反向延伸同样距离以接上笔画。
DASH_SAMPLE_MIN = 3  # 中轴半宽与单侧背景带的最小采样像素数。
DASH_BRIDGE_CENTER_HALF = 0.25  # 中轴采样带半宽（相对列宽）。
DASH_BRIDGE_FLANK_RATIO = 0.45  # 列外两侧背景对照带宽度（相对列宽）。
DASH_BRIDGE_MIN_DIFF = 45.0  # 中轴相对同高度两侧背景的最低 BGR 欧氏色差。
DASH_BRIDGE_FLANK_MULT = 2.5  # 中轴色差相对列外背景标准差的最低倍数。
DASH_BRIDGE_WING_RATIO = 0.25  # 列内单侧采样带占总宽度的比例。
DASH_BRIDGE_WING_MAX_RATIO = 0.45  # 两翼平均色差相对中轴峰值的上限。
DASH_BRIDGE_MIN_CLEAN = 0.70  # 同时满足中轴突出和两翼接近底色的最少行占比。
SOURCE_FONT_SIZE_MIN = 4  # 输出原文字号估计值的下限（与绘字最小字号规则一致）。

# 无框行距与段距测量阈值（跨领域样本统计：兼顾振假名抗扰与双峰段距分离）。
SPACING_RUBY_MAX_RATIO = 0.65  # 相对紧邻宿主行厚的窄小旁注上限比例（测距与拆区共用）。
SPACING_RUBY_MAX_PITCH = 1.15  # 旁注与正文的最大中心距，以正文行厚为单位。
SPACING_SAME_BAND_RATIO = 0.60  # 同行/同列碎片归并为一条逻辑行带的最大中心距比例。
SPACING_VALID_PITCH_RATIO = 0.85  # 有效相邻行中心距下限（相对中位行厚），滤除重叠残片。
SPACING_BIMODAL_RATIO = 1.40  # 段间留白相对段内行距的最低倍数，测距与拆区共用。
SPACING_DEFAULT_LINE_HEIGHT = 1.1  # 默认行距倍率，与绘字引擎默认值保持一致。
SPACING_MIN_LINE_HEIGHT = 1.12  # 不高于该值时省略 `lineHeight`，回退默认行距。
SPACING_MAX_LINE_HEIGHT = 2.05  # 测算行距倍率上限，拦截稀疏零散布局过度撑宽。
SPACING_MIN_PARAGRAPH_GAP = 0.25  # 有效段间额外留距下限（单位 em）。
SPACING_MAX_PARAGRAPH_GAP = 1.30  # 有效段间额外留距上限（单位 em）。

# 无框大标题拆分阈值（在空间粗分组后按阅读序切分语义边界）。
SPLIT_TITLE_SIZE_RATIO = 1.40  # 标题相对正文最小行厚比（配宽间距）。
SPLIT_TITLE_SMALL_PITCH = 2.0  # 标题与正文最小中心距，以较细行的厚度为单位。
INHERIT_ALIGN_MAX_GAP_MULTIPLIER = 2.0  # 相邻单行继承左对齐的最大行距倍数。

# 页边出版长栏暂移阈值，防止纵贯多格的杂志边栏打断 XY-cut 分镜排序。
MARGIN_STRIP_EDGE_RATIO = 1 / 8  # 左/右页边带相对单页宽度的占比。
MARGIN_STRIP_MIN_HEIGHT_RATIO = 1 / 3  # 长栏最低高度占页高比例。

# 仅在已指定阅读方向时推断双页。中缝要有连续留白，减少横幅和分栏误判。
AUTO_SPREAD_MIN_ASPECT = 1.5  # 自动推断双页所需的最小宽高比。
AUTO_SPREAD_GUTTER_HALF = 0.01  # 检查中轴两侧各 1% 的窄带。
AUTO_SPREAD_PAPER_LUMA = 220  # 视为留白纸底的最低灰度值。
AUTO_SPREAD_PAPER_RATIO = 0.90  # 容许少量网点、污迹或跨页笔画。


def box_size(box):
    """按边的倾角区分横纵，避免倾斜长行的外接框虚增字高。"""
    points = np.asarray(box, np.float32)
    a, b = points[1] - points[0], points[3] - points[0]
    if abs(a[0]) < abs(a[1]):
        a, b = b, a
    return float(np.linalg.norm(a)), float(np.linalg.norm(b))


def box_bounds(points):
    """返回点集在原图轴对齐坐标系下的 `(x0, y0, x1, y1)` 外接边界。"""
    arr = np.asarray(points, np.float64).reshape(-1, 2)
    x0, y0 = arr.min(axis=0)
    x1, y1 = arr.max(axis=0)
    return float(x0), float(y0), float(x1), float(y1)


def box_union(boxes):
    """返回覆盖所有 `[x, y, w, h]` 矩形的外接框。"""
    left = min(x for x, _, _, _ in boxes)
    top = min(y for _, y, _, _ in boxes)
    right = max(x + w for x, _, w, _ in boxes)
    bottom = max(y + h for _, y, _, h in boxes)
    return [left, top, right - left, bottom - top]


def _core_edges(points):
    """取文字核两组对边的平均向量，减小顶点取整对倾角的影响。"""
    return (
        ((points[1] - points[0]) + (points[2] - points[3])) * 0.5,
        ((points[3] - points[0]) + (points[2] - points[1])) * 0.5,
    )


def _overlap_ratio(a0, a1, b0, b1):
    """以较短区间为基准计算一维重叠率，允许长行与短行归入同一段。"""
    overlap = min(a1, b1) - max(a0, b0)
    return max(0.0, overlap) / max(1.0, min(a1 - a0, b1 - b0))


def _rotate_bounds(points, rad):
    """将文字核投影到旋正坐标系，返回左右和上下边界。"""
    x, y = points.T
    if rad:
        c, s = math.cos(rad), math.sin(rad)
        x, y = c * x - s * y, s * x + c * y
    return float(x.min()), float(y.min()), float(x.max()), float(y.max())


def text_direction(records):
    """横竖排票数相同时沿用漫画竖排顺序。"""
    vertical = 0
    for record in records:
        width, height = box_size(record["box"])
        vertical += height > width * VERTICAL_RATIO
    return "vertical-rl" if vertical * 2 >= len(records) else "horizontal-tb"


def estimate_text_angle(records, direction):
    """从同区域细长 OCR 框估计 2D 刚体旋转角（相对正立态的顺时针度数）；噪声或发散时归零。"""
    angles = []  # 有效细长框相对正立方向的顺时针偏角（度）。
    weights = []  # 各有效框长边像素，作为加权平均与一致占比权重。
    for record in records:
        e_top, e_left = _core_edges(np.asarray(record["coreBox"], np.float64))
        len0, len1 = float(np.linalg.norm(e_top)), float(np.linalg.norm(e_left))
        long_vec, long_len, short_len = (
            (e_top, len0, len1) if len0 >= len1 else (e_left, len1, len0)
        )
        if long_len < ANGLE_MIN_LONG or long_len < short_len * ANGLE_MIN_ASPECT:
            continue
        dx, dy = float(long_vec[0]), float(long_vec[1])
        # 将无向长轴统一折向阅读正方向，计算 (-90°, 90°] 内相对正立态的顺时针偏角。
        if direction == "horizontal-tb":
            if dx < 0 or (dx == 0 and dy < 0):
                dx, dy = -dx, -dy
            signed = math.degrees(math.atan2(dy, dx))
        else:
            if dy < 0 or (dy == 0 and dx > 0):
                dx, dy = -dx, -dy
            signed = math.degrees(math.atan2(-dx, dy))
        if abs(signed) <= ANGLE_AUTO_MAX:
            angles.append(signed)
            weights.append(long_len)
    if not angles:
        return 0.0
    arr = np.asarray(angles, np.float64)
    wts = np.asarray(weights, np.float64)
    total_w = float(wts.sum())
    mean = float(np.sum(arr * wts) / total_w)  # 长边加权共识倾角。
    if abs(mean) < ANGLE_DEADZONE:
        return 0.0
    if float(np.sum(np.abs(arr - mean) * wts) / total_w) > ANGLE_MAX_WMAD:
        return 0.0
    # 拦截少量歪框与正立框混组：同号且接近共识角的有效行长须占绝大多数。
    aligned_w = float(
        wts[(arr * mean > 0) & (np.abs(arr - mean) <= ANGLE_ALIGN_TOLERANCE)].sum()
    )
    if aligned_w < total_w * ANGLE_ALIGN_RATIO:
        return 0.0
    return round(mean, 1)


def _is_cjk_join_char(character):
    """中日文与全角标点跨行直接相连，其余语言（含空格分词的拉丁/谚文）按词界补空格。"""
    code = ord(character)
    return (
        0x3000 <= code <= 0x30FF
        or 0x3400 <= code <= 0x9FFF
        or 0xF900 <= code <= 0xFAFF
        or 0xFF00 <= code <= 0xFFEF
    )


def join_text_fragments(fragments):
    """按自然语流拼接同区域 OCR 片段，不再把物理折行写成硬换行。"""
    result = ""
    for fragment in fragments:
        piece = fragment.strip()
        if not piece:
            continue
        if result:
            left, right = result[-1], piece[0]
            needs_space = (
                not _is_cjk_join_char(left)
                and not _is_cjk_join_char(right)
                and left not in "([{'\"-–—"
                and right not in ".,;:!?)]}'\""
            )
            result = f"{result} {piece}" if needs_space else f"{result}{piece}"
        else:
            result = piece
    return result


def _left_aligned(rows):
    """行长参差时按左缘显著优于中心判左对齐；多行满宽正文段按严格左缘齐整判左对齐。"""
    left, top, right, bottom = np.asarray(rows).T
    height = max(
        ALIGN_MIN_HEIGHT, np.median(bottom - top)
    )  # 段落中位行高，用于归一化容差。
    widths = right - left  # 各行宽度数组，用于判断行长跨度与满宽段落特征。
    center = (left + right) / 2
    left_error = np.max(
        np.abs(left - np.median(left))
    )  # 各行左缘相对中位数的最大偏移。
    center_error = np.max(
        np.abs(center - np.median(center))
    )  # 各行水平中心相对中位数的最大偏移。
    if np.ptp(widths) < height * ALIGN_WIDTH_SPAN_RATIO:
        return bool(
            len(rows) >= ALIGN_FULL_PARAGRAPH_MIN_LINES
            and np.median(widths) >= height * ALIGN_FULL_PARAGRAPH_MIN_WIDTH_RATIO
            and left_error
            <= max(ALIGN_MIN_HEIGHT, height * ALIGN_FULL_PARAGRAPH_LEFT_MAX_RATIO)
            and left_error <= center_error
        )
    return bool(
        left_error <= max(ALIGN_MIN_HEIGHT, height * ALIGN_LEFT_MAX_RATIO)
        and center_error
        >= max(left_error * ALIGN_CENTER_TO_LEFT_RATIO, height * ALIGN_CENTER_MIN_RATIO)
    )


def _project_reading_items(lines, vertical, rad):
    """按旋正后的换行轴投影 OCR 框并沿阅读顺序排列（竖排右向左，横排上到下）。"""
    items = []
    for line in lines:
        x0, y0, x1, y1 = _rotate_bounds(np.asarray(line["box"], np.float64), rad)
        width, height = box_size(line["box"])
        if vertical:
            items.append(
                {
                    "line": line,
                    "c": (x0 + x1) * 0.5,
                    "lo": y0,
                    "hi": y1,
                    "s": width,
                }
            )
        else:
            items.append(
                {
                    "line": line,
                    "c": (y0 + y1) * 0.5,
                    "lo": x0,
                    "hi": x1,
                    "s": height,
                }
            )
    items.sort(key=lambda item: -item["c"] if vertical else item["c"])
    return items


def _filter_non_ruby(items):
    """滤除紧贴相邻更粗主行的窄小旁注，避免振假名拉偏正文代表行厚与段内行距。"""
    return [
        item
        for i, item in enumerate(items)
        if not any(
            0 <= j < len(items)
            and item["s"] < items[j]["s"] * SPACING_RUBY_MAX_RATIO
            and abs(items[j]["c"] - item["c"]) <= items[j]["s"] * SPACING_RUBY_MAX_PITCH
            for j in (i - 1, i + 1)
        )
    ]


def _merge_reading_bands(items, med_s):
    """沿换行轴合并同行/同列碎片，保留该带全部原始 OCR 记录。"""
    bands = []  # 合并后的逻辑行带列表，按阅读序排列。
    for item in items:
        if bands and abs(item["c"] - bands[-1]["c"]) < med_s * SPACING_SAME_BAND_RATIO:
            band = bands[-1]
            band["lines"].append(item["line"])
            w1 = max(1.0, band["hi"] - band["lo"])  # 已有行带累计长度权重。
            w2 = max(1.0, item["hi"] - item["lo"])  # 新并入碎片长度权重。
            band["c"] = (band["c"] * w1 + item["c"] * w2) / (w1 + w2)
            band["s"] = (band["s"] * w1 + item["s"] * w2) / (w1 + w2)
            band["lo"] = min(band["lo"], item["lo"])
            band["hi"] = max(band["hi"], item["hi"])
        else:
            bands.append(
                {
                    "c": item["c"],
                    "lo": item["lo"],
                    "hi": item["hi"],
                    "s": item["s"],
                    "lines": [item["line"]],
                }
            )
    return bands


def _estimate_intra_pitch(bands, med_s):
    """计算相邻逻辑行带中心距及段内基准行距（跳过旁注贴靠产生的极窄间距）。"""
    pitches = [
        abs(bands[i + 1]["c"] - bands[i]["c"]) for i in range(len(bands) - 1)
    ]  # 相邻逻辑行带的换行轴中心距序列。
    valid = [d for d in pitches if d >= med_s * SPACING_VALID_PITCH_RATIO] or pitches
    min_p = min(valid)  # 最小有效行距，用于圈定紧凑的段内折行簇。
    tight = [d for d in valid if d <= min_p * SPACING_BIMODAL_RATIO]
    return pitches, float(np.median(tight))


def _reading_bands(lines, direction, rad, *, keep_ruby):
    """拆区保留所有 OCR 行，测距只看正文。两者都用去除贴靠旁注后的中位行厚估算字号。"""
    items = _project_reading_items(lines, direction == "vertical-rl", rad)
    body = _filter_non_ruby(items)
    thickness = float(np.median([item["s"] for item in body]))
    return _merge_reading_bands(items if keep_ruby else body, thickness), thickness


def _measure_unframed_metrics(lines, direction, rad):
    """无框单行也要估算原字号，只有多行才有可测的行段距。"""
    bands, med_s = _reading_bands(lines, direction, rad, keep_ruby=False)
    metrics = {"sourceFontSize": max(SOURCE_FONT_SIZE_MIN, round(med_s))}
    if len(bands) < 2:
        return metrics

    pitches, intra = _estimate_intra_pitch(bands, med_s)
    raw_lh = intra / max(1.0, med_s)  # 实测段内行距倍率。
    if raw_lh > SPACING_MIN_LINE_HEIGHT:
        metrics["lineHeight"] = round(min(SPACING_MAX_LINE_HEIGHT, raw_lh), 2)

    gaps = [d for d in pitches if d > intra * SPACING_BIMODAL_RATIO]
    if gaps:
        effective_lh = metrics.get("lineHeight", SPACING_DEFAULT_LINE_HEIGHT)
        extra_ratio = float(np.median(gaps) / max(1.0, intra) - 1.0)
        metrics["paragraphGap"] = round(
            float(
                np.clip(
                    extra_ratio * effective_lh,
                    SPACING_MIN_PARAGRAPH_GAP,
                    SPACING_MAX_PARAGRAPH_GAP,
                )
            ),
            2,
        )
    return metrics


def _order_text_lines(lines, vertical, rad):
    """按旋正后的文字核原地排列 OCR 片段，并用同一组行带判断横排是否左对齐。"""
    indexed = [
        (_rotate_bounds(np.asarray(line["coreBox"], np.float64), rad), line)
        for line in lines
    ]
    indexed.sort(key=lambda item: item[0][1])
    bands = []
    for bounds, line in indexed:
        x, y, right, bottom = bounds
        if bands:
            (x0, y0, x1, y1), members = bands[-1]
            overlap = _overlap_ratio(y0, y1, y, bottom)
            same_band = overlap > 0 if vertical else overlap >= ALIGN_BAND_OVERLAP
            if same_band:
                bands[-1] = ((min(x0, x), y0, max(x1, right), max(y1, bottom)), members)
                members.append((bounds, line))
                continue
        bands.append((bounds, [(bounds, line)]))

    # 竖排由右向左读，横排由左向右读。同一带内的碎片不参与行间对齐判断。
    order = -1 if vertical else 1
    for _, members in bands:
        members.sort(key=lambda item: (order * item[0][0], item[0][1]))
    lines[:] = [line for _, members in bands for _, line in members]
    return (
        not vertical
        and len(bands) > 1
        and _left_aligned([bounds for bounds, _ in bands])
    )


def text_layout(lines, *, kind="bubble"):
    """先确定阅读顺序，再测量无框字号和行段距，保证投影重合的片段按相同顺序识别旁注。"""
    direction = text_direction(lines)
    angle = estimate_text_angle(lines, direction)
    rad = math.radians(-angle)
    layout = {"direction": direction}
    if angle:
        layout["angle"] = angle
    if len(lines) > 1 and _order_text_lines(lines, direction == "vertical-rl", rad):
        layout["align"] = "start"
    if kind == "unframed" and lines:
        layout.update(_measure_unframed_metrics(lines, direction, rad))
    return layout


def layout_fields(region):
    """扫描、封包和绘字共用原稿版式，试排字号由写回任务单独决定。"""
    return {
        key: region[key]
        for key in (
            "direction",
            "angle",
            "align",
            "lineHeight",
            "paragraphGap",
            "sourceFontSize",
        )
        if key in region
    }


def build_candidate(region_id, group, kind, lines):
    """组织区域几何版式与全部检测框，原文由后续视觉批量识字填充。"""
    ordered = list(lines)
    layout = text_layout(ordered, kind=kind)
    return {
        "regionId": region_id,
        "group": group,
        "kind": kind,
        **layout,
        "lines": [
            {
                "textBoxId": line["textBoxId"],
                "box": np.asarray(line["box"], np.int32).tolist(),
                "coreBox": np.asarray(line["coreBox"], np.int32).tolist(),
            }
            for line in ordered
        ],
    }


def inherit_unframed_align(candidates):
    """拆出单行横排无框标题或独立左对齐条目时，按同页正立左对齐基线继承 `align: "start"`。"""
    horizontal = []  # 同页正立横排无框候选区及其外接框、行高与视觉单行标记。
    for candidate in candidates:
        if (
            candidate["kind"] != "unframed"
            or candidate.get("direction") != "horizontal-tb"
            or candidate.get("angle")
            or not candidate.get("lines")
        ):
            continue
        bounds = box_bounds([line["coreBox"] for line in candidate["lines"]])
        row_height = max(
            ALIGN_MIN_HEIGHT,
            float(np.median([box_size(line["box"])[1] for line in candidate["lines"]])),
        )
        # 兼容单行被 OCR 切成多个同行碎片的情况，按总纵跨度判定视觉单行。
        is_single_row = (
            bounds[3] - bounds[1]
        ) <= row_height * ALIGN_SINGLE_ROW_MAX_RATIO
        horizontal.append((candidate, bounds, row_height, is_single_row))

    anchored = [
        bounds[0]
        for candidate, bounds, _, _ in horizontal
        if candidate.get("align") == "start"
    ]  # 页内已确认左对齐正文的左缘横坐标锚点。
    if anchored:
        for candidate, bounds, height, is_single_row in horizontal:
            if candidate.get("align") or not is_single_row:
                continue
            if any(abs(bounds[0] - left) < height for left in anchored):
                candidate["align"] = "start"
        return

    # 页内无多行左对齐正文时（例如整页仅剩拆开后的大标题与单行正文），复用 `_left_aligned` 核验同栏相邻单行对。
    singles = [
        (candidate, bounds, height)
        for candidate, bounds, height, is_single_row in horizontal
        if is_single_row
    ]  # 此处已无锚定左对齐正文，仅收集视觉单行两两核验对齐关系。
    singles.sort(key=lambda item: item[1][1])
    for i, (cand_a, box_a, h_a) in enumerate(singles):
        for cand_b, box_b, h_b in singles[i + 1 :]:
            v_gap = box_b[1] - box_a[3]
            if v_gap < 0:
                continue
            if (
                v_gap
                > max(h_a, h_b)
                * UNFRAMED_STACKED_GAP
                * INHERIT_ALIGN_MAX_GAP_MULTIPLIER
            ):
                break
            if _overlap_ratio(box_a[0], box_a[2], box_b[0], box_b[2]) < ROW_OVERLAP:
                continue
            if _left_aligned([box_a, box_b]):
                cand_a["align"] = "start"
                cand_b["align"] = "start"
            break


def line_group_order(groups, direction):
    """沿文字核中心分隔最明显的轴排序，返回可同时用于文字与掩码的下标。"""
    bounds = np.asarray(
        [box_bounds([line["coreBox"] for line in lines]) for lines in groups],
        np.float64,
    )
    sizes = np.maximum(1.0, bounds[:, 2:] - bounds[:, :2])
    centers = (bounds[:, :2] + bounds[:, 2:]) * 0.5
    separation = np.ptp(centers, axis=0) / np.mean(sizes, axis=0)
    axis = int(np.argmax(separation))
    x_dir = -1.0 if direction == "vertical-rl" else 1.0
    centers[:, 0] *= x_dir
    return sorted(
        range(len(groups)), key=lambda i: (centers[i, axis], centers[i, 1 - axis])
    )


def _connected_lines(lines, adjacent):
    """按邻接关系合并文字行，组与组内成员都保留首次出现的顺序。"""
    parent = list(range(len(lines)))

    def find(index):
        """压缩查找路径，减少同组行之间的重复比较。"""
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    for left in range(len(lines)):
        for right in range(left + 1, len(lines)):
            a, b = find(left), find(right)
            if a != b and adjacent(left, right):
                parent[b] = a
    groups = {}
    for index, line in enumerate(lines):
        groups.setdefault(find(index), []).append(line)
    return list(groups.values())


@dataclass(slots=True)
class _UnframedLine:
    """每个无框片段只测量一次，供同页两两比较。"""

    core: np.ndarray  # 文字核用于测距，外扩框只提供字号尺度和背景。
    bounds: tuple[
        float, float, float, float
    ]  # 外扩框轴对齐外接边界 `(x0, y0, x1, y1)`。
    area: float  # 文字核像素面积，用于重叠合并判定。
    short: float  # 外扩框短边（估算字号尺度）。
    long: float  # 外扩框长边，用于加权计算共同阅读轴。
    vertical: bool  # 是否为竖排文字框。
    tilt: float  # 相对横轴或竖轴的顺时针偏角（弧度）。
    background: float  # 外环灰度中位数。


def _measure_line(gray, record):
    """估计阅读轴与局部底色，避免把深色背景本身当成分隔线。"""
    box = np.asarray(record["box"], np.int32)
    x, y, w, h = cv2.boundingRect(box)
    pad = DIVIDER_BG_RING_RADIUS
    left, top = max(0, x - pad), max(0, y - pad)
    crop = gray[top : y + h + pad, left : x + w + pad]
    mask = np.zeros(crop.shape, np.uint8)
    cv2.fillConvexPoly(mask, box - [left, top], 255)
    ring = cv2.dilate(mask, fill.ellipse(pad)) > mask
    background = np.median(crop[ring] if ring.any() else crop)

    width, height = box_size(box)
    vertical = height > width * VERTICAL_RATIO
    core = np.asarray(record["coreBox"], np.float32)
    horizontal, upright = _core_edges(core)
    if abs(horizontal[0]) < abs(horizontal[1]):
        horizontal, upright = upright, horizontal
    dx, dy = upright if vertical else horizontal
    tilt = math.atan2(-dx, dy) if vertical else math.atan2(dy, dx)
    return _UnframedLine(
        core,
        box_bounds(box),
        max(1, cv2.contourArea(core)),
        min(width, height),
        max(width, height),
        vertical,
        math.remainder(tilt, math.pi),
        float(background),
    )


def _separated_by_divider(gray, rad, a, b, background):
    """只在相邻文字核的间隙内查找贯通暗线。"""
    ax, ay, ar, ab = a
    bx, by, br, bb = b
    x, right = max(ax, bx), min(ar, br)
    y, bottom = max(ay, by), min(ab, bb)
    if right < x:  # 左右相邻，沿列检查竖线。
        x, right = right + DIVIDER_INSET, x - DIVIDER_INSET
        axis, gap, span = 0, right - x, bottom - y
    else:  # 上下相邻，沿行检查横线。
        y, bottom = bottom + DIVIDER_INSET, y - DIVIDER_INSET
        axis, gap, span = 1, bottom - y, right - x
    if gap < DIVIDER_MIN_GAP or span < DIVIDER_MIN_SPAN:
        return False

    # 间隙坐标已旋正。即使倾角很小，远离原点的采样位置也必须逆变换回原图。
    c, s = math.cos(rad), math.sin(rad)
    inverse = np.array([[c, s, c * x + s * y], [-s, c, -s * x + c * y]], np.float32)
    strip = cv2.warpAffine(
        gray,
        inverse,
        (int(right - x), int(bottom - y)),
        flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
        borderMode=cv2.BORDER_REPLICATE,
    )
    threshold = min(DIVIDER_DARK_MAX, background - DIVIDER_DARK_DELTA)
    return np.mean(strip < threshold, axis=axis).max() >= DIVIDER_COVERAGE


def _is_vertical_ruby_pair(a, b, gray):
    """竖排无框主体右侧紧贴窄小旁注时直接归并，消除无框旁注独立成区导致的消字残留。"""
    if abs(math.remainder(b.tilt - a.tilt, math.pi)) > UNFRAMED_RUBY_MAX_TILT:
        return False
    for base, sub in ((a, b), (b, a)):
        left, top, right, bottom = base.bounds
        width, height = right - left, bottom - top
        sx0, sy0, sx1, sy1 = sub.bounds
        sw, sh = sx1 - sx0, sy1 - sy0
        if (
            height < width * UNFRAMED_RUBY_BASE_MIN_ASPECT
            or sh < sw
            or sw > width * UNFRAMED_RUBY_MAX_WIDTH_RATIO
            or not (
                (left + right) / 2 <= sx0 <= right + width * UNFRAMED_RUBY_MAX_GAP_RATIO
            )
        ):
            continue
        overlap = min(sy1, bottom) - max(sy0, top)
        if overlap < max(1.0, sh) * UNFRAMED_RUBY_MIN_OVERLAP:
            continue
        if not _separated_by_divider(
            gray, 0.0, base.bounds, sub.bounds, min(base.background, sub.background)
        ):
            return True
    return False


def _shared_axis_rad(a, b):
    """按长边加权计算两框共同阅读轴旋正角；倾角差超限时返回 `None`。"""
    delta = math.remainder(b.tilt - a.tilt, math.pi)
    if abs(delta) > UNFRAMED_MAX_TILT:
        return None
    return -(a.tilt + delta * b.long / (a.long + b.long))


def _is_vertical_same_col(a, b, gray):
    """竖排同列被 OCR 纵切时（含窄标点串与近正方形单字），沿主列阅读轴衔接上下断片。"""
    if not (a.vertical or b.vertical):
        return False
    # 明确横排长行（长宽比超过 VERTICAL_RATIO 且非竖排）不参与竖排同列续接。
    if (not a.vertical and a.long > a.short * VERTICAL_RATIO) or (
        not b.vertical and b.long > b.short * VERTICAL_RATIO
    ):
        return False

    if a.vertical and b.vertical:
        base, sub = (
            (a, b) if a.short >= b.short else (b, a)
        )  # 较粗竖列作主列，较细列作待衔接断片。
        if base.short > sub.short * UNFRAMED_SAME_COL_MAX_RATIO:
            return False
        rad = _shared_axis_rad(a, b)
        if rad is None:
            return False
    else:
        # 近正方形单字/短符倾角噪声大，直接沿用明确竖排主列轴，并禁止更宽大字反向吞并。
        base, sub = (
            (a, b) if a.vertical else (b, a)
        )  # 明确竖列作主列，近正方形框作待接入断片。
        if (
            sub.short > base.short * UNFRAMED_SQUARE_MAX_WIDTH_RATIO
            or base.short > sub.short * UNFRAMED_SAME_COL_MAX_RATIO
        ):
            return False
        rad = -base.tilt

    left = _rotate_bounds(base.core, rad)
    right = _rotate_bounds(sub.core, rad)
    ax, ay, ar, ab = left
    bx, by, br, bb = right
    if (
        _overlap_ratio(ax, ar, bx, br) < UNFRAMED_SAME_COL_OVERLAP
        or max(ay, by) - min(ab, bb) > base.short * UNFRAMED_SAME_COL_GAP
    ):
        return False
    return not _separated_by_divider(
        gray, rad, left, right, min(a.background, b.background)
    )


def vertical_gap(bounds, i, j):
    """找出同列相邻框之间可容纳竖排笔画的间隙，扫描与消字都用 OCR 外框坐标。"""
    top, bottom = bounds[i], bounds[j]
    if top[1] > bottom[1]:
        top, bottom = bottom, top
    ax, ay, ar, ab = top
    bx, by, br, bb = bottom
    aw, bw = ar - ax, br - bx
    width = max(aw, bw)
    gap = by - ab
    if not (
        DASH_BRIDGE_MIN_GAP_PX + 2 * DASH_EDGE <= gap <= width * DASH_BRIDGE_MAX_GAP
    ):
        return None
    # 至少一侧是竖列，另一侧可为单字。横排长行和字号悬殊的框不参与桥接。
    ah, bh = ab - ay, bb - by
    if (
        (ah <= aw * VERTICAL_RATIO and bh <= bw * VERTICAL_RATIO)
        or aw > ah * VERTICAL_RATIO
        or bw > bh * VERTICAL_RATIO
        or width > min(aw, bw) * UNFRAMED_MAX_SHORT_RATIO
        or _overlap_ratio(ax, ar, bx, br) < DASH_BRIDGE_OVERLAP
    ):
        return None

    left, right = min(ax, bx), max(ar, br)
    center = (left + right) / 2
    # 拦住间隙内的独立字框和压住中轴的重叠框，允许相邻列外缘擦过。
    if any(
        y < by
        and b > ab
        and (x <= center <= r or (y >= ab and b <= by and x < right and r > left))
        for x, y, r, b in bounds
    ):
        return None
    return int(left), int(ab), int(right), int(by), int(width)


def vertical_dash(image, gap):
    """确认间隙内有连续的居中细笔画，返回中轴切片与补擦掩码。仅有几何间隙不足以认定破折号。"""
    left, top, right, bottom, width = gap
    center = round((left + right) / 2)
    half = max(DASH_SAMPLE_MIN, round(width * DASH_BRIDGE_CENTER_HALF))
    x0, x1 = max(0, center - half), min(image.shape[1], center + half + 1)
    y0, y1 = max(0, top - DASH_EDGE), min(image.shape[0], bottom + DASH_EDGE)
    rows = image[y0:y1]

    # 同高度采样列外底色，消除纵向渐变。靠近页边时可以只用一侧。
    pad = max(2 * DASH_SAMPLE_MIN, round(width * DASH_BRIDGE_FLANK_RATIO))
    sides = (
        rows[:, max(0, left - pad) : max(0, left - DASH_EDGE)],
        rows[:, right + DASH_EDGE : right + pad],
    )
    samples = [side for side in sides if side.shape[1] >= DASH_SAMPLE_MIN]
    if not samples:
        return None
    background = np.concatenate(samples, axis=1).astype(np.float32)
    median = np.median(background, axis=1, keepdims=True)
    noise = np.std(background, axis=1).mean(axis=1)
    diff = np.linalg.norm(rows[:, x0:x1] - median, axis=2)
    peak = diff.max(axis=1)
    hits = peak >= np.maximum(DASH_BRIDGE_MIN_DIFF, noise * DASH_BRIDGE_FLANK_MULT)

    # 中轴明显、列内两翼接近底色，才能排除穿过间隙的手臂和发丝。
    wing = max(2, round((right - left) * DASH_BRIDGE_WING_RATIO))
    if right - left > 2 * wing:
        for start in (left, right - wing):
            edge = np.linalg.norm(rows[:, start : start + wing] - median, axis=2)
            hits &= edge.mean(axis=1) < peak * DASH_BRIDGE_WING_MAX_RATIO
    interior = hits[top + DASH_EDGE - y0 : bottom - DASH_EDGE - y0]
    if np.mean(interior) < DASH_BRIDGE_MIN_CLEAN:
        return None
    return np.s_[y0:y1, x0:x1], (diff >= DASH_BRIDGE_MIN_DIFF).astype(np.uint8)


def _adjacent_text(a, b, gray):
    """先合并重叠手绘字、竖排旁注与同列断片，再按共同阅读轴判断相邻行。"""
    overlap, _ = cv2.intersectConvexConvex(a.core, b.core)
    if overlap >= min(a.area, b.area) * OVERLAP_MERGE_RATIO:
        return True
    if _is_vertical_ruby_pair(a, b, gray) or _is_vertical_same_col(a, b, gray):
        return True
    scale = max(a.short, b.short)
    if (
        a.vertical != b.vertical
        or scale > min(a.short, b.short) * UNFRAMED_MAX_SHORT_RATIO
    ):
        return False
    rad = _shared_axis_rad(a, b)
    if rad is None:
        return False
    left = _rotate_bounds(a.core, rad)
    right = _rotate_bounds(b.core, rad)
    ax, ay, ar, ab = left
    bx, by, br, bb = right
    gap = UNFRAMED_VERTICAL_GAP if a.vertical else UNFRAMED_SAME_LINE_GAP
    adjacent = (
        max(ax, bx) - min(ar, br) <= scale * gap
        and _overlap_ratio(ay, ab, by, bb) >= LINE_OVERLAP
    ) or (
        not a.vertical
        and max(ay, by) - min(ab, bb) <= scale * UNFRAMED_STACKED_GAP
        and _overlap_ratio(ax, ar, bx, br) >= ROW_OVERLAP
    )
    return adjacent and not _separated_by_divider(
        gray, rad, left, right, min(a.background, b.background)
    )


def _split_unframed_group(records):
    """在空间连通的无框粗组内，沿阅读序按大标题跳变与双峰段间空隙切分语义边界。"""
    if len(records) < 2:
        return [records]
    direction = text_direction(records)
    angle = estimate_text_angle(records, direction)
    bands, med_s = _reading_bands(
        records, direction, math.radians(-angle), keep_ruby=True
    )
    if len(bands) < 2:
        return [records]

    pitches, intra = _estimate_intra_pitch(bands, med_s)
    groups = [list(bands[0]["lines"])]  # 切分后的语义子组列表。
    ref = bands[0]  # 跟踪最近的正文行带，避免旁注触发拆段。
    for i in range(len(bands) - 1):
        a, b = bands[i], bands[i + 1]
        is_ruby_adj = (
            min(a["s"], b["s"]) < max(a["s"], b["s"]) * SPACING_RUBY_MAX_RATIO
            and pitches[i] <= max(a["s"], b["s"]) * SPACING_RUBY_MAX_PITCH
        )
        if is_ruby_adj:
            groups[-1].extend(b["lines"])
            if b["s"] >= a["s"]:
                ref = b
            continue

        pitch = abs(b["c"] - ref["c"])
        # 两带只有一个间距，须同时出现字号跳变和宽间距才拆标题。多带按段内行距辨认段落。
        if len(bands) == 2:
            thin, thick = sorted((ref["s"], b["s"]))
            split = (
                thick >= thin * SPLIT_TITLE_SIZE_RATIO
                and pitch >= thin * SPLIT_TITLE_SMALL_PITCH
            )
        else:
            split = (
                pitch >= intra * SPACING_BIMODAL_RATIO
                and pitch > (ref["s"] + b["s"]) * 0.5
            )

        if split:
            groups.append(list(b["lines"]))
        else:
            groups[-1].extend(b["lines"])
        ref = b
    return groups


def group_unframed(records, image):
    """用并查集合并相邻无框文字，并在返回前按大标题与双峰段距完成语义拆区。"""
    if len(records) < 2:
        return [records] if records else []
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    lines = [_measure_line(gray, record) for record in records]
    bounds = [line.bounds for line in lines]

    def adjacent(i, j):
        """常规邻接不足时，才检查同列间隙里的笔画。分镜线和异向文字仍隔开。"""
        a, b = lines[i], lines[j]
        if _adjacent_text(a, b, gray):
            return True
        gap = vertical_gap(bounds, i, j)
        if gap is None or (
            a.vertical and b.vertical and _shared_axis_rad(a, b) is None
        ):
            return False
        if _separated_by_divider(
            gray, 0.0, a.bounds, b.bounds, min(a.background, b.background)
        ):
            return False
        return vertical_dash(image, gap) is not None

    coarse = _connected_lines(records, adjacent)
    return [sub for group in coarse for sub in _split_unframed_group(group)]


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
    return np.mean(gutter >= AUTO_SPREAD_PAPER_LUMA) >= AUTO_SPREAD_PAPER_RATIO


def page_group_order(groups, image, direction, is_spread=False):
    """按各组的 `(kind, box)` 返回阅读序下标，供扫描编号和封包条目排序共用。"""
    if len(groups) < 2:
        return list(range(len(groups)))
    height, width = image.shape[:2]
    rects = [(x, y, x + w, y + h) for _, (x, y, w, h) in groups]

    effective_spread = is_spread or _infer_wide_spread(
        rects, image
    )  # 显式跨页优先，否则按宽幅留白中缝兜底分半。

    # 只有含气泡的分镜页才把出版长栏和同侧附着框移到页末，纯无框 CG 的首尾列仍属正文。
    page_width = width / 2 if effective_spread else width
    left_edge = page_width * MARGIN_STRIP_EDGE_RATIO
    right_edge = width - left_edge
    min_strip_height = height * MARGIN_STRIP_MIN_HEIGHT_RATIO

    def margin_side(rect):
        """判定矩形是否完全落在单页左/右 1/8 页边带内。"""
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
            if kind == "unframed" and side is not None:
                margins[side].append(i)
        for ids in margins.values():
            strips = [i for i in ids if rects[i][3] - rects[i][1] >= min_strip_height]
            for i in ids:
                if any(
                    rects[i][1] < rects[j][3] and rects[j][1] < rects[i][3]
                    for j in strips
                ):
                    margin_ids.add(i)

    def cut(ids):
        """先分行再分列。两轴都无法分离时恢复扫描顺序。"""
        if len(ids) < 2:
            return ids
        for axis in (1, 0):
            extent = -math.inf
            blocks = []
            for i in sorted(ids, key=lambda i: rects[i][axis]):
                if rects[i][axis] >= extent:
                    blocks.append([])
                blocks[-1].append(i)
                extent = max(extent, rects[i][axis + 2])
            if len(blocks) > 1:
                if axis == 0 and direction == "rtl":
                    blocks.reverse()
                return [i for block in blocks for i in cut(block)]
        return sorted(ids)

    main_ids = [i for i in range(len(groups)) if i not in margin_ids]
    if effective_spread:
        # 以组中心确定所属半页，先读完一页再进入另一页。
        halves = [[], []]
        for i in main_ids:
            left, _, right, _ = rects[i]
            halves[left + right >= width].append(i)
        if direction == "rtl":
            halves.reverse()
        ids = [i for half in halves for i in cut(half)]
    else:
        ids = cut(main_ids)
    return ids + sorted(margin_ids)  # 边栏保留扫描顺序。
