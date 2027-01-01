"""按需精修维护阶段：刻度定位参考图（`inspect_page`）与多边形掩码编辑、重擦、漏检新建（`edit_regions`）。"""

import json
import re
from pathlib import Path

import cv2
import fill
import image_io
import layout
import numpy as np
import repair

INSPECT_PREVIEW_EDGE = 1600  # inspect_page 默认预览长边像素。
INSPECT_NORM_SCALE = 1000  # 刻度定位参考图与手工多边形共用的归一化坐标上限。
INSPECT_GRID_MAJOR = 100  # 刻度参考图主网格间距（归一化单位）。
INSPECT_GRID_MINOR = 50  # 刻度参考图辅助网格间距（归一化单位）。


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
        full[y : y + h, x : x + w] = image_io.read_binary_mask(
            root / info["mask"], (h, w)
        )
    else:
        x, y, w, h = region["box"]
        full[y : y + h, x : x + w] = image_io.read_packaged_area(root, page_id, region)
    return full


def _crop_mask_context(original, mask):
    """围绕整页掩码按外环与包络余量裁窗，返回局部切片及背景形态分析结果。"""
    img_h, img_w = original.shape[:2]
    x, y, w, h = cv2.boundingRect(mask)
    pad = max(
        fill.CONTEXT_BORDER + fill.RING_SAMPLE_RADIUS, repair.INPAINT_ENVELOPE_RADIUS
    )
    left, top = max(0, x - pad), max(0, y - pad)
    right, bottom = min(img_w, x + w + pad), min(img_h, y + h + pad)
    win = np.s_[top:bottom, left:right]  # 含外环采样与包络余量的局部窗口切片。
    image = original[win]
    local_mask = mask[win]
    outer = cv2.dilate(local_mask, fill.ellipse(fill.RING_SAMPLE_RADIUS))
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
    segmented = None  # 复杂底提笔画时的分割结果，供手工新建区域复用。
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
                    inference, refine_local, origin, runtime, read_orient=False
                )
                sw = segmented.window
                seg_box = [sw[1].start, sw[0].start, *segmented.erase.shape[::-1]]
                strokes = (
                    image_io.paste_in_window(win, seg_box, segmented.erase)
                    & refine_local
                )
                if strokes.any():
                    inpaint_mask = np.where(refine_local > 0, strokes, effective_mask)
        # 含手绘多边形边界或未提炼出精细笔画时严守 `effective_mask`，原区提笔画重擦则放开 12px 包络。
        bounded = clip_to_mask or inpaint_mask is effective_mask
        repaired, written_mask = repair.inpaint_region(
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
        # 仅消费字芯与描边通道，关闭方向重采样以跳过无用连通域统计。
        segmented = repair.text_mask(
            inference, local_mask, origin, runtime, read_orient=False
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
            solid_bg=bg.mode == "solid",
        )
    # 仅保留多边形提示区内字芯估算原字号，避免紧邻气泡的笔画干扰。
    core_in_mask = np.where(segmented.prompt > 0, segmented.core, 0.0)
    source_font_size = layout.estimate_source_font_size(
        core_in_mask, direction, angle, text=text
    )
    return text_color, stroke_color, source_font_size


def _apply_mask_edit(mask, poly_mask, mode, label, region_id):
    """按 `add` / `remove` / `replace` 合并整页掩码，并禁止结果退化为空掩码。"""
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
    """生成同页不冲突的 `rNNNN` 区域编号。"""
    highest = 0
    for region in regions:
        matched = re.fullmatch(r"r(\d+)", region["regionId"])
        if matched:
            highest = max(highest, int(matched.group(1)))
    return f"r{highest + 1:04d}"


def _insert_page_record(records, page_order, page_id, record):
    """按 `image.json` 页序插入新增条目，保持与包契约一致。"""
    target_order = page_order[page_id]
    insert_at = len(records)
    for idx, existing in enumerate(records):
        if page_order[existing["pageId"]] > target_order:
            insert_at = idx
            break
    records.insert(insert_at, record)


def inspect_page(args, _runtime):
    """输出带 `0~1000` 归一化刻度网格与区域掩码轮廓的整页定位参考图（兼容历史包 `parts`）。"""
    root = Path(args["root"])
    book = json.loads((root / "image.json").read_text(encoding="utf-8"))
    page = next((p for p in book["pages"] if p["pageId"] == args["pageId"]), None)
    if page is None:
        raise ValueError("Unknown image page")
    by_id = {region["regionId"]: region for region in page["regions"]}
    requested = args.get("regionIds")
    if requested is not None:
        target_ids = []  # 去重展开后的待绘制物理区域编号列表。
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

    original, _ = image_io.load_source_image(
        root / page["original"], orientation=page["orientation"]
    )
    base = image_io.matte_checker(original)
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
        image_io.draw_outlined_text(preview, str(step), (gx, 16), 0.42, (255, 255, 160))
        image_io.draw_outlined_text(preview, str(step), (4, gy), 0.42, (255, 255, 160))

    # 逐区叠画排版轮廓（绿线）、消字补丁轮廓（洋红线）与编号标签。
    summary = []
    for rid in target_ids:
        region = by_id[rid]
        x, y, _, _ = region["box"]
        layout_mask = image_io.read_packaged_area(root, page["pageId"], region)
        _draw_scaled_contours(preview, layout_mask, (x, y), scale, (40, 200, 40), 2)
        patch = region.get("patch")
        if patch is not None:
            px, py, pw_p, ph_p = patch["box"]
            pmask = image_io.read_binary_mask(root / patch["mask"], (ph_p, pw_p))
            _draw_scaled_contours(preview, pmask, (px, py), scale, (220, 50, 220), 1)
        lx = min(pw - 48, max(4, round(x * scale)))
        ly = min(ph - 6, max(18, round(y * scale) + 14))
        image_io.draw_outlined_text(preview, rid, (lx, ly), 0.48, (120, 255, 120))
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
        "preview": image_io.save(Path(args["output"]), preview),
        "width": width,
        "height": height,
        "regions": summary,
    }


def _create_region(
    spec,
    *,
    root,
    page,
    by_id,
    records,
    page_order,
    original,
    inference,
    matte_bg,
    runtime,
):
    """按手工多边形新建区域、生成排版掩码与消字补丁，并按页序补录原文条目。"""
    page_id = page["pageId"]
    kind = spec.get("kind")
    direction = spec.get("direction")
    message = spec.get("message")
    if kind not in ("bubble", "block"):
        raise ValueError(f"Invalid region kind: {kind}")
    if direction not in ("horizontal-tb", "vertical-rl"):
        raise ValueError(f"Invalid region direction: {direction}")
    if not isinstance(message, str) or not message.strip():
        raise ValueError("Created region requires non-empty message")

    mask = _rasterize_polygons(original.shape[:2], spec.get("polygons"))
    rid = _next_region_id(page["regions"])
    x, y, w, h = cv2.boundingRect(mask)
    area_mask = mask[y : y + h, x : x + w]  # 新建区域的紧凑二值排版掩码。
    image_io.save(
        image_io.layout_area_path(root, page_id, rid),
        area_mask,
        parameters=image_io.MASK_PNG_PARAMS,
    )
    crop_orig, repaired, written_mask, origin, bg, segmented = _erase_region_mask(
        original,
        inference,
        mask,
        spec.get("erase", "auto"),
        runtime,
        matte_bg=matte_bg,
        refine_mask=mask,
    )
    patch = image_io.save_patch(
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
    source_font_size = None  # 原稿字号估算（像素），供字号上界与 QA 检测。
    # 需要自动取色或自动算字号时复用同一次 LGTextMask 推理，避免手工区缺少原字号基准。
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
        **image_io.text_colors(text_color, stroke_color),
        "box": [x, y, w, h],
        "patch": patch,
        **({"angle": angle} if angle is not None else {}),
        **(
            {"sourceFontSize": source_font_size} if source_font_size is not None else {}
        ),
    }
    # 按需透传新建区域携带的可选字体与描边样式，`font` 同步去除首尾空白。
    for key in ("font", "fontWeight", "fontSize", "strokeWidth"):
        value = spec.get(key)
        if value is not None:
            region[key] = (
                value.strip() if key == "font" and isinstance(value, str) else value
            )
    page["regions"].append(region)
    by_id[rid] = region
    _insert_page_record(
        records,
        page_order,
        page_id,
        {"pageId": page_id, "regionId": rid, "message": message},
    )
    return {"pageId": page_id, "regionId": rid}


def _update_region(
    edit, *, root, page_id, by_id, whole_of, original, inference, matte_bg, runtime
):
    """对既有区域执行多边形掩码增删替换与按需重擦，返回本次更新的区域清单。"""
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

    shape = original.shape[:2]
    poly_mask = _rasterize_polygons(shape, polygons) if mode is not None else None
    updated = []  # 本次实际更新的物理区域清单。
    for item in targets:
        item_id = item["regionId"]
        layout_mask = _read_page_region_mask(root, page_id, item, shape, patch=False)
        erase_mask = _read_page_region_mask(root, page_id, item, shape, patch=True)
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
            image_io.save(
                image_io.layout_area_path(root, page_id, item_id),
                layout_mask[ly : ly + lh, lx : lx + lw],
                parameters=image_io.MASK_PNG_PARAMS,
            )
            parent = whole_of.get(item_id)
            if parent is not None:
                parent["box"] = layout.box_union(
                    [by_id[p]["box"] for p in parent["parts"]]
                )

        if touched_erase:
            erase_mask = _apply_mask_edit(erase_mask, poly_mask, mode, "Erase", item_id)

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
            crop_orig, repaired, written_mask, origin, _, _ = _erase_region_mask(
                original,
                inference,
                erase_mask,
                actual_erase,
                runtime,
                matte_bg=matte_bg,
                refine_mask=refine_mask,
                clip_to_mask=poly_mask is not None,
            )
            item["patch"] = image_io.save_patch(
                root,
                page_id,
                item_id,
                crop_orig,
                repaired,
                written_mask,
                origin,
                omit_unchanged=False,
            )
        updated.append({"pageId": page_id, "regionId": item_id})
    return updated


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

    edits_by_page = {}  # 按页分组，保证每页仅解码一次原图并复用推理视图。
    for edit in edits:
        page_id = edit.get("pageId")
        if page_id not in pages_by_id:
            raise ValueError(f"Unknown image page: {page_id}")
        edits_by_page.setdefault(page_id, []).append(edit)

    created_ids = []  # 本次新建的区域清单 `[{ pageId, regionId }]`。
    updated_ids = []  # 本次修改的区域清单 `[{ pageId, regionId }]`。
    for page_id, page_edits in edits_by_page.items():
        page = pages_by_id[page_id]
        original, _ = image_io.load_source_image(
            root / page["original"], orientation=page["orientation"]
        )
        inference, matte_bg = image_io.inference_view(original)
        by_id = {region["regionId"]: region for region in page["regions"]}
        # 兼容历史包 `parts` 逻辑整泡：编辑子泡排版框后须同步重算父整泡外接框。
        whole_of = {
            part_id: region
            for region in page["regions"]
            for part_id in region.get("parts", [])
        }
        for edit in page_edits:
            if "create" in edit:
                created_ids.append(
                    _create_region(
                        edit["create"],
                        root=root,
                        page=page,
                        by_id=by_id,
                        records=records,
                        page_order=page_order,
                        original=original,
                        inference=inference,
                        matte_bg=matte_bg,
                        runtime=runtime,
                    )
                )
            else:
                updated_ids.extend(
                    _update_region(
                        edit,
                        root=root,
                        page_id=page_id,
                        by_id=by_id,
                        whole_of=whole_of,
                        original=original,
                        inference=inference,
                        matte_bg=matte_bg,
                        runtime=runtime,
                    )
                )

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
