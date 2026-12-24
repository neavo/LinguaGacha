"""气泡掩码清理、文字归属判定、轮廓分格与文字核距离场切分。"""

import math

import cv2
import fill
import layout
import numpy as np

MIN_BUBBLE_PIXELS = 64  # 扫描阶段保留的最小气泡面积。
MIN_COMPONENT_RATIO = 0.12  # 单泡相减或内缩后剔除断尾碎片的面积占比下限。
TEXT_MARGIN = 2  # 笔画邻域归属扩张像素。
OWNER_MIN_COVERAGE = 0.5  # 气泡至少覆盖一半文字框才取得归属。

# 轮廓候选按切口相对宽度择优。限制搜索数量，避免复杂轮廓产生过多距离场。
PARTITION_RULES = {
    "max_candidates": 12,  # 单次轮廓切分最多保留的去重二分候选数。
    "max_blocks": 6,  # 单组连体气泡允许拆分的最大子格数（兼容 5–6 连泡）。
    "min_area_ratio": 0.04,  # 拆分子格最小面积占比，召回大泡附带的小副泡。
    "contour_epsilon": 0.004,  # 轮廓多边形近似精度系数（相对轮廓周长）。
    "minimum_depth": 1.5,  # 轮廓凸缺陷最小绝对深度（像素）。
    "depth_ratio": 0.035,  # 轮廓凸缺陷最小相对深度（相对短边）。
    "max_valleys": 8,  # 参与局部线段配对的最深凹点数量上限。
    "minimum_cut": 2,  # 两凹点连线的最小切缝长度（像素）。
    "segment_extend": 2.0,  # 凹点线段向两端略微外扩的像素数，确保可靠切断轮廓边缘。
    "segment_thickness": 2,  # 局部切缝线宽（像素）。
    "segment_top2_ratio": 0.92,  # 局部切断后前两大连通块占总面积的最低比例。
    "core_minimum": 3,  # 距离场核心连通块的最小像素面积。
    "maximum_cut_ratio": 0.96,  # 子格切口宽度相对较窄主体宽度的上限。
    "text_coverage": 0.78,  # 文字核落在归属子格内的最低面积占比，放行轻微压颈字。
    "width_quantiles": (0.05, 0.95),  # 计算切口与主体投影宽度时去除尾刺的分位区间。
    "core_ratios": (0.2, 0.35, 0.5, 0.65, 0.8),  # 距离场多阈值分层提取核心的比例序列。
}


def box_mask(shape, boxes):
    """将多个四边形画入同一张二值掩码。"""
    mask = np.zeros(shape, np.uint8)
    for box in boxes:
        cv2.fillConvexPoly(mask, np.asarray(box, np.int32), 255)
    return mask


def core_mask(shape, lines, origin=(0, 0)):
    """将一组 OCR 行的 `coreBox` 按局部原点画入同一张二值掩码。"""
    ox, oy = origin
    return box_mask(
        shape,
        [np.asarray(line["coreBox"], np.int32) - [ox, oy] for line in lines],
    )


def _major_components(mask, min_pixels=0, min_ratio=MIN_COMPONENT_RATIO):
    """按相对与绝对面积下限过滤掩码连通分量。"""
    total = np.count_nonzero(mask)
    if not total or total < min_pixels:
        return []
    count, labels, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8))
    threshold = max(min_pixels, total * min_ratio)
    return [
        labels == i for i in range(1, count) if stats[i, cv2.CC_STAT_AREA] >= threshold
    ]


def keep_major_mask(mask):
    """气泡相减或内缩后，合并剩余的有效主体。"""
    cleaned = np.zeros_like(mask)
    for component in _major_components(mask, MIN_BUBBLE_PIXELS):
        cleaned[component] = 255
    return cleaned


def keep_connected(mask, seed):
    """仅保留 `mask` 中与 `seed` 相交的连通分量，无相交时返回全零掩码。"""
    binary = mask > 0
    count, labels = cv2.connectedComponents(binary.astype(np.uint8))
    if count <= 1:
        return np.zeros(mask.shape, np.uint8)
    keep = np.zeros(count, bool)
    keep[labels[binary & (seed > 0)]] = True
    keep[0] = False
    return np.where(keep[labels], 255, 0).astype(np.uint8)


def keep_text_components(mask, own_core):
    """气泡避让非己方文字核后，仅保留包含己方文字的连通分量以清除断尾孤岛。"""
    kept = keep_connected(mask, own_core)
    return kept if np.any(kept) else mask  # 避免极端情况下将整泡清空。


def ocr_supports(records, shape):
    """预建每条 OCR 外扩框的局部裁剪掩码与覆盖像素门槛，供空泡过滤与归属判定复用。"""
    h, w = shape
    supports = []  # 与 records 同序，每项为 (x0, y0, x1, y1, 布尔掩码, 最小覆盖像素数) 或 None。
    for record in records:
        points = np.asarray(record["box"], np.int32)
        x0 = max(0, int(points[:, 0].min()))
        y0 = max(0, int(points[:, 1].min()))
        x1 = min(w, int(points[:, 0].max()) + 1)
        y1 = min(h, int(points[:, 1].max()) + 1)
        if x0 >= x1 or y0 >= y1:
            supports.append(None)
            continue
        support = np.zeros((y1 - y0, x1 - x0), np.uint8)
        cv2.fillConvexPoly(support, points - [x0, y0], 255)
        pixels = int(np.count_nonzero(support))
        supports.append(
            (x0, y0, x1, y1, support > 0, pixels * OWNER_MIN_COVERAGE)
            if pixels
            else None
        )
    return supports


def covered_ocr_ids(mask, origin, supports, candidates=None):
    """返回局部气泡掩码按 `OWNER_MIN_COVERAGE` 覆盖的 OCR 下标集合。"""
    ox, oy = origin
    mh, mw = mask.shape
    mx1, my1 = ox + mw, oy + mh
    hits = set()
    indices = range(len(supports)) if candidates is None else candidates
    for idx in indices:
        item = supports[idx]
        if item is None:
            continue
        x0, y0, x1, y1, support, min_hits = item
        ix0, iy0 = max(ox, x0), max(oy, y0)
        ix1, iy1 = min(mx1, x1), min(my1, y1)
        if ix0 >= ix1 or iy0 >= iy1:
            continue
        overlap = (mask[iy0 - oy : iy1 - oy, ix0 - ox : ix1 - ox] > 0) & support[
            iy0 - y0 : iy1 - y0, ix0 - x0 : ix1 - x0
        ]
        if int(np.count_nonzero(overlap)) >= min_hits:
            hits.add(idx)
    return hits


def owner_for_text(support, occupied):
    """气泡至少覆盖一半 OCR 外扩框才取得归属，避免误收邻近的无框文字。"""
    if support is None:
        return None
    x0, y0, x1, y1, mask, min_hits = support
    ids, counts = np.unique(occupied[y0:y1, x0:x1][mask], return_counts=True)
    ranked = [(int(count), int(owner)) for owner, count in zip(ids, counts) if owner]
    if not ranked:
        return None
    count, owner = max(ranked)
    return owner if count >= min_hits else None


def build_text_ownership(shape, candidates):
    """返回背景采样实框掩码、笔画邻域归属与排版避让归属。气泡优先，同级取最近。"""
    height, width = shape
    owners = np.zeros(shape, np.int32)
    priorities = np.zeros(shape, np.uint8)
    distances = np.full(shape, np.inf, np.float32)
    # 排版避让统一仅保留真实文字核，避免外扩框侵占邻近气泡或无框区的内部空白。
    layout_owners = np.zeros(shape, np.int32)
    layout_priorities = np.zeros(shape, np.uint8)
    layout_distances = np.full(shape, np.inf, np.float32)
    box_priority = 2  # 实框优先于所有邻域，同为实框或邻域时气泡优先。
    margin_kernel = fill.ellipse(TEXT_MARGIN)

    for index, candidate in enumerate(candidates, 1):
        candidate["index"] = index
        bubble = candidate["kind"] == "bubble"
        priority = 2 if bubble else 1
        boxes = np.asarray([line["box"] for line in candidate["lines"]], np.int32)
        core_boxes = np.asarray(
            [line["coreBox"] for line in candidate["lines"]], np.int32
        )
        x, y, w, h = cv2.boundingRect(boxes.reshape(-1, 2))
        x0, y0 = max(0, x - TEXT_MARGIN), max(0, y - TEXT_MARGIN)
        x1, y1 = min(width, x + w + TEXT_MARGIN), min(height, y + h + TEXT_MARGIN)
        crop = np.s_[y0:y1, x0:x1]
        crop_shape = (y1 - y0, x1 - x0)
        offset = np.array([x0, y0], np.int32)
        b_mask = box_mask(crop_shape, boxes - offset)
        c_mask = box_mask(crop_shape, core_boxes - offset)
        inside = b_mask > 0
        # 核心框用于解决 OCR 扩框重叠；邻域距离则从扩框边缘算起。
        dist_to_core = cv2.distanceTransform(
            (c_mask == 0).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        distance = cv2.distanceTransform(
            (~inside).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        distance[inside] = dist_to_core[inside]
        rank = priority + inside.astype(np.uint8) * box_priority
        take = (cv2.dilate(b_mask, margin_kernel) > 0) & (
            (rank > priorities[crop])
            | ((rank == priorities[crop]) & (distance < distances[crop]))
        )
        owners[crop][take] = index
        priorities[crop][take] = rank[take]
        distances[crop][take] = distance[take]
        layout_inside = c_mask > 0
        layout_take = layout_inside & (
            (priority > layout_priorities[crop])
            | (
                (priority == layout_priorities[crop])
                & (dist_to_core < layout_distances[crop])
            )
        )
        layout_owners[crop][layout_take] = index
        layout_priorities[crop][layout_take] = priority
        layout_distances[crop][layout_take] = dist_to_core[layout_take]
    # 背景采样与 LaMa 只区分框内外，无需再为每个像素保存一份区域编号。
    _, occupied = cv2.threshold(priorities, box_priority, 255, cv2.THRESH_BINARY)
    return occupied, owners, layout_owners


def voronoi_owners(origin, line_groups, support_mask):
    """以各组 `coreBox` 与 `support_mask` 的交集作种子，按欧氏距离场划分窗口像素归属（1..N）。

    任一组在 `support_mask` 内无有效种子或与其他组种子重叠时返回 `None`。
    """
    support = support_mask != 0
    shape = support.shape
    distances = np.full(shape, np.inf, np.float32)
    owners = np.zeros(shape, np.int32)
    for index, lines in enumerate(line_groups, 1):
        cores = core_mask(shape, lines, origin)
        seed = (cores != 0) & support
        # 已分配的文字核距离为零。相同距离的空白像素保留先到的归属。
        if not np.any(seed) or np.any(distances[seed] == 0):
            return None
        distance = cv2.distanceTransform(
            (~seed).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        nearer = distance < distances
        owners[nearer] = index
        distances[nearer] = distance[nearer]
    return owners


def partition_candidates(mask):
    """从轮廓凹点局部线段切口与距离场核心生成二分候选。"""
    mask = mask.astype(bool)
    area = int(np.count_nonzero(mask))
    if not area:
        return []
    first_pixel = int(np.flatnonzero(mask)[0])  # 用首个前景像素固定左右侧，消除 `(a, b)` 对称重复。
    h, w = mask.shape
    distance = cv2.distanceTransform(
        np.pad(mask.astype(np.uint8), 1), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
    )[1:-1, 1:-1]
    proposals = []  # `(切口得分, 左侧面积, 左侧布尔掩码)` 候选列表。

    def add(part):
        """排除碎片，用低成本的相对切口宽度给候选排序。"""
        a = part & mask
        b = ~part & mask
        left_area = int(np.count_nonzero(a))
        smaller_area = min(left_area, area - left_area)
        if smaller_area < max(
            MIN_BUBBLE_PIXELS, area * PARTITION_RULES["min_area_ratio"]
        ):
            return
        if any(cv2.connectedComponents(x.astype(np.uint8))[0] != 2 for x in (a, b)):
            return
        if not a.flat[first_pixel]:
            a, b = b, a
            left_area = area - left_area
        edge = (
            cv2.dilate(a.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool) & b
        )
        score = np.count_nonzero(edge) / math.sqrt(smaller_area)
        proposals.append((score, left_area, a))

    contours, _ = cv2.findContours(
        mask.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE
    )
    if not contours:
        return []
    contour = max(contours, key=cv2.contourArea)
    contour = cv2.approxPolyDP(
        contour, PARTITION_RULES["contour_epsilon"] * cv2.arcLength(contour, True), True
    )
    hull = cv2.convexHull(contour, returnPoints=False)
    defects = None
    if len(contour) > 3 and len(hull) > 2:
        # 自交轮廓的凸包顺序不收敛时，仍可用下方的距离场候选。
        indices = hull.ravel()
        steps = np.diff(indices, append=indices[0])
        if min(np.count_nonzero(steps < 0), np.count_nonzero(steps > 0)) == 1:
            defects = cv2.convexityDefects(contour, np.sort(hull, axis=0))
    valleys = []
    if defects is not None:
        for _, _, far, depth in defects.reshape(-1, 4):
            if depth / 256 >= max(
                PARTITION_RULES["minimum_depth"],
                min(w, h) * PARTITION_RULES["depth_ratio"],
            ):
                valleys.append((depth, contour.reshape(-1, 2)[far]))
    valleys = sorted(valleys, key=lambda x: (-x[0], int(x[1][0]), int(x[1][1])))[
        : PARTITION_RULES["max_valleys"]
    ]
    # 局部线段切割：仅沿两凹点连线略微外扩画切缝，避免无限直线误砍 S/L 形多联气泡的第三泡或尾巴。
    mask_u8 = mask.astype(np.uint8) * 255
    ext = PARTITION_RULES["segment_extend"]
    for i, (_, p) in enumerate(valleys):
        for _, q in valleys[i + 1 :]:
            v = q.astype(np.float64) - p.astype(np.float64)
            length = float(np.linalg.norm(v))
            if length < PARTITION_RULES["minimum_cut"]:
                continue
            unit = v / length
            p_ext = tuple(np.round(p - unit * ext).astype(int).tolist())
            q_ext = tuple(np.round(q + unit * ext).astype(int).tolist())
            sliced = mask_u8.copy()
            cv2.line(
                sliced,
                p_ext,
                q_ext,
                0,
                thickness=PARTITION_RULES["segment_thickness"],
            )
            n, labels, stats, _ = cv2.connectedComponentsWithStats(sliced)
            if n < 3:
                continue
            comp_ids = sorted(range(1, n), key=lambda k: -stats[k, cv2.CC_STAT_AREA])
            top2_area = (
                stats[comp_ids[0], cv2.CC_STAT_AREA]
                + stats[comp_ids[1], cv2.CC_STAT_AREA]
            )
            if top2_area < area * PARTITION_RULES["segment_top2_ratio"]:
                continue
            d0 = cv2.distanceTransform(
                (labels != comp_ids[0]).astype(np.uint8),
                cv2.DIST_L2,
                cv2.DIST_MASK_PRECISE,
            )
            d1 = cv2.distanceTransform(
                (labels != comp_ids[1]).astype(np.uint8),
                cv2.DIST_L2,
                cv2.DIST_MASK_PRECISE,
            )
            add((d0 <= d1) & mask)

    deepest = distance.max()
    for ratio in PARTITION_RULES["core_ratios"]:
        n, labels, stats, _ = cv2.connectedComponentsWithStats(
            (distance > deepest * ratio).astype(np.uint8)
        )
        ids = sorted(range(1, n), key=lambda i: -stats[i, cv2.CC_STAT_AREA])
        ids = (
            [
                i
                for i in ids
                if stats[i, cv2.CC_STAT_AREA]
                >= max(
                    PARTITION_RULES["core_minimum"],
                    stats[ids[0], cv2.CC_STAT_AREA] * PARTITION_RULES["min_area_ratio"],
                )
            ]
            if ids
            else []
        )
        if not 2 <= len(ids) <= PARTITION_RULES["max_blocks"]:
            continue
        fields = [
            cv2.distanceTransform(
                (labels != i).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
            )
            for i in ids
        ]
        nearest = np.argmin(np.stack(fields), axis=0)
        for index in range(len(ids)):
            add(nearest == index)

    proposals.sort(key=lambda proposal: proposal[0])
    unique = []  # 去重后按切口得分排序的候选子掩码列表。
    seen_by_area = {}  # 按左侧像素面积分桶，快速过滤完全重合的重复切分。
    for _, left_area, part in proposals:
        bucket = seen_by_area.setdefault(left_area, [])
        if any(np.array_equal(part, prev) for prev in bucket):
            continue
        bucket.append(part)
        unique.append(part)
        if len(unique) >= PARTITION_RULES["max_candidates"]:
            break
    return unique


def _cut_width(left, right):
    """切口投影除以同向较窄主体的投影，忽略尾巴和孤立的边缘像素。"""
    edge = cv2.dilate(left.astype(np.uint8), np.ones((3, 3), np.uint8))
    interface = np.column_stack(np.nonzero((edge != 0) & right))
    if len(interface) < 2:
        return 0.0
    _, _, axes = np.linalg.svd(interface - interface.mean(axis=0), full_matrices=False)
    tangent = axes[0]

    def width(points):
        """投影的内部分位区间忽略尾巴对宽度的影响。"""
        return np.ptp(np.quantile(points @ tangent, PARTITION_RULES["width_quantiles"]))

    return float(
        width(interface)
        / max(
            1, min(width(np.column_stack(np.nonzero(part))) for part in (left, right))
        )
    )


def _partition_groups(parts, supports, members):
    """每格都要有文字，跨过格界的 OCR 框须有明确归属。"""
    groups = [[] for _ in parts]
    for support, member in zip(supports, members):
        areas = [np.count_nonzero(part & support) for part in parts]
        total = sum(areas)
        owner = int(np.argmax(areas))
        if not total or areas[owner] < total * PARTITION_RULES["text_coverage"]:
            return None
        groups[owner].append(member)
    return groups if all(groups) else None


def _contour_partition(components, supports, members):
    """通过连通分量、轮廓凹点与距离场核心执行物理轮廓分格。"""
    choices = [components]  # 待继续展开的合法分格方案队列。
    seen = set()  # 已探索的文字归属划分指纹，避免重复搜索同一逻辑分组。
    best, best_key = None, None  # 最优 `(分格掩码列表, 文字分组列表)` 与排序键 `(-格数, 最大切口比)`。
    if len(components) >= 2:
        groups = _partition_groups(components, supports, members)
        if groups is None:
            return []  # 独立主体存在空格或跨格歧义时放弃自动拆分。
        best, best_key = (components, groups), (-len(components), 0.0)
    for parts in choices:
        if len(parts) >= PARTITION_RULES["max_blocks"]:
            continue
        for index, part in enumerate(parts):
            for left in partition_candidates(part):
                proposed = [*parts[:index], left, part & ~left, *parts[index + 1 :]]
                groups = _partition_groups(proposed, supports, members)
                if groups is None:
                    continue
                cut = max(
                    _cut_width(a, b)
                    for j, a in enumerate(proposed)
                    for b in proposed[j + 1 :]
                )
                if cut > PARTITION_RULES["maximum_cut_ratio"]:
                    continue
                key = (-len(proposed), cut)
                if best_key is None or key < best_key:
                    best, best_key = (proposed, groups), key

                identity = tuple(
                    sorted(
                        tuple(record["textBoxId"] for record in group)
                        for group in groups
                    )
                )
                if (
                    identity not in seen
                    and len(choices) <= PARTITION_RULES["max_candidates"]
                ):
                    seen.add(identity)
                    choices.append(proposed)
    if best is None:
        return []
    return list(zip(*best))


def split_bubble(selection, origin, members, direction):
    """按气泡物理轮廓执行分格，并沿整泡阅读轴排序。"""
    if len(members) < 2:
        return []
    ox, oy = origin
    x, y, w, h = cv2.boundingRect(selection)
    components = _major_components(
        selection[y : y + h, x : x + w] != 0,
        MIN_BUBBLE_PIXELS,
        PARTITION_RULES["min_area_ratio"],
    )
    if not components or len(components) > PARTITION_RULES["max_blocks"]:
        return []
    base_origin = (ox + x, oy + y)
    supports = []
    for member in members:
        support = np.zeros((h, w), np.uint8)
        points = np.asarray(member["coreBox"], np.int32) - list(base_origin)
        cv2.fillConvexPoly(support, points, 1)
        supports.append(support != 0)

    cells = _contour_partition(components, supports, members)
    if len(cells) < 2:
        return []
    order = layout.line_group_order([lines for _, lines in cells], direction)
    return [
        (base_origin, cells[i][0].astype(np.uint8) * 255, cells[i][1]) for i in order
    ]
