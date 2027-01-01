"""静态光栅图像编解码、透明衬底合成、包内掩码与补丁读写及页间通用并发。"""

import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import fill
import numpy as np
from PIL import Image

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
INFERENCE_PAGE_WORKERS = 4  # 扫描与准备阶段的页间并发上限，平衡吞吐与峰值内存。
MASK_PNG_PARAMS = (cv2.IMWRITE_PNG_COMPRESSION, 1)  # 内部二值掩码低压缩无损写盘。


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


def inference_view(image):
    """返回 3 通道 BGR 推理视图及 4 通道原图使用的反差灰度衬底（3 通道为 `None`）。"""
    if image.shape[2] == 3:
        return image, None
    visible = image[:, :, 3] > fill.TRANSPARENT_ALPHA_MAX
    pixels = image[:, :, :3][visible]
    light = len(pixels) and fill.median_luma(pixels) >= 128
    matte_bg = 20 if light else 240  # 亮前景垫深灰、暗前景垫浅灰以保证检测与分割反差。
    return _matte(image, matte_bg), matte_bg


def matte_checker(image):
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


def save(file, image, extension=".png", parameters=()):
    """编码成功后写出磁盘并返回解析后的绝对路径。"""
    ok, data = cv2.imencode(extension, image, parameters)
    if not ok:
        raise ValueError(f"Image encoding failed: {extension}")
    output = Path(file)
    output.parent.mkdir(parents=True, exist_ok=True)
    data.tofile(str(output))
    return str(output.resolve())


def save_output_image(file, image):
    """按目标扩展名编码 6 种静态光栅格式并保留透明通道（GIF 量化为二值透明）。"""
    output = Path(file)
    extension = output.suffix.lower()
    fmt = SOURCE_FORMATS.get(extension)
    if fmt in ("PNG", "BMP"):
        save(output, image, extension)
        return
    transparent = image.shape[2] == 4
    if fmt == "JPEG":
        if transparent:
            raise ValueError("JPEG output requires an opaque image")
        save(output, image, ".jpg", [cv2.IMWRITE_JPEG_QUALITY, 95])
        return
    color = cv2.COLOR_BGRA2RGBA if transparent else cv2.COLOR_BGR2RGB
    rendered = Image.fromarray(cv2.cvtColor(image, color))
    if fmt == "WEBP":
        options = {"quality": 95}
    elif fmt == "AVIF":
        # AVIF 的质量参数同时作用于 alpha，含透明图使用 100 以避免透明边界失真。
        options = {"quality": 100 if transparent else 90, "subsampling": "4:4:4"}
    elif fmt == "GIF":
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
    rendered.save(output, format=fmt, **options)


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
    """读取并校验排版区掩码；排版区必须非空，消字覆盖掩码则允许为空。"""
    mask = read_binary_mask(file, shape)
    if not np.any(mask):
        raise ValueError("Layout area must be nonempty")
    return mask


def layout_area_path(root, page_id, region_id):
    """定位 `.image` 包约定的排版区掩码成员路径。"""
    return root / "layout-areas" / page_id / f"{region_id}.png"


def read_packaged_area(root, page_id, region):
    """按包内坐标恢复裁剪后的区域排版掩码。"""
    _, _, w, h = region["box"]
    return read_layout_area(layout_area_path(root, page_id, region["regionId"]), (h, w))


def read_patch_pixels(root, patch):
    """读取包内补丁像素，要求为与 `box` 同尺寸的 4 通道 BGRA。"""
    pixels = cv2.imdecode(
        np.fromfile(str(root / patch["path"]), dtype=np.uint8), cv2.IMREAD_UNCHANGED
    )
    _, _, w, h = patch["box"]
    if pixels is None or pixels.dtype != np.uint8 or pixels.shape != (h, w, 4):
        raise ValueError("Invalid image patch")
    return pixels


def save_patch(
    root, page_id, region_id, original, repaired, mask, origin, *, omit_unchanged
):
    """独立保存补丁像素与二值覆盖掩码，返回记录原图坐标的清单项。"""
    changed = (mask > 0) & np.any(original != repaired, axis=2)
    if omit_unchanged and not changed.any():
        return None  # LGInpaint 未改变目标像素时，成图保留原文。
    # 无色差时保留一个空像素，区别于消字失败（`patch: None`）。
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
        parameters=MASK_PNG_PARAMS,
    )
    left, top = origin
    return {"path": member, "mask": mask_member, "box": [left + x, top + y, w, h]}


def paste_in_window(window, box, mask):
    """将局部掩码贴到目标窗口坐标系（源局部超出目标窗口时按交集裁切）。"""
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


def text_colors(text_color, stroke_color):
    """封包和绘字共用的颜色字段；未测到描边时省略 `strokeColor`，交绘字端自动反色。"""
    colors = {"textColor": text_color}
    if stroke_color is not None:
        colors["strokeColor"] = stroke_color
    return colors


def draw_outlined_text(image, text, origin, font_scale, color):
    """带黑底描边的标签文字，保证在亮暗底色上均清晰可读。"""
    cv2.putText(image, text, origin, 0, font_scale, (0, 0, 0), 3, cv2.LINE_AA)
    cv2.putText(image, text, origin, 0, font_scale, color, 1, cv2.LINE_AA)


def run_pages(pages, task, *, max_workers=8):
    """内层 OpenCV 保持单线程，多页时按页数与核数限幅并行并保序返回，避免线程超订。"""
    if len(pages) <= 1:
        return [task(page) for page in pages]
    with ThreadPoolExecutor(
        max_workers=min(len(pages), os.cpu_count() or 4, max_workers)
    ) as pool:
        return list(pool.map(task, pages))
