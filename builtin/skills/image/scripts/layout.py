"""文字版式测量、无框分组、气泡文字间距分组、日文注音关联与漫画阅读顺序。"""

import math
import re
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
UNFRAMED_VERTICAL_GAP = 2.0  # 同段竖排列距上限。
LINE_OVERLAP = 0.5  # 同行片段或相邻竖列的最低纵向重叠比。
ROW_OVERLAP = 0.3  # 相邻横排行的最低横向重叠比。
DIVIDER_BG_RING_RADIUS = 4  # 文字框外环的采样半径（像素）。
DIVIDER_DARK_DELTA = 40  # 分隔线相对局部底色的最小灰度差。
DIVIDER_DARK_MAX = 155  # 排除浅灰画稿和白描边。
DIVIDER_COVERAGE = 0.80  # 暗线须贯穿大部分重叠区。
DIVIDER_MIN_SPAN = 12  # 检测分隔线所需的重叠长度（像素）。
DIVIDER_INSET = 1  # 间隙两侧避开字缘的像素数。
DIVIDER_MIN_GAP = 2  # 内缩后至少保留两条采样线。

ALIGN_BAND_OVERLAP = 0.3  # 横排碎片合为一行的最低纵向重叠比。
ALIGN_MIN_HEIGHT = 4  # 极小文字的行高与左缘容差下限（像素）。
ALIGN_WIDTH_SPAN_RATIO = 2.5  # 长短行宽差下限，以中位行高为单位。
ALIGN_LEFT_MAX_RATIO = 0.8  # 左缘偏差上限。
ALIGN_CENTER_MIN_RATIO = 1.2  # 中心偏差下限，避免把居中短句判作左对齐。
ALIGN_CENTER_TO_LEFT_RATIO = 2.2  # 中心偏差至少为左缘偏差的倍数。

# 气泡内文字空间关系分组阈值（以两行外扩框短边的平均值作为字号尺度）。
BUBBLE_INLINE_GAP_RATIO = 0.5  # 沿阅读方向的行内间距上限。
BUBBLE_VERTICAL_COL_GAP_RATIO = 0.75  # 竖排文字的列间距上限。
BUBBLE_HORIZONTAL_ROW_GAP_RATIO = 0.5  # 横排文字的行间距上限。
BUBBLE_SPLIT_MIN_CHARS = 2  # 拆出的每个新子组最少包含的有效文字字符数。

# 竖排日文气泡的候选注音空间关系判据，同时约束字宽与单字占高以防误伤短句正文。
RUBY_KANA_PATTERN = re.compile(r"[ぁ-ゖー]+")
RUBY_KANJI_PATTERN = re.compile(r"[一-龯々]")
RUBY_MAX_WIDTH_RATIO = 0.7  # 注音列宽相对主体汉字列宽的上限。
RUBY_MAX_PITCH_RATIO = 0.7  # 注音单字符占用高度相对主体单字符高度的上限。
RUBY_MAX_GAP_RATIO = 0.25  # 注音列左缘距主体汉字列右缘的最大间距比例。
RUBY_MIN_OVERLAP_RATIO = 0.8  # 注音列与主体汉字列的最低纵向重叠比例。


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
    """只在行长差异明显、左缘比中心更齐时采用左对齐。"""
    left, top, right, bottom = np.asarray(rows).T
    height = max(ALIGN_MIN_HEIGHT, np.median(bottom - top))
    if np.ptp(right - left) < height * ALIGN_WIDTH_SPAN_RATIO:
        return False
    center = (left + right) / 2
    left_error = np.max(np.abs(left - np.median(left)))
    center_error = np.max(np.abs(center - np.median(center)))
    return left_error <= max(
        ALIGN_MIN_HEIGHT, height * ALIGN_LEFT_MAX_RATIO
    ) and center_error >= max(
        left_error * ALIGN_CENTER_TO_LEFT_RATIO, height * ALIGN_CENTER_MIN_RATIO
    )


def text_layout(lines):
    """按旋正后的行带原地排列 OCR 片段，用同一组行带判断横排左对齐。"""
    direction = text_direction(lines)
    angle = estimate_text_angle(lines, direction)
    layout = {"direction": direction}
    if angle:
        layout["angle"] = angle
    if len(lines) < 2:
        return layout

    vertical = direction == "vertical-rl"
    rad = math.radians(-angle)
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
    if (
        not vertical
        and len(bands) > 1
        and _left_aligned([bounds for bounds, _ in bands])
    ):
        layout["align"] = "start"
    return layout


def layout_fields(region):
    """扫描、封包和绘字共用原稿版式，试排字号由写回任务单独决定。"""
    return {
        key: region[key] for key in ("direction", "angle", "align") if key in region
    }


def _ruby_relations(lines):
    """只给竖排气泡提供注音建议。字宽和单字高度共同排除紧邻的短句正文。"""
    bases, readings = [], []
    for line in lines:
        text = line["text"].strip()
        width, height = box_size(line["box"])
        if not text or height < width:
            continue
        metrics = (line, box_bounds(line["box"]), width, height / len(text))
        if RUBY_KANJI_PATTERN.search(text):
            bases.append(metrics)
        elif RUBY_KANA_PATTERN.fullmatch(text):
            readings.append(metrics)

    for ruby, (x, top, _, bottom), width, pitch in readings:
        matches = []
        for base, (left, y0, right, y1), size, base_pitch in bases:
            # 旁注紧贴正文右缘。多列同时满足时优先最近者，再比较纵向重叠。
            overlap = min(bottom, y1) - max(top, y0)
            if (
                width <= size * RUBY_MAX_WIDTH_RATIO
                and pitch <= base_pitch * RUBY_MAX_PITCH_RATIO
                and (left + right) / 2 <= x <= right + size * RUBY_MAX_GAP_RATIO
                and overlap >= max(1, bottom - top) * RUBY_MIN_OVERLAP_RATIO
            ):
                matches.append((abs(x - right), -overlap, base))
        if matches:
            base = min(matches, key=lambda match: match[:2])[2]
            yield {
                "textBoxId": ruby["textBoxId"],
                "baseTextBoxId": base["textBoxId"],
                "text": ruby["text"],
                "base": base["text"],
            }


def build_candidate(region_id, group, kind, lines):
    """组织区域原文与全部原始 OCR 框，并在检出竖排注音时附带归属证据与正文组合建议。"""
    ordered = list(lines)
    layout = text_layout(ordered)
    message = join_text_fragments(line["text"] for line in ordered)
    candidate = {
        "regionId": region_id,
        "group": group,
        "kind": kind,
        **layout,
        "message": message,
        "lines": [
            {
                "textBoxId": line["textBoxId"],
                "box": np.asarray(line["box"], np.int32).tolist(),
                "coreBox": np.asarray(line["coreBox"], np.int32).tolist(),
                "text": line["text"],
            }
            for line in ordered
        ],
    }
    # 注音只影响供审阅的正文建议。消字、取色和默认原文始终使用全部 OCR 行。
    if kind == "bubble" and layout["direction"] == "vertical-rl" and len(lines) > 1:
        ruby = list(_ruby_relations(ordered))
        if ruby:
            ids = {pair["textBoxId"] for pair in ruby}
            candidate["ruby"] = ruby
            candidate["body"] = join_text_fragments(
                line["text"] for line in ordered if line["textBoxId"] not in ids
            )
    return candidate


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


def group_bubble_lines(lines):
    """在轮廓格内按两行平均字号判断间距，按本格的书写方向排列文字组。"""
    if len(lines) < 2:
        return [lines]
    direction = text_direction(lines)
    vertical = direction == "vertical-rl"
    bounds = [box_bounds(line["box"]) for line in lines]
    shorts = [min(box_size(line["box"])) for line in lines]
    cross_limit = (
        BUBBLE_VERTICAL_COL_GAP_RATIO if vertical else BUBBLE_HORIZONTAL_ROW_GAP_RATIO
    )

    def adjacent(left, right):
        """注音与正文纵向重叠，右缘间距也在竖排列距内，无需再次识别注音。"""
        ax, ay, ar, ab = bounds[left]
        bx, by, br, bb = bounds[right]
        scale = (shorts[left] + shorts[right]) / 2
        dx = max(ax, bx) - min(ar, br)
        dy = max(ay, by) - min(ab, bb)
        inline, cross = (dy, dx) if vertical else (dx, dy)
        return (
            inline <= BUBBLE_INLINE_GAP_RATIO * scale and cross <= cross_limit * scale
        )

    chunks = _connected_lines(lines, adjacent)
    # 拦截问叹号、省略号或单字母残片被单独切出；原本独立的单字气泡在入口已放行不受影响。
    if len(chunks) == 1 or any(
        sum(ch.isalnum() for line in chunk for ch in line["text"])
        < BUBBLE_SPLIT_MIN_CHARS
        for chunk in chunks
    ):
        return [lines]
    # 距离场把等距像素留给先到的组。先按空间排序，避免 OCR 返回顺序改变格界。
    return [chunks[i] for i in line_group_order(chunks, direction)]


@dataclass(slots=True)
class _UnframedLine:
    """每个无框片段只测量一次，供同页两两比较。"""

    core: np.ndarray  # 文字核用于测距，外扩框只提供字号尺度和背景。
    area: float
    short: float
    long: float
    vertical: bool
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


def _adjacent_text(a, b, gray):
    """先合并重叠手绘字和注音，再按共同阅读轴判断相邻行。"""
    overlap, _ = cv2.intersectConvexConvex(a.core, b.core)
    if overlap >= min(a.area, b.area) * OVERLAP_MERGE_RATIO:
        return True
    scale = max(a.short, b.short)
    if (
        a.vertical != b.vertical
        or scale > min(a.short, b.short) * UNFRAMED_MAX_SHORT_RATIO
    ):
        return False
    # 阅读轴无正反，按长边加权减少短框角度噪声。
    delta = math.remainder(b.tilt - a.tilt, math.pi)
    if abs(delta) > UNFRAMED_MAX_TILT:
        return False
    rad = -(a.tilt + delta * b.long / (a.long + b.long))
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
        gray, rad, left, right, max(a.background, b.background)
    )


def group_unframed(records, image):
    """用并查集合并相邻无框文字，保留各组首次出现的顺序。"""
    if len(records) < 2:
        return [records] if records else []
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    lines = [_measure_line(gray, record) for record in records]
    return _connected_lines(
        records, lambda i, j: _adjacent_text(lines[i], lines[j], gray)
    )


def order_page_groups(groups, width, direction, is_spread):
    """以准备阶段的整组为单位排列翻译记录，不依赖区域编号格式，也不移动物理区域。"""
    rects = []
    for entries in groups:
        x, y, w, h = box_union([region["box"] for region, _ in entries])
        rects.append((x, y, x + w, y + h))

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

    ids = range(len(groups))
    if is_spread:
        # 以组中心确定所属半页，先读完一页再进入另一页。
        halves = [[], []]
        for i, (left, _, right, _) in enumerate(rects):
            halves[left + right >= width].append(i)
        if direction == "rtl":
            halves.reverse()
        ids = [i for half in halves for i in cut(half)]
    else:
        ids = cut(ids)
    return [groups[i] for i in ids]
