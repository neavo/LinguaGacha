"""V4.1 自适应掩码高清跨页图集构建与索引生成。"""

import base64
import json
from pathlib import Path

import cv2
import fill
import layout
import numpy as np

SHEET_WIDTH = 1280  # 常规拼图最大宽度，兼顾视觉切块效率与清晰度。
SHEET_MAX_HEIGHT = 1400  # 常规拼图最大高度。
SHEET_MAX_TILES = 12  # 单张常规拼图最多容纳的切片数，防止小模型串行漏键。
SHEET_GAP = 8  # 图集外边距与切片间距（像素）。
HEADER_HEIGHT = 26  # 切片顶部外置短键栏高度（像素），零遮挡正文。
MIN_TILE_BOX_WIDTH = 72  # 普通切片标题栏最小宽度，确保 `c01..c12` 完整可读。
DENSE_MIN_BOX_WIDTH = 120  # 高密独占图集标题栏最小宽度。
HEADER_TEXT_OFFSET = (6, 19)  # 短键文字相对顶栏左上角的基准偏移（像素）。
HEADER_FONT_SCALE = 0.58  # 顶栏短键文字字号系数。
HEADER_TEXT_THICKNESS = 2  # 顶栏短键文字线宽（像素）。
HEADER_TEXT_BGR = (255, 255, 255)  # 顶栏短键纯白字色。

MIN_FONT_SAMPLE_PX = 2.0  # 过滤退化细碎检测框的最小短边像素。
DEFAULT_FONT_PX = 20.0  # 无有效短边样本时的默认估算字号（像素）。
TARGET_FONT_PX = 28.0  # 目标中位字宽/字高像素，放大极小手写字并适度缩小超大标题。
MAX_UPSCALE = 3.5  # 极小文字最大放大倍数。
MIN_SCALE = 0.5  # 大字最小缩放比例。
MIN_BUBBLE_TILE_EDGE = 96  # 普通气泡防缩糊最短边下限，避免单字粗黑泡压成黑团误判空。

# 气泡亮区外扩系数与上下限；0.55 / 32 兼顾贴边小注音清晰度与裁除泡角装饰杂线。
BUBBLE_DET_PAD_RATIO = 0.55
BUBBLE_DET_PAD_MIN = 8
BUBBLE_DET_PAD_MAX = 32
BUBBLE_MASK_DILATE_RADIUS = 3  # 气泡轮廓外扩像素，保留完整描边同时拦截泡外邻字。
UNFRAMED_DET_PAD_RATIO = 0.5  # 无框区域亮区外扩系数。
UNFRAMED_DET_PAD_MIN = 4  # 无框区域亮区最小外扩像素。
TILE_CROP_MARGIN = 6  # 亮区外接框外扩裁剪留边（像素）。

DARK_BG_LUMA_THRESHOLD = 95.0  # 亮区中位灰度低于该阈值按暗底处理，防止黑底白字洗白。
DEFAULT_LUMA = 200.0  # 亮区为空时的默认背景亮度估计值。
DARK_FADE_TARGET = 35.0  # 暗底外围淡化目标灰度（深炭灰）。
LIGHT_FADE_TARGET = 225.0  # 亮底外围淡化目标灰度（浅灰白）。
OUTSIDE_KEEP_WEIGHT = 0.15  # 外围像素保留权重，彻底压制邻泡残字。

DENSE_MIN_LINES = 18  # 行数达到该值视为高密长文本块，独占高清图集。
DENSE_AREA_RATIO = 0.25  # 占页面积超过该比例且行数达到下限时也视为高密块。
DENSE_AREA_MIN_LINES = 10  # 与占页面积比例联合触发高密独占的最低行数。
DENSE_MAX_EDGE = 1600  # 高密独占图集最大边长（像素）。

JPEG_QUALITY = 85  # JPEG 编码质量；避免网关将 WebP 转 PNG 导致载荷膨胀。

CANVAS_BG_BGR = (245, 245, 245)  # 图集画布浅灰底色。
BUBBLE_HEADER_BGR = (140, 70, 20)  # 气泡切片深蓝顶栏。
UNFRAMED_HEADER_BGR = (30, 110, 210)  # 无框切片暖橙顶栏。

# 无答案泄漏 + 强注音禁令识字提示词；不提及简繁区分，避免跨体字干扰。
PROMPT_TEMPLATE = (
    "Transcribe comic text from each labeled tile verbatim.\n"
    'If no image is visible, reply ONLY: {"_error":"no_image"}\n'
    "Ignore faded gray/charcoal masked edges. Transcribe ONLY crisp inner text.\n"
    "- Copy EVERY visible line/column verbatim in reading order (vertical CJK columns right-to-left); never skip opening lines, paraphrase, or invent characters.\n"
    "- Preserve original script, spelling, punctuation, diacritics, Hangul, Kana (゛/゜/っ/ッ), and Kanji.\n"
    "- Join line wraps within a tile into one string (space for Latin/Korean, none for CJK).\n"
    "- Japanese furigana (tiny side kana next to kanji): NEVER output ordinary dictionary readings—transcribe ONLY the main kanji text without parentheses (e.g., 学校 with がっこう -> 学校, 彼女 with かのじょ -> 彼女). ONLY add base(reading) when the side reading gives a completely different meaning, foreign word, or pun (e.g., 宇宙 with そら -> 宇宙(そら), 仲間 with フレンド -> 仲間(フレンド)).\n"
    '- Stylized/handwritten exclamations, moans, symbols, or SFX (e.g. !?, ん♡) ARE real text—transcribe them. Return "" ONLY if a tile has purely non-text artwork/lines/noise.\n'
    "Return ONLY a valid JSON object for IDs: {ids}"
)


def _read_area_mask(root, page_id, candidate):
    """读取扫描落盘的真实区域二值掩码，供气泡亮区护栏使用。"""
    _, _, w, h = candidate["area"]
    path = root / "areas" / page_id / f"{candidate['regionId']}.png"
    mask = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_UNCHANGED)
    if mask is None or mask.shape != (h, w):
        raise ValueError(f"Invalid scan area mask: {path}")
    return mask


def _draw_tile(canvas, x, y, box_w, cid, meta, tile):
    """在图集画布指定坐标绘制单个带外置色标顶栏与细框的切片。"""
    th, tw = tile.shape[:2]
    header_color = (
        BUBBLE_HEADER_BGR if meta["kind"] == "bubble" else UNFRAMED_HEADER_BGR
    )
    cv2.rectangle(
        canvas,
        (x, y),
        (x + box_w - 1, y + HEADER_HEIGHT - 1),
        header_color,
        -1,
    )
    cv2.putText(
        canvas,
        cid,
        (x + HEADER_TEXT_OFFSET[0], y + HEADER_TEXT_OFFSET[1]),
        cv2.FONT_HERSHEY_SIMPLEX,
        HEADER_FONT_SCALE,
        HEADER_TEXT_BGR,
        HEADER_TEXT_THICKNESS,
        cv2.LINE_AA,
    )
    canvas[y + HEADER_HEIGHT : y + HEADER_HEIGHT + th, x : x + tw] = tile
    cv2.rectangle(
        canvas,
        (x, y),
        (x + box_w - 1, y + HEADER_HEIGHT + th - 1),
        header_color,
        1,
    )


def _build_tile(image, root, page_id, page_w, page_h, candidate):
    """裁出单个候选区域的自适应淡化掩码切片，并返回 `(tile_bgr, is_dense)`。"""
    lines = candidate["lines"]
    n_lines = len(lines)
    shorts = [
        short
        for line in lines
        if (short := min(layout.box_size(line["coreBox"]))) >= MIN_FONT_SAMPLE_PX
    ]
    font_px = float(np.median(shorts)) if shorts else DEFAULT_FONT_PX  # 区域中位字号像素估计。

    ax, ay, aw, ah = candidate["area"]
    area_ratio = (aw * ah) / max(1.0, page_w * page_h)
    is_dense = n_lines >= DENSE_MIN_LINES or (
        area_ratio > DENSE_AREA_RATIO and n_lines >= DENSE_AREA_MIN_LINES
    )  # 整页长信等高密文本块独占高清单图。

    all_pts = np.asarray([line["box"] for line in lines], np.int32).reshape(-1, 2)
    dx0, dy0 = int(all_pts[:, 0].min()), int(all_pts[:, 1].min())
    dx1, dy1 = int(all_pts[:, 0].max()) + 1, int(all_pts[:, 1].max()) + 1

    if candidate["kind"] == "bubble":
        pad = min(
            BUBBLE_DET_PAD_MAX,
            max(BUBBLE_DET_PAD_MIN, round(font_px * BUBBLE_DET_PAD_RATIO)),
        )
    else:
        pad = max(UNFRAMED_DET_PAD_MIN, round(font_px * UNFRAMED_DET_PAD_RATIO))

    # 在包含区域框与检测框并集加外扩余量的局部窗口内构建亮区掩码，避免整页分配。
    wx0 = max(0, min(ax, dx0) - pad - TILE_CROP_MARGIN)
    wy0 = max(0, min(ay, dy0) - pad - TILE_CROP_MARGIN)
    wx1 = min(page_w, max(ax + aw, dx1) + pad + TILE_CROP_MARGIN)
    wy1 = min(page_h, max(ay + ah, dy1) + pad + TILE_CROP_MARGIN)
    wh, ww = wy1 - wy0, wx1 - wx0

    det_mask = np.zeros((wh, ww), np.uint8)
    for line in lines:
        pts = np.asarray(line["box"], np.int32) - [wx0, wy0]
        cv2.fillConvexPoly(det_mask, pts, 255)

    # 气泡用轮廓护栏裁除泡角装饰杂线，无框文字按检测框均匀外扩保留完整笔画。
    if candidate["kind"] == "bubble":
        area_mask = _read_area_mask(root, page_id, candidate)
        bmask = np.zeros((wh, ww), np.uint8)
        bmask[ay - wy0 : ay - wy0 + ah, ax - wx0 : ax - wx0 + aw] = area_mask
        keep = (
            cv2.dilate(det_mask, fill.ellipse(pad))
            & cv2.dilate(bmask, fill.ellipse(BUBBLE_MASK_DILATE_RADIUS))
        ) | det_mask
    else:
        keep = cv2.dilate(det_mask, fill.ellipse(pad))

    kx, ky, kw, kh = cv2.boundingRect(keep)  # `keep` 始终包含 `det_mask`，直接按其外接框紧裁。
    cx0 = max(0, kx - TILE_CROP_MARGIN)
    cy0 = max(0, ky - TILE_CROP_MARGIN)
    cx1 = min(ww, kx + kw + TILE_CROP_MARGIN)
    cy1 = min(wh, ky + kh + TILE_CROP_MARGIN)

    crop = image[wy0 + cy0 : wy0 + cy1, wx0 + cx0 : wx0 + cx1]
    keep_crop = keep[cy0:cy1, cx0:cx1] > 0

    # 按亮区中位亮度自适应选择浅灰白或深炭灰淡化外围，避免暗底白字发灰失真。
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    med_luma = float(np.median(gray[keep_crop])) if np.any(keep_crop) else DEFAULT_LUMA
    fade_target = (
        DARK_FADE_TARGET if med_luma < DARK_BG_LUMA_THRESHOLD else LIGHT_FADE_TARGET
    )
    blended = crop.astype(np.float32)
    blended[~keep_crop] = blended[~keep_crop] * OUTSIDE_KEEP_WEIGHT + fade_target * (
        1.0 - OUTSIDE_KEEP_WEIGHT
    )
    masked = np.clip(blended, 0, 255).astype(np.uint8)

    ch, cw = masked.shape[:2]
    if is_dense:
        scale = min(1.0, DENSE_MAX_EDGE / max(1, ch, cw))
    else:
        scale = max(MIN_SCALE, min(MAX_UPSCALE, TARGET_FONT_PX / max(1.0, font_px)))
        if (
            candidate["kind"] == "bubble"
            and scale < 1.0
            and min(cw, ch) * scale < MIN_BUBBLE_TILE_EDGE
        ):
            scale = min(1.0, MIN_BUBBLE_TILE_EDGE / max(1.0, min(cw, ch)))
        max_w = SHEET_WIDTH - 2 * SHEET_GAP
        max_h = SHEET_MAX_HEIGHT - HEADER_HEIGHT - 2 * SHEET_GAP
        scale = min(scale, max_w / max(1, cw), max_h / max(1, ch))

    nw, nh = max(1, round(cw * scale)), max(1, round(ch * scale))
    interp = cv2.INTER_CUBIC if scale > 1.0 else cv2.INTER_AREA
    return cv2.resize(masked, (nw, nh), interpolation=interp), is_dense


class _SheetPacker:
    """流式 Shelf 装箱器：满一张即落盘 JPEG 与批量请求输入文件，控制整册峰值内存。"""

    def __init__(self, recognize_dir: Path):
        """初始化输出目录、索引容器与当前页装箱游标。"""
        self.recognize_dir = recognize_dir
        self.sheets_dir = recognize_dir / "sheets"
        self.inputs_dir = recognize_dir / "inputs"
        self.sheets_dir.mkdir(parents=True, exist_ok=True)
        self.inputs_dir.mkdir(parents=True, exist_ok=True)
        self.sheets_meta = {}  # sheetId -> { sheetFile, inputFile, tiles }。
        self.sheet_index = 0  # 已落盘图集递增序号。
        self._reset()

    def _reset(self):
        """清空当前在建图集的行缓冲与布局游标。"""
        self.rows = []  # 已封行的 `(items, row_height, row_right)` 列表。
        self.row = []  # 当前正在填充的切片列表。
        self.cursor_x = SHEET_GAP  # 当前行下一个切片的左缘坐标。
        self.row_height = 0  # 当前行最高切片的含顶栏高度。
        self.total_height = SHEET_GAP  # 已封行累计总高度（含顶边距）。
        self.tile_count = 0  # 当前在建图集已放切片数。

    def _emit_sheet(self, canvas, tiles):
        """将已排版图集编码为 JPEG 并同步写出对应 `batch_llm_request` 输入 JSON。"""
        self.sheet_index += 1
        sheet_id = f"s{self.sheet_index:04d}"
        ok, encoded = cv2.imencode(
            ".jpg", canvas, [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY]
        )
        if not ok:
            raise ValueError(f"Failed to encode recognition sheet: {sheet_id}")
        raw_bytes = encoded.tobytes()

        sheet_rel = f"sheets/{sheet_id}.jpg"
        input_rel = f"inputs/{sheet_id}.json"
        (self.recognize_dir / sheet_rel).write_bytes(raw_bytes)

        ids = ",".join(tiles.keys())
        payload = {
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image",
                            "mime_type": "image/jpeg",
                            "data": base64.b64encode(raw_bytes).decode("ascii"),
                        },
                        {
                            "type": "text",
                            "text": PROMPT_TEMPLATE.replace("{ids}", ids),
                        },
                    ],
                }
            ]
        }
        (self.recognize_dir / input_rel).write_text(
            json.dumps(payload, ensure_ascii=False), encoding="utf-8"
        )
        self.sheets_meta[sheet_id] = {
            "sheetFile": sheet_rel,
            "inputFile": input_rel,
            "tiles": tiles,
        }

    def flush(self):
        """将当前缓冲区中的普通切片合成为一张图集并落盘。"""
        if self.row:
            self.rows.append((self.row, self.row_height, self.cursor_x))
            self.total_height += self.row_height + SHEET_GAP
        if not self.rows:
            self._reset()
            return
        canvas_width = min(
            SHEET_WIDTH, max(row_right for _, _, row_right in self.rows)
        )
        canvas = np.full(
            (self.total_height, canvas_width, 3), CANVAS_BG_BGR, np.uint8
        )
        tiles = {}
        y = SHEET_GAP
        idx = 1
        for row_items, row_h, _ in self.rows:
            for x, meta, tile, box_w in row_items:
                cid = f"c{idx:02d}"
                idx += 1
                tiles[cid] = meta
                _draw_tile(canvas, x, y, box_w, cid, meta, tile)
            y += row_h + SHEET_GAP
        self._emit_sheet(canvas, tiles)
        self._reset()

    def add(self, meta, tile, is_dense):
        """放入单个切片；高密块冲刷缓冲后独占单张，普通块按行流式装箱。"""
        th, tw = tile.shape[:2]
        if is_dense:
            self.flush()
            box_w = max(tw, DENSE_MIN_BOX_WIDTH)
            canvas = np.full(
                (th + HEADER_HEIGHT + 2 * SHEET_GAP, box_w + 2 * SHEET_GAP, 3),
                CANVAS_BG_BGR,
                np.uint8,
            )
            _draw_tile(canvas, SHEET_GAP, SHEET_GAP, box_w, "c01", meta, tile)
            self._emit_sheet(canvas, {"c01": meta})
            return

        box_w = max(tw, MIN_TILE_BOX_WIDTH)
        box_h = th + HEADER_HEIGHT
        if self.tile_count >= SHEET_MAX_TILES:
            self.flush()
        if self.row and self.cursor_x + box_w + SHEET_GAP > SHEET_WIDTH:
            if (
                self.total_height + self.row_height + SHEET_GAP + box_h + SHEET_GAP
                > SHEET_MAX_HEIGHT
            ):
                self.flush()
            else:
                self.rows.append((self.row, self.row_height, self.cursor_x))
                self.total_height += self.row_height + SHEET_GAP
                self.row, self.cursor_x, self.row_height = [], SHEET_GAP, 0
        self.row.append((self.cursor_x, meta, tile, box_w))
        self.cursor_x += box_w + SHEET_GAP
        self.row_height = max(self.row_height, box_h)
        self.tile_count += 1


def build_recognition_pack(root: Path, pages, *, load_image):
    """按页序生成跨页高清识字图集、输入载荷与索引；批量请求清单交由 Node 侧统一编排。"""
    recognize_dir = root / "recognize"
    recognize_dir.mkdir(parents=True, exist_ok=True)
    packer = _SheetPacker(recognize_dir)

    for page in pages:
        candidates = page["candidates"]
        if not candidates:
            continue
        image = load_image(page)
        page_id = page["pageId"]
        width, height = page["width"], page["height"]
        for candidate in candidates:
            tile, is_dense = _build_tile(image, root, page_id, width, height, candidate)
            meta = {
                "pageId": page_id,
                "regionId": candidate["regionId"],
                "group": candidate["group"],
                "kind": candidate["kind"],
            }
            packer.add(meta, tile, is_dense)
    packer.flush()

    (recognize_dir / "index.json").write_text(
        json.dumps({"sheets": packer.sheets_meta}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return {"sheets": len(packer.sheets_meta)}
