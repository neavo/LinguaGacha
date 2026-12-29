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

# LGLayout-20261229 推理与解码参数（类别 0: bubble, 1: block, 2: panel）。
LAYOUT_MAX_EDGE = 1024  # 长边缩放上限。
LAYOUT_MIN_LONG = 320  # 极小 UI 图温和上采样目标长边（防特征图过小漏检）。
LAYOUT_MAX_UPSCALE = 4.0  # 极小图上采样倍率上限。
LAYOUT_STRIDE = 32  # 最小右/底灰边对齐步长。
LAYOUT_THRESHOLDS = (0.35, 0.35, 0.45)  # bubble / block / panel 校准置信度门槛。
LAYOUT_NMS_IOU = 0.70  # 类内 NMS 交并比门槛。
LAYOUT_MAX_DET = 300  # 单页单类最大检出数。
BUBBLE_PROB_FLOOR = 0.50  # 气泡掩码标准概率底限，避免低门槛在长条漫上外扩越过细黑泡框。
MIN_BUBBLE_SHORT_EDGE = (
    8  # 内缩后气泡外接框最小短边（像素），拦截竞争残余的 1px 寄生细丝。
)
MIN_BUBBLE_INNER_RADIUS = (
    3.0  # 内缩后气泡自身最大内切圆半径下限，确保具备真实排字腔体。
)
BLOCK_CONTAIN_RATIO = 0.85  # 无框 `block` 嵌套包含去重覆盖率门槛。
BLOCK_OUTER_COVER_RATIO = 0.70  # 低分外包大框被多个高分子框合围的抑制门槛。

BUBBLE_PROMPT_EXTRA = 2  # 由内缩气泡掩码还原完整内腔时的额外容差（像素）。
BUBBLE_OVERMASK_RATIO = 0.85  # 笔画占比过高时，模型可能误选了泡底或光晕。
PAGE_DIR_MIN_BUBBLES = 3  # 计算同页气泡主导方向所需的最少高置信气泡数。
PAGE_DIR_MAJOR_RATIO = 0.85  # 打破低置信气泡平局所需的同页单向占比。
STROKE_CLOSE_RADIUS = 1  # 只闭合纯色底笔画内的像素级缺口，保留字间空隙。
EDIT_RING_RADIUS = 6  # 采样无框或手工选区外环背景的半径（像素）。
RECLAIM_COLOR_TOL = 20  # 消字后气泡同色回补的通道色差容差。
RECLAIM_CLOSE_EXTRA = 2  # 消字回补上界闭运算相对气泡内缩半径的额外余量（像素）。

INSPECT_PREVIEW_EDGE = 1600  # inspect_page 默认预览长边像素。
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
_MASK_PNG_PARAMS = (
    cv2.IMWRITE_PNG_COMPRESSION,
    1,
)  # 纯内部二值掩码优先写盘速度，仍为无损 PNG。
_INFERENCE_PAGE_WORKERS = (
    4  # 扫描与准备阶段的页间并发上限，兼顾重叠收益与高分图峰值内存。
)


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
    pad_b, pad_r = (-nh) % LAYOUT_STRIDE, (-nw) % LAYOUT_STRIDE
    padded = cv2.copyMakeBorder(
        resized, 0, pad_b, 0, pad_r, cv2.BORDER_CONSTANT, value=(114, 114, 114)
    )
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
                panels.append([x0, y0, x1, y1])
    return bubbles, blocks, panels


def _bubble_owners(bubbles, shape):
    """按 `mask_prob * score` 分配相邻气泡的共享像素，完成后释放整页浮点分数。"""
    best = np.zeros(shape, np.float32)  # 仅在有效气泡之间用加权概率裁决归属。
    raw_owner = np.zeros(shape, np.uint16)
    for idx, bubble in enumerate(bubbles, 1):
        x0, y0, x1, y1 = bubble["box"]
        prob = bubble["mask_prob"]
        weighted = prob * bubble["score"]
        roi_best = best[y0:y1, x0:x1]
        take = (weighted > roi_best) & (prob >= BUBBLE_PROB_FLOOR)
        roi_best[take] = weighted[take]
        raw_owner[y0:y1, x0:x1][take] = idx

    return raw_owner


def _resolve_bubbles(bubbles, shape):
    """剔除竞争后的碎片，沿气泡联合外边界内缩，保留共享切口。"""
    if not bubbles:
        return []
    raw_owner = _bubble_owners(bubbles, shape)
    cleaned_owner = np.zeros(shape, np.uint16)
    boxes = {}
    for idx, bubble in enumerate(bubbles, 1):
        x0, y0, x1, y1 = bubble["box"]
        sub = (raw_owner[y0:y1, x0:x1] == idx).astype(np.uint8)
        sub = fill.keep_major_mask(fill.fill_holes(sub))
        cx, cy, cw, ch = cv2.boundingRect(sub)
        if cw:
            cleaned_owner[y0:y1, x0:x1][sub > 0] = idx
            boxes[idx] = (x0 + cx, y0 + cy, cw, ch)

    resolved = []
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
        if min(iw, ih) < MIN_BUBBLE_SHORT_EDGE:
            continue
        mask = inner[iy : iy + ih, ix : ix + iw]
        if fill.inner_distance(mask).max() >= MIN_BUBBLE_INNER_RADIUS:
            resolved.append((left + ix, top + iy, iw, ih, mask.copy(), inset))
    return resolved


def _inside_bubble(box, bubbles):
    """同一段文字可能同时检出气泡与无框。按单个泡的实际轮廓去重，保留跨泡文字。"""
    x0, y0, x1, y1 = box
    required = (x1 - x0) * (y1 - y0) * BLOCK_CONTAIN_RATIO
    for x, y, w, h, mask, inset in bubbles:
        # 小气泡内缩后面积比例变化明显，按识图切片的同一半径还原泡壁。
        bounds = (x - inset, y - inset, x + w + inset, y + h + inset)
        if layout.overlap_area(box, bounds) < required:
            continue
        outline = cv2.dilate(np.pad(mask, inset), fill.ellipse(inset))
        left, top = bounds[:2]
        overlap = outline[max(0, y0 - top) : y1 - top, max(0, x0 - left) : x1 - left]
        if cv2.countNonZero(overlap) >= required:
            return True
    return False


def _dedup_blocks(blocks, bubbles):
    """去掉重复检出的泡内文字，再处理无框区域之间的嵌套。"""
    blocks = [b for b in blocks if not _inside_bubble(b["box"], bubbles)]
    if len(blocks) < 2:
        return blocks
    boxes = [block["box"] for block in blocks]
    areas = [(x1 - x0) * (y1 - y0) for x0, y0, x1, y1 in boxes]
    # 同一对框只判断一次包含关系。先去掉包住多条独立正文的低分外框，再去掉存活外框内的残行。
    children = [[] for _ in blocks]
    drop = set()
    for i, outer in enumerate(boxes):
        x0, y0, x1, y1 = outer
        stronger = []
        for j, child in enumerate(boxes):
            if areas[j] >= areas[i]:
                continue
            if layout.overlap_area(outer, child) < BLOCK_CONTAIN_RATIO * areas[j]:
                continue
            children[i].append(j)
            if blocks[j]["score"] > blocks[i]["score"]:
                stronger.append(child)
        if len(stronger) >= 2:
            # 子框可能相交，只累计它们在外框内的并集。
            covered = np.zeros((y1 - y0, x1 - x0), np.uint8)
            for left, top, right, bottom in stronger:
                covered[
                    max(0, top - y0) : bottom - y0, max(0, left - x0) : right - x0
                ] = 1
            if cv2.countNonZero(covered) >= BLOCK_OUTER_COVER_RATIO * areas[i]:
                drop.add(i)

    for i in sorted(range(len(blocks)), key=areas.__getitem__, reverse=True):
        if i not in drop:
            drop.update(children[i])
    return [block for i, block in enumerate(blocks) if i not in drop]


def scan_page(spec, root, runtime):
    """单模型 LGLayout 版面扫描、分镜感知排序与高清切片图集生成。"""
    page_id = spec["pageId"]
    original, orientation = load_source_image(root / spec["original"])
    image, _ = _inference_view(original)
    height, width = image.shape[:2]

    tensor, scale, resized_shape = _layout_input(image)
    output0, output1 = runtime.submit("layout", tensor).result()
    raw_bubbles, raw_blocks, panels = _decode_layout(
        output0, output1, (height, width), scale, resized_shape
    )
    resolved_bubbles = _resolve_bubbles(raw_bubbles, (height, width))
    clean_blocks = _dedup_blocks(raw_blocks, resolved_bubbles)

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
        return None  # LaMa 未改变笔画时，成图保留原文。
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
    target,
    runtime,
    *,
    filled=None,
    fill_surface=None,
    transition_width=fill.TRANSITION_WIDTH,
    context_mask=None,
    matte_bg,
):
    """用原图推理，再将 LaMa 像素与同区填色合成到局部补丁。"""
    pixels = repair.inpaint(
        inference,
        mask,
        origin,
        lambda tensor: runtime.submit("inpaint", tensor).result(),
        context_mask=context_mask,
    )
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
            pixels = (
                ((pixels.astype(np.float32) * 255.0 - matte_bg * (255 - alpha)) / alpha)
                .clip(0, 255)
                .round()
                .astype(np.uint8)
            )
        repaired[selected, 3] = alpha
    repaired[selected, :3] = pixels
    return repaired


def _text_colors(text_color, stroke_color):
    """封包和绘字共用颜色字段。未测到描边时须省略 `strokeColor`，由绘字端自动反色。"""
    colors = {"textColor": text_color}
    if stroke_color is not None:
        colors["strokeColor"] = stroke_color
    return colors


@dataclass(slots=True)
class _RegionPlan:
    """单个选中区的排版和消字计划。没有可消笔画时仍须保存排版区。"""

    region: dict  # 区域清单项，写回 patch 并在气泡回补净增时更新 box。
    index: int  # 在 owners 中的区域编号。
    window: tuple[slice, slice]  # 原图上的紧凑操作窗口。
    area: np.ndarray  # 与区域框同尺寸的排版掩码，消字后可回补。
    background: fill.Background  # 保留同一份背景判定，修复和回补共用。
    own_erase: np.ndarray  # 本区消字掩码，限定气泡回补种子的范围。
    fill_transition: float = fill.TRANSITION_WIDTH
    filled: np.ndarray | None = None
    lama: np.ndarray | None = None

    @property
    def origin(self):
        """补丁窗口在原图中的左上角。"""
        return self.window[1].start, self.window[0].start

    @property
    def mask(self):
        """合并同一区域内的填色和修复掩码。"""
        if self.filled is not None and self.lama is not None:
            return self.filled | self.lama
        return self.filled if self.filled is not None else self.lama


def _reclaim_bubble_area(
    repaired_win,
    plan,
    *,
    bubble_writing_win,
    owners_win,
):
    """在消字完成图上回补与泡底同色连通的己方文字安全区；无净增时返回 `None`。"""
    left, top = plan.origin
    rx, ry, rw, rh = plan.region["box"]
    wh, ww = repaired_win.shape[:2]
    area = np.zeros((wh, ww), np.uint8)
    area[ry - top : ry - top + rh, rx - left : rx - left + rw] = plan.area
    area_mask = area > 0

    # 填色只覆盖泡内，泡外补擦只取自本区笔画，比较补丁色差不会产生额外种子。
    seed_outside = (plan.own_erase > 0) & ~area_mask
    if not np.any(seed_outside):
        return None

    sample_mask = (
        area_mask & (repaired_win[:, :, 3] == 255)
        if plan.background.opaque_only
        else area_mask
    )
    inside = repaired_win[sample_mask]
    if len(inside) < fill.FLAT_MIN_SAMPLES:
        return None
    bg_color = np.rint(np.median(inside, axis=0)).astype(np.int16)
    inside_diff = np.max(np.abs(inside.astype(np.int16) - bg_color), axis=1)
    if float(np.mean(inside_diff <= RECLAIM_COLOR_TOL)) < fill.FLAT_COVERAGE:
        return None

    inset_r = fill.inset_radius(rw, rh)
    envelope = (
        cv2.morphologyEx(
            (area_mask | seed_outside).astype(np.uint8) * 255,
            cv2.MORPH_CLOSE,
            fill.ellipse(inset_r + RECLAIM_CLOSE_EXTRA),
        )
        > 0
    )
    same_color = (
        np.max(np.abs(repaired_win.astype(np.int16) - bg_color), axis=2)
        <= RECLAIM_COLOR_TOL
    )
    if plan.background.opaque_only:
        same_color &= repaired_win[:, :, 3] == 255
    safe_color = (
        cv2.erode(
            same_color.astype(np.uint8) * 255,
            fill.ellipse(inset_r),
            borderType=cv2.BORDER_CONSTANT,
            borderValue=0,
        )
        > 0
    )
    forbidden = (bubble_writing_win & ~area_mask) | (
        (owners_win != 0) & (owners_win != plan.index)
    )
    if not np.any(envelope & safe_color & ~area_mask & ~forbidden):
        return None
    candidate = (area_mask | (envelope & safe_color)) & ~forbidden
    reclaimed = fill.fill_holes(fill.keep_connected(candidate, area_mask))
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


def _bubble_prompt_local(area_owner, candidate, index):
    """局部还原气泡内腔，排除其他选区后交给 `LGTextMask`。"""
    h, w = area_owner.shape
    x, y, bw, bh = candidate["area"]
    expand = candidate["inset"] + BUBBLE_PROMPT_EXTRA
    px0, py0 = max(0, x - expand), max(0, y - expand)
    px1, py1 = min(w, x + bw + expand), min(h, y + bh + expand)
    prompt = np.zeros((py1 - py0, px1 - px0), np.uint8)
    prompt[y - py0 : y - py0 + bh, x - px0 : x - px0 + bw] = candidate["mask"]
    prompt = cv2.dilate(prompt, fill.ellipse(expand))
    other = area_owner[py0:py1, px0:px1]
    prompt[(other > 0) & (other != index)] = 0
    return prompt, (px0, py0)


def _paste_in_window(window, box, mask):
    """将排版区或分割掩码贴到包含两者的联合窗口。"""
    ys, xs = window
    x, y, w, h = box
    left, top = x - xs.start, y - ys.start
    canvas = np.zeros((ys.stop - ys.start, xs.stop - xs.start), mask.dtype)
    canvas[top : top + h, left : left + w] = mask
    return canvas


def _segment_page(active, inference, area_dir, runtime):
    """先划定各区范围，再分配笔画。跨区时只允许外扩到无人占用的空隙。"""
    shape = inference.shape[:2]
    area_owner = np.zeros(shape, np.uint16)  # 选区的几何归属，0 表示留白。
    bubble_count = 0  # 气泡在前，编号大于气泡总数的选区都是无框。
    for index, candidate in enumerate(active, 1):
        x, y, w, h = candidate["area"]
        area = area_owner[y : y + h, x : x + w]
        if candidate["kind"] == "block":
            area[area == 0] = index
            continue
        bubble_count += 1
        mask = read_layout_area(area_dir / f"{candidate['regionId']}.png", (h, w))
        candidate["mask"] = mask
        area[mask > 0] = index

    # 笔画与几何范围分开记录，让骑泡文字可以认领气泡边缘的实际笔画。
    owners = np.zeros(shape, np.uint16)
    segments = []
    for index, candidate in enumerate(active, 1):
        bubble = index <= bubble_count
        if bubble:
            prompt, origin = _bubble_prompt_local(area_owner, candidate, index)
        else:
            x, y, w, h = candidate["area"]
            prompt, origin = np.full((h, w), 255, np.uint8), (x, y)

        seg = repair.text_mask(
            inference,
            prompt,
            origin,
            lambda tensor: runtime.submit("text_mask", tensor).result(),
            large_dilate=not bubble,
        )
        segments.append(seg)
        # 提示区外只允许补擦尚未划入其他选区的描边。
        reserved = area_owner[seg.window]
        seg.erase[(seg.prompt == 0) & (reserved != 0)] = 0
        claim = seg.erase > 0
        if bubble:
            inner = reserved == index
            # 把泡底误判为文字时，仅用字芯占位，给背景采样和骑泡无框文字留出空间。
            if np.mean(claim[inner]) >= BUBBLE_OVERMASK_RATIO:
                seg.erase[~inner] = 0
                core = (seg.core >= fill.CORE_MAIN_PROB) & inner
                if np.mean(core[inner]) >= BUBBLE_OVERMASK_RATIO:
                    claim.fill(False)
                else:
                    claim = (
                        cv2.dilate(core.astype(np.uint8), fill.ellipse(1)) > 0
                    ) & inner
        local = owners[seg.window]
        local[claim & (local == 0)] = index
        if not bubble:
            # 无框交叠处由小框接收两个窗口检出的笔画，避免大框误擦小框或直接裁掉漏检笔画。
            overlap = claim & (reserved > bubble_count) & (reserved != index)
            local[overlap] = reserved[overlap]

    return segments, owners, area_owner


def _measure_page(active, segments, owners):
    """排除其他区域的笔画，低置信气泡仅在同页方向明确时跟随多数。"""
    measurements = []
    votes = []
    for index, (candidate, seg) in enumerate(zip(active, segments, strict=True), 1):
        local = owners[seg.window]
        valid = (seg.prompt > 0) & ((local == 0) | (local == index))
        metrics = layout.measure(
            np.where(valid, seg.core, 0.0), candidate["area"][2:], candidate["kind"]
        )
        measurements.append(metrics)
        if candidate["kind"] == "bubble" and metrics.confident:
            votes.append(metrics.direction)

    if len(votes) >= PAGE_DIR_MIN_BUBBLES:
        for direction in ("vertical-rl", "horizontal-tb"):
            if votes.count(direction) >= len(votes) * PAGE_DIR_MAJOR_RATIO:
                for candidate, metrics in zip(active, measurements, strict=True):
                    if candidate["kind"] == "bubble" and not metrics.confident:
                        metrics.direction = direction
                break
    return measurements


def _plan_erase(plan, image, area, protected, occupied):
    """按背景确定本区填色和 LaMa 各自覆盖的笔画，保留其他区域的内容。"""
    bg = plan.background
    bubble = plan.region["kind"] == "bubble"
    erase = plan.own_erase
    if bg.mode == "transparent":
        # 透明底紧框外的描边可能仍与正文相连，只在保护区外延伸。
        seed = (erase > 0) & ~protected
        if not seed.any():
            seed = (area > 0) & ~protected
        reach = area if bubble else cv2.dilate(area, fill.ellipse(EDIT_RING_RADIUS))
        foreground = (image[:, :, 3] > 0) & (reach > 0) & ~protected
        if not seed.any():
            return
        plan.filled = fill.keep_connected(foreground, seed) | (
            seed.astype(np.uint8) * 255
        )
        return

    # 纯色或渐变气泡直接填底，仅对溢出泡外的笔画做修复。
    if bubble and bg.mode in ("solid", "gradient"):
        surface = np.where(image[:, :, 3] == 255, area, 0) if bg.opaque_only else area
        if surface.any():
            plan.filled = surface
            if bg.mode == "solid":
                # 低分辨率轮廓可能侵入黑框或彩色内晕，优先只填与内芯相连的部分。
                text = (occupied | erase) & surface
                core = fill.core_fill_mask(image, surface, text, bg.target)
                if core.any():
                    plan.filled = core
                    plan.fill_transition = fill.CORE_TRANSITION_WIDTH
        protected |= area > 0  # 泡内已经填底，不再送入 LaMa。

    strokes = np.where(protected, 0, erase)
    solid_block = not bubble and bg.mode == "solid"
    if solid_block:
        strokes = cv2.morphologyEx(
            strokes, cv2.MORPH_CLOSE, fill.ellipse(STROKE_CLOSE_RADIUS)
        )
        strokes[protected] = 0
    if bg.opaque_only:
        strokes[image[:, :, 3] != 255] = 0
    if strokes.any():
        if solid_block:
            plan.filled = strokes
        else:
            plan.lama = strokes


def _render_repair(plan, image, inference, matte_bg, context, runtime):
    """修复不可用时保留能独立完成的填色；两者都没有则由成图端保留原图。"""
    if plan.lama is not None:
        try:
            return _inpaint(
                image,
                inference,
                plan.origin,
                plan.lama,
                plan.background.target,
                runtime,
                filled=plan.filled,
                fill_surface=plan.background.surface,
                transition_width=plan.fill_transition,
                context_mask=context,
                matte_bg=matte_bg,
            )
        except repair.InvalidInpaintOutput:
            pass  # 继续使用同区可用的纯色或渐变填充。
    if plan.filled is None:
        return None
    # 同一笔画可能跨越两个无框区。只柔化联合外缘，避免在分界处各留一半原色。
    return fill.render_fill(
        image,
        plan.filled,
        plan.background.surface,
        transition_width=plan.fill_transition,
        edge_mask=context[plan.window] if plan.region["kind"] == "block" else None,
    )


def _write_layout(plan, repaired, owners, bubble_writing, output, page_id):
    """气泡先回补安全留白，无框再扣除该页已确定的气泡排版区。"""
    region = plan.region
    rid = region["regionId"]
    if region["kind"] == "bubble":
        if plan.background.target is not None and region["patch"] is not None:
            reclaimed = _reclaim_bubble_area(
                repaired,
                plan,
                bubble_writing_win=bubble_writing[plan.window],
                owners_win=owners[plan.window],
            )
            if reclaimed is not None:
                region["box"], plan.area, gained = reclaimed
                bubble_writing[plan.window] |= gained
    elif bubble_writing is not None:
        # 气泡回补可能侵入无框留白，排版区在写盘前扣除新增占位。
        x, y, w, h = region["box"]
        overlap = bubble_writing[y : y + h, x : x + w] & (plan.area > 0)
        if overlap.any():
            trimmed = np.where(overlap, 0, plan.area)
            ux, uy, uw, uh = cv2.boundingRect(trimmed)
            if uw:
                plan.area = trimmed[uy : uy + uh, ux : ux + uw]
                region["box"] = [x + ux, y + uy, uw, uh]
    save(
        _layout_area_path(output, page_id, rid), plan.area, parameters=_MASK_PNG_PARAMS
    )


def _prepare_page(page, selected, *, root, output, args, runtime):
    """全选中区前置 LGTextMask-20261229，由像素级三通道掩码统一驱动版式、消字与取色。"""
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

    segments, owners, area_owner = _segment_page(
        active, inference, root / "areas" / page_id, runtime
    )
    measurements = _measure_page(active, segments, owners)
    occupied = (owners != 0).astype(np.uint8) * 255
    writing = np.zeros(shape, bool)
    bubble_writing = writing if active[0]["kind"] == "bubble" else None
    plans = {}  # 按占位顺序执行，最终按原始区域号取回。
    for index, (candidate, seg, metrics) in enumerate(
        zip(active, segments, measurements, strict=True), 1
    ):
        rid = candidate["regionId"]
        kind = candidate["kind"]
        is_bubble = kind == "bubble"
        if not is_bubble and writing is bubble_writing:
            # 混排页从首个无框区开始另记占位，气泡回补只读取气泡范围。
            writing = writing.copy()

        sw = seg.window
        direction = metrics.direction
        angle = layout.estimate_angle(metrics)

        # 确定本区几何排版掩码：气泡沿用内缩轮廓，倾斜无框矫正为紧致定向旋转矩形（OBBox）。
        if is_bubble:
            area_box = candidate["area"]
            raw_area_mask = candidate.pop("mask")
        else:
            obbox = (
                layout.oriented_block_mask(
                    metrics, angle, (sw[1].start, sw[0].start), shape
                )
                if angle != 0.0
                else None
            )
            if obbox is not None:
                area_box, raw_area_mask = obbox
            else:
                area_box = candidate["area"]
                raw_area_mask = np.full((area_box[3], area_box[2]), 255, np.uint8)

        # 构造包含排版区、笔画分割窗与平滑边界余量的紧凑局部窗口。
        seg_box = [sw[1].start, sw[0].start, *seg.erase.shape[::-1]]
        ux, uy, uw, uh = layout.box_union([area_box, seg_box])
        border = fill.CONTEXT_BORDER + (0 if is_bubble else EDIT_RING_RADIUS)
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
        # 气泡误选泡底时占位只看字芯，消字仍用泡内掩码。无框则按最终笔画归属消字。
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

        # 按「己方笔画优先、气泡先于无框」裁切本区排版掩码，避免侵占他区与断尾孤岛。
        writable = (owners_win == index) | ((owners_win == 0) & ~writing_win)
        layout_mask = np.where(writable, area_in_win, 0)
        if is_bubble and np.any(layout_mask) and np.any(erase_in_win):
            connected = fill.keep_connected(layout_mask, erase_in_win)
            if np.any(connected):
                layout_mask = connected
        if not np.any(layout_mask):
            layout_mask = np.where(~foreign, area_in_win, 0)
            if not np.any(layout_mask):
                layout_mask = area_in_win
        writing_win |= layout_mask > 0

        # 无框可能被文字填满，向外采样时避开气泡和他区笔画。
        if is_bubble:
            bg_selection = layout_mask
        else:
            expanded = cv2.dilate(layout_mask, fill.ellipse(EDIT_RING_RADIUS))
            expanded[protected] = 0
            bg_selection = (
                expanded
                if np.count_nonzero((expanded > 0) & (occupied_win == 0))
                >= fill.FLAT_MIN_SAMPLES
                else (layout_mask | expanded)
            )
        bg = fill.analyze_background(
            image, bg_selection, occupied_win, bubble=is_bubble
        )

        # 取色保留提示区外的描边，只排除他区已认领的笔画。
        sub_owners = owners[sw]
        sample_region = (sub_owners == 0) | (sub_owners == index)
        text_color, stroke_color = fill.sample_text_style(
            original[sw],
            seg.core,
            seg.stroke,
            region=sample_region,
            target=bg.target,
            opaque_only=bg.opaque_only,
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
        if not is_bubble and (size := metrics.source_font_size) is not None:
            region["sourceFontSize"] = size
        if not angle and metrics.align:
            region["align"] = metrics.align

        plan = _RegionPlan(
            region=region,
            index=index,
            window=win,
            area=layout_mask[by : by + bh, bx : bx + bw].copy(),
            background=bg,
            own_erase=erase_in_win,
        )
        _plan_erase(plan, image, layout_mask, protected, occupied_win)
        plans[rid] = plan

    # 开始修复前释放各区的概率图和字芯点集，避免与 LaMa 的内存峰值叠加。
    del segments, measurements, seg, metrics
    # 背景分析完成后复用占位图为 LaMa 遮挡图，所有区域共享同一份上下文。
    for plan in plans.values():
        if plan.lama is not None:
            occupied[plan.window] |= plan.lama
        # 直接填底的气泡保留背景上下文，只遮挡实际文字。
        if plan.filled is not None and (
            plan.region["kind"] == "block" or plan.background.mode == "transparent"
        ):
            occupied[plan.window] |= plan.filled

    for rid, plan in plans.items():
        image = original[plan.window]
        region = plan.region
        repaired = _render_repair(plan, image, inference, matte_bg, occupied, runtime)
        if repaired is not None:
            region["patch"] = _save_patch(
                output,
                page_id,
                rid,
                image,
                repaired,
                plan.mask,
                plan.origin,
                omit_unchanged=plan.filled is None,
            )
        _write_layout(plan, repaired, owners, bubble_writing, output, page_id)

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

    by_page = {}
    for pick in args["selected"]:
        selected = by_page.setdefault(pick["pageId"], {})
        region_id = pick["regionId"]
        if region_id in selected:
            raise ValueError(f"Duplicate selected region: {region_id}")
        message = pick.get("message")
        if not isinstance(message, str) or not message.strip():
            raise ValueError(f"Missing non-empty message for {region_id}")
        selected[region_id] = message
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
    """为手工新建区域直接以局部多边形掩码驱动三通道 LGTextMask 提取字芯与实色描边。"""
    x, y, w, h = cv2.boundingRect(mask)
    local_mask = mask[y : y + h, x : x + w]
    segmented = repair.text_mask(
        inference,
        local_mask,
        (x, y),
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
                if text_color is None:
                    text_color, auto_stroke = _sample_manual_text_style(
                        original, inference, mask, bg, runtime
                    )
                    if stroke_color is None:
                        stroke_color = auto_stroke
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
            shutil.copyfile(source, output)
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
