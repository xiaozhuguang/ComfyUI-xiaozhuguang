import torch.nn.functional as F


class XiaozhuguangMaskBlockEdges:
    CATEGORY = "小珠光/图片"
    RETURN_TYPES = ("MASK",)
    RETURN_NAMES = ("mask",)
    FUNCTION = "execute"
    DESCRIPTION = "用固定像素网格将遮罩轮廓变成方格阶梯，支持逐帧处理视频遮罩。"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "mask": ("MASK",),
            "block_size": ("INT", {"default": 32, "min": 1, "max": 512,
                                   "tooltip": "每个方格的像素边长。1 为直通。"}),
            "coverage": ("FLOAT", {"default": 0.5, "min": 0.01, "max": 1.0, "step": 0.01,
                                   "tooltip": "格内遮罩值至少为 0.5 的像素达到此比例时，保留整格。降低可保留更多细边。"}),
        }}

    def execute(self, mask, block_size, coverage):
        if block_size == 1 or mask.numel() == 0:
            return (mask,)

        height, width = mask.shape[-2:]
        foreground = (mask.reshape(-1, 1, height, width) >= 0.5).float()
        # ceil_mode includes partial cells along the right and bottom edges.
        occupancy = F.avg_pool2d(foreground, block_size, stride=block_size,
                                 ceil_mode=True, count_include_pad=False)
        cells = occupancy >= coverage
        result = cells.repeat_interleave(block_size, dim=-2).repeat_interleave(block_size, dim=-1)
        return (result[..., :height, :width].reshape(mask.shape).to(mask.dtype),)
