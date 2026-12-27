"""用 LGTextMask 分割笔画，用 LaMa 修复背景。"""

import cv2
import fill
import layout
import numpy as np

# LGTextMask 按 OCR 框短边确定上下文和保护范围。半径参数依次为比例、下限和上限。
SEG_EDGE, SEG_STRIDE = 768, 32  # 推理长边上限与步长。
SEG_THRESHOLD = 0.42  # 兼顾低对比文字与柔光边缘的召回率。
SEG_MAX_PAD = 80  # 组窗口需为每个子格预留的最大上下文。
SEG_PAD = (0.8, 48, SEG_MAX_PAD)
SEG_ENVELOPE = (0.6, 20, 44)  # 忽略远离目标框的响应。
SEG_LARGE_SHORT = 48.0  # 短边达到该尺寸时按大字处理。
SEG_DILATE_SMALL, SEG_DILATE_LARGE = 1, 2  # 覆盖抗锯齿过渡带。
BUBBLE_OVERFLOW_RADIUS = 4  # 框外探测半径，只有触及泡外才需要分割。

CONTEXT_RATIO, CONTEXT_MIN = 0.35, 64  # 裁窗留边占目标长边的比例与最小像素数。
INPUT_EDGE = 768  # 限制 LaMa 裁窗长边，兼顾大块网点清晰度与 CPU 耗时。
STRIDE = 64  # 避免大质数因子拖慢二维 FFT。


def _scale_radius(size, spec):
    """按 `(比例, 下限, 上限)` 将尺寸换算为夹紧后的整数像素半径。"""
    ratio, low, high = spec
    return min(high, max(low, round(size * ratio)))


def _model_input(image, mask, edge, stride, *, min_side=1):
    """两种模型共用 RGB 与二值掩码输入，返回补边后的张量和有效尺寸。"""
    h, w = mask.shape
    scale = min(1.0, edge / max(h, w))
    sh, sw = max(min_side, round(h * scale)), max(min_side, round(w * scale))
    # 右侧和底侧补齐步长。图像镜像延拓，提示掩码补零，避免生成额外目标。
    bottom, right = -sh % stride, -sw % stride
    resized = cv2.resize(image, (sw, sh), interpolation=cv2.INTER_AREA)
    rgb = cv2.copyMakeBorder(resized, 0, bottom, 0, right, cv2.BORDER_REFLECT)
    scaled = cv2.resize(mask, (sw, sh), interpolation=cv2.INTER_AREA)
    # 直接生成通道所需的连续 NCHW 数据，避免拼接后再复制整张量。
    tensor = np.zeros((1, 4, sh + bottom, sw + right), np.float32)
    tensor[0, :3] = rgb[:, :, ::-1].transpose(2, 0, 1)
    tensor[0, :3] /= 255
    tensor[0, 3, :sh, :sw] = scaled > 0
    return tensor, (sh, sw)


def _complete_dash_mask(crop, mask, gaps, dilate_radius):
    """复用 `layout.vertical_dash_diff` 在同列桥接间隙中轴补齐细长竖破折号笔画，防消字残留灰线。"""
    for gx0, gy0, gx1, gy1, col_w in gaps:
        sampled = layout.vertical_dash_diff(crop, gx0, gy0, gx1, gy1, col_w, pad_y=2)
        if sampled is None:
            continue
        y0, y1, xc0, xc1, diff, _, _ = sampled
        dash = (diff >= layout.DASH_BRIDGE_MIN_DIFF).astype(np.uint8)  # 中轴显著偏离两侧底色的细笔画掩码。
        if np.any(dash):
            dash = cv2.dilate(dash, fill.ellipse(dilate_radius))
            mask[y0:y1, xc0:xc1] = np.maximum(mask[y0:y1, xc0:xc1], dash)


def text_mask(image, boxes, forward, *, bubbles=None):
    """按 OCR 框裁窗分割笔画。传入 `bubbles` 时跳过不会越界的字框，调用方负责裁掉泡内部分。"""
    short = max(min(cv2.minAreaRect(box)[1]) for box in boxes)
    pad = _scale_radius(short, SEG_PAD)
    x, y, w, h = cv2.boundingRect(boxes.reshape(-1, 2))
    left, top = max(0, x - pad), max(0, y - pad)
    window = np.s_[top : y + h + pad, left : x + w + pad]
    crop = image[window]
    local_boxes = [box - np.array([left, top], np.int32) for box in boxes]  # 裁窗坐标系下的 OCR 框顶点。
    prompt = np.zeros(crop.shape[:2], np.uint8)
    for box in local_boxes:
        cv2.fillConvexPoly(prompt, box, 255)
    gaps = (
        layout.same_col_vertical_gaps(
            [
                (bx, by, bx + bw, by + bh)
                for bx, by, bw, bh in (cv2.boundingRect(box) for box in local_boxes)
            ]
        )
        if bubbles is None and len(local_boxes) > 1
        else []
    )  # 无框竖排同列桥接间隙，供提示掩码连通与中轴补码。
    for gx0, gy0, gx1, gy1, _ in gaps:
        cv2.rectangle(prompt, (gx0, gy0), (gx1, gy1), 255, -1)
    if bubbles is not None:
        edge = cv2.dilate(prompt, fill.ellipse(BUBBLE_OVERFLOW_RADIUS))
        if not np.any((edge > 0) & ~bubbles[window]):
            return None

    tensor, (sh, sw) = _model_input(
        crop, prompt, SEG_EDGE, SEG_STRIDE, min_side=SEG_STRIDE
    )
    output = forward(tensor)
    # 去掉补边并恢复原图尺度，再按字号膨胀。泡外补擦只扩一像素，保护邻近线稿。
    prob = cv2.resize(
        output[0, 0, :sh, :sw], prompt.shape[::-1], interpolation=cv2.INTER_LINEAR
    )
    radius = (
        SEG_DILATE_LARGE
        if bubbles is None and short >= SEG_LARGE_SHORT
        else SEG_DILATE_SMALL
    )
    mask = cv2.dilate((prob >= SEG_THRESHOLD).astype(np.uint8), fill.ellipse(radius))
    if gaps:
        _complete_dash_mask(crop, mask, gaps, radius)
    envelope = cv2.dilate(prompt, fill.ellipse(_scale_radius(short, SEG_ENVELOPE)))
    result = np.zeros(image.shape[:2], np.uint8)
    result[window] = np.where(mask, envelope, 0)
    return result


class InvalidInpaintOutput(ValueError):
    """模型应答无效时，自动消字可回退到本组填色。"""


def inpaint(image, mask, origin, forward, *, context_mask=None):
    """从整页原图裁取 LaMa 上下文，按局部掩码的非零像素顺序返回修复结果。"""
    left, top = origin
    mx, my, w, h = cv2.boundingRect(mask)
    target = mask[my : my + h, mx : mx + w]  # 裁窗始终包含目标外接框，未必包含整组。
    x, y = left + mx, top + my  # 目标在原图中的左上角。
    margin = max(CONTEXT_MIN, round(max(w, h) * CONTEXT_RATIO))
    x0, y0 = max(0, x - margin), max(0, y - margin)
    x1, y1 = min(image.shape[1], x + w + margin), min(image.shape[0], y + h + margin)
    crop = image[y0:y1, x0:x1]
    ch, cw = crop.shape[:2]
    dx, dy = x - x0, y - y0  # 目标在裁窗中的左上角。
    window = np.s_[dy : dy + h, dx : dx + w]
    if context_mask is None:  # 手工编辑只遮挡指定笔画。
        infer_mask = np.zeros((ch, cw), np.uint8)
        infer_mask[window] = target
    else:
        infer_mask = context_mask[y0:y1, x0:x1]  # 自动消字已汇总整页遮挡。
    tensor, (sh, sw) = _model_input(crop, infer_mask, INPUT_EDGE, STRIDE)
    try:
        output = forward(tensor)
    except ValueError as error:
        raise InvalidInpaintOutput("Invalid inpaint response") from error
    if output.shape != (1, 3, *tensor.shape[2:]):
        raise InvalidInpaintOutput("Invalid inpaint output")
    restored = output[0].transpose(1, 2, 0)[:sh, :sw, ::-1]
    restored = cv2.resize(restored, (cw, ch), interpolation=cv2.INTER_LINEAR)
    pixels = restored[window][target > 0]  # 邻字只参与遮挡，不随本组写回。
    return (pixels * 255).clip(0, 255).round().astype(np.uint8)
