import os
import sys
import shutil
import subprocess


def _ensure_ffmpeg_path():
    """把可用的 ffmpeg 目录加入 PATH，保证 subprocess 能按名字找到 ffmpeg。

    优先级：
      1) imageio-ffmpeg 自带静态 ffmpeg（随插件 requirements 自动安装，跨平台，无外部依赖）
      2) 系统 PATH 里已有的 ffmpeg
      3) ComfyUI 目录下的 ffmpeg/bin（老用户本机手动放置，兼容保留）
    """
    exe = None
    try:
        from imageio_ffmpeg import get_ffmpeg_exe
        exe = get_ffmpeg_exe()
    except Exception:
        try:
            exe = shutil.which("ffmpeg")
        except Exception:
            exe = None

    candidates = []
    if exe:
        d = os.path.dirname(os.path.abspath(exe))
        candidates.append(d)
    # ComfyUI 目录 ffmpeg/bin 兼容兜底
    for p in (r"E:\ComfyUI-aki-XZG\ffmpeg\bin", os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "ffmpeg", "bin")):
        if os.path.isdir(p):
            candidates.append(p)

    for d in candidates:
        if d not in os.environ.get('PATH', ''):
            os.environ['PATH'] = d + os.pathsep + os.environ.get('PATH', '')


def _patch_subprocess_encoding():
    if getattr(subprocess, '_xzg_patched', False):
        return
    _orig_Popen_init = subprocess.Popen.__init__

    def _patched_init(self, *args, **kwargs):
        has_text = (
            kwargs.get('text', False)
            or kwargs.get('universal_newlines', False)
            or kwargs.get('encoding') is not None
            or kwargs.get('errors') is not None
        )
        if has_text and kwargs.get('errors') is None:
            kwargs['errors'] = 'replace'
        _orig_Popen_init(self, *args, **kwargs)

    subprocess.Popen.__init__ = _patched_init
    subprocess._xzg_patched = True


def _patch_asyncio_connection_lost():
    """抑制 Windows 上 asyncio 的连接断开噪音报错。

    对端（浏览器/客户端）先复位连接时，事件循环回调
    _ProactorBasePipeTransport._call_connection_lost 里的 socket.shutdown()
    会抛 OSError（常见 WinError 10038 / 10054）。该异常发生在 call_soon 回调中，
    请求处理器无法捕获，asyncio 只会打印
    "Exception in callback _ProactorBasePipeTransport._call_connection_lost"，
    不影响功能，属于已知良性噪音，这里包一层吞掉即可。
    """
    try:
        from asyncio import proactor_events as _pe
    except Exception:
        return
    transport = getattr(_pe, "_ProactorBasePipeTransport", None)
    if transport is None or getattr(transport, "_xzg_patched", False):
        return

    _orig_call_connection_lost = transport._call_connection_lost

    def _patched_call_connection_lost(self, exc):
        try:
            _orig_call_connection_lost(self, exc)
        except (OSError, AttributeError):
            # 原始实现会跳过后面的 sock 关闭，这里补上避免句柄泄漏
            try:
                if self._sock is not None:
                    self._sock.close()
            except Exception:
                pass
            self._sock = None
            self._called_connection_lost = True

    transport._call_connection_lost = _patched_call_connection_lost
    transport._xzg_patched = True


_patch_subprocess_encoding()
_ensure_ffmpeg_path()
_patch_asyncio_connection_lost()


# ---------- 通用：小珠光 aiohttp 路由 handler 安全装饰器 ----------
# 所有 @routes.get/post 注册的 async handler 都应加上 @xzg_safe_handler，
# 这样即便内部抛异常，也会：
#   1) 用 stderr print 完整 traceback（避免只截到 aiohttp.web_protocol.py）
#   2) 返回 HTTP 500 + {error, traceback} JSON，前端能直接看到报错点
import asyncio as _asyncio
import functools as _ft
import traceback as _tb
from aiohttp import web as _xzg_web


def _patch_comfyapi_first_real_override():
    """comfy_api.internal.first_real_override 把普通函数误当绑定方法（读 .__func__），
    导致 V3 节点只要 def execute(self, ...) 是"普通未绑定函数"形式就炸：
      AttributeError: 'function' object has no attribute '__func__'
    这里做一次全局兼容 patch，保证我们及其他 V3 节点均不受影响。
    """
    try:
        from comfy_api import internal as _cai
    except Exception:
        return  # 无 comfy_api 无所谓

    if not hasattr(_cai, "first_real_override"):
        return
    if getattr(_cai.first_real_override, "_xzg_patched", False):
        return

    import inspect as _insp
    from typing import Callable as _C, Optional as _O

    def _unbind(func):
        """取一个 callable 的"底层真函数"。兼容 bound method / classmethod / staticmethod / 普通函数。"""
        if hasattr(func, "__func__"):
            return func.__func__          # bound method / classmethod descriptor
        if isinstance(func, staticmethod):
            return func.__func__
        if isinstance(func, classmethod):
            return func.__func__
        if callable(func):
            return func                   # 普通函数 / 任意 callable，本身就是真函数
        return func

    def _first_real_override_new(cls: type, name: str, *, base: type = None) -> _O[_C]:
        if base is None:
            if not hasattr(cls, "GET_BASE_CLASS"):
                raise ValueError(
                    "base is required if cls does not have a GET_BASE_CLASS; is this a valid ComfyNode subclass?"
                )
            base = cls.GET_BASE_CLASS()
        base_attr = getattr(base, name, None)
        if base_attr is None:
            return None
        base_func = _unbind(base_attr)
        for c in cls.mro():
            if c is base:
                break
            if name in c.__dict__:
                raw = c.__dict__[name]       # 取类 __dict__ 里的"原始描述符"
                func = _unbind(raw)
                if func is not base_func:
                    return getattr(cls, name)
        return None

    _first_real_override_new._xzg_patched = True
    try:
        _cai.first_real_override = _first_real_override_new
        # 若有其它模块已经 from comfy_api.internal import first_real_override，需要顺手修
        try:
            import comfy_api.latest._io as _cio
            if hasattr(_cio, "first_real_override"):
                _cio.first_real_override = _first_real_override_new
        except Exception:
            pass
    except Exception as _e:
        print("[xiaozhuguang] 尝试 patch comfy_api.first_real_override 失败（无影响）：", _e)


_patch_comfyapi_first_real_override()


def xzg_safe_handler(fn):
    """给小珠光自定义 aiohttp 路由 handler 统一兜底异常 + 打完整 traceback。"""

    def _fmt_resp(exc: BaseException, status: int = 500):
        tb_str = "".join(_tb.format_exception(type(exc), exc, exc.__traceback__))
        # 真实返回给前端（含完整 traceback，方便定位）
        try:
            return _xzg_web.json_response(
                {"error": f"{type(exc).__name__}: {exc}", "traceback": tb_str},
                status=status,
            )
        except Exception:
            return _xzg_web.Response(status=500, text=f"{type(exc).__name__}: {exc}\n\n{tb_str}")

    if _asyncio.iscoroutinefunction(fn):
        @_ft.wraps(fn)
        async def _async_wrap(*a, **kw):
            try:
                return await fn(*a, **kw)
            except _xzg_web.HTTPException:
                raise  # aiohttp 自带的 3xx/4xx 正常上抛
            except BaseException as e:
                print(f"[小珠光路由异常] {fn.__name__}: {type(e).__name__}: {e}")
                _tb.print_exc()
                return _fmt_resp(e)

        return _async_wrap
    else:
        @_ft.wraps(fn)
        def _sync_wrap(*a, **kw):
            try:
                return fn(*a, **kw)
            except _xzg_web.HTTPException:
                raise
            except BaseException as e:
                print(f"[小珠光路由异常] {fn.__name__}: {type(e).__name__}: {e}")
                _tb.print_exc()
                return _fmt_resp(e)

        return _sync_wrap


def _safe_dir(fn_name: str, fallback_subdir: str):
    """folder_paths.*_directory() 可能返回 None → 兜底到 ComfyUI/models/<fallback_subdir>，os.path.join 不会炸。"""
    import folder_paths as _fp

    d = getattr(_fp, fn_name)()
    if d:
        os.makedirs(d, exist_ok=True)
        return d
    # 兜底到相对 ComfyUI 根的约定目录
    fallback = os.path.join(getattr(_fp, "models_dir", os.getcwd()), fallback_subdir)
    os.makedirs(fallback, exist_ok=True)
    print(f"[小珠光] folder_paths.{fn_name}() 返回 None，兜底使用: {fallback}")
    return fallback


import torch
import numpy as np
from PIL import Image
import hashlib
import json
import random
import folder_paths

# —— 无额外大依赖的基础节点，直接强导入（炸了就直接暴露真实问题） ——
from .nodes.xzg_get_widget import XiaozhuguangGetWidget
from .nodes.xzg_first_last_frame import XiaozhuguangFirstLastFrame
from .nodes.xzg_duplicate_first_frame import XiaozhuguangDuplicateFirstFrame
from .nodes.xzg_frame_extract import XiaozhuguangFrameExtract
from .nodes.xzg_image_loader import XiaozhuguangImageLoader
from .nodes.xzg_workflow_media_clipboard import XiaozhuguangWorkflowMediaClipboard
from .nodes.xzg_video_loader import XiaozhuguangVideoLoader
from .nodes import xzg_video_compare_cache
from .nodes.xzg_video_batch_loader import XiaozhuguangVideoBatchMerge
from .nodes.xzg_video_loader_lm import XiaozhuguangVideoLoaderLM
from .nodes.xzg_video_loader_davinci import XiaozhuguangVideoLoaderDaVinci
from .nodes.xzg_audio_loader import XiaozhuguangAudioLoader
from .nodes.xzg_audio_loader_davinci import XiaozhuguangAudioLoaderDaVinci
from .nodes.xzg_video_info_reader import XiaozhuguangVideoInfoReader
from .nodes.xzg_video_scheduler import XiaozhuguangVideoScheduler
from .nodes.xzg_video_combine import XiaozhuguangVideoCombine
from .nodes.xzg_video_save_davinci import XiaozhuguangVideoSaveDaVinci
from .nodes.xzg_image_compare import XiaozhuguangImageCompare, XiaozhuguangImageCompareCustom
from .nodes.xzg_image_save import XiaozhuguangImageSave
from .nodes.xzg_image_save_custom import XiaozhuguangImageSaveCustom
from .nodes.xzg_audio_save import XiaozhuguangAudioSaveDaVinci
from .nodes.xzg_audio_save_lite import XiaozhuguangAudioSave
from .nodes.xzg_lazy_check import XiaozhuguangInputLazyCheck
from .nodes.xzg_data_is_empty import XiaozhuguangDataIsEmpty
from .nodes.xzg_bypass_check import XiaozhuguangBypassCheck
from .nodes.xzg_lazy_switch import XiaozhuguangLazySwitch, XiaozhuguangLazySwitch2way
from .nodes.xzg_text_box import XiaozhuguangTextBox, XiaozhuguangTextBoxGod
from .nodes.xzg_batch_prompt_list import XiaozhuguangBatchPromptList
from .nodes.xzg_h3_prompt import XiaozhuguangNinimaxH3Prompt, XiaozhuguangNinimaxH3PromptNoSkill
from .nodes.xzg_qwen_loader import XiaozhuguangQwenModelLoader
from .nodes.xzg_qwen_image21_encode import XiaozhuguangTextEncodeQwenImage21
from .nodes.xzg_minimax_h3_reference import XiaozhuguangMiniMaxH3ReferenceToVideo
from .nodes.xzg_string_to_number import XiaozhuguangStringToNumber
from .nodes.xzg_atbc import XiaozhuguangATBC, XiaozhuguangATBCV2
from .nodes.xzg_atr import XiaozhuguangATR, XiaozhuguangATRV2
from .nodes.xzg_image_crop import XiaozhuguangImageCrop
from .nodes.xzg_image_restore import XiaozhuguangImageRestore
from .nodes.xzg_face_align import XiaozhuguangFaceAlign
from .nodes.xzg_image_split_merge import XiaozhuguangImageSplitter, XiaozhuguangImageMerger
from .nodes.xzg_seed import XiaozhuguangSeed
from .nodes.xzg_batch_count import XiaozhuguangBatchCount
from .nodes.xzg_list_count import XiaozhuguangListCount
from .nodes.xzg_image_from_list import XiaozhuguangImageFromList
from .nodes.xzg_loop import (
    NODE_CLASS_MAPPINGS as _LOOP_NODES,
    NODE_DISPLAY_NAME_MAPPINGS as _LOOP_NAMES,
)
from .nodes.xzg_batch_image_getter import (
    XiaozhuguangBatchListGetter,
    XiaozhuguangLegacyImageListGetter,
    XiaozhuguangLegacyMaskListGetter,
)
from .nodes.xzg_big_display import XiaozhuguangBigDisplay
from .nodes.xzg_memory_cleanup import XiaozhuguangMemoryCleanup
from .nodes.xzg_api_translate import XiaozhuguangAPITranslate, XiaozhuguangLocalTranslate
from .nodes.xzg_mask_invert import XiaozhuguangMaskInvert
from .nodes.xzg_image_mask_convert import XiaozhuguangImageMaskConvert
from .nodes.xzg_yolo_mask import XiaozhuguangYoloMask
from .nodes.xzg_mask_cleanup_repair import XiaozhuguangMaskCleanupRepair
from .nodes.xzg_mask_block_edges import XiaozhuguangMaskBlockEdges
from .nodes.xzg_image_size import XiaozhuguangImageSize
from .nodes.xzg_color_match_fast import XiaozhuguangColorMatchFast
from .nodes.xzg_color_adjust import XiaozhuguangColorAdjust
# —— 小珠光视频颜色矫正（完全复刻自 ComfyUI-BlueBox 的 Video Color Calibrator，自包含无外部依赖）——
from .nodes.xzg_video_color_calibrator import XiaozhuguangVideoColorCalibrator
from .nodes.xzg_image_mask_preview import XiaozhuguangImageMaskPreview
from .nodes.xzg_image_scale_aspect import XiaozhuguangImageScaleByAspectRatioV2
# —— 小珠光VFI（合并自 ComfyUI-GIMM-VFI 的模型加载 + 插值；依赖宿主插件，内部惰性导入）——
from .nodes.xzg_vfi import XiaozhuguangVFI
# —— Star Upscale 2.6（完全集成自 ComfyUI-TopazStarlight，显示名 star_upscale）——
from .nodes.xzg_star_upscale import StarUpscale
# —— 小珠光 BrushNet 复刻节点（CutForInpaint / BlendInpaint，完全复刻自 ComfyUI-BrushNet，仅依赖 torch/torchvision）——
from .nodes.xzg_brushnet_inpaint import BlendInpaint, CutForInpaint
# —— 小珠光 · 系统监控悬浮窗（GPU/CPU/内存实时状态，含 /xzg/system_monitor_stats 接口）——
from .nodes import xzg_monitor  # 仅注册监控接口，系统监控通过前端独立提供，不作为工作流节点

# ============ 小珠光 LongCat 离线 TTS（建模库已移植到本插件内部，无需外部插件） ============
# 原插件 ComfyUI-LongCat-AudioDIT-TTS 的 audiodit/ 建模包与 loader/model_cache 工具
# 已移植到本插件内部（_xzg_audiodit/、nodes/xzg_longcat_loader.py、nodes/xzg_longcat_model_cache.py），
# 本节点不再依赖外部插件，可独立运行。
#
# 核心特性：
#   1) 严格离线扫描 ComfyUI/models/audiodit/ 下的本地模型目录（不显示 "xxx (auto download)" 虚项）
#   2) 不会调用 huggingface_hub.snapshot_download；缺少模型/tokenizer 时给出清晰报错
#   3) transformers / safetensors 等大依赖缺失时静默跳过，不影响其它节点
#   4) 默认启用（老用户无感知，节点一直可见）。
#      启动阶段「缺失模型/tokenizer」已从 WARNING 降级为「首次执行节点时 INFO 级一次性提示」，
#      不用 TTS 的用户启动日志同样干净；若明确不需要此节点，可设置
#      XZG_DISABLE_AUDIODIT=1 完全关闭（节点不注册、模块不导入）。
_AUDIODIT_NODES: dict[str, tuple[type, str]] = {}
try:
    from .nodes.xzg_audiodit_loader import is_audiodit_enabled
    _AUDIODIT_ENABLED = is_audiodit_enabled()
except Exception:
    _AUDIODIT_ENABLED = True  # 读不到开关时按默认启用，兼容老用户

if _AUDIODIT_ENABLED:
    try:
        from .nodes.xzg_audiodit_tts import XzgAudioDiTVoiceCloneTTS
        _AUDIODIT_NODES["XzgAudioDiTVoiceCloneTTS"] = (
            XzgAudioDiTVoiceCloneTTS,
            "小珠光 LongCat",
        )
    except Exception as _audiodit_init_err:
        # 导入失败（缺依赖/配置）：降级为 info 级，不用 WARNING 刷屏
        import sys as _sys
        print(
            "[小珠光AudioDiT] 导入 TTS 节点失败（可能缺少 transformers / safetensors / torch 等依赖）：",
            f"{_audiodit_init_err}",
            file=_sys.stdout,
        )
        _AUDIODIT_NODES = {}
# XZG_DISABLE_AUDIODIT=1 时：整个 AudioDiT 模块不导入，节点列表不出现，启动阶段完全静默


# ============ 懒编码路由：右键保存真实分辨率图时，才临时编码全分辨率 PNG ============
try:
    from server import PromptServer
    from aiohttp import web
    from .nodes.xzg_image_save import REAL_STORE, _xzg_composite_checkerboard

    _xzg_save_real_routes = getattr(PromptServer, 'instance', None)
    if _xzg_save_real_routes is not None:
        _xzg_save_real_routes = _xzg_save_real_routes.routes
    else:
        # 兜底：空 decorator，仅让后续代码不出错
        class _Nop:
            def post(self, p):
                def deco(fn): return fn
                return deco
        _xzg_save_real_routes = _Nop()

    @_xzg_save_real_routes.post("/xzg_copy_image_clipboard")
    @xzg_safe_handler
    async def xzg_copy_image_clipboard(request):
        from .xzg_windows_clipboard import is_local_clipboard_request, copy_windows_image
        if not is_local_clipboard_request(request):
            return web.json_response({"error": "原生剪贴板仅允许本机同源访问"}, status=403)
        if os.name != "nt":
            return web.json_response({"error": "原生图片剪贴板仅支持 Windows"}, status=501)
        try:
            data = await request.json()
            token = data.get("token")
            index = int(data.get("index", 0))
            images = REAL_STORE.get(token)
            if not images or index < 0 or index >= len(images) or images[index] is None:
                return web.json_response({"error": "高清原图不可用，请重新执行保存节点"}, status=404)
            image = Image.fromarray(images[index])
        except (ValueError, TypeError, AttributeError):
            return web.json_response({"error": "图片参数无效"}, status=400)
        import asyncio
        try:
            await asyncio.to_thread(copy_windows_image, image)
        except Exception as error:
            return web.json_response({"error": str(error)}, status=500)
        return web.json_response({"copied": True, "native": True})

    @_xzg_save_real_routes.post("/xzg_save_real")
    @xzg_safe_handler
    async def xzg_save_real(request):
        try:
            data = await request.json()
        except Exception:
            return web.json_response({"error": "bad request"}, status=400)

        token = data.get("token")
        try:
            index = int(data.get("index", 0))
        except Exception:
            return web.json_response({"error": "bad index"}, status=400)

        # 格式与质量：统一按保存模式逻辑编码全分辨率文件（png 无损 / jpg 有损 quality）
        # 预览模式与保存模式右键下载行为一致，仅差是否落盘
        fmt = str(data.get("format", "png") or "png").lower()
        if fmt == "jpeg":
            fmt = "jpg"
        if fmt not in ("png", "jpg"):
            fmt = "png"
        try:
            quality = int(data.get("quality", 90))
        except Exception:
            quality = 80
        quality = max(1, min(100, quality))

        store = REAL_STORE.get(token)
        if not store or index < 0 or index >= len(store):
            return web.json_response({"error": "not found"}, status=404)

        arr = store[index]
        if arr is None:
            return web.json_response({"error": "already served"}, status=404)

        output_dir = _safe_dir("get_temp_directory", "temp")
        ext = "png" if fmt == "png" else "jpg"
        fname = "xzg_real_" + "".join(random.choice("abcdefghijklmnopqrstuvwxyz0123456789") for _ in range(12)) + "." + ext
        pil_img = Image.fromarray(arr)
        if fmt == "png":
            # 全分辨率无损 PNG（RGBA 保留 alpha 通道）
            pil_img.save(os.path.join(output_dir, fname), "PNG")
        else:
            # 全分辨率 JPG：与节点保存逻辑一致（JPG 不支持 alpha，RGBA 合成棋盘格后转 RGB）
            if pil_img.mode != "RGB":
                if pil_img.mode == "RGBA":
                    w, h = pil_img.size
                    cell = max(16, min(40, max(w, h) // 32))
                    pil_img = _xzg_composite_checkerboard(pil_img, cell=cell)
                else:
                    pil_img = pil_img.convert("RGB")
            pil_img.save(os.path.join(output_dir, fname), "JPEG", quality=quality, optimize=True)

        # 不销毁数据，允许重复保存（内存由 REAL_STORE 的 100 条上限自动清理）

        return web.json_response({"filename": fname, "subfolder": "", "type": "temp"})

    # ── 目录浏览 API：供「小珠光图像保存-自定义输出」节点前端文件夹选择器使用 ──
    # 入参: { path: str }  空 path → Windows 返回盘符列表；其他平台返回 "/" 内容
    # 出参: { path, dirs:[{name, full_path}], drives:[{name, full_path}], parent, error }
    #       parent 为空字符串表示已到根（盘符列表层），前端据此隐藏"上级目录"按钮
    @_xzg_save_real_routes.post("/xzg_list_dirs")
    @xzg_safe_handler
    async def xzg_list_dirs(request):
        try:
            data = await request.json()
        except Exception:
            return web.json_response({"error": "bad request"}, status=400)
        path = (data.get("path") or "").strip()

        result = {"path": path, "dirs": [], "drives": [], "parent": "", "error": None}

        try:
            if not path:
                # 空 path：Windows 列出盘符，其他平台进入根目录
                if os.name == 'nt':
                    import string as _str
                    drives = []
                    # 桌面放在最前，方便快速跳转
                    try:
                        desktop = os.path.join(os.path.expanduser("~"), "Desktop")
                        if os.path.isdir(desktop):
                            drives.append({"name": "桌面", "full_path": desktop})
                    except Exception:
                        pass
                    for letter in _str.ascii_uppercase:
                        drv = f"{letter}:\\"
                        if os.path.isdir(drv):
                            drives.append({"name": f"{letter}:", "full_path": drv})
                    result["drives"] = drives
                    result["is_root"] = True
                    return web.json_response(result)
                else:
                    path = "/"

            if not os.path.isdir(path):
                result["error"] = f"不是有效目录: {path}"
                return web.json_response(result)

            # 父目录计算
            if os.name == 'nt':
                # Windows：盘符根目录（如 D:\）的父目录应为空（回到盘符列表）
                norm = path.rstrip('\\').rstrip('/')
                if len(norm) == 2 and norm[1] == ':':
                    result["parent"] = ""
                else:
                    parent = os.path.dirname(norm)
                    result["parent"] = parent if parent else ""
            else:
                result["parent"] = "" if path == "/" else (os.path.dirname(path) or "/")

            # 列出子目录（仅目录，不含文件，过滤隐藏目录）
            dirs = []
            try:
                for name in sorted(os.listdir(path)):
                    # 过滤隐藏：Unix 点开头的文件；Windows 隐藏属性
                    if os.name != 'nt' and name.startswith('.'):
                        continue
                    if os.name == 'nt':
                        try:
                            import ctypes
                            attrs = ctypes.windll.kernel32.GetFileAttributesW(os.path.join(path, name))
                            if attrs != -1 and (attrs & 0x2):  # FILE_ATTRIBUTE_HIDDEN
                                continue
                        except Exception:
                            pass
                    full = os.path.join(path, name)
                    try:
                        if os.path.isdir(full):
                            dirs.append({"name": name, "full_path": full})
                    except OSError:
                        continue
            except PermissionError:
                result["error"] = "无权限访问该目录"
            except OSError as e:
                result["error"] = f"读取目录失败: {e}"

            result["dirs"] = dirs
        except Exception as e:
            result["error"] = f"{type(e).__name__}: {e}"

        return web.json_response(result)

    # ── 新建文件夹 API：供文件夹选择器"新建文件夹"按钮使用 ──
    # 入参: { parent: str, name: str }
    # 出参: { path, name, error }
    @_xzg_save_real_routes.post("/xzg_mkdir")
    @xzg_safe_handler
    async def xzg_mkdir(request):
        try:
            data = await request.json()
        except Exception:
            return web.json_response({"error": "bad request"}, status=400)
        parent = (data.get("parent") or "").strip()
        name = (data.get("name") or "").strip()
        if not parent or not name:
            return web.json_response({"error": "parent 和 name 不能为空"})
        if not os.path.isdir(parent):
            return web.json_response({"error": f"父目录不存在: {parent}"})
        # 清理文件夹名称：替换路径分隔符和非法字符
        safe_name = name.replace('/', '_').replace('\\', '_').strip().strip('.')
        # 进一步清理 Windows 非法字符
        for ch in '<>:"|?*\x00':
            safe_name = safe_name.replace(ch, '_')
        if not safe_name:
            return web.json_response({"error": "文件夹名称无效"})
        full_path = os.path.join(parent, safe_name)
        try:
            os.makedirs(full_path, exist_ok=True)
            return web.json_response({"path": full_path, "name": safe_name, "error": None})
        except PermissionError:
            return web.json_response({"error": "无权限创建目录"})
        except OSError as e:
            return web.json_response({"error": f"创建失败: {e}"})

    # ── 常用位置 API：供文件夹选择器顶部"常用位置"快速跳转 ──
    # 返回: { items:[{name, icon, path}], drives:[{name, full_path}] }
    #   items 里包含：桌面 / 文档 / 图片 / ComfyUI输出 等系统常用位置
    #   drives 是当前所有存在的盘符，供前端快捷显示 C/D/E/F
    @_xzg_save_real_routes.post("/xzg_quick_dirs")
    @xzg_safe_handler
    async def xzg_quick_dirs(request):
        items = []
        drives = []

        def _add_if_exists(name, icon, path):
            try:
                if path and os.path.isdir(path):
                    items.append({"name": name, "icon": icon, "path": path})
                    return True
            except Exception:
                pass
            return False

        # Windows 常见用户目录
        if os.name == 'nt':
            home = os.path.expanduser("~")
            _add_if_exists("桌面", "🏠", os.path.join(home, "Desktop"))
            _add_if_exists("文档", "📄", os.path.join(home, "Documents"))
            _add_if_exists("图片", "🖼", os.path.join(home, "Pictures"))
            _add_if_exists("下载", "⬇", os.path.join(home, "Downloads"))
            # OneDrive 桌面（Win11常见）
            try:
                onedrive = os.environ.get("OneDrive") or ""
                if onedrive:
                    _add_if_exists("桌面(OneDrive)", "☁️", os.path.join(onedrive, "Desktop"))
            except Exception:
                pass
            # 盘符列表
            try:
                import string as _str
                for letter in _str.ascii_uppercase:
                    drv = f"{letter}:\\"
                    if os.path.isdir(drv):
                        drives.append({"name": f"{letter}:", "full_path": drv})
            except Exception:
                pass
        else:
            # macOS / Linux
            home = os.path.expanduser("~")
            _add_if_exists("桌面", "🏠", os.path.join(home, "Desktop"))
            _add_if_exists("文档", "📄", os.path.join(home, "Documents"))
            _add_if_exists("图片", "🖼", os.path.join(home, "Pictures"))
            _add_if_exists("下载", "⬇", os.path.join(home, "Downloads"))
            _add_if_exists("Home", "🏠", home)

        # ComfyUI 输出目录（总是优先可用）
        try:
            od = folder_paths.get_output_directory()
            if od:
                items.append({"name": "ComfyUI输出", "icon": "🎬", "path": od})
        except Exception:
            pass

        return web.json_response({"items": items, "drives": drives})
except Exception as _e:
    print("[xiaozhuguang] 注册 /xzg_save_real 路由失败:", _e)


# ============ 小珠光云存储 API：让收藏/工作流元数据跨浏览器会话持久化 ============
# 云平台（晨羽等）浏览器 localStorage 无法跨会话持久化，
# 这里把数据写到 ComfyUI 用户目录磁盘，前端优先读写这里，localStorage 仅做离线兜底。
try:
    import json as _cloud_json
    import tempfile as _cloud_tempfile

    def _xzg_cloud_store_dir():
        try:
            base = folder_paths.get_user_directory()
        except Exception:
            base = os.path.join(os.path.dirname(os.path.abspath(__file__)), "user_data")
        d = os.path.join(base, "xiaozhuguang")
        os.makedirs(d, exist_ok=True)
        return d

    def _xzg_cloud_safe_key(key):
        # 仅允许 [A-Za-z0-9_.-]，防止路径穿越
        if not isinstance(key, str):
            return None
        key = key.strip()
        if not key or len(key) > 128:
            return None
        if not key.replace('.', '').replace('-', '').replace('_', '').isalnum():
            return None
        return key

    def _xzg_favorite_previews_dir(directory):
        return os.path.join(directory, "favorites", "previews")

    def _xzg_cloud_store_paths(key):
        directory = _xzg_cloud_store_dir()
        filename = key + ".json"
        legacy_path = os.path.join(directory, filename)
        if key.startswith("xzg_fav_preview_"):
            return os.path.join(_xzg_favorite_previews_dir(directory), filename), legacy_path
        return (legacy_path,)

    @_xzg_save_real_routes.get("/xzg_cloud_store")
    @xzg_safe_handler
    async def xzg_cloud_store_get(request):
        key = _xzg_cloud_safe_key(request.rel_url.query.get("key", ""))
        if not key:
            return web.json_response({"error": "invalid key"}, status=400)
        for path in _xzg_cloud_store_paths(key):
            try:
                with open(path, "r", encoding="utf-8") as f:
                    data = _cloud_json.load(f)
                return web.json_response({"key": key, "data": data, "found": True})
            except FileNotFoundError:
                continue
            except Exception as e:
                return web.json_response({"key": key, "data": None, "found": False, "error": str(e)})
        return web.json_response({"key": key, "data": None, "found": False})

    @_xzg_save_real_routes.post("/xzg_cloud_store")
    @xzg_safe_handler
    async def xzg_cloud_store_post(request):
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "bad request"}, status=400)
        key = _xzg_cloud_safe_key(body.get("key"))
        if not key:
            return web.json_response({"error": "invalid key"}, status=400)
        data = body.get("data")
        path = _xzg_cloud_store_paths(key)[0]
        temp_path = None
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            fd, temp_path = _cloud_tempfile.mkstemp(dir=os.path.dirname(path), prefix=".xzg_store_", suffix=".tmp")
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                _cloud_json.dump(data, f, ensure_ascii=False, indent=2)
            os.replace(temp_path, path)
            temp_path = None
            return web.json_response({"ok": True})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        finally:
            if temp_path is not None:
                try:
                    os.unlink(temp_path)
                except OSError:
                    pass

except Exception as _cloud_err:
    print("[xiaozhuguang] 注册 /xzg_cloud_store 路由失败:", _cloud_err)


# ============ 小珠光自定义快捷键 API ============
try:
    from collections import deque as _focus_deque

    _xzg_focus_events = _focus_deque(maxlen=200)

    @_xzg_save_real_routes.post("/xzg/focus-diagnostics")
    @xzg_safe_handler
    async def xzg_focus_diagnostics_post(request):
        body = await request.json()
        if not isinstance(body, list) or len(body) > 20:
            return web.json_response({"error": "invalid events"}, status=400)
        for item in body:
            if not isinstance(item, dict):
                continue
            _xzg_focus_events.append({key: str(item.get(key, ""))[:2400]
                                     for key in ("time", "event", "target", "visibility", "stack")})
        return web.json_response({"ok": True})

    @_xzg_save_real_routes.get("/xzg/focus-diagnostics")
    @xzg_safe_handler
    async def xzg_focus_diagnostics_get(request):
        return web.json_response(list(_xzg_focus_events), headers={"Cache-Control": "no-store"})
except Exception as _focus_err:
    print("[xiaozhuguang] 注册焦点诊断路由失败:", _focus_err)

# 快捷键配置持久化在 <ComfyUI>/user/xiaozhuguang/xzg_shortcuts.json，
# 位于插件目录之外，更新/整体替换插件目录时不会丢失；
# 同一台服务器上所有浏览器/会话共享，解决云端环境浏览器 localStorage 丢失问题。
try:
    _xzg_shortcuts_default = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web", "xzg_shortcuts.default.json")
    # 旧版（历史版本）将配置存在插件目录下，需迁移到 user/xiaozhuguang 下
    _xzg_shortcuts_legacy = os.path.join(os.path.dirname(os.path.abspath(__file__)), "xzg_shortcuts.json")

    def _xzg_shortcuts_dir():
        try:
            base = folder_paths.get_user_directory()
        except Exception:
            base = os.path.join(os.path.dirname(os.path.abspath(__file__)), "user_data")
        d = os.path.join(base, "xiaozhuguang")
        os.makedirs(d, exist_ok=True)
        return d

    _xzg_shortcuts_file = os.path.join(_xzg_shortcuts_dir(), "xzg_shortcuts.json")

    def _xzg_shortcuts_merge_defaults():
        # 新增动作仅补充未设置项，避免自动占用用户在 ComfyUI 中配置的按键。
        # key 为空的 action 是用户主动清除的 tombstone，仍计入 existing_actions。
        if not os.path.exists(_xzg_shortcuts_file) or not os.path.exists(_xzg_shortcuts_default):
            return
        try:
            with open(_xzg_shortcuts_file, "r", encoding="utf-8") as f:
                cur = json.load(f)
            with open(_xzg_shortcuts_default, "r", encoding="utf-8") as f:
                dft = json.load(f)
            if not isinstance(cur, dict) or not isinstance(dft, dict):
                return
            cur_list = cur.get("shortcuts", [])
            dft_list = dft.get("shortcuts", [])
            if not isinstance(cur_list, list) or not isinstance(dft_list, list):
                return
            existing_actions = {s.get("action") for s in cur_list if isinstance(s, dict)}
            added = []
            # 遮罩编辑动作从 ComfyUI 原生命令改为图片加载器内部切换。
            # 已有配置通常保存着 open_mask_editor: W；迁移其键位，避免新动作显示为空。
            if "toggle_image_loader_mask" not in existing_actions:
                legacy_mask = next(
                    (s for s in cur_list if isinstance(s, dict) and s.get("action") == "open_mask_editor"),
                    None,
                )
                if legacy_mask:
                    migrated_mask = dict(legacy_mask)
                    migrated_mask["action"] = "toggle_image_loader_mask"
                    migrated_mask["label"] = (
                        f"{'Ctrl+' if migrated_mask.get('ctrl') else ''}"
                        f"{'Shift+' if migrated_mask.get('shift') else ''}"
                        f"{'Alt+' if migrated_mask.get('alt') else ''}"
                        f"{'Meta+' if migrated_mask.get('meta') else ''}"
                        f"{str(migrated_mask.get('key') or '').upper()}"
                    )
                    cur_list.append(migrated_mask)
                    existing_actions.add("toggle_image_loader_mask")
                    added.append("toggle_image_loader_mask (从旧遮罩快捷键迁移)")
            # 删除不再支持的原生遮罩编辑动作，不能让其旧键位残留并占用按键。
            filtered_list = [
                s for s in cur_list
                if not (isinstance(s, dict) and s.get("action") == "open_mask_editor")
            ]
            if len(filtered_list) != len(cur_list):
                cur_list = filtered_list
                added.append("移除旧 open_mask_editor 动作")
            for d in dft_list:
                if not isinstance(d, dict):
                    continue
                action = d.get("action")
                if action and action not in existing_actions:
                    cur_list.append({**d, "key": "", "ctrl": False, "shift": False,
                                     "alt": False, "meta": False, "label": ""})
                    existing_actions.add(action)
                    added.append(action)
            if added:
                cur["shortcuts"] = cur_list
                with open(_xzg_shortcuts_file, "w", encoding="utf-8") as f:
                    json.dump(cur, f, ensure_ascii=False, indent=2)
                print("[xiaozhuguang] 已更新快捷键动作配置:", added)
        except Exception as _merge_err:
            print("[xiaozhuguang] 合并默认快捷键失败:", _merge_err)

    def _xzg_shortcuts_init():
        import shutil
        # 1. 迁移旧版插件目录下的配置到 user/xiaozhuguang（保留用户自定义快捷键）
        if not os.path.exists(_xzg_shortcuts_file) and os.path.exists(_xzg_shortcuts_legacy):
            try:
                shutil.move(_xzg_shortcuts_legacy, _xzg_shortcuts_file)
                print("[xiaozhuguang] 已将快捷键配置迁移至 user/xiaozhuguang/xzg_shortcuts.json")
            except Exception as _mig_err:
                print("[xiaozhuguang] 迁移快捷键配置失败:", _mig_err)
        # 2. 全新安装：不自动绑定按键，保留用户已有的 ComfyUI 快捷键行为。
        # 更新插件：user 下配置已存在则不覆盖，保留用户自定义快捷键
        if not os.path.exists(_xzg_shortcuts_file) and os.path.exists(_xzg_shortcuts_default):
            try:
                with open(_xzg_shortcuts_file, "w", encoding="utf-8") as f:
                    json.dump({"shortcuts": []}, f, ensure_ascii=False, indent=2)
                print("[xiaozhuguang] 已初始化快捷键配置，请在设置中自行绑定按键")
            except Exception as _init_err:
                print("[xiaozhuguang] 初始化快捷键配置失败:", _init_err)
        # 3. 已有用户配置：迁移旧动作，新增动作保持未设置。
        _xzg_shortcuts_merge_defaults()

    _xzg_shortcuts_init()

    @_xzg_save_real_routes.get("/xzg/shortcuts")
    @xzg_safe_handler
    async def xzg_shortcuts_get(request):
        try:
            with open(_xzg_shortcuts_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            return web.json_response({"shortcuts": data.get("shortcuts", []), "found": True})
        except FileNotFoundError:
            return web.json_response({"shortcuts": [], "found": False})
        except Exception as e:
            return web.json_response({"shortcuts": [], "found": False, "error": str(e)})

    @_xzg_save_real_routes.post("/xzg/shortcuts")
    @xzg_safe_handler
    async def xzg_shortcuts_post(request):
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "bad request"}, status=400)
        shortcuts = body.get("shortcuts", [])
        if not isinstance(shortcuts, list):
            return web.json_response({"error": "shortcuts must be a list"}, status=400)
        # 校验每条快捷键结构
        cleaned = []
        for s in shortcuts:
            if not isinstance(s, dict):
                continue
            key = (s.get("key") or "").strip()
            action = s.get("action", "queue_prompt")
            if not isinstance(action, str) or not action.strip():
                continue
            cleaned.append({
                "key": key,
                "ctrl": bool(s.get("ctrl", False)),
                "shift": bool(s.get("shift", False)),
                "alt": bool(s.get("alt", False)),
                "meta": bool(s.get("meta", False)),
                "action": action.strip(),
                "label": s.get("label", "") if key else "",
            })
        try:
            with open(_xzg_shortcuts_file, "w", encoding="utf-8") as f:
                json.dump({"shortcuts": cleaned}, f, ensure_ascii=False, indent=2)
            return web.json_response({"ok": True, "count": len(cleaned)})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    @_xzg_save_real_routes.post("/xzg/reset_persistence")
    @xzg_safe_handler
    async def xzg_reset_persistence_post(request):
        """初始化小珠光 user/xiaozhuguang 下的持久化配置，并载入默认快捷键。"""
        import shutil as _xzg_reset_shutil
        try:
            directory = _xzg_shortcuts_dir()
            removed = 0
            # 只清理根目录和收藏预览目录中的 JSON，不递归处理其他数据。
            for path in (directory, _xzg_favorite_previews_dir(directory)):
                try:
                    with os.scandir(path) as entries:
                        for entry in entries:
                            if entry.is_file(follow_symlinks=False) and entry.name.lower().endswith(".json"):
                                try:
                                    os.remove(entry.path)
                                    removed += 1
                                except FileNotFoundError:
                                    pass
                except FileNotFoundError:
                    pass
            if os.path.isfile(_xzg_shortcuts_default):
                _xzg_reset_shutil.copy2(_xzg_shortcuts_default, _xzg_shortcuts_file)
            return web.json_response({"ok": True, "removed": removed, "shortcutsRestored": os.path.isfile(_xzg_shortcuts_file)})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

except Exception as _sc_err:
    print("[xiaozhuguang] 注册 /xzg/shortcuts 路由失败:", _sc_err)


# ============ 小珠光快剪编辑器 API ============
# 路由注册在 xzg_video_editor_api.py 内部完成（和 xzg_video_loader.py 一样的方式）
# 这里只需导入该模块，触发路由注册
try:
    from .nodes import xzg_video_editor_api  # noqa: F401
except Exception as _ve_err:
    print("[xiaozhuguang] 导入视频编辑器 API 模块失败:", _ve_err)
    import traceback as _ve_tb
    _ve_tb.print_exc()


def tensor_to_pil(tensor):
    result = []
    for i in range(tensor.shape[0]):
        img = tensor[i].cpu().numpy()
        img = (img * 255).clip(0, 255).astype(np.uint8)
        result.append(Image.fromarray(img))
    return result


def save_images_for_preview(images, prefix="xzg_points_"):
    output_dir = folder_paths.get_temp_directory()
    os.makedirs(output_dir, exist_ok=True)
    results = []
    pil_images = tensor_to_pil(images)
    for i, img in enumerate(pil_images):
        filename = f"{prefix}{''.join(random.choice('abcdefghijklmnopqrstuvwxyz') for _ in range(6))}_{i}.png"
        filepath = os.path.join(output_dir, filename)
        img.save(filepath, compress_level=4)
        results.append({
            "filename": filename,
            "subfolder": "",
            "type": "temp"
        })
    return results


class XiaozhuguangPointsEditor:
    """
    小珠光点编辑器
    在图像上标注正面点、负面点和边界框
    """

    state = {
        "last_images_hash": None,
        "cached_preview": None,
    }

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE",),
                "info": ("STRING", {"default": "", "multiline": True}),
            },
            "optional": {
                # 预览像素量（单位：万像素）：100 = 100万像素(1MP)。原图总像素超过该值才等比缩放；0 = 不缩放，用原始尺寸
                "preview_pixels": ("INT", {"default": 100, "min": 0, "max": 10000, "step": 1}),
            },
        }

    RETURN_TYPES = ("STRING", "STRING", "BOXES", "INT")
    RETURN_NAMES = ("positive_coords", "negative_coords", "bbox", "frame_index")
    FUNCTION = "execute"
    CATEGORY = "小珠光/视频"
    OUTPUT_NODE = False  # 下游需要标注结果时才读取图像和生成预览。

    def execute(self, image, info, preview_pixels=100):
        positive_coords = None
        negative_coords = None
        bboxes = []
        frame_index = 0

        # 像素量语义：单位万像素，100 = 100万像素(1MP)。原图总像素超过 preview_pixels*10000 才等比缩至该像素量，否则保留原图（0 = 永不缩放）
        _, height, width, _ = image.shape
        orig_pixels = width * height
        target_pixels = preview_pixels * 10000
        needs_scaling = preview_pixels > 0 and orig_pixels > target_pixels
        scale = ((target_pixels / orig_pixels) ** 0.5) if needs_scaling else 1.0
        scale_factor = 1.0 / scale   # 预览坐标 → 原图坐标 的反向放大倍数

        if info != '':
            try:
                info_data = json.loads(info)
            except json.JSONDecodeError:
                info_data = None

            if info_data is not None:
                positive_coords = info_data.get("positive_coords", None)
                negative_coords = info_data.get("negative_coords", None)
                box = info_data.get("bbox", None)
                frame_index = info_data.get("frame_index", 0)

                if needs_scaling:
                    if positive_coords is not None:
                        positive_coords = [{"x": coord["x"] * scale_factor, "y": coord["y"] * scale_factor} for coord in positive_coords]
                    if negative_coords is not None:
                        negative_coords = [{"x": coord["x"] * scale_factor, "y": coord["y"] * scale_factor} for coord in negative_coords]

                bbox_list = []
                if box is not None and len(box) > 0:
                    for i in box:
                        if needs_scaling:
                            x = i['x'] * scale_factor
                            y = i['y'] * scale_factor
                            w = i['w'] * scale_factor
                            h = i['h'] * scale_factor
                        else:
                            x = i['x']
                            y = i['y']
                            w = i['w']
                            h = i['h']
                        bbox_list.append([x, y, x + w, y + h])

                # 输出结构化列表：每个框一个元素 [x1, y1, x2, y2]，像素坐标取整
                bboxes = [[round(v) for v in box] for box in bbox_list]

                if positive_coords is not None:
                    positive_coords = json.dumps(positive_coords, ensure_ascii=False)
                if negative_coords is not None:
                    negative_coords = json.dumps(negative_coords, ensure_ascii=False)

        preview_images = image
        if needs_scaling:
            new_height = int(height * scale)
            new_width = int(width * scale)
            pil_images = tensor_to_pil(image)
            resized_pil = [img.resize((new_width, new_height), Image.LANCZOS) for img in pil_images]
            preview_images = torch.from_numpy(np.stack([np.array(img).astype(np.float32) / 255.0 for img in resized_pil]))

        images_hash = hashlib.md5(preview_images.cpu().numpy().tobytes()).hexdigest()
        rescale_hash = f"{images_hash}_{preview_pixels}"

        if 'last_images_hash' in self.state and self.state['last_images_hash'] == rescale_hash:
            preview_str = self.state['cached_preview']
            is_init = False
        else:
            preview = save_images_for_preview(preview_images)
            preview_str = json.dumps(preview, ensure_ascii=False)
            self.state['last_images_hash'] = rescale_hash
            self.state['cached_preview'] = preview_str
            is_init = True

        return {
            "ui": {
                "preview": [{"preview_str": preview_str, "is_init": is_init}]
            },
            "result": (
                positive_coords if positive_coords is not None else "[]",
                negative_coords if negative_coords is not None else "[]",
                bboxes,
                frame_index,
            )
        }


class XZGPointsEditorLoadPreview(XiaozhuguangPointsEditor):
    """Explicit editor execution only; ordinary workflows remain demand-driven."""

    OUTPUT_NODE = True
    CATEGORY = "小珠光/内部"
    DEPRECATED = True


class _SelectorAnyType(str):
    """与 CR Text 的 any_type 同构：允许输出连接到任意下游端口。"""
    def __ne__(self, __value: object) -> bool:
        return False


_selector_any_type = _SelectorAnyType("*")


class XiaozhuguangSelector:
    """
    小珠光标签选择器
    通过点击按钮选择标签，输出对应的整数值
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "label": ("STRING", {"default": "0"}),
                "_xz_settings": ("STRING", {"default": "", "multiline": True}),
            },
        }

    # 与 CR Text 一致：使用 AnyType 通配端口；自定义项实际返回原始 STRING。
    RETURN_TYPES = (_selector_any_type,)
    RETURN_NAMES = ("value",)
    FUNCTION = "select"
    CATEGORY = "小珠光/逻辑"

    def select(self, label, _xz_settings=""):
        # 设置面板可为每个按钮定义输出内容。空值保持旧行为，继续输出按钮编号的 INT。
        try:
            settings = json.loads(_xz_settings) if _xz_settings else {}
            outputs = settings.get("outputs", {}) if isinstance(settings, dict) else {}
            custom = outputs.get(str(label)) if isinstance(outputs, dict) else None
            if custom is not None and str(custom).strip() != "":
                return (str(custom),)
        except (TypeError, ValueError, json.JSONDecodeError):
            pass
        try:
            val = int(label)
            return (val,)
        except (ValueError, TypeError):
            return (0,)




class XiaozhuguangBooleanSelector:
    """
    小珠光布尔选择器
    开关切换 True/False，支持自定义外观
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "boolean_value": ("BOOLEAN", {"default": False}),
                "_xz_settings": ("STRING", {"default": "", "multiline": True}),
            },
        }

    RETURN_TYPES = ("BOOLEAN",)
    RETURN_NAMES = ("boolean",)
    FUNCTION = "execute"
    CATEGORY = "小珠光/逻辑"

    def execute(self, boolean_value, _xz_settings=""):
        return (boolean_value,)


class XiaozhuguangBoolNot:
    """
    小珠光反向布尔
    输入布尔值，输出反向布尔值
    输入 true 输出 false，输入 false 输出 true
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "boolean": ("BOOLEAN", {"forceInput": True}),
            },
        }

    RETURN_TYPES = ("BOOLEAN",)
    RETURN_NAMES = ("inverted_boolean",)
    FUNCTION = "execute"
    CATEGORY = "小珠光/逻辑"

    def execute(self, boolean):
        return (not boolean,)


class XiaozhuguangDataBlock:
    """
    小珠光数据阻断
    开关开启时数据通过，关闭时阻断输出 None
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "输入": ("*", {}),
                "传输数据": ("BOOLEAN", {"default": True}),
            },
        }

    RETURN_TYPES = ("*",)
    RETURN_NAMES = ("输出",)
    FUNCTION = "execute"
    CATEGORY = "小珠光/逻辑"

    @classmethod
    def VALIDATE_INPUTS(cls, input_types):
        return True

    def execute(self, 传输数据, 输入=None):
        if 传输数据:
            return (输入,)
        else:
            return (None,)


class XiaozhuguangCompareDataBlock:
    """
    小珠光比较大小-数据阻断
    比较输入整数与设定值的大小关系，大于/等于/小于时传输数据，否则阻断输出 None
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "输入": ("*", {}),
                "输入整数": ("INT", {"default": 0, "min": -999999, "max": 999999, "step": 1, "forceInput": True}),
                "比较方式": (["大于", "等于", "小于"], {"default": "大于"}),
                "比较值": ("INT", {"default": 0, "min": -999999, "max": 999999, "step": 1}),
            },
        }

    RETURN_TYPES = ("*",)
    RETURN_NAMES = ("输出",)
    FUNCTION = "execute"
    CATEGORY = "小珠光/逻辑"

    @classmethod
    def VALIDATE_INPUTS(cls, input_types):
        return True

    def execute(self, 输入整数, 比较方式, 比较值, 输入=None):
        # 确保比较值是整数
        try:
            val = int(比较值)
        except (ValueError, TypeError):
            return (None,)

        # 确保输入整数有效
        try:
            input_val = int(输入整数)
        except (ValueError, TypeError):
            return (None,)

        if 比较方式 == "大于":
            if input_val > val:
                return (输入,)
        elif 比较方式 == "等于":
            if input_val == val:
                return (输入,)
        elif 比较方式 == "小于":
            if input_val < val:
                return (输入,)

        return (None,)


class XiaozhuguangTitle:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {}}

    RETURN_TYPES = ()
    OUTPUT_NODE = False
    FUNCTION = "execute"
    CATEGORY = "小珠光/其他"

    def execute(self):
        return ()


class XiaozhuguangNumberSwitch:
    """
    小珠光编号切换
    通过选择器在多个任意类型数据之间切换输出
    选择器 0-49 对应输入口 值0~值49
    值输入为惰性输入：仅计算被选中编号的上游工作流，其余编号的上游不执行
    """

    @classmethod
    def INPUT_TYPES(cls):
        optional = {}
        for i in range(50):
            optional[f"value{i}"] = ("*", {"lazy": True})
        return {
            "required": {
                "select": ("INT", {"default": 0, "min": 0, "max": 49, "step": 1, "display": "number", "forceInput": True}),
            },
            "optional": optional,
        }

    RETURN_TYPES = ("*",)
    RETURN_NAMES = ("output",)
    FUNCTION = "switch"
    CATEGORY = "小珠光/逻辑"

    def check_lazy_status(self, select, **kwargs):
        # 参考 easy-use anythingIndexSwitch 的惰性实现：
        # 连接但尚未求值的惰性输入，此时传入 None，返回 [key] 请求引擎只求值该编号的上游支路
        # 未连接的输入不在 kwargs 中，不能请求，否则执行引擎会报 NodeInputError
        # 已求值但值本身为 None 时引擎会过滤掉该请求（不会死循环），直接进入 switch
        try:
            select = min(max(int(select), 0), 49)
        except (TypeError, ValueError):
            return None
        key = f"value{select}"
        if key in kwargs and kwargs[key] is None:
            return [key]
        return None

    def switch(self, select, **kwargs):
        try:
            select = min(max(int(select), 0), 49)
        except (TypeError, ValueError):
            select = 0
        val = kwargs.get(f"value{select}")
        return (val,)




class AnyType(str):
    def __ne__(self, __value: object) -> bool:
        return False

any_type = AnyType("*")


class XiaozhuguangUniversalSlider:
    """
    小珠光万能滑条
    支持浮点 / 整数双模式切换，右键切换类型
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "value": ("FLOAT", {
                    "default": 0.50,
                    "min": -999999,
                    "max": 999999,
                    "step": 0.01,
                    "display": "slider",
                }),
            },
            "hidden": {
                "output_type": (["float", "int"], {"default": "float"}),
            },
        }

    RETURN_TYPES = (any_type,)
    RETURN_NAMES = ("output",)
    FUNCTION = "execute"
    CATEGORY = "小珠光/其他"

    def execute(self, value, output_type="float"):
        processed_value = round(float(value), 10)
        if output_type == "int":
            return (int(round(processed_value)),)
        else:
            return (processed_value,)

    @classmethod
    def IS_CHANGED(cls, value, output_type="float"):
        processed_value = round(float(value), 10)
        if output_type == "int":
            return int(round(processed_value))
        return processed_value


class _LegacyYoloMask(XiaozhuguangYoloMask):
    DEPRECATED = True


# 旧版视频加载/保存节点：功能已并入对应「化神级」节点，节点菜单中默认隐藏（DEPRECATED），
# 仅用于兼容旧工作流/API（前端打开旧工作流时会自动升级为化神级节点）。
# 注意：别名直接继承旧类而不是化神级，避免旧 API 提示词缺少化神级新增的必填控件而校验失败。
class _LegacyVideoLoader(XiaozhuguangVideoLoader):
    DEPRECATED = True


class _LegacyVideoLoaderLM(XiaozhuguangVideoLoaderLM):
    DEPRECATED = True


class _LegacyVideoSave(XiaozhuguangVideoCombine):
    DEPRECATED = True


class _LegacyAudioLoader(XiaozhuguangAudioLoader):
    DEPRECATED = True


class _LegacyAudioSave(XiaozhuguangAudioSave):
    DEPRECATED = True


class XZGExecuteSelected:
    """Temporary sink for a selected intermediate node. No preview or file writes."""
    CATEGORY = "_for_testing"
    OUTPUT_NODE = True
    RETURN_TYPES = ()
    FUNCTION = "consume"
    INPUT_IS_LIST = True

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"value": (any_type,)}}

    def consume(self, value):
        return ()


NODE_CLASS_MAPPINGS = {
    "XZGExecuteSelected": XZGExecuteSelected,
    "XiaozhuguangAPITranslate": XiaozhuguangAPITranslate,
    "XiaozhuguangLocalTranslate": XiaozhuguangLocalTranslate,
    "XiaozhuguangPointsEditor": XiaozhuguangPointsEditor,
    "XZGPointsEditorLoadPreview": XZGPointsEditorLoadPreview,
    "XiaozhuguangSelector": XiaozhuguangSelector,
    "XiaozhuguangBooleanSelector": XiaozhuguangBooleanSelector,
    "XiaozhuguangBoolNot": XiaozhuguangBoolNot,
    "XiaozhuguangDataBlock": XiaozhuguangDataBlock,
    "XiaozhuguangCompareDataBlock": XiaozhuguangCompareDataBlock,
    "XiaozhuguangTitle": XiaozhuguangTitle,
    "XiaozhuguangNumberSwitch": XiaozhuguangNumberSwitch,
    "XiaozhuguangUniversalSlider": XiaozhuguangUniversalSlider,
    "XiaozhuguangGetWidget": XiaozhuguangGetWidget,
    "XiaozhuguangFirstLastFrame": XiaozhuguangFirstLastFrame,
    "XiaozhuguangDuplicateFirstFrame": XiaozhuguangDuplicateFirstFrame,
    "XiaozhuguangFrameExtract": XiaozhuguangFrameExtract,
    "XiaozhuguangImageLoader": XiaozhuguangImageLoader,
    "XiaozhuguangWorkflowMediaClipboard": XiaozhuguangWorkflowMediaClipboard,
    "XiaozhuguangVideoLoader": _LegacyVideoLoader,
    "XiaozhuguangVideoBatchMerge": XiaozhuguangVideoBatchMerge,
    "XiaozhuguangVideoLoaderLM": _LegacyVideoLoaderLM,
    "XiaozhuguangVideoLoaderDaVinci": XiaozhuguangVideoLoaderDaVinci,
    "XiaozhuguangAudioLoader": _LegacyAudioLoader,
    "XiaozhuguangAudioLoaderDaVinci": XiaozhuguangAudioLoaderDaVinci,
    "XiaozhuguangVideoInfoReader": XiaozhuguangVideoInfoReader,
    "XiaozhuguangVideoScheduler": XiaozhuguangVideoScheduler,
    "XiaozhuguangVideoCombine": _LegacyVideoSave,
    "XiaozhuguangVideoSaveDaVinci": XiaozhuguangVideoSaveDaVinci,
    "XiaozhuguangImageCompare": XiaozhuguangImageCompare,
    "XiaozhuguangImageCompareCustom": XiaozhuguangImageCompareCustom,
    "XiaozhuguangImageSave": XiaozhuguangImageSave,
    "XiaozhuguangImageSaveCustom": XiaozhuguangImageSaveCustom,
    "XiaozhuguangAudioSaveDaVinci": XiaozhuguangAudioSaveDaVinci,
    "XiaozhuguangAudioSave": _LegacyAudioSave,
    "XiaozhuguangInputLazyCheck": XiaozhuguangInputLazyCheck,
    "XiaozhuguangDataIsEmpty": XiaozhuguangDataIsEmpty,
    "XiaozhuguangBypassCheck": XiaozhuguangBypassCheck,
    "XiaozhuguangLazySwitch": XiaozhuguangLazySwitch,
    "XiaozhuguangLazySwitch2way": XiaozhuguangLazySwitch2way,
    "XiaozhuguangTextBox": XiaozhuguangTextBox,
    "XiaozhuguangTextBoxGod": XiaozhuguangTextBoxGod,
    "XiaozhuguangBatchPromptList": XiaozhuguangBatchPromptList,
    "XiaozhuguangNinimaxH3Prompt": XiaozhuguangNinimaxH3Prompt,
    "XiaozhuguangNinimaxH3PromptNoSkill": XiaozhuguangNinimaxH3PromptNoSkill,
    "XiaozhuguangQwenModelLoader": XiaozhuguangQwenModelLoader,
    "XiaozhuguangTextEncodeQwenImage21": XiaozhuguangTextEncodeQwenImage21,
    "XiaozhuguangMiniMaxH3ReferenceToVideo": XiaozhuguangMiniMaxH3ReferenceToVideo,
    "XiaozhuguangStringToNumber": XiaozhuguangStringToNumber,
    "XiaozhuguangATBC": XiaozhuguangATBC,
    "XiaozhuguangATBCV2": XiaozhuguangATBCV2,
    "XiaozhuguangATR": XiaozhuguangATR,
    "XiaozhuguangATRV2": XiaozhuguangATRV2,
    "XiaozhuguangImageCrop": XiaozhuguangImageCrop,
    "XiaozhuguangImageRestore": XiaozhuguangImageRestore,
    "XiaozhuguangFaceAlign": XiaozhuguangFaceAlign,
    "XiaozhuguangImageSplitter": XiaozhuguangImageSplitter,
    "XiaozhuguangImageMerger": XiaozhuguangImageMerger,
    "XiaozhuguangSeed": XiaozhuguangSeed,
    "XiaozhuguangBatchCount": XiaozhuguangBatchCount,
    "XiaozhuguangListCount": XiaozhuguangListCount,
    "XiaozhuguangImageFromList": XiaozhuguangImageFromList,
    "XiaozhuguangBatchImageGetter": XiaozhuguangLegacyImageListGetter,
    "XiaozhuguangBatchMaskGetter": XiaozhuguangLegacyMaskListGetter,
    "XiaozhuguangBatchListGetter": XiaozhuguangBatchListGetter,
    "XiaozhuguangBigDisplay": XiaozhuguangBigDisplay,
    "XiaozhuguangMemoryCleanup": XiaozhuguangMemoryCleanup,
    "XiaozhuguangMaskInvert": XiaozhuguangMaskInvert,
    "XiaozhuguangImageMaskConvert": XiaozhuguangImageMaskConvert,
    "XiaozhuguangYoloMask": XiaozhuguangYoloMask,
    "XiaozhuguangYoloFaceMask": _LegacyYoloMask,
    "XiaozhuguangMaskCleanupRepair": XiaozhuguangMaskCleanupRepair,
    "XiaozhuguangMaskBlockEdges": XiaozhuguangMaskBlockEdges,
    "XiaozhuguangImageSize": XiaozhuguangImageSize,
    "XiaozhuguangColorMatchFast": XiaozhuguangColorMatchFast,
    "XiaozhuguangColorAdjust": XiaozhuguangColorAdjust,
    "XiaozhuguangVideoColorCalibrator": XiaozhuguangVideoColorCalibrator,
    "XiaozhuguangImageMaskPreview": XiaozhuguangImageMaskPreview,
    "XiaozhuguangImageScaleByAspectRatioV2": XiaozhuguangImageScaleByAspectRatioV2,
    "XiaozhuguangVFI": XiaozhuguangVFI,
    "StarUpscale": StarUpscale,
    "BlendInpaint": BlendInpaint,
    "CutForInpaint": CutForInpaint,
}
NODE_CLASS_MAPPINGS.update({k: v[0] for k, v in _AUDIODIT_NODES.items()})

NODE_DISPLAY_NAME_MAPPINGS = {
    "XiaozhuguangAPITranslate": "小珠光翻译（旧版）",
    "XiaozhuguangLocalTranslate": "小珠光本地翻译",
    "XiaozhuguangSelector": "小珠光选择器-化神级",
    "XiaozhuguangBooleanSelector": "小珠光布尔",
    "XiaozhuguangTextEncodeQwenImage21": "Text Encode Qwen Image 2.1-xzg",
    "XiaozhuguangMiniMaxH3ReferenceToVideo": "MiniMax H3 参考转视频-xzg",
    "XiaozhuguangStringToNumber": "小珠光字符串转整数/浮点/文本",
    "XiaozhuguangBoolNot": "小珠光反向布尔",
    "XiaozhuguangDataBlock": "小珠光数据阻断",
    "XiaozhuguangCompareDataBlock": "小珠光比较大小-数据阻断",
    "XiaozhuguangTitle": "小珠光标题",
    "XiaozhuguangNumberSwitch": "小珠光编号切换",
    "XiaozhuguangUniversalSlider": "小珠光万能滑条",
    "XiaozhuguangPointsEditor": "小珠光点编辑器",
    "XiaozhuguangGetWidget": "小珠光获取控件值",
    "XiaozhuguangFirstLastFrame": "小珠光首尾帧",
    "XiaozhuguangDuplicateFirstFrame": "小珠光帧优化",
    "XiaozhuguangFrameExtract": "小珠光帧提取",
    "XiaozhuguangImageLoader": "小珠光图像加载器-化神级",
    "XiaozhuguangVideoLoader": "小珠光视频加载器",
    "XiaozhuguangVideoBatchMerge": "小珠光视频分段合并",
    "XiaozhuguangVideoLoaderLM": "小珠光视频加载低内存版",
    "XiaozhuguangVideoLoaderDaVinci": "小珠光视频加载-化神级",
    "XiaozhuguangAudioLoader": "小珠光音频加载器",
    "XiaozhuguangAudioLoaderDaVinci": "小珠光音频加载器-化神级",
    "XiaozhuguangVideoInfoReader": "小珠光视频信息读取",
    "XiaozhuguangVideoScheduler": "小珠光场景切点分段",
    "XiaozhuguangVideoCombine": "小珠光合并视频",
    "XiaozhuguangVideoSaveDaVinci": "小珠光视频保存-化神级",
    "XiaozhuguangImageCompare": "小珠光图像对比",
    "XiaozhuguangImageCompareCustom": "小珠光图像对比-化神级",
    "XiaozhuguangImageSave": "小珠光图像保存",
    "XiaozhuguangImageSaveCustom": "小珠光图像保存-化神级",
    "XiaozhuguangAudioSaveDaVinci": "小珠光音频保存-化神级",
    "XiaozhuguangAudioSave": "小珠光音频保存",
    "XiaozhuguangInputLazyCheck": "小珠光输入惰性判断",
    "XiaozhuguangDataIsEmpty": "小珠光数据是否为空",
    "XiaozhuguangBypassCheck": "小珠光绕过判断",
    "XiaozhuguangLazySwitch": "小珠光惰性开关",
    "XiaozhuguangLazySwitch2way": "小珠光惰性开关-双路",
    "XiaozhuguangTextBox": "小珠光文本框",
    "XiaozhuguangTextBoxGod": "小珠光文本框-化神级",
    "XiaozhuguangBatchPromptList": "小珠光批次提示词列表",
    "XiaozhuguangNinimaxH3Prompt": "小珠光提示词-化神级",
    "XiaozhuguangNinimaxH3PromptNoSkill": "小珠光提示词",
    "XiaozhuguangQwenModelLoader": "小珠光 Qwen Model Loader",
    "XiaozhuguangATBC": "ATBC · 高级",
    "XiaozhuguangATBCV2": "小珠光 ·视频跟踪裁剪",
    "XiaozhuguangATR": "ATR · 高级",
    "XiaozhuguangATRV2": "小珠光视频回贴",
    "XiaozhuguangImageCrop": "小珠光图像裁剪",
    "XiaozhuguangImageRestore": "小珠光 图像回贴",
    "XiaozhuguangFaceAlign": "小珠光 Face Align (人脸对齐)",
    "XiaozhuguangImageSplitter": "小珠光 IS (图像分割)",
    "XiaozhuguangImageMerger": "小珠光 IM (图像合并)",
    "XiaozhuguangSeed": "小珠光随机种子",
    "XiaozhuguangBatchCount": "小珠光批次计数",
    "XiaozhuguangListCount": "小珠光列表计数",
    "XiaozhuguangImageFromList": "小珠光批次列表遮罩图像获取",
    "XiaozhuguangBatchImageGetter": "小珠光批次列表图像获取-阻断",
    "XiaozhuguangBatchMaskGetter": "小珠光批次列表遮罩获取-阻断",
    "XiaozhuguangBatchListGetter": "小珠光批次列表获取-阻断",
    "XiaozhuguangBigDisplay": "小珠光展示任意",
    "XiaozhuguangMemoryCleanup": "小珠光显存内存清理",
    "XiaozhuguangMaskInvert": "小珠光反转遮罩极速版",
    "XiaozhuguangImageMaskConvert": "小珠光图像遮罩智能互转",
    "XiaozhuguangYoloMask": "小珠光 YOLO 识别到遮罩",
    "XiaozhuguangYoloFaceMask": "小珠光 YOLO 识别到遮罩",
    "XiaozhuguangMaskCleanupRepair": "小珠光遮罩修复",
    "XiaozhuguangMaskBlockEdges": "小珠光遮罩边缘方格化",
    "XiaozhuguangImageSize": "小珠光获取尺寸",
    "XiaozhuguangColorMatchFast": "小珠光颜色匹配高速版",
    "XiaozhuguangColorAdjust": "小珠光颜色调整",
    "XiaozhuguangVideoColorCalibrator": "小珠光视频颜色矫正",
    "XiaozhuguangImageMaskPreview": "小珠光图像-蒙版预览",
    "XiaozhuguangImageScaleByAspectRatioV2": "小珠光图片缩放高速版",
    "XiaozhuguangVFI": "小珠光VFI防丢帧",
    "StarUpscale": "小珠光star_upscale",
    "BlendInpaint": "小珠光局部重绘（融合）",
    "CutForInpaint": "小珠光局部重绘（裁剪）",
}
NODE_DISPLAY_NAME_MAPPINGS.update({k: v[1] for k, v in _AUDIODIT_NODES.items()})

# ============ \u89c6\u9891\u59ff\u52bf\u7f16\u8f91\u5668\uff08\u7531\u72ec\u7acb comfyui-pose \u63d2\u4ef6\u5e76\u5165\uff09 ============
from ._xzg_pose import NODE_CLASS_MAPPINGS as _XZG_POSE_NODE_CLASS_MAPPINGS
from ._xzg_pose import NODE_DISPLAY_NAME_MAPPINGS as _XZG_POSE_NODE_DISPLAY_NAME_MAPPINGS
NODE_CLASS_MAPPINGS.update(_XZG_POSE_NODE_CLASS_MAPPINGS)
NODE_DISPLAY_NAME_MAPPINGS.update(_XZG_POSE_NODE_DISPLAY_NAME_MAPPINGS)

# ============ 图片姿势工作室（从 VNCCS Pose Studio 完整并入） ============
# Import the vendored package entry point so it registers its pose library,
# capture sync/cache, and SAM3D endpoints alongside the node definition.
from ._xzg_pose.vnccs_pose_studio import NODE_CLASS_MAPPINGS as _VNCCS_POSE_NODE_CLASS_MAPPINGS
NODE_CLASS_MAPPINGS.update(_VNCCS_POSE_NODE_CLASS_MAPPINGS)
NODE_DISPLAY_NAME_MAPPINGS["VNCCS_PoseStudio"] = "小珠光VNCCS姿势编辑器"

WEB_DIRECTORY = "./web"
# 内部辅助工具子包：仅合并其节点注册（导入即注册自身接口路由）
from . import _xzg_tool
NODE_CLASS_MAPPINGS.update(getattr(_xzg_tool, "NODE_CLASS_MAPPINGS", {}))
NODE_DISPLAY_NAME_MAPPINGS.update(getattr(_xzg_tool, "NODE_DISPLAY_NAME_MAPPINGS", {}))

# ============ 视频遮罩手工跟踪 ============
# 缺失 ultralytics 等依赖时静默跳过，不影响其它节点加载
try:
    from . import _xzg_manual_mask_tracking
    NODE_CLASS_MAPPINGS.update(getattr(_xzg_manual_mask_tracking, "NODE_CLASS_MAPPINGS", {}))
    NODE_DISPLAY_NAME_MAPPINGS.update(getattr(_xzg_manual_mask_tracking, "NODE_DISPLAY_NAME_MAPPINGS", {}))
except Exception as _xzg_wm_err:
    import sys as _xzg_wm_sys
    print(
        "[小珠光视频遮罩手工跟踪] 导入节点失败（可能缺少 ultralytics / lap 等依赖）：",
        f"{_xzg_wm_err}",
        file=_xzg_wm_sys.stdout,
    )


from . import workflows
from . import xzg_codex_upload

from .nodes.xzg_lora_manager import XiaozhuguangLoraManager, XiaozhuguangWanLoraManager
NODE_CLASS_MAPPINGS["XiaozhuguangLoraManager"] = XiaozhuguangLoraManager
NODE_DISPLAY_NAME_MAPPINGS["XiaozhuguangLoraManager"] = "小珠光 LoRA 管理加载器"
NODE_CLASS_MAPPINGS["XiaozhuguangWanLoraManager"] = XiaozhuguangWanLoraManager
NODE_DISPLAY_NAME_MAPPINGS["XiaozhuguangWanLoraManager"] = "小珠光 LoRA 管理加载器（Wan）"

NODE_CLASS_MAPPINGS.update(_LOOP_NODES)
NODE_DISPLAY_NAME_MAPPINGS.update(_LOOP_NAMES)

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]

from .xzg_live_video_compare import XZGLiveVideoCompare, XZGWanLiveVideoCompare
NODE_CLASS_MAPPINGS["XZGWanLiveVideoCompare"] = XZGWanLiveVideoCompare
NODE_DISPLAY_NAME_MAPPINGS["XZGWanLiveVideoCompare"] = "小珠光 · Wan采样视频对比 · 参考KJ"
NODE_CLASS_MAPPINGS["XZGLiveVideoCompare"] = XZGLiveVideoCompare
NODE_DISPLAY_NAME_MAPPINGS["XZGLiveVideoCompare"] = "小珠光 · 采样视频对比 · 参考KJ"
