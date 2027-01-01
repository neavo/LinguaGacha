"""成图阶段的距离场序列化（`text_layout`）与补丁/字层合成、双语图及 QA 对照图输出（`text_output`）。"""

import base64
import json
import shutil
from pathlib import Path

import annotate
import cv2
import fill
import image_io
import layout
import numpy as np

QA_WEBP_QUALITY = 75  # 对齐看图宿主首档质量，尺寸和体积达标时可复用原字节。
# QA 框选标记的绘制顺序、BGR 颜色、线宽与字号；失败标记最后画，避免被保留原图的细框盖住。
QA_MARK_STYLES = {
    "original": (0, (235, 200, 0), 1, 0.42),  # 青色：原图保留。
    "warning": (1, (0, 220, 255), 3, 0.52),  # 黄色：缺译文或极低字号。
    "error": (2, (0, 0, 230), 3, 0.52),  # 红色：消字或排版失败。
}


def _distance_field(mask):
    """补零边后测量到区域外的欧氏距离，编码为供 Chromium 消费的 Float32 Base64。"""
    distance = fill.inner_distance(mask)
    return base64.b64encode(distance.astype("<f4").tobytes()).decode("ascii")


def _write_text_layout(root, job, maximum_bytes):
    """单页生成绘字材料与距离场文件（保留对历史包 `parts` 的只读兼容）。"""
    page = job["page"]
    regions = {region["regionId"]: region for region in page["regions"]}
    output, budget = [], 0  # 收集待绘字项并累计距离场字节预算。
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
                image_io.read_packaged_area(root, page["pageId"], regions[part_id])
            )
        item = {
            **layout.layout_fields(region),
            "kind": region["kind"],
            "size": [w, h],
            **image_io.text_colors(region["textColor"], region.get("strokeColor")),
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


def text_layout(args, _runtime):
    """批内并行准备各页距离场与绘字材料，供宿主按批消费。"""
    root = Path(args["root"])
    maximum_bytes = args["maximumBytes"]
    image_io.run_pages(
        args["pages"], lambda job: _write_text_layout(root, job, maximum_bytes)
    )


def _layer_destination(result, pixels, box):
    """核对 RGBA 字层或补丁尺寸与页面坐标，返回目标切片视图。"""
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


def _compose_text(result, layers, root, sheets):
    """先应用全部消字补丁，再从预解码图集切片叠字层，避免补丁盖住相邻译文。"""
    for patch in layers["patches"]:
        pixels = image_io.read_patch_pixels(root, patch)
        _, _, w, h = patch["box"]
        mask = image_io.read_binary_mask(root / patch["mask"], (h, w))
        _apply_patch(result, pixels, mask, patch["box"])
    for paint in layers["overlays"]:
        sheet = sheets.get(paint["sheet"])  # 批前主线程已全部预解码，此处严格只读。
        rx, ry, rw, rh = paint["rect"]
        overlay = (
            None
            if sheet is None or min(rx, ry) < 0
            else sheet[ry : ry + rh, rx : rx + rw]
        )
        _apply_overlay(result, overlay, paint["box"])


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
        """原图和译图按相同纵向范围裁切，透明像素铺棋盘格。"""
        part = image_io.matte_checker(image[y0:y1])
        return (
            cv2.resize(part, size, interpolation=cv2.INTER_AREA) if scale < 1 else part
        )

    left = preview_slice(original)
    right = left if translated is original else preview_slice(translated)
    concat = np.concatenate((left, right), axis=1)
    seg_trans = concat[:, size[0] :]  # 右侧译图区域切片视图，用于绘制检查框与区域编号。
    visible_marks = []  # 落入当前纵向切片内的 QA 标记框列表。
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
        image_io.draw_outlined_text(
            seg_trans, tag, (lx, min(ly, size[1] - baseline)), font_scale, color
        )
    return annotate.add_top_banner(concat, label)


def _write_text_output(root, job, layers_by_path, sheets):
    """单页一次合成，按需写出译图、双语双拼图或 QA 对照图；无改动且同格式页直接拷贝原字节。"""
    source = Path(job["original"])
    output = Path(job["output"]) if job.get("output") else None
    original, _ = image_io.load_source_image(source, orientation=job["orientation"])
    if original.shape[:2] != (job["height"], job["width"]):
        raise ValueError(f"Image dimensions do not match the package: {source}")
    layers_path = job.get("layers")
    bilingual, qa = job.get("bilingual"), job.get("qa")
    translated = original
    if layers_path is not None:
        translated = original.copy()
        _compose_text(translated, layers_by_path[layers_path], root, sheets)
    if bilingual is not None:
        image_io.save_output_image(
            bilingual, np.concatenate((original, translated), axis=1)
        )
    if output is not None:
        if (
            layers_path is None
            and image_io.SOURCE_FORMATS[source.suffix.lower()]
            == image_io.SOURCE_FORMATS[output.suffix.lower()]
        ):
            output.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, output)  # 未改页原字节直通，保留 EXIF 与调色板。
        else:
            image_io.save_output_image(output, translated)
            if qa is not None and output.suffix.lower() not in (".png", ".bmp"):
                # 有损或量化格式写出后重读，让 QA 图如实反映最终压缩外观。
                translated, _ = image_io.load_source_image(output)
    if qa is not None:
        for seg in qa["segments"]:
            image_io.save(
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


def _preload_batch(pages):
    """在主线程一次读完本批图层 JSON 并预解码全部图集 PNG，供多线程只读共享。"""
    layers_by_path = {}  # 图层文件路径到已解析补丁/字层字典的映射。
    sheets = {}  # 图集路径到已解码 BGRA 像素数组的映射。
    for job in pages:
        layers_path = job.get("layers")
        if not layers_path:
            continue
        with open(layers_path, encoding="utf-8") as file:
            layers = json.load(file)
        layers_by_path[layers_path] = layers
        for paint in layers["overlays"]:
            sheet_path = paint["sheet"]
            if sheet_path not in sheets:
                sheets[sheet_path] = cv2.imdecode(
                    np.fromfile(str(sheet_path), dtype=np.uint8), cv2.IMREAD_UNCHANGED
                )
    return layers_by_path, sheets


def text_output(args, _runtime):
    """批内页面级并行合成并只读复用预加载的图层与图集缓存。"""
    root = Path(args["root"])
    pages = args["pages"]
    layers_by_path, sheets = _preload_batch(pages)
    image_io.run_pages(
        pages, lambda job: _write_text_output(root, job, layers_by_path, sheets)
    )
