"""扫描阶段：LGLayout 版面检测、掩码竞争与去重、分镜感知排序及高清切片预览生成。"""

import json
from pathlib import Path

import annotate
import cv2
import fill
import image_io
import layout
import numpy as np

# LGLayout 推理与解码参数（类别 0: bubble, 1: block, 2: panel）。
LAYOUT_MAX_EDGE = 1024  # 长边缩放上限。
LAYOUT_MIN_LONG = 320  # 极小 UI 图温和上采样目标长边（防特征图过小漏检）。
LAYOUT_MAX_UPSCALE = 4.0  # 极小图上采样倍率上限。
LAYOUT_STRIDE = 32  # 最小右/底灰边对齐步长。
LAYOUT_THRESHOLDS = (0.35, 0.35, 0.45)  # bubble / block / panel 校准置信度门槛。
LAYOUT_NMS_IOU = 0.70  # 类内 NMS 交并比门槛。
LAYOUT_MAX_DET = 300  # 单页单类最大检出数。
BUBBLE_PROB_FLOOR = 0.50  # 气泡掩码概率底限，防止低门槛越过长条漫细黑泡框。
MIN_BUBBLE_INNER_RADIUS = (
    4.0  # 内缩后气泡最大内切圆半径下限（对应 >=8px 排字腔体），拦细丝。
)
BLOCK_CONTAIN_RATIO = 0.85  # 判定泡内文字与无框嵌套包含的覆盖率门槛。
BLOCK_OUTER_COVER_RATIO = 0.55  # 低分外框须被更高分子块并集实质覆盖的下限，防吞丢正文。
COMPOSITE_CONTAIN_RATIO = 0.70  # 判定合体父泡或合包分镜包含独立子区的覆盖率下限。
DUP_BOX_IOU = 0.50  # 判定同目标重复检测的交并比下限（保留低 IoU 画中画）。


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
        children = [
            j
            for j, box in enumerate(boxes)
            if areas[j] < areas[i]
            and layout.overlap_area(outer, box) >= COMPOSITE_CONTAIN_RATIO * areas[j]
        ]  # 被当前框显著包含的更小候选子区。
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
        # 保留内缩半径内的邻泡，连体处只沿联合外缘内缩；局部距离场避免分配整页浮点图。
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
    """同一段文字可能同时检出气泡与无框；按单个泡的实际轮廓去重，保留跨泡文字。"""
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
        stronger = _distinct_box_indices(
            boxes,
            areas,
            [j for j in children[i] if ordered[j]["score"] > ordered[i]["score"]],
        )  # 外框内彼此独立且分数高于外框的子块。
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


def _scan_page(spec, root, runtime):
    """单模型 LGLayout 版面扫描、分镜感知排序与高清切片图集生成。"""
    page_id = spec["pageId"]
    original, orientation = image_io.load_source_image(root / spec["original"])
    image, _ = image_io.inference_view(original)
    height, width = image.shape[:2]

    tensor, scale, resized_shape = _layout_input(image)
    output0, output1 = runtime.submit("layout", tensor).result()
    raw_bubbles, raw_blocks, raw_panels = _decode_layout(
        output0, output1, (height, width), scale, resized_shape
    )
    resolved_bubbles = _resolve_bubbles(raw_bubbles, (height, width))
    clean_blocks = _dedup_blocks(raw_blocks, resolved_bubbles)
    panels = _dedup_panels(raw_panels)

    items = []  # 候选区元组 `(kind, [x, y, w, h], mask_or_none, inset_or_none)`。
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

    candidates = []  # 按阅读序输出的候选区域清单。
    preview_masks = {}  # 气泡 regionId 到扫描二值轮廓的映射，供切片图集扣减邻区。
    for index, item_idx in enumerate(order, 1):
        kind, area, mask, inset = items[item_idx]
        rid = f"r{index:04d}"
        candidate = {"regionId": rid, "kind": kind, "area": area}
        if kind == "bubble":
            image_io.save(
                root / "areas" / page_id / f"{rid}.png",
                mask,
                parameters=image_io.MASK_PNG_PARAMS,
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
    preview_image = image_io.matte_checker(original) if candidates else None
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
    results = image_io.run_pages(
        args["pages"],
        lambda page: _scan_page(page, root, runtime),
        max_workers=image_io.INFERENCE_PAGE_WORKERS,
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
