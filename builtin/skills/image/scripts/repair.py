"""用 LGTextMask 分割三通道笔画概率图并提取区域方向倾角，用 LaMa 修复背景。"""

import math
from dataclasses import dataclass

import cv2
import fill
import layout
import numpy as np

# LGTextMask 按像素面积预算缩放，避免长竖排被过度压缩糊掉 1–2px 细描边。
SEG_MAX_PIXELS = 768 * 768  # 单窗最大推理像素预算，兼顾长竖排原尺度锐度与纯 CPU 耗时。
SEG_MAX_EDGE, SEG_STRIDE = 1280, 32  # 单边缩放上限与步长对齐值。
SEG_THRESHOLD = 0.42  # 兼顾低对比文字与柔光边缘的召回率。
SEG_PAD = (0.25, 36, 80)  # 按提示区短边计算上下文留边比例与像素上下限。
SEG_ENVELOPE = (0.15, 16, 36)  # 裁掉远离提示区的偶发响应。
SEG_LARGE_CHAR_PX = 48.0  # 原图字芯尺寸达到该像素时按大字外扩消字掩码。
# 张量内字芯超过该尺度时超出方向头感受野，需缩回标准训练字号重取方向。
SEG_ORIENT_MAX_CHAR_PX = 34.0
SEG_ORIENT_TARGET_CHAR_PX = 20.0  # 重取方向头时对齐训练分布的目标字芯像素尺寸。
SEG_DILATE_SMALL, SEG_DILATE_LARGE = 1, 2  # 覆盖抗锯齿过渡带。
SEG_MAX_HOLE_AREA = 512  # 闭合厚描边大字内部封闭小针孔的面积上限（像素）。

CONTEXT_RATIO, CONTEXT_MIN = 0.35, 64  # 裁窗留边占目标长边的比例与最小像素数。
INPUT_EDGE = 768  # 限制 LaMa 裁窗长边，兼顾大块网点清晰度与 CPU 耗时。
STRIDE = 64  # 避免大质数因子拖慢二维 FFT。


@dataclass(frozen=True, slots=True)
class TextMask:
    """LGTextMask 的紧凑裁窗输出：消字掩码、原尺度字芯/描边概率图与区域方向倾角。"""

    window: tuple[slice, slice]  # 在输入图像坐标系下的精确夹紧裁窗切片。
    prompt: np.ndarray  # 裁窗内原始提示区，限制版式测量范围。
    erase: np.ndarray  # uint8 (h, w)，0/255 局部消字笔画掩码。
    core: np.ndarray  # float32 (h, w)，[0, 1] 局部纯净字芯概率图。
    stroke: np.ndarray  # float32 (h, w)，[0, 1] 局部实色主描边概率图。
    is_vertical: float  # [0, 1] 提示区文本为竖排的概率。
    angle: float  # 顺时针倾斜角度（度），未施加死区截断。


def _scale_radius(size, spec):
    """按 `(比例, 下限, 上限)` 将尺寸换算为夹紧后的整数像素半径。"""
    ratio, low, high = spec
    return min(high, max(low, round(size * ratio)))


def _model_input(image, mask, edge, stride, *, max_pixels=None):
    """两种模型共用 RGB 与二值掩码输入，保持等比原锐度并在右/底补齐步长。"""
    h, w = mask.shape
    scale = min(1.0, edge / max(h, w))  # 受单边上限约束的缩放比例。
    if max_pixels is not None:
        scale = min(
            scale, math.sqrt(max_pixels / max(1, h * w))
        )  # 叠加像素面积预算上限。
    sh, sw = max(1, round(h * scale)), max(1, round(w * scale))
    # 右侧和底侧补齐步长。图像镜像延拓，提示掩码补零，避免生成额外目标或拉伸窄框。
    bottom, right = -sh % stride, -sw % stride
    if (sh, sw) == (h, w):
        resized, scaled = image, mask  # 原尺度推理跳过无意义缩放拷贝。
    else:
        resized = cv2.resize(image, (sw, sh), interpolation=cv2.INTER_AREA)
        scaled = cv2.resize(mask, (sw, sh), interpolation=cv2.INTER_AREA)
    rgb = cv2.copyMakeBorder(resized, 0, bottom, 0, right, cv2.BORDER_REFLECT)
    # 直接生成通道所需的连续 NCHW 数据，避免拼接后再复制整张量。
    tensor = np.zeros((1, 4, sh + bottom, sw + right), np.float32)
    tensor[0, :3] = rgb[:, :, ::-1].transpose(2, 0, 1)
    tensor[0, :3] /= 255
    tensor[0, 3, :sh, :sw] = scaled > 0
    return tensor, (sh, sw)


def _char_size(core_prob):
    """在字芯概率图上估算有效连通域主尺度（像素）。"""
    _, _, stats, _ = cv2.connectedComponentsWithStats(
        (core_prob >= fill.CORE_MAIN_PROB).astype(np.uint8)
    )
    return layout.glyph_size(stats[1:])


def text_mask(image, prompt, origin, forward, *, large_dilate=True, read_orient=True):
    """在局部裁窗内按二值 `prompt`（局部原点 `origin`）分割三通道笔画并提取方向与倾角。

    - 气泡传 `large_dilate=False` 固定 1px 外扩以保护邻近线稿；无框按大字阈值选 1/2px。
    - 手工已知方向区域传 `read_orient=False` 跳过超大字方向归一化重采样。
    """
    height, width = image.shape[:2]
    ox, oy = origin
    rx, ry, rw, rh = cv2.boundingRect(prompt)
    if not rw or not rh:
        raise ValueError("Empty text mask prompt")

    gx, gy = ox + rx, oy + ry  # 提示区外接框在输入图像中的左上角。
    short = min(rw, rh)  # 提示区短边，驱动留边与包络半径缩放。
    pad = _scale_radius(short, SEG_PAD)  # 裁窗四周上下文留边像素。
    left, top = max(0, gx - pad), max(0, gy - pad)
    right, bottom = min(width, gx + rw + pad), min(height, gy + rh + pad)
    window = np.s_[top:bottom, left:right]  # 精确夹紧到输入图边界的紧凑裁窗。
    crop = image[window]
    local_prompt = np.zeros(crop.shape[:2], np.uint8)  # 裁窗坐标系下的二值提示区。
    local_prompt[gy - top : gy - top + rh, gx - left : gx - left + rw] = prompt[
        ry : ry + rh, rx : rx + rw
    ]

    tensor, (sh, sw) = _model_input(
        crop,
        local_prompt,
        SEG_MAX_EDGE,
        SEG_STRIDE,
        max_pixels=SEG_MAX_PIXELS,
    )
    mask_out, orient_out = forward(tensor)
    # 去除步长补边后的三通道概率图 [erase, core, stroke]。
    channels = mask_out[0, :, :sh, :sw]

    # 张量尺度一次测字芯尺寸，同时服务巨字方向归一化与大字外扩判定。
    scaled_char = _char_size(channels[1]) if (large_dilate or read_orient) else None
    if read_orient and scaled_char is not None and scaled_char > SEG_ORIENT_MAX_CHAR_PX:
        # 4K/高清大字超出方向头感受野时，按标准字号重采样取 orient，保留原尺度分割锐度。
        orient_edge = max(
            1, round(max(sh, sw) * (SEG_ORIENT_TARGET_CHAR_PX / scaled_char))
        )
        orient_tensor, _ = _model_input(crop, local_prompt, orient_edge, SEG_STRIDE)
        _, orient_out = forward(orient_tensor)

    if (sh, sw) != local_prompt.shape:
        size = local_prompt.shape[::-1]
        erase_prob, core_prob, stroke_prob = (
            cv2.resize(channel, size, interpolation=cv2.INTER_LINEAR)
            for channel in channels
        )
        # 按等比缩放系数将张量字芯尺寸换算回原图尺度。
        orig_char = (
            None
            if scaled_char is None
            else scaled_char * (max(local_prompt.shape) / max(sh, sw))
        )
    else:
        erase_prob, core_prob, stroke_prob = channels
        orig_char = scaled_char

    radius = (
        SEG_DILATE_LARGE
        if large_dilate and orig_char is not None and orig_char >= SEG_LARGE_CHAR_PX
        else SEG_DILATE_SMALL
    )  # 消字掩码抗锯齿外扩半径（像素）。
    mask = cv2.dilate(
        (erase_prob >= SEG_THRESHOLD).astype(np.uint8) * 255, fill.ellipse(radius)
    )
    mask = fill.close_small_holes(mask, SEG_MAX_HOLE_AREA)
    envelope = fill.dilate_circle(local_prompt, _scale_radius(short, SEG_ENVELOPE))
    inside = envelope > 0  # 裁掉远离提示区的偶发响应；字芯与描边保持原概率图不膨胀。

    is_vertical = float(orient_out[0, 0])  # 提示区竖排概率 [0, 1]。
    sin_t, cos_t = float(orient_out[0, 1]), float(orient_out[0, 2])
    angle = math.degrees(math.atan2(sin_t, cos_t))  # 顺时针倾角（度），与绘字端同号。

    return TextMask(
        window=window,
        prompt=local_prompt,
        erase=mask & envelope,
        core=np.where(inside, core_prob, 0.0),
        stroke=np.where(inside, stroke_prob, 0.0),
        is_vertical=is_vertical,
        angle=angle,
    )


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
