"""命令入口、页面编排、自动消字、纯拆分补丁复用与图像 IO。推理在同进程 `ort_runtime` 中执行。"""

import base64
import hashlib
import json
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
from PIL import Image

# 隔离模式不含脚本目录，从技能目录导入同包模块。
sys.path.insert(0, str(Path(__file__).resolve().parent))
import annotate
import fill
import layout
import ocr
import partition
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
QA_WEBP_QUALITY = 75  # 对齐看图宿主首档质量，尺寸和体积达标时可复用原字节。
PAGE_MAX_PIXELS = 100_000_000  # 与 src/shared/image-package.ts 的单页像素预算一致。
Image.MAX_IMAGE_PIXELS = PAGE_MAX_PIXELS
# 支持解码与写出的静态光栅扩展名及对应 Pillow 格式名。
SOURCE_FORMATS = {
    ".png": "PNG",
    ".jpg": "JPEG",
    ".jpeg": "JPEG",
    ".webp": "WEBP",
    ".bmp": "BMP",
    ".avif": "AVIF",
    ".gif": "GIF",
}
# EXIF Orientation 标签到 Pillow 旋正变换的映射。
EXIF_ORIENTATION_TRANSPOSE = {
    2: Image.Transpose.FLIP_LEFT_RIGHT,
    3: Image.Transpose.ROTATE_180,
    4: Image.Transpose.FLIP_TOP_BOTTOM,
    5: Image.Transpose.TRANSPOSE,
    6: Image.Transpose.ROTATE_270,
    7: Image.Transpose.TRANSVERSE,
    8: Image.Transpose.ROTATE_90,
}
GIF_ALPHA_THRESHOLD = 128  # GIF 导出二值透明的 alpha 切分门槛。
QA_CHECKER_SIZE = 16  # 透明图预览棋盘格单格边长（像素）。
INSPECT_NORM_SCALE = 1000  # 刻度定位参考图与手工多边形共用的归一化坐标上限。
INSPECT_GRID_MAJOR = 100  # 刻度参考图主网格间距（归一化单位）。
INSPECT_GRID_MINOR = 50  # 刻度参考图辅助网格间距（归一化单位）。
STROKE_CLOSE_RADIUS = 1  # 只闭合纯色底笔画内的像素级缺口，保留字间空隙。
BUBBLE_OVERFLOW_RADIUS = 4  # 气泡字框外探半径，触及泡外才交由 LaMa 补擦越界笔画。
BUBBLE_OVERMASK_RATIO = 0.85  # 笔画占比过高时，模型可能误选了泡底或光晕。
PARTIAL_BUBBLE_CONTAIN_RATIO = (
    0.90  # 早到小框几乎完全落入后续大框的面积占比门槛，用于识别半截重复残框。
)
EDIT_RING_RADIUS = 6  # 采样无框笔画或手工选区外环背景的半径（像素）。
RIDE_STROKE_DILATE = 1  # 骑泡无框真实笔画保护外扩像素，覆盖抗锯齿边缘。
RECLAIM_COLOR_TOL = 20  # 消字后气泡同色回补的通道色差容差。
RECLAIM_CLOSE_EXTRA = 2  # 消字回补上界闭运算相对气泡内缩半径的额外余量（像素）。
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
    expected = SOURCE_FORMATS.get(Path(path).suffix.lower())
    if expected is None:
        raise ValueError(f"Unsupported image source format: {path}")
    with Image.open(path, formats=[expected]) as source:
        if getattr(source, "n_frames", 1) > 1:
            raise ValueError(f"Animated image is unsupported: {path}")
        if source.width * source.height > PAGE_MAX_PIXELS:
            raise ValueError("Image pixel budget exceeded")
        if orientation is None:
            orientation = source.getexif().get(274, 1)
            if orientation not in range(1, 9):
                orientation = 1
        transpose = EXIF_ORIENTATION_TRANSPOSE.get(orientation)
        image = source.transpose(transpose) if transpose is not None else source
        if image.mode.startswith("I;16"):
            # Pillow 将 16 位灰度直接转 RGB 会截断到 255；手动右移 8 位并保留 tRNS 透明色键。
            samples = np.asarray(image, dtype=np.uint16)
            gray = (samples >> 8).astype(np.uint8)
            transparent = image.info.get("transparency")
            if transparent is not None:
                covered = samples == transparent
                if np.any(covered):
                    bgra = cv2.cvtColor(gray, cv2.COLOR_GRAY2BGRA)
                    bgra[covered, 3] = 0
                    return bgra, orientation
            return cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR), orientation
        if image.has_transparency_data:
            rgba = image.convert("RGBA")
            order = (
                cv2.COLOR_RGBA2BGRA
                if rgba.getchannel("A").getextrema()[0] < 255
                else cv2.COLOR_RGBA2BGR
            )
            return cv2.cvtColor(np.asarray(rgba), order), orientation
        return cv2.cvtColor(
            np.asarray(image.convert("RGB")), cv2.COLOR_RGB2BGR
        ), orientation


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


@dataclass(slots=True)
class _RawBubble:
    """扫描阶段单个已占位气泡的内缩半径、紧裁框、面积与当前覆盖的 OCR 下标集合。"""

    inset: int  # 按原始外接尺寸计算的外缘内缩像素半径。
    box: tuple[int, int, int, int]  # 在 raw_occupied 中的外接框 `(x, y, w, h)`。
    area: int  # 当前占有的原始像素数。
    hits: set[int]  # 当前占有像素覆盖的 OCR 下标集合。


def _scan_bubble_masks(raw_masks, supports, raw_records, shape):
    """清理单泡碎片与无字空泡、执行嵌套小泡与半截重复残框的对称让渡，再沿气泡外边界统一内缩。"""
    raw_occupied = np.zeros(shape, np.uint16)  # 原始未内缩气泡占位编号图。
    raw_bubbles: dict[int, _RawBubble] = {}
    for owner, (_, raw_mask) in enumerate(raw_masks, 1):
        filled = partition.keep_major_mask(fill.fill_holes(raw_mask))
        bx, by, bw, bh = cv2.boundingRect(filled)
        if not bw or not bh:
            continue
        sub = filled[by : by + bh, bx : bx + bw]
        hit_ids = partition.covered_ocr_ids(sub, (bx, by), supports)
        if not hit_ids:
            continue
        roi = np.s_[by : by + bh, bx : bx + bw]
        existing = raw_occupied[roi]
        sub_mask = sub > 0
        j_area = int(np.count_nonzero(sub_mask))
        # 两种对称让渡：
        # 1) 嵌套独立小泡：新泡更小，且双方各自承托独立文字，保留内嵌小泡边界；
        # 2) 半截重复残框：旧泡更小、几乎完全落入新泡内、文字被新泡真包含且切穿新泡独有文字核，
        #    交由完整大泡整片收回，再由下游 `partition.split_bubble` 沿物理轮廓分格。
        yielded = set()
        for prev_raw in np.unique(existing[sub_mask]):
            prev = int(prev_raw)
            if not prev:
                continue
            item = raw_bubbles[prev]
            extra_hits = hit_ids - item.hits
            if not extra_hits:
                continue
            prev_only = item.hits - hit_ids
            if j_area < item.area and prev_only:
                yielded.add(prev)
            elif (
                item.area < j_area
                and not prev_only
                and int(np.count_nonzero((existing == prev) & sub_mask))
                >= item.area * PARTIAL_BUBBLE_CONTAIN_RATIO
            ):
                extra_cores = partition.core_mask(
                    sub_mask.shape, [raw_records[i] for i in extra_hits], (bx, by)
                )
                if np.any((existing == prev) & (extra_cores > 0)):
                    yielded.add(prev)
        claim_mask = sub_mask & (
            (existing == 0)
            if not yielded
            else ((existing == 0) | np.isin(existing, list(yielded)))
        )
        cleaned = partition.keep_major_mask(claim_mask.astype(np.uint8) * 255)
        if not np.any(cleaned):
            continue
        cleaned_mask = cleaned > 0
        cx, cy, cw, ch = cv2.boundingRect(cleaned)
        cleaned_area = int(np.count_nonzero(cleaned_mask))
        own_hits = (
            hit_ids
            if cleaned_area == j_area
            else partition.covered_ocr_ids(
                cleaned[cy : cy + ch, cx : cx + cw],
                (bx + cx, by + cy),
                supports,
                hit_ids,
            )
        )
        if not own_hits:
            continue  # 被高置信度大泡扣减后仅剩无字残片，避免影响外缘内缩与邻泡占位。
        # existing 是 raw_occupied[roi] 的视图，须在写回 owner 前记录被夺走像素的旧泡。
        taken_prevs = (
            {int(prev) for prev in np.unique(existing[cleaned_mask]) if prev in yielded}
            if yielded
            else ()
        )
        raw_occupied[roi][cleaned_mask] = owner
        raw_bubbles[owner] = _RawBubble(
            inset=fill.inset_radius(bw, bh),
            box=(bx + cx, by + cy, cw, ch),
            area=cleaned_area,
            hits=own_hits,
        )
        for prev in taken_prevs:
            item = raw_bubbles[prev]
            px, py, pw, ph = item.box
            p_roi = np.s_[py : py + ph, px : px + pw]
            p_remain = (raw_occupied[p_roi] == prev).astype(np.uint8) * 255
            p_cleaned = partition.keep_major_mask(p_remain)
            raw_occupied[p_roi][(p_remain > 0) & (p_cleaned == 0)] = 0
            if not np.any(p_cleaned):
                del raw_bubbles[prev]
                continue
            nx, ny, nw, nh = cv2.boundingRect(p_cleaned)
            p_sub = p_cleaned[ny : ny + nh, nx : nx + nw]
            new_hits = partition.covered_ocr_ids(
                p_sub, (px + nx, py + ny), supports, item.hits
            )
            if not new_hits:
                raw_occupied[p_roi][p_cleaned > 0] = 0
                del raw_bubbles[prev]
                continue
            raw_bubbles[prev] = _RawBubble(
                inset=item.inset,
                box=(px + nx, py + ny, nw, nh),
                area=int(np.count_nonzero(p_sub)),
                hits=new_hits,
            )

    occupied = np.zeros(shape, np.uint16)  # 外缘内缩后的最终气泡归属编号图。
    bubble_masks = {}  # owner -> (x, y, w, h, 紧裁二值掩码)。
    if not raw_bubbles:
        return occupied, bubble_masks
    # 沿所有有效气泡联合外边界统一内缩，使相邻/嵌套气泡的共享切口保持零缝隙。
    outer_dist = fill.inner_distance(raw_occupied)
    for owner, item in raw_bubbles.items():
        rx, ry, rw, rh = item.box
        roi = np.s_[ry : ry + rh, rx : rx + rw]
        inner = partition.keep_major_mask(
            ((raw_occupied[roi] == owner) & (outer_dist[roi] > item.inset)).astype(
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
    return occupied, bubble_masks


def scan_page(spec, root, runtime):
    """执行单页文字检测、气泡分割、轮廓分格、无框归并及识图预览生成。"""
    page_id = spec["pageId"]
    original, orientation = load_source_image(root / spec["original"])  # 旋正原图。
    image, _ = _inference_view(original)  # 供分割与检测共享的 3 通道 BGR 推理视图。
    height, width = image.shape[:2]
    # 同页并发提交气泡分割与文字检测，让主通道推理与本页 CPU 后处理无缝重叠。
    tensor = model_input(image)
    bubble_future = runtime.submit("bubble", tensor)
    det_future = runtime.submit("detection", ocr.image_detection_input(image))
    raw, proto = bubble_future.result()
    probability = det_future.result()[0, 0]
    raw_records = ocr.image_detection_records(probability, height, width)
    supports = partition.ocr_supports(raw_records, (height, width))
    occupied, bubble_masks = _scan_bubble_masks(
        postprocess(raw, proto, (height, width), tensor.shape[2:]),
        supports,
        raw_records,
        (height, width),
    )

    detected = [
        {
            **record,
            "owner": partition.owner_for_text(support, occupied),
            "textBoxId": f"t{index:04d}",
        }
        for index, (record, support) in enumerate(
            zip(raw_records, supports, strict=True), 1
        )
    ]
    by_owner = {}
    for record in detected:
        owner = record["owner"]
        if owner is not None:
            by_owner.setdefault(owner, []).append(record)

    # 扫描阶段保留完整纯净的气泡物理掩码，跨区避让统一收口到 prepare 阶段。
    groups = [
        ("bubble", members, (bx, by), sub_bubble)
        for owner, (bx, by, _bw, _bh, sub_bubble) in bubble_masks.items()
        if (members := by_owner.get(owner))
    ]
    outside = [record for record in detected if record["owner"] is None]
    for members in layout.group_unframed(outside, image):
        sizes = [min(layout.box_size(record["coreBox"])) for record in members]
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
        dilated = fill.dilate_circle(sub, padding)
        groups.append(("unframed", members, (x0, y0), dilated))
    # 参考图和切片共用阅读序编号。分镜无法切开时按定宽的 `textBoxId` 恢复检测顺序。
    groups.sort(key=lambda group: min(line["textBoxId"] for line in group[1]))
    directions = [layout.text_direction(members) for _, members, _, _ in groups]
    vertical = directions.count("vertical-rl")
    direction = "rtl" if vertical * 2 >= len(groups) else "ltr"
    boxes = [
        (kind, (x, y, mask.shape[1], mask.shape[0])) for kind, _, (x, y), mask in groups
    ]
    order = layout.page_group_order(boxes, image, direction)

    candidates = []  # 分格后的最终候选区清单。
    preview_masks = {}  # 按 `regionId` 缓存内存紧裁气泡掩码，避免预览阶段回读磁盘。
    for index, group_index in enumerate(order, 1):
        kind, members, origin, selection = groups[group_index]
        group_id = f"r{index:04d}"
        parts = (
            partition.split_bubble(selection, origin, members, directions[group_index])
            if kind == "bubble"
            else []
        )
        for child, ((ox, oy), area, lines) in enumerate(
            parts or [(origin, selection, members)], 1
        ):
            rid = f"{group_id}-{child}" if len(parts) > 1 else group_id
            candidate = layout.build_candidate(rid, group_id, kind, lines)
            x, y, w, h = cv2.boundingRect(area)
            cropped = area[y : y + h, x : x + w]
            save(
                root / "areas" / page_id / f"{rid}.png",
                cropped,
                parameters=_MASK_PNG_PARAMS,
            )
            if kind == "bubble":
                preview_masks[rid] = cropped
            candidates.append({**candidate, "area": [ox + x, oy + y, w, h]})
    layout.inherit_unframed_align(candidates)  # 拆出的单行标题沿用同页左对齐基线。
    del image  # 4 通道透明图推理视图已用毕，提前释放再铺棋盘格生成预览。
    page = dict(
        spec, width=width, height=height, orientation=orientation, candidates=candidates
    )
    # 零候选页跳过透明棋盘格铺底，直接输出空预览索引。
    preview_image = _matte_checker(original) if candidates else None
    preview_entry = annotate.build_page_preview(
        root, page, preview_image, preview_masks
    )
    return (
        page,
        {
            "pageId": page_id,
            "relativePath": page["relativePath"],
            "width": width,
            "height": height,
            "regionsCount": len(candidates),
        },
        preview_entry,
    )


def scan(args, runtime):
    """整批共享检测与气泡分割会话，单页流水线并发完成检测与预览生成。"""
    root = Path(args["output"])
    annotated_dir = root / annotate.ANNOTATED_DIR  # 预览与索引输出目录。
    annotated_dir.mkdir(parents=True, exist_ok=True)
    results = _run_pages(
        args["pages"],
        lambda page: scan_page(page, root, runtime),
        max_workers=_INFERENCE_PAGE_WORKERS,
    )
    pages = [page for page, _, _ in results]  # 按输入页序汇总的扫描元数据。
    preview_entries = [entry for _, _, entry in results]  # 按页序汇总的预览索引条目。
    (root / "scan.json").write_text(
        json.dumps(pages, ensure_ascii=False), encoding="utf-8"
    )
    (annotated_dir / "index.json").write_text(
        json.dumps({"pages": preview_entries}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return {
        "pages": [diagnostics for _, diagnostics, _ in results],
        "annotatedPages": sum(1 for entry in preview_entries if entry["refFile"]),
        "sheetCount": sum(len(entry["sheetFiles"]) for entry in preview_entries),
    }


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
    if omit_unchanged and not changed.any():
        return None  # LaMa 未改变笔画时，成图保留原文。
    return _write_patch(root, page_id, region_id, repaired, changed, origin, mask)


def _write_patch(root, page_id, region_id, repaired, changed, origin, area):
    """新消字和纯拆分共用补丁编码。无色差时保留一个空像素，区别于消字失败。"""
    x, y, w, h = cv2.boundingRect(changed.astype(np.uint8))
    if not w:
        x, y, _, _ = cv2.boundingRect(area)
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


def _alpha_text_mask(image, area, local):
    """OCR 框可能切掉字缘，在已分配的区域内沿可见笔画补齐。"""
    foreground = (image[:, :, 3] > 0) & (area > 0)
    return partition.keep_connected(foreground, local) | (local.astype(np.uint8) * 255)


def _inpaint(
    image,
    inference,
    origin,
    mask,
    target,
    runtime,
    *,
    filled=None,
    fill_surface=None,
    transition_width=fill.TRANSITION_WIDTH,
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
        else fill.render_fill(
            image,
            filled | mask,
            fill_surface,
            transition_width=transition_width,
        )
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
class _PatchPlan:
    """单个物理区域的消字覆盖范围与同色回补元数据。"""

    region: dict  # 区域清单项，写回 patch 并在回补净增时更新 box。
    mask: np.ndarray  # 本物理区域在组窗口内的独立消字覆盖掩码。
    index: int  # 在 layout_occupied 中的区域编号。
    lines: list  # 本物理区域的原始 OCR 行，用于构造己方文字核证据。


@dataclass(slots=True)
class _GroupRepair:
    """同组共用一套局部坐标和修复结果，各物理区域只保存自己覆盖的像素。"""

    window: tuple[slice, slice]  # 原图上的组窗口，包含 OCR 框和分割上下文。
    target: np.ndarray | None  # 透明底清零，其余背景提供代表色或修复后的透明度。
    surface: np.ndarray | None  # 供 `render_fill` 使用的纯色标量或 1D 平滑表面。
    bubble: bool  # 仅气泡参与消字后同色安全回补。
    whole_fill: (
        bool  # 气泡采用直接填充（纯色/保外晕/1D 渐变）时，LaMa 仍需看到泡内边缘。
    )
    opaque_only: bool  # 4 通道实底图回补须同步约束 alpha == 255。
    fill_transition: float = fill.TRANSITION_WIDTH  # 填充边缘向内平滑混合宽度。
    filled: np.ndarray | None = None  # 需要直接填色的部分。
    lama: np.ndarray | None = None  # 需要 LaMa 修复的部分。
    whole: tuple[dict, tuple[dict, ...]] | None = None  # 多子格整泡及全部物理子格引用。
    patches: list[_PatchPlan] = field(
        default_factory=list
    )  # 各物理区域及其独立覆盖范围。

    def add(self, region, index, lines, *, filled=None, lama=None):
        """只在合并多个掩码时分配新画布，单区直接复用原掩码。"""
        if filled is not None:
            self.filled = filled if self.filled is None else self.filled | filled
        if lama is not None:
            self.lama = lama if self.lama is None else self.lama | lama
        mask = filled if filled is not None else lama
        if filled is not None and lama is not None:
            mask = filled | lama  # 泡内填色与越界笔画属于同一个物理补丁。
        self.patches.append(_PatchPlan(region, mask, index, lines))

    @property
    def origin(self):
        """掩码与补丁共用的原图左上角。"""
        return self.window[1].start, self.window[0].start

    def save(self, ctx, repaired):
        """未改变像素的纯模型修复保留空补丁，让成图报告消字失败。"""
        for item in self.patches:
            item.region["patch"] = _save_patch(
                ctx.output,
                ctx.page_id,
                item.region["regionId"],
                ctx.original[self.window],
                repaired,
                item.mask,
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
    layout_occupied: np.ndarray  # 排版保护文字核与骑泡无框真实笔画归属。
    writing: np.ndarray  # 已分配的排版区，气泡先于无框文字占位。
    bubbles: np.ndarray  # 所有气泡（扣去骑泡无框笔画）及重分格保留区，禁止越界补擦。
    runtime: "VisionRuntime"  # 本地 ONNX 推理运行时。


def _protect_riding_unframed(
    inference,
    layout_occupied,
    candidates,
    bubble_candidates,
    raw_bubbles,
    runtime,
    *,
    reserved_ids=None,
):
    """对文字核踩进气泡的无框文字预分割真实笔画，写入 `layout_occupied` 并在常规路径缓存复用。"""
    shape = inference.shape[:2]
    bubble_ocr_boxes = None  # 仅命中骑泡无框时懒构建气泡 OCR 框掩码，避免空页分配。
    unframed_occupied = None  # 仅命中骑泡无框时分配，供气泡避让图扣出真实笔画。
    for candidate in candidates:
        if candidate["kind"] != "unframed":
            continue
        if reserved_ids is not None and candidate["regionId"] not in reserved_ids:
            continue
        index = candidate["index"]
        core_boxes = np.asarray(
            [line["coreBox"] for line in candidate["lines"]], np.int32
        )
        cx, cy, cw, ch = cv2.boundingRect(core_boxes.reshape(-1, 2))
        x0, y0 = max(0, cx), max(0, cy)
        x1, y1 = min(shape[1], cx + cw), min(shape[0], cy + ch)
        crop = np.s_[y0:y1, x0:x1]
        if not np.any((layout_occupied[crop] == index) & raw_bubbles[crop]):
            continue

        if bubble_ocr_boxes is None:
            bubble_ocr_boxes = partition.box_mask(
                shape,
                [line["box"] for item in bubble_candidates for line in item["lines"]],
            )
            unframed_occupied = np.zeros(shape, bool)

        window = _group_window([candidate], shape)
        origin = (window[1].start, window[0].start)
        boxes = np.asarray(
            [line["box"] for line in candidate["lines"]], np.int32
        ) - np.asarray(origin, np.int32)
        segmented = repair.text_mask(
            inference[window],
            boxes,
            lambda tensor: runtime.submit("text_mask", tensor).result(),
        )
        strokes = segmented.erase_in(inference[window].shape[:2])
        if reserved_ids is None:
            candidate["segmented"] = (
                segmented  # 缓存紧凑三通道分割结果，供常规路径自身 _plan_group 复用。
            )

        # 先清气泡 OCR 框阻断笔画沿黑框桥接到气泡内文字，再仅保留与自身文字核连通分量。
        local_core = partition.core_mask(strokes.shape, candidate["lines"], origin)
        clean = np.where(bubble_ocr_boxes[window] > 0, 0, strokes)
        stroke_components = partition.keep_connected(clean, local_core)

        owners_win = layout_occupied[window]
        if np.any(stroke_components):
            # 气泡内部改用像素级真实笔画替代粗糙的倾斜文字核，避免空白框角切伤气泡原文与空间。
            owners_win[(owners_win == index) & raw_bubbles[window]] = 0
            protect = (
                cv2.dilate(stroke_components, fill.ellipse(RIDE_STROKE_DILATE)) > 0
            )
            owners_win[protect & (owners_win == 0)] = index
        unframed_occupied[window] |= owners_win == index
    return unframed_occupied


def _reclaim_bubble_area(
    original_win,
    repaired_win,
    origin,
    item,
    cropped_area,
    *,
    opaque_only,
    bubble_writing_win,
    owners_win,
):
    """在消字完成图上回补与泡底同色连通的己方文字安全区；无净增时返回 `None`。"""
    left, top = origin
    rx, ry, rw, rh = item.region["box"]
    wh, ww = repaired_win.shape[:2]
    area = np.zeros((wh, ww), np.uint8)
    area[ry - top : ry - top + rh, rx - left : rx - left + rw] = cropped_area
    area_mask = area > 0

    own_core = partition.core_mask((wh, ww), item.lines, origin) > 0
    # 仅纳入己方文字核或真正发生显著色差的消字像素，纯白分镜沟槽上色差近零会自动滤除。
    seed_outside = own_core & ~area_mask
    patch_outside = (item.mask > 0) & ~area_mask
    if np.any(patch_outside):
        diff = np.max(
            np.abs(
                original_win[patch_outside].astype(np.int16)
                - repaired_win[patch_outside].astype(np.int16)
            ),
            axis=1,
        )
        erased = np.zeros_like(area_mask)
        erased[patch_outside] = diff > fill.COLOR_DISTANCE
        seed_outside |= erased
    if not np.any(seed_outside):
        return None

    sample_mask = (
        area_mask & (repaired_win[:, :, 3] == 255) if opaque_only else area_mask
    )
    inside = repaired_win[sample_mask]
    if len(inside) < fill.FLAT_MIN_SAMPLES:
        return None
    bg_color = np.rint(np.median(inside, axis=0)).astype(np.int16)
    inside_diff = np.max(np.abs(inside.astype(np.int16) - bg_color), axis=1)
    if float(np.mean(inside_diff <= RECLAIM_COLOR_TOL)) < fill.FLAT_COVERAGE:
        return None

    inset_r = fill.inset_radius(rw, rh)  # 沿用该泡尺寸对应的安全内缩距离。
    envelope = (
        cv2.morphologyEx(
            (area_mask | seed_outside).astype(np.uint8) * 255,
            cv2.MORPH_CLOSE,
            fill.ellipse(inset_r + RECLAIM_CLOSE_EXTRA),
        )
        > 0
    )  # 闭运算弥合内缩缝隙与笔画间隙，作为回补范围上界。
    same_color = (
        np.max(np.abs(repaired_win.astype(np.int16) - bg_color), axis=2)
        <= RECLAIM_COLOR_TOL
    )
    if opaque_only:
        same_color &= repaired_win[:, :, 3] == 255
    # 使用零边界腐蚀，贴近画布边沿时与外缘统一内缩保持一致。
    safe_color = (
        cv2.erode(
            same_color.astype(np.uint8) * 255,
            fill.ellipse(inset_r),
            borderType=cv2.BORDER_CONSTANT,
            borderValue=0,
        )
        > 0
    )  # 与非同色边框或画稿保持 inset_r 以上安全距离。
    forbidden = (bubble_writing_win & ~area_mask) | (
        (owners_win != 0) & (owners_win != item.index)
    )  # 禁止侵入其他气泡、重分格保留区与非本区文字核。
    if not np.any(envelope & safe_color & ~area_mask & ~forbidden):
        return None
    candidate = (area_mask | (envelope & safe_color)) & ~forbidden
    reclaimed = fill.fill_holes(partition.keep_connected(candidate, area_mask))
    reclaimed[forbidden] = 0
    reclaimed_mask = reclaimed > 0
    if not np.any(reclaimed_mask & ~area_mask):
        return None
    nx, ny, nw, nh = cv2.boundingRect(reclaimed)
    return (
        [left + nx, top + ny, nw, nh],
        reclaimed[ny : ny + nh, nx : nx + nw].copy(),
        reclaimed_mask,
    )


def _group_window(candidates, shape):
    """整组共用一个窗口，既容纳排版区，也容纳越界 OCR 框所需的最大分割留边。"""
    bounds = [candidate["area"] for candidate in candidates]
    boxes = [line["box"] for candidate in candidates for line in candidate["lines"]]
    x, y, w, h = cv2.boundingRect(np.asarray(boxes, np.int32).reshape(-1, 2))
    pad = repair.SEG_MAX_PAD
    bounds.append((x - pad, y - pad, w + 2 * pad, h + 2 * pad))
    x, y, w, h = layout.box_union(bounds)
    border = fill.CONTEXT_BORDER
    return np.s_[
        max(0, y - border) : min(shape[0], y + h + border),
        max(0, x - border) : min(shape[1], x + w + border),
    ]


def _text_colors(text_color, stroke_color):
    """封包和绘字共用颜色字段。未测到描边时须省略 `strokeColor`，由绘字端自动反色。"""
    colors = {"textColor": text_color}
    if stroke_color is not None:
        colors["strokeColor"] = stroke_color
    return colors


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
    # 在常规导入路径已提前滤除判空区域；仅重分格保留 `translate=false` 未选子格参与背景采样与占位。
    blocks = []
    for candidate in candidates:
        x, y, w, h = candidate["area"]
        part = np.s_[y - top : y - top + h, x - left : x - left + w]
        mask = candidate.pop("mask")  # 组内用完即释放扫描掩码。
        # 文字核与骑泡无框笔画优先于空白占位，其余空白按气泡、无框文字的顺序分配。
        owner = owners[part]
        writable = (owner == candidate["index"]) | ((owner == 0) & ~writing[part])
        layout_mask = np.where(writable, mask, 0)
        if bubble:
            own_core = partition.core_mask((h, w), candidate["lines"], (x, y))
            layout_mask = partition.keep_text_components(layout_mask, own_core)
        selection[part] |= layout_mask
        writing[part] |= layout_mask > 0
        pick = available.get(candidate["regionId"])
        if pick is not None:
            area = np.zeros_like(selection)
            area[part] = layout_mask
            blocks.append((candidate, pick, area))
    if not blocks:
        return [], None

    bubbles = ctx.bubbles[window]

    def segment(candidate):
        """统一走三通道 LGTextMask，一次推理同时拿齐消字、字芯与描边概率图。"""
        boxes = np.asarray(
            [line["box"] for line in candidate["lines"]], np.int32
        ) - np.asarray(origin, np.int32)
        return repair.text_mask(
            ctx.inference[window],
            boxes,
            lambda tensor: ctx.runtime.submit("text_mask", tensor).result(),
            large_dilate=not bubble,
        )

    def protected(index):
        """泡外补擦和无框消字都要避开气泡与其他区域的文字核。"""
        return bubbles | ((owners != 0) & (owners != index))

    segmented_map = {}  # 按物理区域保存三通道分割结果，供消字与取色共享。
    masks = {}  # 按物理区域保存已扣让保护区的消字笔画掩码。
    bg_selection = selection
    # 只有气泡会拆成子格。无框背景采样仅取紧贴 OCR 框外环，避免大外扩排版区带入远端画稿。
    if not bubble:
        index = candidates[0]["index"]
        segmented = candidates[0].pop("segmented", None) or segment(candidates[0])
        segmented_map[index] = segmented
        strokes = segmented.erase_in(selection.shape)
        foreign = protected(index)
        strokes[foreign] = 0
        occupied = occupied | strokes  # 保留整页占位图供邻组使用。
        # 从本区 OCR 实框外扩采样，避免大字笔画外扩 6px 冲不出 1.4x OCR 框导致样本不足。
        own_boxes = partition.box_mask(
            selection.shape,
            [
                np.asarray(line["box"], np.int32) - np.asarray(origin, np.int32)
                for line in candidates[0]["lines"]
            ],
        )
        ring = cv2.dilate(own_boxes, fill.ellipse(EDIT_RING_RADIUS))
        ring[foreign] = 0
        if np.count_nonzero((ring > 0) & (occupied == 0)) >= fill.FLAT_MIN_SAMPLES:
            bg_selection = ring
        else:
            bg_selection = selection | ring
        masks[index] = strokes

    bg = fill.analyze_background(image, bg_selection, occupied, bubble=bubble)
    group_strokes = None
    if bubble:
        # 全气泡统一跑三通道 LGTextMask，既供每格像素级取色，也供复杂底复判与泡外补擦复用。
        for candidate, _, _ in blocks:
            segmented_map[candidate["index"]] = segment(candidate)
        if bg.mode == "complex":
            # 只统计已选子格的可写区，避免重分格中的未选子格稀释笔画占比。
            selected = np.zeros_like(selection, bool)
            group_strokes = np.zeros_like(selection)
            for candidate, _, area in blocks:
                index = candidate["index"]
                strokes = segmented_map[index].erase_in(selection.shape)
                strokes[(area == 0) & protected(index)] = 0
                masks[index] = strokes
                group_strokes |= strokes
                selected |= area > 0
            if bg.opaque_only:
                selected &= image[:, :, 3] == 255
            inside = group_strokes[selected]
            if inside.size and np.mean(inside > 0) >= BUBBLE_OVERMASK_RATIO:
                # 模型误选整泡时不再信任泡外响应，仅允许在本子格内交由 LaMa 修复。
                for candidate, _, area in blocks:
                    masks[candidate["index"]] &= area
            elif inside.size:
                # 满字气泡的 OCR 框可能遮住全部底色，改用笔画间隙复判。
                bg = fill.analyze_background(image, selected, group_strokes, bubble=True)

    mode, target, opaque_only = bg.mode, bg.target, bg.opaque_only
    opaque = image[:, :, 3] == 255 if opaque_only else None
    whole_fill = bubble and mode in ("solid", "gradient")
    plan = _GroupRepair(
        window,
        target,
        bg.surface,
        bubble=bubble,
        whole_fill=whole_fill,
        opaque_only=opaque_only,
        fill_transition=(
            fill.CORE_TRANSITION_WIDTH if bg.core_only else fill.TRANSITION_WIDTH
        ),
    )
    entries = []  # 按组内阅读顺序返回区域清单、原文和裁好的排版区。

    def text_style(core_prob, stroke_prob, sample_region, sub_window=None):
        """子格与整泡统一由三通道 LGTextMask 概率图提取字芯与实色描边。"""
        text, stroke = fill.sample_text_style(
            image if sub_window is None else image[sub_window],
            core_prob,
            stroke_prob,
            region=sample_region,
            target=target,
            opaque_only=opaque_only,
        )
        return _text_colors(text, stroke)

    for candidate, pick, area in blocks:
        rid, index = candidate["regionId"], candidate["index"]
        lines = candidate["lines"]
        local = (ctx.nearby[window] == index) & (area > 0)
        if not np.any(local):
            raise ValueError(f"No writable text pixels in {rid}")
        bx, by, bw, bh = cv2.boundingRect(area)
        segmented = segmented_map[index]
        sw = segmented.window  # 仅在子格紧凑裁窗内取色与越界探测，避免扫描整组空白像素。
        strokes = masks.get(index)
        # 避开其他区域文字核，同时不裁伤气泡内缩边或骑泡越界笔画的描边。
        sub_owners = owners[sw]
        sample_region = ~((sub_owners != 0) & (sub_owners != index))
        region = {
            "regionId": rid,
            "kind": candidate["kind"],
            **layout.layout_fields(candidate),
            **text_style(segmented.core, segmented.stroke, sample_region, sw),
            "box": [left + bx, top + by, bw, bh],
            "patch": None,
        }
        message = pick.get("message")
        if not isinstance(message, str) or not message.strip():
            raise ValueError(f"Missing non-empty message for {rid}")
        record = {
            "pageId": ctx.page_id,
            "regionId": rid,
            "message": message,
        }
        cropped_layout = area[
            by : by + bh, bx : bx + bw
        ].copy()  # 避免排版区长期持有整组画布。
        entries.append((region, record, cropped_layout))

        if mode == "transparent":
            plan.add(region, index, lines, filled=_alpha_text_mask(image, area, local))
            continue
        fill_area = area
        if opaque_only:
            if not np.any(opaque & local):
                continue
            fill_area = np.where(
                opaque, area, 0
            )  # 保留实底图像的半透明边缘，不破坏排版掩码。

        if plan.whole_fill:
            if strokes is None:
                # 仅当 OCR 框外扩 BUBBLE_OVERFLOW_RADIUS 触及泡外才补擦，防止误擦邻近线稿。
                box_offset = np.array([left + sw[1].start, top + sw[0].start], np.int32)
                own_boxes = partition.box_mask(
                    segmented.erase.shape,
                    [np.asarray(line["box"], np.int32) - box_offset for line in lines],
                )
                edge = cv2.dilate(own_boxes, fill.ellipse(BUBBLE_OVERFLOW_RADIUS))
                if np.any((edge > 0) & ~bubbles[sw]):
                    strokes = segmented.erase_in(selection.shape)
            if strokes is not None:
                strokes[protected(index)] = 0  # 泡内直接填充，LaMa 只补越界笔画。
        elif not bubble and mode == "solid":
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

        if plan.whole_fill:
            if bg.core_only:
                # 仅腹地纯平的气泡保留外缘彩色内晕与黑边框，只填充同色内芯与泡内文字包络。
                text_area = occupied & fill_area
                if group_strokes is not None:
                    text_area = text_area | (group_strokes & fill_area)
                target_fill = fill.core_fill_mask(
                    image, fill_area, text_area, target, opaque_only=opaque_only
                )
                if not np.any(target_fill):
                    target_fill = fill_area
            else:
                target_fill = fill_area
            plan.add(region, index, lines, filled=target_fill, lama=strokes)
        elif strokes is not None:
            if mode == "solid":
                plan.add(
                    region, index, lines, filled=strokes
                )  # 只填笔画，保留周围画稿。
            else:
                plan.add(region, index, lines, lama=strokes)

    if bubble and len(blocks) == len(candidates) > 1:
        # 整泡复用子格的物理补丁与紧凑三通道概率图，只补充合并后的文字和版式。
        lines = [line for candidate in candidates for line in candidate["lines"]]
        group_core = np.zeros(selection.shape, np.float32)  # 合并全部子格字芯概率图。
        group_stroke = np.zeros(selection.shape, np.float32)  # 合并全部子格描边概率图。
        for c, _, _ in blocks:
            seg = segmented_map[c["index"]]
            np.maximum(group_core[seg.window], seg.core, out=group_core[seg.window])
            np.maximum(
                group_stroke[seg.window], seg.stroke, out=group_stroke[seg.window]
            )
        group_indices = [c["index"] for c, _, _ in blocks]
        # 与子格保持同一口径：仅避让非本组文字核，不按内缩 selection 裁伤贴边描边。
        whole_region = ~((owners != 0) & ~np.isin(owners, group_indices))
        colors = text_style(group_core, group_stroke, whole_region)
        regions, records, _ = zip(*entries)
        whole, record = _whole_bubble(
            ctx.page_id, candidates[0]["group"], regions, records, lines, colors
        )
        plan.whole = (whole, regions)
        entries.append((whole, record, None))

    return entries, plan if plan.patches else None


def _whole_bubble(page_id, group_id, regions, records, lines, colors):
    """整泡按物理顺序引用子格补丁，按阅读顺序拼接已裁决的原文。"""
    whole = {
        "regionId": group_id,
        "kind": "bubble",
        **layout.text_layout(lines),
        **colors,
        "box": layout.box_union([region["box"] for region in regions]),
        "patch": None,
        "parts": [region["regionId"] for region in regions],
    }
    record = {
        "pageId": page_id,
        "regionId": group_id,
        "message": layout.join_text_fragments(record["message"] for record in records),
    }
    return whole, record


def _repair_page(ctx, plans, bubble_layouts, bubble_writing):
    """汇总整页遮挡后逐组生成补丁，再在消字结果上回补纯平气泡同色安全区。"""
    context = ctx.occupied  # 取色结束后复用 OCR 实框掩码。
    for plan in plans:
        if plan.lama is not None:
            context[plan.window] |= plan.lama
        # 遮住溢出 OCR 框的笔画，保留直接填充气泡的内缘供 LaMa 还原边框。
        if plan.filled is not None and not plan.whole_fill:
            context[plan.window] |= plan.filled

    separate_writing = bubble_writing is not ctx.writing  # 存在无框组时才同步双占位图。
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
                    fill_surface=plan.surface,
                    transition_width=plan.fill_transition,
                    context_mask=context,
                    matte_bg=ctx.matte_bg,
                )
            except repair.InvalidInpaintOutput:
                # 自动消字可退回直接填色。没有填色的组保留空补丁，由成图报告失败。
                if plan.filled is None:
                    continue
        if repaired is None:
            repaired = fill.render_fill(
                image, plan.filled, plan.surface, transition_width=plan.fill_transition
            )
        plan.save(ctx, repaired)
        if not plan.bubble or plan.target is None:
            continue  # 无框区与全透明底不参与气泡同色回补。
        reclaimed_any = False
        bubble_writing_win = bubble_writing[plan.window]
        writing_win = ctx.writing[plan.window]
        owners_win = ctx.layout_occupied[plan.window]
        for item in plan.patches:
            if item.region["patch"] is None:
                continue  # 消字未改变像素时成图会回退原图，不扩张排版区。
            rid = item.region["regionId"]
            result = _reclaim_bubble_area(
                image,
                repaired,
                plan.origin,
                item,
                bubble_layouts[rid],
                opaque_only=plan.opaque_only,
                bubble_writing_win=bubble_writing_win,
                owners_win=owners_win,
            )
            if result is None:
                continue
            new_box, new_layout, gained_mask = result
            item.region["box"] = new_box
            bubble_layouts[rid] = new_layout
            bubble_writing_win |= gained_mask
            if separate_writing:
                writing_win |= gained_mask
            reclaimed_any = True
        if reclaimed_any and plan.whole is not None:
            whole, part_regions = plan.whole
            whole["box"] = layout.box_union([region["box"] for region in part_regions])


def _bubble_group(page, group_id):
    """按组取得原 OCR 框，供诊断和重分格共用。"""
    group = [
        candidate for candidate in page["candidates"] if candidate["group"] == group_id
    ]
    if not group or group[0]["kind"] != "bubble":
        raise ValueError(f"Unknown bubble group: {group_id}")
    if any(not candidate.get("lines") for candidate in group):
        raise ValueError("Bubble correction requires the original scan with OCR lines")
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
    """标注指定气泡组的 OCR 行框，保留整页原图参照并返回各行 `textBoxId` 与归一化 `boxNorm`。"""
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
    lines = []  # 目标气泡组内全部 OCR 行的编号与 `0~1000` 归一化外接框。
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
            lines.append(
                {
                    "textBoxId": line["textBoxId"],
                    "boxNorm": _norm_box(
                        cv2.boundingRect(np.asarray(line["coreBox"], np.int32)), w, h
                    ),
                }
            )
    return {"preview": save(Path(args["output"]), preview), "lines": lines}


def _partition_lines(group, parts):
    """按原始 OCR 行集合恢复子格身份。只改阅读顺序或拆回原格时沿用原编号。"""
    known = {line["textBoxId"]: line for c in group for line in c["lines"]}
    keys = [part["textBoxIds"] for part in parts]
    if any(not isinstance(ids, list) or not ids for ids in keys):
        raise ValueError("Expected a nonempty array of OCR boxes for each part")
    submitted = [key for ids in keys for key in ids]
    if len(submitted) != len(known) or set(submitted) != known.keys():
        raise ValueError("Assign every OCR box in the bubble group exactly once")

    group_id = group[0]["group"]
    original = {
        frozenset(line["textBoxId"] for line in c["lines"]): c["regionId"]
        for c in group
    }
    for ids in keys:
        rid = group_id if len(parts) == 1 else original.get(frozenset(ids))
        if rid is None:
            digest = hashlib.sha256(",".join(sorted(ids)).encode()).hexdigest()[:12]
            rid = f"{group_id}-qa-{digest}"
        yield rid, [known[key] for key in ids]


def _split_children(group, previous_parts, regions, candidates):
    """每个新格都只能来自一个旧格。缺少已选区域或待切补丁时要重新准备整组。"""
    old = (
        _partition_lines(group, previous_parts)
        if previous_parts is not None
        else ((c["regionId"], c["lines"]) for c in group)
    )
    parents = {line["textBoxId"]: rid for rid, lines in old for line in lines}
    children = {}
    for candidate in candidates:
        owners = {parents[line["textBoxId"]] for line in candidate["lines"]}
        if len(owners) != 1:
            return None
        rid = owners.pop()
        if rid not in regions or (rid in children and not regions[rid]["patch"]):
            return None
        children.setdefault(rid, []).append(candidate)
    return children


def _split_owners(origin, groups, mask):
    """人工分格失败时中止临时目录发布，避免重算消字覆盖已编辑的掩码。"""
    owners = partition.voronoi_owners(origin, [c["lines"] for c in groups], mask)
    if owners is None:
        raise ValueError("OCR cores overlap or fall outside the layout area")
    return owners


def _sample_split_text_style(
    original, inference, origin, layout_mask, lines, sibling_lines, runtime
):
    """在纯拆分所得子格上复用三通道 LGTextMask 提取字芯与实色描边，并避让兄弟子格文字核。"""
    ux0, uy0 = origin
    uh, uw = layout_mask.shape
    crop = original[uy0 : uy0 + uh, ux0 : ux0 + uw]
    boxes = np.asarray([line["box"] for line in lines], np.int32)
    occupied = partition.box_mask((uh, uw), boxes - [ux0, uy0])
    # 仅取代表底色亮度（空字芯兜底）与实底透明判定，跳过昂贵的腹地与 1D 渐变拟合。
    bg = fill.analyze_background(crop, layout_mask, occupied, bubble=False)
    segmented = repair.text_mask(
        inference,
        boxes,
        lambda tensor: runtime.submit("text_mask", tensor).result(),
        large_dilate=False,
    )
    sample_region = None
    if sibling_lines:
        sw = segmented.window
        # 避开同旧泡拆出的兄弟子格文字核，防止异色紧邻子格互相串色。
        sibling_core = partition.core_mask(
            segmented.core.shape, sibling_lines, (sw[1].start, sw[0].start)
        )
        sample_region = sibling_core == 0
    return fill.sample_text_style(
        original[segmented.window],
        segmented.core,
        segmented.stroke,
        region=sample_region,
        target=bg.target,
        opaque_only=bg.opaque_only,
    )


def _split_region(previous, output, page_id, original, inference, region, children, runtime):
    """在排版区与补丁的联合窗口内只分配一次像素，保留排版区外的补擦。"""
    patch = region["patch"]
    x, y, w, h = layout.box_union([region["box"], patch["box"]])
    origin = (x, y)
    left, top, width, height = region["box"]
    area = np.zeros((h, w), np.uint8)
    area[top - y : top - y + height, left - x : left - x + width] = _read_packaged_area(
        previous, page_id, region
    )
    owners = _split_owners(origin, children, area)

    pixels = np.zeros((h, w, 4), np.uint8)
    mask = np.zeros_like(area)
    px, py, pw, ph = patch["box"]
    patch_crop = np.s_[py - y : py - y + ph, px - x : px - x + pw]
    mask[patch_crop] = read_binary_mask(previous / patch["mask"], (ph, pw))
    pixels[patch_crop] = _read_patch_pixels(previous, patch)

    for index, child in enumerate(children, 1):
        rid = child["regionId"]
        mine = owners == index
        child_area = np.where(mine, area, 0)
        bx, by, bw, bh = cv2.boundingRect(child_area)
        save(
            _layout_area_path(output, page_id, rid),
            child_area[by : by + bh, bx : bx + bw],
            parameters=_MASK_PNG_PARAMS,
        )
        sibling_lines = [
            line
            for other in children
            if other is not child
            for line in other["lines"]
        ]  # 同旧泡内其余新子格的 OCR 行，供取色避让。
        color, stroke = _sample_split_text_style(
            original,
            inference,
            origin,
            child_area,
            child["lines"],
            sibling_lines,
            runtime,
        )
        yield {
            "regionId": rid,
            "kind": "bubble",
            **layout.layout_fields(child),
            **_text_colors(color, stroke),
            "box": [x + bx, y + by, bw, bh],
            "patch": _write_patch(
                output, page_id, rid, pixels, mine & (mask > 0), origin, child_area
            ),
        }


def _repartition_page(page, args, root, output, previous, runtime):
    """纯拆分只切现有材料。跨格重组、选区变化或待拆区域缺补丁时交给整组消字。"""
    target = args["repartition"]
    group_id = target["group"]
    page_id = page["pageId"]
    group = _bubble_group(page, group_id)
    candidates = []
    selected = {}
    parts = target["parts"]
    for part, (rid, lines) in zip(parts, _partition_lines(group, parts), strict=True):
        candidate = layout.build_candidate(rid, group_id, "bubble", lines)
        candidates.append(candidate)
        if part.get("translate", True):
            message = (
                part.get("message") if "message" in part else args["messages"].get(rid)
            )
            if not isinstance(message, str) or not message.strip():
                raise ValueError(
                    f"Repartitioned region {rid} requires non-empty part.message"
                )
            selected[rid] = {"message": message}

    # 上次纠错只决定文字归属。实际格界来自最新准备目录，不能从扫描掩码重建。
    regions = {r["regionId"]: r for r in args["regions"]}
    children = _split_children(group, args.get("previousParts"), regions, candidates)
    if children is None or len(selected) != len(candidates):
        area = _group_area(root, page, group)
        x, y, w, h = cv2.boundingRect(area)
        cropped = area[y : y + h, x : x + w]
        owners = _split_owners((x, y), candidates, cropped)
        for index, candidate in enumerate(candidates, 1):
            candidate.update(
                area=[x, y, w, h], mask=np.where(owners == index, cropped, 0)
            )
        start = page["candidates"].index(group[0])
        page["candidates"][start : start + len(group)] = candidates
        return selected, None

    # 按旧物理顺序写入临时目录。任一子格失败时由调用方整体丢弃。
    original = inference = None
    physical = []
    for rid, region in regions.items():
        if "parts" in region:
            continue  # 备用整泡没有独立材料。
        parts = children[rid]
        if len(parts) == 1:
            members = [_layout_area_path(previous, page_id, rid)]
            if region["patch"]:
                members.extend(
                    previous / region["patch"][key] for key in ("path", "mask")
                )
            for source in members:
                dest = output / source.relative_to(previous)
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, dest)
            physical.append(region)
        else:
            if original is None:
                original, _ = load_source_image(
                    root / page["original"], orientation=page["orientation"]
                )
                inference, _ = _inference_view(original)
            physical.extend(
                _split_region(
                    previous, output, page_id, original, inference, region, parts, runtime
                )
            )

    page["regions"] = physical
    records = [
        {"pageId": page_id, "regionId": rid, **pick} for rid, pick in selected.items()
    ]
    if len(records) > 1:
        lines = [line for c in candidates for line in c["lines"]]
        previous_whole = regions[group_id]
        colors = _text_colors(
            previous_whole["textColor"], previous_whole.get("strokeColor")
        )
        whole, record = _whole_bubble(
            page_id, group_id, page["regions"], records, lines, colors
        )
        page["regions"].append(whole)
        records.append(record)
    return selected, records


def _merge_unselected_bubble_parts(root, page_id, candidates, selected):
    """常规导入路径滤除判空候选项；多格气泡若部分有字、部分判空，将空子格并入最近已选子格防漏擦。"""
    kept = []
    for _, group_iter in groupby(candidates, key=lambda candidate: candidate["group"]):
        group = list(group_iter)
        chosen = [c for c in group if c["regionId"] in selected]
        if not chosen:
            continue
        dropped = [c for c in group if c["regionId"] not in selected]
        if dropped and group[0]["kind"] == "bubble":
            # 保持已选子格 regionId 不变以兼容 selected 与条目回填，仅吸收空子格掩码与 OCR 行。
            centers = {
                c["regionId"]: (
                    c["area"][0] + c["area"][2] * 0.5,
                    c["area"][1] + c["area"][3] * 0.5,
                )
                for c in chosen
            }  # 各已选子格的中心坐标，用于为判空子格就近归并。
            absorbed = {
                c["regionId"]: [c] for c in chosen
            }  # 目标子格待吸收的成员列表。
            for empty in dropped:
                ex = empty["area"][0] + empty["area"][2] * 0.5
                ey = empty["area"][1] + empty["area"][3] * 0.5
                nearest = min(
                    chosen,
                    key=lambda c: (
                        (ex - centers[c["regionId"]][0]) ** 2
                        + (ey - centers[c["regionId"]][1]) ** 2
                    ),
                )
                absorbed[nearest["regionId"]].append(empty)
            merged_chosen = []
            for target in chosen:
                members = absorbed[target["regionId"]]
                if len(members) == 1:
                    merged_chosen.append(target)
                    continue
                ux, uy, uw, uh = layout.box_union([m["area"] for m in members])
                merged_mask = np.zeros((uh, uw), np.uint8)  # 合并后的物理气泡掩码。
                merged_lines = []  # 合并后的全部 OCR 行，交由 build_candidate 重算版式。
                for member in members:
                    mx, my, mw, mh = member["area"]
                    m_mask = _read_candidate_mask(root, page_id, member)
                    merged_mask[my - uy : my - uy + mh, mx - ux : mx - ux + mw] |= (
                        m_mask
                    )
                    merged_lines.extend(member["lines"])
                updated = layout.build_candidate(
                    target["regionId"], target["group"], target["kind"], merged_lines
                )
                updated["area"] = [ux, uy, uw, uh]
                updated["mask"] = merged_mask
                merged_chosen.append(updated)
            chosen = merged_chosen
        kept.extend(chosen)
    return kept


def _prepare_page(page, selected, *, root, output, args, runtime):
    """首次准备整页，局部纠错则只生成目标组的替换材料。"""
    page_id = page["pageId"]
    target = args.get("repartition")
    repairing = target is not None and target["pageId"] == page_id
    if repairing:
        previous = Path(args["previous"])
        selected, records = _repartition_page(page, args, root, output, previous, runtime)
        if records is not None:
            page.pop("candidates")
            return records

    candidates = page.pop("candidates")
    if not selected.keys() <= {candidate["regionId"] for candidate in candidates}:
        raise ValueError(f"Unknown selected region on {page_id}")
    page["regions"] = []
    if not selected:
        return []
    # 非重分格路径在入口滤除识字判空噪点；同组多格气泡部分判空时合回相邻已选子格，防止漏擦原文。
    if not repairing:
        candidates = _merge_unselected_bubble_parts(root, page_id, candidates, selected)
    original, _ = load_source_image(
        root / page["original"], orientation=page["orientation"]
    )
    inference, matte_bg = _inference_view(original)
    shape = original.shape[:2]
    occupied, nearby, layout_occupied = partition.build_text_ownership(
        shape, candidates
    )
    writing = np.zeros(shape, bool)
    reserved_ids = None
    if repairing:
        reserved_ids = {region["regionId"] for region in args["reserved"]}
        for region in args["reserved"]:
            x, y, w, h = region["box"]
            mask = _read_packaged_area(previous, page_id, region)
            writing[y : y + h, x : x + w] |= mask > 0
    bubble_layouts = {}
    unframed_layouts = []
    grouped = [
        (order, group_id, list(group))
        for order, (group_id, group) in enumerate(
            groupby(candidates, key=lambda candidate: candidate["group"])
        )
    ]
    # 稳定排序让气泡先占位，输出仍按原扫描顺序回填到 `image.json`。
    grouped.sort(key=lambda item: item[2][0]["kind"] != "bubble")
    ordered_outputs = [[] for _ in grouped]

    # 先收集待处理气泡的原始掩码，再按需为骑泡无框预分割真实笔画并写入唯一避让源。
    raw_bubbles = np.zeros(shape, bool)
    bubble_candidates = []  # 待处理气泡列表，仅命中骑泡无框时懒构建 OCR 框掩码。
    for candidate in candidates:
        if repairing and candidate["group"] != target["group"]:
            continue  # 其余区域以已编辑的排版区为准。
        mask = _read_candidate_mask(root, page_id, candidate)
        candidate["mask"] = mask
        if candidate["kind"] == "bubble":
            x, y, w, h = candidate["area"]
            raw_bubbles[y : y + h, x : x + w] |= mask > 0
            bubble_candidates.append(candidate)
    unframed_occupied = (
        _protect_riding_unframed(
            inference,
            layout_occupied,
            candidates,
            bubble_candidates,
            raw_bubbles,
            runtime,
            reserved_ids=reserved_ids,
        )
        if bubble_candidates
        else None
    )
    # 气泡避让图扣除骑泡无框真实笔画，使骑泡手写字启用翻译时也能完整消字。
    bubbles = writing | (
        raw_bubbles & ~unframed_occupied
        if unframed_occupied is not None
        else raw_bubbles
    )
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
    bubble_writing = None  # 气泡全占位后、无框开始前拍快照，供回补互斥与无框扣让。
    for order, group_id, group in grouped:
        if repairing and group_id != target["group"]:
            continue
        if bubble_writing is None and group[0]["kind"] != "bubble":
            bubble_writing = writing.copy()
        entries, plan = _plan_group(ctx, group, selected)
        if plan is not None:
            plans.append(plan)
        for region, record, region_layout in entries:
            ordered_outputs[order].append((region, record))
            if region_layout is None:
                continue
            if region["kind"] == "unframed":
                unframed_layouts.append(
                    (region, region_layout, len(group[0]["lines"]) >= 2)
                )
            else:
                bubble_layouts[region["regionId"]] = region_layout
    if bubble_writing is None:
        bubble_writing = writing  # 本页无待处理无框组，直接复用 writing 零拷贝。
    _repair_page(ctx, plans, bubble_layouts, bubble_writing)
    for rid, region_layout in bubble_layouts.items():
        save(
            _layout_area_path(output, page_id, rid),
            region_layout,
            parameters=_MASK_PNG_PARAMS,
        )
    groups = [entries for entries in ordered_outputs if entries]
    page["regions"] = [region for entries in groups for region, _ in entries]
    # 气泡与文字核先保留归属，再按扫描顺序补回无框行间空白；正立顺排多行/列无框区保留外接矩形防凸包切角。
    for region, region_layout, multiline in unframed_layouts:
        x, y, w, h = region["box"]
        crop = np.s_[y : y + h, x : x + w]
        # 气泡同色回补可能吃掉相邻无框的空白外扩边，先同步扣除并紧裁外接框。
        if np.any(bubble_writing[crop] & (region_layout > 0)):
            trimmed = np.where(bubble_writing[crop], 0, region_layout)
            if np.any(trimmed):
                ux, uy, uw, uh = cv2.boundingRect(trimmed)
                region_layout = trimmed[uy : uy + uh, ux : ux + uw].copy()
                x, y, w, h = x + ux, y + uy, uw, uh
                region["box"] = [x, y, w, h]
                crop = np.s_[y : y + h, x : x + w]
        claimed = writing[crop]
        # 排版区已按非空掩码裁紧。正立多行/列顺排无框区直接使用整个矩形，单行/列走凸包防微斜死区扩框。
        available = ~claimed & (layout_occupied[crop] == 0)
        rect_flow = multiline and (
            region.get("align") == "start" or region.get("direction") == "vertical-rl"
        )
        if not rect_flow or region.get("angle"):
            points = cv2.findNonZero(region_layout)
            polygon = (
                np.rint(cv2.boxPoints(cv2.minAreaRect(points))).astype(np.int32)
                if rect_flow
                else cv2.convexHull(points)
            )
            envelope = np.zeros_like(region_layout)
            cv2.fillConvexPoly(envelope, polygon, 1)
            available &= envelope > 0
        region_layout[available] = 255
        claimed[available] = True
        save(
            _layout_area_path(output, page_id, region["regionId"]),
            region_layout,
            parameters=_MASK_PNG_PARAMS,
        )

    if "readingDirection" in args:
        # 同组子格与备用整泡始终一起移动，只重排条目，保留上方写入的物理区域顺序。
        boxes = [
            (
                entries[0][0]["kind"],
                layout.box_union([region["box"] for region, _ in entries]),
            )
            for entries in groups
        ]
        order = layout.page_group_order(
            boxes,
            inference,
            args["readingDirection"],
            page_id in args.get("spreadPageIds", ()),
        )
        groups = [groups[i] for i in order]
    return [record for entries in groups for _, record in entries]


def prepare(args, runtime):
    """从扫描结果准备封包条目、消字补丁与排版掩码，页间并行重叠 CPU 处理与修复推理。"""
    root, output = Path(args["root"]), Path(args["output"])
    pages = json.loads((root / "scan.json").read_text(encoding="utf-8"))
    direction = args.get("readingDirection")
    if "readingDirection" in args and direction not in ("rtl", "ltr"):
        raise ValueError("Expected readingDirection 'rtl' or 'ltr'")
    spreads = args.get("spreadPageIds", [])
    if not isinstance(spreads, list) or any(
        not isinstance(pid, str) for pid in spreads
    ):
        raise ValueError("Expected spreadPageIds to be an array of page IDs")
    if spreads:
        if not direction:
            raise ValueError("spreadPageIds requires readingDirection")
        ids = set(spreads)
        if len(ids) != len(spreads) or not ids <= {page["pageId"] for page in pages}:
            raise ValueError("Unknown or duplicate spread image page")
        args["spreadPageIds"] = ids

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
    page_records = _run_pages(
        jobs,
        lambda job: _prepare_page(
            job[0],
            job[1],
            root=root,
            output=output,
            args=args,
            runtime=runtime,
        ),
        max_workers=_INFERENCE_PAGE_WORKERS,
    )
    records = [record for entries in page_records for record in entries]
    return {
        "pages": pages,
        "records": records,
    }


def _distance_field(mask):
    """补零边后测量到区域外的距离，输出 Chromium 读取的 Float32 字节。"""
    distance = fill.inner_distance(mask)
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
                **layout.layout_fields(region),
                "kind": region["kind"],
                "size": [w, h],
                **_text_colors(region["textColor"], region.get("strokeColor")),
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


def _read_patch_pixels(root, patch):
    """纯拆分与成图都要求补丁为原尺寸 BGRA，透明度独立于覆盖掩码。"""
    pixels = cv2.imdecode(
        np.fromfile(str(root / patch["path"]), dtype=np.uint8), cv2.IMREAD_UNCHANGED
    )
    _, _, w, h = patch["box"]
    if pixels is None or pixels.dtype != np.uint8 or pixels.shape != (h, w, 4):
        raise ValueError("Invalid image patch")
    return pixels


def _compose_text(result, layers_path, root, sheets):
    """先应用全部消字补丁，再从图集切片叠字层，避免补丁盖住相邻译文。"""
    with open(layers_path, encoding="utf-8") as file:
        layers = json.load(file)
    for patch in layers["patches"]:
        pixels = _read_patch_pixels(root, patch)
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
    bg = fill.analyze_background(image, local_mask | ring, local_mask)
    return (left, top), image, local_mask, bg


def _erase_region_mask(
    original, inference, erase_mask, erase_mode, runtime, *, matte_bg
):
    """在原图上按整块消字掩码生成无接缝补丁，自动分流纯色填充、透明清零、轮廓填补与 LaMa。"""
    if erase_mode not in ("auto", "contour"):
        raise ValueError(f"Unsupported erase mode: {erase_mode}")
    origin, image, local_mask, bg = _crop_mask_context(original, erase_mask)
    effective_mask = local_mask
    if bg.opaque_only:
        effective_mask = np.where(image[:, :, 3] == 255, local_mask, 0)
        if not np.any(effective_mask):
            raise ValueError("No opaque pixels available to erase")
    if erase_mode == "contour" and bg.mode != "transparent":
        repaired = image.copy()
        sampled = fill.sample_ring_color(
            image, effective_mask, local_mask, bg.target, opaque_only=bg.opaque_only
        )
        repaired[effective_mask > 0] = sampled
    elif bg.mode == "complex":
        repaired = _inpaint(
            image,
            inference,
            origin,
            effective_mask,
            bg.target,
            runtime,
            matte_bg=matte_bg,
        )
    else:
        repaired = fill.render_fill(image, effective_mask, bg.target)
    return image, repaired, effective_mask, origin, bg


def _sample_manual_text_style(original, inference, mask, bg, runtime):
    """为手工新建区域复用三通道 LGTextMask 提取字芯与实色描边。"""
    img_h, img_w = original.shape[:2]
    # 用最小旋转外接矩形构造提示框，比轴对齐外接框更贴合倾斜多边形，避免框入周边无关文字。
    box = np.rint(cv2.boxPoints(cv2.minAreaRect(cv2.findNonZero(mask)))).astype(
        np.int32
    )
    box[:, 0] = np.clip(box[:, 0], 0, img_w - 1)
    box[:, 1] = np.clip(box[:, 1], 0, img_h - 1)
    segmented = repair.text_mask(
        inference,
        box[None],
        lambda tensor: runtime.submit("text_mask", tensor).result(),
    )
    return fill.sample_text_style(
        original[segmented.window],
        segmented.core,
        segmented.stroke,
        region=mask[segmented.window],
        target=bg.target,
        opaque_only=bg.opaque_only,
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
                crop_orig, repaired, eff_mask, origin, bg = _erase_region_mask(
                    original, inference, mask, erase_mode, runtime, matte_bg=matte_bg
                )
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
                stroke_color = spec.get("strokeColor")
                # 仅未手动指定字色时自动采样；调用方显式传 `strokeColor` 时优先保留。
                if text_color is None:
                    text_color, auto_stroke = _sample_manual_text_style(
                        original, inference, mask, bg, runtime
                    )
                    if stroke_color is None:
                        stroke_color = auto_stroke
                # 仅省略数值 0 / None，其余类型与 (-180, 180] 范围统一交由包契约校验。
                angle = spec.get("angle")
                if type(angle) in (int, float) and angle == 0:
                    angle = None
                region = {
                    "regionId": rid,
                    "kind": kind,
                    "direction": direction,
                    **_text_colors(text_color, stroke_color),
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
                        parent["box"] = layout.box_union(
                            [by_id[p]["box"] for p in parent["parts"]]
                        )

                if touched_erase:
                    erase_mask = _apply_mask_edit(
                        erase_mask, poly_mask, mode, "Erase", item_id
                    )

                if touched_erase or erase_mode is not None:
                    crop_orig, repaired, eff_mask, origin, _ = _erase_region_mask(
                        original,
                        inference,
                        erase_mask,
                        erase_mode or "auto",
                        runtime,
                        matte_bg=matte_bg,
                    )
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


def _qa_preview(original, translated, qa, *, y0, y1, label):
    """左侧保留原图，右侧标出未译/失败/极低字号区域；顶部附加高对比页眉条。"""
    height, width = y1 - y0, original.shape[1]
    scale = min(
        1,
        qa["maxEdge"] / (2 * width),
        (qa["maxEdge"] - annotate.PAGE_BANNER_H) / height,
    )
    size = (max(1, int(width * scale)), max(1, int(height * scale)))

    def preview_slice(image):
        """先切段再铺透明底和缩放，避免为整张条漫分配临时图。"""
        part = _matte_checker(image[y0:y1])
        return (
            cv2.resize(part, size, interpolation=cv2.INTER_AREA) if scale < 1 else part
        )

    left = preview_slice(original)
    right = left if translated is original else preview_slice(translated)
    concat = np.concatenate((left, right), axis=1)
    seg_trans = concat[
        :, size[0] :
    ]  # 只在拼图右半绘制，避免标记写回相邻切段共用的像素。
    # 仅保留与当前纵向切段有交集的标记框，并将纵坐标平移到切段局部空间。
    visible_marks = []
    for mark in qa["marks"]:
        mx, my, mw, mh = mark["box"]
        by0 = max(y0, my)
        by1 = min(y1, my + mh)
        if by1 <= by0:
            continue
        visible_marks.append({**mark, "box": [mx, by0 - y0, mw, by1 - by0]})
    marks = sorted(visible_marks, key=lambda m: QA_MARK_STYLES[m["level"]][0])
    for mark in marks:
        _, color, thickness, font_scale = QA_MARK_STYLES[mark["level"]]
        x, y, w, h = mark["box"]
        start = (round(x * scale), round(y * scale))
        end = (round((x + w - 1) * scale), round((y + h - 1) * scale))
        cv2.rectangle(seg_trans, start, end, color, thickness, cv2.LINE_AA)
        # 重分格编号含哈希，按实际字宽避开右缘。框顶空间不足时把标签放在框内。
        tag = mark["regionId"]
        (label_width, label_height), baseline = cv2.getTextSize(tag, 0, font_scale, 1)
        lx = max(0, min(start[0], size[0] - label_width))
        ly = (
            start[1] - baseline
            if start[1] >= label_height + baseline
            else start[1] + label_height
        )
        _draw_outlined_text(
            seg_trans, tag, (lx, min(ly, size[1] - baseline)), font_scale, color
        )
    return annotate.add_top_banner(concat, label)


def _save_output_image(file, image):
    """按目标扩展名编码 6 种静态光栅格式并保留透明通道（GIF 量化为二值透明）。"""
    output = Path(file)
    extension = output.suffix.lower()
    format = SOURCE_FORMATS.get(extension)
    if format in ("PNG", "BMP"):
        # 32 位 BMP 经 OpenCV 写出带显式 alpha 位掩码（BI_BITFIELDS），可被 Pillow 原样读回。
        save(output, image, extension)
        return
    transparent = image.shape[2] == 4
    if format == "JPEG":
        if transparent:
            raise ValueError("JPEG output requires an opaque image")
        save(output, image, ".jpg", [cv2.IMWRITE_JPEG_QUALITY, 95])
        return
    color = cv2.COLOR_BGRA2RGBA if transparent else cv2.COLOR_BGR2RGB
    rendered = Image.fromarray(cv2.cvtColor(image, color))
    if format == "WEBP":
        options = {"quality": 95}
    elif format == "AVIF":
        # AVIF 的质量参数同时作用于 alpha，含透明图使用 100 以避免覆盖边界失真。
        options = {"quality": 100 if transparent else 90, "subsampling": "4:4:4"}
    elif format == "GIF":
        options = {"optimize": False}
        palette = rendered.convert("RGB")
        if transparent:
            mask = rendered.getchannel("A").point(
                lambda alpha: 255 if alpha < GIF_ALPHA_THRESHOLD else 0
            )
            if mask.getbbox():
                palette.paste(0, mask=mask)
                palette = palette.quantize(colors=255)
                palette.paste(255, mask=mask)
                options["transparency"] = 255
        rendered = palette
    else:
        raise ValueError(f"Unsupported image output format: {file}")
    output.parent.mkdir(parents=True, exist_ok=True)
    rendered.save(output, format=format, **options)  # 整册由调用方从暂存目录原子发布。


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
            and SOURCE_FORMATS[source.suffix.lower()]
            == SOURCE_FORMATS[output.suffix.lower()]
        ):
            output.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, output)  # 原样交付，包含原始 EXIF、调色板等元数据。
        else:
            _save_output_image(output, translated)
            if qa is not None and output.suffix.lower() not in (".png", ".bmp"):
                translated, _ = load_source_image(output)
    if qa is not None:
        for seg in qa["segments"]:
            save(
                seg["path"],
                _qa_preview(
                    original,
                    translated,
                    qa,
                    y0=seg["y0"],
                    y1=seg["y1"],
                    label=seg["label"],
                ),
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


# 供 Node inference.mjs 经 stdin 分发的图像命令表。
COMMANDS = {
    "scan": scan,
    "inspect_bubble_group": inspect_bubble_group,
    "inspect_page": inspect_page,
    "prepare": prepare,
    "edit_regions": edit_regions,
    "text_layout": text_layout,
    "text_output": text_output,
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
