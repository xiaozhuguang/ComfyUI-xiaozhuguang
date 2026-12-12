# 图像-蒙版预览（穿透合成·极速版，纯透出，不保存预览）
# 始终内置穿透模式：直接返回合成图像，不做任何预览保存。
#   1) 合成阶段不做全幅源图插值、批次对齐、多次逐点运算——
#      本场景(同尺寸图像上叠纯色蒙版)就是一次 alpha 混合：image*(1-a) + color*a。
#   2) 不物化整幅 BxHxWx3 纯色张量再逐通道写值，
#      用一个 (1,1,1,3) 的颜色张量直接广播参与混合，大幅减少张量分配与算子数量。
#   3) 多色边框模式吃「颜色遮罩批次」(颜色槽 x 帧 x H x W)，逐槽取边缘带、按轨道色叠加，
#      一次遍历即可把多条轨道的彩色描边合成到同一张图上。
import torch
import torch.nn.functional as F
from PIL import ImageColor
from comfy.utils import repeat_to_batch_size

# 与前端 8 条颜色轨道（TRACK_COLORS）一一对应的默认描边色
TRACK_COLOR_HEX = ["#e6534a", "#43b860", "#dfb92b", "#398ce0",
                   "#b78c59", "#32a8b9", "#ad62d4", "#a9a9a9"]
DEFAULT_BORDER_COLORS = ";".join(TRACK_COLOR_HEX)


def _color_to_rgba(color_string: str):
    """解析颜色字符串 -> (r,g,b,a)。a 恒在 0-255，若原串未给出 alpha 则返回 255。"""
    def _norm(values):
        if all(0 <= v <= 1 for v in values):
            return [int(v * 255) for v in values]
        return [int(v) for v in values]

    if ',' in color_string:
        try:
            values = [float(c.strip()) for c in color_string.split(',')]
            values = _norm(values)
            r, g, b = values[0], values[1], values[2]
            a = values[3] if len(values) >= 4 else 255
            return (r, g, b, a)
        except ValueError:
            pass
    elif color_string.startswith('#'):
        hex_str = color_string.lstrip('#')
        if len(hex_str) in (6, 8) and all(c in '0123456789ABCDEFabcdef' for c in hex_str):
            if len(hex_str) == 6:
                return (int(hex_str[0:2], 16), int(hex_str[2:4], 16), int(hex_str[4:6], 16), 255)
            return (int(hex_str[0:2], 16), int(hex_str[2:4], 16), int(hex_str[4:6], 16), int(hex_str[6:8], 16))
        elif hex_str:
            rgbe = len(hex_str) == 4
            if rgbe or len(hex_str) == 3:
                vals = [int(hex_str[i], 16) * 17 for i in range(3)]
                if rgbe:
                    vals.append(int(hex_str[3], 16) * 17)
                return (vals[0], vals[1], vals[2], vals[3] if rgbe else 255)
    else:
        # 颜色名或单灰度值
        try:
            v = float(color_string.strip())
            v = int(v * 255) if 0 <= v <= 1 else int(v)
            return (v, v, v, 255)
        except ValueError:
            try:
                rgb = ImageColor.getrgb(color_string)
                return (rgb[0], rgb[1], rgb[2], rgb[3] if len(rgb) > 3 else 255)
            except ValueError:
                return (0, 0, 0, 255)

    return (0, 0, 0, 255)


def _mosaic_image(image, block: int):
    """把整幅图像马赛克化：缩小到 1/block 再用最近邻放大回原尺寸（纯 tensor，GPU 可用）。
    image: (B,H,W,C) -> (B,H,W,C)"""
    b, h, w, c = image.shape
    block = max(2, int(block))
    bh = max(1, h // block)
    bw = max(1, w // block)
    small = F.interpolate(
        image.permute(0, 3, 1, 2),
        size=(bh, bw),
        mode="bilinear",
        align_corners=False,
    )
    big = F.interpolate(small, size=(h, w), mode="nearest")
    return big.permute(0, 2, 3, 1)


def _colored_mosaic_image(image, block: int):
    """固定彩色马赛克：每块颜色由块坐标的确定性散列生成（同一块永远同一颜色，
    跨帧/跨批次稳定不闪烁），与图像内容无关。低分辨率色块网格最近邻放大回原尺寸。
    image: (B,H,W,C) -> (B,H,W,C)"""
    b, h, w, c = image.shape
    block = max(2, int(block))
    bh = max(1, h // block)
    bw = max(1, w // block)
    device = image.device
    rows = torch.arange(bh, device=device).view(-1, 1)
    cols = torch.arange(bw, device=device).view(1, -1)
    # int64 确定性散列（乘大素数取模）→ HSV 构造，保证每块都是彩色
    hue = ((rows * 73856093 + cols * 19349663) % 1000003).float() / 1000003.0
    sat = 0.45 + 0.45 * ((rows * 83492791 + cols * 33180797 + 17) % 999983).float() / 999983.0
    val = 0.55 + 0.35 * ((rows * 15485863 + cols * 2971215073 + 53) % 99991).float() / 99991.0
    # HSV -> RGB（向量化）
    h6 = hue * 6.0
    i = torch.floor(h6).long() % 6
    f = h6 - torch.floor(h6)
    p = val * (1.0 - sat)
    q = val * (1.0 - sat * f)
    t = val * (1.0 - sat * (1.0 - f))
    r = torch.where(i == 0, val, torch.where(i == 1, q, torch.where(i == 2, p, torch.where(i == 3, p, torch.where(i == 4, t, p)))))
    g = torch.where(i == 0, t, torch.where(i == 1, val, torch.where(i == 2, q, torch.where(i == 3, p, torch.where(i == 4, p, q)))))
    b_ = torch.where(i == 0, p, torch.where(i == 1, p, torch.where(i == 2, t, torch.where(i == 3, val, torch.where(i == 4, q, p)))))
    small = torch.stack([r, g, b_], dim=-1).unsqueeze(0).expand(b, bh, bw, 3)
    big = F.interpolate(
        small.permute(0, 3, 1, 2).to(image.dtype),
        size=(h, w),
        mode="nearest",
    )
    return big.permute(0, 2, 3, 1)


def _parse_color_list(spec: str):
    """解析多色描边调色板：分号（; 或 ；）分隔，每一项写法与 mask_color 相同
    （RGB / RGBA / Hex / 颜色名）。空串则回退到 8 条轨道默认色。"""
    items = []
    for chunk in str(spec or "").replace("；", ";").replace("\n", ";").split(";"):
        chunk = chunk.strip()
        if chunk:
            items.append(_color_to_rgba(chunk))
    return items or [_color_to_rgba(h) for h in TRACK_COLOR_HEX]


def _resolve_color_slots(spec: str):
    """解析跟踪节点送来的「颜色槽」：逗号分隔的轨道号（1 起），
    第 s 个值表示遮罩批次第 s 槽属于第几条颜色轨道。"""
    slots = []
    for chunk in str(spec or "").replace("，", ",").split(","):
        chunk = chunk.strip()
        if chunk:
            try:
                slots.append(int(float(chunk)))
            except ValueError:
                continue
    return slots


def _mask_edge(alpha, width: int):
    """取遮罩边缘：形态学梯度（膨胀 - 腐蚀），只保留边界附近的一条带。
    alpha: (B,1,H,W) -> (B,1,H,W)，带内为 1、带外为 0；软边遮罩会得到渐变带。"""
    w = max(1, int(width))
    radius = max(1, w // 2)
    k = radius * 2 + 1
    dil = F.max_pool2d(alpha, kernel_size=k, stride=1, padding=radius)
    ero = -F.max_pool2d(-alpha, kernel_size=k, stride=1, padding=radius)
    return (dil - ero).clamp(0.0, 1.0)


def _mask_to_alpha(mask, mask_opacity, alpha_factor, invert, image):
    """把输入 mask 转成与 image 空间尺寸、批次一致的 alpha (B,H,W)。"""
    if mask.ndim == 2:
        alpha = mask.unsqueeze(0)            # (1,H',W')
    else:
        alpha = mask                          # (B',H',W')

    if invert:
        alpha = 1.0 - alpha                   # 遮罩反转

    alpha = alpha * mask_opacity
    if alpha_factor < 1.0:
        alpha = alpha * alpha_factor

    # 空间尺寸不一致时再插值（批次尺寸可以任意，交给 repeat 处理）
    if alpha.shape[-2:] != image.shape[-2:]:
        alpha = F.interpolate(
            alpha.unsqueeze(1),
            size=(image.shape[1], image.shape[2]),
            mode='bilinear',
            align_corners=False,
        ).squeeze(1)

    alpha = alpha.clamp(0.0, 1.0)
    alpha = repeat_to_batch_size(alpha, image.shape[0])   # -> (B,H,W)
    return alpha


class XiaozhuguangImageMaskPreview:
    """小珠光图像-蒙版预览（穿透合成·极速版）。

    始终内置穿透模式：无论输入为何，都直接返回合成图像，不做任何预览保存。
    仅连接遮罩时：遮罩转灰度 RGB 输出；仅连接图像时：原样透传；
    两者都有时：单次 alpha 混合 image*(1-a)+color*a 输出合成图。"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "mask_opacity": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01}),
                "mask_color": ("STRING", {"default": "255, 255, 255", "tooltip": "RGB (255,255,255) 或 RGBA (255,255,255,128) 或 Hex (#RRGGBB / #RRGGBBAA)"}),
                "invert_mask": ("BOOLEAN", {"default": False, "label_on": "反转", "label_off": "不反转"}),
                # 追加在末尾：旧工作流的 widgets_values 按序对齐不受影响
                "fill_mode": (["纯色", "马赛克", "彩色马赛克", "边框", "多色边框"], {"default": "纯色", "tooltip": "遮罩区域的填充内容：纯色=mask_color；马赛克=遮罩区域图像像素化；彩色马赛克=固定彩色块（每块颜色由块位置决定，跨帧稳定不闪烁）；边框=只沿遮罩边缘画一条边框，遮罩内部保持原图；多色边框=按「颜色遮罩批次」的每个颜色槽各画一条边框，颜色取 border_colors，可接跟踪节点的「颜色槽」自动对齐轨道颜色。均按 mask_opacity 渐变混合"}),
                "mosaic_block": ("INT", {"default": 16, "min": 2, "max": 512, "step": 1, "tooltip": "马赛克块大小（像素）。仅填充模式=马赛克/彩色马赛克时生效"}),
                # 追加在末尾：旧工作流的 widgets_values 按序对齐不受影响
                "border_width": ("INT", {"default": 4, "min": 1, "max": 128, "step": 1, "tooltip": "边框宽度（像素，约等于边框线宽）。仅填充模式=边框/多色边框时生效"}),
                "border_colors": ("STRING", {"default": DEFAULT_BORDER_COLORS, "tooltip": "多色边框的调色板，分号分隔，按颜色槽顺序取色，不足自动循环。每项写法同 mask_color，如 #e6534a;#43b860;#dfb92b"}),
            },
            "optional": {
                "image": ("IMAGE",),
                "mask": ("MASK",),
                # forceInput：只出输入口，不占控件；不接也能用（按槽位顺序轮色）
                # 放在 mask 之后：节点上「颜色槽」输入口显示在「遮罩」下方
                "color_slots": ("STRING", {"forceInput": True, "tooltip": "接跟踪节点的「颜色槽」（如 1,4），让描边颜色严格对上前端轨道颜色；不接则按 0,1,2… 顺序取色"}),
            },
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("composite",)
    FUNCTION = "execute"
    CATEGORY = "小珠光/图片"
    OUTPUT_NODE = False
    DESCRIPTION = """始终内置穿透模式：直接返回合成结果，不保存预览。
    仅图像：原样透传；仅遮罩：灰度 RGB 输出；两者都有：按 fill_mode 把遮罩区域
    合成到图像上——纯色=mask_color 纯色叠加；马赛克=遮罩区域图像像素化；彩色马赛克=
    固定彩色块（每块颜色由块位置决定，跨帧稳定不闪烁）；边框=只沿遮罩边缘画一条
    border_width 像素宽的边框，遮罩内部保持原样；多色边框=对「颜色遮罩批次」
    （颜色槽 x 帧 x 高 x 宽）逐槽取边缘带、按 border_colors 各自上色，接上跟踪节点的
    「颜色槽」即可让颜色严格对上轨道颜色。块大小由 mosaic_block 控制。
    invert_mask 开启时反转遮罩后再生效，mask_opacity 控制混合强度（渐变遮罩同样支持）。
    马赛克/彩色马赛克模式下 mask_color 的 alpha 不参与。"""

    # ---- 多色边框：逐颜色槽取边缘带上色 ----
    def _multi_color_border(self, image, mask, mask_opacity, invert_mask,
                            border_width, border_colors, color_slots):
        palette = _parse_color_list(border_colors)
        slots = _resolve_color_slots(color_slots)
        m = mask
        if m.ndim == 2:
            m = m.unsqueeze(0).unsqueeze(0)      # (H,W) -> (1,1,H,W)
        elif m.ndim == 3:
            m = m.unsqueeze(0)                   # 普通单色遮罩 -> 当作 1 个颜色槽
        if image is None:
            frames = int(m.shape[1])
            h, w = int(m.shape[-2]), int(m.shape[-1])
            composite = torch.zeros((frames, h, w, 3), dtype=torch.float32, device=m.device)
        else:
            composite = image
        out_h, out_w = int(composite.shape[1]), int(composite.shape[2])
        batch = int(composite.shape[0])
        for slot in range(int(m.shape[0])):
            # 颜色槽 -> 调色板下标：接了「颜色槽」就按真实轨道号取色，否则按槽位顺序轮色
            color_index = slots[slot] - 1 if slot < len(slots) else slot
            r, g, b, a = palette[color_index % len(palette)]
            alpha = m[slot].float()
            if alpha.shape[-2:] != (out_h, out_w):
                alpha = F.interpolate(alpha.unsqueeze(1), size=(out_h, out_w),
                                      mode="bilinear", align_corners=False).squeeze(1)
            if invert_mask:
                alpha = 1.0 - alpha
            alpha = alpha.clamp(0.0, 1.0) * mask_opacity * (a / 255.0)
            try:
                alpha = repeat_to_batch_size(alpha, batch)
            except Exception:
                raise ValueError(f"遮罩帧数({int(alpha.shape[0])})与图像帧数({batch})不匹配，无法逐帧合成多色边框")
            edge = _mask_edge(alpha.unsqueeze(1), border_width).squeeze(1).to(composite.dtype)
            fill = torch.tensor([r / 255.0, g / 255.0, b / 255.0],
                                dtype=composite.dtype, device=composite.device).view(1, 1, 1, 3)
            weight = edge.unsqueeze(-1)
            composite = composite * (1.0 - weight) + fill * weight
        return composite

    def execute(self, mask_opacity, mask_color, invert_mask, fill_mode="纯色", mosaic_block=16, border_width=4,
                border_colors=DEFAULT_BORDER_COLORS, color_slots="", image=None, mask=None):
        if mask is not None and mask.ndim > 4:
            # 兜底：异常的更高维遮罩先折成 (颜色槽, 帧, 高, 宽)
            mask = mask.reshape((-1,) + tuple(mask.shape[-2:]))
        if fill_mode == "多色边框":
            if mask is None:
                raise ValueError("「多色边框」需要把跟踪节点的「颜色遮罩批次」接到 mask 输入；"
                                 "现在 mask 是空的，等于只接了图像，输出会和原图一样。")
            return (self._multi_color_border(image, mask, mask_opacity, invert_mask,
                                             border_width, border_colors, color_slots),)
        if mask is not None and mask.ndim == 4:
            # 4D 颜色批次接到了单色模式（纯色/边框/马赛克）：按所有颜色槽的并集处理，
            # 否则 4D 张量会被当成 (B,H,W) 去插值，直接报维度错
            mask = mask.amax(dim=0)
        if mask is not None and image is None:
            # 仅遮罩：转灰度 RGB 输出（马赛克模式无图像可像素化，保持灰度输出）
            base = mask.reshape((-1, 1, mask.shape[-2], mask.shape[-1]))
            if fill_mode == "边框":
                # 无图像时：把边缘带本身画成白边（黑底），方便单独查看轮廓
                base = _mask_edge(base, border_width)
            composite = base.movedim(1, -1).expand(-1, -1, -1, 3)
        elif image is not None:
            # 仅图像 或 图像+遮罩
            r, g, b, a = _color_to_rgba(mask_color)
            alpha_factor = a / 255.0
            if mask is None:
                composite = image                     # 仅图像：直接透传，零拷贝
            else:
                alpha = _mask_to_alpha(mask, mask_opacity, alpha_factor, invert_mask, image).unsqueeze(-1)  # (B,H,W,1)
                if fill_mode == "马赛克":
                    # 马赛克：填充内容 = 像素化后的图像本身（mask_color 不参与）
                    fill = _mosaic_image(image, mosaic_block).to(image.dtype)
                elif fill_mode == "彩色马赛克":
                    # 固定彩色马赛克：块颜色由块坐标决定，与图像内容无关
                    fill = _colored_mosaic_image(image, mosaic_block).to(image.dtype)
                else:
                    # 纯色 / 边框：极小张量分配，颜色只有一个 (1,1,1,3)
                    fill = torch.tensor(
                        [r / 255.0, g / 255.0, b / 255.0],
                        dtype=image.dtype,
                        device=image.device,
                    ).view(1, 1, 1, 3)
                if fill_mode == "边框":
                    # 只用边缘带做混合权重，遮罩内部权重为 0（保持原图）
                    edge = _mask_edge(alpha.permute(0, 3, 1, 2), border_width).permute(0, 2, 3, 1).to(image.dtype)
                    composite = image * (1.0 - edge) + fill * edge
                else:
                    # 单次 fma 式 alpha 混合，等价 composite 结果
                    composite = image * (1.0 - alpha) + fill * alpha
        else:
            # 两者都空：明确报错提示
            raise ValueError("[小珠光] 图像-蒙版预览缺少输入：image 与 mask 至少连接一个")

        return (composite,)
