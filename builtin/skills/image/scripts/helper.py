"""命令入口、LGLayout 扫描、全区 LGTextMask 像素级准备与图像 IO。推理在同进程 `ort_runtime` 中执行。"""

import base64
import json
import os
import re
import shutil
import sys
import traceback
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

# 隔离模式不含脚本目录，从技能目录导入同包模块。
sys.path.insert(0, str(Path(__file__).resolve().parent))
import annotate
import fill
import layout
import repair

cv2.setNumThreads(1)  # 页间由线程池并发，关闭 OpenCV 内部多线程避免线程超订。

# LGLayout 推理与解码参数（类别 0: bubble, 1: block, 2: panel）。
LAYOUT_MAX_EDGE = 1024  # 长边缩放上限。
LAYOUT_MIN_LONG = 320  # 极小 UI 图温和上采样目标长边（防特征图过小漏检）。
LAYOUT_MAX_UPSCALE = 4.0  # 极小图上采样倍率上限。
LAYOUT_STRIDE = 32  # 最小右/底灰边对齐步长。
LAYOUT_THRESHOLDS = (0.35, 0.35, 0.45)  # bubble / block / panel 校准置信度门槛。
LAYOUT_NMS_IOU = 0.70  # 类内 NMS 交并比门槛。
LAYOUT_MAX_DET = 300  # 单页单类最大检出数。
BUBBLE_PROB_FLOOR = 0.50  # 气泡掩码概率底限，防止低门槛越过长条漫细黑泡框。
# 内缩后气泡最大内切圆半径下限（对应 ≥8px 排字腔体），拦截竞争残余细丝。
MIN_BUBBLE_INNER_RADIUS = 4.0
BLOCK_CONTAIN_RATIO = 0.85  # 判定泡内文字与无框嵌套包含的覆盖率门槛。
# 低分外包大框须被更高分独立子块并集实质覆盖的下限，防残缺子块吞丢正文。
BLOCK_OUTER_COVER_RATIO = 0.55
COMPOSITE_CONTAIN_RATIO = 0.70  # 判定合体父泡或合包分镜包含独立子区的覆盖率下限。
DUP_BOX_IOU = 0.50  # 判定同目标重复检测的交并比下限（保留低 IoU 画中画）。

BUBBLE_OVERMASK_RATIO = 0.85  # 泡内消字笔画占比过高时，模型误选了泡底或光晕。
BUBBLE_OVERMASK_CORE_RATIO = 0.55  # 泡内字芯占比过高时，同样视为过分割不占背景样本。
# 气泡围栏向非邻泡方向补偿 1/4 原型图凹陷的外扩像素上下限。
BUBBLE_FENCE_MIN, BUBBLE_FENCE_MAX = 3, 14
PAGE_DIR_MIN_BUBBLES = 3  # 计算同页气泡主导方向所需的最少高置信气泡数。
PAGE_DIR_UNANIMOUS_MIN = 2  # 少量气泡页全票一致时允许触发同页方向共识的最少气泡数。
PAGE_DIR_MAJOR_RATIO = 0.75  # 同页气泡方向共识所需的单向占比下限。
STROKE_CLOSE_RADIUS = 1  # 只闭合纯色底笔画内的像素级缺口，保留字间空隙。
SOLID_BLOCK_DILATE_RADIUS = 1  # 纯色无框笔画外扩像素，覆盖细字抗锯齿与 JPEG 振铃灰边。
EDIT_RING_RADIUS = 6  # 采样无框或手工选区外环背景的半径（像素）。

INSPECT_PREVIEW_EDGE = 1600  # inspect_page 默认预览长边像素。
QA_WEBP_QUALITY = 75  # 对齐看图宿主首档质量，尺寸和体积达标时可复用原字节。
PAGE_MAX_PIXELS = 100_000_000  # 与 src/shared/image-package.ts 的单页像素预算一致。
Image.MAX_IMAGE_PIXELS = PAGE_MAX_PIXELS  # 同步抬高 Pillow 解码像素上限，对齐包契约。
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
_MASK_PNG_PARAMS = (cv2.IMWRITE_PNG_COMPRESSION, 1)  # 内部二值掩码低压缩无损写盘。
_INFERENCE_PAGE_WORKERS = 4  # 扫描与准备页间并发上限，平衡吞吐与峰值内存。


def load_source_image(path, *, orientation=None):
    """解码静态光栅原图并按方向旋正，返回 `(BGR 或 BGRA, orientation)`。"""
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
    matte_bg = 20 if light else 240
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


def _layout_input(image):
    """按 LGLayout 32-stride 动态缩放到 320..1024 长边并仅补右/底灰边 114。"""
    h, w = image.shape[:2]
    long_edge = max(h, w)
    scale = min(1.0, LAYOUT_MAX_EDGE / long_edge)
    if long_edge < LAYOUT_MIN_LONG:
        scale = min(LAYOUT_MAX_UPSCALE, LAYOUT_MIN_LONG / long_edge)
    nh, nw = max(1, round(h * scale)), max(1, round(w * scale))
    interp = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_LINEAR
    resized = cv2.resize(image, (nw, nh), interpolation=interp)
    pad_b, pad_r = (-nh) % LAYOUT_STRIDE, (-nw) % LAYOUT_STRIDE  # 右/底补齐 32 步长。
    padded = cv2.copyMakeBorder(
        resized, 0, pad_b, 0, pad_r, cv2.BORDER_CONSTANT, value=(114, 114, 114)
    )
    # BGR 转 RGB NCHW 并归一化到 [0, 1]，对齐 LGLayout 输入契约。
    tensor = (
        np.ascontiguousarray(
            padded[:, :, ::-1].transpose(2, 0, 1)[None], dtype=np.float32
        )
        / 255.0
    )
    return tensor, scale, (nh, nw)


def _decode_layout(output0, output1, shape, scale, resized_shape):
    """解码 LGLayout 三类输出：`bubble` 局部映射掩码概率，`block` 与 `panel` 返回像素框。"""
    h, w = shape
    nh, nw = resized_shape
    preds = output0[0].T
    scores = preds[:, 4:7]
    classes = np.argmax(scores, axis=1)
    confidence = scores[np.arange(len(classes)), classes]
    # NMS 接收左上角与宽高；原图边界则按左上取整、右下进位，覆盖完整预测框。
    centers, sizes = preds[:, :2], preds[:, 2:4]
    starts = centers - sizes * 0.5
    ends = centers + sizes * 0.5
    protos = output1[0]

    # 原图坐标直接映射到 1/4 掩码原型网格的线性比例，避免在 4K 大图上整页 resize 概率图。
    sx = nw / (4.0 * w)
    sy = nh / (4.0 * h)

    bubbles, blocks, panels = [], [], []
    for cid, threshold in enumerate(LAYOUT_THRESHOLDS):
        indices = np.flatnonzero((classes == cid) & (confidence >= threshold))
        if not len(indices):
            continue
        boxes = np.column_stack((starts[indices], ends[indices] - starts[indices]))
        kept = cv2.dnn.NMSBoxes(
            boxes.tolist(), confidence[indices].tolist(), threshold, LAYOUT_NMS_IOU
        )
        # NMS 已按置信度降序输出；在抑制后限量，以免重复框挤掉低分独立区域。
        for k in kept[:LAYOUT_MAX_DET]:
            i = indices[k]
            x0, y0 = np.floor(starts[i] / scale).astype(int).tolist()
            x1, y1 = np.ceil(ends[i] / scale).astype(int).tolist()
            x0, y0, x1, y1 = max(0, x0), max(0, y0), min(w, x1), min(h, y1)
            if x1 <= x0 or y1 <= y0:
                continue
            score = float(confidence[i])
            if cid == 0:
                raw = np.tensordot(preds[i, 7:], protos, axes=(0, 0))
                prob = 1.0 / (1.0 + np.exp(-np.clip(raw, -40.0, 40.0)))
                # 与双线性两级 resize 对齐半像素中心，一步精确采样到紧裁框尺寸 `(y1 - y0, x1 - x0)`。
                mat = np.array(
                    [
                        [sx, 0.0, (x0 + 0.5) * sx - 0.5],
                        [0.0, sy, (y0 + 0.5) * sy - 0.5],
                    ],
                    dtype=np.float32,
                )
                local_prob = cv2.warpAffine(
                    prob,
                    mat,
                    (x1 - x0, y1 - y0),
                    flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
                    borderMode=cv2.BORDER_REPLICATE,
                )
                bubbles.append(
                    {"score": score, "box": [x0, y0, x1, y1], "mask_prob": local_prob}
                )
            elif cid == 1:
                blocks.append({"score": score, "box": [x0, y0, x1, y1]})
            else:
                panels.append({"score": score, "box": [x0, y0, x1, y1]})
    return bubbles, blocks, panels


def _bubble_owners(bubbles, shape):
    """按 `mask_prob * score` 分配相邻气泡的共享像素，完成后释放整页浮点分数。"""
    best = np.zeros(shape, np.float32)  # 仅在有效气泡之间用加权概率裁决归属。
    raw_owner = np.zeros(shape, np.uint16)  # 像素归属的 1-based 气泡序号（0 为背景）。
    for idx, bubble in enumerate(bubbles, 1):
        x0, y0, x1, y1 = bubble["box"]
        prob = bubble["mask_prob"]
        weighted = prob * bubble["score"]
        roi_best = best[y0:y1, x0:x1]
        take = (weighted > roi_best) & (prob >= BUBBLE_PROB_FLOOR)
        roi_best[take] = weighted[take]
        raw_owner[y0:y1, x0:x1][take] = idx

    return raw_owner


def _distinct_box_indices(boxes, areas, indices):
    """按输入顺序（须已按分数降序）过滤高 IoU 重复框，返回彼此独立的下标列表。"""
    distinct = []  # 已确认互不重复的目标下标。
    for idx in indices:
        box, area = boxes[idx], areas[idx]
        if not any(
            (ov := layout.overlap_area(box, boxes[prev]))
            >= DUP_BOX_IOU * (area + areas[prev] - ov)
            for prev in distinct
        ):
            distinct.append(idx)
    return distinct


def _composite_indices(boxes, areas):
    """找出合包两个及以上独立子区的父框下标集合（输入须已按分数降序）。"""
    composites = set()  # 识别出的合包父框下标集合。
    for i, outer in enumerate(boxes):
        # 收集被当前框显著包含的更小候选子区。
        children = [
            j
            for j, box in enumerate(boxes)
            if areas[j] < areas[i]
            and layout.overlap_area(outer, box) >= COMPOSITE_CONTAIN_RATIO * areas[j]
        ]
        if (
            len(children) >= 2
            and len(_distinct_box_indices(boxes, areas, children)) >= 2
        ):
            composites.add(i)
    return composites


def _drop_composite_bubbles(bubbles):
    """在像素竞争前剔除合包多个独立连体子泡的父泡，防高分父泡吞并子泡或残留寄生边。"""
    if len(bubbles) < 3:
        return bubbles
    # 按置信度降序排列，使独立子泡去重优先保留高分项。
    ordered = sorted(bubbles, key=lambda bubble: bubble["score"], reverse=True)
    boxes = [bubble["box"] for bubble in ordered]
    areas = [(x1 - x0) * (y1 - y0) for x0, y0, x1, y1 in boxes]
    composites = _composite_indices(boxes, areas)
    return [bubble for i, bubble in enumerate(ordered) if i not in composites]


def _resolve_bubbles(bubbles, shape):
    """先剔除合体父泡，再去除竞争后的碎片，沿气泡联合外边界内缩并保留共享切口。"""
    if not bubbles:
        return []
    bubbles = _drop_composite_bubbles(bubbles)
    raw_owner = _bubble_owners(bubbles, shape)
    cleaned_owner = np.zeros(shape, np.uint16)  # 填洞去碎后的归属图，供联合外缘内缩。
    boxes = {}  # 存活气泡在原图中的未内缩外接框 (x, y, w, h)。
    for idx, bubble in enumerate(bubbles, 1):
        x0, y0, x1, y1 = bubble["box"]
        sub = (raw_owner[y0:y1, x0:x1] == idx).astype(np.uint8)
        sub = fill.keep_major_mask(fill.fill_holes(sub))
        cx, cy, cw, ch = cv2.boundingRect(sub)
        if cw:
            cleaned_owner[y0:y1, x0:x1][sub > 0] = idx
            boxes[idx] = (x0 + cx, y0 + cy, cw, ch)

    resolved = []  # 通过腔体下限检验的最终气泡列表 (x, y, w, h, mask, inset)。
    for idx, (x, y, bw, bh) in boxes.items():
        # 保留内缩半径内的邻泡，连体处只沿联合外缘内缩。局部距离场无需分配整页浮点图。
        inset = fill.inset_radius(bw, bh)
        left, top = max(0, x - inset), max(0, y - inset)
        owners = cleaned_owner[top : y + bh + inset, left : x + bw + inset]
        inner = fill.keep_major_mask(
            ((owners == idx) & (fill.inner_distance(owners) > inset)).astype(np.uint8)
            * 255
        )
        ix, iy, iw, ih = cv2.boundingRect(inner)
        if not iw:
            continue
        mask = inner[iy : iy + ih, ix : ix + iw]
        # 统一按内切圆半径过滤寄生细丝（包括斜向细丝），确保具备真实排字腔体。
        if fill.inner_distance(mask).max() >= MIN_BUBBLE_INNER_RADIUS:
            resolved.append((left + ix, top + iy, iw, ih, mask.copy(), inset))
    return resolved


def _inside_bubble(box, bubbles):
    """同一段文字可能同时检出气泡与无框。按单个泡的实际轮廓去重，保留跨泡文字。"""
    x0, y0, x1, y1 = box
    block_area = (x1 - x0) * (y1 - y0)  # 无框外接矩形面积。
    required = block_area * BLOCK_CONTAIN_RATIO  # 判定落入泡外接框内的最小重叠面积。
    for x, y, w, h, mask, inset in bubbles:
        # 小气泡内缩后面积比例变化明显，按识图切片的同一半径还原泡壁。
        bounds = (x - inset, y - inset, x + w + inset, y + h + inset)
        if layout.overlap_area(box, bounds) < required:
            continue
        outline = cv2.dilate(np.pad(mask, inset), fill.ellipse(inset))
        left, top = bounds[:2]
        overlap = outline[max(0, y0 - top) : y1 - top, max(0, x0 - left) : x1 - left]
        # 椭圆或斜泡的轮廓面积天然小于其外接矩形（约 π/4）；
        # 外接框已满足包含门槛时，按 `min(无框面积, 泡轮廓面积)` 校验即可同时拦下泡内小字与同区双检。
        if (
            cv2.countNonZero(overlap)
            >= min(block_area, cv2.countNonZero(outline)) * BLOCK_CONTAIN_RATIO
        ):
            return True
    return False


def _dedup_blocks(blocks, bubbles):
    """去掉重复检出的泡内文字，再处理无框区域之间的嵌套。"""
    blocks = [b for b in blocks if not _inside_bubble(b["box"], bubbles)]
    if len(blocks) < 2:
        return blocks
    # 按置信度降序排列，使子块去重优先保留高分项。
    ordered = sorted(blocks, key=lambda block: block["score"], reverse=True)
    boxes = [block["box"] for block in ordered]
    areas = [(x1 - x0) * (y1 - y0) for x0, y0, x1, y1 in boxes]
    # 先去掉被多个更高分独立子块实质覆盖的低分外框，再去掉存活外框内的残行。
    children = [[] for _ in ordered]  # 各外框包含的更小子框下标（保持分数降序）。
    drop = set()  # 待剔除的无框下标集合。
    for i, outer in enumerate(boxes):
        for j, child in enumerate(boxes):
            if (
                areas[j] < areas[i]
                and layout.overlap_area(outer, child) >= BLOCK_CONTAIN_RATIO * areas[j]
            ):
                children[i].append(j)
        # 筛选外框内彼此互不重复且分数高于外框的独立子块。
        stronger = _distinct_box_indices(
            boxes,
            areas,
            [j for j in children[i] if ordered[j]["score"] > ordered[i]["score"]],
        )
        if len(stronger) >= 2:
            # 仅当多个更高分独立子块并集实质覆盖外框时才弃外框，防残缺子块误吞整段正文或菜单项。
            x0, y0, x1, y1 = outer
            covered = np.zeros((y1 - y0, x1 - x0), np.uint8)  # 更高分子块并集覆盖画布。
            for j in stronger:
                left, top, right, bottom = boxes[j]
                covered[
                    max(0, top - y0) : bottom - y0, max(0, left - x0) : right - x0
                ] = 1
            if cv2.countNonZero(covered) >= BLOCK_OUTER_COVER_RATIO * areas[i]:
                drop.add(i)

    # 按面积降序让存活外框吞掉内部子块，清理多行段落或按钮内被拆碎的残行。
    for i in sorted(range(len(ordered)), key=areas.__getitem__, reverse=True):
        if i not in drop:
            drop.update(children[i])
    return [block for i, block in enumerate(ordered) if i not in drop]


def _dedup_panels(panels):
    """剔除合包多个独立子格的外框与同格重复检测框，保留真实画中画子格。"""
    if len(panels) < 2:
        return [panel["box"] for panel in panels]
    ordered = sorted(panels, key=lambda panel: panel["score"], reverse=True)
    boxes = [panel["box"] for panel in ordered]
    areas = [(x1 - x0) * (y1 - y0) for x0, y0, x1, y1 in boxes]

    # 先剔除覆盖两个及以上独立子格的合包大框，避免合包框与较大子格因高 IoU 互相误杀；
    # 再按分数降序过滤同格重复框，低 IoU 的真实画中画不受影响。
    composites = _composite_indices(boxes, areas)  # 合包大框下标集合。
    candidates = [i for i in range(len(boxes)) if i not in composites]
    kept = _distinct_box_indices(boxes, areas, candidates)  # 最终保留的分镜下标。
    return [boxes[i] for i in kept]


def scan_page(spec, root, runtime):
    """单模型 LGLayout 版面扫描、分镜感知排序与高清切片图集生成。"""
    page_id = spec["pageId"]
    original, orientation = load_source_image(root / spec["original"])
    image, _ = _inference_view(original)
    height, width = image.shape[:2]

    tensor, scale, resized_shape = _layout_input(image)
    output0, output1 = runtime.submit("layout", tensor).result()
    raw_bubbles, raw_blocks, raw_panels = _decode_layout(
        output0, output1, (height, width), scale, resized_shape
    )
    resolved_bubbles = _resolve_bubbles(raw_bubbles, (height, width))
    clean_blocks = _dedup_blocks(raw_blocks, resolved_bubbles)
    panels = _dedup_panels(raw_panels)

    items = []  # (kind, [x, y, w, h], mask_or_none, inset_or_none)
    for x, y, w, h, mask, inset in resolved_bubbles:
        items.append(("bubble", [x, y, w, h], mask, inset))
    for blk in clean_blocks:
        x0, y0, x1, y1 = blk["box"]
        items.append(("block", [x0, y0, x1 - x0, y1 - y0], None, None))

    # 扫描期初始排序方向：有气泡时按泡形高宽比投票，纯无框（CG / UI）默认从左到右。
    vertical = sum(bh > bw for _, _, bw, bh, _, _ in resolved_bubbles)
    scan_direction = (
        "rtl" if resolved_bubbles and vertical * 2 >= len(resolved_bubbles) else "ltr"
    )
    order = layout.page_group_order(
        [(kind, area) for kind, area, _, _ in items],
        image,
        scan_direction,
        panels=panels,
    )

    candidates = []
    preview_masks = {}
    for index, item_idx in enumerate(order, 1):
        kind, area, mask, inset = items[item_idx]
        rid = f"r{index:04d}"
        candidate = {"regionId": rid, "kind": kind, "area": area}
        if kind == "bubble":
            save(
                root / "areas" / page_id / f"{rid}.png",
                mask,
                parameters=_MASK_PNG_PARAMS,
            )
            preview_masks[rid] = mask
            candidate["inset"] = int(inset)
        candidates.append(candidate)

    del image  # 4 通道透明图推理视图已用毕，提前释放再铺棋盘格生成预览。
    page = dict(
        spec,
        width=width,
        height=height,
        orientation=orientation,
        panels=panels,
        candidates=candidates,
    )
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
    """整批共享 LGLayout 会话，单页流水线并发完成扫描与切片预览生成。"""
    root = Path(args["output"])
    annotated_dir = root / annotate.ANNOTATED_DIR
    annotated_dir.mkdir(parents=True, exist_ok=True)
    results = _run_pages(
        args["pages"],
        lambda page: scan_page(page, root, runtime),
        max_workers=_INFERENCE_PAGE_WORKERS,
    )
    pages = [page for page, _, _ in results]
    preview_entries = [entry for _, _, entry in results]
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
        return None  # LGInpaint 未改变目标像素时，成图保留原文。
    # 无色差时保留一个空像素，区别于消字失败。
    x, y, w, h = cv2.boundingRect(changed.astype(np.uint8))
    if not w:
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


def _inpaint(
    image,
    inference,
    origin,
    mask,
    bg,
    runtime,
    *,
    write_mask=None,
    context_mask=None,
    matte_bg,
):
    """用原图推理视图执行 LGInpaint，守住 4 通道透明边界并返回局部 `(repaired, written_mask)`。"""
    bounds = None if write_mask is None else (write_mask > 0)
    if image.shape[2] == 4:
        # 实底 4 通道图保护半透明抗锯齿边，半透明面板严禁向全透明背景写脏像素。
        alpha_ok = (
            image[:, :, 3] == 255
            if bg.opaque_only
            else image[:, :, 3] > fill.TRANSPARENT_ALPHA_MAX
        )
        bounds = alpha_ok if bounds is None else (bounds & alpha_ok)

    pred_bgr, written_mask = repair.inpaint(
        inference,
        mask,
        origin,
        lambda tensor: runtime.submit("inpaint", tensor).result(),
        write_mask=bounds,
        context_mask=context_mask,
    )
    if image.shape[2] == 3:
        return pred_bgr, written_mask

    left, top = origin
    win_h, win_w = mask.shape
    orig_matte = inference[top : top + win_h, left : left + win_w]
    # 笔画本体固定恢复背景代表 alpha；1..12px 环形带仅在模型实际擦除残边时改写，护住未动到的圆角透明渐变。
    apply_mask = (written_mask > 0) & (
        (mask > 0) | np.any(pred_bgr != orig_matte, axis=2)
    )
    repaired = image.copy()
    if not apply_mask.any():
        return repaired, np.zeros(mask.shape, np.uint8)

    pixels = pred_bgr[apply_mask]
    alpha = int(bg.target[3])
    if 0 < alpha < 255:
        # 推理图已预合到反差灰衬底 `matte_bg`，此处按目标 alpha 反解回直通 RGB。
        pixels = (
            ((pixels.astype(np.float32) * 255.0 - matte_bg * (255 - alpha)) / alpha)
            .clip(0, 255)
            .round()
            .astype(np.uint8)
        )
    repaired[apply_mask, :3] = pixels
    repaired[apply_mask, 3] = alpha
    return repaired, apply_mask.astype(np.uint8) * 255


def _text_colors(text_color, stroke_color):
    """封包和绘字共用颜色字段。未测到描边时须省略 `strokeColor`，由绘字端自动反色。"""
    colors = {"textColor": text_color}
    if stroke_color is not None:
        colors["strokeColor"] = stroke_color
    return colors


@dataclass(slots=True)
class _BubbleGeometry:
    """单个气泡在局部围栏窗口内的原始领地、泛洪围栏与预精修像素级内腔。"""

    box: list[int]  # 局部围栏窗口在原图中的 `[x, y, w, h]`。
    raw: np.ndarray  # 还原内缩后的 LGLayout 气泡领地（扣除邻泡）。
    fence: np.ndarray  # `raw` 向非邻泡方向补偿原型网格凹陷后的安全泛洪围栏。
    cavity: np.ndarray | None  # 预精修得到的像素级光滑气泡内腔，非纯色泡为 `None`。


@dataclass(slots=True)
class _RegionPlan:
    """单个选中区的排版和消字计划。没有可消笔画时仍须保存排版区。"""

    region: dict  # 区域清单项，消字完成后写回 patch。
    window: tuple[slice, slice]  # 原图上的紧凑操作窗口。
    area: np.ndarray  # 与区域框同尺寸的排版掩码。
    background: fill.Background  # 保留同一份背景判定，填色和修复共用。
    erase: np.ndarray | None = None  # 需填色或提交 LGInpaint 修复的局部掩码。
    # 非空时走 LGInpaint 并约束写回边界上限；为 `None` 时走数学填色。
    inpaint_bounds: np.ndarray | None = None

    @property
    def origin(self):
        """补丁窗口在原图中的左上角。"""
        return self.window[1].start, self.window[0].start


def _paste_in_window(window, box, mask):
    """将局部掩码贴到目标窗口（允许源局部超出目标窗口时按交集裁切）。"""
    wy0, wy1 = window[0].start, window[0].stop
    wx0, wx1 = window[1].start, window[1].stop
    x, y, w, h = box
    canvas = np.zeros((wy1 - wy0, wx1 - wx0), mask.dtype)
    iy0, iy1 = max(wy0, y), min(wy1, y + h)
    ix0, ix1 = max(wx0, x), min(wx1, x + w)
    if iy1 > iy0 and ix1 > ix0:
        canvas[iy0 - wy0 : iy1 - wy0, ix0 - wx0 : ix1 - wx0] = mask[
            iy0 - y : iy1 - y, ix0 - x : ix1 - x
        ]
    return canvas


def _build_bubble_geometries(active, bubble_count, original, bubble_owner):
    """为气泡还原原始围栏并在分割前预精修纯色泡的像素级光滑内腔。"""
    page_h, page_w = original.shape[:2]
    # LGLayout 原型网格为输入长边的 1/4，估算单原型像素跨度并换算补偿凹陷的围栏外扩像素。
    proto_px = max(4.0, max(page_h, page_w) / (LAYOUT_MAX_EDGE / 4.0))
    fence_expand = max(BUBBLE_FENCE_MIN, min(BUBBLE_FENCE_MAX, round(proto_px * 0.5)))
    geoms = {}  # 气泡序号到局部围栏与预精修内腔的映射。
    for index in range(1, bubble_count + 1):
        candidate = active[index - 1]
        x, y, w, h = candidate["area"]
        mask = candidate["mask"]
        inset = int(candidate.get("inset") or fill.inset_radius(w, h))
        pad = inset + fence_expand
        fx0, fy0 = max(0, x - pad), max(0, y - pad)
        fx1, fy1 = min(page_w, x + w + pad), min(page_h, y + h + pad)
        fwin = np.s_[fy0:fy1, fx0:fx1]
        # 连体气泡在 `_resolve_bubbles` 沿联合外缘内缩、共享切口处无间隙，扣除邻泡可直接守住切口。
        other_bubbles = (bubble_owner[fwin] > 0) & (bubble_owner[fwin] != index)

        local_area = _paste_in_window(fwin, [x, y, w, h], mask)
        raw = cv2.dilate(local_area, fill.ellipse(inset))  # 还原内缩后的原始气泡领地。
        raw[other_bubbles] = 0
        # 向非邻泡方向外扩补偿原型网格凹陷，供 4-连通泛洪安全贴合黑框内壁。
        fence = cv2.dilate(raw, fill.ellipse(fence_expand))
        fence[other_bubbles] = 0

        dom, opaque_only = fill.detect_raw_bubble_solid(original[fwin], raw)
        cavity = None  # 预精修光滑内腔；高密小字、渐变或复杂底气泡留待分割后判定。
        if dom is not None:
            refined = fill.refine_bubble_cavity(
                original[fwin], fence, dom, opaque_only=opaque_only
            )
            if np.any(refined):
                cavity = refined
        geoms[index] = _BubbleGeometry(
            box=[fx0, fy0, fx1 - fx0, fy1 - fy0],
            raw=raw,
            fence=fence,
            cavity=cavity,
        )
    return geoms


def _segment_page(active, original, inference, area_dir, runtime):
    """先预精修纯色气泡像素级内腔并划定各区归属，再运行 LGTextMask 分配笔画。"""
    shape = inference.shape[:2]
    area_owner = np.zeros(shape, np.uint16)  # 选区的几何归属，0 表示留白。
    bubble_count = 0  # 气泡在前，编号大于气泡总数的选区都是无框。
    for index, candidate in enumerate(active, 1):
        if candidate["kind"] != "bubble":
            break
        bubble_count += 1
        x, y, w, h = candidate["area"]
        mask = read_layout_area(area_dir / f"{candidate['regionId']}.png", (h, w))
        candidate["mask"] = mask
        area_owner[y : y + h, x : x + w][mask > 0] = index

    geoms = _build_bubble_geometries(active, bubble_count, original, area_owner)
    # 预精修出精确内腔的纯色气泡改以光滑内腔写入几何归属，避免粗糙多边形误吞骑边无框字。
    if any(geom.cavity is not None for geom in geoms.values()):
        area_owner.fill(0)
        for index in range(1, bubble_count + 1):
            geom = geoms[index]
            if geom.cavity is not None:
                fx, fy, fw, fh = geom.box
                area_owner[fy : fy + fh, fx : fx + fw][geom.cavity > 0] = index
            else:
                x, y, w, h = active[index - 1]["area"]
                area_owner[y : y + h, x : x + w][active[index - 1]["mask"] > 0] = index

    for index in range(bubble_count + 1, len(active) + 1):
        x, y, w, h = active[index - 1]["area"]
        area = area_owner[y : y + h, x : x + w]
        area[area == 0] = index

    # 笔画与几何范围分开记录，让骑泡无框文字可以认领气泡外的实际笔画。
    owners = np.zeros(shape, np.uint16)
    segments = []
    for index, candidate in enumerate(active, 1):
        bubble = index <= bubble_count
        x, y, w, h = candidate["area"]
        if bubble:
            geom = geoms[index]
            if geom.cavity is not None:
                cx, cy, cw, ch = cv2.boundingRect(geom.cavity)
                prompt = geom.cavity[cy : cy + ch, cx : cx + cw]
                origin = (geom.box[0] + cx, geom.box[1] + cy)
            else:
                prompt, origin = candidate["mask"], (x, y)
        else:
            prompt, origin = np.full((h, w), 255, np.uint8), (x, y)

        seg = repair.text_mask(
            inference,
            prompt,
            origin,
            lambda tensor: runtime.submit("text_mask", tensor).result(),
            large_dilate=not bubble,
        )
        segments.append(seg)
        reserved = area_owner[seg.window]
        if bubble:
            geom = geoms[index]
            # 气泡消字掩码按原始领地裁切，保留凹槽内的泡内触壁字，同时绝不越界污染他区。
            raw_in_seg = _paste_in_window(seg.window, geom.box, geom.raw)
            seg.erase[raw_in_seg == 0] = 0
            inner = reserved == index
            claim = (seg.erase > 0) & inner
            # 把泡底误判为文字时直接清空占位，避免污染背景采样与骑泡邻区。
            if np.any(inner) and (
                np.mean(claim[inner]) >= BUBBLE_OVERMASK_RATIO
                or np.mean((seg.core >= fill.CORE_MAIN_PROB)[inner])
                >= BUBBLE_OVERMASK_CORE_RATIO
            ):
                claim.fill(False)
        else:
            # 无框提示区外只允许补擦尚未划入其他选区的描边。
            seg.erase[(seg.prompt == 0) & (reserved != 0)] = 0
            claim = seg.erase > 0
        local = owners[seg.window]
        local[claim & (local == 0)] = index
        if not bubble:
            # 无框交叠处由小框接收两个窗口检出的笔画，避免大框误擦小框或直接裁掉漏检笔画。
            overlap = claim & (reserved > bubble_count) & (reserved != index)
            local[overlap] = reserved[overlap]

    return segments, owners, area_owner, geoms


def _valid_core(seg, owners, index):
    """取本区提示区内归属自身或未认领的字芯概率图，排除相邻区域已占笔画。"""
    local = owners[seg.window]
    return np.where(
        (seg.prompt > 0) & ((local == 0) | (local == index)),
        seg.core,
        0.0,
    )


def _measure_page(active, segments, owners, selected):
    """排除其他区域的笔画，同页气泡形成强共识时统一接管短文本与低置信气泡。"""
    measurements = []  # 与 active 一一对应的单区版式裁决结果。
    votes = []  # 本页高置信气泡投出的主导书写方向票池。
    for index, (candidate, seg) in enumerate(zip(active, segments, strict=True), 1):
        metrics = layout.measure(
            _valid_core(seg, owners, index),
            candidate["area"][2:],
            is_vertical=seg.is_vertical,
            raw_angle=seg.angle,
            text=selected[candidate["regionId"]],
        )
        measurements.append(metrics)
        if candidate["kind"] == "bubble" and metrics.confident:
            votes.append(metrics.direction)

    majority = None  # 同页气泡高置信投票形成共识后的主导书写方向。
    if len(votes) >= PAGE_DIR_MIN_BUBBLES:
        for direction in ("vertical-rl", "horizontal-tb"):
            if votes.count(direction) >= len(votes) * PAGE_DIR_MAJOR_RATIO:
                majority = direction
                break
    elif len(votes) == PAGE_DIR_UNANIMOUS_MIN and votes[0] == votes[1]:
        majority = votes[0]

    # 高置信气泡保留自身方向以支持混排，共识仅接管短文本与低置信气泡。
    if majority is not None:
        for candidate, metrics in zip(active, measurements, strict=True):
            if candidate["kind"] == "bubble" and not metrics.confident:
                metrics.direction = majority
    return measurements


def _plan_erase(plan, image, area, erase, protected, *, raw_bubble=None):
    """按背景决定本区走数学填色还是 LGInpaint，并确立允许写回的业务边界。"""
    bg = plan.background
    bubble = plan.region["kind"] == "bubble"
    if bg.mode == "transparent":
        # 透明底紧框外的描边可能仍与正文相连，只在保护区外延伸。
        seed = (erase > 0) & ~protected
        if not seed.any():
            seed = (area > 0) & ~protected
        reach = area if bubble else cv2.dilate(area, fill.ellipse(EDIT_RING_RADIUS))
        foreground = (image[:, :, 3] > 0) & (reach > 0) & ~protected
        if not seed.any():
            return
        plan.erase = fill.keep_connected(foreground, seed) | (
            seed.astype(np.uint8) * 255
        )
        return

    # 纯色或渐变气泡已精修至像素级内腔，直接填底且无需神经网络推理。
    if bubble and bg.mode in ("solid", "gradient"):
        surface = np.where(image[:, :, 3] == 255, area, 0) if bg.opaque_only else area
        if surface.any():
            plan.erase = surface
        return

    # 复杂底气泡依托 LGInpaint 线稿保护能力放宽至原始气泡领地，擦净贴壁残笔同时护住邻泡。
    if bubble:
        bubble_mask = raw_bubble if raw_bubble is not None else area
        bounds = (bubble_mask > 0) & ~protected
    else:
        bounds = ~protected
    strokes = np.where(bounds, erase, 0)
    solid_block = not bubble and bg.mode == "solid"
    if solid_block:
        strokes = cv2.morphologyEx(
            strokes, cv2.MORPH_CLOSE, fill.ellipse(STROKE_CLOSE_RADIUS)
        )
        strokes = cv2.dilate(strokes, fill.ellipse(SOLID_BLOCK_DILATE_RADIUS))
        strokes[protected] = 0
    if bg.opaque_only:
        strokes[image[:, :, 3] != 255] = 0
    if strokes.any():
        plan.erase = strokes
        if not solid_block:
            plan.inpaint_bounds = bounds


def _render_repair(plan, image, inference, matte_bg, context, bubble_filled, runtime):
    """按计划执行 LGInpaint 修复或数学填色，返回 `(repaired, effective_mask)`；不可修复时返回 `None`。"""
    if plan.erase is None:
        return None
    if plan.inpaint_bounds is not None:
        try:
            return _inpaint(
                image,
                inference,
                plan.origin,
                plan.erase,
                plan.background,
                runtime,
                write_mask=plan.inpaint_bounds,
                context_mask=context,
                matte_bg=matte_bg,
            )
        except repair.InvalidInpaintOutput:
            return None  # 模型输出无效时由成图端保留原图。
    # 严格纯色无框硬填底色防细字灰纹；气泡与透明/渐变区保留 1px 边缘平滑过渡。
    transition_width = (
        0.0
        if plan.region["kind"] == "block" and plan.background.mode == "solid"
        else fill.TRANSITION_WIDTH
    )
    # 无框跨区笔画与连体气泡共享切口共用联合外缘，避免在交界处出现半透明接缝。
    edge_mask = (
        context[plan.window]
        if plan.region["kind"] == "block"
        else bubble_filled[plan.window]
    )
    repaired = fill.render_fill(
        image,
        plan.erase,
        plan.background.surface,
        transition_width=transition_width,
        edge_mask=edge_mask,
    )
    return repaired, plan.erase


def _clip_region_geom(geom_mask, writable, foreign, erase_in_win, *, is_bubble):
    """按「己方笔画优先、气泡先于无框」裁切区域几何，避免侵占他区与断尾孤岛。"""
    clipped = np.where(writable, geom_mask, 0)
    if is_bubble and np.any(clipped) and np.any(erase_in_win):
        connected = fill.keep_connected(clipped, erase_in_win)
        if np.any(connected):
            clipped = connected
    if not np.any(clipped):
        clipped = np.where(~foreign, geom_mask, 0)
        if not np.any(clipped):
            clipped = geom_mask
    return clipped


def _prepare_page(page, selected, *, root, output, args, runtime):
    """全选中区前置像素级内腔精修与 LGTextMask 分割，统一驱动版式、消字与取色。"""
    page_id = page["pageId"]
    panels = page.pop("panels", [])
    candidates = page.pop("candidates")
    if not selected.keys() <= {candidate["regionId"] for candidate in candidates}:
        raise ValueError(f"Unknown selected region on {page_id}")
    page["regions"] = []
    if not selected:
        return []

    # 气泡优先。无框重叠时让小框先占位，避免标题大框吞掉副标题。包内仍按扫描序写入。
    active = [c for c in candidates if c["regionId"] in selected]
    active.sort(
        key=lambda c: 0 if c["kind"] == "bubble" else c["area"][2] * c["area"][3]
    )

    original, _ = load_source_image(
        root / page["original"], orientation=page["orientation"]
    )
    inference, matte_bg = _inference_view(original)
    shape = original.shape[:2]
    page_h, page_w = shape

    segments, owners, area_owner, geoms = _segment_page(
        active, original, inference, root / "areas" / page_id, runtime
    )
    measurements = _measure_page(active, segments, owners, selected)
    occupied = (owners != 0).astype(np.uint8) * 255
    writing = np.zeros(shape, bool)
    plans = {}  # 按占位顺序执行，最终按原始区域号取回。
    for index, (candidate, seg, metrics) in enumerate(
        zip(active, segments, measurements, strict=True), 1
    ):
        rid = candidate["regionId"]
        kind = candidate["kind"]
        is_bubble = kind == "bubble"

        sw = seg.window
        direction = metrics.direction
        angle = metrics.angle
        valid_core = _valid_core(seg, owners, index)
        # 沿最终方向与倾角估算原稿字号（像素），供绘字软锚定与 QA 缩字检测。
        source_font_size = layout.estimate_source_font_size(
            valid_core, direction, angle, text=selected[rid]
        )
        align, line_height, paragraph_gap = (
            layout.measure_block_bands(valid_core, direction)
            if not is_bubble and angle == 0.0
            else (None, None, None)
        )

        # 确定本区基础几何轮廓：气泡沿用扫描轮廓，无框按字芯紧缩并对称预留像素门禁留白。
        if is_bubble:
            geom = geoms[index]
            area_box = candidate["area"]
            raw_area_mask = candidate.pop("mask")
        else:
            geom = None
            tight = layout.oriented_block_mask(
                valid_core,
                angle,
                (sw[1].start, sw[0].start),
                shape,
                font_size=source_font_size,
            )
            if tight is not None:
                area_box, raw_area_mask = tight
            else:
                area_box = candidate["area"]
                raw_area_mask = np.full((area_box[3], area_box[2]), 255, np.uint8)

        # 构造包含基础轮廓、围栏（气泡）、笔画分割窗与安全包络余量的紧凑局部窗口。
        seg_box = [sw[1].start, sw[0].start, *seg.erase.shape[::-1]]
        boxes = [area_box, seg_box, geom.box] if is_bubble else [area_box, seg_box]
        ux, uy, uw, uh = layout.box_union(boxes)
        border = max(
            fill.CONTEXT_BORDER + (0 if is_bubble else EDIT_RING_RADIUS),
            repair.INPAINT_ENVELOPE_RADIUS,
        )
        win = np.s_[
            max(0, uy - border) : min(page_h, uy + uh + border),
            max(0, ux - border) : min(page_w, ux + uw + border),
        ]
        left, top = win[1].start, win[0].start
        image = original[win]
        owners_win = owners[win]
        writing_win = writing[win]
        reserved = area_owner[win]
        occupied_win = occupied[win]

        area_in_win = _paste_in_window(win, area_box, raw_area_mask)
        # 气泡过分割时已清空占位，消字仍保留泡内掩码；无框则按最终笔画归属消字。
        erase_in_win = (
            _paste_in_window(win, seg_box, seg.erase)
            if is_bubble
            else (owners_win == index).astype(np.uint8) * 255
        )
        foreign = (owners_win != 0) & (owners_win != index)
        # 未认领的像素仍归原选区，避免补描边时擦掉相邻按钮；交叠处按实际笔画归属。
        protected = foreign | (
            (owners_win == 0) & (reserved != 0) & (reserved != index)
        )

        # 气泡优先在预精修内腔上分析背景；未预精修或确认渐变底时按最终背景表面精修内腔，再补擦触壁字。
        cav_in_win = (
            _paste_in_window(win, geom.box, geom.cavity)
            if is_bubble and geom.cavity is not None
            else None
        )
        if is_bubble:
            bg_selection = cav_in_win if cav_in_win is not None else area_in_win
            bg = fill.analyze_background(image, bg_selection, occupied_win, bubble=True)
            fill_geom = area_in_win  # 气泡像素级消字填色几何，默认回退扫描内缩轮廓。
            if bg.mode in ("solid", "gradient") and bg.surface is not None:
                fence_in_win = _paste_in_window(win, geom.box, geom.fence)
                if cav_in_win is None or bg.mode == "gradient":
                    cav = fill.refine_bubble_cavity(
                        image, fence_in_win, bg.surface, opaque_only=bg.opaque_only
                    )
                    if np.any(cav):
                        cav_in_win = cav
                if cav_in_win is not None:
                    raw_in_win = _paste_in_window(win, geom.box, geom.raw)
                    core_in_win = _paste_in_window(win, seg_box, seg.core)
                    fill_geom = fill.add_touching_glyphs(
                        cav_in_win,
                        area_in_win,
                        raw_in_win,
                        fence_in_win,
                        core_in_win,
                        erase_in_win,
                    )
        else:
            fill_geom = area_in_win

        # 按「己方笔画优先、气泡先于无框」裁切掩码，避免侵占他区与断尾孤岛。
        writable = (owners_win == index) | ((owners_win == 0) & ~writing_win)
        # 气泡消字腔与排版腔职责解耦：消字严守同色泛洪内腔保护半透明发丝/网线，
        # 排版容器以完整扫描内缩轮廓为底盘并吸收精修外扩，避免裂口砍窄排字宽度。
        if is_bubble and fill_geom is not area_in_win:
            erase_area = _clip_region_geom(
                fill_geom, writable, foreign, erase_in_win, is_bubble=True
            )
            layout_mask = _clip_region_geom(
                area_in_win | fill_geom,
                writable,
                foreign,
                erase_in_win,
                is_bubble=True,
            )
        else:
            layout_mask = _clip_region_geom(
                fill_geom, writable, foreign, erase_in_win, is_bubble=is_bubble
            )
            erase_area = layout_mask
        writing_win |= layout_mask > 0

        if not is_bubble:
            # 无框可能被文字填满，向外采样时避开气泡和他区笔画。
            expanded = cv2.dilate(layout_mask, fill.ellipse(EDIT_RING_RADIUS))
            expanded[protected] = 0
            bg_selection = (
                expanded
                if np.count_nonzero((expanded > 0) & (occupied_win == 0))
                >= fill.FLAT_MIN_SAMPLES
                else (layout_mask | expanded)
            )
            bg = fill.analyze_background(
                image, bg_selection, occupied_win, bubble=False
            )

        # 取色保留提示区外的描边，只排除他区已认领的笔画；实底启用底色对比度校验。
        sub_owners = owners[sw]
        sample_region = (sub_owners == 0) | (sub_owners == index)
        text_color, stroke_color = fill.sample_text_style(
            original[sw],
            seg.core,
            seg.stroke,
            region=sample_region,
            target=bg.target,
            opaque_only=bg.opaque_only,
            solid_bg=bg.mode in ("solid", "gradient"),
        )

        # 汇总版式元数据。
        bx, by, bw, bh = cv2.boundingRect(layout_mask)
        region = {
            "regionId": rid,
            "kind": kind,
            "direction": direction,
            **_text_colors(text_color, stroke_color),
            "box": [left + bx, top + by, bw, bh],
            "patch": None,
        }
        if angle != 0.0:
            region["angle"] = angle
        if source_font_size is not None:
            region["sourceFontSize"] = source_font_size
        if align:
            region["align"] = align
        if line_height is not None:
            region["lineHeight"] = line_height
        if paragraph_gap is not None:
            region["paragraphGap"] = paragraph_gap

        plan = _RegionPlan(
            region=region,
            window=win,
            area=layout_mask[by : by + bh, bx : bx + bw].copy(),
            background=bg,
        )
        raw_bubble = (
            _paste_in_window(win, geom.box, geom.raw)
            if is_bubble and bg.mode == "complex"
            else None
        )
        _plan_erase(
            plan, image, erase_area, erase_in_win, protected, raw_bubble=raw_bubble
        )
        plans[rid] = plan

    # 开始修复前释放各区的概率图和围栏掩码，避免与 LGInpaint 的内存峰值叠加。
    del segments, measurements, geoms, seg, metrics
    # 背景分析完成后复用占位图为 LGInpaint 遮挡图；纯色/渐变气泡整腔填充单独记入 `bubble_filled`
    # 以消除连体切口接缝，避免整泡实心掩码污染邻近复杂底无框区的修复上下文。
    bubble_filled = np.zeros(shape, np.uint8)
    for plan in plans.values():
        if plan.erase is None:
            continue
        if plan.inpaint_bounds is not None:
            occupied[plan.window] |= plan.erase
        else:
            if plan.region["kind"] == "bubble":
                bubble_filled[plan.window] |= plan.erase
            if plan.region["kind"] == "block" or plan.background.mode == "transparent":
                occupied[plan.window] |= plan.erase

    for rid, plan in plans.items():
        image = original[plan.window]
        region = plan.region
        result = _render_repair(
            plan, image, inference, matte_bg, occupied, bubble_filled, runtime
        )
        if result is not None:
            repaired, effective_mask = result
            region["patch"] = _save_patch(
                output,
                page_id,
                rid,
                image,
                repaired,
                effective_mask,
                plan.origin,
                omit_unchanged=plan.inpaint_bounds is not None,
            )
        save(
            _layout_area_path(output, page_id, rid),
            plan.area,
            parameters=_MASK_PNG_PARAMS,
        )

    # 区域保持扫描顺序；显式阅读方向只重排条目，不改变区域编号。
    records = []
    for candidate in candidates:
        rid = candidate["regionId"]
        if rid not in selected:
            continue
        page["regions"].append(plans[rid].region)
        records.append({"pageId": page_id, "regionId": rid, "message": selected[rid]})
    if "readingDirection" in args:
        order = layout.page_group_order(
            [(region["kind"], region["box"]) for region in page["regions"]],
            inference,
            args["readingDirection"],
            page_id in args.get("spreadPageIds", ()),
            panels=panels,
        )
        records = [records[i] for i in order]
    return records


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

    by_page = {}  # pageId -> {regionId: message} 的已选原文映射。
    for pick in args["selected"]:
        selected = by_page.setdefault(pick["pageId"], {})
        region_id = pick["regionId"]
        if region_id in selected:
            raise ValueError(f"Duplicate selected region: {region_id}")
        message = pick.get("message")
        if not isinstance(message, str) or not message.strip():
            raise ValueError(f"Missing non-empty message for {region_id}")
        selected[region_id] = message
    # 逐页绑定已选区域并核查未知页编号。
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
    """每页单独写入距离场，供宿主按页绘字（保留对历史包 `parts` 的只读兼容）。"""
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
        item = {
            **layout.layout_fields(region),
            "kind": region["kind"],
            "size": [w, h],
            **_text_colors(region["textColor"], region.get("strokeColor")),
            **target,
            "distance": _distance_field(crop),
        }
        # 渲染期显式传 `strokeColor: null` 时清除包内实测描边色，恢复自动反色。
        if item.get("strokeColor") is None:
            item.pop("strokeColor", None)
        output.append(item)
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
    rgb = (overlay[covered, :3] * alpha + background[:, :3] * weight) / out_alpha
    destination[covered] = np.floor(
        np.concatenate((rgb, out_alpha * 255), axis=1) + 0.5
    ).astype(np.uint8)


def _read_patch_pixels(root, patch):
    """要求补丁为原尺寸 BGRA，透明度独立于覆盖掩码。"""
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
    """围绕整页掩码按外环与包络余量裁窗，返回局部切片及背景形态分析结果。"""
    img_h, img_w = original.shape[:2]
    x, y, w, h = cv2.boundingRect(mask)
    pad = max(fill.CONTEXT_BORDER + EDIT_RING_RADIUS, repair.INPAINT_ENVELOPE_RADIUS)
    left, top = max(0, x - pad), max(0, y - pad)
    right, bottom = min(img_w, x + w + pad), min(img_h, y + h + pad)
    win = np.s_[top:bottom, left:right]  # 含外环采样与包络余量的局部窗口切片。
    image = original[win]
    local_mask = mask[win]
    outer = cv2.dilate(local_mask, fill.ellipse(EDIT_RING_RADIUS))
    bg = fill.analyze_background(image, outer, local_mask)
    return win, image, local_mask, bg


def _erase_region_mask(
    original,
    inference,
    erase_mask,
    erase_mode,
    runtime,
    *,
    matte_bg,
    refine_mask=None,
    clip_to_mask=True,
):
    """按整块消字掩码生成补丁，自动分流纯色填充、透明清零、轮廓填补与 LGInpaint。

    手绘多边形或原区重擦通过 `refine_mask` 指定待提笔画范围，先经 LGTextMask 提取精细笔画再交由
    LGInpaint 修复（空笔画时自动保留原范围兜底），防止整块实心掩码残留字影。
    """
    if erase_mode not in ("auto", "contour"):
        raise ValueError(f"Unsupported erase mode: {erase_mode}")
    win, image, local_mask, bg = _crop_mask_context(original, erase_mask)
    origin = (win[1].start, win[0].start)
    effective_mask = local_mask
    if bg.opaque_only:
        effective_mask = np.where(image[:, :, 3] == 255, local_mask, 0)
        if not np.any(effective_mask):
            raise ValueError("No opaque pixels available to erase")
    segmented = None
    written_mask = effective_mask
    if erase_mode == "contour" and bg.mode != "transparent":
        repaired = image.copy()
        sampled = fill.sample_ring_color(
            image, effective_mask, local_mask, bg.target, opaque_only=bg.opaque_only
        )
        repaired[effective_mask > 0] = sampled
    elif bg.mode == "complex":
        inpaint_mask = effective_mask
        if refine_mask is not None:
            refine_local = effective_mask & refine_mask[win]
            if refine_local.any():
                segmented = repair.text_mask(
                    inference,
                    refine_local,
                    origin,
                    lambda tensor: runtime.submit("text_mask", tensor).result(),
                    large_dilate=False,
                    read_orient=False,
                )
                sw = segmented.window
                seg_box = [sw[1].start, sw[0].start, *segmented.erase.shape[::-1]]
                strokes = _paste_in_window(win, seg_box, segmented.erase) & refine_local
                if strokes.any():
                    inpaint_mask = np.where(refine_local > 0, strokes, effective_mask)
        # 含手绘多边形边界或未提炼出精细笔画时严守 `effective_mask`，原区提笔画重擦则放开 12px 包络。
        bounded = clip_to_mask or inpaint_mask is effective_mask
        repaired, written_mask = _inpaint(
            image,
            inference,
            origin,
            inpaint_mask,
            bg,
            runtime,
            write_mask=effective_mask if bounded else None,
            matte_bg=matte_bg,
        )
    else:
        repaired = fill.render_fill(image, effective_mask, bg.target)
    return image, repaired, written_mask, origin, bg, segmented


def _sample_manual_text(
    original,
    inference,
    local_mask,
    origin,
    bg,
    direction,
    angle,
    runtime,
    *,
    sample_style,
    segmented=None,
    text="",
):
    """为手工新建区域以局部多边形驱动 LGTextMask（优先复用消字阶段结果），提取字色描边并估算原字号。"""
    if segmented is None:
        # 仅消费字芯与描边通道，关闭大字膨胀与方向重采样以跳过无用连通域统计。
        segmented = repair.text_mask(
            inference,
            local_mask,
            origin,
            lambda tensor: runtime.submit("text_mask", tensor).result(),
            large_dilate=False,
            read_orient=False,
        )
    text_color = stroke_color = None
    if sample_style:
        text_color, stroke_color = fill.sample_text_style(
            original[segmented.window],
            segmented.core,
            segmented.stroke,
            region=segmented.prompt,
            target=bg.target,
            opaque_only=bg.opaque_only,
            solid_bg=bg.mode in ("solid", "gradient"),
        )
    # 仅保留多边形提示区内字芯估算原字号，避免紧邻气泡的笔画干扰。
    core_in_mask = np.where(segmented.prompt > 0, segmented.core, 0.0)
    source_font_size = layout.estimate_source_font_size(
        core_in_mask, direction, angle, text=text
    )
    return text_color, stroke_color, source_font_size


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

    # 叠加 0~1000 归一化主/辅刻度网格与坐标标签，供手工多边形精修定位。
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

    # 逐区叠画排版轮廓（绿线）、消字补丁轮廓（洋红线）与编号标签。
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
                if kind not in ("bubble", "block"):
                    raise ValueError(f"Invalid region kind: {kind}")
                if direction not in ("horizontal-tb", "vertical-rl"):
                    raise ValueError(f"Invalid region direction: {direction}")
                if not isinstance(message, str) or not message.strip():
                    raise ValueError("Created region requires non-empty message")
                mask = _rasterize_polygons(shape, spec.get("polygons"))
                rid = _next_region_id(page["regions"])
                x, y, w, h = cv2.boundingRect(mask)
                area_mask = mask[y : y + h, x : x + w]  # 新建区域的紧凑二值排版掩码。
                save(
                    _layout_area_path(root, page_id, rid),
                    area_mask,
                    parameters=_MASK_PNG_PARAMS,
                )
                erase_mode = spec.get("erase", "auto")
                crop_orig, repaired, written_mask, origin, bg, segmented = (
                    _erase_region_mask(
                        original,
                        inference,
                        mask,
                        erase_mode,
                        runtime,
                        matte_bg=matte_bg,
                        refine_mask=mask,
                    )
                )
                patch = _save_patch(
                    root,
                    page_id,
                    rid,
                    crop_orig,
                    repaired,
                    written_mask,
                    origin,
                    omit_unchanged=False,
                )
                angle = spec.get("angle")
                if type(angle) in (int, float) and angle == 0:
                    angle = None
                text_color = spec.get("textColor")
                stroke_color = spec.get("strokeColor")
                source_font_size = None  # 估算的原稿字号（像素），供绘字软锚定。
                # 需要自动取色或自动算字号时复用同一次 LGTextMask 推理，避免手工区缺少原字号锚点。
                if text_color is None or spec.get("fontSize") is None:
                    sampled_text, auto_stroke, source_font_size = _sample_manual_text(
                        original,
                        inference,
                        area_mask,
                        (x, y),
                        bg,
                        direction,
                        angle or 0.0,
                        runtime,
                        sample_style=text_color is None,
                        segmented=segmented,
                        text=message,
                    )
                    if text_color is None:
                        text_color = sampled_text
                        if stroke_color is None:
                            stroke_color = auto_stroke
                region = {
                    "regionId": rid,
                    "kind": kind,
                    "direction": direction,
                    **_text_colors(text_color, stroke_color),
                    "box": [x, y, w, h],
                    "patch": patch,
                    **({"angle": angle} if angle is not None else {}),
                    **(
                        {"sourceFontSize": source_font_size}
                        if source_font_size is not None
                        else {}
                    ),
                }
                # 按需透传新建区域携带的可选字体与描边样式，`font` 同步去除首尾空白。
                for key in ("font", "fontWeight", "fontSize", "strokeWidth"):
                    value = spec.get(key)
                    if value is not None:
                        region[key] = (
                            value.strip()
                            if key == "font" and isinstance(value, str)
                            else value
                        )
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
                had_patch = bool(np.any(erase_mask))
                if not had_patch:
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
                    actual_erase = erase_mode or "auto"
                    if poly_mask is None:
                        # 原区重擦：`auto` 合并排版区与旧补丁重提精细笔画（兼容缺补丁与 `contour -> auto`），`contour` 沿用现有范围。
                        if actual_erase == "auto":
                            erase_mask = layout_mask | erase_mask
                            refine_mask = erase_mask
                        else:
                            refine_mask = None
                    elif not had_patch or mode == "replace":
                        refine_mask = erase_mask
                    elif mode == "add":
                        refine_mask = poly_mask
                    else:
                        refine_mask = None
                    crop_orig, repaired, written_mask, origin, _, _ = (
                        _erase_region_mask(
                            original,
                            inference,
                            erase_mask,
                            actual_erase,
                            runtime,
                            matte_bg=matte_bg,
                            refine_mask=refine_mask,
                            clip_to_mask=poly_mask is not None,
                        )
                    )
                    item["patch"] = _save_patch(
                        root,
                        page_id,
                        item_id,
                        crop_orig,
                        repaired,
                        written_mask,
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
        """原图和译图按相同范围裁切，透明像素铺棋盘格。"""
        part = _matte_checker(image[y0:y1])
        return (
            cv2.resize(part, size, interpolation=cv2.INTER_AREA) if scale < 1 else part
        )

    left = preview_slice(original)
    right = left if translated is original else preview_slice(translated)
    concat = np.concatenate((left, right), axis=1)
    seg_trans = concat[:, size[0] :]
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
        # AVIF 的质量参数同时作用于 alpha，含透明图使用 100 以避免透明边界失真。
        options = {"quality": 100 if transparent else 90, "subsampling": "4:4:4"}
    elif format == "GIF":
        options = {"optimize": False}
        palette = rendered.convert("RGB")
        if transparent:
            # 量化至 255 色并预留调色板索引 255 表示二值透明像素。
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
    rendered.save(output, format=format, **options)


def _write_text_output(root, job, sheets):
    """单页一次合成，按需写出译图、双语双拼图或 QA 对照图；无改动且同格式页直接拷贝原字节。"""
    source = Path(job["original"])
    output = Path(job["output"]) if job.get("output") else None
    original, _ = load_source_image(source, orientation=job["orientation"])
    if original.shape[:2] != (job["height"], job["width"]):
        raise ValueError(f"Image dimensions do not match the package: {source}")
    layers = job.get("layers")
    bilingual, qa = job.get("bilingual"), job.get("qa")
    translated = original
    if layers is not None:
        translated = original.copy()
        _compose_text(translated, layers, root, sheets)
    if bilingual is not None:
        _save_output_image(bilingual, np.concatenate((original, translated), axis=1))
    if output is not None:
        if (
            layers is None
            and SOURCE_FORMATS[source.suffix.lower()]
            == SOURCE_FORMATS[output.suffix.lower()]
        ):
            output.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, output)  # 未改页原字节直通，保留 EXIF 与调色板。
        else:
            _save_output_image(output, translated)
            if qa is not None and output.suffix.lower() not in (".png", ".bmp"):
                # 有损或量化格式写出后重读，让 QA 图如实反映最终压缩外观。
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
