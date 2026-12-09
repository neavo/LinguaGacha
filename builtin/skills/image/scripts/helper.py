"""区域检测、自动消字、文字分区与离线归档。推理由同包推理 Worker 执行。"""

import base64
import hashlib
import json
import math
import shutil
import sys
import threading
import traceback
from itertools import groupby
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

# 隔离模式不含脚本目录，从技能目录导入同包模块。
sys.path.insert(0, str(Path(__file__).resolve().parent))
import ocr
from channel import Channel
import fill
import repair

cv2.setNumThreads(1)
IMAGE_SIZE, MODEL_STRIDE = 1600, 32
CONF, IOU, MAX_DET, MAX_NMS = 0.25, 0.7, 300, 30000
UNFRAMED_PADDING_RATIO = 0.5
SCAN_PREVIEW_EDGE = 1600
TEXT_MARGIN = 2
QA_WEBP_QUALITY = 85
PAGE_MAX_PIXELS = 100_000_000  # 与 src/shared/image-package.ts 的单页像素预算一致。
Image.MAX_IMAGE_PIXELS = PAGE_MAX_PIXELS
SOURCE_FORMATS = {
    ".png": "PNG",
    ".jpg": "JPEG",
    ".jpeg": "JPEG",
    ".webp": "WEBP",
    ".bmp": "BMP",
    ".avif": "AVIF",
    ".gif": "GIF",
}
EXIF_ORIENTATION_TRANSPOSE = {
    2: Image.Transpose.FLIP_LEFT_RIGHT,
    3: Image.Transpose.ROTATE_180,
    4: Image.Transpose.FLIP_TOP_BOTTOM,
    5: Image.Transpose.TRANSPOSE,
    6: Image.Transpose.ROTATE_270,
    7: Image.Transpose.TRANSVERSE,
    8: Image.Transpose.ROTATE_90,
}
GIF_ALPHA_THRESHOLD = 128
QA_CHECKER_SIZE = 16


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


def inference_image(image):
    """为推理和诊断图提供 3 通道 BGR 视图；4 通道透明图按可见像素亮度自动选深/浅反差衬底。"""
    if image.shape[2] == 3:
        return image
    visible = image[:, :, 3] > fill.TRANSPARENT_ALPHA_MAX
    pixels = image[:, :, :3][visible]
    light = len(pixels) and fill.median_luma(pixels) >= 128
    return _matte(image, 20 if light else 240)


def save(file, image, extension=".png", parameters=()):
    """编码成功后写出磁盘并返回解析路径。"""
    ok, data = cv2.imencode(extension, image, parameters)
    if not ok:
        raise ValueError(f"Image encoding failed: {extension}")
    output = Path(file)
    output.parent.mkdir(parents=True, exist_ok=True)
    data.tofile(str(output))
    return str(output.resolve())


def forward(channel, kind, data):
    """恢复气泡模型张量并校验通道长度。"""
    header, payload = channel.request(kind, data).result()
    values = np.frombuffer(payload, np.float32)
    results, offset = [], 0
    for shape in header["shapes"]:
        count = math.prod(shape)
        results.append(values[offset : offset + count].reshape(shape))
        offset += count
    if offset != len(values):
        raise ValueError("Invalid image model response")
    return results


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
            dict(box=box.tolist(), score=float(scores[i])),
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


def detect_text(image, channel):
    """整页等比缩放到 1280 像素预算后检测一次。"""
    tensor = ocr.image_detection_input(image)
    (probability,) = forward(channel, "detection", tensor)
    return ocr.image_detection_records(probability, *image.shape[:2])


def recognize_text(image, box, channel):
    """从原图裁字，竖排逆时针旋转后按高 48 像素识别。"""
    points = np.asarray(box, np.float32)
    x0 = max(0, math.floor(points[:, 0].min()))
    y0 = max(0, math.floor(points[:, 1].min()))
    x1 = min(image.shape[1], math.ceil(points[:, 0].max()))
    y1 = min(image.shape[0], math.ceil(points[:, 1].max()))
    crop = image[y0:y1, x0:x1]
    if not crop.size:
        return "", 0.0
    if crop.shape[0] > crop.shape[1]:
        crop = cv2.rotate(crop, cv2.ROTATE_90_COUNTERCLOCKWISE)
    tensor = ocr.recognition_input(crop)
    header, payload = channel.request("recognition", tensor).result()
    if payload:
        raise ValueError("Recognition response must not contain a payload")
    text = header.get("text")
    if not isinstance(text, str):
        raise ValueError("Invalid recognition response")
    return text.strip()


def box_metrics(box):
    """返回 OCR 框的轴对齐范围和按倾角区分的横、竖边长。"""
    points = np.asarray(box, np.float32)
    xs, ys = points[:, 0], points[:, 1]
    e0, e1 = points[1] - points[0], points[3] - points[0]
    len0, len1 = float(np.linalg.norm(e0)), float(np.linalg.norm(e1))
    # 按 x 排序的首边可能落在竖边，方向由边的倾角决定。
    width, height = (
        (len0, len1) if abs(float(e0[0])) >= abs(float(e0[1])) else (len1, len0)
    )
    return (
        float(xs.min()),
        float(ys.min()),
        float(xs.max()),
        float(ys.max()),
        width,
        height,
    )


def interval_gap(a0, a1, b0, b1):
    return max(0.0, max(a0, b0) - min(a1, b1))


def interval_overlap(a0, a1, b0, b1):
    return max(0.0, min(a1, b1) - max(a0, b0))


def text_angle(box):
    """返回 OCR 框长轴在 [0, 180) 内的无向倾角。"""
    points = np.asarray(box, np.float32)
    e0, e1 = points[1] - points[0], points[3] - points[0]
    edge = e0 if np.linalg.norm(e0) >= np.linalg.norm(e1) else e1
    return math.degrees(math.atan2(float(edge[1]), float(edge[0]))) % 180


def adjacent_text(left, right):
    """按方向、投影、间距与短边尺度判断两个无框文字框是否同组。"""
    lx0, ly0, lx1, ly1, lw, lh = box_metrics(left["box"])
    rx0, ry0, rx1, ry1, rw, rh = box_metrics(right["box"])
    left_vertical, right_vertical = lh > lw * 1.5, rh > rw * 1.5
    angle = abs(text_angle(left["box"]) - text_angle(right["box"]))
    if left_vertical != right_vertical or min(angle, 180 - angle) > 15:
        return False
    short_left, short_right = min(lw, lh), min(rw, rh)
    if max(short_left, short_right) > max(1.0, min(short_left, short_right)) * 2:
        return False
    if left_vertical:
        along = interval_overlap(ly0, ly1, ry0, ry1) / max(
            1.0, min(ly1 - ly0, ry1 - ry0)
        )
        return along >= 0.5 and interval_gap(lx0, lx1, rx0, rx1) <= max(lw, rw) * 1.5
    same_line = (
        interval_overlap(ly0, ly1, ry0, ry1) / max(1.0, min(ly1 - ly0, ry1 - ry0))
        >= 0.5
        and interval_gap(lx0, lx1, rx0, rx1) <= max(lh, rh) * 1.5
    )
    stacked = (
        interval_overlap(lx0, lx1, rx0, rx1) / max(1.0, min(lx1 - lx0, rx1 - rx0))
        >= 0.3
        and interval_gap(ly0, ly1, ry0, ry1) <= max(lh, rh) * 1.2
    )
    return same_line or stacked


def group_unframed(records):
    """用并查集合并相邻无框文字，规则只依赖本页几何。"""
    parent = list(range(len(records)))

    def find(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    for left in range(len(records)):
        for right in range(left + 1, len(records)):
            a, b = find(left), find(right)
            if a != b and adjacent_text(records[left], records[right]):
                parent[b] = a
    groups = {}
    for index, record in enumerate(records):
        groups.setdefault(find(index), []).append(record)
    return list(groups.values())


def text_direction(records):
    """横竖排票数相同时沿用漫画竖排顺序。"""
    vertical = 0
    for record in records:
        *_, width, height = box_metrics(record["box"])
        vertical += height > width * 1.5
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


def ordered_text(records, direction):
    """区域内横排从上到下、竖排从右到左，按自然语流拼接正文。"""
    if direction == "vertical-rl":
        records.sort(
            key=lambda record: (
                -box_metrics(record["box"])[0],
                box_metrics(record["box"])[1],
            )
        )
    else:
        records.sort(
            key=lambda record: (
                box_metrics(record["box"])[1],
                box_metrics(record["box"])[0],
            )
        )
    return join_text_fragments(record["text"] for record in records)


def owner_for_text(record, occupied):
    """气泡至少覆盖一半文字框才取得归属，避免误收邻近的无框字。"""
    support = np.zeros(occupied.shape, np.uint8)
    cv2.fillConvexPoly(support, np.asarray(record["box"], np.int32), 255)
    pixels = np.count_nonzero(support)
    if not pixels:
        return None
    ids, counts = np.unique(occupied[support > 0], return_counts=True)
    ranked = [(int(count), int(owner)) for owner, count in zip(ids, counts) if owner]
    if not ranked:
        return None
    count, owner = max(ranked)
    return owner if count >= pixels * 0.5 else None


def _text_candidate(region_id, group, kind, lines):
    """扫描和纠错共用区域原文与 OCR 框的组织方式。"""
    direction = text_direction(lines)
    message = ordered_text(lines, direction)
    return {
        "regionId": region_id,
        "group": group,
        "kind": kind,
        "direction": direction,
        "message": message,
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


def scan_page(spec, root, channel):
    """先识别和分格。区域编号在选字前确定。"""
    page_id = spec["pageId"]
    image, orientation = load_source_image(root / spec["original"])
    image = inference_image(image)
    height, width = image.shape[:2]
    tensor = model_input(image)
    raw, proto = forward(channel, "bubble", tensor)
    occupied = np.zeros((height, width), np.uint16)
    bubble_masks = {}
    for owner, (_, raw_mask) in enumerate(
        postprocess(raw, proto, (height, width), tensor.shape[2:]), 1
    ):
        inner = fill.inset_selection(raw_mask)
        inner[occupied > 0] = 0
        if np.any(inner):
            occupied[inner > 0] = owner
            bubble_masks[owner] = inner

    recognized = []
    for record in detect_text(image, channel):
        text = recognize_text(image, record["box"], channel)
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

    groups = []
    for owner in bubble_masks:
        members = [record for record in recognized if record["owner"] == owner]
        if members:
            groups.append(("bubble", members, bubble_masks[owner]))
    outside = [record for record in recognized if record["owner"] is None]
    for members in group_unframed(outside):
        selection = np.zeros((height, width), np.uint8)
        sizes = []
        for record in members:
            cv2.fillConvexPoly(selection, np.asarray(record["box"], np.int32), 255)
            sizes.append(min(box_metrics(record["coreBox"])[4:]))
        padding = max(4, round(float(np.median(sizes)) * UNFRAMED_PADDING_RATIO))
        kernel = cv2.getStructuringElement(
            cv2.MORPH_ELLIPSE, (padding * 2 + 1, padding * 2 + 1)
        )
        groups.append(("unframed", members, cv2.dilate(selection, kernel)))
    detected_order = {id(record): index for index, record in enumerate(recognized)}
    groups.sort(
        key=lambda group: min(detected_order[id(record)] for record in group[1])
    )

    candidates = []
    preview = image.copy()
    for index, (kind, members, selection) in enumerate(groups, 1):
        group_id = f"r{index:04d}"
        direction = text_direction(members)
        parts = split_bubble(selection, members, direction) if kind == "bubble" else []
        color = (30, 180, 30) if kind == "bubble" else (220, 150, 20)
        for child, (area, lines) in enumerate(parts or [(selection, members)], 1):
            rid = f"{group_id}-{child}" if parts else group_id
            candidate = _text_candidate(rid, group_id, kind, lines)
            x, y, w, h = cv2.boundingRect(area)
            save(root / "areas" / page_id / f"{rid}.png", area[y : y + h, x : x + w])
            candidates.append({**candidate, "area": [x, y, w, h]})
            contours, _ = cv2.findContours(
                area, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE
            )
            cv2.drawContours(preview, contours, -1, color, 2)
            cv2.putText(preview, rid, (x, max(18, y)), 0, 0.55, color, 2)
            for line in candidate["lines"]:
                cv2.polylines(
                    preview, [np.asarray(line["box"], np.int32)], True, color, 1
                )
    page = dict(
        spec, width=width, height=height, orientation=orientation, candidates=candidates
    )
    scale = min(1.0, SCAN_PREVIEW_EDGE / max(height, width))
    preview_path = save(
        root / "diagnostics" / f"{page_id}.png",
        cv2.resize(preview, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA),
    )
    return page, dict(
        pageId=page_id,
        relativePath=page["relativePath"],
        preview=preview_path,
        records=[
            {key: candidate[key] for key in ("regionId", "group", "kind", "message")}
            for candidate in candidates
        ],
    )


def scan(args, channel):
    """整批共享 OCR 与气泡分割会话，工作目录留待选字。"""
    root = Path(args["output"])
    results = [scan_page(page, root, channel) for page in args["pages"]]
    (root / "scan.json").write_text(
        json.dumps([page for page, _ in results], ensure_ascii=False), encoding="utf-8"
    )
    return dict(pages=[diagnostics for _, diagnostics in results])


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
    save(root / mask_member, covered.astype(np.uint8) * 255)
    left, top = origin
    return dict(path=member, mask=mask_member, box=[left + x, top + y, w, h])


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


def _alpha_text_mask(image, area, local, background_alpha):
    """OCR 框可能切掉字缘，在已分配的区域内沿可见笔画补齐。"""
    foreground = (image[:, :, 3] > background_alpha) & (area > 0)
    count, labels = cv2.connectedComponents(foreground.astype(np.uint8))
    touches_text = np.zeros(count, bool)
    touches_text[labels[local > 0]] = True
    touches_text[0] = False
    return np.where(touches_text[labels], 255, local).astype(np.uint8)


def _prepare_group(
    original,
    inference,
    candidates,
    available,
    root,
    output,
    page_id,
    occupied,
    nearby,
    layout_occupied,
    writing,
    channel,
    variants,
    previous_layout=None,
):
    """在组的局部坐标中消字，按格保存原图坐标的补丁与排版掩码。"""
    bounds = [candidate["area"] for candidate in candidates]
    if previous_layout is not None:
        previous, regions = previous_layout
        # 已分配的无框文字版式可能延伸到原扫描范围之外。
        bounds.extend(
            regions[candidate["regionId"]]["box"]
            for candidate in candidates
            if candidate["regionId"] in available
        )
    x, y, w, h = _box_union(bounds)
    border = fill.CONTEXT_BORDER
    left, top = max(0, x - border), max(0, y - border)
    origin = (left, top)
    group = np.s_[top : y + h + border, left : x + w + border]
    image = original[group]
    occupied = occupied[group]
    nearby = nearby[group]
    layout_occupied = layout_occupied[group]
    writing = writing[group]
    shape = image.shape[:2]
    selection = np.zeros(shape, np.uint8)
    blocks = []
    bubble = candidates[0]["kind"] == "bubble"
    whole = (
        bubble
        and variants
        and len(candidates) > 1
        and all(candidate["regionId"] in available for candidate in candidates)
    )
    for candidate in candidates:
        rid = candidate["regionId"]
        x, y, w, h = candidate["area"]
        part_area = np.zeros(shape, np.uint8)
        part_area[y - top : y - top + h, x - left : x - left + w] = (
            _read_candidate_mask(root, page_id, candidate)
        )
        selection |= part_area
        index = candidate["index"]
        pick = available.get(rid)
        if previous_layout is None:
            # 气泡优先于无框，文字核归属优先，剩余像素按顺序分配。
            area = np.where(
                ((layout_occupied == 0) | (layout_occupied == index)) & ~writing,
                part_area,
                0,
            )
            writing |= area > 0
            if pick is None:
                continue
            box = list(cv2.boundingRect(area))
        else:
            if pick is None:
                continue
            # 补做同时遵守已入包的像素归属和原扫描范围，段落留白仅供绘字。
            region = regions[rid]
            x, y, w, h = region["box"]
            x, y = x - left, y - top
            box = [x, y, w, h]
            area = np.zeros(shape, np.uint8)
            crop = np.s_[y : y + h, x : x + w]
            area[crop] = (
                _read_packaged_area(previous, page_id, region) & part_area[crop]
            )
            # 旧包的排版区可能覆盖当前扫描中归给其他区的原字。
            area[(layout_occupied != 0) & (layout_occupied != index)] = 0
        # 笔画邻域只分给一块，局部重做与本次选字无关。
        local = np.where(nearby == index, area, 0)
        if not np.any(local):
            raise ValueError(f"No writable text pixels in {rid}")
        blocks.append((candidate, pick, box, local, area))
    if not blocks:
        return
    mode, target, opaque_only = fill.analyze_background(image, selection, occupied)
    stroke_image = inference[group]
    use_fill = mode == "fill"
    if opaque_only:
        opaque = image[:, :, 3] == 255
    dark_background = False if target is None else fill.median_luma(target[:3]) < 128
    # 汇总同组 OCR 字框，确保各区域外环背景采样避开相邻行文字。
    all_boxes = _box_mask(
        shape,
        [
            np.asarray(line["box"], np.int32) - np.array([left, top], np.int32)
            for candidate in candidates
            for line in candidate["lines"]
        ],
    )
    masks = {}
    automatic = np.zeros(shape, np.uint8)  # 同组共用一次自动填色或 LaMa 修复。
    for candidate, pick, _, local, part_area in blocks:
        rid = candidate["regionId"]
        if mode == "transparent":
            mask = _alpha_text_mask(image, part_area, local, 0)
            automatic |= mask
            masks[rid] = (mask, mode)
            continue
        if opaque_only:
            local = np.where(opaque, local, 0)
            part_area = np.where(opaque, part_area, 0)
            if not np.any(local):
                continue
        if use_fill and not pick.get("contour"):
            mask = part_area if bubble else local
            if not bubble and image.shape[2] == 4 and not opaque_only:
                mask = _alpha_text_mask(image, part_area, local, target[3])
                mask = part_area & cv2.dilate(mask, repair.ellipse(fill.CONTEXT_BORDER))
            automatic |= mask
            masks[rid] = (mask, "fill")
            continue
        boxes = [line["box"] for line in candidate["lines"]]
        # 笔画和框尾可越过固定邻域，最终写回仍受区域掩码约束。
        stroke = repair.text_mask(
            stroke_image, part_area, boxes, origin, light_text=dark_background
        )
        if pick.get("contour"):
            masks[rid] = (local if stroke is None else stroke, "contour")
        elif stroke is not None:
            masks[rid] = (stroke, "lama")
            automatic |= stroke

    # 气泡边缘只沿整个内缩掩码混合，分格沿内部切口共享同一份底图。
    has_automatic = np.any(automatic)
    if has_automatic and use_fill:
        fill_area = selection if bubble else automatic
        if opaque_only:
            fill_area = np.where(opaque, fill_area, 0)
        repaired = fill.render_fill(image, fill_area, target)
    else:
        repaired = image.copy()
    if has_automatic and mode == "transparent":
        repaired[automatic > 0] = 0
    elif has_automatic and not use_fill:
        try:
            repaired[automatic > 0, :3] = repair.inpaint(
                inference,
                automatic,
                origin,
                lambda tensor: forward(channel, "inpaint", tensor)[0],
            )
            if image.shape[2] == 4:
                repaired[automatic > 0, 3] = target[3]
        except ValueError:
            # 这些区域仍可导入，导出时保留原图，供 Agent 按需补做。
            masks = {
                rid: result for rid, result in masks.items() if result[1] != "lama"
            }

    part_records = []
    for candidate, pick, box, _, area in blocks:
        rid = candidate["regionId"]
        patch = None
        if rid in masks:
            mask, method = masks[rid]
            if method == "contour":
                # 全透明底已单独处理，此处用组背景填补环带缺少样本的情况。
                sampled = fill.sample_ring_color(
                    image, mask, occupied, target, opaque_only=opaque_only
                )
                repaired[mask > 0] = sampled
            patch = _save_patch(
                output,
                page_id,
                rid,
                image,
                repaired,
                mask,
                origin,
                omit_unchanged=method == "lama",
            )
        text_color = fill.sample_text_color(
            image,
            area,
            candidate["lines"],
            origin,
            all_boxes,
            mode=mode,
            target=target,
            opaque_only=opaque_only,
        )
        x, y, w, h = box
        region = dict(
            regionId=rid,
            kind=candidate["kind"],
            direction=candidate["direction"],
            textColor=text_color,
            box=[left + x, top + y, w, h],
            patch=patch,
        )
        record = dict(
            pageId=page_id,
            regionId=rid,
            message=pick.get("message", candidate["message"]),
        )
        part_records.append(record)
        layout = area[y : y + h, x : x + w] if previous_layout is None else None
        yield region, record, layout

    if whole:
        part_ids = [record["regionId"] for record in part_records]
        whole_id = candidates[0]["group"]
        lines = [line for candidate in candidates for line in candidate["lines"]]
        whole_color = fill.sample_text_color(
            image,
            selection,
            lines,
            origin,
            all_boxes,
            mode=mode,
            target=target,
            opaque_only=opaque_only,
        )
        x, y, w, h = _box_union([block[2] for block in blocks])
        yield (
            dict(
                regionId=whole_id,
                kind="bubble",
                direction=text_direction(lines),
                textColor=whole_color,
                box=[left + x, top + y, w, h],
                patch=None,
                parts=part_ids,
            ),
            dict(
                pageId=page_id,
                regionId=whole_id,
                message=join_text_fragments(
                    record["message"] for record in part_records
                ),
            ),
            None,  # 整泡复用子格的可写掩码。
        )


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


def inspect_bubble_group(args, _channel):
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
    image = inference_image(image)
    h, w = image.shape[:2]
    scale = min(1.0, SCAN_PREVIEW_EDGE / max(h, w))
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
    """返回背景采样实框归属、笔画邻域归属与排版避让归属。气泡优先，同级取最近。"""
    height, width = shape
    owners = np.zeros(shape, np.int32)
    priorities = np.zeros(shape, np.uint8)
    distances = np.full(shape, np.inf, np.float32)
    # 排版避让单独构建：无框仅保留真实文字核，避免大字扩框侵占邻近气泡内部空白。
    layout_owners = np.zeros(shape, np.int32)
    layout_priorities = np.zeros(shape, np.uint8)
    layout_distances = np.full(shape, np.inf, np.float32)
    box_priority = 2  # 实框优先于所有邻域，同为实框或邻域时气泡优先。
    margin_kernel = repair.ellipse(TEXT_MARGIN)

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
    return np.where(priorities > box_priority, owners, 0), owners, layout_owners


def prepare(args, channel):
    """从扫描结果准备封包条目、消字补丁与排版掩码。"""
    root, output = Path(args["root"]), Path(args["output"])
    pages = json.loads((root / "scan.json").read_text(encoding="utf-8"))
    by_page = {}
    for pick in args["selected"]:
        selected = by_page.setdefault(pick["pageId"], {})
        region_id = pick["regionId"]
        if region_id in selected:
            raise ValueError(f"Duplicate selected region: {region_id}")
        selected[region_id] = pick
    records = []
    target = args.get("repartition")
    previous = Path(args["previous"]) if "previous" in args else None
    previous_pages = (
        {
            page["pageId"]: {region["regionId"]: region for region in page["regions"]}
            for page in json.loads(
                (previous / "image.json").read_text(encoding="utf-8")
            )["pages"]
        }
        if previous is not None and target is None
        else {}
    )
    for page in pages:
        page_id = page["pageId"]
        selected = by_page.pop(page_id, {})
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
        if not selected:
            continue
        original, _ = load_source_image(
            root / page["original"], orientation=page["orientation"]
        )
        inference = inference_image(original)
        shape = original.shape[:2]
        occupied, nearby, layout_occupied = _build_text_ownership(shape, candidates)
        writing = np.zeros(shape, bool)
        previous_layout = (
            (previous, previous_pages[page_id]) if previous_pages else None
        )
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
        # 气泡具有明确物理边界，先于无框区域占位写入 writing，输出仍按原阅读顺序回填。
        grouped.sort(
            key=lambda item: (0 if item[2][0]["kind"] == "bubble" else 1, item[0])
        )
        ordered_outputs = [[] for _ in grouped]
        for order, group_id, group in grouped:
            if repairing and group_id != target["group"]:
                continue
            if previous_layout is not None and not any(
                candidate["regionId"] in selected for candidate in group
            ):
                continue
            for region, record, layout in _prepare_group(
                original,
                inference,
                group,
                selected,
                root,
                output,
                page_id,
                occupied,
                nearby,
                layout_occupied,
                writing,
                channel,
                args.get("variants", True),
                previous_layout,
            ):
                ordered_outputs[order].append((region, record))
                if layout is None:
                    continue
                if region["kind"] == "unframed":
                    unframed_layouts.append(
                        (region, layout.copy())
                    )  # 仅保留裁下的掩码。
                else:
                    save(_layout_area_path(output, page_id, region["regionId"]), layout)
        for entries in ordered_outputs:
            for region, record in entries:
                page["regions"].append(region)
                records.append(record)
        # 气泡与文字核先保留归属，再按扫描顺序在无框区域凸包内补回行间空白。
        for region, layout in unframed_layouts:
            x, y, w, h = region["box"]
            crop = np.s_[y : y + h, x : x + w]
            claimed = writing[crop]
            points = cv2.findNonZero(layout)
            if points is not None and len(points) >= 3:
                hull = np.zeros_like(layout)
                cv2.fillConvexPoly(hull, cv2.convexHull(points), 255)
                expand = hull > 0
                layout[expand & ~claimed & (layout_occupied[crop] == 0)] = 255
                claimed[expand] = True  # 本区仅占用凸包内空白，避免斜框外扩波及周边。
            save(_layout_area_path(output, page_id, region["regionId"]), layout)
    if by_page:
        raise ValueError("Unknown selected image page")
    return dict(pages=pages, records=records)


PARTITION_RULES = dict(
    max_candidates=6,
    max_blocks=4,
    min_area_ratio=0.12,
    contour_epsilon=0.004,
    minimum_depth=1.5,
    depth_ratio=0.035,
    max_valleys=8,
    minimum_cut=2,
    core_minimum=3,
    maximum_cut_ratio=0.96,
    text_coverage=0.9,
    width_quantiles=(0.05, 0.95),
    core_ratios=(0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8),
)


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


def split_bubble(selection, members, direction):
    """先确认格与文字归属，再按整格的空间关系确定阅读顺序。"""
    if len(members) < 2:
        return []
    x, y, w, h = cv2.boundingRect(selection)
    components = _major_components(selection[y : y + h, x : x + w] != 0)
    if not components or len(components) > PARTITION_RULES["max_blocks"]:
        return []
    supports = []
    for member in members:
        support = np.zeros((h, w), np.uint8)
        points = np.asarray(member["coreBox"], np.int32) - [x, y]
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
            for left in partition_candidates(part):
                proposed = [*parts[:i], left, part & ~left, *parts[i + 1 :]]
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
        area = np.zeros_like(selection)
        area[y : y + h, x : x + w] = parts[index].astype(np.uint8) * 255
        output.append((area, groups[index]))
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
            dict(
                target,
                size=[w, h],
                direction=region["direction"],
                textColor=region["textColor"],
                distance=_distance_field(crop),
            )
        )
    Path(job["output"]).write_text(
        json.dumps(output, ensure_ascii=False, allow_nan=False),
        encoding="utf-8",
    )


def text_layout(args, _channel):
    """批内逐页准备绘字材料，供宿主按批消费。"""
    root = Path(args["root"])
    for job in args["pages"]:
        _write_text_layout(root, job, args["maximumBytes"])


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


def _qa_preview(original, translated, qa):
    """等比例并排原图与译图，仅在译图标记异常区域。"""
    height, width = original.shape[:2]
    unchanged = translated is original
    if original.shape[2] == 4 or translated.shape[2] == 4:
        rows, columns = np.ogrid[:height, :width]
        checker = np.where(
            (rows // QA_CHECKER_SIZE % 2) != (columns // QA_CHECKER_SIZE % 2),
            np.uint16(204),
            np.uint16(238),
        )
        if original.shape[2] == 4:
            original = _matte(original, checker)
        if not unchanged and translated.shape[2] == 4:
            translated = _matte(translated, checker)
    scale = min(1, qa["maxEdge"] / max(2 * width, height))
    size = (max(1, int(width * scale)), max(1, int(height * scale)))
    if scale < 1:
        original = cv2.resize(original, size, interpolation=cv2.INTER_AREA)
        if not unchanged:
            translated = cv2.resize(translated, size, interpolation=cv2.INTER_AREA)
    if unchanged:
        translated = original.copy() if qa["marks"] else original
    for mark in qa["marks"]:
        color = (0, 220, 255) if mark["warning"] else (0, 0, 230)
        x, y, w, h = mark["box"]
        end = (round((x + w - 1) * scale), round((y + h - 1) * scale))
        cv2.rectangle(
            translated, (round(x * scale), round(y * scale)), end, color, 3, cv2.LINE_AA
        )
        origin = (round(x * scale), max(18, round(y * scale)))
        cv2.putText(translated, mark["regionId"], origin, 0, 0.55, color, 2)
    return np.concatenate((original, translated), axis=1)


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
    """单页一次合成，同时写出译图、双语双拼图与 QA 对照图；无改动且同格式页直接拷贝原字节。"""
    source, output = Path(job["original"]), Path(job["output"])
    # 包内坐标以扫描记录的方向为准，既有清单与补丁可按原坐标绘制。
    original, _ = load_source_image(source, orientation=job["orientation"])
    if original.shape[:2] != (job["height"], job["width"]):
        raise ValueError(f"Image dimensions do not match the package: {source}")
    layers = job.get("layers")
    bilingual, qa = job["bilingual"], job["qa"]
    translated = original
    if layers is not None:
        translated = original.copy()
        _compose_text(translated, layers, root, sheets)
    # 双语双拼图直接使用内存中的像素，避免二次压缩。
    _save_output_image(bilingual, np.concatenate((original, translated), axis=1))
    if (
        layers is None
        and SOURCE_FORMATS[source.suffix.lower()]
        == SOURCE_FORMATS[output.suffix.lower()]
    ):
        output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, output)  # 原样交付，包含原始 EXIF、调色板等元数据。
    else:
        _save_output_image(output, translated)
        if output.suffix.lower() not in (".png", ".bmp"):
            translated, _ = load_source_image(output)
    save(
        qa["path"],
        _qa_preview(original, translated, qa),
        ".webp",
        [cv2.IMWRITE_WEBP_QUALITY, QA_WEBP_QUALITY],
    )


def text_output(args, _channel):
    """批内逐页合成并复用图集解码缓存，使峰值解码内存保持在单页与当前批图集规模。"""
    root = Path(args["root"])
    sheets = {}
    for job in args["pages"]:
        _write_text_output(root, job, sheets)


COMMANDS = {
    "scan": scan,
    "inspect_bubble_group": inspect_bubble_group,
    "prepare": prepare,
    "text_layout": text_layout,
    "text_output": text_output,
}

if __name__ == "__main__":
    channel = Channel()
    reader = None
    try:
        header, payload = channel.read()
        args = json.loads(payload)
        reader = threading.Thread(target=channel.listen)
        reader.start()
        result = COMMANDS[header["command"]](args, channel)
        channel.write({"result": True}, json.dumps(result, ensure_ascii=False).encode())
        reader.join()
    except BaseException as error:
        traceback.print_exc(file=sys.stderr)
        channel.write({"error": str(error)})
        sys.exit(1)
