"""整页轻标注 WebP 预览图与候选区域索引生成。"""

import json
from pathlib import Path

import cv2
import layout

ANNOTATE_MAX_EDGE = 1600  # 对齐看图宿主 AGENT_IMAGE_MAX_EDGE，支持原字节直通。
ANNOTATE_WEBP_QUALITY = 75  # 对齐看图宿主首档 WebP 质量。

DENSE_MIN_LINES = 18  # 达到该行数的长段正文标记为高密块，保留段落换行。
DENSE_AREA_RATIO = 0.25  # 占页面积超过该比例且行数达到下限时也视为高密块。
DENSE_AREA_MIN_LINES = 10  # 与占页面积比例联合触发高密的最低行数。

BOX_THICKNESS = 2  # 候选区域细框线宽（像素），保证黑白网点与彩页均清晰可辨。
TAG_FONT_SCALE = 0.68  # 整页外缘短号字号系数，避免密集页看串编号。
TAG_FONT_THICKNESS = 2  # 整页外缘短号字重（像素）。
TAG_PAD_X = 4  # 短号底块左右内边距（像素）。
TAG_PAD_Y = 3  # 短号底块上下内边距（像素）。

BUBBLE_COLOR_BGR = (210, 110, 20)  # 气泡细框与角标底色（蓝）。
UNFRAMED_COLOR_BGR = (20, 125, 240)  # 无框细框与角标底色（橙）。
LABEL_TEXT_BGR = (255, 255, 255)  # 角标纯白字色。


def _is_dense_candidate(candidate, page_w, page_h):
    """沿用原识字流程的段落判定，大面积正文保留段落换行。"""
    n_lines = len(candidate["lines"])
    _, _, aw, ah = candidate["area"]
    area_ratio = (aw * ah) / (page_w * page_h)
    return n_lines >= DENSE_MIN_LINES or (
        area_ratio > DENSE_AREA_RATIO and n_lines >= DENSE_AREA_MIN_LINES
    )


def _rect_overlap_area(a, b):
    """计算两个轴对齐矩形 `(x0, y0, x1, y1)` 的交集面积。"""
    ix = min(a[2], b[2]) - max(a[0], b[0])
    iy = min(a[3], b[3]) - max(a[1], b[1])
    return ix * iy if ix > 0 and iy > 0 else 0


def _place_tag_rect(box, tag_w, tag_h, img_w, img_h, occupied):
    """优先将短号角标贴在外框外缘并避开正文和已有角标。"""
    x0, y0, x1, y1 = box
    candidates = [
        (x0, y0 - tag_h),  # 左上外缘
        (x1 - tag_w, y0 - tag_h),  # 右上外缘
        (x0, y1),  # 左下外缘
        (x1 - tag_w, y1),  # 右下外缘
        (x0 - tag_w, y0),  # 左侧外缘
        (x1, y0),  # 右侧外缘
        (x0 + 1, y0 + 1),  # 兜底：框内左上
    ]
    best = None
    best_overlap = None
    for cx, cy in candidates:
        rx0 = max(0, min(img_w - tag_w, cx))
        ry0 = max(0, min(img_h - tag_h, cy))
        rect = (rx0, ry0, rx0 + tag_w, ry0 + tag_h)
        overlap = sum(_rect_overlap_area(rect, prev) for prev in occupied)
        if overlap == 0:
            occupied.append(rect)
            return rect
        if best_overlap is None or overlap < best_overlap:
            best = rect
            best_overlap = overlap
    occupied.append(best)
    return best


def _encode_webp(file_path: Path, image):
    """按统一 WebP 质量落盘预览图。"""
    ok, encoded = cv2.imencode(
        ".webp", image, [cv2.IMWRITE_WEBP_QUALITY, ANNOTATE_WEBP_QUALITY]
    )
    if not ok:
        raise ValueError(f"Failed to encode annotated preview: {file_path}")
    file_path.write_bytes(encoded.tobytes())


def build_scan_previews(root: Path, pages, *, load_image):
    """按页序生成整页轻标注 WebP，并落盘 `annotated/index.json`。"""
    annotated_dir = root / "annotated"
    annotated_dir.mkdir(parents=True, exist_ok=True)
    index_pages = []
    annotated_count = 0

    for page in pages:
        page_id = page["pageId"]
        candidates = page["candidates"]
        entry = {
            "pageId": page_id,
            "relativePath": page["relativePath"],
            "annotatedFile": None,
            "regions": [],
        }
        index_pages.append(entry)
        if not candidates:
            continue

        image = load_image(page)
        page_h, page_w = page["height"], page["width"]
        scale = min(1.0, ANNOTATE_MAX_EDGE / max(page_h, page_w))
        canvas = (
            cv2.resize(
                image,
                (max(1, round(page_w * scale)), max(1, round(page_h * scale))),
                interpolation=cv2.INTER_AREA,
            )
            if scale < 1.0
            else image.copy()
        )
        ch, cw = canvas.shape[:2]
        # 边缘角标被裁回画布时也要避开本区及邻区正文。
        occupied = [
            tuple(round(v * scale) for v in layout.box_bounds(line["coreBox"]))
            for candidate in candidates
            for line in candidate["lines"]
        ]

        for num, candidate in enumerate(candidates, 1):
            kind = candidate["kind"]
            color = BUBBLE_COLOR_BGR if kind == "bubble" else UNFRAMED_COLOR_BGR
            ax, ay, aw, ah = candidate["area"]
            x0 = max(0, min(cw - 1, round(ax * scale)))
            y0 = max(0, min(ch - 1, round(ay * scale)))
            x1 = max(x0 + 1, min(cw - 1, round((ax + aw - 1) * scale)))
            y1 = max(y0 + 1, min(ch - 1, round((ay + ah - 1) * scale)))
            cv2.rectangle(canvas, (x0, y0), (x1, y1), color, BOX_THICKNESS, cv2.LINE_AA)

            label = str(num)
            (tw, th), baseline = cv2.getTextSize(
                label, cv2.FONT_HERSHEY_SIMPLEX, TAG_FONT_SCALE, TAG_FONT_THICKNESS
            )
            tag_w = tw + 2 * TAG_PAD_X
            tag_h = th + baseline + 2 * TAG_PAD_Y
            tx0, ty0, tx1, ty1 = _place_tag_rect(
                (x0, y0, x1, y1), tag_w, tag_h, cw, ch, occupied
            )
            cv2.rectangle(canvas, (tx0, ty0), (tx1 - 1, ty1 - 1), color, -1)
            cv2.putText(
                canvas,
                label,
                (tx0 + TAG_PAD_X, ty0 + TAG_PAD_Y + th),
                cv2.FONT_HERSHEY_SIMPLEX,
                TAG_FONT_SCALE,
                LABEL_TEXT_BGR,
                TAG_FONT_THICKNESS,
                cv2.LINE_AA,
            )

            entry["regions"].append(
                {
                    "num": num,
                    "regionId": candidate["regionId"],
                    "kind": kind,
                    "direction": candidate["direction"],
                    "dense": _is_dense_candidate(candidate, page_w, page_h),
                }
            )

        entry["annotatedFile"] = f"annotated/{page_id}.webp"
        _encode_webp(root / entry["annotatedFile"], canvas)
        annotated_count += 1

    (annotated_dir / "index.json").write_text(
        json.dumps({"pages": index_pages}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return {"annotatedPages": annotated_count}
