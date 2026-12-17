"""Mask cleanup and per-frame morphology using standard SciPy operations."""
from collections import deque

import numpy as np
import torch


def _smoothing_sigma(frames):
    # Keep the original curve from 3 upwards, with distinct low strengths.
    return (0.0, 0.35, 0.425)[frames] if 0 <= frames < 3 else frames / 6


class XiaozhuguangMaskCleanupRepair:
    CATEGORY = "小珠光/图片"
    RETURN_TYPES = ("MASK",)
    RETURN_NAMES = ("mask",)
    FUNCTION = "execute"
    DESCRIPTION = "视频遮罩：扩展/收缩，修复形状，跨帧平滑，最后可选二值化。填补小孔、去除细碎区域和边缘圆滑分别设为0即可关闭，无输入返回None。"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "erode_dilate": ("INT", {"default": 0, "min": -128, "max": 128,
                                          "tooltip": "独立扩展遮罩：负值收缩、正值扩张；绝对值为每侧像素数。0不处理。"}),
                "tapered_corners": ("BOOLEAN", {"default": False, "tooltip": "扩展/收缩时使用十字核逐像素处理，收尖角；关闭时使用方形核。"}),
                "fill_holes": ("INT", {"default": 0, "min": 0, "max": 128,
                                        "tooltip": "灰度闭运算的像素半径，修补小孔和窄缺口；不是无条件填满所有封闭孔洞。"}),
                "remove_isolated_pixels": ("INT", {"default": 0, "min": 0, "max": 32,
                                                    "tooltip": "逐帧删除像素数不超过此值的独立小块，0 关闭。斜角相接也算相连。先去杂点，再扩展或修复遮罩。"}),
                "smooth": ("INT", {"default": 0, "min": 0, "max": 128,
                                    "tooltip": "平滑黑白遮罩的轮廓，平滑后的边缘仍是纯黑白。数值为平滑半径，0关闭。"}),
                "mask_binarize": ("BOOLEAN", {"default": False, "tooltip": "最后一步将大于 0.3 的遮罩值变为纯白，其余变为纯黑。"}),
            },
            "optional": {
                "mask": ("MASK",),
                "temporal_smooth_radius": ("INT", {"default": 0, "min": 0, "max": 16,
                    "tooltip": "补齐前后都有遮罩的连续漏检帧。数值为允许补齐的最大空档帧数，0关闭。"}),
                "position_smoothing_frames": ("INT", {"default": 0, "min": 0, "max": 240,
                    "tooltip": "平滑视频遮罩的移动轨迹，减少相邻帧之间的位置抖动。数值越大，移动越平缓，快速转向也更容易被抹平。0关闭。"}),
                "scale_smoothing_frames": ("INT", {"default": 0, "min": 0, "max": 240,
                    "tooltip": "平滑遮罩宽高的变化。数值越大，缩放越平缓。0关闭。"}),
                "contour_smoothing_radius": ("INT", {"default": 0, "min": 0, "max": 4,
                    "tooltip": "对齐相邻帧后取遮罩的中值，减少轮廓闪烁。数值为前后各取的帧数，0关闭。"}),
            },
        }

    @staticmethod
    def _repair_cpu(values, erode_dilate, fill_holes, smooth, ndi, check, tapered_corners=False):
        for i, frame in enumerate(values):
            check()
            if erode_dilate and tapered_corners:
                operation = ndi.grey_dilation if erode_dilate > 0 else ndi.grey_erosion
                cross = ndi.generate_binary_structure(2, 1)
                for _ in range(abs(erode_dilate)):
                    check()
                    frame = operation(frame, footprint=cross, mode="nearest")
            elif erode_dilate < 0:
                frame = ndi.grey_erosion(frame, size=2 * abs(erode_dilate) + 1, mode="nearest")
            elif erode_dilate > 0:
                frame = ndi.grey_dilation(frame, size=2 * erode_dilate + 1, mode="nearest")
            if fill_holes:
                frame = ndi.grey_closing(frame, size=2 * fill_holes + 1, mode="nearest")
            if smooth:
                frame = ndi.gaussian_filter((frame > 0.5).astype(np.float32), sigma=max(0.5, smooth / 3), radius=smooth, mode="nearest")
                frame = (frame > 0.5).astype(np.float32)
            values[i] = frame
        return values

    @staticmethod
    def _repair_gpu(values, erode_dilate, fill_holes, smooth, check, tapered_corners=False):
        import torch.nn.functional as F
        device = torch.device("cuda", torch.cuda.current_device())
        free = torch.cuda.mem_get_info(device)[0]
        height, width = values.shape[1:]
        radius = max(abs(erode_dilate), fill_holes, smooth)
        # Bound concurrent padded buffers; do not retain the whole video on GPU.
        frame_bytes = (height + 2 * radius) * (width + 2 * radius) * 4 * 16
        chunk_size = max(1, min(8, int(free * 0.2) // max(1, frame_bytes)))

        def morph(x, radius, dilate, tapered=False):
            if tapered:
                x = x if dilate else -x
                for _ in range(radius):
                    check()
                    horizontal = F.max_pool2d(F.pad(x, (1, 1, 0, 0), mode="replicate"), (1, 3), stride=1)
                    vertical = F.max_pool2d(F.pad(x, (0, 0, 1, 1), mode="replicate"), (3, 1), stride=1)
                    x = torch.maximum(horizontal, vertical)
                return x if dilate else -x
            padded = F.pad(x if dilate else -x, (radius,) * 4, mode="replicate")
            filtered = F.max_pool2d(padded, 2 * radius + 1, stride=1)
            return filtered if dilate else -filtered

        def gaussian(x, radius):
            sigma = max(0.5, radius / 3)
            coords = torch.arange(-radius, radius + 1, device=device, dtype=x.dtype)
            kernel = torch.exp(-coords.square() / (2 * sigma * sigma))
            kernel /= kernel.sum()
            x = F.conv2d(F.pad(x, (radius, radius, 0, 0), mode="replicate"), kernel.view(1, 1, 1, -1))
            return F.conv2d(F.pad(x, (0, 0, radius, radius), mode="replicate"), kernel.view(1, 1, -1, 1))

        with torch.inference_mode():
            for start in range(0, len(values), chunk_size):
                check()
                x = torch.from_numpy(values[start:start + chunk_size]).unsqueeze(1).to(device)
                if erode_dilate:
                    x = morph(x, abs(erode_dilate), erode_dilate > 0, tapered_corners)
                if fill_holes:
                    x = morph(morph(x, fill_holes, True), fill_holes, False)
                if smooth:
                    x = gaussian((x > 0.5).float(), smooth)
                    x = (x > 0.5).float()
                values[start:start + len(x)] = x[:, 0].cpu().numpy()
                del x
        return values

    @staticmethod
    def _smooth_geometry(segment, position_frames, scale_frames, contour_radius, ndi, check):
        centers = []
        sizes = []
        bounds = []
        for frame in segment:
            check()
            weights = np.clip(frame, 0, 1)
            center = []
            size = []
            for axis in (1, 0):
                profile = weights.sum(axis=axis, dtype=np.float64)
                cumulative = np.cumsum(profile)
                # Measure the middle half of the mask mass. Interpolate within
                # pixels so small changes in soft edges do not snap the geometry.
                targets = cumulative[-1] * np.array([0.25, 0.75])
                pixels = np.searchsorted(cumulative, targets)
                before = cumulative[pixels] - profile[pixels]
                lower, upper = pixels - 0.5 + (targets - before) / profile[pixels]
                center.append((lower + upper) / 2)
                size.append(2 * (upper - lower))
            centers.append(center)
            sizes.append(size)
            if contour_radius:
                axes = [np.flatnonzero(frame.any(axis=axis)) for axis in (1, 0)]
                # Include one source pixel around the support for bilinear interpolation.
                bounds.append([(axis[0] - 1, axis[-1] + 1) for axis in axes])
        centers = np.asarray(centers)
        sizes = np.asarray(sizes)
        bounds = np.asarray(bounds)
        target_centers = centers
        if position_frames > 0:
            target_centers = ndi.gaussian_filter1d(
                centers, _smoothing_sigma(position_frames), axis=0, mode="nearest")
        target_sizes = sizes
        if scale_frames > 0:
            target_sizes = np.exp(ndi.gaussian_filter1d(
                np.log(sizes), _smoothing_sigma(scale_frames), axis=0, mode="nearest"))
        pending = deque()
        for index, frame in enumerate(segment):
            check()
            if contour_radius:
                # Keep the window symmetric near the ends of each active run.
                radius = min(contour_radius, index, len(segment) - 1 - index)
                start = index - radius
                stop = index + radius + 1
                scales = sizes[start:stop] / target_sizes[index]
                offsets = centers[start:stop] - target_centers[index] * scales
                support = (bounds[start:stop] - offsets[..., None]) / scales[..., None]
                lower = np.clip(np.floor(support[:, :, 0].min(axis=0)), 0, frame.shape).astype(int)
                upper = np.clip(np.ceil(support[:, :, 1].max(axis=0)) + 1, 0, frame.shape).astype(int)
                region = tuple(slice(lo, hi) for lo, hi in zip(lower, upper))
                aligned = np.empty((stop - start, *(upper - lower)), dtype=segment.dtype)
                for slot, (scale, offset) in enumerate(zip(scales, offsets)):
                    check()
                    ndi.affine_transform(segment[start + slot], np.diag(scale), offset=offset + lower * scale,
                                         order=1, mode="grid-constant", output=aligned[slot])
                pending.append((region, np.median(aligned, axis=0, overwrite_input=True)))
                # Write back only after the last window that reads this input.
                if index >= contour_radius:
                    region, result = pending.popleft()
                    segment[index - contour_radius].fill(0)
                    segment[index - contour_radius][region] = result
                continue
            scale = sizes[index] / target_sizes[index]
            offset = centers[index] - target_centers[index] * scale
            if not (np.allclose(scale, 1) and np.allclose(offset, 0, atol=1e-6)):
                segment[index] = ndi.affine_transform(
                    frame, np.diag(scale), offset=offset, order=1, mode="grid-constant")
        for index, (region, result) in enumerate(pending, start=len(segment) - len(pending)):
            segment[index].fill(0)
            segment[index][region] = result

    @staticmethod
    def _fill_missing_frames(values, boundaries, max_gap, ndi, check):
        def geometry(frame):
            foreground = frame > frame.max() * 0.5
            axes = [np.flatnonzero(foreground.any(axis=axis)) for axis in (1, 0)]
            low = np.array([axis[0] for axis in axes])
            high = np.array([axis[-1] for axis in axes])
            return (low + high) / 2, high - low + 1

        for start, stop in zip(boundaries[1:-1:2], boundaries[2::2]):
            gap = stop - start
            if gap > max_gap:
                continue
            left, right = values[start - 1], values[stop]
            left_center, left_size = geometry(left)
            right_center, right_size = geometry(right)
            for i in range(start, stop):
                check()
                weight = (i - start + 1) / (gap + 1)
                center = (1 - weight) * left_center + weight * right_center
                size = (1 - weight) * left_size + weight * right_size
                before_scale, after_scale = left_size / size, right_size / size
                before = ndi.affine_transform(
                    left, before_scale, offset=left_center - center * before_scale,
                    order=1, mode="grid-constant")
                after = ndi.affine_transform(
                    right, after_scale, offset=right_center - center * after_scale,
                    order=1, mode="grid-constant")
                values[i] = (1 - weight) * before + weight * after

    def execute(self, erode_dilate=0, fill_holes=0,
                remove_isolated_pixels=0, smooth=0, mask=None,
                mask_binarize=False, tapered_corners=False,
                temporal_smooth_radius=0, position_smoothing_frames=0, scale_smoothing_frames=0,
                contour_smoothing_radius=0):
        if mask is None or mask.numel() == 0:
            return (None,)
        smooth_geometry = position_smoothing_frames > 0 or scale_smoothing_frames > 0 or contour_smoothing_radius > 0
        options = (erode_dilate, fill_holes, smooth)
        if not any(options) and not (remove_isolated_pixels or mask_binarize or temporal_smooth_radius or smooth_geometry):
            return (mask,)
        from scipy import ndimage as ndi
        try:
            from comfy.model_management import throw_exception_if_processing_interrupted as check
        except ImportError:
            check = lambda: None
        check()
        source = mask
        if source.ndim == 4 and source.shape[-1] == 1:
            source = source[..., 0]
        if source.ndim == 2:
            source = source.unsqueeze(0)
        if source.ndim != 3:
            raise ValueError("遮罩需要[批次, 高, 宽]或[高, 宽]格式。")

        def prepare_values():
            values = source.detach().to(device="cpu", dtype=torch.float32, copy=True).numpy()
            # Remove whole islands before expansion can join them to the subject.
            if remove_isolated_pixels:
                neighbors = np.ones((3, 3), dtype=bool)
                for frame in values:
                    check()
                    labels, count = ndi.label(frame > 0, structure=neighbors)
                    if count:
                        remove = np.bincount(labels.ravel()) <= remove_isolated_pixels
                        remove[0] = False
                        frame[remove[labels]] = 0
            return values

        values = prepare_values()
        if any(options):
            # Small jobs cost less on CPU than a round trip across PCIe.
            use_gpu = torch.cuda.is_available() and values.size >= 256 * 256
            if use_gpu:
                try:
                    values = self._repair_gpu(values, *options, check, tapered_corners)
                    print("[小珠光遮罩修复] 修复使用GPU分批处理，输出已转回CPU。")
                except torch.cuda.OutOfMemoryError:
                    print("[小珠光遮罩修复] GPU显存不足，回退CPU。")
                    use_gpu = False
                finally:
                    # GPU helper scope has ended; release only unused allocator blocks.
                    torch.cuda.empty_cache()
                if not use_gpu:
                    # Some chunks may already be repaired. Restart from the input for CPU fallback.
                    del values
                    values = prepare_values()
            if not use_gpu:
                values = self._repair_cpu(values, *options, ndi, check, tapered_corners)
        if (temporal_smooth_radius or smooth_geometry) and len(values) > 1:
            active = values.max(axis=(1, 2)) > 0
            boundaries = np.flatnonzero(np.diff(active, prepend=False, append=False))
            for start, stop in zip(boundaries[::2], boundaries[1::2]):
                check()
                if stop - start < 2:
                    continue
                segment = values[start:stop]
                if smooth_geometry:
                    self._smooth_geometry(segment, position_smoothing_frames, scale_smoothing_frames,
                                          contour_smoothing_radius, ndi, check)
            if temporal_smooth_radius:
                self._fill_missing_frames(values, boundaries, temporal_smooth_radius, ndi, check)
        if mask_binarize:
            for frame in values:
                check()
                np.greater(frame, 0.3, out=frame)
        else:
            np.clip(values, 0, 1, out=values)
        check()
        return (torch.from_numpy(values).to(dtype=mask.dtype),)
