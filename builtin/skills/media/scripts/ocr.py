"""PP-OCRv6-Manga 前后处理。

DB 后处理来自 RapidOCR 3.10.0 `ch_ppocr_det/utils.py`（Apache-2.0），
按需懒加载 `cv2` 与 `pyclipper`。
"""

# 归一化与检测框后处理须与 `image/scripts/ocr.py` 同步。缩放预算、检测阈值和识别输入由各技能按需维护。
import math

import numpy as np

_DETECTION_MEAN_255 = (
    np.array([0.485, 0.456, 0.406], np.float32) * 255
)  # Manga 融合归一化偏移。
_DETECTION_INV_STD_255 = 1.0 / (
    np.array([0.229, 0.224, 0.225], np.float32) * 255
)  # Manga 融合归一化缩放系数。
_DETECTION_MIN_SIZE = 3  # DB 候选短边下限。
_DETECTION_CANDIDATES = 1000  # 单张概率图最多处理的轮廓数。
_RECOGNITION_HEIGHT = 48  # Manga 识别模型固定输入高度。


def _detection_input(image, ratio):
    """按模型步长缩放并执行 ImageNet 原地融合归一化。"""
    import cv2

    height, width = image.shape[:2]
    target_h = max(32, int(round(height * ratio / 32) * 32))
    target_w = max(32, int(round(width * ratio / 32) * 32))
    # 缩图用区域平均抗混叠保留细笔画，放大保持双线性避免 INTER_AREA 退化为最近邻锯齿。
    interp = (
        cv2.INTER_AREA if target_h < height or target_w < width else cv2.INTER_LINEAR
    )
    normalized = cv2.resize(image, (target_w, target_h), interpolation=interp).astype(
        np.float32
    )
    normalized -= _DETECTION_MEAN_255
    normalized *= _DETECTION_INV_STD_255
    return np.ascontiguousarray(normalized.transpose(2, 0, 1)[None])


_MEDIA_SIDE = 640  # 连续视频采样优先吞吐。
# 媒体持续采样使用高阈值限制纹理误检。
_MEDIA_THRESHOLD, _MEDIA_BOX_THRESHOLD, _MEDIA_UNCLIP = 0.3, 0.5, 1.6


def media_detection_input(frame):
    """视频帧长边不超过 640 像素，不放大小画面。"""
    height, width = frame.shape[:2]
    return _detection_input(frame, min(1.0, _MEDIA_SIDE / max(height, width)))


def media_detection_boxes(prediction, height, width):
    """媒体检测使用高阈值，只返回区间分组消费的外扩框。"""
    return [
        record["box"]
        for record in _detection_records(
            prediction,
            height,
            width,
            threshold=_MEDIA_THRESHOLD,
            box_threshold=_MEDIA_BOX_THRESHOLD,
            unclip_ratio=_MEDIA_UNCLIP,
        )
    ]


def _mini_box(contour):
    """最小外接矩形的四点（左上起顺时针）与短边长。"""
    import cv2

    rect = cv2.minAreaRect(contour)
    points = sorted(cv2.boxPoints(rect).tolist(), key=lambda point: point[0])
    left = sorted(points[:2], key=lambda point: point[1])
    right = sorted(points[2:], key=lambda point: point[1])
    return np.array([left[0], right[0], right[1], left[1]], np.float32), min(rect[1])


def _clockwise(points):
    """按 x 分左右两对，各自按 y 排出左上、右上、右下、左下。"""
    ordered = points[np.argsort(points[:, 0], kind="stable")]
    left = ordered[:2][np.argsort(ordered[:2, 1], kind="stable")]
    right = ordered[2:][np.argsort(ordered[2:, 1], kind="stable")]
    return np.array([left[0], right[0], right[1], left[1]], np.float32)


def _sort_boxes(boxes):
    """从上到下、同一行从左到右。左上角 y 相差不足 10 像素视为同一行。"""
    if not boxes:
        return boxes
    by_y = sorted(boxes, key=lambda box: box[0, 1])
    lines = np.concatenate([[0], np.cumsum(np.diff([box[0, 1] for box in by_y]) >= 10)])
    return [by_y[i] for i in np.lexsort(([box[0, 0] for box in by_y], lines))]


def _detection_records(
    prediction, height, width, *, threshold, box_threshold, unclip_ratio
):
    """DB 后处理同时保留文字主体框与外扩框。"""
    import cv2
    import pyclipper

    # 二值化并轻度膨胀连通细碎笔画，提取轮廓候选取前 `_DETECTION_CANDIDATES` 个。
    bitmap = cv2.dilate(
        (prediction > threshold).astype(np.uint8), np.ones((2, 2), np.uint8)
    )
    contours, _ = cv2.findContours(bitmap * 255, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    map_h, map_w = prediction.shape
    records = []  # 过滤并通过外扩检验的检测记录列表。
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
        score = cv2.mean(prediction[y0 : y1 + 1, x0 : x1 + 1], mask)[0]  # 轮廓内平均文本置信度。
        if score < box_threshold:
            continue
        perimeter = cv2.arcLength(points, True)
        if perimeter <= 0:
            continue
        # 按 DB Vatti 公式外扩文字核，还原完整字形外框。
        distance = cv2.contourArea(points) * unclip_ratio / perimeter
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

        def project(source):
            """把检测图坐标投影回来源图，并保持顺时针点序。"""
            box = np.empty_like(source)
            box[:, 0] = np.clip(np.round(source[:, 0] / map_w * width), 0, width - 1)
            box[:, 1] = np.clip(np.round(source[:, 1] / map_h * height), 0, height - 1)
            return _clockwise(box)

        box = project(expanded)  # 外扩后的完整文字框（原图坐标）。
        core_box = project(points)  # 未外扩的紧凑文字核框（原图坐标）。
        edge_w = np.linalg.norm(box[0] - box[1])
        edge_h = np.linalg.norm(box[0] - box[3])
        if int(edge_w) > _DETECTION_MIN_SIZE and int(edge_h) > _DETECTION_MIN_SIZE:
            records.append(dict(box=box, coreBox=core_box, score=float(score)))
    # 按阅读行序重排记录，使下游分组与编号稳定可复现。
    ordered = _sort_boxes([record["box"] for record in records])
    by_box = {record["box"].tobytes(): record for record in records}
    return [by_box[box.tobytes()] for box in ordered]


def recognition_input(image, points, *, vertical_ratio=1.0):
    """按检测四点透视旋正并横置文字行，缩放为 Manga 动态宽度识别输入；退化框返回 None。"""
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
    if height > width * vertical_ratio:  # 竖排文字行逆时针旋转为横向输入。
        crop = cv2.rotate(crop, cv2.ROTATE_90_COUNTERCLOCKWISE)
        height, width = width, height
    target_width = max(16, round(_RECOGNITION_HEIGHT * width / height))
    # 缩图用区域平均抗混叠保留细笔画，放大保持双线性避免 INTER_AREA 退化为最近邻锯齿。
    interp = (
        cv2.INTER_AREA
        if _RECOGNITION_HEIGHT < height or target_width < width
        else cv2.INTER_LINEAR
    )
    resized = cv2.resize(
        crop, (target_width, _RECOGNITION_HEIGHT), interpolation=interp
    ).astype(np.float32)
    return np.ascontiguousarray(((resized / 255 - 0.5) / 0.5).transpose(2, 0, 1)[None])
