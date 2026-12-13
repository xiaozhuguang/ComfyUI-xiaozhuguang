import torch
import math
import torch.nn.functional as F
from comfy.utils import repeat_to_batch_size


class XiaozhuguangDuplicateFirstFrame:
    """
    小珠光帧优化
    根据原始帧数自动计算补帧数量，可复制首帧前补或尾帧后补
    4N+1：ceil(a/4)*4 + 5 - a；17N+5：补到不小于原始帧数的最小 17N+5
    H3 上下文窗口使用 17N+5，末窗由 H3 自行贴齐片尾
    开启下限：开启后，用尾帧补至下限值（向上对齐到所选帧数规则）

    图像与遮罩均可独立输入（至少连一个）：
    - 双输入：遮罩按与图像完全相同的补帧规则处理（单帧遮罩自动复制到图像帧数，
      空间尺寸不一致时最近邻对齐），输出同帧数遮罩
    - 仅遮罩：以遮罩帧数为基准独立补帧，图像输出为 None（反之亦然）
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "multi_fill": ("BOOLEAN", {"default": False}),
                "min_frames": ("INT", {"default": 73, "min": 1, "max": 2147483647, "step": 1,
                                      "tooltip": "开启下限时生效，自动向上对齐到所选帧数规则；不足时复制尾帧补足。"}),
                "frame_rule": (["4N+1", "17N+5"], {"default": "4N+1",
                               "tooltip": "按所选规则补齐总帧数。MiniMax H3（含上下文窗口）使用 17N+5。"}),
            },
            "optional": {
                "image": ("IMAGE",),
                "mask": ("MASK",),
                "audio": ("AUDIO",),
                "fill_position": (["前补帧", "后补帧"], {"default": "前补帧",
                                  "tooltip": "前补帧复制首帧，后补帧复制尾帧；下限额外补帧仍追加在末尾。"}),
                "fps": ("FLOAT", {"forceInput": True, "min": 0.01, "max": 1000.0,
                                  "tooltip": "接入音频时需连接视频帧率，用于补静音和裁剪；无音频时可留空。"}),
            },
        }

    # 前后补帧数量相邻显示，随后为遮罩和音频。
    RETURN_TYPES = ("IMAGE", "INT", "INT", "INT", "INT", "MASK", "AUDIO")
    RETURN_NAMES = ("image", "frame_count", "original_count", "front_fill", "back_fill", "mask", "audio")
    FUNCTION = "execute"
    CATEGORY = "小珠光/视频"

    @classmethod
    def IS_CHANGED(cls, multi_fill=False, image=None, mask=None, min_frames=73, frame_rule="4N+1",
                   fps=None, audio=None, fill_position="前补帧"):
        # 纯函数：前置输入未变则直接使用 ComfyUI 缓存，不重算
        return None

    @staticmethod
    def _pad_frames(frames, front_fill, back_fill):
        parts = [frames]
        if front_fill:
            parts.insert(0, frames[:1].expand(front_fill, *frames.shape[1:]))
        if back_fill:
            parts.append(frames[-1:].expand(back_fill, *frames.shape[1:]))
        return torch.cat(parts, dim=0)

    def execute(self, multi_fill=False, image=None, mask=None, min_frames=73, frame_rule="4N+1",
                fps=None, audio=None, fill_position="前补帧"):
        if image is None and mask is None:
            raise ValueError("[小珠光] 帧优化缺少输入：image 与 mask 至少连接一个")
        if mask is not None and not mask.is_floating_point():
            mask = mask.float()      # 上游遮罩可能用 uint8 省内存

        # 空批次：有任一连接输入为空帧即按空处理（已连接的输出返回 1 帧空张量）
        if (image is not None and image.shape[0] == 0) or (mask is not None and mask.shape[0] == 0):
            empty_img = torch.zeros(1, 1, 1, 3) if image is not None else None
            empty_mask = torch.zeros(1, 1, 1) if mask is not None else None
            return (empty_img, 0, 0, 0, 0, empty_mask, None)

        # 参考帧数：优先图像，未连图像时用遮罩
        batch_count = image.shape[0] if image is not None else mask.shape[0]
        if frame_rule == "17N+5":
            period, offset = 17, 5
            front_fill = (offset - batch_count) % period
        else:
            period, offset = 4, 1
            front_fill = ((batch_count + period - 1) // period) * period + 5 - batch_count

        back_fill = 0
        if multi_fill:
            lower_bound = max(1, int(min_frames))
            target = max(0, (lower_bound - offset + period - 1) // period) * period + offset
            current = batch_count + front_fill
            if current < target:
                back_fill = target - current

        if fill_position == "后补帧":
            back_fill += front_fill
            front_fill = 0

        # ── 图像 ──
        result = None
        if image is not None:
            result = self._pad_frames(image, front_fill, back_fill)

        # ── 遮罩：按与图像完全相同的补帧规则处理 ──
        mask_out = None
        if mask is not None:
            if mask.dim() == 2:
                mask = mask.unsqueeze(0)
            # 双输入时：单帧遮罩自动复制到图像帧数；数量不一致时对齐到图像帧数；
            # 空间尺寸与图像不一致时最近邻对齐（遮罩插值用 nearest 保持二值边界）。
            # 注意：IMAGE 是 4D (B,H,W,C)，空间尺寸应取 shape[-3:-1] 而非 [-2:]（那是 W,C）
            if image is not None:
                if mask.shape[0] != batch_count:
                    mask = repeat_to_batch_size(mask, batch_count)
                if mask.shape[-2:] != image.shape[-3:-1]:
                    mask = F.interpolate(
                        mask.unsqueeze(1),
                        size=(image.shape[-3], image.shape[-2]),
                        mode="nearest",
                    ).squeeze(1)
            mask_out = self._pad_frames(mask, front_fill, back_fill)

        out_batch = batch_count + front_fill + back_fill
        audio_out = None
        if audio is not None:
            if fps is None:
                raise ValueError("[小珠光] 帧优化接入音频时需要连接视频帧率")
            if not math.isfinite(fps) or fps <= 0:
                raise ValueError("[小珠光] 音频同步帧率必须为正数")
            sample_rate = audio["sample_rate"]
            if sample_rate <= 0:
                raise ValueError("[小珠光] 音频采样率必须为正数")
            waveform = audio["waveform"]
            # 以视频时间轴计算采样位置，避免逐段取整造成累积误差。
            start = round(front_fill * sample_rate / fps)
            end = round((front_fill + batch_count) * sample_rate / fps)
            total = round(out_batch * sample_rate / fps)
            source_samples = end - start
            aligned = waveform[..., :source_samples]
            aligned = F.pad(aligned, (0, max(0, source_samples - aligned.shape[-1])))
            audio_out = {**audio, "waveform": F.pad(aligned, (start, total - end))}
        return (result, out_batch, batch_count, front_fill, back_fill, mask_out, audio_out)
