"""媒体技能文字检测（PP-OCRv6_small_det）与前景门控识别比对（LGOCR-20270102）前后处理。

DB 后处理来自 RapidOCR 3.10.0 `ch_ppocr_det/utils.py`（Apache-2.0），
按需懒加载 `cv2` 与 `pyclipper`。
"""

import math

import numpy as np

# `PP-OCRv6_small_det` 原生接收 BGR 通道图像直接减去以下偏移并缩放，切勿翻转通道顺序。
_DETECTION_MEAN_255 = (
    np.array([0.485, 0.456, 0.406], np.float32) * 255
)  # 检测融合归一化偏移（BGR 顺序）。
_DETECTION_INV_STD_255 = 1.0 / (
    np.array([0.229, 0.224, 0.225], np.float32) * 255
)  # 检测融合归一化缩放系数（BGR 顺序）。
_DETECTION_SIDE = 960  # 视频帧检测长边上限，覆盖 720p/1080p 与动态漫画小号气泡。
_DETECTION_SIDE_STEP = 32  # DB 检测主干的输入宽高对齐步长。
# 对齐 PP-OCRv6_small_det 概率分布，在控制误检的同时保持文字行连通性。
_DETECTION_THRESHOLD = 0.25  # 像素概率二值化阈值。
_DETECTION_BOX_THRESHOLD = 0.45  # 候选轮廓内平均概率下限。
_DETECTION_UNCLIP = 1.5  # DB Vatti 外扩系数。
_DETECTION_MIN_SIZE = 3  # DB 候选短边下限。
_DETECTION_CANDIDATES = 1000  # 单张概率图最多处理的轮廓数。
_DETECTION_LINE_Y_GAP = 10  # 阅读行排序时，左上角 y 相差不足该像素视为同一行。

RECOGNITION_HEIGHT = 48  # LGOCR-20270102 识别模型固定输入高度。
RECOGNITION_MIN_WIDTH = 16  # 识别前处理等比缩放后的最小宽度。
RECOGNITION_STRIDE = 8  # LGOCR-20270102 主干宽度下采样步长（T = W // 8）。
RECOGNITION_DIFF_DIM = 64  # `feat` 输出的列 L2 归一化字形特征维度。
EMPTY_FEATURES = np.empty(
    (0, RECOGNITION_DIFF_DIM), np.float32
)  # 退化框或无前景行的只读空特征占位。
EMPTY_FEATURES.setflags(write=False)

_RECOGNITION_VERTICAL_RATIO = 1.5  # 高宽比超过该值时将竖排文字行逆时针旋转 90°。
_FG_THRESHOLD = 0.3  # 前景门控概率阈值，不大于该值的纯背景列不参与比对。
_COMPARE_BAND = 2  # 带状局部对齐的列偏移半径。
_COMPARE_WINDOW = 3  # 局部最小均值窗口宽度，用于捕获 1–3 字局部变化。
_COMPARE_MIN_LEN_RATIO = 0.65  # 两条前景序列最短/最长列宽比下限。
_COMPARE_MEAN_THRESHOLD = 0.78  # 双向带状余弦均值的同内容判定下限。
_COMPARE_WINDOW_THRESHOLD = 0.65  # 双向局部最小窗口余弦的同内容判定下限。


def detection_input(frame):
    """按检测步长缩放视频帧（长边不超过 960 像素，不放大）并执行 BGR 融合归一化。"""
    import cv2

    height, width = frame.shape[:2]
    ratio = min(1.0, _DETECTION_SIDE / max(height, width))
    target_h = max(
        _DETECTION_SIDE_STEP,
        int(round(height * ratio / _DETECTION_SIDE_STEP) * _DETECTION_SIDE_STEP),
    )
    target_w = max(
        _DETECTION_SIDE_STEP,
        int(round(width * ratio / _DETECTION_SIDE_STEP) * _DETECTION_SIDE_STEP),
    )
    # 缩图用区域平均抗混叠保留细笔画，放大保持双线性避免 INTER_AREA 退化为最近邻锯齿。
    interp = (
        cv2.INTER_AREA if target_h < height or target_w < width else cv2.INTER_LINEAR
    )
    normalized = cv2.resize(frame, (target_w, target_h), interpolation=interp).astype(
        np.float32
    )
    normalized -= _DETECTION_MEAN_255
    normalized *= _DETECTION_INV_STD_255
    return np.ascontiguousarray(normalized.transpose(2, 0, 1)[None])


def _clockwise(points):
    """按 x 分左右两对，各自按 y 排出左上、右上、右下、左下。"""
    ordered = points[np.argsort(points[:, 0], kind="stable")]
    left = ordered[:2][np.argsort(ordered[:2, 1], kind="stable")]
    right = ordered[2:][np.argsort(ordered[2:, 1], kind="stable")]
    return np.array([left[0], right[0], right[1], left[1]], np.float32)


def _mini_box(contour):
    """最小外接矩形的四点（左上起顺时针）与短边长。"""
    import cv2

    rect = cv2.minAreaRect(contour)
    return _clockwise(cv2.boxPoints(rect)), min(rect[1])


def _sort_boxes(boxes):
    """从上到下、同一行从左到右；左上角 y 间距小于 `_DETECTION_LINE_Y_GAP` 视为同一行。"""
    if not boxes:
        return boxes
    by_y = sorted(boxes, key=lambda box: box[0, 1])
    lines = np.concatenate(
        [[0], np.cumsum(np.diff([box[0, 1] for box in by_y]) >= _DETECTION_LINE_Y_GAP)]
    )
    return [by_y[i] for i in np.lexsort(([box[0, 0] for box in by_y], lines))]


def detection_boxes(prediction, height, width):
    """DB 后处理提取过滤并通过外扩检验的文字框，按阅读行序返回。"""
    import cv2
    import pyclipper

    # 二值化并轻度膨胀连通细碎笔画，提取轮廓候选取前 `_DETECTION_CANDIDATES` 个。
    bitmap = cv2.dilate(
        (prediction > _DETECTION_THRESHOLD).astype(np.uint8), np.ones((2, 2), np.uint8)
    )
    contours, _ = cv2.findContours(bitmap * 255, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    map_h, map_w = prediction.shape
    boxes = []  # 过滤并通过外扩检验的外扩文字框列表。
    for contour in contours[:_DETECTION_CANDIDATES]:
        points, side = _mini_box(contour)
        if side < _DETECTION_MIN_SIZE:
            continue
        x0, x1 = np.clip(
            [math.floor(points[:, 0].min()), math.ceil(points[:, 0].max())],
            0,
            map_w - 1,
        )
        y0, y1 = np.clip(
            [math.floor(points[:, 1].min()), math.ceil(points[:, 1].max())],
            0,
            map_h - 1,
        )
        mask = np.zeros((y1 - y0 + 1, x1 - x0 + 1), np.uint8)
        cv2.fillPoly(mask, (points - [x0, y0]).reshape(1, -1, 2).astype(np.int32), 1)
        score = cv2.mean(prediction[y0 : y1 + 1, x0 : x1 + 1], mask)[0]  # 轮廓内均值。
        if score < _DETECTION_BOX_THRESHOLD:
            continue
        perimeter = cv2.arcLength(points, True)
        if perimeter <= 0:
            continue
        # 按 DB Vatti 公式外扩文字核，还原完整字形外框。
        distance = cv2.contourArea(points) * _DETECTION_UNCLIP / perimeter
        offset = pyclipper.PyclipperOffset()
        offset.AddPath(points.tolist(), pyclipper.JT_ROUND, pyclipper.ET_CLOSEDPOLYGON)
        executed = offset.Execute(distance)
        if not executed:
            continue
        largest = max(
            executed, key=lambda path: cv2.contourArea(np.array(path, np.float32))
        )
        expanded, side = _mini_box(np.array(largest, np.float32).reshape(-1, 1, 2))
        if side < _DETECTION_MIN_SIZE + 2:
            continue

        box = np.empty_like(expanded)
        box[:, 0] = np.clip(np.round(expanded[:, 0] / map_w * width), 0, width - 1)
        box[:, 1] = np.clip(np.round(expanded[:, 1] / map_h * height), 0, height - 1)
        box = _clockwise(box)  # 投影回来源图坐标并保持左上起顺时针点序。
        edge_w = np.linalg.norm(box[0] - box[1])
        edge_h = np.linalg.norm(box[0] - box[3])
        if int(edge_w) > _DETECTION_MIN_SIZE and int(edge_h) > _DETECTION_MIN_SIZE:
            boxes.append(box)
    # 按阅读行序重排文字框，使下游分组与编号稳定可复现。
    return _sort_boxes(boxes)


def recognition_input(image, points):
    """按检测四点透视旋正并横置文字行，返回 `(3, 48, W)` BGR 归一化数组；退化框返回 None。"""
    import cv2

    quad = np.asarray(points, np.float32)  # 检测四边形四顶点（左上起顺时针）。
    width = round(
        max(
            float(np.linalg.norm(quad[0] - quad[1])),
            float(np.linalg.norm(quad[2] - quad[3])),
        )
    )
    height = round(
        max(
            float(np.linalg.norm(quad[0] - quad[3])),
            float(np.linalg.norm(quad[1] - quad[2])),
        )
    )
    if width < 2 or height < 2:
        return None  # 边长不足 2px 时目标角点重合，透视变换矩阵奇异。
    target = np.float32(
        [[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]]
    )  # 映射到精确像素中心，避免右/下 1px 切边。
    transform = cv2.getPerspectiveTransform(quad, target)
    crop = cv2.warpPerspective(
        image,
        transform,
        (width, height),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )
    if height > width * _RECOGNITION_VERTICAL_RATIO:  # 竖排文字行逆时针旋转为横向输入。
        crop = cv2.rotate(crop, cv2.ROTATE_90_COUNTERCLOCKWISE)
        height, width = width, height
    target_width = max(
        RECOGNITION_MIN_WIDTH, round(RECOGNITION_HEIGHT * width / height)
    )
    # 缩图用区域平均抗混叠保留细笔画，放大保持双线性避免 INTER_AREA 退化为最近邻锯齿。
    interp = (
        cv2.INTER_AREA
        if RECOGNITION_HEIGHT < height or target_width < width
        else cv2.INTER_LINEAR
    )
    resized = cv2.resize(
        crop, (target_width, RECOGNITION_HEIGHT), interpolation=interp
    ).astype(np.float32)
    return np.ascontiguousarray(((resized / 255.0 - 0.5) / 0.5).transpose(2, 0, 1))


def trim_foreground(feat, fg):
    """按前景概率裁剪首尾纯背景列，返回独立的连续特征副本。"""
    active = np.flatnonzero(fg > _FG_THRESHOLD)  # 仅保留超过阈值的有效文字前景列索引。
    if active.size == 0:
        return EMPTY_FEATURES  # 共享只读空占位，避免轨迹钉住整批输出缓存。
    return feat[active[0] : active[-1] + 1].copy()  # 独立副本，脱离整批缓存。


def _directed_local_sim(u, v):
    """按比例带状局部对齐计算单向相似度，返回 `(mean_sim, min_window_sim)`。"""
    tu, tv = len(u), len(v)
    sim_mat = u @ v.T  # 输入特征已按列 L2 归一化，内积即余弦相似度。
    scale = (tv - 1) / max(1, tu - 1)  # 兼容单列退化（tu == 1 时避免除零）。
    best = np.empty(tu, dtype=np.float32)  # 每列在带状窗口内的最大匹配余弦相似度。
    for i in range(tu):
        center = round(i * scale)
        best[i] = sim_mat[
            i, max(0, center - _COMPARE_BAND) : min(tv, center + _COMPARE_BAND + 1)
        ].max()

    # 滑动局部均值窗口捕获 1–3 字局部突变；短于窗口时自动退化为全长/单列均值。
    w = min(_COMPARE_WINDOW, tu)
    csum = np.concatenate(([0.0], np.cumsum(best, dtype=np.float64)))
    min_win = float(((csum[w:] - csum[:-w]) / w).min())
    return float(best.mean()), min_win


def same_line(a, b):
    """双向比对两条已裁剪前景特征序列 `(T_fg, 64)`，判定是否为同一行文字。"""
    if len(a) == 0 or len(b) == 0:  # 任一行无有效文字前景，直接判异。
        return False
    if (
        min(len(a), len(b)) / max(len(a), len(b)) < _COMPARE_MIN_LEN_RATIO
    ):  # 前景列宽差异过大，直接拦截。
        return False
    # 双向对称带状对齐：全局均值看整体一致性，局部最小窗口捕获单字/双字突变。
    m1, w1 = _directed_local_sim(a, b)
    m2, w2 = _directed_local_sim(b, a)
    mean_sim = 0.5 * (m1 + m2)
    min_win = min(w1, w2)
    return mean_sim >= _COMPARE_MEAN_THRESHOLD and min_win >= _COMPARE_WINDOW_THRESHOLD
