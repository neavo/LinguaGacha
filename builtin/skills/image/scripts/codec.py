"""图片技能唯一共享编解码底座：原图解码、元信息/哈希、棋盘格反差底与格式契约保真写出。"""

import hashlib
import io
import os
import struct
import zlib
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageCms

PAGE_MAX_PIXELS = 100_000_000  # 与宿主 .image 资产的单页像素预算一致。
Image.MAX_IMAGE_PIXELS = PAGE_MAX_PIXELS

# 静态光栅输入扩展名到 Pillow 格式名的权威映射。
SOURCE_FORMATS = {
    ".png": "PNG",
    ".jpg": "JPEG",
    ".jpeg": "JPEG",
    ".webp": "WEBP",
    ".bmp": "BMP",
    ".avif": "AVIF",
    ".gif": "GIF",
}
SUPPORTED_EXTENSIONS = frozenset(SOURCE_FORMATS.keys())  # 支持的静态图片扩展名集合。
VALID_JPEG_SUBSAMPLING = frozenset(("preserve", "4:4:4"))  # 允许的 JPEG 色度子采样导出策略。
# EXIF Orientation 标签（274）到 Pillow 旋正变换的映射表。
EXIF_ORIENTATION_TRANSPOSE = {
    2: Image.Transpose.FLIP_LEFT_RIGHT,
    3: Image.Transpose.ROTATE_180,
    4: Image.Transpose.FLIP_TOP_BOTTOM,
    5: Image.Transpose.TRANSPOSE,
    6: Image.Transpose.ROTATE_270,
    7: Image.Transpose.TRANSVERSE,
    8: Image.Transpose.ROTATE_90,
}

PNG_DISPLAY_CHUNKS = frozenset(
    (b"cHRM", b"gAMA", b"sRGB", b"iCCP", b"pHYs", b"cICP", b"mDCV", b"cLLI")
)  # 影响游戏引擎与看图器色彩空间和像素密度的 PNG 显示块。
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"  # 标准 PNG 8 字节文件头魔数。
STREAM_HASH_CHUNK = 1 << 20  # 流式计算文件 SHA-256 的读取块大小（1 MiB）。

# 棋盘格衬底与反差纯灰底常量。
CHECKER_CELL_SIZE = 12  # 预览棋盘格单格边长（像素）。
CHECKER_DARK, CHECKER_DARK_ALT = (38, 42, 48), (52, 57, 65)  # 深色棋盘格双色 RGB。
CHECKER_LIGHT, CHECKER_LIGHT_ALT = (212, 216, 222), (234, 238, 244)  # 浅色棋盘格双色 RGB。
OPAQUE_ALPHA_FLOOR = 250  # 全图 alpha 不低于该值时视为无透明背景。
VISIBLE_LUMA_ALPHA = 32  # 统计前景明度时纳入计算的最低 alpha 门槛。
DARK_FG_PERCENTILE, DARK_FG_LUMA_CUT = 70, 96.0  # 前景第 70 分位亮度低于阈值时切浅色衬底。
OCR_MATTE_LIGHT, OCR_MATTE_DARK = 235, 28  # 透明图 OCR 使用的高反差纯灰衬底亮度。

# 格式保真导出编码常量。
PNG_COMPRESS_LEVEL = 4  # 兼顾写盘吞吐与体积的 PNG 无损压缩等级。
JPEG_EXPORT_QUALITY = 95  # JPEG 译图重编码默认质量。
WEBP_EXPORT_QUALITY = 95  # WebP 译图重编码默认质量。
AVIF_OPAQUE_QUALITY, AVIF_ALPHA_QUALITY = 92, 100  # AVIF 不透明与含透明通道的导出质量。
GIF_ALPHA_THRESHOLD = 128  # 单帧 GIF 二值透明量化分界值。
ALPHA_MODES = frozenset(("RGBA", "LA", "PA"))  # 携带显式 Alpha 通道的 Pillow 图像模式。


def safe_relative_path(raw):
    """规范化并校验相对路径，拒绝空路径、盘符绝对路径与 `..` 目录穿越。"""
    norm = str(raw).replace("\\", "/").strip()
    parts = [p for p in norm.split("/") if p not in ("", ".")]
    if not parts or norm.startswith("/") or any(p == ".." for p in parts) or ":" in parts[0]:
        raise ValueError(f"Invalid relativePath: {raw}")
    return "/".join(parts)


def sha256_file(path):
    """流式计算文件 SHA-256 十六进制摘要。"""
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(STREAM_HASH_CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_exif_orientation(im):
    """读取合法 EXIF 朝向值（1..8），缺失或越界时回退为 `1`。"""
    exif = im.getexif()
    orient = exif.get(274, 1) if exif else 1
    return orient if orient in range(1, 9) else 1


def oriented_size(im):
    """返回已打开图像按 EXIF 朝向旋正后的 `(width, height)`。"""
    orient = read_exif_orientation(im)
    return (im.height, im.width) if orient in (5, 6, 7, 8) else im.size


def read_png_display_chunks(path):
    """提取 PNG 显示元数据块列表 `[(type_str, payload_bytes), ...]`，截断块安全终止。"""
    data = Path(path).read_bytes()
    if not data.startswith(PNG_SIGNATURE):
        return []
    chunks = []
    pos = len(PNG_SIGNATURE)
    end = len(data)
    while pos + 12 <= end:
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        if pos + 12 + length > end:
            break
        ctype = data[pos + 4 : pos + 8]
        payload = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype in PNG_DISPLAY_CHUNKS:
            chunks.append((ctype.decode("ascii"), payload))
        if ctype == b"IEND":
            break
    return chunks


def inject_png_chunks(png_bytes, chunks):
    """移除 Pillow 默认写入的同名显示块后，在 `IHDR` 之后无损回灌原图精确字节并重算 CRC32。"""
    if not chunks or not png_bytes.startswith(PNG_SIGNATURE):
        return png_bytes
    replace_types = {
        name.encode("ascii") for name, _ in chunks if name.encode("ascii") in PNG_DISPLAY_CHUNKS
    }
    pos = len(PNG_SIGNATURE)
    ihdr_len = struct.unpack(">I", png_bytes[pos : pos + 4])[0]
    ihdr_end = pos + 12 + ihdr_len  # `IHDR` 块结束偏移（含 4B 长度、4B 类型与 4B CRC）。

    tail = bytearray()
    scan = ihdr_end
    while scan + 12 <= len(png_bytes):
        ln = struct.unpack(">I", png_bytes[scan : scan + 4])[0]
        ct = png_bytes[scan + 4 : scan + 8]
        chunk_end = scan + 12 + ln
        if ct not in replace_types:
            tail.extend(png_bytes[scan:chunk_end])
        scan = chunk_end
        if ct == b"IEND":
            break

    injected = bytearray()
    for name, payload in chunks:
        ct = name.encode("ascii")
        if ct not in PNG_DISPLAY_CHUNKS:
            continue
        crc = zlib.crc32(ct + payload) & 0xFFFFFFFF
        injected.extend(struct.pack(">I", len(payload)))
        injected.extend(ct)
        injected.extend(payload)
        injected.extend(struct.pack(">I", crc))
    return png_bytes[:ihdr_end] + bytes(injected) + bytes(tail)


def jpeg_subsampling(im):
    """探测 JPEG 色度子采样（`0`=4:4:4、`1`=4:2:2、`2`=4:2:0），非彩色 JPEG 返回 `None`。"""
    if getattr(im, "format", None) != "JPEG":
        return None
    layers = getattr(im, "layer", None)
    if not layers or len(layers) < 3:
        return None
    try:
        yh, yv = layers[0][1], layers[0][2]
        ch, cv_v = layers[1][1], layers[1][2]
    except (IndexError, TypeError):
        return None
    if yh == ch and yv == cv_v:
        return 0
    if yh == 2 * ch and yv == cv_v:
        return 1
    if yh == 2 * ch and yv == 2 * cv_v:
        return 2
    return None


def _decode_16bit_rgba(im):
    """将 16 位灰度图像安全右移 8 位并保留 `tRNS` 透明色键，返回 `RGBA uint8` 数组。"""
    samples = np.asarray(im, dtype=np.uint16)
    gray = (samples >> 8).astype(np.uint8)
    rgba = cv2.cvtColor(gray, cv2.COLOR_GRAY2RGBA)
    transparent = im.info.get("transparency")
    if transparent is not None:
        covered = samples == transparent
        if np.any(covered):
            rgba[covered, 3] = 0
    return rgba


def decode_image_with_meta(
    path, *, to_srgb=False, orientation=None, expected_format=None, reject_animated=False
):
    """单次打开静态光栅图，同时返回旋正后的 `RGBA uint8` 像素与容器元信息字典。"""
    src_path = Path(path)
    open_kwargs = {"formats": [expected_format]} if expected_format else {}
    with Image.open(src_path, **open_kwargs) as im:
        frames = int(getattr(im, "n_frames", 1))
        if reject_animated and frames > 1:
            raise ValueError(f"Animated image is unsupported: {path}")
        if im.width * im.height > PAGE_MAX_PIXELS:
            raise ValueError(f"Image pixel budget exceeded: {path}")
        im.load()
        meta = {
            "format": (im.format or src_path.suffix.lstrip(".")).upper(),
            "mode": im.mode,
            "frames": frames,
            "subsampling": jpeg_subsampling(im),
            "gifLoop": im.info.get("loop"),
            "gifDuration": im.info.get("duration"),
        }
        icc = im.info.get("icc_profile")
        resolved_orient = read_exif_orientation(im) if orientation is None else orientation
        meta["orientation"] = resolved_orient
        transpose = EXIF_ORIENTATION_TRANSPOSE.get(resolved_orient)
        if transpose is not None:
            im = im.transpose(transpose)

        if im.mode.startswith("I;16"):
            return _decode_16bit_rgba(im), meta
        if to_srgb and icc:
            try:
                src_profile = ImageCms.ImageCmsProfile(io.BytesIO(icc))
                dst_profile = ImageCms.createProfile("sRGB")
                converted = ImageCms.profileToProfile(im.convert("RGB"), src_profile, dst_profile)
                if im.has_transparency_data:
                    alpha = im.convert("RGBA").getchannel("A")
                    converted = converted.convert("RGBA")
                    converted.putalpha(alpha)
                    return np.array(converted, dtype=np.uint8), meta
                return np.array(converted.convert("RGBA"), dtype=np.uint8), meta
            except (ImageCms.PyCMSError, OSError, ValueError):  # 非标或损坏 ICC 回退原始通道预览无害。
                pass
        return np.array(im.convert("RGBA"), dtype=np.uint8), meta


def load_rgba(path, *, to_srgb=False, orientation=None):
    """解码静态光栅图为 `RGBA uint8`（处理 EXIF 旋正与 16-bit 灰度移位），预览时可选转 sRGB。"""
    rgba, _ = decode_image_with_meta(path, to_srgb=to_srgb, orientation=orientation)
    return rgba


def load_bgra_or_bgr(path, *, orientation=None):
    """读取原图为 OpenCV 3 通道 BGR（全不透明）或 4 通道 BGRA（含透明像素）。"""
    rgba = load_rgba(path, orientation=orientation)
    if np.all(rgba[:, :, 3] == 255):
        return cv2.cvtColor(rgba[:, :, :3], cv2.COLOR_RGB2BGR)
    return cv2.cvtColor(rgba, cv2.COLOR_RGBA2BGRA)


def make_checker(height, width, *, light=False, cell=CHECKER_CELL_SIZE):
    """生成深色或浅色棋盘格 RGB 底板。"""
    c0, c1 = (CHECKER_LIGHT, CHECKER_LIGHT_ALT) if light else (CHECKER_DARK, CHECKER_DARK_ALT)
    yy = (np.arange(height) // cell)[:, None]
    xx = (np.arange(width) // cell)[None, :]
    odd = (yy + xx) & 1
    board = np.empty((height, width, 3), dtype=np.uint8)
    board[odd == 0] = c0
    board[odd == 1] = c1
    return board


def should_use_light_checker(rgba):
    """透明图可见前景偏暗时返回 `True`，切换浅色棋盘格确保暗字与暗边清晰可辨。"""
    alpha = rgba[:, :, 3]
    if np.all(alpha >= OPAQUE_ALPHA_FLOOR):
        return False
    visible = rgba[alpha >= VISIBLE_LUMA_ALPHA, :3]
    if visible.size == 0:
        return False
    luma = 0.2126 * visible[:, 0] + 0.7152 * visible[:, 1] + 0.0722 * visible[:, 2]
    return float(np.percentile(luma, DARK_FG_PERCENTILE)) < DARK_FG_LUMA_CUT


def composite_on_checker(rgba, *, light=None, cell=CHECKER_CELL_SIZE):
    """将 RGBA 图像合成到适配明暗的棋盘格衬底上，返回 RGB 数组。"""
    h, w = rgba.shape[:2]
    if np.all(rgba[:, :, 3] == 255):
        return rgba[:, :, :3].copy()
    use_light = should_use_light_checker(rgba) if light is None else light
    board = make_checker(h, w, light=use_light, cell=cell).astype(np.float32)
    alpha = rgba[:, :, 3:4].astype(np.float32) / 255.0
    rgb = rgba[:, :, :3].astype(np.float32)
    return np.rint(rgb * alpha + board * (1.0 - alpha)).clip(0, 255).astype(np.uint8)


def contrast_matte_bgr(rgba):
    """为透明图 OCR 合成高反差纯灰衬底，消除棋盘格高频网格干扰并防止黑字融于深底。"""
    if np.all(rgba[:, :, 3] == 255):
        return cv2.cvtColor(rgba[:, :, :3], cv2.COLOR_RGB2BGR)
    bg_val = OCR_MATTE_LIGHT if should_use_light_checker(rgba) else OCR_MATTE_DARK
    alpha = rgba[:, :, 3:4].astype(np.float32) / 255.0
    rgb = rgba[:, :, :3].astype(np.float32) * alpha + bg_val * (1.0 - alpha)
    return cv2.cvtColor(np.rint(rgb).clip(0, 255).astype(np.uint8), cv2.COLOR_RGB2BGR)


def _encode_palette_png(final_rgba, content_opaque):
    """当唯一 RGBA 颜色数不超过 256 时无损还原调色板 PNG（含 `tRNS` 透明表），否则返回 `None`。"""
    # 按 4 字节打包为一维 uint32 去重，比四元组二维排序快一个数量级且显著降内存。
    packed = np.ascontiguousarray(final_rgba, dtype=np.uint8).view(np.uint32).ravel()
    uniq_u32, inv = np.unique(packed, return_inverse=True)
    if len(uniq_u32) > 256:
        return None
    uniq = uniq_u32.view(np.uint8).reshape(-1, 4)
    h, w = final_rgba.shape[:2]
    pal_img = Image.fromarray(inv.reshape(h, w).astype(np.uint8), mode="P")
    rgb_pal = np.zeros((256, 3), dtype=np.uint8)
    rgb_pal[: len(uniq)] = uniq[:, :3]
    pal_img.putpalette(rgb_pal.reshape(-1).tolist())
    buf = io.BytesIO()
    if content_opaque:
        pal_img.save(buf, format="PNG", compress_level=PNG_COMPRESS_LEVEL)
    else:
        pal_img.save(
            buf,
            format="PNG",
            compress_level=PNG_COMPRESS_LEVEL,
            transparency=bytes(uniq[:, 3].tolist()),
        )
    return buf.getvalue()


def _quantize_gif(final_rgba, has_transparency, *, preserve_trans_slot=False):
    """将 RGBA 图像无抖动量化为单帧 GIF（含透明或原图含透明槽位时保留索引 255 作为透明色）。"""
    if not has_transparency and not preserve_trans_slot:
        return Image.fromarray(final_rgba[:, :, :3]).quantize(
            colors=256, dither=Image.Dither.NONE
        ), None
    clean_rgb = final_rgba[:, :, :3].copy()
    if has_transparency:
        tbool = final_rgba[:, :, 3] < GIF_ALPHA_THRESHOLD
        clean_rgb[tbool] = 0  # 清零透明区脏 RGB，避免索引量化器为不可见色浪费调色板槽位。
        pal = Image.fromarray(clean_rgb).quantize(colors=255, dither=Image.Dither.NONE)
        pal.paste(255, mask=Image.fromarray(np.where(tbool, 255, 0).astype(np.uint8)))
        return pal, 255
    return Image.fromarray(clean_rgb).quantize(colors=255, dither=Image.Dither.NONE), 255


def save_format_preserved(
    orig_path,
    output_path,
    canvas_rgba,
    *,
    jpeg_subsampling_mode="preserve",
    allow_gray_upgrade=False,
):
    """按原图格式、通道模式、色彩空间 chunk、调色板及透明契约原子落盘。

    严格区分两项契约：
    - `content_opaque`（像素内容全不透明）：强制输出全像素 `A=255`，防边缘漏出透明像素。
    - `orig_mode`（容器编码模式）：原 `RGBA`/`LA` 等含 Alpha 通道模式在全不透明时仍保持 4 通道，不静默降为 `RGB`。
    - `allow_gray_upgrade`：设为 `True` 时，若原 `L`/`LA` 灰度图被写入彩色像素则自动保彩升级，避免彩色译字被拍灰。
    """
    if jpeg_subsampling_mode not in VALID_JPEG_SUBSAMPLING:
        raise ValueError(f"Unsupported jpeg_subsampling_mode: {jpeg_subsampling_mode}")
    orig = Path(orig_path)
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(f".{out.name}.tmp")  # 同目录临时文件，写出成功后再原子替换目标文件。
    palette_upgraded = False

    with Image.open(orig) as src_im:
        fmt = (src_im.format or out.suffix.lstrip(".")).upper()
        orig_mode = src_im.mode
        icc_profile = src_im.info.get("icc_profile")
        if src_im.has_transparency_data:
            src_im.load()
            content_opaque = src_im.convert("RGBA").getchannel("A").getextrema()[0] == 255
        else:
            content_opaque = True
        gif_loop = src_im.info.get("loop")
        gif_duration = src_im.info.get("duration")
        gif_has_trans_key = "transparency" in src_im.info
        subsampling = jpeg_subsampling(src_im)

    final_rgba = canvas_rgba
    if content_opaque and not np.all(final_rgba[:, :, 3] == 255):
        final_rgba = canvas_rgba.copy()
        final_rgba[:, :, 3] = 255

    keep_alpha_channel = (not content_opaque) or (orig_mode in ALPHA_MODES)
    preserve_gray = orig_mode in ("L", "LA") and (
        not allow_gray_upgrade
        or (
            bool(np.all(final_rgba[:, :, 0] == final_rgba[:, :, 1]))
            and bool(np.all(final_rgba[:, :, 1] == final_rgba[:, :, 2]))
        )
    )
    saved_mode = orig_mode

    try:
        if fmt == "PNG":
            chunks = read_png_display_chunks(orig)
            raw_png = None
            if orig_mode == "P":
                raw_png = _encode_palette_png(final_rgba, content_opaque)
                if raw_png is None:
                    palette_upgraded = True
            if raw_png is None:
                if preserve_gray and orig_mode == "L" and content_opaque:
                    im_out = Image.fromarray(final_rgba[:, :, :3]).convert("L")
                elif preserve_gray and orig_mode == "LA":
                    im_out = Image.fromarray(final_rgba).convert("LA")
                else:
                    im_out = Image.fromarray(final_rgba if keep_alpha_channel else final_rgba[:, :, :3])
                saved_mode = im_out.mode
                buf = io.BytesIO()
                im_out.save(buf, format="PNG", compress_level=PNG_COMPRESS_LEVEL)
                raw_png = buf.getvalue()
            else:
                saved_mode = "P"
            tmp.write_bytes(inject_png_chunks(raw_png, chunks))
        elif fmt in ("JPEG", "JPG"):
            im_out = Image.fromarray(final_rgba[:, :, :3]).convert(
                "L" if preserve_gray and orig_mode == "L" else "RGB"
            )
            saved_mode = im_out.mode
            opts = {"quality": JPEG_EXPORT_QUALITY, "optimize": True}
            if jpeg_subsampling_mode == "4:4:4":
                opts["subsampling"] = 0
            elif subsampling is not None:
                opts["subsampling"] = subsampling
            if icc_profile:
                opts["icc_profile"] = icc_profile
            im_out.save(tmp, format="JPEG", **opts)
        elif fmt == "GIF":
            save_opts = {"optimize": False}
            if gif_loop is not None:
                save_opts["loop"] = gif_loop
            if gif_duration is not None:
                save_opts["duration"] = gif_duration
            im_out, trans_idx = _quantize_gif(
                final_rgba,
                has_transparency=not content_opaque,
                preserve_trans_slot=gif_has_trans_key,
            )
            if trans_idx is not None:
                save_opts["transparency"] = trans_idx
            saved_mode = im_out.mode
            im_out.save(tmp, format="GIF", **save_opts)
        elif fmt == "WEBP":
            im_out = Image.fromarray(final_rgba if keep_alpha_channel else final_rgba[:, :, :3])
            saved_mode = im_out.mode
            opts = {"quality": WEBP_EXPORT_QUALITY}
            if icc_profile:
                opts["icc_profile"] = icc_profile
            im_out.save(tmp, format="WEBP", **opts)
        elif fmt == "BMP":
            if keep_alpha_channel:
                # 32 位 BMP 经 OpenCV 写出带显式 alpha 位掩码（BI_BITFIELDS），可被 Pillow 原样读回。
                ok, encoded = cv2.imencode(".bmp", cv2.cvtColor(final_rgba, cv2.COLOR_RGBA2BGRA))
                if not ok:
                    raise ValueError(f"BMP encoding failed: {out}")
                tmp.write_bytes(encoded.tobytes())
                saved_mode = "RGBA"
            else:
                im_out = Image.fromarray(final_rgba[:, :, :3])
                saved_mode = im_out.mode
                im_out.save(tmp, format="BMP")
        elif fmt == "AVIF":
            im_out = Image.fromarray(final_rgba if keep_alpha_channel else final_rgba[:, :, :3])
            saved_mode = im_out.mode
            opts = {
                "quality": AVIF_ALPHA_QUALITY if keep_alpha_channel else AVIF_OPAQUE_QUALITY,
                "subsampling": "4:4:4",
            }
            if icc_profile:
                opts["icc_profile"] = icc_profile
            im_out.save(tmp, format="AVIF", **opts)
        else:
            raise ValueError(f"Unsupported output format: {fmt}")
        os.replace(tmp, out)
    except Exception:
        if tmp.exists():
            tmp.unlink()
        raise
    return {"paletteUpgraded": palette_upgraded, "mode": saved_mode, "format": fmt}


def save_raster(output_path, image_bgr_or_bgra):
    """按目标扩展名写出 6 种静态光栅格式（用于双语双拼图等无单页原图对应的合成产物）。"""
    out = Path(output_path)
    extension = out.suffix.lower()
    fmt = SOURCE_FORMATS.get(extension)
    if fmt is None:
        raise ValueError(f"Unsupported image output format: {output_path}")
    out.parent.mkdir(parents=True, exist_ok=True)
    transparent = image_bgr_or_bgra.shape[2] == 4
    if fmt in ("PNG", "BMP"):
        ok, data = cv2.imencode(extension, image_bgr_or_bgra)
        if not ok:
            raise ValueError(f"Image encoding failed: {extension}")
        data.tofile(str(out))
        return
    if fmt == "JPEG":
        if transparent:
            raise ValueError("JPEG output requires an opaque image")
        ok, data = cv2.imencode(
            ".jpg", image_bgr_or_bgra, [cv2.IMWRITE_JPEG_QUALITY, JPEG_EXPORT_QUALITY]
        )
        if not ok:
            raise ValueError("Image encoding failed: .jpg")
        data.tofile(str(out))
        return
    rgba = (
        cv2.cvtColor(image_bgr_or_bgra, cv2.COLOR_BGRA2RGBA)
        if transparent
        else cv2.cvtColor(image_bgr_or_bgra, cv2.COLOR_BGR2RGBA)
    )
    if fmt == "WEBP":
        Image.fromarray(rgba if transparent else rgba[:, :, :3]).save(
            out, format="WEBP", quality=WEBP_EXPORT_QUALITY
        )
    elif fmt == "AVIF":
        Image.fromarray(rgba if transparent else rgba[:, :, :3]).save(
            out,
            format="AVIF",
            quality=AVIF_ALPHA_QUALITY if transparent else AVIF_OPAQUE_QUALITY,
            subsampling="4:4:4",
        )
    elif fmt == "GIF":
        has_alpha = transparent and bool(np.any(rgba[:, :, 3] < GIF_ALPHA_THRESHOLD))
        im_out, trans_idx = _quantize_gif(rgba, has_transparency=has_alpha)
        opts = {"optimize": False}
        if trans_idx is not None:
            opts["transparency"] = trans_idx
        im_out.save(out, format="GIF", **opts)
