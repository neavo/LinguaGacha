"""用 LGTextMask 分割笔画，用 LaMa 修复背景。"""

import cv2
import fill
import numpy as np

# LGTextMask 按 OCR 框短边确定上下文和保护范围。半径参数依次为比例、下限和上限。
SEG_EDGE, SEG_STRIDE = 768, 32  # 推理长边上限与步长。
SEG_ROI_EDGE, SEG_ROI_PAD = 832, 48  # 限域概率图推理长边上限与外扩留边像素。
SEG_THRESHOLD = 0.42  # 兼顾低对比文字与柔光边缘的召回率。
SEG_MAX_PAD = 80  # 组窗口需为每个子格预留的最大上下文。
SEG_PAD = (0.8, 48, SEG_MAX_PAD)
SEG_ENVELOPE = (0.6, 20, 44)  # 忽略远离目标框的响应。
SEG_LARGE_SHORT = 48.0  # 短边达到该尺寸时按大字处理。
SEG_DILATE_SMALL, SEG_DILATE_LARGE = 1, 2  # 覆盖抗锯齿过渡带。
BUBBLE_OVERFLOW_RADIUS = 4  # 框外探测半径，只有触及泡外才需要分割。

CONTEXT_RATIO, CONTEXT_MIN = 0.35, 64  # 裁窗留边占目标长边的比例与最小像素数。
REGION_INPAINT_MARGIN = 120  # CG/UI 压图复杂背景局部裁窗的最小留边像素。
EDGE_REFLECT_PAD = 32  # 掩码触及画布边缘时的镜像延拓宽度（像素）。
EDGE_TOUCH_TOLERANCE = 2  # 判定掩码贴近画布边缘的像素阈值。
DEFAULT_FEATHER_SIGMA = 1.35  # 局部修复向内距离羽化的默认过渡系数。
FEATHER_WIDTH_SCALE = 1.5  # 羽化系数换算为内缘过渡像素宽度的倍率。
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
    # 下采样使用 INTER_AREA 后判 > 0，避免 1–2px 细笔画掩码被最近邻抽样漏掉。
    scaled = cv2.resize(mask, (sw, sh), interpolation=cv2.INTER_AREA)
    tensor = np.zeros((1, 4, sh + bottom, sw + right), np.float32)
    tensor[0, :3] = rgb[:, :, ::-1].transpose(2, 0, 1)
    tensor[0, :3] /= 255
    tensor[0, 3, :sh, :sw] = scaled > 0
    return tensor, (sh, sw)


def text_mask(image, boxes, forward, *, bubbles=None):
    """按 OCR 框裁窗分割笔画；跳过推理或无前景响应时返回 `None`。

    传入 `bubbles` 时先按 `BUBBLE_OVERFLOW_RADIUS` 检测字框是否触及泡外，
    未越界直接跳过模型推理；泡外补擦强制使用 `SEG_DILATE_SMALL` 保护邻近线稿。
    """
    h, w = image.shape[:2]
    shorts = [max(1.0, min(cv2.minAreaRect(box)[1])) for box in boxes]
    pad = max(_scale_radius(short, SEG_PAD) for short in shorts)
    points = boxes.reshape(-1, 2)
    x0, y0 = (
        max(0, int(points[:, 0].min()) - pad),
        max(0, int(points[:, 1].min()) - pad),
    )
    x1, y1 = (
        min(w, int(points[:, 0].max()) + 1 + pad),
        min(h, int(points[:, 1].max()) + 1 + pad),
    )
    window = np.s_[y0:y1, x0:x1]
    ch, cw = y1 - y0, x1 - x0
    local = boxes - [x0, y0]

    prompt = np.zeros((ch, cw), np.uint8)
    for box in local:
        cv2.fillPoly(prompt, [box], 255)
    # 纯色气泡先判越界再构造外包络与推理，避免未越界气泡白做大核膨胀和模型前向。
    if bubbles is not None:
        edge = cv2.dilate(prompt, fill.ellipse(BUBBLE_OVERFLOW_RADIUS))
        if not np.any((edge > 0) & ~bubbles[window]):
            return None

    # 按框短边分别生成外包络，避免大小字混排时大框包络误卷入小字邻近线稿。
    envelope = np.zeros((ch, cw), np.uint8)
    for box, short in zip(local, shorts):
        single = np.zeros((ch, cw), np.uint8)
        cv2.fillPoly(single, [box], 255)
        envelope |= cv2.dilate(single, fill.ellipse(_scale_radius(short, SEG_ENVELOPE)))

    tensor, (sh, sw) = _model_input(
        image[window], prompt, SEG_EDGE, SEG_STRIDE, min_side=SEG_STRIDE
    )
    output = forward(tensor)
    mask = (
        cv2.resize(output[0, 0, :sh, :sw], (cw, ch), interpolation=cv2.INTER_LINEAR)
        >= SEG_THRESHOLD
    )
    mask &= envelope > 0
    if not np.any(mask):
        return None
    # 泡外补擦只扩一像素，保护气泡外缘紧邻的线稿。
    large = max(shorts) >= SEG_LARGE_SHORT
    dilate = SEG_DILATE_LARGE if bubbles is None and large else SEG_DILATE_SMALL
    mask = cv2.dilate(mask.astype(np.uint8) * 255, fill.ellipse(dilate)) > 0
    result = np.zeros((h, w), np.uint8)
    result[window] = np.where(mask, envelope, 0)
    return result


class InvalidInpaintOutput(ValueError):
    """模型应答无效时，自动消字可回退到本组填色。"""


def _run_lama_crop(crop, infer_mask, forward, edge):
    """执行单次裁窗 LaMa 推理并还原为与 `crop` 同尺寸的 BGR `uint8` 图像。"""
    tensor, (sh, sw) = _model_input(crop, infer_mask, edge, STRIDE)
    try:
        output = forward(tensor)
    except ValueError as error:
        raise InvalidInpaintOutput("Invalid inpaint response") from error
    if output.shape != (1, 3, *tensor.shape[2:]):
        raise InvalidInpaintOutput("Invalid inpaint output")
    restored = output[0].transpose(1, 2, 0)[:sh, :sw, ::-1]
    restored = cv2.resize(
        restored, (crop.shape[1], crop.shape[0]), interpolation=cv2.INTER_LINEAR
    )
    return (restored * 255).clip(0, 255).round().astype(np.uint8)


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
    restored = _run_lama_crop(crop, infer_mask, forward, INPUT_EDGE)
    return restored[window][target > 0]  # 邻字只参与遮挡，不随本组写回。


def text_mask_prob(image, roi_box, forward, *, edge=SEG_ROI_EDGE, pad=SEG_ROI_PAD):
    """在指定 ROI 内返回 `float32` 像素级文字概率图（0~1），自动夹紧画布边界。"""
    h, w = image.shape[:2]
    rx, ry, rbw, rbh = [int(v) for v in roi_box]
    x, y = max(0, min(w, rx)), max(0, min(h, ry))
    bw, bh = max(0, min(w, rx + rbw) - x), max(0, min(h, ry + rbh) - y)
    if bw <= 0 or bh <= 0:
        return np.zeros((0, 0), np.float32)
    x0, y0 = max(0, x - pad), max(0, y - pad)
    x1, y1 = min(w, x + bw + pad), min(h, y + bh + pad)
    crop = image[y0:y1, x0:x1]
    prompt = np.zeros(crop.shape[:2], np.uint8)
    prompt[y - y0 : y + bh - y0, x - x0 : x + bw - x0] = 255
    tensor, (sh, sw) = _model_input(
        crop, prompt, edge, SEG_STRIDE, min_side=SEG_STRIDE
    )
    output = forward(tensor)
    prob = cv2.resize(
        output[0, 0, :sh, :sw], (x1 - x0, y1 - y0), interpolation=cv2.INTER_LINEAR
    )
    return prob[y - y0 : y + bh - y0, x - x0 : x + bw - x0].astype(np.float32)


def inpaint_region(
    image_bgr,
    mask,
    forward,
    *,
    context_mask=None,
    edge=INPUT_EDGE,
    margin=REGION_INPAINT_MARGIN,
    feather_sigma=DEFAULT_FEATHER_SIGMA,
):
    """局部裁窗、贴边镜像延拓与向内边缘羽化的 LaMa 修补，严格保护掩码外原像素。"""
    h, w = image_bgr.shape[:2]
    mx, my, mw, mh = cv2.boundingRect(mask)
    pad = max(margin, round(max(mw, mh) * CONTEXT_RATIO))
    x0, y0 = max(0, mx - pad), max(0, my - pad)
    x1, y1 = min(w, mx + mw + pad), min(h, my + mh + pad)
    crop = image_bgr[y0:y1, x0:x1]
    local_mask = mask[y0:y1, x0:x1]
    infer = (
        context_mask[y0:y1, x0:x1] | local_mask
        if context_mask is not None
        else local_mask
    )

    # 掩码触及图像边缘时先在触边侧镜像延拓，避免 LaMa 复制源文字残笔。
    pt = EDGE_REFLECT_PAD if my <= EDGE_TOUCH_TOLERANCE else 0
    pb = EDGE_REFLECT_PAD if my + mh >= h - EDGE_TOUCH_TOLERANCE else 0
    pl = EDGE_REFLECT_PAD if mx <= EDGE_TOUCH_TOLERANCE else 0
    pr = EDGE_REFLECT_PAD if mx + mw >= w - EDGE_TOUCH_TOLERANCE else 0
    if pt or pb or pl or pr:
        crop_in = cv2.copyMakeBorder(crop, pt, pb, pl, pr, cv2.BORDER_REFLECT)
        infer_in = cv2.copyMakeBorder(
            infer, pt, pb, pl, pr, cv2.BORDER_CONSTANT, value=0
        )
    else:
        crop_in, infer_in = crop, infer

    restored = _run_lama_crop(crop_in, infer_in, forward, edge)
    if pt or pb or pl or pr:
        restored = restored[
            pt : restored.shape[0] - pb if pb else None,
            pl : restored.shape[1] - pr if pr else None,
        ]

    local_bin = (local_mask > 0).astype(np.uint8)
    if feather_sigma > 0:
        # 仅在掩码内缘做向内距离羽化，绝不越出掩码污染相邻保护区。
        feather_width = max(1.0, float(feather_sigma) * FEATHER_WIDTH_SCALE)
        dist = cv2.distanceTransform(local_bin, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
        alpha = np.where(
            local_bin > 0, np.clip(dist / feather_width, 0.0, 1.0), 0.0
        )[:, :, None]
        blended = np.rint(
            crop.astype(np.float32) * (1.0 - alpha)
            + restored.astype(np.float32) * alpha
        ).astype(np.uint8)
    else:
        blended = np.where(local_bin[:, :, None] > 0, restored, crop)

    result = image_bgr.copy()
    result[y0:y1, x0:x1] = blended
    return result
