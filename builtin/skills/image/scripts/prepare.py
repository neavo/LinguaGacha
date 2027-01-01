"""准备阶段：全选中区 LGTextMask 分割、版式测量、背景分析与像素级气泡精修、消字补丁生成。"""

import json
from dataclasses import dataclass
from pathlib import Path

import cv2
import fill
import image_io
import layout
import numpy as np
import repair
import scan

BUBBLE_FENCE_MIN, BUBBLE_FENCE_MAX = (
    3,
    14,
)  # 气泡围栏补偿 1/4 原型图凹陷的外扩像素上下限。
PAGE_DIR_MIN_BUBBLES = 3  # 计算同页气泡主导方向所需的最少高置信气泡数。
PAGE_DIR_UNANIMOUS_MIN = 2  # 少量气泡页全票一致时允许触发同页方向共识的最少气泡数。
PAGE_DIR_MAJOR_RATIO = 0.75  # 同页气泡方向共识所需的单向占比下限。
SOLID_BLOCK_LARGE_FONT_PX = (
    48  # 纯色无框启用大字 2px 外扩覆盖抗锯齿与 JPEG 溢色的原字号门槛。
)
SOLID_BLOCK_DILATE_SMALL, SOLID_BLOCK_DILATE_LARGE = (
    1,
    2,
)  # 纯色无框按字号分档的外扩半径（像素）。


@dataclass(slots=True)
class _BubbleBounds:
    """单个气泡在局部围栏窗口内的原始领地与安全泛洪围栏。"""

    box: list[int]  # 局部围栏窗口在原图中的 `[x, y, w, h]`。
    raw: np.ndarray  # 还原内缩后的 LGLayout 气泡领地（扣除邻泡）。
    fence: np.ndarray  # `raw` 向非邻泡方向补偿原型网格凹陷后的安全泛洪围栏。


@dataclass(slots=True)
class _RegionPlan:
    """单个选中区的排版和消字计划。没有可消笔画时仍须保存排版区。"""

    region: dict  # 区域清单项，消字完成后写回 patch。
    window: tuple[slice, slice]  # 原图上的紧凑操作窗口。
    area: np.ndarray  # 与区域框同尺寸的排版掩码。
    background: fill.Background  # 保留同一份背景判定，填色和修复共用。
    erase: np.ndarray | None = None  # 需填色或提交 LGInpaint 修复的局部掩码。
    inpaint_bounds: np.ndarray | None = (
        None  # 非空时走 LGInpaint 并约束写回上限；空时走数学填色。
    )

    @property
    def origin(self):
        """补丁窗口在原图中的左上角。"""
        return self.window[1].start, self.window[0].start


def _build_bubble_bounds(active, bubble_count, shape, bubble_owner):
    """为气泡还原原始领地与安全泛洪围栏，连体切口处扣除邻泡防越界。"""
    page_h, page_w = shape
    # LGLayout 原型网格为输入长边的 1/4，估算单原型像素跨度并换算补偿凹陷的围栏外扩像素。
    proto_px = max(4.0, max(page_h, page_w) / (scan.LAYOUT_MAX_EDGE / 4.0))
    fence_expand = max(BUBBLE_FENCE_MIN, min(BUBBLE_FENCE_MAX, round(proto_px * 0.5)))
    bounds = {}  # 气泡序号到局部原始领地与围栏的映射。
    for index in range(1, bubble_count + 1):
        candidate = active[index - 1]
        x, y, w, h = candidate["area"]
        mask = candidate["mask"]
        inset = int(candidate.get("inset") or fill.inset_radius(w, h))
        pad = inset + fence_expand
        fx0, fy0 = max(0, x - pad), max(0, y - pad)
        fx1, fy1 = min(page_w, x + w + pad), min(page_h, y + h + pad)
        fwin = np.s_[fy0:fy1, fx0:fx1]
        # 连体气泡在扫描阶段沿联合外缘内缩、共享切口处无间隙，扣除邻泡可直接守住切口。
        other_bubbles = (bubble_owner[fwin] > 0) & (bubble_owner[fwin] != index)

        local_area = image_io.paste_in_window(fwin, [x, y, w, h], mask)
        raw = cv2.dilate(local_area, fill.ellipse(inset))  # 还原内缩后的原始气泡领地。
        raw[other_bubbles] = 0
        fence = cv2.dilate(
            raw, fill.ellipse(fence_expand)
        )  # 外扩补偿原型网格凹陷的安全泛洪围栏。
        fence[other_bubbles] = 0
        bounds[index] = _BubbleBounds(
            box=[fx0, fy0, fx1 - fx0, fy1 - fy0],
            raw=raw,
            fence=fence,
        )
    return bounds


def _segment_page(active, inference, area_dir, runtime):
    """按扫描轮廓一次性划定各区归属并还原气泡围栏，再运行 LGTextMask 分配笔画。"""
    shape = inference.shape[:2]
    area_owner = np.zeros(shape, np.uint16)  # 选区的几何归属，0 表示留白。
    bubble_count = 0  # 气泡在前，编号大于气泡总数的选区都是无框。
    for index, candidate in enumerate(active, 1):
        if candidate["kind"] != "bubble":
            break
        bubble_count += 1
        x, y, w, h = candidate["area"]
        mask = image_io.read_layout_area(
            area_dir / f"{candidate['regionId']}.png", (h, w)
        )
        candidate["mask"] = mask
        area_owner[y : y + h, x : x + w][mask > 0] = index

    bounds = _build_bubble_bounds(active, bubble_count, shape, area_owner)
    for index in range(bubble_count + 1, len(active) + 1):
        x, y, w, h = active[index - 1]["area"]
        area = area_owner[y : y + h, x : x + w]
        area[area == 0] = index

    owners = np.zeros(
        shape, np.uint16
    )  # 像素级笔画归属，与几何范围分开以支持骑泡无框字认领。
    segments = []  # 与 active 一一对应的 LGTextMask 分割输出。
    for index, candidate in enumerate(active, 1):
        bubble = index <= bubble_count
        x, y, w, h = candidate["area"]
        prompt = candidate["mask"] if bubble else np.full((h, w), 255, np.uint8)
        seg = repair.text_mask(inference, prompt, (x, y), runtime)
        segments.append(seg)
        reserved = area_owner[seg.window]
        if bubble:
            # 气泡消字掩码按原始领地裁切，保留凹槽内的泡内触壁字，同时绝不越界污染他区。
            raw_in_seg = image_io.paste_in_window(
                seg.window, bounds[index].box, bounds[index].raw
            )
            seg.erase[raw_in_seg == 0] = 0
            claim = (seg.erase > 0) & (reserved == index)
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

    return segments, owners, area_owner, bounds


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
        if not seed.any():
            return
        reach = (
            area if bubble else cv2.dilate(area, fill.ellipse(fill.RING_SAMPLE_RADIUS))
        )
        foreground = (image[:, :, 3] > 0) & (reach > 0) & ~protected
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
        # 纯色无框走数学硬填不经过 LGInpaint，按原字号外扩 1/2px 盖住大字抗锯齿与 JPEG 溢色。
        source_font_size = plan.region.get("sourceFontSize")
        dilate_radius = (
            SOLID_BLOCK_DILATE_LARGE
            if source_font_size is not None
            and source_font_size >= SOLID_BLOCK_LARGE_FONT_PX
            else SOLID_BLOCK_DILATE_SMALL
        )
        strokes = cv2.dilate(strokes, fill.ellipse(dilate_radius))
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
            return repair.inpaint_region(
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
    """全选中区先执行 LGTextMask 分割，再统一驱动版式、气泡像素级内腔精修、取色与消字修复。"""
    page_id = page["pageId"]
    panels = page.pop("panels", [])
    candidates = page.pop("candidates")
    if not selected.keys() <= {candidate["regionId"] for candidate in candidates}:
        raise ValueError(f"Unknown selected region on {page_id}")
    page["regions"] = []
    if not selected:
        return []

    # 气泡优先；无框重叠时让小框先占位，避免标题大框吞掉副标题。包内仍按扫描序写入。
    active = [c for c in candidates if c["regionId"] in selected]
    active.sort(
        key=lambda c: 0 if c["kind"] == "bubble" else c["area"][2] * c["area"][3]
    )

    original, _ = image_io.load_source_image(
        root / page["original"], orientation=page["orientation"]
    )
    inference, matte_bg = image_io.inference_view(original)
    shape = original.shape[:2]
    page_h, page_w = shape

    segments, owners, area_owner, bounds_map = _segment_page(
        active, inference, root / "areas" / page_id, runtime
    )
    measurements = _measure_page(active, segments, owners, selected)
    occupied = (owners != 0).astype(np.uint8) * 255  # 整页已识别笔画总掩码。
    writing = np.zeros(shape, bool)  # 已分配给先序区域的排版写字区，供后续区避让。
    plans = {}  # 按占位顺序构造计划，最终按原始扫描区域号输出。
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
        # 沿最终方向与倾角估算原稿字号（像素），供绘字原字号上界约束、QA 缩字检测与纯色无框外扩档位。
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
            bbounds = bounds_map[index]
            area_box = candidate["area"]
            raw_area_mask = candidate.pop("mask")
        else:
            bbounds = None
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
        boxes = [area_box, seg_box, bbounds.box] if is_bubble else [area_box, seg_box]
        ux, uy, uw, uh = layout.box_union(boxes)
        border = max(
            fill.CONTEXT_BORDER + (0 if is_bubble else fill.RING_SAMPLE_RADIUS),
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

        area_in_win = image_io.paste_in_window(win, area_box, raw_area_mask)
        # 气泡保留原始领地内的完整笔画（供触壁补擦与复杂底贴壁修复）；无框按最终笔画归属消字。
        erase_in_win = (
            image_io.paste_in_window(win, seg_box, seg.erase)
            if is_bubble
            else (owners_win == index).astype(np.uint8) * 255
        )
        foreign = (owners_win != 0) & (owners_win != index)
        # 未认领的像素仍归原选区，避免补描边时擦掉相邻按钮；交叠处按实际笔画归属。
        protected = foreign | (
            (owners_win == 0) & (reserved != 0) & (reserved != index)
        )

        # 气泡在分割后的无字背景上统一判定纯色/渐变，按需精修像素级光滑内腔并补擦触壁字。
        fill_geom = area_in_win  # 区域消字填色几何，默认回退扫描内缩或紧缩轮廓。
        if is_bubble:
            bg = fill.analyze_background(image, area_in_win, occupied_win, bubble=True)
            if bg.mode in ("solid", "gradient") and bg.surface is not None:
                fence_in_win = image_io.paste_in_window(win, bbounds.box, bbounds.fence)
                cav = fill.refine_bubble_cavity(
                    image,
                    fence_in_win,
                    bg.surface,
                    opaque_only=bg.opaque_only,
                    occupied=occupied_win,
                )
                if np.any(cav):
                    raw_in_win = image_io.paste_in_window(win, bbounds.box, bbounds.raw)
                    core_in_win = image_io.paste_in_window(win, seg_box, seg.core)
                    fill_geom = fill.add_touching_glyphs(
                        cav,
                        area_in_win,
                        raw_in_win,
                        fence_in_win,
                        core_in_win,
                        erase_in_win,
                    )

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
            expanded = cv2.dilate(layout_mask, fill.ellipse(fill.RING_SAMPLE_RADIUS))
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

        bx, by, bw, bh = cv2.boundingRect(layout_mask)
        region = {
            "regionId": rid,
            "kind": kind,
            "direction": direction,
            **image_io.text_colors(text_color, stroke_color),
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
            image_io.paste_in_window(win, bbounds.box, bbounds.raw)
            if is_bubble and bg.mode == "complex"
            else None
        )
        _plan_erase(
            plan, image, erase_area, erase_in_win, protected, raw_bubble=raw_bubble
        )
        plans[rid] = plan

    # 开始修复前释放各区的概率图和围栏掩码，避免与 LGInpaint 的内存峰值叠加。
    del segments, measurements, bounds_map, seg, metrics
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
            region["patch"] = image_io.save_patch(
                output,
                page_id,
                rid,
                image,
                repaired,
                effective_mask,
                plan.origin,
                omit_unchanged=plan.inpaint_bounds is not None,
            )
        image_io.save(
            image_io.layout_area_path(output, page_id, rid),
            plan.area,
            parameters=image_io.MASK_PNG_PARAMS,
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
    jobs = [(page, by_page.pop(page["pageId"], {})) for page in pages]  # 逐页绑定选区。
    if by_page:
        raise ValueError("Unknown selected image page")
    page_records = image_io.run_pages(
        jobs,
        lambda job: _prepare_page(
            job[0],
            job[1],
            root=root,
            output=output,
            args=args,
            runtime=runtime,
        ),
        max_workers=image_io.INFERENCE_PAGE_WORKERS,
    )
    records = [record for entries in page_records for record in entries]
    return {
        "pages": pages,
        "records": records,
    }
