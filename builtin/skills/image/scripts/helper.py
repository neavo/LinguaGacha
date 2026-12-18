"""区域检测、自动消字、文字分区与离线归档。推理在同进程 `ort_runtime` 中执行。"""

import base64
import hashlib
import json
import math
import os
import re
import shutil
import sys
import traceback
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from itertools import groupby
from pathlib import Path
from typing import TYPE_CHECKING

import cv2
import numpy as np

# 隔离模式不含脚本目录，从技能目录导入同包模块。
sys.path.insert(0, str(Path(__file__).resolve().parent))
import codec
import fill
import ocr
import repair

if TYPE_CHECKING:
    from ort_runtime import VisionRuntime

cv2.setNumThreads(1)  # 页间由线程池并发，关闭 OpenCV 内部多线程避免线程超订。
IMAGE_SIZE, MODEL_STRIDE = 1600, 32  # 气泡分割模型输入长边与步长对齐值。
CONF, IOU, MAX_DET, MAX_NMS = (
    0.25,
    0.7,
    300,
    30000,
)  # 气泡检测置信度、NMS 交并比与候选上限。
UNFRAMED_PADDING_RATIO = 0.5  # 无框文字选区相对短边的外扩比例。
INSPECT_PREVIEW_EDGE = 1600  # inspect_bubble_group 与 inspect_page 的默认预览长边像素。
TEXT_MARGIN = 2  # 笔画邻域归属扩张像素。
QA_WEBP_QUALITY = (
    75  # 与看图宿主默认 WebP 质量保持一致，QA 图送入 emitImage 时免二次压缩。
)
QA_CHECKER_SIZE = 16  # 透明图预览棋盘格单格边长（像素）。
INSPECT_NORM_SCALE = 1000  # 刻度定位参考图与手工多边形共用的归一化坐标上限。
INSPECT_GRID_MAJOR = 100  # 刻度参考图主网格间距（归一化单位）。
INSPECT_GRID_MINOR = 50  # 刻度参考图辅助网格间距（归一化单位）。
STROKE_CLOSE_RADIUS = 1  # 只闭合纯色底笔画内的像素级缺口，保留字间空隙。
BUBBLE_OVERMASK_RATIO = 0.85  # 笔画占比过高时，模型可能误选了泡底或光晕。
EDIT_RING_RADIUS = 6  # 采样无框笔画或手工选区外环背景的半径（像素）。
_MASK_PNG_PARAMS = (
    cv2.IMWRITE_PNG_COMPRESSION,
    1,
)  # 纯内部二值掩码优先写盘速度，仍为无损 PNG。
_INFERENCE_PAGE_WORKERS = (
    4  # 扫描与准备阶段的页间并发上限，兼顾重叠收益与高分图峰值内存。
)


def load_source_image(path, *, orientation=None):
    """解码静态光栅原图并按方向旋正，返回 `(BGR 或 BGRA, orientation)`。

    - 拒绝多帧动图和超像素预算原图。
    - 仅当图像实际包含 `alpha < 255` 的像素时返回 4 通道 BGRA；全不透明原图一律返回 3 通道 BGR。
    - 传入 `orientation` 时按清单记录的既有方向旋正，保证扫描、准备与出图坐标一致。
    """
    expected = codec.SOURCE_FORMATS.get(Path(path).suffix.lower())
    if expected is None:
        raise ValueError(f"Unsupported image source format: {path}")
    rgba, meta = codec.decode_image_with_meta(
        path, orientation=orientation, expected_format=expected, reject_animated=True
    )
    if np.all(rgba[:, :, 3] == 255):
        return cv2.cvtColor(rgba[:, :, :3], cv2.COLOR_RGB2BGR), meta["orientation"]
    return cv2.cvtColor(rgba, cv2.COLOR_RGBA2BGRA), meta["orientation"]


def _matte(image, background):
    """将 4 通道直通 BGRA 合成到指定灰度衬底（标量或二维数组），返回 3 通道 BGR。"""
    alpha = image[:, :, 3].astype(np.uint16)
    result = np.empty_like(image[:, :, :3])
    for channel in range(3):
        result[:, :, channel] = (
            image[:, :, channel] * alpha + background * (255 - alpha) + 127
        ) // 255
    return result


def _inference_view(image):
    """返回 3 通道 BGR 推理视图及 4 通道原图使用的反差灰度衬底（3 通道为 `None`）。"""
    if image.shape[2] == 3:
        return image, None
    visible = image[:, :, 3] > fill.TRANSPARENT_ALPHA_MAX
    pixels = image[:, :, :3][visible]
    light = len(pixels) and fill.median_luma(pixels) >= 128
    matte_bg = (
        20 if light else 240
    )  # 亮字配深灰、暗字配浅灰，提升模型分割与修复对比度。
    return _matte(image, matte_bg), matte_bg


def save(file, image, extension=".png", parameters=()):
    """编码成功后写出磁盘并返回解析路径。"""
    ok, data = cv2.imencode(extension, image, parameters)
    if not ok:
        raise ValueError(f"Image encoding failed: {extension}")
    output = Path(file)
    output.parent.mkdir(parents=True, exist_ok=True)
    data.tofile(str(output))
    return str(output.resolve())


def model_input(image):
    """按 Ultralytics letterbox 放大与补边，空间尺寸对齐模型步长。"""
    h, w = image.shape[:2]
    gain = IMAGE_SIZE / max(h, w)
    rh, rw = round(h * gain), round(w * gain)
    ph, pw = (IMAGE_SIZE - rh) % MODEL_STRIDE, (IMAGE_SIZE - rw) % MODEL_STRIDE
    resized = cv2.resize(image, (rw, rh), interpolation=cv2.INTER_LINEAR)
    padded = cv2.copyMakeBorder(
        resized,
        round(ph / 2 - 0.1),
        round(ph / 2 + 0.1),
        round(pw / 2 - 0.1),
        round(pw / 2 + 0.1),
        cv2.BORDER_CONSTANT,
        value=(114, 114, 114),
    )
    return (
        np.ascontiguousarray(
            padded[:, :, ::-1].transpose(2, 0, 1)[None], dtype=np.float32
        )
        / 255
    )


def postprocess(raw, proto, shape, input_shape):
    """复现 Ultralytics retina_masks：先恢复 logits，再裁框及二值化，逐实例释放整页数组。"""
    ih, iw = input_shape
    # Worker 已校验原生输出的布局与有限值，通道只传连续 float32。
    pred = raw[0].T
    scores = pred[:, 4]
    candidates = np.flatnonzero(scores > CONF)
    candidates = candidates[np.argsort(-scores[candidates], kind="stable")][:MAX_NMS]
    boxes = np.concatenate(
        (pred[:, :2] - pred[:, 2:4] / 2, pred[:, :2] + pred[:, 2:4] / 2), 1
    )
    area = (boxes[:, 2:] - boxes[:, :2]).prod(1)
    kept = []
    while len(candidates) and len(kept) < MAX_DET:
        i, candidates = candidates[0], candidates[1:]
        kept.append(i)
        inter = np.maximum(
            0,
            np.minimum(boxes[i, 2:], boxes[candidates, 2:])
            - np.maximum(boxes[i, :2], boxes[candidates, :2]),
        ).prod(1)
        overlap = inter / (area[i] + area[candidates] - inter + 1e-7)
        candidates = candidates[overlap <= IOU]
    h, w = shape
    gain = min(ih / h, iw / w)
    pad = np.array(
        [round((iw - w * gain) / 2 - 0.1), round((ih - h * gain) / 2 - 0.1)] * 2
    )
    scaled = (boxes[kept] - pad) / gain
    scaled[:, [0, 2]] = scaled[:, [0, 2]].clip(0, w)
    scaled[:, [1, 3]] = scaled[:, [1, 3]].clip(0, h)
    _, mh, mw = proto[0].shape
    mg = min(mh / h, mw / w)
    pad_w, pad_h = (mw - w * mg) / 2, (mh - h * mg) / 2
    top, left = round(pad_h - 0.1), round(pad_w - 0.1)
    bottom, right = mh - round(pad_h + 0.1), mw - round(pad_w + 0.1)
    for i, box in zip(kept, scaled):
        logits = (pred[i, 5:] @ proto[0].reshape(32, -1)).reshape(mh, mw)
        mask = (
            cv2.resize(
                logits[top:bottom, left:right], (w, h), interpolation=cv2.INTER_LINEAR
            )
            > 0
        )
        # 固定参考为 CPU retina_masks。该实现少于 50 个实例时用四舍五入后的框裁剪。
        if len(kept) < 50:
            x0, y0, x1, y1 = np.round(box).astype(int)
            mask[:y0] = False
            mask[y1:] = False
            mask[:, :x0] = False
            mask[:, x1:] = False
        else:
            yy, xx = np.ogrid[:h, :w]
            mask &= (xx >= box[0]) & (xx < box[2]) & (yy >= box[1]) & (yy < box[3])
        yield (
            {"box": box.tolist(), "score": float(scores[i])},
            mask.astype(np.uint8) * 255,
        )


def read_binary_mask(file, shape):
    """解码并校验程序生成的二值 PNG 掩码。"""
    encoded = np.fromfile(str(file), dtype=np.uint8)
    mask = cv2.imdecode(encoded, cv2.IMREAD_UNCHANGED)
    if mask is None or mask.dtype != np.uint8 or mask.shape != shape:
        raise ValueError("Invalid binary selection dimensions")
    if not np.all((mask == 0) | (mask == 255)):
        raise ValueError("Image mask must be binary")
    return mask


def read_layout_area(file, shape):
    """排版区必须有可用面积，消字覆盖掩码则允许为空。"""
    mask = read_binary_mask(file, shape)
    if not np.any(mask):
        raise ValueError("Layout area must be nonempty")
    return mask


VERTICAL_RATIO = 1.5  # 高度明显大于宽度才按竖排计票。


def _box_size(box):
    """按边的倾角区分横纵，避免倾斜长行的外接框虚增字高。"""
    points = np.asarray(box, np.float32)
    a, b = points[1] - points[0], points[3] - points[0]
    if abs(a[0]) < abs(a[1]):
        a, b = b, a
    return float(np.linalg.norm(a)), float(np.linalg.norm(b))


def _core_edges(points):
    """取文字核两组对边的平均向量，减小顶点取整对倾角的影响。"""
    return (
        ((points[1] - points[0]) + (points[2] - points[3])) * 0.5,
        ((points[3] - points[0]) + (points[2] - points[1])) * 0.5,
    )


def _overlap_ratio(a0, a1, b0, b1):
    """以较短区间为基准，允许长行与短行归入同一段。"""
    overlap = min(a1, b1) - max(a0, b0)
    return max(0.0, overlap) / max(1.0, min(a1 - a0, b1 - b0))


ANGLE_MIN_ASPECT = 2.0  # 参与估角的最小长宽比，过滤单字与近正方形短框噪声。
ANGLE_MIN_LONG = 20.0  # 参与估角的最小长边像素。
ANGLE_AUTO_MAX = 45.0  # 自动估角上限，与 `_box_size` 的横竖分界一致。
ANGLE_DEADZONE = 7.5  # 小于该倾角归零，避免扫图与手写微斜扰动普通正立气泡。
ANGLE_MAX_WMAD = 5.0  # 多行加权平均绝对偏差上限，拦截 3D 透视发散与弧形艺术字。
ANGLE_ALIGN_TOLERANCE = 8.0  # 判定与共识角一致的单行最大偏差。
ANGLE_ALIGN_RATIO = 0.75  # 与共识角同号且一致的有效行长最低占比。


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

    width, height = _box_size(box)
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


def _rotate_bounds(points, rad):
    """将文字核投影到旋正坐标系，返回左右和上下边界。"""
    x, y = points.T
    if rad:
        c, s = math.cos(rad), math.sin(rad)
        x, y = c * x - s * y, s * x + c * y
    return float(x.min()), float(y.min()), float(x.max()), float(y.max())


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
    """用并查集合并相邻文字，保留各组首次出现的顺序。"""
    if len(records) < 2:
        return [records] if records else []
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    lines = [_measure_line(gray, record) for record in records]
    parent = list(range(len(records)))

    def find(index):
        """沿父节点回溯并压缩路径。"""
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    for left, line in enumerate(lines):
        for right in range(left + 1, len(lines)):
            a, b = find(left), find(right)
            if a != b and _adjacent_text(line, lines[right], gray):
                parent[b] = a
    groups = {}
    for index, record in enumerate(records):
        groups.setdefault(find(index), []).append(record)
    return list(groups.values())


def text_direction(records):
    """横竖排票数相同时沿用漫画竖排顺序。"""
    vertical = 0
    for record in records:
        width, height = _box_size(record["box"])
        vertical += height > width * VERTICAL_RATIO
    return "vertical-rl" if vertical * 2 >= len(records) else "horizontal-tb"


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


def _text_layout(lines):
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


def owner_for_text(record, occupied):
    """气泡至少覆盖一半文字框才取得归属，避免误收邻近的无框字。"""
    points = np.asarray(record["box"], np.int32)
    h, w = occupied.shape
    x0 = max(0, int(points[:, 0].min()))
    y0 = max(0, int(points[:, 1].min()))
    x1 = min(w, int(points[:, 0].max()) + 1)
    y1 = min(h, int(points[:, 1].max()) + 1)
    if x0 >= x1 or y0 >= y1:
        return None
    support = np.zeros((y1 - y0, x1 - x0), np.uint8)
    cv2.fillConvexPoly(support, points - [x0, y0], 255)
    pixels = np.count_nonzero(support)
    if not pixels:
        return None
    ids, counts = np.unique(occupied[y0:y1, x0:x1][support > 0], return_counts=True)
    ranked = [(int(count), int(owner)) for owner, count in zip(ids, counts) if owner]
    if not ranked:
        return None
    count, owner = max(ranked)
    return owner if count >= pixels * 0.5 else None


def _layout_fields(region):
    """扫描、封包和绘字共用原稿版式，试排字号由写回任务单独决定。"""
    return {
        key: region[key] for key in ("direction", "angle", "align") if key in region
    }


def _text_candidate(region_id, group, kind, lines):
    """扫描和纠错共用区域原文与 OCR 框的组织方式。"""
    layout = _text_layout(lines)
    return {
        "regionId": region_id,
        "group": group,
        "kind": kind,
        **layout,
        "message": join_text_fragments(line["text"] for line in lines),
        "lines": [
            {
                "textBoxId": line["textBoxId"],
                "box": np.asarray(line["box"], np.int32).tolist(),
                "coreBox": np.asarray(line["coreBox"], np.int32).tolist(),
                "text": line["text"],
            }
            for line in lines
        ],
    }


def _keep_major_mask(mask, *, min_pixels=64):
    """过滤硬相减残留的碎片毛刺，仅保留有效主体连通分量。"""
    total = int(np.count_nonzero(mask))
    if total < min_pixels:
        return np.zeros_like(mask, dtype=np.uint8)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(
        (mask > 0).astype(np.uint8)
    )
    threshold = max(min_pixels, total * PARTITION_RULES["min_area_ratio"])
    keep = np.zeros(count, bool)
    for index in range(1, count):
        if stats[index, cv2.CC_STAT_AREA] >= threshold:
            keep[index] = True
    return np.where(keep[labels], 255, 0).astype(np.uint8)


def _keep_text_components(mask, own_core):
    """气泡避让非己方文字核后，仅保留包含己方文字的连通分量以清除断尾孤岛。"""
    count, labels = cv2.connectedComponents((mask > 0).astype(np.uint8))
    if count <= 2:
        return mask
    keep = np.zeros(count, bool)
    keep[labels[(mask > 0) & (own_core > 0)]] = True
    keep[0] = False
    if not np.any(keep):
        return mask
    return np.where(keep[labels], 255, 0).astype(np.uint8)


def scan_page(spec, root, runtime):
    """先识别和分格。区域编号在选字前确定。"""
    page_id = spec["pageId"]
    image, orientation = load_source_image(root / spec["original"])
    image, _ = _inference_view(image)
    height, width = image.shape[:2]
    # 同页并发提交气泡分割与文字检测，让主通道推理与本页 CPU 后处理无缝重叠。
    tensor = model_input(image)
    bubble_future = runtime.submit("bubble", tensor)
    det_future = runtime.submit("detection", ocr.image_detection_input(image))
    raw, proto = bubble_future.result()

    # 先在原始气泡掩码上归一化并剥离嵌套相减产生的碎片，再仅沿气泡外边界统一内缩，
    # 使相邻/嵌套气泡的共享切口零缝隙，避免出现无法擦除的夹缝死角。
    raw_occupied = np.zeros((height, width), np.uint16)
    raw_bubbles = {}  # owner -> (内缩半径, 原始外接框)，限定局部切片避免每气泡整页扫描。
    for owner, (_, raw_mask) in enumerate(
        postprocess(raw, proto, (height, width), tensor.shape[2:]), 1
    ):
        filled = fill.fill_holes(raw_mask)
        bx, by, bw, bh = cv2.boundingRect(filled)
        if not bw or not bh:
            continue
        roi = np.s_[by : by + bh, bx : bx + bw]
        remain = np.where(raw_occupied[roi] == 0, filled[roi], 0)
        cleaned = _keep_major_mask(remain)
        if np.any(cleaned):
            raw_occupied[roi][cleaned > 0] = owner
            raw_bubbles[owner] = (fill.inset_radius(bw, bh), (bx, by, bw, bh))

    occupied = np.zeros((height, width), np.uint16)
    bubble_masks = {}
    if raw_bubbles:
        outer_dist = cv2.distanceTransform(
            np.pad((raw_occupied > 0).astype(np.uint8), 1),
            cv2.DIST_L2,
            cv2.DIST_MASK_PRECISE,
        )[1:-1, 1:-1]
        for owner, (inset, (rx, ry, rw, rh)) in raw_bubbles.items():
            roi = np.s_[ry : ry + rh, rx : rx + rw]
            inner = _keep_major_mask(
                ((raw_occupied[roi] == owner) & (outer_dist[roi] > inset)).astype(
                    np.uint8
                )
                * 255
            )
            if np.any(inner):
                occupied[roi][inner > 0] = owner
                ix, iy, iw, ih = cv2.boundingRect(inner)
                bubble_masks[owner] = (
                    rx + ix,
                    ry + iy,
                    iw,
                    ih,
                    inner[iy : iy + ih, ix : ix + iw],
                )

    # 同页所有 OCR 候选框一次性异步入队，打满独立 CPU 识别通道流水线。
    probability = det_future.result()[0, 0]
    pending_ocr = []
    for record in ocr.image_detection_records(probability, height, width):
        rec_tensor = ocr.recognition_input(image, record["box"])
        if rec_tensor is None:
            continue
        pending_ocr.append((record, runtime.submit("recognition", rec_tensor)))
    recognized = []
    for record, future in pending_ocr:
        text = future.result()
        if not text:
            continue
        recognized.append(
            {
                **record,
                "text": text,
                "owner": owner_for_text(record, occupied),
            }
        )
    for index, record in enumerate(recognized, 1):
        record["textBoxId"] = f"t{index:04d}"

    # 真实文字核优先于别家气泡的无字溢出区：各气泡在局部切片内挖空非己方 OCR 框。
    all_ocr_owner = np.zeros((height, width), np.int32)
    by_owner = {}
    for idx, record in enumerate(recognized, 1):
        cv2.fillConvexPoly(all_ocr_owner, np.asarray(record["box"], np.int32), idx)
        owner = record["owner"]
        if owner is not None:
            by_owner.setdefault(owner, []).append((idx, record))

    groups = []
    for owner, (bx, by, bw, bh, sub_bubble) in bubble_masks.items():
        owned = by_owner.get(owner)
        if not owned:
            continue
        members = [record for _, record in owned]
        own_lookup = np.zeros(len(recognized) + 1, bool)
        own_lookup[0] = True  # 0 表示无 OCR 覆盖，不属于非己方框。
        for idx, _ in owned:
            own_lookup[idx] = True
        own_core = _box_mask(
            (bh, bw),
            [np.asarray(record["coreBox"], np.int32) - [bx, by] for record in members],
        )
        foreign_mask = ~own_lookup[all_ocr_owner[by : by + bh, bx : bx + bw]]
        cleaned_bubble = sub_bubble.copy()
        cleaned_bubble[foreign_mask & (own_core == 0)] = 0
        cleaned_bubble = _keep_text_components(cleaned_bubble, own_core)
        if np.any(cleaned_bubble):
            groups.append(("bubble", members, (bx, by), cleaned_bubble))
    outside = [record for record in recognized if record["owner"] is None]
    for members in group_unframed(outside, image):
        sizes = [min(_box_size(record["coreBox"])) for record in members]
        padding = max(4, round(float(np.median(sizes)) * UNFRAMED_PADDING_RATIO))
        boxes = [np.asarray(record["box"], np.int32) for record in members]
        xs = np.concatenate([pts[:, 0] for pts in boxes])
        ys = np.concatenate([pts[:, 1] for pts in boxes])
        x0 = max(0, int(xs.min()) - padding)
        y0 = max(0, int(ys.min()) - padding)
        x1 = min(width, int(xs.max()) + 1 + padding)
        y1 = min(height, int(ys.max()) + 1 + padding)
        sub = np.zeros((y1 - y0, x1 - x0), np.uint8)
        for pts in boxes:
            cv2.fillConvexPoly(sub, pts - [x0, y0], 255)
        # 欧氏距离场替代大半径椭圆核膨胀，与圆形外扩等价且耗时与半径无关。
        dist = cv2.distanceTransform(
            (sub == 0).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        dilated = (dist <= padding + 0.5).astype(np.uint8) * 255
        groups.append(("unframed", members, (x0, y0), dilated))
    detected_order = {id(record): index for index, record in enumerate(recognized)}
    groups.sort(
        key=lambda group: min(detected_order[id(record)] for record in group[1])
    )

    candidates = []
    for index, (kind, members, origin, selection) in enumerate(groups, 1):
        group_id = f"r{index:04d}"
        direction = text_direction(members)
        parts = (
            split_bubble(selection, origin, members, direction)
            if kind == "bubble"
            else []
        )
        for child, ((ox, oy), area, lines) in enumerate(
            parts or [(origin, selection, members)], 1
        ):
            rid = f"{group_id}-{child}" if parts else group_id
            candidate = _text_candidate(rid, group_id, kind, lines)
            x, y, w, h = cv2.boundingRect(area)
            save(
                root / "areas" / page_id / f"{rid}.png",
                area[y : y + h, x : x + w],
                parameters=_MASK_PNG_PARAMS,
            )
            candidates.append({**candidate, "area": [ox + x, oy + y, w, h]})
    page = dict(
        spec, width=width, height=height, orientation=orientation, candidates=candidates
    )
    return page, {
        "pageId": page_id,
        "relativePath": page["relativePath"],
        "records": [
            {key: candidate[key] for key in ("regionId", "group", "kind", "message")}
            for candidate in candidates
        ],
    }


def scan(args, runtime):
    """整批共享 OCR 与气泡分割会话，按页并行重叠 CPU 后处理与模型推理。"""
    root = Path(args["output"])
    results = _run_pages(
        args["pages"],
        lambda page: scan_page(page, root, runtime),
        max_workers=_INFERENCE_PAGE_WORKERS,
    )
    # 扫描结束释放检测与气泡会话，避免与后续 prepare 阶段的 LaMa 共占显存。
    runtime.finish_scan()
    (root / "scan.json").write_text(
        json.dumps([page for page, _ in results], ensure_ascii=False), encoding="utf-8"
    )
    return {
        "pages": [diagnostics for _, diagnostics in results],
    }


def _box_mask(shape, boxes):
    """将 OCR 四边形画入同一个掩码。"""
    mask = np.zeros(shape, np.uint8)
    for box in boxes:
        cv2.fillConvexPoly(mask, np.asarray(box, np.int32), 255)
    return mask


def _layout_area_path(root, page_id, region_id):
    """定位 `.image` 包约定的掩码成员。"""
    return root / "layout-areas" / page_id / f"{region_id}.png"


def _read_packaged_area(root, page_id, region):
    """按包内坐标恢复裁剪后的可写掩码。"""
    _, _, w, h = region["box"]
    return read_layout_area(
        _layout_area_path(root, page_id, region["regionId"]), (h, w)
    )


def _save_patch(
    root, page_id, region_id, original, repaired, mask, origin, *, omit_unchanged
):
    """独立保存覆盖掩码和目标像素，清单记录原图坐标。"""
    changed = (mask > 0) & np.any(original != repaired, axis=2)
    x, y, w, h = cv2.boundingRect(changed.astype(np.uint8))
    if not w:
        if omit_unchanged:
            return None  # LaMa 未改变笔画时，成图保留原文。
        x, y, _, _ = cv2.boundingRect(mask)
        w, h = 1, 1
    crop = np.s_[y : y + h, x : x + w]
    covered = changed[crop]
    pixels = repaired[crop]
    pixels = (
        cv2.cvtColor(pixels, cv2.COLOR_BGR2BGRA)
        if pixels.shape[2] == 3
        else pixels.copy()
    )
    pixels[~covered] = 0
    member = f"patches/{page_id}/{region_id}.png"
    mask_member = f"patch-masks/{page_id}/{region_id}.png"
    save(root / member, pixels)
    save(
        root / mask_member,
        covered.astype(np.uint8) * 255,
        parameters=_MASK_PNG_PARAMS,
    )
    left, top = origin
    return {"path": member, "mask": mask_member, "box": [left + x, top + y, w, h]}


def _read_candidate_mask(root, page_id, candidate):
    """读取扫描保存的裁切掩码，重分格直接使用内存掩码。"""
    if "mask" in candidate:
        return candidate["mask"]
    _, _, w, h = candidate["area"]
    return read_layout_area(
        root / "areas" / page_id / f"{candidate['regionId']}.png", (h, w)
    )


def _box_union(boxes):
    """返回覆盖所有矩形的外接框。"""
    left = min(x for x, _, _, _ in boxes)
    top = min(y for _, y, _, _ in boxes)
    right = max(x + w for x, _, w, _ in boxes)
    bottom = max(y + h for _, y, _, h in boxes)
    return [left, top, right - left, bottom - top]


def _alpha_text_mask(image, area, local):
    """OCR 框可能切掉字缘，在已分配的区域内沿可见笔画补齐。"""
    foreground = (image[:, :, 3] > 0) & (area > 0)
    count, labels = cv2.connectedComponents(foreground.astype(np.uint8))
    touches_text = np.zeros(count, bool)
    touches_text[labels[local]] = True
    touches_text[0] = False
    return (touches_text[labels] | local).astype(np.uint8) * 255


def _inpaint(
    image,
    inference,
    origin,
    mask,
    target,
    runtime,
    *,
    filled=None,
    context_mask=None,
    matte_bg,
):
    """用原图推理，再将 LaMa 像素与同组填色合成到局部补丁。"""
    pixels = repair.inpaint(
        inference,
        mask,
        origin,
        lambda tensor: runtime.submit("inpaint", tensor).result(),
        context_mask=context_mask,
    )
    # 混合补丁只平滑合并后的外轮廓，避免填色与 LaMa 接缝处混回原笔画。
    repaired = (
        image.copy()
        if filled is None
        else fill.render_fill(image, filled | mask, target)
    )
    selected = mask > 0
    if image.shape[2] == 4:
        alpha = int(target[3])
        if 0 < alpha < 255:
            # 用目标透明度反解直通 BGR，写回时不带入推理衬底。
            pixels = (
                ((pixels.astype(np.float32) * 255.0 - matte_bg * (255 - alpha)) / alpha)
                .clip(0, 255)
                .round()
                .astype(np.uint8)
            )
        repaired[selected, 3] = alpha
    repaired[selected, :3] = pixels
    return repaired


@dataclass(slots=True)
class _GroupRepair:
    """同组共用一套局部坐标和修复结果，各物理区域只保存自己覆盖的像素。"""

    window: tuple[slice, slice]  # 原图上的组窗口，包含 OCR 框和分割上下文。
    target: np.ndarray | None  # 透明底清零，其余背景提供填色或修复后的透明度。
    solid_bubble: bool  # 整面填色时，LaMa 仍需看到泡内边缘。
    filled: np.ndarray | None = None  # 需要直接填色的部分。
    lama: np.ndarray | None = None  # 需要 LaMa 修复的部分。
    patches: list[tuple[dict, np.ndarray]] = field(
        default_factory=list
    )  # 各物理区域及其独立覆盖范围。

    def add(self, region, *, filled=None, lama=None):
        """只在合并多个掩码时分配新画布，单区直接复用原掩码。"""
        if filled is not None:
            self.filled = filled if self.filled is None else self.filled | filled
        if lama is not None:
            self.lama = lama if self.lama is None else self.lama | lama
        mask = filled if filled is not None else lama
        if filled is not None and lama is not None:
            mask = filled | lama  # 泡内填色与越界笔画属于同一个物理补丁。
        self.patches.append((region, mask))

    @property
    def origin(self):
        """掩码与补丁共用的原图左上角。"""
        return self.window[1].start, self.window[0].start

    def save(self, ctx, repaired):
        """未改变像素的纯模型修复保留空补丁，让成图报告消字失败。"""
        for region, mask in self.patches:
            region["patch"] = _save_patch(
                ctx.output,
                ctx.page_id,
                region["regionId"],
                ctx.original[self.window],
                repaired,
                mask,
                self.origin,
                omit_unchanged=self.filled is None,
            )


@dataclass(slots=True)
class _PageContext:
    """单页先分配排版区和消字掩码，再用整页上下文修复各组。"""

    output: Path  # 准备目录。
    page_id: str  # 当前页标识。
    original: np.ndarray  # 旋正后的原始 BGR/BGRA 图像。
    inference: np.ndarray  # 未经填色的 3 通道 BGR 推理图，供分割与修复只读共享。
    matte_bg: int | None  # BGRA 推理图的灰度衬底。
    occupied: np.ndarray  # 背景采样排除所有 OCR 实框。
    nearby: np.ndarray  # 笔画邻域归属。
    layout_occupied: np.ndarray  # 排版保护文字核归属。
    writing: np.ndarray  # 已分配的排版区，气泡先于无框文字占位。
    bubbles: np.ndarray  # 所有气泡及重分格时保留的区域，禁止越界补擦。
    runtime: "VisionRuntime"  # 本地 ONNX 推理运行时。


def _group_window(candidates, shape):
    """整组共用一个窗口，既容纳排版区，也容纳越界 OCR 框所需的最大分割留边。"""
    bounds = [candidate["area"] for candidate in candidates]
    boxes = [line["box"] for candidate in candidates for line in candidate["lines"]]
    x, y, w, h = cv2.boundingRect(np.asarray(boxes, np.int32).reshape(-1, 2))
    pad = repair.SEG_MAX_PAD
    bounds.append((x - pad, y - pad, w + 2 * pad, h + 2 * pad))
    x, y, w, h = _box_union(bounds)
    border = fill.CONTEXT_BORDER
    return np.s_[
        max(0, y - border) : min(shape[0], y + h + border),
        max(0, x - border) : min(shape[1], x + w + border),
    ]


def _plan_group(ctx, candidates, available):
    """分配本组排版区，按背景与文字类别确定填色和 LaMa 各自的覆盖范围。"""
    bubble = candidates[0]["kind"] == "bubble"
    window = _group_window(candidates, ctx.original.shape)
    left, top = window[1].start, window[0].start
    origin = (left, top)
    image = ctx.original[window]
    occupied = ctx.occupied[window]
    owners = ctx.layout_occupied[window]
    writing = ctx.writing[window]
    selection = np.zeros(image.shape[:2], np.uint8)
    blocks = []  # 未选区域也参与背景采样与占位，但不生成补丁。
    for candidate in candidates:
        x, y, w, h = candidate["area"]
        part = np.s_[y - top : y - top + h, x - left : x - left + w]
        mask = candidate.pop("mask")  # 组内用完即释放扫描掩码。
        selection[part] |= mask
        # 文字核优先于空白占位，其余空白按气泡、无框文字的顺序分配。
        owner = owners[part]
        writable = (owner == candidate["index"]) | ((owner == 0) & ~writing[part])
        layout = np.where(writable, mask, 0)
        writing[part] |= layout > 0
        pick = available.get(candidate["regionId"])
        if pick is not None:
            area = np.zeros_like(selection)
            area[part] = layout
            blocks.append((candidate, pick, area))
    if not blocks:
        return [], None

    bubbles = ctx.bubbles[window]

    def segment(candidate, *, overflow_only=False):
        """整面填色的气泡只需分割可能越界的笔画。"""
        boxes = np.asarray(
            [line["box"] for line in candidate["lines"]], np.int32
        ) - np.asarray(origin, np.int32)
        return repair.text_mask(
            ctx.inference[window],
            boxes,
            lambda tensor: ctx.runtime.submit("text_mask", tensor).result(),
            bubbles=bubbles if overflow_only else None,
        )

    def protected(index):
        """泡外补擦和无框消字都要避开气泡与其他区域的文字核。"""
        return bubbles | ((owners != 0) & (owners != index))

    masks = {}  # 按物理区域保存参与背景判定的笔画，生成补丁时复用。
    # 只有气泡会拆成子格。无框组先分割唯一的区域，排除溢出 OCR 框的粗字笔画。
    foreign = None
    if not bubble:
        index = candidates[0]["index"]
        strokes = segment(candidates[0])
        foreign = protected(index)
        if strokes is not None:
            strokes[foreign] = 0
            occupied = occupied | strokes  # 保留整页占位图供邻组使用。
            ring = cv2.dilate(strokes, fill.ellipse(EDIT_RING_RADIUS))
            ring[foreign] = 0
            selection |= ring  # 粗字占满原选区时，外环仍能提供底色。
            masks[index] = strokes

    mode, target, opaque_only = fill.analyze_background(image, selection, occupied)
    ink = None  # 单色泡芯只填色差笔画，保留泡缘和光晕。
    if bubble and mode == "complex":
        # 只统计已选子格的可写区，避免未选子格稀释笔画占比。
        selected = np.zeros_like(selection, bool)
        group_strokes = np.zeros_like(selection)
        for candidate, _, area in blocks:
            index = candidate["index"]
            strokes = segment(candidate)
            if strokes is not None:
                strokes[(area == 0) & protected(index)] = 0
                masks[index] = strokes
                group_strokes |= strokes
            selected |= area > 0
        if opaque_only:
            selected &= image[:, :, 3] == 255
        inside = group_strokes[selected]
        if inside.size and np.mean(inside > 0) >= BUBBLE_OVERMASK_RATIO:
            # 模型掩码不再可信。即使没有稳定主色，也只允许在本子格内修复。
            core = fill.bubble_ink_mask(image, selected, occupied)
            if core is not None and all(
                np.any(core[1] & area) for _, _, area in blocks
            ):
                target, ink = core
                mode = "solid"
            else:
                for candidate, _, area in blocks:
                    if candidate["index"] in masks:
                        masks[candidate["index"]] &= area
        elif inside.size:
            # 满字气泡的 OCR 框可能遮住全部底色，改用笔画间隙复判。
            mode, target, opaque_only = fill.analyze_background(
                image, selected, group_strokes
            )

    opaque = image[:, :, 3] == 255 if opaque_only else None
    solid_bubble = bubble and mode == "solid" and ink is None
    plan = _GroupRepair(window, target, solid_bubble=solid_bubble)
    entries = []  # 按阅读顺序返回区域清单、原文和裁好的排版区。

    def text_color(area, lines):
        """子格与整泡共享背景判定，各自在自己的排版区内取字色。"""
        return fill.sample_text_color(
            image,
            area,
            lines,
            origin,
            occupied,
            mode=mode,
            target=target,
            opaque_only=opaque_only,
        )

    for candidate, pick, area in blocks:
        rid, index = candidate["regionId"], candidate["index"]
        lines = candidate["lines"]
        local = (ctx.nearby[window] == index) & (area > 0)
        if not np.any(local):
            raise ValueError(f"No writable text pixels in {rid}")
        bx, by, bw, bh = cv2.boundingRect(area)
        region = {
            "regionId": rid,
            "kind": candidate["kind"],
            **_layout_fields(candidate),
            "textColor": text_color(area, lines),
            "box": [left + bx, top + by, bw, bh],
            "patch": None,
        }
        record = {
            "pageId": ctx.page_id,
            "regionId": rid,
            "message": pick.get("message", candidate["message"]),
        }
        layout = area[by : by + bh, bx : bx + bw].copy()  # 避免排版区长期持有整组画布。
        entries.append((region, record, layout))

        if mode == "transparent":
            plan.add(region, filled=_alpha_text_mask(image, area, local))
            continue
        if opaque_only:
            if not np.any(opaque & local):
                continue
            area[~opaque] = 0  # 保留实底图像的半透明边缘。

        strokes = ink & area if ink is not None else masks.get(index)
        if plan.solid_bubble:
            if strokes is None:
                strokes = segment(candidate, overflow_only=True)
            if strokes is not None:
                strokes[protected(index)] = 0  # 泡内整面填色，LaMa 只补越界笔画。
        elif not bubble and mode == "solid" and strokes is not None:
            # 无框笔画的针孔会混回原字，闭合后重新扣除邻区。
            strokes = cv2.morphologyEx(
                strokes, cv2.MORPH_CLOSE, fill.ellipse(STROKE_CLOSE_RADIUS)
            )
            strokes[foreign] = 0
        if strokes is not None:
            if opaque_only:
                strokes[~opaque] = 0
            if not strokes.any():
                strokes = None

        if plan.solid_bubble:
            plan.add(region, filled=area, lama=strokes)
        elif strokes is not None:
            if mode == "solid":
                plan.add(region, filled=strokes)  # 只填笔画，保留周围画稿。
            else:
                plan.add(region, lama=strokes)

    if bubble and len(blocks) == len(candidates) > 1:
        # 整泡复用子格的物理补丁与排版区，只补充合并后的文字和版式。
        lines = [line for candidate in candidates for line in candidate["lines"]]
        group_id = candidates[0]["group"]
        whole = {
            "regionId": group_id,
            "kind": "bubble",
            **_text_layout(lines),
            "textColor": text_color(selection, lines),
            "box": _box_union([region["box"] for region, _, _ in entries]),
            "patch": None,
            "parts": [region["regionId"] for region, _, _ in entries],
        }
        record = {
            "pageId": ctx.page_id,
            "regionId": group_id,
            "message": join_text_fragments(
                record["message"] for _, record, _ in entries
            ),
        }
        entries.append((whole, record, None))

    return entries, plan if plan.patches else None


def _repair_page(ctx, plans):
    """汇总整页遮挡后逐组生成补丁，填色结果不参与任何一组的推理。"""
    context = ctx.occupied  # 取色结束后复用 OCR 实框掩码。
    for plan in plans:
        if plan.lama is not None:
            context[plan.window] |= plan.lama
        # 遮住溢出 OCR 框的笔画，保留纯色气泡内缘供 LaMa 还原边框。
        if plan.filled is not None and not plan.solid_bubble:
            context[plan.window] |= plan.filled

    for plan in plans:
        image = ctx.original[plan.window]
        repaired = None
        if plan.lama is not None:
            try:
                repaired = _inpaint(
                    image,
                    ctx.inference,
                    plan.origin,
                    plan.lama,
                    plan.target,
                    ctx.runtime,
                    filled=plan.filled,
                    context_mask=context,
                    matte_bg=ctx.matte_bg,
                )
            except repair.InvalidInpaintOutput:
                # 自动消字可退回纯填色。没有填色的组保留空补丁，由成图报告失败。
                if plan.filled is None:
                    continue
        if repaired is None:
            repaired = fill.render_fill(image, plan.filled, plan.target)
        plan.save(ctx, repaired)


def _bubble_group(page, group_id):
    """按组取得原 OCR 框，供诊断和重分格共用。"""
    group = [
        candidate for candidate in page["candidates"] if candidate["group"] == group_id
    ]
    if not group or group[0]["kind"] != "bubble":
        raise ValueError(f"Unknown bubble group: {group_id}")
    if any("lines" not in candidate for candidate in group):
        raise ValueError("Bubble correction requires a scan with OCR box IDs")
    return group


def _group_area(root, page, group):
    """重分格沿用整组的原气泡范围。"""
    shape = (page["height"], page["width"])
    area = np.zeros(shape, np.uint8)
    for candidate in group:
        x, y, w, h = candidate["area"]
        area[y : y + h, x : x + w] |= _read_candidate_mask(
            root, page["pageId"], candidate
        )
    return area


def inspect_bubble_group(args, _runtime):
    """只标注指定气泡组，保留整页原图作为参照。"""
    root = Path(args["root"])
    pages = json.loads((root / "scan.json").read_text(encoding="utf-8"))
    page = next((page for page in pages if page["pageId"] == args["pageId"]), None)
    if page is None:
        raise ValueError("Unknown image page")
    group = _bubble_group(page, args["group"])
    image, _ = load_source_image(
        root / page["original"], orientation=page["orientation"]
    )
    image, _ = _inference_view(image)
    h, w = image.shape[:2]
    scale = min(1.0, INSPECT_PREVIEW_EDGE / max(h, w))
    preview = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    area = _group_area(root, page, group)
    contours, _ = cv2.findContours(area, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    cv2.drawContours(
        preview,
        [np.rint(contour * scale).astype(np.int32) for contour in contours],
        -1,
        (30, 180, 30),
        2,
    )
    lines = []
    for candidate in group:
        for line in candidate["lines"]:
            points = np.rint(np.asarray(line["box"]) * scale).astype(np.int32)
            cv2.polylines(preview, [points], True, (30, 180, 30), 1)
            x, y, _, _ = cv2.boundingRect(points)
            cv2.putText(
                preview,
                line["textBoxId"],
                (x, max(16, y - 2)),
                0,
                0.5,
                (30, 180, 30),
                1,
            )
            lines.append({"textBoxId": line["textBoxId"], "message": line["text"]})
    return {"preview": save(Path(args["output"]), preview), "lines": lines}


def _repartition_group(root, page, group, correction):
    """用分配后的 OCR 框划分原气泡，并生成本次选字结果。"""
    group_id = correction["group"]
    known = {
        line["textBoxId"]: line for candidate in group for line in candidate["lines"]
    }
    partitions = correction["parts"]
    submitted = [key for part in partitions for key in part["textBoxIds"]]
    if len(set(submitted)) != len(submitted) or set(submitted) != known.keys():
        raise ValueError("Assign every OCR box in the bubble group to exactly one part")

    area = _group_area(root, page, group)
    x, y, w, h = cv2.boundingRect(area)
    cropped = area[y : y + h, x : x + w]
    supported = np.zeros(cropped.shape, bool)
    distances = np.full(cropped.shape, np.inf, np.float32)
    owners = np.zeros(cropped.shape, np.int32)
    lines_by_part = []
    for i, part in enumerate(partitions, 1):
        lines = [known[key] for key in part["textBoxIds"]]
        # 已确认的原字框作切分种子。重叠字框无法安全分给不同格。
        seeds = _box_mask(
            cropped.shape, [np.asarray(line["coreBox"]) - [x, y] for line in lines]
        )
        seed = (seeds != 0) & (cropped != 0)
        if not np.any(seed) or np.any(seed & supported):
            raise ValueError("OCR boxes overlap or fall outside the bubble")
        supported |= seed
        distance = cv2.distanceTransform(
            (~seed).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        nearer = (distance < distances) & (cropped != 0)
        owners[nearer] = i
        distances[nearer] = distance[nearer]
        lines_by_part.append(lines)

    before = {
        frozenset(line["textBoxId"] for line in candidate["lines"]): candidate[
            "regionId"
        ]
        for candidate in group
    }
    corrected = []
    selected = {}
    for i, (part, lines) in enumerate(zip(partitions, lines_by_part), 1):
        rid = group_id
        if len(partitions) > 1:
            identity = frozenset(part["textBoxIds"])
            rid = before.get(identity)
            if rid is None:
                # 新子格按原字框集合生成稳定编号，便于替换资产时识别同一格。
                digest = hashlib.sha256(
                    ",".join(sorted(identity)).encode()
                ).hexdigest()[:12]
                rid = f"{group_id}-qa-{digest}"
        candidate = _text_candidate(rid, group_id, "bubble", lines)
        corrected.append(
            {
                **candidate,
                "area": [x, y, w, h],
                "mask": (owners == i).astype(np.uint8) * 255,
            }
        )
        if part["translate"]:
            selected[rid] = {"pageId": page["pageId"], "regionId": rid}
    return corrected, selected


def _build_text_ownership(shape, candidates):
    """返回背景采样实框掩码、笔画邻域归属与排版避让归属。气泡优先，同级取最近。"""
    height, width = shape
    owners = np.zeros(shape, np.int32)
    priorities = np.zeros(shape, np.uint8)
    distances = np.full(shape, np.inf, np.float32)
    # 排版避让单独构建：无框仅保留真实文字核，避免大字扩框侵占邻近气泡内部空白。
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
        box_mask = _box_mask(crop_shape, boxes - offset)
        core_mask = _box_mask(crop_shape, core_boxes - offset)
        inside = box_mask > 0
        # 核心框用于解决 OCR 扩框重叠。邻域距离则从扩框边缘算起。
        dist_to_core = cv2.distanceTransform(
            (core_mask == 0).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        distance = cv2.distanceTransform(
            (~inside).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        distance[inside] = dist_to_core[inside]
        rank = priority + inside.astype(np.uint8) * box_priority
        take = (cv2.dilate(box_mask, margin_kernel) > 0) & (
            (rank > priorities[crop])
            | ((rank == priorities[crop]) & (distance < distances[crop]))
        )
        owners[crop][take] = index
        priorities[crop][take] = rank[take]
        distances[crop][take] = distance[take]
        layout_inside = inside if bubble else core_mask > 0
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


def _prepare_page(page, selected, *, root, output, args, target, previous, runtime):
    """单页准备封包条目、消字补丁与排版掩码；页内保持先气泡后无框占位顺序。"""
    page_id = page["pageId"]
    repairing = target is not None and target["pageId"] == page_id
    if selected or repairing:
        for correction in args.get("partitions", []):
            if correction["pageId"] != page_id:
                continue
            group_id = correction["group"]
            old = _bubble_group(page, group_id)
            corrected, new_picks = _repartition_group(root, page, old, correction)
            start = page["candidates"].index(old[0])
            page["candidates"][start : start + len(old)] = corrected
            if repairing and group_id == target["group"]:
                selected = new_picks
    candidates = page.pop("candidates")
    if not selected.keys() <= {candidate["regionId"] for candidate in candidates}:
        raise ValueError(f"Unknown selected region on {page_id}")
    page["regions"] = []
    page_records = []
    if not selected:
        return page_records
    original, _ = load_source_image(
        root / page["original"], orientation=page["orientation"]
    )
    inference, matte_bg = _inference_view(original)
    shape = original.shape[:2]
    occupied, nearby, layout_occupied = _build_text_ownership(shape, candidates)
    writing = np.zeros(shape, bool)
    if repairing:
        for region in args["reserved"]:
            x, y, w, h = region["box"]
            mask = _read_packaged_area(previous, page_id, region)
            writing[y : y + h, x : x + w] |= mask > 0
    unframed_layouts = []
    grouped = [
        (order, group_id, list(group))
        for order, (group_id, group) in enumerate(
            groupby(candidates, key=lambda candidate: candidate["group"])
        )
    ]
    # 稳定排序让气泡先占位，输出仍按原阅读顺序回填。
    grouped.sort(key=lambda item: item[2][0]["kind"] != "bubble")
    ordered_outputs = [[] for _ in grouped]

    # 补擦可以越过当前气泡边界，先登记整页气泡（含未选区域），避免覆盖后处理的邻泡。
    bubbles = writing.copy()
    for candidate in candidates:
        if repairing and candidate["group"] != target["group"]:
            continue  # 其余区域以已编辑的排版区为准。
        mask = _read_candidate_mask(root, page_id, candidate)
        candidate["mask"] = mask
        if candidate["kind"] == "bubble":
            x, y, w, h = candidate["area"]
            bubbles[y : y + h, x : x + w] |= mask > 0
    ctx = _PageContext(
        output=output,
        page_id=page_id,
        original=original,
        inference=inference,
        matte_bg=matte_bg,
        occupied=occupied,
        nearby=nearby,
        layout_occupied=layout_occupied,
        writing=writing,
        bubbles=bubbles,
        runtime=runtime,
    )
    plans = []
    for order, group_id, group in grouped:
        if repairing and group_id != target["group"]:
            continue
        entries, plan = _plan_group(ctx, group, selected)
        if plan is not None:
            plans.append(plan)
        for region, record, layout in entries:
            ordered_outputs[order].append((region, record))
            if layout is None:
                continue
            if region["kind"] == "unframed":
                unframed_layouts.append((region, layout))
            else:
                save(
                    _layout_area_path(output, page_id, region["regionId"]),
                    layout,
                    parameters=_MASK_PNG_PARAMS,
                )
    _repair_page(ctx, plans)
    for entries in ordered_outputs:
        for region, record in entries:
            page["regions"].append(region)
            page_records.append(record)
    # 气泡与文字核先保留归属，再按扫描顺序补回无框行间空白；左对齐段落保留外接矩形防凸包切角。
    for region, layout in unframed_layouts:
        x, y, w, h = region["box"]
        crop = np.s_[y : y + h, x : x + w]
        claimed = writing[crop]
        # 排版区已按非空掩码裁紧。正立左对齐段落可直接使用整个矩形。
        available = ~claimed & (layout_occupied[crop] == 0)
        left_aligned = region.get("align") == "start"
        if not left_aligned or region.get("angle"):
            points = cv2.findNonZero(layout)
            polygon = (
                np.rint(cv2.boxPoints(cv2.minAreaRect(points))).astype(np.int32)
                if left_aligned
                else cv2.convexHull(points)
            )
            envelope = np.zeros_like(layout)
            cv2.fillConvexPoly(envelope, polygon, 1)
            available &= envelope > 0
        layout[available] = 255
        claimed[available] = True
        save(
            _layout_area_path(output, page_id, region["regionId"]),
            layout,
            parameters=_MASK_PNG_PARAMS,
        )
    return page_records


def prepare(args, runtime):
    """从扫描结果准备封包条目、消字补丁与排版掩码，页间并行重叠 CPU 处理与修复推理。"""
    root, output = Path(args["root"]), Path(args["output"])
    pages = json.loads((root / "scan.json").read_text(encoding="utf-8"))
    by_page = {}
    for pick in args["selected"]:
        selected = by_page.setdefault(pick["pageId"], {})
        region_id = pick["regionId"]
        if region_id in selected:
            raise ValueError(f"Duplicate selected region: {region_id}")
        selected[region_id] = pick
    jobs = [(page, by_page.pop(page["pageId"], {})) for page in pages]
    if by_page:
        raise ValueError("Unknown selected image page")
    target = args.get("repartition")
    previous = Path(args["previous"]) if "previous" in args else None
    page_records = _run_pages(
        jobs,
        lambda job: _prepare_page(
            job[0],
            job[1],
            root=root,
            output=output,
            args=args,
            target=target,
            previous=previous,
            runtime=runtime,
        ),
        max_workers=_INFERENCE_PAGE_WORKERS,
    )
    records = [record for entries in page_records for record in entries]
    return {
        "pages": pages,
        "records": records,
    }


PARTITION_RULES = {
    "max_candidates": 6,
    "max_blocks": 4,
    "min_area_ratio": 0.12,
    "contour_epsilon": 0.004,
    "minimum_depth": 1.5,
    "depth_ratio": 0.035,
    "max_valleys": 8,
    "minimum_cut": 2,
    "core_minimum": 3,
    "maximum_cut_ratio": 0.96,
    "text_coverage": 0.9,
    "width_quantiles": (0.05, 0.95),
    "core_ratios": (0.2, 0.35, 0.5, 0.65, 0.8),
    "text_gap_ratio": 1.5,  # 气泡内文字团间空白沟壑相对短边的倍数门槛。
}


def _major_components(mask):
    """剥离面积低于单格下限的孤立毛刺，返回有效主体连通分量列表。"""
    total = int(np.count_nonzero(mask))
    if not total:
        return []
    count, labels, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8))
    threshold = total * PARTITION_RULES["min_area_ratio"]
    return [
        labels == index for index in range(1, count) if stats[index, 4] >= threshold
    ]


def partition_candidates(mask):
    """从轮廓凹点与距离场核心生成二分候选。"""
    mask = mask.astype(bool)
    area = int(np.count_nonzero(mask))
    h, w = mask.shape
    yy, xx = np.indices(mask.shape)
    distance = cv2.distanceTransform(
        np.pad(mask.astype("uint8"), 1), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
    )[1:-1, 1:-1]
    proposals = []

    def add(part):
        """排除碎片，用低成本的相对切口宽度给候选排序。"""
        a = part & mask
        b = ~part & mask
        left_area = np.count_nonzero(a)
        smaller_area = min(left_area, area - left_area)
        if smaller_area < area * PARTITION_RULES["min_area_ratio"]:
            return
        if any(cv2.connectedComponents(x.astype("uint8"))[0] != 2 for x in (a, b)):
            return
        edge = cv2.dilate(a.astype("uint8"), np.ones((3, 3), np.uint8)).astype(bool) & b
        score = np.count_nonzero(edge) / math.sqrt(smaller_area)
        proposals.append((score, a))

    contours, _ = cv2.findContours(
        mask.astype("uint8"), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE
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
    for i, (_, p) in enumerate(valleys):
        for _, q in valleys[i + 1 :]:
            v = q - p
            if np.linalg.norm(v) < PARTITION_RULES["minimum_cut"]:
                continue
            add(
                (xx - p[0]) * v[1] - (yy - p[1]) * v[0] >= 0,
            )

    deepest = distance.max()
    for ratio in PARTITION_RULES["core_ratios"]:
        n, labels, stats, _ = cv2.connectedComponentsWithStats(
            (distance > deepest * ratio).astype("uint8")
        )
        ids = sorted(range(1, n), key=lambda i: -stats[i, 4])
        ids = (
            [
                i
                for i in ids
                if stats[i, 4]
                >= max(
                    PARTITION_RULES["core_minimum"],
                    stats[ids[0], 4] * PARTITION_RULES["min_area_ratio"],
                )
            ]
            if ids
            else []
        )
        if not 2 <= len(ids) <= PARTITION_RULES["max_blocks"]:
            continue
        fields = [
            cv2.distanceTransform(
                (labels != i).astype("uint8"), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
            )
            for i in ids
        ]
        nearest = np.argmin(np.stack(fields), axis=0)
        for index in range(len(ids)):
            add(nearest == index)
    proposals.sort(key=lambda proposal: proposal[0])
    return [part for _, part in proposals[: PARTITION_RULES["max_candidates"]]]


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


def _text_gap_candidates(part, supports, members, direction):
    """仅沿阅读主轴寻找宽空白沟壑生成二分候选，覆盖无凹腰多段长气泡而不误劈列距/行距。"""
    active = [
        (support, member)
        for support, member in zip(supports, members)
        if np.any(part & support)
    ]
    if len(active) < 4:
        return []
    area = int(np.count_nonzero(part))
    min_area = area * PARTITION_RULES["min_area_ratio"]
    shorts = [min(_box_size(member["coreBox"])) for _, member in active]
    gap_min = max(8.0, float(np.median(shorts)) * PARTITION_RULES["text_gap_ratio"])
    yy, xx = np.indices(part.shape)
    # 竖排仅查上下段沟壑（axis=0），横排仅查左右段沟壑（axis=1），绝不沿列/行间距劈碎单泡。
    axis = 0 if direction == "vertical-rl" else 1
    intervals = []
    for support, _ in active:
        coords = np.nonzero(part & support)[axis]
        if len(coords):
            intervals.append((int(coords.min()), int(coords.max())))
    if len(intervals) < 2:
        return []
    intervals.sort()
    clusters = [[intervals[0][0], intervals[0][1], 1]]
    for lo, hi in intervals[1:]:
        if lo <= clusters[-1][1]:
            clusters[-1][1] = max(clusters[-1][1], hi)
            clusters[-1][2] += 1
        else:
            clusters.append([lo, hi, 1])
    candidates = []
    for index in range(len(clusters) - 1):
        gap = clusters[index + 1][0] - clusters[index][1]
        left_count = sum(c[2] for c in clusters[: index + 1])
        right_count = sum(c[2] for c in clusters[index + 1 :])
        if gap < gap_min or left_count < 2 or right_count < 2:
            continue
        mid = (clusters[index][1] + clusters[index + 1][0]) / 2.0
        half = (yy < mid) if axis == 0 else (xx < mid)
        a, b = part & half, part & ~half
        if min(np.count_nonzero(a), np.count_nonzero(b)) < min_area:
            continue
        if any(cv2.connectedComponents(x.astype("uint8"))[0] != 2 for x in (a, b)):
            continue
        candidates.append(a)
    return candidates


def split_bubble(selection, origin, members, direction):
    """先确认格与文字归属，再按整格的空间关系确定阅读顺序。"""
    if len(members) < 2:
        return []
    ox, oy = origin
    x, y, w, h = cv2.boundingRect(selection)
    components = _major_components(selection[y : y + h, x : x + w] != 0)
    if not components or len(components) > PARTITION_RULES["max_blocks"]:
        return []
    base_x, base_y = ox + x, oy + y
    supports = []
    for member in members:
        support = np.zeros((h, w), np.uint8)
        points = np.asarray(member["coreBox"], np.int32) - [base_x, base_y]
        cv2.fillConvexPoly(support, points.astype(np.int32), 1)
        supports.append(support != 0)

    choices = [
        components
    ]  # 入口已剥离孤立毛刺；若含多个独立主体则直接以其作为初始分格。
    seen = set()
    best, best_key = None, None
    if len(components) >= 2:
        groups = _partition_groups(components, supports, members)
        if groups is None:
            return []  # 独立主体存在空格或跨格歧义时放弃自动拆分。
        best, best_key = (components, groups), (-len(components), 0.0)
    for parts in choices:
        if len(parts) >= PARTITION_RULES["max_blocks"]:
            continue
        for i, part in enumerate(parts):
            geo_cands = [(left, False) for left in partition_candidates(part)]
            gap_cands = [
                (left, True)
                for left in _text_gap_candidates(part, supports, members, direction)
            ]
            for left, from_text_gap in (*geo_cands, *gap_cands):
                proposed = [*parts[:i], left, part & ~left, *parts[i + 1 :]]
                groups = _partition_groups(proposed, supports, members)
                if groups is None:
                    continue
                cut = max(
                    _cut_width(a, b)
                    for j, a in enumerate(proposed)
                    for b in proposed[j + 1 :]
                )
                if not from_text_gap and cut > PARTITION_RULES["maximum_cut_ratio"]:
                    continue
                key = (-len(proposed), cut)
                if best_key is None or key < best_key:
                    best, best_key = (proposed, groups), key

                # 仅展开新的文字归属，减少相同分格的递归搜索。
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

    parts, groups = best
    # 并列格沿横向阅读，上下格按纵向排列。用正文范围而非气泡尾巴估计两轴分隔。
    bounds = np.asarray(
        [
            cv2.boundingRect(
                np.concatenate(
                    [np.asarray(record["coreBox"], np.int32) for record in group]
                )
            )
            for group in groups
        ]
    )
    centers = bounds[:, :2] + bounds[:, 2:] / 2
    separation = np.ptp(centers, axis=0) / np.mean(bounds[:, 2:], axis=0)
    axis = int(np.argmax(separation))
    order = centers[:, axis] * (-1 if axis == 0 and direction == "vertical-rl" else 1)
    if len(set(order)) != len(groups):
        return []
    output = []
    for index in np.argsort(order):
        area = parts[index].astype(np.uint8) * 255
        output.append(((base_x, base_y), area, groups[index]))
    return output


def _distance_field(mask):
    """补零边后测量到区域外的距离，输出 Chromium 读取的 Float32 字节。"""
    distance = cv2.distanceTransform(
        np.pad(mask.astype(np.uint8), 1), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
    )[1:-1, 1:-1]
    return base64.b64encode(distance.astype("<f4").tobytes()).decode("ascii")


def _write_text_layout(root, job, maximum_bytes):
    """每页单独写入距离场，供宿主按页绘字。"""
    page = job["page"]
    regions = {region["regionId"]: region for region in page["regions"]}
    output, budget = [], 0
    for target in job["lettering"]:
        region = regions[target["regionId"]]
        x, y, w, h = region["box"]
        budget += w * h * 4
        if budget > maximum_bytes:
            raise ValueError("Image text material budget exceeded")
        crop = np.zeros((h, w), np.uint8)
        for part_id in region.get("parts", [region["regionId"]]):
            left, top, width, height = regions[part_id]["box"]
            crop[top - y : top - y + height, left - x : left - x + width] |= (
                _read_packaged_area(root, page["pageId"], regions[part_id])
            )
        output.append(
            {
                **target,
                **_layout_fields(region),
                "kind": region["kind"],
                "size": [w, h],
                "textColor": region["textColor"],
                "distance": _distance_field(crop),
            }
        )
    Path(job["output"]).write_text(
        json.dumps(output, ensure_ascii=False, allow_nan=False),
        encoding="utf-8",
    )


def _run_pages(pages, task, *, max_workers=8):
    """内层 OpenCV 保持单线程，多页时按页数与核数限幅并行并保序返回，避免线程超订。"""
    if len(pages) <= 1:
        return [task(page) for page in pages]
    with ThreadPoolExecutor(
        max_workers=min(len(pages), os.cpu_count() or 4, max_workers)
    ) as pool:
        return list(pool.map(task, pages))


def text_layout(args, _runtime):
    """批内并行准备各页距离场与绘字材料，供宿主按批消费。"""
    root = Path(args["root"])
    maximum_bytes = args["maximumBytes"]
    _run_pages(args["pages"], lambda job: _write_text_layout(root, job, maximum_bytes))


def _layer_destination(result, pixels, box):
    """核对 RGBA 字层或补丁与其页面坐标。"""
    x, y, w, h = box
    if (
        pixels is None
        or pixels.dtype != np.uint8
        or pixels.shape != (h, w, 4)
        or min(x, y) < 0
        or x + w > result.shape[1]
        or y + h > result.shape[0]
    ):
        raise ValueError("Invalid image layer")
    return result[y : y + h, x : x + w]


def _apply_patch(result, pixels, mask, box):
    """按二值覆盖掩码写回补丁目标像素（含 4 通道中的全透明或半透明像素）。"""
    destination = _layer_destination(result, pixels, box)
    covered = mask > 0
    destination[covered] = pixels[covered, : result.shape[2]]


def _apply_overlay(result, overlay, box):
    """以直通 alpha（Porter-Duff source-over）叠加 Chromium 渲染的译文字层。"""
    destination = _layer_destination(result, overlay, box)
    covered = overlay[:, :, 3] > 0
    alpha = overlay[covered, 3:4].astype(np.float64) / 255
    if result.shape[2] == 3:
        destination[covered] = np.floor(
            overlay[covered, :3] * alpha + destination[covered] * (1 - alpha) + 0.5
        ).astype(np.uint8)
        return
    background = destination[covered]
    weight = background[:, 3:4].astype(np.float64) / 255 * (1 - alpha)
    out_alpha = alpha + weight
    # covered 保证 alpha > 0，因此分母恒正；在全透明底上抗锯齿边缘保留纯净字色，不产生黑边。
    rgb = (overlay[covered, :3] * alpha + background[:, :3] * weight) / out_alpha
    destination[covered] = np.floor(
        np.concatenate((rgb, out_alpha * 255), axis=1) + 0.5
    ).astype(np.uint8)


def _compose_text(result, layers_path, root, sheets):
    """先应用全部消字补丁，再从图集切片叠字层，避免补丁盖住相邻译文。"""
    with open(layers_path, encoding="utf-8") as file:
        layers = json.load(file)
    for patch in layers["patches"]:
        pixels = cv2.imdecode(
            np.fromfile(str(root / patch["path"]), dtype=np.uint8), cv2.IMREAD_UNCHANGED
        )
        _, _, w, h = patch["box"]
        mask = read_binary_mask(root / patch["mask"], (h, w))
        _apply_patch(result, pixels, mask, patch["box"])
    for paint in layers["overlays"]:
        sheet_path = paint["sheet"]
        sheet = sheets.get(sheet_path)
        if sheet is None:
            sheet = cv2.imdecode(
                np.fromfile(str(sheet_path), dtype=np.uint8), cv2.IMREAD_UNCHANGED
            )
            sheets[sheet_path] = sheet
        rx, ry, rw, rh = paint["rect"]
        # 拦截负坐标防回绕；通道数、尺寸与右/下越界由 _layer_destination 统一校验。
        overlay = (
            None
            if sheet is None or min(rx, ry) < 0
            else sheet[ry : ry + rh, rx : rx + rw]
        )
        _apply_overlay(result, overlay, paint["box"])


def _matte_checker(image):
    """将 4 通道透明图铺在棋盘格衬底上，供预览与定位参考图直观区分透明区域。"""
    if image.shape[2] != 4:
        return image
    height, width = image.shape[:2]
    rows, columns = np.ogrid[:height, :width]
    checker = np.where(
        (rows // QA_CHECKER_SIZE % 2) != (columns // QA_CHECKER_SIZE % 2),
        np.uint16(204),
        np.uint16(238),
    )
    return _matte(image, checker)


def _draw_outlined_text(image, text, origin, font_scale, color):
    """带黑底描边的标签文字，保证在亮暗底色上均清晰可读。"""
    cv2.putText(image, text, origin, 0, font_scale, (0, 0, 0), 3, cv2.LINE_AA)
    cv2.putText(image, text, origin, 0, font_scale, color, 1, cv2.LINE_AA)


def _norm_box(box, width, height):
    """将像素框 `[x, y, w, h]` 转换为 `0~1000` 归一化 `[x1, y1, x2, y2]`。"""
    x, y, w, h = box
    return [
        round(x * INSPECT_NORM_SCALE / width),
        round(y * INSPECT_NORM_SCALE / height),
        round((x + w) * INSPECT_NORM_SCALE / width),
        round((y + h) * INSPECT_NORM_SCALE / height),
    ]


def _rasterize_polygons(shape, polygons):
    """将 `0~1000` 归一化多边形列表栅格化为整页二值掩码。"""
    if not isinstance(polygons, list) or not polygons:
        raise ValueError("Polygons must be a non-empty list")
    height, width = shape
    mask = np.zeros(shape, np.uint8)
    for polygon in polygons:
        if not isinstance(polygon, list) or len(polygon) < 3:
            raise ValueError("Each polygon requires at least 3 vertices")
        points = []
        for vertex in polygon:
            if not isinstance(vertex, list) or len(vertex) != 2:
                raise ValueError("Each polygon vertex must be [x, y]")
            nx, ny = float(vertex[0]), float(vertex[1])
            if not (0 <= nx <= INSPECT_NORM_SCALE and 0 <= ny <= INSPECT_NORM_SCALE):
                raise ValueError("Polygon coordinates must lie within [0, 1000]")
            px = min(width - 1, max(0, round(nx * width / INSPECT_NORM_SCALE)))
            py = min(height - 1, max(0, round(ny * height / INSPECT_NORM_SCALE)))
            points.append([px, py])
        cv2.fillPoly(mask, [np.asarray(points, np.int32)], 255)
    if not np.any(mask):
        raise ValueError("Polygons produced an empty mask")
    return mask


def _read_page_region_mask(root, page_id, region, shape, *, patch=False):
    """将包内局部区域掩码还原到整页坐标系。"""
    full = np.zeros(shape, np.uint8)
    if patch:
        info = region.get("patch")
        if not info:
            return full
        x, y, w, h = info["box"]
        full[y : y + h, x : x + w] = read_binary_mask(root / info["mask"], (h, w))
    else:
        x, y, w, h = region["box"]
        full[y : y + h, x : x + w] = _read_packaged_area(root, page_id, region)
    return full


def _crop_mask_context(original, mask):
    """围绕整页掩码按外环余量裁窗，并完成局部背景形态分析。"""
    img_h, img_w = original.shape[:2]
    x, y, w, h = cv2.boundingRect(mask)
    pad = fill.CONTEXT_BORDER + EDIT_RING_RADIUS
    left, top = max(0, x - pad), max(0, y - pad)
    right, bottom = min(img_w, x + w + pad), min(img_h, y + h + pad)
    crop_slice = np.s_[top:bottom, left:right]
    image = original[crop_slice]
    local_mask = mask[crop_slice]
    ring = cv2.dilate(local_mask, fill.ellipse(EDIT_RING_RADIUS)) & (local_mask == 0)
    mode, target, opaque_only = fill.analyze_background(
        image, local_mask | ring, local_mask
    )
    return (x, y, w, h), (left, top), image, local_mask, ring, mode, target, opaque_only


@dataclass(slots=True)
class _PageContextMasks:
    """按需懒构建单页邻区遮挡表，仅在复杂底 LaMa 消字时解码各区补丁。"""

    root: Path
    page_id: str
    page: dict
    original: np.ndarray
    shape: tuple[int, int]
    _masks: dict[str, np.ndarray] | None = None

    def _ensure(self):
        if self._masks is not None:
            return self._masks
        masks = {}
        for existing in self.page["regions"]:
            if "parts" in existing:
                continue
            existing_mask = _read_page_region_mask(
                self.root, self.page_id, existing, self.shape, patch=True
            )
            if not np.any(existing_mask):
                existing_mask = _read_page_region_mask(
                    self.root, self.page_id, existing, self.shape, patch=False
                )
            if existing.get("kind") == "bubble" and np.any(existing_mask):
                _, _, _, _, _, bg_mode, _, _ = _crop_mask_context(
                    self.original, existing_mask
                )
                if bg_mode == "solid":
                    continue
            masks[existing["regionId"]] = existing_mask
        self._masks = masks
        return masks

    def other(self, exclude_rid=None):
        """合并除当前编辑区域外的整页遮挡掩码。"""
        masks = self._ensure()
        merged = np.zeros(self.shape, np.uint8)
        for key, rmask in masks.items():
            if key != exclude_rid:
                merged |= rmask
        return merged

    def update(self, region_id, kind, eff_mask, origin):
        """仅当缓存已初始化时增量更新，避免纯色编辑触发整页扫描。"""
        if self._masks is None:
            return
        if region_id in self._masks or kind != "bubble":
            ox, oy = origin
            sh, sw = eff_mask.shape
            full_eff = np.zeros(self.shape, np.uint8)
            full_eff[oy : oy + sh, ox : ox + sw] = eff_mask
            self._masks[region_id] = full_eff


def _erase_region_mask(
    original,
    inference,
    erase_mask,
    erase_mode,
    runtime,
    *,
    matte_bg,
    context_masks=None,
    exclude_rid=None,
    refine_strokes=False,
):
    """在原图上按消字掩码生成无接缝补丁，自动分流纯色填充、透明清零、轮廓填补与 LaMa。"""
    if erase_mode not in ("auto", "contour"):
        raise ValueError(f"Unsupported erase mode: {erase_mode}")
    (bx, by, bw, bh), origin, image, local_mask, _, mode, target, opaque_only = (
        _crop_mask_context(original, erase_mask)
    )
    effective_mask = local_mask
    if opaque_only:
        effective_mask = np.where(image[:, :, 3] == 255, local_mask, 0)
        if not np.any(effective_mask):
            raise ValueError("No opaque pixels available to erase")
    if erase_mode == "contour" and mode != "transparent":
        repaired = image.copy()
        sampled = fill.sample_ring_color(
            image, effective_mask, local_mask, target, opaque_only=opaque_only
        )
        repaired[effective_mask > 0] = sampled
    elif mode == "complex":
        # 复杂底新建无框区域先走笔画分割，避免把整块多边形糊掉周围插画细节。
        if refine_strokes and runtime is not None and "text_mask" in runtime.models:
            rect = np.array(
                [[[bx, by], [bx + bw, by], [bx + bw, by + bh], [bx, by + bh]]],
                np.int32,
            )
            strokes = repair.text_mask(
                inference,
                rect,
                lambda tensor: runtime.submit("text_mask", tensor).result(),
            )
            if strokes is not None:
                ox, oy = origin
                sh, sw = effective_mask.shape
                refined = effective_mask & strokes[oy : oy + sh, ox : ox + sw]
                if np.any(refined):
                    effective_mask = refined
        # 仅在真正调用 LaMa 时按需加载邻区遮挡，并叠加本区域精炼后的有效掩码。
        inpaint_context = None
        if context_masks is not None:
            inpaint_context = context_masks.other(exclude_rid)
            ox, oy = origin
            sh, sw = effective_mask.shape
            inpaint_context[oy : oy + sh, ox : ox + sw] |= effective_mask
        repaired = _inpaint(
            image,
            inference,
            origin,
            effective_mask,
            target,
            runtime,
            context_mask=inpaint_context,
            matte_bg=matte_bg,
        )
    else:
        repaired = fill.render_fill(image, effective_mask, target)
    return image, repaired, effective_mask, origin


def _sample_manual_text_color(original, mask):
    """为手工新建区域采样原文文字主色，复用既有背景分析与描边剥离逻辑。"""
    (x, y, w, h), origin, image, local_mask, ring, mode, target, opaque_only = (
        _crop_mask_context(original, mask)
    )
    rect_pts = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]
    return fill.sample_text_color(
        image,
        local_mask | ring,
        [{"box": rect_pts, "coreBox": rect_pts}],
        origin,
        local_mask,
        mode=mode,
        target=target,
        opaque_only=opaque_only,
    )


def _apply_mask_edit(mask, poly_mask, mode, label, region_id):
    """按 add / remove / replace 合并整页掩码，并禁止结果退化为空掩码。"""
    if mode == "add":
        updated = mask | poly_mask
    elif mode == "remove":
        updated = np.where(poly_mask > 0, 0, mask)
    else:
        updated = poly_mask.copy()
    if not np.any(updated):
        raise ValueError(f"{label} mask became empty for {region_id}")
    return updated


def _draw_scaled_contours(preview, mask, origin_xy, scale, color, thickness):
    """将局部二值掩码轮廓按缩放比例叠画到预览图上。"""
    offset = np.array([[origin_xy]])
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    scaled = [
        np.rint((contour + offset) * scale).astype(np.int32) for contour in contours
    ]
    cv2.drawContours(preview, scaled, -1, color, thickness, cv2.LINE_AA)


def _next_region_id(regions):
    """生成同页不冲突的 rNNNN 区域编号。"""
    highest = 0
    for region in regions:
        matched = re.fullmatch(r"r(\d+)", region["regionId"])
        if matched:
            highest = max(highest, int(matched.group(1)))
    return f"r{highest + 1:04d}"


def _insert_page_record(records, page_order, page_id, record):
    """按 image.json 页序插入新增条目，保持与包契约一致。"""
    target_order = page_order[page_id]
    insert_at = len(records)
    for idx, existing in enumerate(records):
        order = page_order[existing["pageId"]]
        if order > target_order:
            insert_at = idx
            break
    records.insert(insert_at, record)


def inspect_page(args, _runtime):
    """输出带 0~1000 归一化刻度网格与区域掩码轮廓的整页定位参考图。"""
    root = Path(args["root"])
    book = json.loads((root / "image.json").read_text(encoding="utf-8"))
    page = next((p for p in book["pages"] if p["pageId"] == args["pageId"]), None)
    if page is None:
        raise ValueError("Unknown image page")
    by_id = {region["regionId"]: region for region in page["regions"]}
    requested = args.get("regionIds")
    if requested is not None:
        target_ids = []
        seen = set()
        for rid in requested:
            region = by_id.get(rid)
            if region is None:
                raise ValueError(f"Unknown region on page: {rid}")
            for phys_id in region.get("parts", [rid]):
                if phys_id not in seen:
                    seen.add(phys_id)
                    target_ids.append(phys_id)
    else:
        target_ids = [
            region["regionId"] for region in page["regions"] if "parts" not in region
        ]

    original, _ = load_source_image(
        root / page["original"], orientation=page["orientation"]
    )
    base = _matte_checker(original)
    height, width = base.shape[:2]
    max_edge = int(args.get("maxEdge") or INSPECT_PREVIEW_EDGE)
    scale = min(1.0, max_edge / max(height, width))
    preview = (
        cv2.resize(
            base,
            (max(1, round(width * scale)), max(1, round(height * scale))),
            interpolation=cv2.INTER_AREA,
        )
        if scale < 1
        else base.copy()
    )
    ph, pw = preview.shape[:2]

    # 叠加极淡的 0~1000 归一化坐标网格，兼顾暗亮底可读性且不遮挡原画细节。
    minor_layer = preview.copy()
    major_layer = preview.copy()
    for step in range(INSPECT_GRID_MINOR, INSPECT_NORM_SCALE, INSPECT_GRID_MINOR):
        gx = min(pw - 1, round(step * pw / INSPECT_NORM_SCALE))
        gy = min(ph - 1, round(step * ph / INSPECT_NORM_SCALE))
        if step % INSPECT_GRID_MAJOR == 0:
            cv2.line(major_layer, (gx, 0), (gx, ph - 1), (180, 180, 40), 1)
            cv2.line(major_layer, (0, gy), (pw - 1, gy), (180, 180, 40), 1)
        else:
            cv2.line(minor_layer, (gx, 0), (gx, ph - 1), (160, 160, 160), 1)
            cv2.line(minor_layer, (0, gy), (pw - 1, gy), (160, 160, 160), 1)
    preview = cv2.addWeighted(minor_layer, 0.22, preview, 0.78, 0)
    preview = cv2.addWeighted(major_layer, 0.42, preview, 0.58, 0)
    for step in range(INSPECT_GRID_MAJOR, INSPECT_NORM_SCALE, INSPECT_GRID_MAJOR):
        gx = min(pw - 32, max(4, round(step * pw / INSPECT_NORM_SCALE) - 12))
        gy = min(ph - 6, max(16, round(step * ph / INSPECT_NORM_SCALE) + 5))
        _draw_outlined_text(preview, str(step), (gx, 16), 0.42, (255, 255, 160))
        _draw_outlined_text(preview, str(step), (4, gy), 0.42, (255, 255, 160))

    # 叠加排版掩码（绿）与消字掩码（洋红）轮廓，并返回归一化外接框供精确报点。
    summary = []
    for rid in target_ids:
        region = by_id[rid]
        x, y, _, _ = region["box"]
        layout_mask = _read_packaged_area(root, page["pageId"], region)
        _draw_scaled_contours(preview, layout_mask, (x, y), scale, (40, 200, 40), 2)
        patch = region.get("patch")
        if patch is not None:
            px, py, pw_p, ph_p = patch["box"]
            pmask = read_binary_mask(root / patch["mask"], (ph_p, pw_p))
            _draw_scaled_contours(preview, pmask, (px, py), scale, (220, 50, 220), 1)
        lx = min(pw - 48, max(4, round(x * scale)))
        ly = min(ph - 6, max(18, round(y * scale) + 14))
        _draw_outlined_text(preview, rid, (lx, ly), 0.48, (120, 255, 120))
        summary.append(
            {
                "regionId": rid,
                "kind": region["kind"],
                "direction": region["direction"],
                **({"angle": region["angle"]} if region.get("angle") else {}),
                "hasPatch": patch is not None,
                "boxNorm": _norm_box(region["box"], width, height),
            }
        )
    return {
        "preview": save(Path(args["output"]), preview),
        "width": width,
        "height": height,
        "regions": summary,
    }


def edit_regions(args, runtime):
    """在暂存包目录中原地执行多边形掩码增删替换、按需补消字与漏检区域新建。"""
    root = Path(args["root"])
    edits = args["edits"]
    if not isinstance(edits, list) or not edits:
        raise ValueError("Expected a non-empty list of region edits")
    book = json.loads((root / "image.json").read_text(encoding="utf-8"))
    records = json.loads((root / "items.json").read_text(encoding="utf-8"))
    pages_by_id = {page["pageId"]: page for page in book["pages"]}
    page_order = {page["pageId"]: idx for idx, page in enumerate(book["pages"])}

    # 按页分组，同页共享一次原图解码与推理图准备。
    edits_by_page = {}
    for edit in edits:
        page_id = edit.get("pageId")
        if page_id not in pages_by_id:
            raise ValueError(f"Unknown image page: {page_id}")
        edits_by_page.setdefault(page_id, []).append(edit)

    created_ids = []
    updated_ids = []
    for page_id, page_edits in edits_by_page.items():
        page = pages_by_id[page_id]
        original, _ = load_source_image(
            root / page["original"], orientation=page["orientation"]
        )
        inference, matte_bg = _inference_view(original)
        shape = original.shape[:2]
        by_id = {region["regionId"]: region for region in page["regions"]}
        # 记录每个物理子格所属的整泡，改子格尺寸时同步更新整泡并集框。
        whole_of = {}
        for region in page["regions"]:
            for part_id in region.get("parts", []):
                whole_of[part_id] = region

        # 仅在复杂底触发 LaMa 时懒构建整页邻区遮挡表（排除纯色气泡保护框线）。
        context_masks = _PageContextMasks(root, page_id, page, original, shape)

        for edit in page_edits:
            if "create" in edit:
                spec = edit["create"]
                kind = spec.get("kind")
                direction = spec.get("direction")
                message = spec.get("message")
                if kind not in ("bubble", "unframed"):
                    raise ValueError(f"Invalid region kind: {kind}")
                if direction not in ("horizontal-tb", "vertical-rl"):
                    raise ValueError(f"Invalid region direction: {direction}")
                if not isinstance(message, str) or not message.strip():
                    raise ValueError("Created region requires non-empty message")
                mask = _rasterize_polygons(shape, spec.get("polygons"))
                rid = _next_region_id(page["regions"])
                x, y, w, h = cv2.boundingRect(mask)
                save(
                    _layout_area_path(root, page_id, rid),
                    mask[y : y + h, x : x + w],
                    parameters=_MASK_PNG_PARAMS,
                )
                erase_mode = spec.get("erase", "auto")
                crop_orig, repaired, eff_mask, origin = _erase_region_mask(
                    original,
                    inference,
                    mask,
                    erase_mode,
                    runtime,
                    matte_bg=matte_bg,
                    context_masks=context_masks,
                    refine_strokes=(kind == "unframed"),
                )
                context_masks.update(rid, kind, eff_mask, origin)
                patch = _save_patch(
                    root,
                    page_id,
                    rid,
                    crop_orig,
                    repaired,
                    eff_mask,
                    origin,
                    omit_unchanged=False,
                )
                text_color = spec.get("textColor")
                if text_color is None:
                    text_color = _sample_manual_text_color(original, mask)
                # 仅省略数值 0 / None，其余类型与 (-180, 180] 范围统一交由包契约校验。
                angle = spec.get("angle")
                if type(angle) in (int, float) and angle == 0:
                    angle = None
                region = {
                    "regionId": rid,
                    "kind": kind,
                    "direction": direction,
                    "textColor": text_color,
                    "box": [x, y, w, h],
                    "patch": patch,
                    **({"angle": angle} if angle is not None else {}),
                }
                page["regions"].append(region)
                by_id[rid] = region
                _insert_page_record(
                    records,
                    page_order,
                    page_id,
                    {"pageId": page_id, "regionId": rid, "message": message},
                )
                created_ids.append({"pageId": page_id, "regionId": rid})
                continue

            rid = edit.get("regionId")
            region = by_id.get(rid)
            if region is None:
                raise ValueError(f"Unknown region {rid} on page {page_id}")
            mode = edit.get("mode")
            polygons = edit.get("polygons")
            target = edit.get("target", "both")
            erase_mode = edit.get("erase")
            if mode is None and erase_mode is None:
                raise ValueError(f"Region edit requires mode or erase: {rid}")
            if (mode is None) != (polygons is None):
                raise ValueError(
                    f"Region edit mode and polygons must be provided together: {rid}"
                )
            if mode is not None and mode not in ("add", "remove", "replace"):
                raise ValueError(f"Unsupported mask edit mode: {mode}")
            if target not in ("both", "erase", "layout"):
                raise ValueError(f"Unsupported mask edit target: {target}")

            # 整泡仅允许展开重做消字；掩码几何编辑必须定位到具体物理子格。
            if "parts" in region:
                if mode is not None:
                    raise ValueError(
                        f"Cannot edit mask on whole bubble {rid}; specify a physical part from inspectPage"
                    )
                targets = [by_id[part_id] for part_id in region["parts"]]
            else:
                targets = [region]

            poly_mask = (
                _rasterize_polygons(shape, polygons) if mode is not None else None
            )
            for item in targets:
                item_id = item["regionId"]
                layout_mask = _read_page_region_mask(
                    root, page_id, item, shape, patch=False
                )
                erase_mask = _read_page_region_mask(
                    root, page_id, item, shape, patch=True
                )
                if not np.any(erase_mask):
                    erase_mask = layout_mask.copy()

                touched_layout = poly_mask is not None and target in ("layout", "both")
                touched_erase = poly_mask is not None and target in ("erase", "both")
                if touched_layout:
                    layout_mask = _apply_mask_edit(
                        layout_mask, poly_mask, mode, "Layout", item_id
                    )
                    lx, ly, lw, lh = cv2.boundingRect(layout_mask)
                    item["box"] = [lx, ly, lw, lh]
                    save(
                        _layout_area_path(root, page_id, item_id),
                        layout_mask[ly : ly + lh, lx : lx + lw],
                        parameters=_MASK_PNG_PARAMS,
                    )
                    parent = whole_of.get(item_id)
                    if parent is not None:
                        parent["box"] = _box_union(
                            [by_id[p]["box"] for p in parent["parts"]]
                        )

                if touched_erase:
                    erase_mask = _apply_mask_edit(
                        erase_mask, poly_mask, mode, "Erase", item_id
                    )

                if touched_erase or erase_mode is not None:
                    crop_orig, repaired, eff_mask, origin = _erase_region_mask(
                        original,
                        inference,
                        erase_mask,
                        erase_mode or "auto",
                        runtime,
                        matte_bg=matte_bg,
                        context_masks=context_masks,
                        exclude_rid=item_id,
                    )
                    context_masks.update(item_id, item.get("kind"), eff_mask, origin)
                    item["patch"] = _save_patch(
                        root,
                        page_id,
                        item_id,
                        crop_orig,
                        repaired,
                        eff_mask,
                        origin,
                        omit_unchanged=False,
                    )
                updated_ids.append({"pageId": page_id, "regionId": item_id})

    (root / "image.json").write_text(
        json.dumps(book, ensure_ascii=False, allow_nan=False), encoding="utf-8"
    )
    (root / "items.json").write_text(
        json.dumps(records, ensure_ascii=False), encoding="utf-8"
    )
    return {
        "created": created_ids,
        "updated": updated_ids,
    }


# 绘制顺序、BGR 颜色、线宽与字号。失败标记最后画，避免被保留原图的细框盖住。
QA_MARK_STYLES = {
    "original": (0, (235, 200, 0), 1, 0.42),  # 青色
    "warning": (1, (0, 220, 255), 3, 0.52),  # 黄色
    "error": (2, (0, 0, 230), 3, 0.52),  # 红色
}


def _qa_preview(original, translated, qa):
    """左侧保留原图，右侧只标出仍显示原图的区域。"""
    height, width = original.shape[:2]
    unchanged = translated is original
    if original.shape[2] == 4:
        original = _matte_checker(original)
    if not unchanged and translated.shape[2] == 4:
        translated = _matte_checker(translated)
    scale = min(1, qa["maxEdge"] / max(2 * width, height))
    size = (max(1, int(width * scale)), max(1, int(height * scale)))
    if scale < 1:
        original = cv2.resize(original, size, interpolation=cv2.INTER_AREA)
        if not unchanged:
            translated = cv2.resize(translated, size, interpolation=cv2.INTER_AREA)
    if unchanged:
        translated = original.copy() if qa["marks"] else original
    marks = sorted(qa["marks"], key=lambda m: QA_MARK_STYLES[m["level"]][0])
    for mark in marks:
        _, color, thickness, font_scale = QA_MARK_STYLES[mark["level"]]
        x, y, w, h = mark["box"]
        start = (round(x * scale), round(y * scale))
        end = (round((x + w - 1) * scale), round((y + h - 1) * scale))
        cv2.rectangle(translated, start, end, color, thickness, cv2.LINE_AA)
        # 重分格编号含哈希，按实际字宽避开右缘。框顶空间不足时把标签放在框内。
        label = mark["regionId"]
        (label_width, label_height), baseline = cv2.getTextSize(label, 0, font_scale, 1)
        lx = max(0, min(start[0], size[0] - label_width))
        ly = (
            start[1] - baseline
            if start[1] >= label_height + baseline
            else start[1] + label_height
        )
        _draw_outlined_text(
            translated, label, (lx, min(ly, size[1] - baseline)), font_scale, color
        )
    return np.concatenate((original, translated), axis=1)


def _save_output_image(file, image, *, original_source=None):
    """委托共享 `codec` 编码 6 种静态光栅格式；同格式单页译图优先按原图保真契约落盘。"""
    output = Path(file)
    if (
        original_source is not None
        and codec.SOURCE_FORMATS.get(original_source.suffix.lower())
        == codec.SOURCE_FORMATS.get(output.suffix.lower())
    ):
        rgba = (
            cv2.cvtColor(image, cv2.COLOR_BGRA2RGBA)
            if image.shape[2] == 4
            else cv2.cvtColor(image, cv2.COLOR_BGR2RGBA)
        )
        # 灰度原图含彩色译字时自动保彩升级，纯黑白译图保持原灰度模式。
        codec.save_format_preserved(
            original_source, output, rgba, allow_gray_upgrade=True
        )
        return
    codec.save_raster(output, image)


def _write_text_output(root, job, sheets):
    """单页一次合成，按需写出译图、双语双拼图或 QA 对照图；无改动且同格式页直接拷贝原字节。"""
    source = Path(job["original"])
    output = Path(job["output"]) if job.get("output") else None
    # 包内坐标以扫描记录的方向为准，既有清单与补丁可按原坐标绘制。
    original, _ = load_source_image(source, orientation=job["orientation"])
    if original.shape[:2] != (job["height"], job["width"]):
        raise ValueError(f"Image dimensions do not match the package: {source}")
    layers = job.get("layers")
    bilingual, qa = job.get("bilingual"), job.get("qa")
    translated = original
    if layers is not None:
        translated = original.copy()
        _compose_text(translated, layers, root, sheets)
    # 双语双拼图直接使用内存中的像素，避免二次压缩。
    if bilingual is not None:
        _save_output_image(bilingual, np.concatenate((original, translated), axis=1))
    if output is not None:
        if (
            layers is None
            and codec.SOURCE_FORMATS[source.suffix.lower()]
            == codec.SOURCE_FORMATS[output.suffix.lower()]
        ):
            output.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, output)  # 原样交付，包含原始 EXIF、调色板等元数据。
        else:
            _save_output_image(output, translated, original_source=source)
            if qa is not None and output.suffix.lower() not in (".png", ".bmp"):
                translated, _ = load_source_image(output)
    if qa is not None:
        save(
            qa["path"],
            _qa_preview(original, translated, qa),
            ".webp",
            [cv2.IMWRITE_WEBP_QUALITY, QA_WEBP_QUALITY],
        )


def _preload_sheets(pages):
    """在主线程预解码本批全部图集 PNG，供多线程只读共享避免字典竞争。"""
    sheets = {}
    for job in pages:
        layers_path = job.get("layers")
        if not layers_path:
            continue
        with open(layers_path, encoding="utf-8") as file:
            layers = json.load(file)
        for paint in layers["overlays"]:
            sheet_path = paint["sheet"]
            if sheet_path not in sheets:
                sheets[sheet_path] = cv2.imdecode(
                    np.fromfile(str(sheet_path), dtype=np.uint8), cv2.IMREAD_UNCHANGED
                )
    return sheets


def text_output(args, _runtime):
    """批内页面级并行合成并复用预解码只读图集缓存。"""
    root = Path(args["root"])
    pages = args["pages"]
    sheets = _preload_sheets(pages)
    _run_pages(pages, lambda job: _write_text_output(root, job, sheets))


def _dispatch_extension(module_name, fn_name):
    """按需懒加载流程 ②/③ 共享原语模块，常规漫画路径零额外导入开销。"""

    def handler(args, runtime):
        module = __import__(module_name)
        return getattr(module, fn_name)(args, runtime)

    return handler


COMMANDS = {
    "scan": scan,
    "inspect_bubble_group": inspect_bubble_group,
    "inspect_page": inspect_page,
    "prepare": prepare,
    "edit_regions": edit_regions,
    "text_layout": text_layout,
    "text_output": text_output,
    "triage_sources": _dispatch_extension("triage", "triage_sources"),
    "ocr_batch": _dispatch_extension("triage", "ocr_batch"),
    "make_crop_sheet": _dispatch_extension("triage", "make_crop_sheet"),
    "build_compare": _dispatch_extension("triage", "build_compare"),
    "erase_batch": _dispatch_extension("erase", "erase_batch"),
    "render_styled": _dispatch_extension("typography", "render_styled"),
    "audit_residual": _dispatch_extension("audit", "audit_residual"),
    "audit_delivery": _dispatch_extension("audit", "audit_delivery"),
}


def send(**message):
    """标准输出每行一个事件。命令结果在所有推理任务结束后发送。"""
    print(
        json.dumps(message, ensure_ascii=False, allow_nan=False),
        file=control,
        flush=True,
    )


def main():
    """同一进程逐条处理命令，只有推理命令需要导入 ORT。"""
    runtime = None
    try:
        for line in sys.stdin:
            job = json.loads(line)
            if "runtime" in job and runtime is None:
                from ort_runtime import VisionRuntime

                runtime = VisionRuntime(**job["runtime"], send=send)
            result = COMMANDS[job["command"]](job["args"], runtime)
            if "runtime" in job and (summary := runtime.take_summary()):
                result["runtime"] = summary
            send(result=result)
    finally:
        if runtime is not None:
            runtime.close()


if __name__ == "__main__":
    # Agility SDK 会直接向文件描述符 1 写诊断。保留原管道发 JSON，再把原生日志转到 stderr。
    control = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    try:
        main()
    except Exception as error:
        traceback.print_exc()
        try:
            send(error=str(error))
        except OSError:  # 宿主已关闭管道时不再以 BrokenPipeError 覆盖原始异常。
            pass
        raise SystemExit(1) from error
