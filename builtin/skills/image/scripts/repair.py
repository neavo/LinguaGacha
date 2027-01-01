"""用 LGTextMask 分割三通道笔画概率图并提取区域方向倾角，用 LGInpaint 修复背景。"""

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
SEG_ENVELOPE = (
    0.15,
    16,
    36,
)  # 裁掉远离提示区的偶发响应（实测可拦截细长区数百像素噪点）。
SEG_ORIENT_MAX_CHAR_PX = (
    34.0  # 字芯超过该尺度时超出方向头感受野，缩回标准字号重取方向。
)
SEG_ORIENT_TARGET_CHAR_PX = 20.0  # 重取方向头时对齐训练分布的目标字芯像素尺寸。
SEG_MAX_HOLE_AREA = 512  # 闭合厚描边大字内部封闭小针孔的面积上限（像素）。

# LGInpaint 按像素面积预算与紧凑短边留边裁窗，使绝大多数区域保持 1:1 原尺度推理。
INPAINT_MAX_PIXELS = 768 * 768  # 单窗最大推理像素预算，兼顾网点清晰度与纯 CPU 耗时。
INPAINT_MAX_EDGE, INPAINT_STRIDE = 1280, 64  # 单边缩放上限与动态 64 步长对齐值。
INPAINT_PAD = (0.5, 64, 128)  # 按目标短边计算上下文留边比例与像素上下限。
INPAINT_ENVELOPE_RADIUS = 12  # 图内 3× MaxPool2d(k=9) 方形 L∞ 安全包络半径（像素）。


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
    scale = min(1.0, edge / max(h, w))  # 单边上限缩放比。
    if max_pixels is not None:
        scale = min(scale, math.sqrt(max_pixels / max(1, h * w)))  # 叠加面积预算上限。
    sh, sw = max(1, round(h * scale)), max(1, round(w * scale))
    # 右侧和底侧补齐步长。图像镜像延拓，提示掩码补零，避免生成额外目标或拉伸窄框。
    bottom, right = -sh % stride, -sw % stride
    if (sh, sw) == (h, w):
        resized, scaled = image, mask  # 原尺度推理跳过无意义缩放拷贝。
    else:
        resized = cv2.resize(image, (sw, sh), interpolation=cv2.INTER_AREA)
        scaled = cv2.resize(mask, (sw, sh), interpolation=cv2.INTER_AREA)
    border = cv2.BORDER_REFLECT_101 if min(sh, sw) > 1 else cv2.BORDER_REFLECT
    rgb = cv2.copyMakeBorder(resized, 0, bottom, 0, right, border)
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


def text_mask(image, prompt, origin, runtime, *, read_orient=True):
    """在局部裁窗内按二值 `prompt`（局部原点 `origin`）分割无偏消字掩码、字芯/描边概率图与方向倾角。

    - 输出零膨胀无偏消字掩码（仅闭合厚描边内部小针孔），由下游按填色或修复职责各自决定是否外扩；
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
    mask_out, orient_out = runtime.submit("text_mask", tensor).result()
    channels = mask_out[
        0, :, :sh, :sw
    ]  # 去除步长补边后的三通道概率图 [erase, core, stroke]。

    if read_orient:
        # 4K/高清大字超出方向头感受野时，按标准字号重采样取 orient，同时保留原尺度分割锐度。
        scaled_char = _char_size(channels[1])
        if scaled_char is not None and scaled_char > SEG_ORIENT_MAX_CHAR_PX:
            orient_edge = max(
                1, round(max(sh, sw) * (SEG_ORIENT_TARGET_CHAR_PX / scaled_char))
            )
            orient_tensor, _ = _model_input(crop, local_prompt, orient_edge, SEG_STRIDE)
            _, orient_out = runtime.submit("text_mask", orient_tensor).result()

    if (sh, sw) != local_prompt.shape:
        size = local_prompt.shape[::-1]
        erase_prob, core_prob, stroke_prob = (
            cv2.resize(channel, size, interpolation=cv2.INTER_LINEAR)
            for channel in channels
        )
    else:
        erase_prob, core_prob, stroke_prob = channels

    # 消字掩码不预膨胀，避免送入 LGInpaint 时在复杂背景上刻出等高线伪影或侵蚀紧邻 UI 线条。
    mask = fill.close_small_holes(
        (erase_prob >= SEG_THRESHOLD).astype(np.uint8) * 255, SEG_MAX_HOLE_AREA
    )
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
    """模型应答无效时抛出，由调用方保留原图或执行回退。"""


def _inpaint_bgr(image, mask, origin, runtime, *, write_mask=None, context_mask=None):
    """从整页推理视图裁取动态 64 步长上下文并执行 LGInpaint，返回局部 `(repaired_bgr, written_mask)`。

    - 在本区 `mask` 外按原图等效 12px 方形安全包络释放辉光/阴影清理能力，并与 `write_mask` 取交集护住邻区；
    - 1:1 原尺度直接量化写回，仅在超大区下采样时对 1..12px 环形带叠加残差以保住高频网点与线稿。
    """
    win_h, win_w = mask.shape
    left, top = origin
    mx, my, w, h = cv2.boundingRect(mask)
    if not w or not h:
        raise ValueError("Empty inpaint mask")
    x, y = left + mx, top + my  # 目标外接框在整页中的左上角。
    margin = _scale_radius(min(w, h), INPAINT_PAD)
    x0, y0 = max(0, x - margin), max(0, y - margin)
    x1, y1 = min(image.shape[1], x + w + margin), min(image.shape[0], y + h + margin)
    crop = image[y0:y1, x0:x1]
    ch, cw = crop.shape[:2]
    if context_mask is None:  # 手工编辑只遮挡指定笔画。
        infer_mask = np.zeros((ch, cw), np.uint8)
        infer_mask[y - y0 : y - y0 + h, x - x0 : x - x0 + w] = mask[
            my : my + h, mx : mx + w
        ]
    else:
        infer_mask = context_mask[y0:y1, x0:x1]  # 自动消字已汇总整页遮挡。

    tensor, (sh, sw) = _model_input(
        crop,
        infer_mask,
        INPAINT_MAX_EDGE,
        INPAINT_STRIDE,
        max_pixels=INPAINT_MAX_PIXELS,
    )
    try:
        output = runtime.submit("inpaint", tensor).result()
    except ValueError as error:
        raise InvalidInpaintOutput("Invalid inpaint response") from error

    # 在裁窗与目标窗口交集内按原图等效 12px 方形包络扩张本区 `mask`，不带入邻字擦除结果。
    native = (sh, sw) == (ch, cw)  # 是否命中 1:1 原尺度推理。
    env_r = (
        INPAINT_ENVELOPE_RADIUS
        if native
        else math.ceil(INPAINT_ENVELOPE_RADIUS / min(sh / ch, sw / cw))
    )
    env_kernel = cv2.getStructuringElement(
        cv2.MORPH_RECT, (2 * env_r + 1, 2 * env_r + 1)
    )
    iy0, iy1 = max(top, y0), min(top + win_h, y1)
    ix0, ix1 = max(left, x0), min(left + win_w, x1)
    win_slice = np.s_[iy0 - top : iy1 - top, ix0 - left : ix1 - left]
    crop_slice = np.s_[iy0 - y0 : iy1 - y0, ix0 - x0 : ix1 - x0]
    sub_mask = mask[win_slice]
    envelope = cv2.dilate(sub_mask, env_kernel) > 0
    sub_written = (
        envelope if write_mask is None else (envelope & (write_mask[win_slice] > 0))
    )

    repaired = image[top : top + win_h, left : left + win_w].copy()
    written_mask = np.zeros((win_h, win_w), np.uint8)
    if not sub_written.any():
        return repaired, written_mask

    out_bgr = output[0].transpose(1, 2, 0)[:sh, :sw, ::-1]
    if native:
        pred = out_bgr[crop_slice][sub_written]
    else:
        # 下采样时：掩码本体直取插值彻底去字，1..12px 环形带叠加低频残差保住原尺度网点与线稿。
        direct = cv2.resize(out_bgr, (cw, ch), interpolation=cv2.INTER_LINEAR)
        low_bgr = tensor[0, :3, :sh, :sw].transpose(1, 2, 0)[:, :, ::-1]
        delta = cv2.resize(out_bgr - low_bgr, (cw, ch), interpolation=cv2.INTER_LINEAR)
        ring_base = crop[crop_slice].astype(np.float32) / 255.0 + delta[crop_slice]
        pred = np.where(sub_mask[:, :, None] > 0, direct[crop_slice], ring_base)[
            sub_written
        ]
    repaired[win_slice][sub_written] = np.clip(pred * 255.0 + 0.5, 0, 255).astype(
        np.uint8
    )
    written_mask[win_slice][sub_written] = 255
    return repaired, written_mask


def inpaint_region(
    image,
    inference,
    origin,
    mask,
    bg,
    runtime,
    *,
    write_mask=None,
    context_mask=None,
    matte_bg,
):
    """用整页推理视图执行 LGInpaint，守住 4 通道透明边界并反解直通 RGB，返回局部 `(repaired, written_mask)`。"""
    bounds = None if write_mask is None else (write_mask > 0)
    if image.shape[2] == 4:
        # 实底 4 通道图保护半透明抗锯齿边，半透明面板严禁向全透明背景写脏像素。
        alpha_ok = (
            image[:, :, 3] == 255
            if bg.opaque_only
            else image[:, :, 3] > fill.TRANSPARENT_ALPHA_MAX
        )
        bounds = alpha_ok if bounds is None else (bounds & alpha_ok)

    pred_bgr, written_mask = _inpaint_bgr(
        inference,
        mask,
        origin,
        runtime,
        write_mask=bounds,
        context_mask=context_mask,
    )
    if image.shape[2] == 3:
        return pred_bgr, written_mask

    left, top = origin
    win_h, win_w = mask.shape
    orig_matte = inference[top : top + win_h, left : left + win_w]
    # 笔画本体固定恢复背景代表 alpha；1..12px 环形带仅在模型实际擦除残边时改写，护住未动到的圆角透明渐变。
    apply_mask = (written_mask > 0) & (
        (mask > 0) | np.any(pred_bgr != orig_matte, axis=2)
    )
    repaired = image.copy()
    if not apply_mask.any():
        return repaired, np.zeros(mask.shape, np.uint8)

    pixels = pred_bgr[apply_mask]
    alpha = int(bg.target[3])
    if 0 < alpha < 255:
        # 推理图已预合到反差灰衬底 `matte_bg`，此处按目标 alpha 反解回直通 RGB。
        pixels = (
            ((pixels.astype(np.float32) * 255.0 - matte_bg * (255 - alpha)) / alpha)
            .clip(0, 255)
            .round()
            .astype(np.uint8)
        )
    repaired[apply_mask, :3] = pixels
    repaired[apply_mask, 3] = alpha
    return repaired, apply_mask.astype(np.uint8) * 255
