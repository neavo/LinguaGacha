"""文字版式测量、无框分组、气泡文字间距分组与漫画阅读顺序。"""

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
# 拆出的每个新子组最小累计长宽比跨度；严禁调高至 1.8 以上，否则误合并短句连体泡。
BUBBLE_SPLIT_MIN_SPAN = 1.5

# 无框竖排旁注贴靠归并阈值，使紧贴主体右侧的窄小假名在扫描期并入同一区域。
UNFRAMED_RUBY_MAX_TILT = math.radians(10)  # 主体与旁注允许的最大倾角差。
UNFRAMED_RUBY_BASE_MIN_ASPECT = 2.0  # 主体竖列最小高宽比，排除近正方形拟声词。
UNFRAMED_RUBY_MAX_WIDTH_RATIO = 0.68  # 旁注宽度相对主体宽度的上限。
UNFRAMED_RUBY_MAX_GAP_RATIO = 0.25  # 旁注左缘距主体右缘的最大间距比例。
UNFRAMED_RUBY_MIN_OVERLAP = 0.80  # 旁注与主体的最低纵向重叠比例。

# 页边出版长栏暂移阈值，防止纵贯多格的杂志边栏打断 XY-cut 分镜排序。
MARGIN_STRIP_EDGE_RATIO = 1 / 8  # 左/右页边带相对单页宽度的占比。
MARGIN_STRIP_MIN_HEIGHT_RATIO = 1 / 3  # 长栏最低高度占页高比例。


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


def build_candidate(region_id, group, kind, lines):
    """组织区域几何版式与全部检测框，原文由后续视觉批量识字填充。"""
    ordered = list(lines)
    layout = text_layout(ordered)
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

    def chunk_span(chunk):
        """累加组内各框长宽比，以纯几何方式度量有效文字跨度。"""
        total = 0.0
        for line in chunk:
            width, height = box_size(line["box"])
            total += max(width, height) / max(1.0, min(width, height))
        return total

    # 拦截问叹号、省略号或单字残片被单独切出；原本独立的单字气泡在入口已放行不受影响。
    if len(chunks) == 1 or any(
        chunk_span(chunk) < BUBBLE_SPLIT_MIN_SPAN for chunk in chunks
    ):
        return [lines]
    # 距离场把等距像素留给先到的组。先按空间排序，避免检测顺序改变格界。
    return [chunks[i] for i in line_group_order(chunks, direction)]


@dataclass(slots=True)
class _UnframedLine:
    """每个无框片段只测量一次，供同页两两比较。"""

    core: np.ndarray  # 文字核用于测距，外扩框只提供字号尺度和背景。
    bounds: tuple[float, float, float, float]  # 外扩框轴对齐外接边界 `(x0, y0, x1, y1)`。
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
                (left + right) / 2
                <= sx0
                <= right + width * UNFRAMED_RUBY_MAX_GAP_RATIO
            )
        ):
            continue
        overlap = min(sy1, bottom) - max(sy0, top)
        if overlap < max(1.0, sh) * UNFRAMED_RUBY_MIN_OVERLAP:
            continue
        if not _separated_by_divider(
            gray, 0.0, base.bounds, sub.bounds, max(base.background, sub.background)
        ):
            return True
    return False


def _adjacent_text(a, b, gray):
    """先合并重叠手绘字与紧贴竖排旁注，再按共同阅读轴判断相邻行。"""
    overlap, _ = cv2.intersectConvexConvex(a.core, b.core)
    if overlap >= min(a.area, b.area) * OVERLAP_MERGE_RATIO:
        return True
    if _is_vertical_ruby_pair(a, b, gray):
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


def order_page_groups(groups, width, height, direction, is_spread):
    """以准备阶段的整组为单位排列翻译记录，不依赖区域编号格式，也不移动物理区域。"""
    rects = []
    for entries in groups:
        x, y, w, h = box_union([region["box"] for region, _ in entries])
        rects.append((x, y, x + w, y + h))

    # 杂志页边出版长栏纵贯多个分镜，先暂移出主切分集合（连同同侧 1/8 带内纵向重叠的小附着框），
    # 排完正文后按原扫描序附于页末，避免长栏阻断 XY-cut 行切分。
    page_width = width / 2 if is_spread else width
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

    strip_spans = {"left": [], "right": []}  # 两侧页边长栏的纵向跨度列表 `(y0, y1)`。
    margin_ids = set()  # 暂移至页末的页边长栏及其纵向重叠小附着框下标。
    for i, rect in enumerate(rects):
        side = margin_side(rect)
        if side is not None and (rect[3] - rect[1]) >= min_strip_height:
            margin_ids.add(i)
            strip_spans[side].append((rect[1], rect[3]))
    if margin_ids:
        for i, rect in enumerate(rects):
            if i in margin_ids:
                continue
            side = margin_side(rect)
            if side is not None and any(
                min(rect[3], y1) > max(rect[1], y0) for y0, y1 in strip_spans[side]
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

    main_ids = [i for i in range(len(groups)) if i not in margin_ids]  # 参与主分镜 XY-cut 的正文组下标。
    trailing_ids = [i for i in range(len(groups)) if i in margin_ids]  # 排完正文后按原扫描序附于页末的边栏下标。
    if is_spread:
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
    return [groups[i] for i in [*ids, *trailing_ids]]
