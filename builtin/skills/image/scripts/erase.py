"""CG 漫画与游戏 UI 的分级确定性优先去字引擎（L0 直通 → L1 安全跨帧复用 → L2 确定性重建 → L3 限域 LaMa）。"""

import hashlib
import shutil
from pathlib import Path

import codec
import cv2
import fill
import numpy as np
import repair

VALID_STRATEGIES = frozenset(
    ("auto", "donor", "alpha_inpaint", "transparent", "solid", "gradient", "cv_inpaint", "lama")
)  # 区域允许声明的去字策略集合。

# 竖排列尾标点追踪参数。
TAIL_DEFAULT_EXTEND = 36  # 竖排底缘向下探测列尾标点的默认最大像素跨度。
TAIL_CENTER_INSET_DIV = 5  # 列宽两侧各内缩 1/5，仅在列中心带采样避免误触相邻边框。
TAIL_PROB_THRESHOLD = 0.32  # 列尾延伸带命中文字概率图的最低响应门槛。
TAIL_GRAD_MIN_ENERGY = 18.0  # 无概率图时判定列尾笔画梯度的绝对下限。
TAIL_GRAD_BASELINE_RATIO = 2.2  # 列尾梯度相对局部底噪分位数的最小倍率。
TAIL_MAX_GAP = 6  # 连续无笔画响应达到该像素行数即终止向下延伸。
TAIL_PAD_BOTTOM = 2  # 命中列尾标点后在最末响应行下方附加的抗锯齿余量（像素）。

# L1 安全跨帧 Donor 复用参数。
DONOR_DOWNSCALE, DONOR_MIN_SIDE = 4, 32  # 一致性校验图的降采样倍率与最短边像素下限。
DONOR_VALID_RATIO = 0.85  # 降采样网格内非文字有效背景占比门槛。
DONOR_SCALES = (13, 27, 47)  # 多尺度均值滤波核尺寸，同时约束局部细节与大块结构一致。
DONOR_MIN_WEIGHT = 0.25  # 滤波窗口内有效背景像素的最低权重占比。
DONOR_INVALID_ERR = 999.0  # 有效背景不足时的哨兵误差值。
DONOR_DEFAULT_MAX_ERR = 5.25  # 判定跨帧背景一致的最大平均绝对通道误差。
DONOR_RING_RADIUS, DONOR_RING_MIN_PIXELS = 3, 24  # 贴回前原分辨率掩码外环复核半径与最少样本数。
DONOR_RING_ERR_FACTOR = 1.4  # 原分辨率掩码外环允许相对基准误差的放宽倍率。
LUMA_MIN_BG_PIXELS, LUMA_SAMPLE_STEP = 200, 16  # 压暗页线性亮度拟合所需最少背景像素与抽样步长。
LUMA_MIN_VAR = 4.0  # 启用单通道线性亮度反演的最小方差门槛。
LUMA_GAIN_MIN, LUMA_GAIN_MAX = 0.15, 3.0  # 线性亮度增益系数的安全夹紧区间。

# L2/L3 掩码精炼、背景分析与缓存参数。
DEFAULT_MASK_THRESHOLD = 0.36  # CG/UI 限域笔画分割概率二值化默认门槛。
DEFAULT_MASK_DILATE = 2  # 笔画分割掩码默认外扩像素半径，用于覆盖抗锯齿边缘。
ANALYZE_RING_RADIUS = 6  # L2 背景形态判定外环采样半径（像素）。
CACHE_KEY_LEN = 24  # LaMa 局部裁窗缓存文件名的 SHA-256 十六进制前缀长度。
MODEL_FINGERPRINT_EDGE_BYTES = 4096  # 模型权重头尾指纹抽样字节数（O(1) 防升级后脏命中）。


def _boxes_mask(shape, boxes):
    """将 `[x, y, w, h]` 框列表栅格化为整页 `uint8` 二值掩码。"""
    h, w = shape
    mask = np.zeros((h, w), np.uint8)
    for box in boxes or ():
        x, y, bw, bh = [int(v) for v in box]
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(w, x + bw), min(h, y + bh)
        if x1 > x0 and y1 > y0:
            mask[y0:y1, x0:x1] = 255
    return mask


def _build_region_mask(shape, region):
    """将区域规格（`box=[x,y,w,h]` 或 `polygons`）栅格化为整页 `uint8` 二值掩码。"""
    h, w = shape
    mask = np.zeros((h, w), np.uint8)
    if region.get("polygons"):
        for poly in region["polygons"]:
            pts = np.asarray(poly, np.int32)
            if len(pts) >= 3:
                cv2.fillPoly(mask, [pts], 255)
    elif region.get("box"):
        mask = _boxes_mask(shape, [region["box"]])
    return mask


def _subtract_protected(mask, protected_boxes):
    """从擦除掩码中剔除整页保护区（属性数值、固定图标等）。"""
    if not protected_boxes:
        return mask
    cleaned = mask.copy()
    cleaned[_boxes_mask(mask.shape[:2], protected_boxes) > 0] = 0
    return cleaned


def _extend_vertical_tail(
    image_bgr, mask, box, *, prob_map=None, prob_origin_y=0, max_extend=TAIL_DEFAULT_EXTEND
):
    """沿竖排中心带向下追踪列尾标点（破折号、收引号、句号），补齐 OCR 偶发截断。"""
    h, w = image_bgr.shape[:2]
    x, y, bw, bh = [int(v) for v in box]
    inset = bw // TAIL_CENTER_INSET_DIV
    cx0, cx1 = max(0, x + inset), min(w, x + bw - inset)
    bottom = min(h, max(0, y + bh))
    limit = min(h, bottom + max_extend)
    if cx1 <= cx0 or limit <= bottom:
        return mask

    gray = cv2.cvtColor(image_bgr[bottom:limit, cx0:cx1], cv2.COLOR_BGR2GRAY)
    row_energy = np.mean(np.abs(cv2.Laplacian(gray, cv2.CV_32F)), axis=1)
    baseline = float(np.percentile(row_energy, 25)) if row_energy.size else 0.0
    energy_cut = max(TAIL_GRAD_MIN_ENERGY, baseline * TAIL_GRAD_BASELINE_RATIO)
    gap = 0
    last_hit = -1
    for dy in range(limit - bottom):
        hit = False
        if prob_map is not None and prob_map.size:
            py = bottom + dy - prob_origin_y
            if 0 <= py < prob_map.shape[0] and float(prob_map[py].max()) >= TAIL_PROB_THRESHOLD:
                hit = True
        if not hit and row_energy[dy] > energy_cut:
            hit = True
        if hit:
            last_hit = dy
            gap = 0
        else:
            gap += 1
            if gap >= TAIL_MAX_GAP:
                break
    if last_hit < 0:
        return mask
    out = mask.copy()
    out[
        bottom : min(h, bottom + last_hit + TAIL_PAD_BOTTOM), max(0, x) : min(w, x + bw)
    ] = 255
    return out


def _donor_fill(
    target_bgr,
    mask,
    donors,
    *,
    exclude_mask=None,
    max_err=DONOR_DEFAULT_MAX_ERR,
    allow_linear_luma=False,
):
    """L1 安全跨帧复用：联合排除目标与供图文字/变化区，经多尺度与外环一致性校验贴回原画背景。

    `donors` 每项为标准化字典 `{"image": bgr, "exclude_mask": uint8 | None, "allow_mask": uint8 | None}`；
    任何落入供图排除区或未通过一致性校验的像素均留在 `remaining`，交由下层修复。
    """
    h, w = target_bgr.shape[:2]
    sh, sw = max(DONOR_MIN_SIDE, h // DONOR_DOWNSCALE), max(DONOR_MIN_SIDE, w // DONOR_DOWNSCALE)
    tgt_small = cv2.resize(target_bgr, (sw, sh), interpolation=cv2.INTER_AREA).astype(np.float32)
    target_excluded = (exclude_mask | mask) if exclude_mask is not None else mask

    result = target_bgr.copy()
    remaining = mask.copy()

    for entry in donors:
        donor = entry["image"]
        donor_excl = entry["exclude_mask"]
        donor_allow = entry["allow_mask"]
        if donor.shape[:2] != (h, w):
            continue

        # 联合排除目标文字区与供图自身的文字/前景变化区，防止把供图台词或异物搬入目标页。
        combined_excluded = target_excluded if donor_excl is None else (target_excluded | donor_excl)
        valid_small = (
            cv2.resize(
                (combined_excluded == 0).astype(np.float32), (sw, sh), interpolation=cv2.INTER_AREA
            )
            > DONOR_VALID_RATIO
        ).astype(np.float32)

        donor_u8 = donor
        if allow_linear_luma:  # 压暗旁白帧按双帧均无字的有效背景拟合单通道线性亮度变换。
            bg_idx = combined_excluded == 0
            if np.count_nonzero(bg_idx) > LUMA_MIN_BG_PIXELS:
                donor_adj = donor.astype(np.float32)
                sample_t = target_bgr[bg_idx][::LUMA_SAMPLE_STEP].astype(np.float32)
                sample_d = donor[bg_idx][::LUMA_SAMPLE_STEP].astype(np.float32)
                for c in range(3):
                    var = float(np.var(sample_d[:, c]))
                    if var > LUMA_MIN_VAR:
                        cov = float(
                            np.mean(
                                (sample_d[:, c] - sample_d[:, c].mean())
                                * (sample_t[:, c] - sample_t[:, c].mean())
                            )
                        )
                        gain = float(np.clip(cov / var, LUMA_GAIN_MIN, LUMA_GAIN_MAX))
                        bias = float(sample_t[:, c].mean() - gain * sample_d[:, c].mean())
                        donor_adj[:, :, c] = np.clip(donor_adj[:, :, c] * gain + bias, 0, 255)
                donor_u8 = np.rint(donor_adj).astype(np.uint8)

        d_small = cv2.resize(donor_u8, (sw, sh), interpolation=cv2.INTER_AREA).astype(np.float32)
        pixel_err = np.mean(np.abs(tgt_small - d_small), axis=2)

        # 多尺度滑动窗口同时检验局部细节与大块背景结构一致性。
        accept_small = np.ones((sh, sw), dtype=bool)
        any_valid = np.zeros((sh, sw), dtype=bool)
        max_kernel = max(5, (min(sh, sw) // 2) | 1)
        for k in sorted({min(raw_k, max_kernel) | 1 for raw_k in DONOR_SCALES}):
            weight = cv2.boxFilter(valid_small, -1, (k, k), normalize=True)
            has_bg = weight >= DONOR_MIN_WEIGHT
            weighted_err = cv2.boxFilter(pixel_err * valid_small, -1, (k, k), normalize=True)
            avg_err = np.divide(
                weighted_err,
                np.maximum(weight, 1e-4),
                out=np.full_like(weighted_err, DONOR_INVALID_ERR),
                where=has_bg,
            )
            any_valid |= has_bg
            # 小核在宽框中心看不到框外背景时不误杀，交由能覆盖框外的大核裁决；任一有效核超差即拒绝。
            accept_small &= (~has_bg) | (avg_err <= max_err)
        accept_small &= any_valid

        accept_full = (
            cv2.resize(accept_small.astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST) > 0
        )
        if donor_excl is not None:
            accept_full &= donor_excl == 0
        if donor_allow is not None:
            accept_full &= donor_allow > 0

        take = (remaining > 0) & accept_full
        if np.any(take):
            # 复核原分辨率掩码紧邻外环，确保目标与供图在贴回边界严丝合缝。
            ring = (
                cv2.dilate(take.astype(np.uint8) * 255, fill.ellipse(DONOR_RING_RADIUS)) > 0
            ) & (combined_excluded == 0)
            if np.count_nonzero(ring) >= DONOR_RING_MIN_PIXELS:
                ring_err = float(
                    np.mean(
                        np.abs(
                            target_bgr[ring].astype(np.float32)
                            - donor_u8[ring].astype(np.float32)
                        )
                    )
                )
                if ring_err > max_err * DONOR_RING_ERR_FACTOR:
                    continue
            result[take] = donor_u8[take]
            remaining[take] = 0
        if not np.any(remaining):
            break
    return result, remaining


def _model_fingerprint(runtime, kind):
    """计算本地模型权重的轻量 O(1) 指纹（文件大小 + 头尾抽样哈希），防升级模型后脏命中缓存。"""
    if runtime is None or kind not in getattr(runtime, "models", {}):
        return "none"
    model_path = Path(runtime.models[kind])
    if not model_path.is_file():
        return "missing"
    size = model_path.stat().st_size
    digest = hashlib.sha256()
    digest.update(str(size).encode("ascii"))
    with open(model_path, "rb") as handle:
        digest.update(handle.read(MODEL_FINGERPRINT_EDGE_BYTES))
        if size > MODEL_FINGERPRINT_EDGE_BYTES:
            handle.seek(max(0, size - MODEL_FINGERPRINT_EDGE_BYTES))
            digest.update(handle.read(MODEL_FINGERPRINT_EDGE_BYTES))
    return digest.hexdigest()[:12]


def _lama_cache_key(image_bgr, target_mask, context_mask, edge, feather, model_fp="none"):
    """缓存键完整覆盖模型指纹、裁窗像素、整页邻字遮挡与推理参数，杜绝跨帧与跨权重脏命中。"""
    h, w = image_bgr.shape[:2]
    mx, my, mw, mh = cv2.boundingRect(target_mask)
    pad = max(repair.REGION_INPAINT_MARGIN, round(max(mw, mh) * repair.CONTEXT_RATIO))
    x0, y0 = max(0, mx - pad), max(0, my - pad)
    x1, y1 = min(w, mx + mw + pad), min(h, my + mh + pad)
    digest = hashlib.sha256()
    digest.update(f"{model_fp}:{edge}:{feather:.3f}:{mx - x0}:{my - y0}:{mw}:{mh}".encode("ascii"))
    digest.update(image_bgr[y0:y1, x0:x1].tobytes())
    digest.update(target_mask[y0:y1, x0:x1].tobytes())
    if context_mask is not None:
        digest.update(context_mask[y0:y1, x0:x1].tobytes())
    return digest.hexdigest()[:CACHE_KEY_LEN]


def _parse_job_donors(job):
    """标准化 `job.donors`（支持路径字符串或 `{ path, excludeBoxes?, allowBoxes? }` 规则对象）。"""
    specs = []
    for raw in job.get("donors") or ():
        if isinstance(raw, dict):
            specs.append(
                {
                    "path": str(Path(raw["path"]).resolve()),
                    "excludeBoxes": raw.get("excludeBoxes"),
                    "allowBoxes": raw.get("allowBoxes"),
                }
            )
        else:
            specs.append({"path": str(Path(raw).resolve()), "excludeBoxes": None, "allowBoxes": None})
    return specs


def _prepare_page_masks(work, regions, protected, text_mask_forward):
    """计算单页全部区域的精炼待擦掩码（含列尾延伸、笔画分割与保护区剔除）及整页 `page_context`。"""
    h, w = work.shape[:2]
    page_context = np.zeros((h, w), np.uint8)
    region_masks = []
    for reg in regions:
        raw_mask = _build_region_mask((h, w), reg)
        if not np.any(raw_mask):
            region_masks.append((reg, raw_mask))
            continue
        bx, by, bw, bh = cv2.boundingRect(raw_mask)
        extend_y = bool(reg.get("extendY", False))
        max_extend = int(reg.get("maxExtendY", TAIL_DEFAULT_EXTEND)) if extend_y else 0
        use_text_mask = bool(reg.get("useTextMask", False))

        # 合并列体与列尾延伸带，单次调用 LGTextMask 同时服务列尾追踪与笔画精炼。
        ext_y0, ext_y1 = by, min(h, by + bh + max_extend)
        prob_ext = None
        if (use_text_mask or extend_y) and text_mask_forward is not None:
            prob_ext = repair.text_mask_prob(
                work[:, :, :3], [bx, ext_y0, bw, ext_y1 - ext_y0], text_mask_forward
            )
        if extend_y:
            raw_mask = _extend_vertical_tail(
                work[:, :, :3],
                raw_mask,
                [bx, by, bw, bh],
                prob_map=prob_ext,
                prob_origin_y=ext_y0,
                max_extend=max_extend,
            )
        if use_text_mask and prob_ext is not None and prob_ext.size:
            thr = float(reg.get("maskThreshold", DEFAULT_MASK_THRESHOLD))
            dilate = int(reg.get("maskDilate", DEFAULT_MASK_DILATE))
            stroke = cv2.dilate((prob_ext >= thr).astype(np.uint8) * 255, fill.ellipse(dilate))
            refined = np.zeros_like(raw_mask)
            refined[ext_y0 : ext_y0 + stroke.shape[0], bx : bx + stroke.shape[1]] = stroke
            refined &= raw_mask
            if np.any(refined):
                raw_mask = refined

        raw_mask = _subtract_protected(raw_mask, protected)
        page_context |= raw_mask
        region_masks.append((reg, raw_mask))

    protected_mask = _boxes_mask((h, w), protected) if protected else None
    return page_context, protected_mask, region_masks


def _erase_single_page(
    job,
    src_path,
    out_path,
    work,
    page_context,
    protected_mask,
    region_masks,
    *,
    page_context_by_source,
    donor_img_cache,
    inpaint_forward,
    inpaint_fp,
    cache_dir,
):
    """对单页执行 L1 安全供图复用 → L2 确定性重建 → L3 限域 LaMa 修补并写出无损 PNG 底图。"""
    is_bgra = work.shape[2] == 4
    h, w = work.shape[:2]
    donor_bg_exclude = (
        (page_context | protected_mask) if protected_mask is not None else page_context
    )  # 保护区（如变动数值面板）同步排除出背景参考，防止误拒原本一致的供图。

    donor_entries = []
    for spec in _parse_job_donors(job):
        dpath = spec["path"]
        if dpath == str(src_path):
            continue
        if dpath not in donor_img_cache:
            donor_img_cache[dpath] = codec.load_bgra_or_bgr(dpath)[:, :, :3]
        dimg = donor_img_cache[dpath]
        if dimg.shape[:2] != (h, w):
            continue
        # 自动联合同批供图页自身的文字掩码与调用方显式排除框，彻底阻断供图台词互污。
        batch_ctx = page_context_by_source.get(dpath)
        excl = batch_ctx.copy() if (batch_ctx is not None and batch_ctx.shape == (h, w)) else None
        if spec["excludeBoxes"]:
            explicit_excl = _boxes_mask((h, w), spec["excludeBoxes"])
            excl = explicit_excl if excl is None else (excl | explicit_excl)
        allow = _boxes_mask((h, w), spec["allowBoxes"]) if spec["allowBoxes"] else None
        donor_entries.append({"image": dimg, "exclude_mask": excl, "allow_mask": allow})

    tiers_used = set()
    total_pixels = 0

    for reg, rmask in region_masks:
        if not np.any(rmask):
            continue
        total_pixels += int(np.count_nonzero(rmask))
        strategy = reg.get("strategy", "auto")
        rem = rmask.copy()

        # 1) 透明控件 Alpha 通道写字残影检测与 RGB+Alpha 同步修补。
        if is_bgra and strategy in ("auto", "alpha_inpaint"):
            has_alpha_text, bg_alpha = fill.detect_alpha_text(work, rem)
            if has_alpha_text or strategy == "alpha_inpaint":
                work = fill.inpaint_with_alpha(
                    work, rem, lock_alpha=bg_alpha if has_alpha_text else None
                )
                tiers_used.add("L2_alpha_repair")
                continue

        # 2) L1 安全跨帧/跨图无字像素复用。
        if donor_entries and strategy in ("auto", "donor"):
            before = int(np.count_nonzero(rem))
            repaired_rgb, rem = _donor_fill(
                work[:, :, :3],
                rem,
                donor_entries,
                exclude_mask=donor_bg_exclude,
                max_err=float(reg.get("donorMaxErr", DONOR_DEFAULT_MAX_ERR)),
                allow_linear_luma=bool(reg.get("allowLinearLuma", False)),
            )
            if int(np.count_nonzero(rem)) < before:
                work[:, :, :3] = repaired_rgb
                tiers_used.add("L1_donor")
            if strategy == "donor":
                continue

        # 3) L2 确定性背景重建（透明清零 / 纯平内羽化；gradient 与 cv_inpaint 仅显式指定）。
        if np.any(rem):
            if strategy in ("auto", "transparent", "solid"):
                ring = (cv2.dilate(rem, fill.ellipse(ANALYZE_RING_RADIUS)) > 0) & (rem == 0)
                mode, target, _ = fill.analyze_background(work, rem | ring, rem)
                if strategy == "transparent" or (strategy == "auto" and mode == "transparent"):
                    work[rem > 0] = 0
                    rem[:] = 0
                    tiers_used.add("L2_transparent")
                elif strategy == "solid" or (strategy == "auto" and mode == "solid"):
                    work = fill.render_fill(work, rem, target)
                    rem[:] = 0
                    tiers_used.add("L2_solid")
            if np.any(rem) and strategy == "gradient":
                work = fill.fill_linear_gradient(work, rem, axis=reg.get("gradientAxis", "auto"))
                rem[:] = 0
                tiers_used.add("L2_gradient")
            if np.any(rem) and strategy == "cv_inpaint":
                work = fill.inpaint_with_alpha(work, rem)
                rem[:] = 0
                tiers_used.add("L2_cv_inpaint")

        # 4) L3 本地 LGLaMa 局部镜像羽化兜底（显式 lama 无模型报错，auto 无模型回退 OpenCV）。
        if np.any(rem) and strategy in ("auto", "lama"):
            if inpaint_forward is None:
                if strategy == "lama":
                    raise RuntimeError("Strategy 'lama' requires the local inpaint model")
                work = fill.inpaint_with_alpha(work, rem)
                tiers_used.add("L2_cv_fallback")
            else:
                edge = int(reg.get("inpaintEdge", repair.INPUT_EDGE))
                feather = float(reg.get("feather", repair.DEFAULT_FEATHER_SIGMA))
                repaired_rgb = None
                cache_file = None
                mx, my, mw, mh = cv2.boundingRect(rem)
                if cache_dir is not None:
                    key = _lama_cache_key(
                        work[:, :, :3], rem, page_context, edge, feather, model_fp=inpaint_fp
                    )
                    cache_file = cache_dir / f"{key}.npy"
                    if cache_file.exists():
                        cached = np.load(cache_file)
                        if cached.shape == (mh, mw, 3):
                            repaired_rgb = work[:, :, :3].copy()
                            repaired_rgb[my : my + mh, mx : mx + mw] = cached
                if repaired_rgb is None:
                    repaired_rgb = repair.inpaint_region(
                        work[:, :, :3],
                        rem,
                        inpaint_forward,
                        context_mask=page_context,
                        edge=edge,
                        feather_sigma=feather,
                    )
                    if cache_file is not None:
                        np.save(cache_file, repaired_rgb[my : my + mh, mx : mx + mw])
                work[:, :, :3] = repaired_rgb
                tiers_used.add("L3_lama")

    ok, encoded = cv2.imencode(".png", work)
    if not ok:
        raise RuntimeError(f"Failed to encode clean image: {out_path}")
    out_path.write_bytes(encoded.tobytes())
    return {"output": str(out_path), "tiers": sorted(tiers_used), "erasedPixels": total_pixels}


def erase_batch(args, runtime):
    """执行安全去字流水线：含跨帧供图时走两阶段互扣（不常驻全分辨率图像防 OOM），无供图时单遍流式处理。"""
    jobs = args["jobs"]
    cache_dir = Path(args["cacheDir"]) if args.get("cacheDir") else None
    if cache_dir is not None:
        cache_dir.mkdir(parents=True, exist_ok=True)

    text_mask_forward = (
        (lambda tensor: runtime.submit("text_mask", tensor).result())
        if runtime is not None and "text_mask" in runtime.models
        else None
    )
    inpaint_forward = (
        (lambda tensor: runtime.submit("inpaint", tensor).result())
        if runtime is not None and "inpaint" in runtime.models
        else None
    )
    inpaint_fp = _model_fingerprint(runtime, "inpaint")

    for job in jobs:
        for reg in job.get("regions") or ():
            strategy = reg.get("strategy", "auto")
            if strategy not in VALID_STRATEGIES:
                raise ValueError(f"Unsupported erase strategy: {strategy}")

    has_any_donors = any(bool(job.get("donors")) for job in jobs)
    donor_img_cache = {}
    reports = []

    if not has_any_donors:  # 无跨帧供图时单遍流式处理，避免二次读盘。
        for job in jobs:
            src_path = Path(job["source"]).resolve()
            out_path = Path(job["output"])
            out_path.parent.mkdir(parents=True, exist_ok=True)
            regions = job.get("regions") or []
            if not regions:
                shutil.copyfile(src_path, out_path)
                reports.append(
                    {"output": str(out_path), "tiers": ["L0_passthrough"], "erasedPixels": 0}
                )
                continue
            work = codec.load_bgra_or_bgr(src_path)
            page_context, protected_mask, region_masks = _prepare_page_masks(
                work, regions, job.get("protected") or [], text_mask_forward
            )
            reports.append(
                _erase_single_page(
                    job,
                    src_path,
                    out_path,
                    work,
                    page_context,
                    protected_mask,
                    region_masks,
                    page_context_by_source={},
                    donor_img_cache=donor_img_cache,
                    inpaint_forward=inpaint_forward,
                    inpaint_fp=inpaint_fp,
                    cache_dir=cache_dir,
                )
            )
        return {"count": len(reports), "files": reports}

    # 两阶段模式：Pass 1 汇总全批 `page_context`（每页算完即释放整图 `work`，避免大批量 OOM）。
    prepared = []
    page_context_by_source = {}
    for job in jobs:
        src_path = Path(job["source"]).resolve()
        out_path = Path(job["output"])
        out_path.parent.mkdir(parents=True, exist_ok=True)
        regions = job.get("regions") or []
        if not regions:
            prepared.append({"job": job, "src": src_path, "out": out_path, "passthrough": True})
            continue
        work = codec.load_bgra_or_bgr(src_path)
        page_context, protected_mask, region_masks = _prepare_page_masks(
            work, regions, job.get("protected") or [], text_mask_forward
        )
        key = str(src_path)
        page_context_by_source[key] = (
            page_context_by_source[key] | page_context
            if key in page_context_by_source and page_context_by_source[key].shape == page_context.shape
            else page_context
        )
        prepared.append(
            {
                "job": job,
                "src": src_path,
                "out": out_path,
                "passthrough": False,
                "page_context": page_context,
                "protected_mask": protected_mask,
                "region_masks": region_masks,
            }
        )

    # Pass 2：逐页重新加载原图并安全执行 L1–L3 去字，自动扣除同批供图页自身文字区。
    for item in prepared:
        if item["passthrough"]:
            shutil.copyfile(item["src"], item["out"])
            reports.append(
                {"output": str(item["out"]), "tiers": ["L0_passthrough"], "erasedPixels": 0}
            )
            continue
        work = codec.load_bgra_or_bgr(item["src"])
        reports.append(
            _erase_single_page(
                item["job"],
                item["src"],
                item["out"],
                work,
                item["page_context"],
                item["protected_mask"],
                item["region_masks"],
                page_context_by_source=page_context_by_source,
                donor_img_cache=donor_img_cache,
                inpaint_forward=inpaint_forward,
                inpaint_fp=inpaint_fp,
                cache_dir=cache_dir,
            )
        )
    return {"count": len(reports), "files": reports}
