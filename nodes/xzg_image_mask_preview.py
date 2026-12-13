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
                # 填充模式放第一行：先选模式，再填该模式的参数（顺序即界面行序）
                "fill_mode": (["纯色", "马赛克", "彩色马赛克", "多色边框"], {"default": "纯色", "tooltip": "遮罩区域的填充内容：纯色=mask_color；马赛克=遮罩区域图像像素化；彩色马赛克=固定彩色块（每块颜色由块位置决定，跨帧稳定不闪烁）；多色边框=沿遮罩边缘画边框，普通单色遮罩用 mask_color，接「颜色遮罩批次」时按每个颜色槽各画一条边框、颜色取 border_colors，可接跟踪节点的「颜色槽」自动对齐轨道颜色。均按 mask_opacity 渐变混合"}),
                "mask_opacity": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01}),
                "mask_color": ("STRING", {"default": "255, 255, 255", "tooltip": "RGB (255,255,255) 或 RGBA (255,255,255,128) 或 Hex (#RRGGBB / #RRGGBBAA)"}),
                "invert_mask": ("BOOLEAN", {"default": False, "label_on": "反转", "label_off": "不反转"}),
                "border_width": ("INT", {"default": 4, "min": 1, "max": 128, "step": 1, "tooltip": "边框宽度（像素，约等于边框线宽）。仅填充模式=多色边框时生效"}),
                "border_colors": ("STRING", {"default": DEFAULT_BORDER_COLORS, "tooltip": "多色边框/多色填充的调色板，分号分隔，按颜色槽顺序取色，不足自动循环。每项写法同 mask_color，如 #e6534a;#43b860;#dfb92b"}),
                "border_fill": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "多色边框的内部填充强度：0=只有描边（原样保留遮罩内部），1=整块按该槽颜色实心填充，中间值为半透明填充。填充与描边同色，均受 mask_opacity 影响"}),
                # 马赛克块大小放最后一行：只在马赛克/彩色马赛克下可用
                "mosaic_block": ("INT", {"default": 16, "min": 2, "max": 512, "step": 1, "tooltip": "马赛克块大小（像素）。仅填充模式=马赛克/彩色马赛克时生效"}),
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
    固定彩色块（每块颜色由块位置决定，跨帧稳定不闪烁）；多色边框=沿遮罩边缘画
    border_width 像素宽的边框，遮罩内部默认保持原样；普通单色遮罩用 mask_color 上色，
    接「颜色遮罩批次」（颜色槽 x 帧 x 高 x 宽）时逐槽取边缘带、按 border_colors
    各自上色，再接上跟踪节点的「颜色槽」即可让颜色严格对上轨道颜色。
    border_fill 控制遮罩内部的同色填充强度：0=只描边，1=整块实心填充，中间值为半透明。
    块大小由 mosaic_block 控制。
    invert_mask 开启时反转遮罩后再生效，mask_opacity 控制混合强度（渐变遮罩同样支持）。
    马赛克/彩色马赛克模式下 mask_color 的 alpha 不参与。"""

    # ---- 多色边框 / 多色填充：逐颜色槽取边缘带与内部区域上色 ----
    def _multi_color_border(self, image, mask, mask_opacity, invert_mask,
                            border_width, border_colors, color_slots,
                            mask_color=None, plain_mask=False, border_fill=0.0):
        palette = _parse_color_list(border_colors)
        if plain_mask and not color_slots:
            # 普通单色遮罩（没有颜色槽概念）沿用 mask_color，保持原来「边框」模式的观感
            palette = [_color_to_rgba(mask_color or "255, 255, 255")] + palette
        slots = _resolve_color_slots(color_slots)
        m = mask
        if m.ndim == 2:
            m = m.unsqueeze(0).unsqueeze(0)      # (H,W) -> (1,1,H,W)
        elif m.ndim == 3:
            m = m.unsqueeze(0)                   # 普通单色遮罩 -> 当作 1 个颜色槽

        n_slots = int(m.shape[0])
        src_frames = int(m.shape[1])
        if image is None:
            batch = src_frames
            out_h, out_w = int(m.shape[-2]), int(m.shape[-1])
            dtype, device = torch.float32, m.device
        else:
            batch, out_h, out_w = int(image.shape[0]), int(image.shape[1]), int(image.shape[2])
            dtype, device = image.dtype, image.device

        # 每个颜色槽的颜色张量 (1,1,1,3)，只算一次
        slot_colors = []
        for slot in range(n_slots):
            # 颜色槽 -> 调色板下标：接了「颜色槽」就按真实轨道号取色，否则按槽位顺序轮色
            color_index = slots[slot] - 1 if slot < len(slots) else slot
            r, g, b, a = palette[color_index % len(palette)]
            slot_colors.append((
                torch.tensor([r / 255.0, g / 255.0, b / 255.0],
                             dtype=dtype, device=device).view(1, 1, 1, 3),
                a / 255.0,
            ))

        # 分块逐帧合成：临时张量只占一个块，避免整段 4K/1080p 视频一次性铺开导致显存爆掉变慢
        px_per_frame = max(1, out_h * out_w)
        chunk = int((96 * 2 ** 20) // (px_per_frame * 4))
        chunk = max(1, min(batch, chunk))
        eps = 1e-6
        if image is None:
            out = torch.zeros((batch, out_h, out_w, 3), dtype=dtype, device=device)
        else:
            out = torch.empty_like(image)        # 输出只分配一次，逐块原地写入，避免整段 cat 再翻一倍
        for s0 in range(0, batch, chunk):
            s1 = min(batch, s0 + chunk)
            n = s1 - s0
            chunk_out = out[s0:s1]
            if image is not None:
                chunk_out.copy_(image[s0:s1])    # 基础画面，下面原地混合

            for slot in range(n_slots):
                src = m[slot]
                fcount = int(src.shape[0])
                if fcount == 1:
                    src_frames = src[0]                  # (Hs,Ws) 单帧遮罩，广播到整块
                elif fcount == batch:
                    src_frames = src[s0:s1]              # (n,Hs,Ws)
                else:
                    raise ValueError(
                        f"遮罩帧数({fcount})与图像帧数({batch})不匹配，无法逐帧合成多色边框")
                sy, sx = int(src_frames.shape[-2]), int(src_frames.shape[-1])
                # 先在遮罩自身分辨率上找窗口：空槽直接跳过，绝不为空白帧做浮点运算
                if src_frames.ndim == 2:
                    row_hit = src_frames.amax(dim=1) > eps
                    col_hit = src_frames.amax(dim=0) > eps
                else:
                    row_hit = src_frames.amax(dim=(0, 2)) > eps
                    col_hit = src_frames.amax(dim=(0, 1)) > eps
                rows = torch.nonzero(row_hit)
                cols = torch.nonzero(col_hit)
                if rows.numel() == 0 or cols.numel() == 0:
                    continue
                pad = max(1, border_width // 2) + 2
                if invert_mask:
                    # 反转后生效区域是遮罩外部，窗口就是整帧
                    sy0, sy1, sx0, sx1 = 0, sy, 0, sx
                else:
                    sy0 = max(0, int(rows[0, 0]) - pad)
                    sy1 = min(sy, int(rows[-1, 0]) + 1 + pad)
                    sx0 = max(0, int(cols[0, 0]) - pad)
                    sx1 = min(sx, int(cols[-1, 0]) + 1 + pad)
                # 源窗口 -> 输出坐标窗口，两侧尺寸不一致时只缩放这一小块
                ty0 = int(round(sy0 * out_h / sy))
                ty1 = max(ty0 + 1, int(round(sy1 * out_h / sy)))
                tx0 = int(round(sx0 * out_w / sx))
                tx1 = max(tx0 + 1, int(round(sx1 * out_w / sx)))
                ty1, tx1 = min(out_h, ty1), min(out_w, tx1)
                if src_frames.ndim == 2:
                    crop = src_frames[sy0:sy1, sx0:sx1].unsqueeze(0).expand(n, -1, -1)
                else:
                    crop = src_frames[:, sy0:sy1, sx0:sx1]
                alpha = crop.float()
                if (int(alpha.shape[-2]), int(alpha.shape[-1])) != (ty1 - ty0, tx1 - tx0):
                    alpha = F.interpolate(alpha.unsqueeze(1), size=(ty1 - ty0, tx1 - tx0),
                                          mode="bilinear", align_corners=False).squeeze(1)
                if invert_mask:
                    alpha = 1.0 - alpha
                color_vec, color_a = slot_colors[slot]
                alpha = alpha.clamp(0.0, 1.0) * (mask_opacity * color_a)
                edge = _mask_edge(alpha.unsqueeze(1), border_width).squeeze(1).to(dtype)
                # border_fill>0：遮罩内部也按同一个槽颜色填充（0=纯描边，1=实心），取两者较大值避免叠加溢出
                if border_fill > 0:
                    weight = torch.maximum(edge, alpha.to(dtype) * float(border_fill))
                else:
                    weight = edge
                # 只在这条轨道的窗口内混合，画面其余区域直接沿用原图
                chunk_out[:, ty0:ty1, tx0:tx1, :].lerp_(color_vec, weight.unsqueeze(-1))

        return out

    # 形参顺序与 INPUT_TYPES 一致，便于阅读（实际按关键字传参）
    def execute(self, fill_mode="纯色", mask_opacity=1.0, mask_color="255, 255, 255", invert_mask=False,
                border_width=4, border_colors=DEFAULT_BORDER_COLORS, border_fill=0.0, mosaic_block=16,
                color_slots="", image=None, mask=None):
        if fill_mode == "边框":
            # 兼容旧工作流里保存的「边框」：已并入「多色边框」，普通遮罩仍按 mask_color 上色
            fill_mode = "多色边框"
        if mask is not None and mask.ndim > 4:
            # 兜底：异常的更高维遮罩先折成 (颜色槽, 帧, 高, 宽)
            mask = mask.reshape((-1,) + tuple(mask.shape[-2:]))
        if fill_mode == "多色边框":
            if mask is None:
                raise ValueError("「多色边框」需要把跟踪节点的「颜色遮罩批次」接到 mask 输入；"
                                 "现在 mask 是空的，等于只接了图像，输出会和原图一样。")
            return (self._multi_color_border(image, mask, mask_opacity, invert_mask,
                                             border_width, border_colors, color_slots,
                                             mask_color=mask_color,
                                             plain_mask=mask.ndim <= 3,
                                             border_fill=border_fill),)
        if mask is not None and mask.ndim == 4:
            # 4D 颜色批次接到了单色模式（纯色/马赛克）：按所有颜色槽的并集处理，
            # 否则 4D 张量会被当成 (B,H,W) 去插值，直接报维度错
            mask = mask.amax(dim=0)
        if mask is not None and not mask.is_floating_point():
            # 跟踪节点的遮罩批次用 uint8 省内存，单色模式要按 0-1 浮点运算
            mask = mask.float()
        if mask is not None and image is None:
            # 仅遮罩：转灰度 RGB 输出（马赛克模式无图像可像素化，保持灰度输出）
            base = mask.reshape((-1, 1, mask.shape[-2], mask.shape[-1]))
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
                    # 纯色：极小张量分配，颜色只有一个 (1,1,1,3)
                    fill = torch.tensor(
                        [r / 255.0, g / 255.0, b / 255.0],
                        dtype=image.dtype,
                        device=image.device,
                    ).view(1, 1, 1, 3)
                # 单次 fma 式 alpha 混合，等价 composite 结果
                composite = image * (1.0 - alpha) + fill * alpha
        else:
            # 两者都空：明确报错提示
            raise ValueError("[小珠光] 图像-蒙版预览缺少输入：image 与 mask 至少连接一个")

        return (composite,)
