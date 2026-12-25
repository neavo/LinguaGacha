"""气泡掩码清理、文字归属判定、递归轮廓分格与文字核距离场切分。"""

import math

import cv2
import fill
import layout
import numpy as np

MIN_BUBBLE_PIXELS = 64  # 扫描阶段保留的最小气泡面积。
MIN_COMPONENT_RATIO = 0.12  # 单泡相减或内缩后剔除断尾碎片的面积占比下限。
TEXT_MARGIN = 2  # 笔画邻域归属扩张像素。
OWNER_MIN_COVERAGE = 0.5  # 气泡至少覆盖一半文字框才取得归属。

# 递归轮廓分格参数：以多腔体排版平衡为准绳，避免过拟合魔术规则，极端单泡由 mergeBubble 兜底。
PARTITION_RULES = {
    "max_blocks": 8,  # 单组连体气泡允许拆分的最大子格数（兼容 6+ 连泡）。
    "min_area_ratio": 0.04,  # 拆分子格最小面积占比，召回大泡附带的小副泡。
    "contour_epsilon": 0.004,  # 轮廓多边形近似精度系数（相对轮廓周长）。
    "minimum_depth": 1.5,  # 轮廓凸缺陷最小绝对深度（像素）。
    "depth_ratio": 0.035,  # 轮廓凸缺陷最小相对深度（相对短边）。
    "max_valleys": 8,  # 参与双凹点局部切缝配对的最深凹点上限。
    "single_valley_min_depth": 8.0,  # 贴边单侧深凹点切缝的最小绝对深度（像素）。
    "single_valley_depth_ratio": 0.12,  # 贴边单侧深凹点切缝的最小相对深度（相对短边）。
    "single_valley_max": 4,  # 参与单侧深凹点内向射线切缝的最深凹点上限。
    "minimum_cut": 2,  # 局部切缝的最小长度（像素）。
    "segment_extend": 2.0,  # 切缝向两端略微外扩的像素数，确保可靠切断轮廓边缘。
    "segment_thickness": 2,  # 局部切缝线宽（像素）。
    "segment_top2_ratio": 0.92,  # 局部切断后前两大连通块占总面积的最低比例。
    "peak_smooth_sigma": 1.5,  # 距离场局部极大值检测前的高斯平滑标准差。
    "peak_min_radius": 10.0,  # 距离场局部峰值的最小内切圆半径（像素）。
    "peak_min_ratio": 0.20,  # 局部峰值相对全局最大内切圆半径的最低比例。
    "peak_window_ratio": 0.35,  # 局部极大值抑制窗口半径相对最大内切圆半径的比例。
    "peak_min_distance_ratio": 0.75,  # 两峰值间最小中心距相对较小峰值半径的比例。
    "max_peaks": 6,  # 参与 Power 二分的最强距离场峰值数量上限。
    "max_candidates": 12,  # 单层递归最多评估的去重二分候选数。
    "maximum_cut_ratio": 0.96,  # 允许切分的最大切口宽度比。
    "strong_neck_cut": 0.75,  # 强物理颈部切口比上限（启用压颈 OCR 框弹性归属）。
    "text_coverage": 0.78,  # 常规文字核落在归属子格内的最低面积占比。
    "straddle_coverage": 0.50,  # 强物理颈部下允许至多一条压颈文字核的最低占比。
    "empty_lobe_saddle": 0.50,  # 裁除无字空副泡的双峰鞍点比上限。
    "empty_lobe_min_peak": 14.0,  # 裁除无字空副泡的最小内切圆半径（过滤气泡尾巴）。
    "empty_lobe_text_coverage": 0.95,  # 裁除空副泡时已有文字核须几乎完全落在有字侧。
    "width_quantiles": (0.05, 0.95),  # 计算切口与主体投影宽度时去除尾刺的分位区间。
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


def _slice_by_segment(mask, mask_u8, area, p, q):
    """沿两点连线略微外扩画局部切缝，按前两大连通块的距离场返回精准二分左侧掩码。"""
    v = q.astype(np.float64) - p.astype(np.float64)
    length = float(np.linalg.norm(v))
    if length < PARTITION_RULES["minimum_cut"]:
        return None
    unit = v / length
    ext = PARTITION_RULES["segment_extend"]
    p_ext = tuple(np.round(p - unit * ext).astype(int).tolist())
    q_ext = tuple(np.round(q + unit * ext).astype(int).tolist())
    sliced = mask_u8.copy()
    cv2.line(sliced, p_ext, q_ext, 0, thickness=PARTITION_RULES["segment_thickness"])
    n, labels, stats, _ = cv2.connectedComponentsWithStats(sliced)
    if n < 3:
        return None
    comp_ids = sorted(range(1, n), key=lambda k: -stats[k, cv2.CC_STAT_AREA])
    top2_area = (
        stats[comp_ids[0], cv2.CC_STAT_AREA] + stats[comp_ids[1], cv2.CC_STAT_AREA]
    )
    if top2_area < area * PARTITION_RULES["segment_top2_ratio"]:
        return None
    d0 = cv2.distanceTransform(
        (labels != comp_ids[0]).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
    )
    d1 = cv2.distanceTransform(
        (labels != comp_ids[1]).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
    )
    return (d0 <= d1) & mask


def _inward_ray_target(mask, p, start_pt, end_pt):
    """沿垂直于凸缺陷弦、指向气泡内部的内向射线追踪至对侧边界，适配贴边截平连体泡。"""
    h, w = mask.shape
    chord = end_pt.astype(np.float64) - start_pt.astype(np.float64)
    chord_len = float(np.linalg.norm(chord))
    if chord_len < 1.0:
        return None
    # 计算垂直于弦且远离弦中点（指向气泡内部）的单位法向。
    mid = (start_pt.astype(np.float64) + end_pt.astype(np.float64)) * 0.5
    normal = np.array([-chord[1], chord[0]], np.float64) / chord_len
    if float(np.dot(normal, p - mid)) < 0:
        normal = -normal
    max_steps = int(math.hypot(w, h)) + 1
    entered = False  # 标记射线是否已进入前景掩码内部。
    last_in = None  # 射线留在掩码内的最后坐标，触及画布边沿时回退返回。
    for step in range(1, max_steps):
        fx = p[0] + normal[0] * step
        fy = p[1] + normal[1] * step
        ix, iy = round(fx), round(fy)
        if not (0 <= ix < w and 0 <= iy < h):
            break
        if mask[iy, ix]:
            entered = True
            last_in = np.array([fx, fy], np.float64)
        elif entered:
            return np.array([fx, fy], np.float64)
    return last_in


def _peak_candidates(mask, distance):
    """用距离场局部极大值与 Power 图生成双峰二分候选，避免固定阈值淹没小副泡或切断单泡脊线。"""
    deepest = float(distance.max())
    min_r = max(
        PARTITION_RULES["peak_min_radius"], deepest * PARTITION_RULES["peak_min_ratio"]
    )
    if deepest < min_r:
        return []
    smoothed = cv2.GaussianBlur(distance, (0, 0), PARTITION_RULES["peak_smooth_sigma"])
    radius = max(3, round(deepest * PARTITION_RULES["peak_window_ratio"]))
    # 矩形核可分离膨胀复杂度与半径无关，避免大半径椭圆核 O(r^2) 拖慢扫描。
    kernel = np.ones((2 * radius + 1, 2 * radius + 1), np.uint8)
    local_max = (smoothed == cv2.dilate(smoothed, kernel)) & mask & (distance >= min_r)
    ys, xs = np.nonzero(local_max)
    if len(ys) < 2:
        return []
    order = np.argsort(-distance[ys, xs], kind="stable")
    peaks = []  # `[(x, y, r), ...]` 按半径降序且满足最小峰距抑制。
    min_dist_ratio = PARTITION_RULES["peak_min_distance_ratio"]
    for idx in order:
        px, py = float(xs[idx]), float(ys[idx])
        pr = float(distance[ys[idx], xs[idx]])
        if any(
            math.hypot(px - qx, py - qy) < min(pr, qr) * min_dist_ratio
            for qx, qy, qr in peaks
        ):
            continue
        peaks.append((px, py, pr))
        if len(peaks) >= PARTITION_RULES["max_peaks"]:
            break
    if len(peaks) < 2:
        return []

    h, w = mask.shape
    yy, xx = np.ogrid[:h, :w]
    power_fields = [(xx - px) ** 2 + (yy - py) ** 2 - pr * pr for px, py, pr in peaks]
    results = []
    # 两两配对生成 Power 平面二分（天然贴合大小悬殊双圆的真实交界颈部）。
    for i in range(len(peaks)):
        for j in range(i + 1, len(peaks)):
            results.append((power_fields[i] <= power_fields[j]) & mask)
    return results


def _contour_valleys(mask):
    """提取轮廓凸缺陷显著凹点列表，按深度降序排列。"""
    h, w = mask.shape
    short = min(h, w)
    contours, _ = cv2.findContours(
        mask.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE
    )
    if not contours:
        return []
    contour = max(contours, key=cv2.contourArea)
    contour = cv2.approxPolyDP(
        contour,
        PARTITION_RULES["contour_epsilon"] * cv2.arcLength(contour, True),
        True,
    )
    hull = cv2.convexHull(contour, returnPoints=False)
    defects = None
    if len(contour) > 3 and len(hull) > 2:
        indices = hull.ravel()
        steps = np.diff(indices, append=indices[0])
        if min(np.count_nonzero(steps < 0), np.count_nonzero(steps > 0)) == 1:
            defects = cv2.convexityDefects(contour, np.sort(hull, axis=0))

    valleys = []  # `[(depth_px, far_pt, start_pt, end_pt), ...]`
    pts = contour.reshape(-1, 2)
    min_depth = max(
        PARTITION_RULES["minimum_depth"], short * PARTITION_RULES["depth_ratio"]
    )
    if defects is not None:
        for start_i, end_i, far_i, depth_fp in defects.reshape(-1, 4):
            depth = depth_fp / 256.0
            if depth >= min_depth:
                valleys.append((depth, pts[far_i], pts[start_i], pts[end_i]))
    valleys.sort(key=lambda x: (-x[0], int(x[1][0]), int(x[1][1])))
    return valleys


def partition_candidates(mask, distance=None):
    """融合双凹点切缝、单侧深凹点内向射线与距离场局部双峰 Power 二分，返回去重后的候选。"""
    mask = mask.astype(bool)
    area = int(np.count_nonzero(mask))
    if not area:
        return []
    first_pixel = int(
        np.flatnonzero(mask)[0]
    )  # 用首个前景像素固定左右侧，消除对称重复。
    short = min(mask.shape)
    if distance is None:
        distance = fill.inner_distance(mask)
    proposals = []  # `(切口得分, 左侧面积, 左侧布尔掩码)` 候选列表。

    def add(part):
        """排除碎片与非连通切分，按相对切口宽度排序。"""
        if part is None:
            return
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

    valleys = _contour_valleys(mask)
    mask_u8 = mask.astype(np.uint8) * 255

    # 路线 A：双侧凹点局部线段切缝（避免无限直线误砍 S/L 形多联气泡）。
    pair_valleys = valleys[: PARTITION_RULES["max_valleys"]]
    for i, (_, p, _, _) in enumerate(pair_valleys):
        for _, q, _, _ in pair_valleys[i + 1 :]:
            add(_slice_by_segment(mask, mask_u8, area, p, q))

    # 路线 B：单侧深凹点内向射线切缝（补齐贴格边截平连体泡盲区）。
    single_thresh = max(
        PARTITION_RULES["single_valley_min_depth"],
        short * PARTITION_RULES["single_valley_depth_ratio"],
    )
    for depth, p, start_pt, end_pt in valleys[: PARTITION_RULES["single_valley_max"]]:
        if depth < single_thresh:
            break
        ray_end = _inward_ray_target(mask, p, start_pt, end_pt)
        if ray_end is not None:
            add(_slice_by_segment(mask, mask_u8, area, p, ray_end))

    # 路线 C：距离场局部极大值 Power 二分（兼容大小悬殊双泡，根除固定阈值脊线伪核）。
    for part in _peak_candidates(mask, distance):
        add(part)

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


def _cut_metrics(left, right, distance):
    """计算切口宽度比、双峰鞍点比与两侧最大内切圆半径。"""
    edge = cv2.dilate(left.astype(np.uint8), np.ones((3, 3), np.uint8))
    interface_mask = (edge != 0) & right
    interface = np.column_stack(np.nonzero(interface_mask))
    if len(interface) < 2:
        return 0.0, 0.0, 0.0, 0.0
    _, _, axes = np.linalg.svd(interface - interface.mean(axis=0), full_matrices=False)
    tangent = axes[0]  # 切口主切向单位向量。

    def width(points):
        """计算点集沿切口主切向去除尾刺后的投影宽度。"""
        return np.ptp(np.quantile(points @ tangent, PARTITION_RULES["width_quantiles"]))

    cut = float(
        width(interface)
        / max(
            1, min(width(np.column_stack(np.nonzero(part))) for part in (left, right))
        )
    )  # 切口投影相对较窄主体投影的宽度比。
    peak_l = float(distance[left].max())
    peak_r = float(distance[right].max())
    saddle = float(distance[interface_mask].max())
    saddle_ratio = saddle / max(
        1.0, min(peak_l, peak_r)
    )  # 颈部鞍点相对较小腔体半径之比。
    return cut, saddle_ratio, peak_l, peak_r


def _assign_binary_groups(left, right, supports, members, *, allow_straddle):
    """按面积覆盖率将 OCR 行分配到左右两侧；返回 `(左组, 右组, 最小覆盖率)` 或 `None`。"""
    left_group, right_group = [], []
    straddle_count = 0
    min_cov = 1.0
    for support, member in zip(supports, members):
        la = int(np.count_nonzero(left & support))
        ra = int(np.count_nonzero(right & support))
        total = la + ra
        if not total:
            return None
        cov = max(la, ra) / total
        min_cov = min(min_cov, cov)
        if cov < PARTITION_RULES["text_coverage"]:
            if (
                not allow_straddle
                or cov < PARTITION_RULES["straddle_coverage"]
                or straddle_count >= 1
            ):
                return None
            straddle_count += 1
        if la >= ra:
            left_group.append((support, member))
        else:
            right_group.append((support, member))
    return left_group, right_group, min_cov


def _split_recursive(part, supports, members, budget):
    """自顶向下递归最优二分：优先拆出真实双侧有字颈部，必要时裁除极窄颈无字空副泡。"""
    if budget <= 1 or not members:
        return [(part, members)]
    distance = fill.inner_distance(part)
    candidates = partition_candidates(part, distance)
    if not candidates:
        return [(part, members)]

    best_split = None  # `(排序键, 左掩码, 左成员, 右掩码, 右成员)`
    best_trim = None  # `(排序键, 保留的有字侧掩码)`，用于裁除极窄颈无字空副泡。

    for left in candidates:
        right = part & ~left
        cut, saddle_ratio, peak_l, peak_r = _cut_metrics(left, right, distance)
        if cut > PARTITION_RULES["maximum_cut_ratio"]:
            continue
        assigned = _assign_binary_groups(
            left,
            right,
            supports,
            members,
            allow_straddle=cut <= PARTITION_RULES["strong_neck_cut"],
        )
        if assigned is None:
            continue
        left_items, right_items, min_cov = assigned

        if left_items and right_items:
            key = (cut, saddle_ratio)
            if best_split is None or key < best_split[0]:
                best_split = (key, left, left_items, right, right_items)
        else:
            # 极窄颈无字空副泡（如 OCR 漏检的 `...` 小圆泡）：独立裁除留原图，禁止并入主泡涂白。
            empty_peak = peak_r if not right_items else peak_l
            keep_mask = left if left_items else right
            if (
                min_cov >= PARTITION_RULES["empty_lobe_text_coverage"]
                and saddle_ratio <= PARTITION_RULES["empty_lobe_saddle"]
                and empty_peak >= PARTITION_RULES["empty_lobe_min_peak"]
            ):
                key = (saddle_ratio, cut)
                if best_trim is None or key < best_trim[0]:
                    best_trim = (key, keep_mask)

    if best_split is not None:
        _, left, left_items, right, right_items = best_split
        left_sup, left_mem = map(list, zip(*left_items))
        right_sup, right_mem = map(list, zip(*right_items))
        # 按两侧文字数量与预算递归展开，保证总数不超过 max_blocks。
        left_parts = _split_recursive(left, left_sup, left_mem, budget - 1)
        remain = budget - len(left_parts)
        right_parts = _split_recursive(right, right_sup, right_mem, max(1, remain))
        return left_parts + right_parts

    if best_trim is not None:
        return _split_recursive(best_trim[1], supports, members, budget)

    return [(part, members)]


def split_bubble(selection, origin, members, direction):
    """按气泡物理轮廓递归分格（含极窄颈空副泡裁除），并沿整泡阅读轴排序。"""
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

    # 独立连通主体先做文字归属，再各自递归细分；有字连通块为空或跨块歧义时回退单泡。
    if len(components) >= 2:
        groups = [[] for _ in components]
        for support, member in zip(supports, members):
            areas = [int(np.count_nonzero(comp & support)) for comp in components]
            total = sum(areas)
            owner = int(np.argmax(areas))
            if not total or areas[owner] < total * PARTITION_RULES["text_coverage"]:
                return []
            groups[owner].append((support, member))
        if not all(groups):
            return []
        cells = []
        budget = PARTITION_RULES["max_blocks"]
        for idx, (comp, items) in enumerate(zip(components, groups)):
            comp_sup, comp_mem = map(list, zip(*items))
            sub_budget = max(1, budget - len(cells) - (len(components) - idx - 1))
            cells.extend(_split_recursive(comp, comp_sup, comp_mem, sub_budget))
    else:
        cells = _split_recursive(
            components[0], supports, members, PARTITION_RULES["max_blocks"]
        )

    # 未分格且未裁除空副泡时返回空列表，由调用方直接复用原掩码与单泡编号。
    if len(cells) == 1 and np.array_equal(cells[0][0], components[0]):
        return []
    order = (
        layout.line_group_order([lines for _, lines in cells], direction)
        if len(cells) > 1
        else [0]
    )
    return [
        (base_origin, cells[i][0].astype(np.uint8) * 255, cells[i][1]) for i in order
    ]
