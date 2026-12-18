"""CG 漫画与游戏 UI 统一样式排版与无损叠层渲染（编解码统一委托 `codec`）。"""

import json
import math
import re
import shutil
import struct
from collections import Counter, defaultdict
from pathlib import Path

import codec
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

# 竖排标点映射、避头禁则与纵中横（TCY）分词规则。
VERT_MAP = str.maketrans(
    {
        "「": "﹁",
        "」": "﹂",
        "『": "﹃",
        "』": "﹄",
        "（": "︵",
        "）": "︶",
        "(": "︵",
        ")": "︶",
        "【": "︻",
        "】": "︼",
        "《": "︽",
        "》": "︾",
        "〈": "︿",
        "〉": "﹀",
        "〔": "︹",
        "〕": "︺",
        "［": "﹇",
        "］": "﹈",
        "｛": "︷",
        "｝": "︸",
        "ー": "丨",
        "!": "！",
        "?": "？",
    }
)  # 横排括号与标点到竖排呈现字形的映射表。
VERT_OPEN_QUOTES = frozenset("﹁﹃︵︻︽︿︹﹇︷")  # 竖排需向列中心微收的开括号集合。
VERT_CLOSE_QUOTES = frozenset("﹂﹄︶︼︾﹀︺﹈︸")  # 竖排需向列中心微收的闭括号集合。
VERT_RIGHT_TOP = frozenset("，。、,.")  # 竖排靠右上角排布的句逗集合。
NO_LINE_START = frozenset("，。！？、；：）】》」』…—.,!?;:)]}")  # 横排避头禁则标点集合。
# 严格词边界：仅将独立 2 位数字、独立 2 位字母及连续问叹号横置，避免劈裂 100 或 YES。
TCY_PATTERN = re.compile(
    r"([？！!?]{2,3}|(?<![0-9])[0-9]{2}(?![0-9])|(?<![A-Za-z])[A-Za-z]{2}(?![A-Za-z])|……|——)"
)
WORD_TOKEN_RE = re.compile(r"[A-Za-z0-9]+(?:[.'/-][A-Za-z0-9]+)*|.")  # 横排分词正则，保护英文/数字词不断裂。

# 排版几何、超采样倍率与特效留边常量。
VERT_SUPERSAMPLE_DEFAULT = 3  # 日式竖排默认超采样倍率。
HORIZ_SUPERSAMPLE_DEFAULT = 4  # 矢量横排默认超采样倍率。
VERT_CHAR_STEP_DEFAULT = 1.04  # 竖排字步距相对字号的默认比例。
VERT_COL_GAP_DEFAULT = 0.22  # 竖排多列间距相对字号的默认比例。
VERT_MIN_FONT, VERT_AUTO_MIN_FONT, VERT_AUTO_MAX_FONT = 8.0, 10.0, 56.0  # 竖排指定与自动字号上下限。
VERT_WIDTH_FILL_RATIO = 0.86  # 竖排自动估字号时单列占框宽比例。
VERT_QUOTE_SHIFT_RATIO = 0.082  # 竖排开闭角引号向列中心微收比例。
VERT_PUNCT_DX_RATIO, VERT_PUNCT_DY_RATIO = 0.25, -0.105  # 竖排句逗右上靠齐偏移比例。
VERT_ELLIPSIS_R_RATIO = 0.068  # 竖排自绘省略号圆点半径占字号比例。
VERT_ELLIPSIS_SPAN_6, VERT_ELLIPSIS_SPAN_3 = 0.82, 0.56  # 六点与三点省略号纵向跨度比例。
VERT_DASH_HALF_2, VERT_DASH_HALF_1 = 0.48, 0.34  # 双破折号与单破折号半长占字号比例。
VERT_DASH_HALF_W = 0.055  # 竖排自绘破折号半宽占字号比例。
TCY_SCALE_2, TCY_SCALE_3 = 0.64, 0.52  # 2 字符与 3 字符纵中横相对主字号的缩放比。
HORIZ_LINE_HEIGHT_DEFAULT = 1.18  # 横排默认行高倍率。
HORIZ_KINSOKU_OVERFLOW = 1.08  # 横排避头标点允许贴附行尾的最大宽度弹性倍率。
PIXEL_MIN_FONT, VECTOR_MIN_FONT, HORIZ_AUTO_MAX_FONT = 6.0, 8.0, 72.0  # 横排像素轨与矢量轨字号范围。
GLOW_PAD_FACTOR, SHADOW_PAD_FACTOR = 2.2, 2.0  # 外发光与阴影高斯模糊半径的画布留边倍率。
PIXEL_BASE_PAD, VECTOR_BASE_PAD = 2, 6  # 像素模式与矢量模式的基础画布安全留边（原图像素）。
SFNT_MAX_RANGE_SPAN = 0x20000  # Format 12 cmap 单段最大合法码点跨度上限，防损坏字体卡死。
DEFAULT_OVERLAY_FILL = (255, 255, 255, 190)  # 半透明叠层页未指定底色时的默认白底 RGBA。
BOLD_WEIGHT_THRESHOLD = 600  # 切换项目内置粗体字体文件的字重分界值。

# 按语义字族组织的跨平台系统字体候选表。
FONT_CANDIDATES = {
    "sans": (
        "C:/Windows/Fonts/NotoSansSC-VF.ttf",
        "C:/Windows/Fonts/msyhbd.ttc",
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/simhei.ttf",
        "/System/Library/Fonts/PingFang.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    ),
    "serif": (
        "C:/Windows/Fonts/NotoSerifSC-VF.ttf",
        "C:/Windows/Fonts/simsun.ttc",
        "C:/Windows/Fonts/STSONG.TTF",
        "/System/Library/Fonts/Songti.ttc",
        "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
    ),
    "kai": (
        "C:/Windows/Fonts/simkai.ttf",
        "C:/Windows/Fonts/STXINGKA.TTF",
        "/System/Library/Fonts/Kaiti.ttc",
    ),
    "symbol": (
        "C:/Windows/Fonts/seguisym.ttf",
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/simsun.ttc",
        "/System/Library/Fonts/Apple Symbols.ttf",
    ),
    "pixel": (
        "C:/Windows/Fonts/simsun.ttc",
        "C:/Windows/Fonts/simhei.ttf",
        "/System/Library/Fonts/PingFang.ttc",
    ),
}

_CMAP_CACHE = {}  # `(字体路径, 子字体索引) -> set[codepoint]` 进程内缓存。
_FONT_CACHE = {}  # `(字体路径, 整数像素字号, 字重) -> FreeTypeFont` 进程内缓存。
_FALLBACK_CACHE = {}  # `(整数像素字号, 字重, extra_dirs元组) -> [(path, font), ...]` 进程内缓存。


def _parse_sfnt_cmap(data, table_offset):
    """纯 Python 解析 TTF/OTF 单个字体表的 Unicode 覆盖码点集合（Format 4 与 Format 12）。"""
    if table_offset + 12 > len(data):
        return set()
    num_tables = struct.unpack_from(">H", data, table_offset + 4)[0]
    cmap_offset = None
    pos = table_offset + 12
    for _ in range(num_tables):
        if pos + 16 > len(data):
            break
        tag = data[pos : pos + 4]
        offset = struct.unpack_from(">I", data, pos + 8)[0]
        pos += 16
        if tag == b"cmap":
            cmap_offset = offset
            break
    if cmap_offset is None or cmap_offset + 4 > len(data):
        return set()

    num_sub = struct.unpack_from(">H", data, cmap_offset + 2)[0]
    subtables = []
    for i in range(num_sub):
        rec = cmap_offset + 4 + i * 8
        if rec + 8 > len(data):
            break
        pid, eid, sub_off = struct.unpack_from(">HHI", data, rec)
        if pid in (0, 3):  # Unicode 与 Windows Unicode 平台表。
            subtables.append((pid, eid, cmap_offset + sub_off))

    codepoints = set()
    for _, _, off in subtables:
        if off + 4 > len(data):
            continue
        fmt = struct.unpack_from(">H", data, off)[0]
        if fmt == 12 and off + 16 <= len(data):
            n_groups = struct.unpack_from(">I", data, off + 12)[0]
            gpos = off + 16
            for _ in range(n_groups):
                if gpos + 12 > len(data):
                    break
                start, end, _ = struct.unpack_from(">III", data, gpos)
                gpos += 12
                if start <= end and end - start <= SFNT_MAX_RANGE_SPAN:
                    codepoints.update(range(start, end + 1))
        elif fmt == 4 and off + 14 <= len(data):
            seg_count = struct.unpack_from(">H", data, off + 6)[0] // 2
            end_off = off + 14
            start_off = end_off + seg_count * 2 + 2
            if start_off + seg_count * 2 > len(data):
                continue
            for s in range(seg_count):
                end_cp = struct.unpack_from(">H", data, end_off + s * 2)[0]
                start_cp = struct.unpack_from(">H", data, start_off + s * 2)[0]
                if start_cp <= end_cp and end_cp != 0xFFFF:
                    codepoints.update(range(start_cp, end_cp + 1))
    return codepoints


def _font_codepoints(font_path, index=0):
    """读取并缓存指定 TTF/OTF/TTC 字体文件支持的 Unicode 码点集合。"""
    key = (str(font_path), int(index))
    if key in _CMAP_CACHE:
        return _CMAP_CACHE[key]
    try:
        data = Path(font_path).read_bytes()
        if data[:4] == b"ttcf":
            num_fonts = struct.unpack_from(">I", data, 8)[0]
            use_idx = min(int(index), max(0, num_fonts - 1))
            offset = struct.unpack_from(">I", data, 12 + use_idx * 4)[0]
        else:
            offset = 0
        cps = _parse_sfnt_cmap(data, offset)
    except OSError:
        cps = set()
    _CMAP_CACHE[key] = cps
    return cps


def _bundled_font_names(weight):
    """按请求字重返回项目随附 `LGBaseFont` 的优先查找顺序。"""
    if weight is not None and float(weight) >= BOLD_WEIGHT_THRESHOLD:
        return ("LGBaseFont-Bold.ttf", "LGBaseFont-Regular.ttf")
    return ("LGBaseFont-Regular.ttf", "LGBaseFont-Bold.ttf")


def _find_bundled_font(extra_dirs, names):
    """在应用随附字体目录与用户字体目录中按优先级查找指定字体文件。"""
    for raw_dir in extra_dirs or ():
        sdir = Path(raw_dir)
        if not sdir.is_dir():
            continue
        for name in names:
            cand = sdir / name
            if cand.is_file():
                return str(cand)
    return None


def _resolve_font_path(family, extra_dirs=None, *, weight=None):
    """按显式路径或语义族解析可用字体；接入项目随附 `LGBaseFont` 作为跨平台可靠保底。"""
    if family and Path(family).is_file():
        return str(Path(family))
    key = (family or "sans").lower()
    if key == "pixel":
        for sdir in (Path(d) for d in (extra_dirs or ()) if Path(d).is_dir()):
            for pattern in ("*pixel*.ttf", "*pixel*.otf", "*fusion*.ttf", "*fusion*.otf"):
                found = sorted(sdir.glob(pattern))
                if found:
                    return str(found[0])
    for cand in FONT_CANDIDATES.get(key, ()):
        if Path(cand).is_file():
            return cand
    bundled = _find_bundled_font(extra_dirs, _bundled_font_names(weight))
    if bundled:
        return bundled
    for group in FONT_CANDIDATES.values():
        for cand in group:
            if Path(cand).is_file():
                return cand
    return None


def _load_font(path, size, weight=None):
    """加载并缓存指定像素字号的 FreeType 字体，可变字体支持按 `weight` 设置字重轴。"""
    if not path:
        return ImageFont.load_default()
    px = max(5, int(round(size)))
    w_key = int(weight) if weight is not None else None
    cache_key = (str(path), px, w_key)
    cached = _FONT_CACHE.get(cache_key)
    if cached is not None:
        return cached
    font = ImageFont.truetype(path, px)
    if w_key is not None:
        try:
            font.set_variation_by_axes([w_key])
        except (OSError, ValueError):  # 静态非可变字体不含字重轴，沿用文件内置字重无害。
            pass
    _FONT_CACHE[cache_key] = font
    return font


def _pick_font_for_char(ch, primary_path, primary_font, fallback_fonts):
    """基于 `cmap` 覆盖表为单个字符选择主字体或回退字体，杜绝缺字豆腐块。"""
    cp = ord(ch)
    if primary_path and cp in _font_codepoints(primary_path):
        return primary_font
    for fb_path, fb_font in fallback_fonts:
        if cp in _font_codepoints(fb_path):
            return fb_font
    return primary_font


def _build_fallbacks(size, weight=None, extra_dirs=None):
    """构建并缓存内置字体、无衬线与特殊符号三级回退字体列表。"""
    px = max(5, int(round(size)))
    w_key = int(weight) if weight is not None else None
    dir_key = tuple(str(d) for d in (extra_dirs or ()))
    cache_key = (px, w_key, dir_key)
    cached = _FALLBACK_CACHE.get(cache_key)
    if cached is not None:
        return cached

    out = []
    seen = set()

    def add(path):
        """去重追加已存在的回退字体文件。"""
        if path and path not in seen and Path(path).is_file():
            seen.add(path)
            out.append((path, _load_font(path, px, w_key)))

    add(_find_bundled_font(extra_dirs, _bundled_font_names(weight)))
    for key in ("sans", "symbol"):
        for cand in FONT_CANDIDATES[key]:
            if Path(cand).is_file():
                add(cand)
                break
    _FALLBACK_CACHE[cache_key] = out
    return out


def _parse_rgb(value, default):
    """将 `[r, g, b]` 数组或 `#rrggbb` 字符串解析为 `float32` RGB 向量。"""
    if value is None:
        return np.array(default, np.float32)
    if isinstance(value, str):
        s = value.strip().lstrip("#")
        if len(s) == 6:
            return np.array([int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)], np.float32)
        raise ValueError(f"Expected [r, g, b] color or #rrggbb, got: {value}")
    return np.array(value[:3], np.float32)


def _effect_pad(style, scale, *, is_pixel=False):
    """计算四层特效（描边、外轮廓、外发光、投影）所需的完整画布留边像素。"""
    stroke = style.get("stroke") or {}
    outer = style.get("outerStroke") or {}
    glow = style.get("glow") or {}
    shadow = style.get("shadow") or {}
    s_off = shadow.get("offset") or (0, 0)
    rad = (
        float(stroke.get("width", 0))
        + float(outer.get("width", 0))
        + (0.0 if is_pixel else float(glow.get("radius", 0)) * GLOW_PAD_FACTOR)
        + max(abs(float(s_off[0])), abs(float(s_off[1])))
        + (0.0 if is_pixel else float(shadow.get("blur", 0)) * SHADOW_PAD_FACTOR)
    )
    base_pad = PIXEL_BASE_PAD if is_pixel else VECTOR_BASE_PAD
    return int(math.ceil((rad + base_pad) * scale))


def _to_premul(rgba):
    """将直通 `RGBA uint8` 转为预乘 Alpha `float32` 张量（Alpha 通道保持 `0..255`）。"""
    a = rgba[:, :, 3:4].astype(np.float32) / 255.0
    return np.concatenate(
        (rgba[:, :, :3].astype(np.float32) * a, rgba[:, :, 3:4].astype(np.float32)), axis=2
    )


def _from_premul(premul):
    """将几何插值后的预乘 Alpha 张量还原为直通 `RGBA uint8`，消除透明边缘黑晕。"""
    wa = np.clip(premul[:, :, 3:4] / 255.0, 0.0, 1.0)
    rgb = np.where(wa > 1e-4, premul[:, :, :3] / np.maximum(wa, 1e-4), 0.0)
    return np.concatenate(
        (np.rint(rgb).clip(0, 255), np.rint(premul[:, :, 3:4]).clip(0, 255)), axis=2
    ).astype(np.uint8)


def _premul_resize(rgba, size, interpolation):
    """在预乘 Alpha 空间缩放 RGBA 图层。"""
    if interpolation == cv2.INTER_NEAREST:
        return cv2.resize(rgba, size, interpolation=cv2.INTER_NEAREST)
    return _from_premul(cv2.resize(_to_premul(rgba), size, interpolation=interpolation))


def _premul_warp_affine(rgba, mat, dsize):
    """在预乘 Alpha 空间执行仿射变换（用于斜切与旋转）。"""
    warped = cv2.warpAffine(
        _to_premul(rgba), mat, dsize, flags=cv2.INTER_LINEAR, borderValue=(0, 0, 0, 0)
    )
    return _from_premul(warped)


def _apply_four_layer_effects(glyph_mask_u8, style, scale, *, is_pixel=False):
    """按「投影 → 外发光 → 外轮廓 → 主描边 → 纯色/垂直渐变字身」合成 RGBA 字层。"""
    h, w = glyph_mask_u8.shape[:2]
    rgb_buf = np.zeros((h, w, 3), np.float32)
    a_buf = np.zeros((h, w, 1), np.float32)

    def over(src_rgb, src_alpha):
        """在累积缓冲上执行 Porter-Duff `source over` 叠加。"""
        nonlocal rgb_buf, a_buf
        sa = np.clip(src_alpha, 0.0, 1.0)[:, :, None]
        out_a = sa + a_buf * (1.0 - sa)
        rgb_buf = (src_rgb * sa + rgb_buf * a_buf * (1.0 - sa)) / np.maximum(out_a, 1e-6)
        a_buf = out_a

    shadow = style.get("shadow")
    if shadow:
        off = shadow.get("offset") or (1, 1)
        dx = int(round(float(off[0]) * scale))
        dy = int(round(float(off[1]) * scale))
        shifted = np.zeros_like(glyph_mask_u8)
        sx0, sx1 = max(0, dx), min(w, w + dx)
        sy0, sy1 = max(0, dy), min(h, h + dy)
        if sx1 > sx0 and sy1 > sy0:
            shifted[sy0:sy1, sx0:sx1] = glyph_mask_u8[sy0 - dy : sy1 - dy, sx0 - dx : sx1 - dx]
        s_blur = 0.0 if is_pixel else float(shadow.get("blur", 2.0)) * scale
        if s_blur > 0:
            shifted = cv2.GaussianBlur(shifted, (0, 0), s_blur)
        over(
            _parse_rgb(shadow.get("color"), [0, 0, 0])[None, None, :],
            (shifted.astype(np.float32) / 255.0) * float(shadow.get("opacity", 0.65)),
        )

    glow = style.get("glow")
    if glow and not is_pixel:
        g_rad = max(1, int(round(float(glow.get("radius", 3.0)) * scale)))
        dil = cv2.dilate(
            glyph_mask_u8,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * g_rad + 1, 2 * g_rad + 1)),
        )
        blurred = cv2.GaussianBlur(dil, (0, 0), max(1.0, g_rad * 0.7))
        over(
            _parse_rgb(glow.get("color"), [255, 255, 255])[None, None, :],
            (blurred.astype(np.float32) / 255.0) * float(glow.get("opacity", 0.85)),
        )

    for key in ("outerStroke", "stroke"):
        spec = style.get(key)
        if not spec:
            continue
        rad = max(1, int(round(float(spec.get("width", 1.0 if is_pixel else 2.0)) * scale)))
        ring = cv2.dilate(
            glyph_mask_u8, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * rad + 1, 2 * rad + 1))
        )
        over(
            _parse_rgb(spec.get("color"), [0, 0, 0])[None, None, :],
            (ring.astype(np.float32) / 255.0) * float(spec.get("opacity", 1.0)),
        )

    body_alpha = glyph_mask_u8.astype(np.float32) / 255.0
    gradient = style.get("gradient")
    if gradient and len(gradient) >= 2:
        ys = np.nonzero(glyph_mask_u8 > 0)[0]
        gy0, gy1 = (int(ys.min()), int(ys.max())) if ys.size else (0, max(1, h - 1))
        t = np.clip((np.arange(h, dtype=np.float32) - gy0) / max(1.0, float(gy1 - gy0)), 0.0, 1.0)
        stops = np.linspace(0.0, 1.0, len(gradient))
        colors = np.asarray([_parse_rgb(c, [255, 255, 255]) for c in gradient], np.float32)
        body_rgb = np.stack([np.interp(t, stops, colors[:, c]) for c in range(3)], axis=1)[
            :, None, :
        ]
    else:
        body_rgb = _parse_rgb(style.get("color"), [255, 255, 255])[None, None, :]
    over(body_rgb, body_alpha)

    opacity = float(style.get("opacity", 1.0))
    if opacity < 1.0:
        a_buf *= opacity
    return np.concatenate(
        (np.rint(rgb_buf).clip(0, 255), np.rint(a_buf * 255.0).clip(0, 255)), axis=2
    ).astype(np.uint8)


def _tokenize_vertical(text):
    """将单列竖排文本切分为单字符与纵中横（`!?`、2 位数字/字母、连省略号/破折号）词元序列。"""
    tokens = []
    pos = 0
    for m in TCY_PATTERN.finditer(text):
        if m.start() > pos:
            tokens.extend(list(text[pos : m.start()]))
        tokens.append(m.group(0))
        pos = m.end()
    if pos < len(text):
        tokens.extend(list(text[pos:]))
    return tokens


def _split_vertical_columns(text, max_tokens_per_col):
    """按显式 `\\n` 与单列最大字数拆分为从右到左排列的多列（空行保留为空白间隔列）。"""
    columns = []
    for raw_col in text.split("\n"):
        if not raw_col:
            columns.append([])
            continue
        toks = _tokenize_vertical(raw_col)
        if max_tokens_per_col <= 0 or len(toks) <= max_tokens_per_col:
            columns.append(toks)
        else:
            for i in range(0, len(toks), max_tokens_per_col):
                columns.append(toks[i : i + max_tokens_per_col])
    return columns or [[]]


def _draw_vertical_block(text, box, style, extra_dirs):
    """3× 超采样渲染日式竖排文本块（支持多列、角引号内收、自绘省略号/破折号与纵中横）。"""
    _, _, bw, bh = box
    scale = int(style.get("supersample", VERT_SUPERSAMPLE_DEFAULT))
    weight = style.get("weight")
    primary_path = _resolve_font_path(style.get("font", "serif"), extra_dirs, weight=weight)
    char_step_ratio = float(style.get("charStep", VERT_CHAR_STEP_DEFAULT))
    col_gap_ratio = float(style.get("columnGap", VERT_COL_GAP_DEFAULT))

    req_fs = style.get("fontSize")
    if req_fs is not None:
        font_size = max(VERT_MIN_FONT, float(req_fs))
    else:
        raw_cols = text.split("\n")
        max_len = max((len(_tokenize_vertical(c)) for c in raw_cols if c), default=1)
        by_width = bw / max(1, len(raw_cols)) * VERT_WIDTH_FILL_RATIO
        by_height = bh / max(1, max_len) / char_step_ratio
        font_size = max(VERT_AUTO_MIN_FONT, min(by_width, by_height, VERT_AUTO_MAX_FONT))

    max_per_col = (
        max(1, int(bh / max(1.0, font_size * char_step_ratio)))
        if style.get("wrapColumns", True)
        else 0
    )
    columns = _split_vertical_columns(text, max_per_col)
    if not any(columns):
        return np.zeros((1, 1, 4), np.uint8), font_size

    fs = font_size * scale
    primary_font = _load_font(primary_path, fs, weight)
    fallbacks = _build_fallbacks(fs, weight, extra_dirs)
    pad = _effect_pad(style, scale)
    step = char_step_ratio * fs
    col_pitch = fs * (1.0 + col_gap_ratio)
    max_tokens = max((len(c) for c in columns), default=1)

    canvas_w = int(math.ceil(len(columns) * col_pitch + fs * 0.45)) + pad * 2
    canvas_h = int(math.ceil(max_tokens * step + fs * 0.4)) + pad * 2
    mask_img = Image.new("L", (canvas_w, canvas_h), 0)
    draw = ImageDraw.Draw(mask_img)

    for col_idx, tokens in enumerate(columns):
        cx = canvas_w - pad - col_pitch * (col_idx + 0.5)
        for idx, tok in enumerate(tokens):
            cy = pad + idx * step + fs * 0.5
            if tok in ("…", "……"):
                dots = 6 if tok == "……" else 3
                r = max(1.5, fs * VERT_ELLIPSIS_R_RATIO)
                span = fs * (VERT_ELLIPSIS_SPAN_6 if dots == 6 else VERT_ELLIPSIS_SPAN_3)
                for d in range(dots):
                    dy = cy - span / 2.0 + (span * d / max(1, dots - 1))
                    draw.ellipse([cx - r, dy - r, cx + r, dy + r], fill=255)
                continue
            if tok in ("—", "——"):
                half_h = fs * (VERT_DASH_HALF_2 if tok == "——" else VERT_DASH_HALF_1)
                half_w = max(1.5, fs * VERT_DASH_HALF_W)
                draw.rectangle([cx - half_w, cy - half_h, cx + half_w, cy + half_h], fill=255)
                continue
            if len(tok) > 1:  # 纵中横词元复用进程内字体缓存，避免逐字重开字体文件。
                tcy_fs = max(6, int(round(fs * (TCY_SCALE_2 if len(tok) == 2 else TCY_SCALE_3))))
                tcy_primary = _load_font(primary_path, tcy_fs, weight)
                tcy_fb = _build_fallbacks(tcy_fs, weight, extra_dirs)
                fnt = _pick_font_for_char(tok[0], primary_path, tcy_primary, tcy_fb)
                bbox = draw.textbbox((0, 0), tok, font=fnt)
                tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
                draw.text((cx - tw / 2.0 - bbox[0], cy - th / 2.0 - bbox[1]), tok, fill=255, font=fnt)
                continue

            ch = tok.translate(VERT_MAP)
            fnt = _pick_font_for_char(ch, primary_path, primary_font, fallbacks)
            if ch in ("～", "~"):  # 竖排波浪号顺时针旋 90° 以贴合中文竖排视觉习惯。
                tmp = Image.new("L", (int(fs * 1.4), int(fs * 1.4)), 0)
                td = ImageDraw.Draw(tmp)
                bb = td.textbbox((0, 0), "～", font=fnt)
                td.text(
                    (
                        (tmp.width - (bb[2] - bb[0])) / 2 - bb[0],
                        (tmp.height - (bb[3] - bb[1])) / 2 - bb[1],
                    ),
                    "～",
                    fill=255,
                    font=fnt,
                )
                rot = tmp.rotate(-90, resample=Image.Resampling.BICUBIC, expand=False)
                mask_img.paste(
                    rot,
                    (int(round(cx - rot.width / 2)), int(round(cy - rot.height / 2))),
                    rot,
                )
                continue

            bb = draw.textbbox((0, 0), ch, font=fnt)
            gw, gh = bb[2] - bb[0], bb[3] - bb[1]
            dx = (
                VERT_QUOTE_SHIFT_RATIO * fs
                if ch in VERT_OPEN_QUOTES
                else (-VERT_QUOTE_SHIFT_RATIO * fs if ch in VERT_CLOSE_QUOTES else 0.0)
            )
            dy = 0.0
            if ch in VERT_RIGHT_TOP:
                dx, dy = VERT_PUNCT_DX_RATIO * fs, VERT_PUNCT_DY_RATIO * fs
            draw.text(
                (cx - gw / 2.0 - bb[0] + dx, cy - gh / 2.0 - bb[1] + dy), ch, fill=255, font=fnt
            )

    rgba_hi = _apply_four_layer_effects(np.array(mask_img, dtype=np.uint8), style, scale)
    ys, xs = np.nonzero(rgba_hi[:, :, 3] > 0)
    if not ys.size:
        return np.zeros((1, 1, 4), np.uint8), font_size
    cropped = rgba_hi[int(ys.min()) : int(ys.max()) + 1, int(xs.min()) : int(xs.max()) + 1]
    out_w = max(1, int(round(cropped.shape[1] / scale)))
    out_h = max(1, int(round(cropped.shape[0] / scale)))
    out = _premul_resize(cropped, (out_w, out_h), cv2.INTER_AREA)

    if style.get("fitBox", True) and (out.shape[0] > bh or out.shape[1] > bw):
        ratio = min(bw / max(1, out.shape[1]), bh / max(1, out.shape[0]))
        if ratio < 1.0:
            out = _premul_resize(
                out,
                (max(1, round(out.shape[1] * ratio)), max(1, round(out.shape[0] * ratio))),
                cv2.INTER_AREA,
            )
    return out, font_size


def _measure_text_with_fallback(text, primary_path, primary_font, fallbacks, draw):
    """按每个字符实际选中的主字体或回退字体累加精确前进宽度。"""
    return sum(
        draw.textlength(ch, font=_pick_font_for_char(ch, primary_path, primary_font, fallbacks))
        for ch in text
    )


def _wrap_horizontal(text, primary_path, primary_font, fallbacks, max_width, *, draw=None):
    """按像素宽度折行，保持英文/数字连续词不断裂并遵守中文避头标点禁则。"""
    measure = draw if draw is not None else ImageDraw.Draw(Image.new("L", (1, 1), 0))
    lines = []
    for para in text.split("\n"):
        if not para:
            lines.append("")
            continue
        cur = ""
        cur_w = 0.0
        for tok in WORD_TOKEN_RE.findall(para):
            tok_w = _measure_text_with_fallback(tok, primary_path, primary_font, fallbacks, measure)
            if cur and cur_w + tok_w > max_width:
                if tok in NO_LINE_START and cur_w + tok_w <= max_width * HORIZ_KINSOKU_OVERFLOW:
                    cur += tok
                    cur_w += tok_w
                    continue
                lines.append(cur)
                cur = tok.lstrip() if tok == " " else tok
                cur_w = _measure_text_with_fallback(
                    cur, primary_path, primary_font, fallbacks, measure
                )
            else:
                cur += tok
                cur_w += tok_w
        if cur:
            lines.append(cur)
    return lines or [""]


def _draw_horizontal_block(text, box, style, extra_dirs):
    """4× 超采样矢量横排，或 ≤13px 像素模式 1-bit 硬边渲染（含避头折行与双轴限框）。"""
    _, _, bw, bh = box
    is_pixel = bool(style.get("pixel", False))
    scale = 1 if is_pixel else int(style.get("supersample", HORIZ_SUPERSAMPLE_DEFAULT))
    font_key = "pixel" if is_pixel else style.get("font", "sans")
    weight = style.get("weight")
    primary_path = _resolve_font_path(font_key, extra_dirs, weight=weight)
    line_height = float(style.get("lineHeight", HORIZ_LINE_HEIGHT_DEFAULT))
    min_fs = PIXEL_MIN_FONT if is_pixel else VECTOR_MIN_FONT

    req_fs = style.get("fontSize")
    max_w = max(8, bw)
    dummy = ImageDraw.Draw(Image.new("L", (1, 1), 0))
    if req_fs is not None:
        font_size = max(min_fs, float(req_fs))
    else:
        # 二分查找不超出目标框高的最大整数像素字号，避免逐像素递减重复折行。
        lo = int(math.ceil(min_fs))
        hi = max(lo, int(min(float(bh) * 0.78, HORIZ_AUTO_MAX_FONT)))
        best = lo
        while lo <= hi:
            mid = (lo + hi) // 2
            probe = _load_font(primary_path, mid, weight)
            probe_fb = _build_fallbacks(mid, weight, extra_dirs)
            wrapped = _wrap_horizontal(text, primary_path, probe, probe_fb, max_w, draw=dummy)
            if len(wrapped) * mid * line_height <= bh * 1.05:
                best = mid
                lo = mid + 1
            else:
                hi = mid - 1
        font_size = float(best)

    fs = font_size * scale
    primary_font = _load_font(primary_path, fs, weight)
    fallbacks = _build_fallbacks(fs, weight, extra_dirs)
    lines = _wrap_horizontal(text, primary_path, primary_font, fallbacks, max_w * scale, draw=dummy)
    line_step = line_height * fs
    pad = _effect_pad(style, scale, is_pixel=is_pixel)
    line_widths = [
        max(1.0, _measure_text_with_fallback(line, primary_path, primary_font, fallbacks, dummy))
        for line in lines
    ]
    canvas_w = int(math.ceil(max(max(line_widths), max_w * scale))) + pad * 2
    canvas_h = int(math.ceil(len(lines) * line_step + fs * 0.45)) + pad * 2
    mask_img = Image.new("L", (canvas_w, canvas_h), 0)
    draw = ImageDraw.Draw(mask_img)
    if is_pixel:
        draw.fontmode = "1"  # 禁用抗锯齿，防止极小像素招牌边缘糊化。

    align = style.get("align", "center")
    for idx, (line, lw) in enumerate(zip(lines, line_widths)):
        y = pad + idx * line_step
        x = (
            float(pad)
            if align == "left"
            else (float(canvas_w - pad - lw) if align == "right" else (canvas_w - lw) / 2.0)
        )
        cursor = x
        for ch in line:
            fnt = _pick_font_for_char(ch, primary_path, primary_font, fallbacks)
            draw.text((cursor, y), ch, fill=255, font=fnt)
            cursor += dummy.textlength(ch, font=fnt)

    rgba_hi = _apply_four_layer_effects(
        np.array(mask_img, dtype=np.uint8), style, scale, is_pixel=is_pixel
    )
    ys, xs = np.nonzero(rgba_hi[:, :, 3] > 0)
    if not ys.size:
        return np.zeros((1, 1, 4), np.uint8), font_size
    cropped = rgba_hi[int(ys.min()) : int(ys.max()) + 1, int(xs.min()) : int(xs.max()) + 1]

    slant = float(style.get("slant", 0.0))
    if abs(slant) > 1e-3:
        ch_h, ch_w = cropped.shape[:2]
        shift = abs(slant) * ch_h
        mat = np.array([[1.0, slant, max(0.0, -slant * ch_h)], [0.0, 1.0, 0.0]], np.float32)
        cropped = _premul_warp_affine(cropped, mat, (int(math.ceil(ch_w + shift)), ch_h))

    angle = float(style.get("angle", 0.0))
    if abs(angle) > 0.1:
        ch_h, ch_w = cropped.shape[:2]
        rad = math.radians(angle)
        cos_a, sin_a = abs(math.cos(rad)), abs(math.sin(rad))
        nw = int(math.ceil(ch_w * cos_a + ch_h * sin_a))
        nh = int(math.ceil(ch_w * sin_a + ch_h * cos_a))
        rot_mat = cv2.getRotationMatrix2D((ch_w / 2.0, ch_h / 2.0), -angle, 1.0)
        rot_mat[0, 2] += (nw - ch_w) / 2.0
        rot_mat[1, 2] += (nh - ch_h) / 2.0
        cropped = _premul_warp_affine(cropped, rot_mat, (nw, nh))

    if scale > 1:
        out_w = max(1, int(round(cropped.shape[1] / scale)))
        out_h = max(1, int(round(cropped.shape[0] / scale)))
        cropped = _premul_resize(cropped, (out_w, out_h), cv2.INTER_AREA)

    if style.get("fitBox", True) and (cropped.shape[1] > bw or cropped.shape[0] > bh):
        ratio = min(bw / max(1, cropped.shape[1]), bh / max(1, cropped.shape[0]))
        if ratio < 1.0:
            nw = max(1, int(round(cropped.shape[1] * ratio)))
            nh = max(1, int(round(cropped.shape[0] * ratio)))
            cropped = _premul_resize(
                cropped, (nw, nh), cv2.INTER_NEAREST if is_pixel else cv2.INTER_AREA
            )
    return cropped, font_size


def _warp_perspective_premul(rgba, dst_quad, canvas_shape):
    """在预乘 Alpha 空间将字层投射到目标透视四边形，并返回是否越出画布边界。"""
    h, w = rgba.shape[:2]
    ch, cw = canvas_shape
    dst_pts = np.asarray(dst_quad, np.float32)
    clipped = bool(
        np.any(dst_pts[:, 0] < 0)
        or np.any(dst_pts[:, 1] < 0)
        or np.any(dst_pts[:, 0] > cw - 1)
        or np.any(dst_pts[:, 1] > ch - 1)
    )
    if h < 2 or w < 2:  # 边长不足 2px 时先垫边，防止透视源四点退化导致矩阵奇异。
        padded = np.zeros((max(2, h), max(2, w), 4), np.uint8)
        padded[:h, :w] = rgba
        rgba = padded
        h, w = rgba.shape[:2]
    src_pts = np.float32([[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]])
    mat = cv2.getPerspectiveTransform(src_pts, dst_pts)
    warped = cv2.warpPerspective(
        _to_premul(rgba), mat, (cw, ch), flags=cv2.INTER_LINEAR, borderValue=(0, 0, 0, 0)
    )
    return _from_premul(warped), clipped


def _alpha_composite_inplace(canvas_rgba, overlay_rgba, x, y):
    """在 `canvas_rgba` 指定偏移原地执行直通 Alpha 混合，返回 `([x, y, w, h], 是否越界)`。"""
    ch, cw = canvas_rgba.shape[:2]
    oh, ow = overlay_rgba.shape[:2]
    clipped = x < 0 or y < 0 or x + ow > cw or y + oh > ch
    sx0, sy0 = max(0, -x), max(0, -y)
    dx0, dy0 = max(0, x), max(0, y)
    dx1, dy1 = min(cw, x + ow), min(ch, y + oh)
    if dx1 <= dx0 or dy1 <= dy0:
        return [x, y, ow, oh], True
    ov = overlay_rgba[sy0 : sy0 + (dy1 - dy0), sx0 : sx0 + (dx1 - dx0)].astype(np.float32)
    bg = canvas_rgba[dy0:dy1, dx0:dx1].astype(np.float32)
    oa, ba = ov[:, :, 3:4] / 255.0, bg[:, :, 3:4] / 255.0
    out_a = oa + ba * (1.0 - oa)
    out_rgb = (ov[:, :, :3] * oa + bg[:, :, :3] * ba * (1.0 - oa)) / np.maximum(out_a, 1e-6)
    canvas_rgba[dy0:dy1, dx0:dx1, :3] = np.rint(out_rgb).clip(0, 255).astype(np.uint8)
    canvas_rgba[dy0:dy1, dx0:dx1, 3:4] = np.rint(out_a * 255.0).clip(0, 255).astype(np.uint8)
    return [x, y, ow, oh], clipped


def _job_id(job):
    """返回作业稳定标识（优先显式 `id`，否则规范化 `relativePath` 或输出文件名）。"""
    if job.get("id"):
        return str(job["id"])
    return codec.safe_relative_path(job.get("relativePath", Path(job["output"]).name))


def _resolve_parent_id(ref, batch_ids, id_by_out):
    """将父页引用（作业 id 或输出文件路径）解析为本批次父页 id，不在本批返回 `None`。"""
    if not ref:
        return None
    if ref in batch_ids:
        return ref
    return id_by_out.get(str(Path(ref).resolve()))


def _order_render_jobs(jobs):
    """按 `compositeFrom` 与 `copyFrom` 的批内依赖做稳定拓扑排序，消除人工排错序与环依赖。"""
    id_to_index = {}
    out_to_index = {}
    for idx, job in enumerate(jobs):
        jid = _job_id(job)
        if jid in id_to_index:
            raise ValueError(f"Duplicate render job id: {jid}")
        id_to_index[jid] = idx
        out_to_index[str(Path(job["output"]).resolve())] = idx

    def resolve_dep(ref):
        """将引用值解析为本批次作业下标，外部路径返回 `None`。"""
        if not ref:
            return None
        if ref in id_to_index:
            return id_to_index[ref]
        return out_to_index.get(str(Path(ref).resolve()))

    deps = defaultdict(set)
    dependents = defaultdict(list)
    for idx, job in enumerate(jobs):
        for field in ("compositeFrom", "copyFrom"):
            dep_idx = resolve_dep(job.get(field))
            if dep_idx is not None:
                if dep_idx == idx:
                    raise ValueError(f"Render job depends on itself: {_job_id(job)}")
                deps[idx].add(dep_idx)
                dependents[dep_idx].append(idx)

    in_deg = [len(deps[i]) for i in range(len(jobs))]
    ready = [i for i, d in enumerate(in_deg) if d == 0]
    ordered_indices = []
    while ready:
        cur = ready.pop(0)
        ordered_indices.append(cur)
        for nxt in dependents[cur]:
            in_deg[nxt] -= 1
            if in_deg[nxt] == 0:
                ready.append(nxt)
        ready.sort()
    if len(ordered_indices) != len(jobs):
        raise ValueError("Cyclic compositeFrom/copyFrom dependency in render jobs")
    return [jobs[i] for i in ordered_indices]


def render_styled(args, _runtime=None):
    """执行 CG/UI 统一样式排版、无损内存父页叠层与格式保真写出，并生成 `layout.json`。"""
    ordered_jobs = _order_render_jobs(args["jobs"])
    layout_out = Path(args["layoutOutput"]) if args.get("layoutOutput") else None
    extra_dirs = args.get("fontDirs") or []
    default_jpeg_sub = args.get("jpegSubsampling", "preserve")

    # 统计本批被子页 `compositeFrom` 引用的父页计数，仅在内存中保留无损父画布直至子页消费完毕。
    id_by_out = {str(Path(j["output"]).resolve()): _job_id(j) for j in ordered_jobs}
    batch_ids = {_job_id(j) for j in ordered_jobs}
    composite_refs = Counter()
    for job in ordered_jobs:
        parent_id = _resolve_parent_id(job.get("compositeFrom"), batch_ids, id_by_out)
        if parent_id is not None:
            composite_refs[parent_id] += 1

    rendered_by_id = {}  # `job_id -> 已写出成品路径`。
    lossless_canvas = {}  # `parent_id -> 无损 RGBA 画布`，彻底消除 JPEG 父页二次压损。
    layout_records = []
    palette_upgraded = []

    for job in ordered_jobs:
        jid = _job_id(job)
        orig_path = Path(job["original"])
        out_path = Path(job["output"])
        rel = codec.safe_relative_path(job.get("relativePath", out_path.name))
        items = job.get("items") or []
        jpeg_sub_mode = job.get("jpegSubsampling", default_jpeg_sub)

        # 直通写出：重复图复制主图成品，无待译项且无底图/叠层的页面原字节复制原稿。
        copy_ref = job.get("copyFrom")
        is_direct_passthrough = (
            not items
            and not job.get("clean")
            and not job.get("compositeFrom")
            and not job.get("compositeOverlay")
        )
        if copy_ref or is_direct_passthrough:
            src_file = rendered_by_id.get(copy_ref, copy_ref) if copy_ref else orig_path
            out_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src_file, out_path)
            rendered_by_id[jid] = str(out_path)
            if composite_refs[jid] > 0:
                lossless_canvas[jid] = (
                    lossless_canvas[copy_ref].copy()
                    if copy_ref and copy_ref in lossless_canvas
                    else codec.load_rgba(out_path)
                )
            layout_records.append({"relativePath": rel, "passthrough": True, "items": []})
            continue

        base_source = job.get("clean") or str(orig_path)
        if job.get("compositeFrom"):  # 在父页无损画布上叠加半透明旁白栏后再排字。
            ref = job["compositeFrom"]
            parent_id = _resolve_parent_id(ref, batch_ids, id_by_out)
            if parent_id is not None and parent_id in lossless_canvas:
                canvas = lossless_canvas[parent_id].copy()
                composite_refs[parent_id] -= 1
                if composite_refs[parent_id] <= 0:
                    lossless_canvas.pop(parent_id, None)
            else:
                canvas = codec.load_rgba(rendered_by_id.get(ref, ref))
            ov = job.get("compositeOverlay") or {}
            if ov.get("box"):
                ch, cw = canvas.shape[:2]
                ox, oy, ow, oh = [int(v) for v in ov["box"]]
                x0, y0 = max(0, min(cw, ox)), max(0, min(ch, oy))
                x1, y1 = max(0, min(cw, ox + ow)), max(0, min(ch, oy + oh))
                if x1 > x0 and y1 > y0:
                    overlay_layer = np.zeros_like(canvas)
                    overlay_layer[y0:y1, x0:x1] = ov.get("fill", DEFAULT_OVERLAY_FILL)
                    border = int(ov.get("borderWidth", 0))
                    if border > 0:
                        bc = ov.get("borderColor", [0, 0, 0, 255])
                        cv2.rectangle(overlay_layer, (x0, y0), (x1 - 1, y1 - 1), bc, border)
                    _alpha_composite_inplace(canvas, overlay_layer, 0, 0)
        else:
            canvas = codec.load_rgba(base_source)

        ch, cw = canvas.shape[:2]
        page_items_meta = []

        for item in items:
            text = item.get("text", "")
            if not text or not text.strip():  # 已完成空译文仅保留去字底图，不绘制字层。
                continue
            box = [int(v) for v in item["box"]]
            bx, by, bw, bh = box
            style = item.get("style") or {}
            direction = item.get("direction", "horizontal-tb")

            if direction == "vertical-rl":
                glyph, font_size = _draw_vertical_block(text, box, style, extra_dirs)
                gx = bx + (bw - glyph.shape[1]) // 2
                gy = by if style.get("valign", "top") == "top" else by + (bh - glyph.shape[0]) // 2
                actual_box, clipped = _alpha_composite_inplace(canvas, glyph, gx, gy)
            else:
                glyph, font_size = _draw_horizontal_block(text, box, style, extra_dirs)
                if style.get("quad"):
                    warped, quad_clipped = _warp_perspective_premul(glyph, style["quad"], (ch, cw))
                    ys, xs = np.nonzero(warped[:, :, 3] > 0)
                    actual_box = (
                        [
                            int(xs.min()),
                            int(ys.min()),
                            int(xs.max() - xs.min() + 1),
                            int(ys.max() - ys.min() + 1),
                        ]
                        if ys.size
                        else box
                    )
                    _, comp_clipped = _alpha_composite_inplace(canvas, warped, 0, 0)
                    clipped = quad_clipped or comp_clipped
                else:
                    align = style.get("align", "center")
                    gx = (
                        bx
                        if align == "left"
                        else (
                            bx + bw - glyph.shape[1]
                            if align == "right"
                            else bx + (bw - glyph.shape[1]) // 2
                        )
                    )
                    gy = by + (bh - glyph.shape[0]) // 2
                    actual_box, clipped = _alpha_composite_inplace(canvas, glyph, gx, gy)

            page_items_meta.append(
                {
                    "regionId": item.get("regionId", ""),
                    "text": text,
                    "direction": direction,
                    "fontSize": round(float(font_size), 2),
                    "targetBox": box,
                    "renderedBox": actual_box,
                    "clipped": bool(clipped),
                }
            )

        if composite_refs[jid] > 0:
            lossless_canvas[jid] = canvas.copy()

        meta = codec.save_format_preserved(
            orig_path, out_path, canvas, jpeg_subsampling_mode=jpeg_sub_mode
        )
        if meta["paletteUpgraded"]:
            palette_upgraded.append(rel)
        rendered_by_id[jid] = str(out_path)
        layout_records.append(
            {
                "relativePath": rel,
                "width": cw,
                "height": ch,
                "passthrough": False,
                "items": page_items_meta,
            }
        )

    if layout_out is not None:
        layout_out.parent.mkdir(parents=True, exist_ok=True)
        layout_out.write_text(
            json.dumps({"pages": layout_records}, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    return {
        "count": len(layout_records),
        "layoutOutput": str(layout_out) if layout_out else None,
        "paletteUpgraded": palette_upgraded,
    }
