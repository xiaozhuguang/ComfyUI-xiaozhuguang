import base64
import logging
import queue
import threading
import weakref
from functools import wraps
from importlib import import_module
from io import BytesIO
from math import ceil, isfinite, prod, sqrt
from time import perf_counter
from uuid import uuid4

import torch
import torch.nn.functional as F
from PIL import Image
import folder_paths
import comfy.utils
from comfy import model_management
from comfy.patcher_extension import WrappersMP
from comfy.sd import VAE
from comfy.taesd.taesd import Block, Clamp, conv
from latent_preview import VIDEO_TAES, LatentPreviewer
from server import PromptServer

from .xzg_video_compare import prepare_reference

MAX_PREVIEW_FRAMES = 60
MAX_DECODED_FRAMES = 40
PREVIEW_SAMPLES_PER_SECOND = 8
PREVIEW_MAX_SIDE = 640
PREVIEW_QUALITY = 82


def output_frame(latent_index, latent_format):
    if type(latent_format).__name__.startswith("MiniMaxH3"):
        groups, remainder = divmod(latent_index, 5)
        # H3 encodes 1 + 4 + 4 + 4 + 4 frames per block. The per-latent
        # taeh3 preview tracks the final frame of each causal group.
        return groups * 17 + 4 * remainder
    stride = getattr(latent_format, "temporal_downscale_ratio", None)
    if not stride:
        raise ValueError("The model does not describe its temporal scale")
    return latent_index * stride


def load_flat_preview_decoder(weights):
    layers = [Clamp(), conv(*weights["1.weight"].shape[:2][::-1]), torch.nn.ReLU()]
    last_index = max(int(key.split(".", 1)[0]) for key in weights)
    for index in range(3, last_index + 1):
        block = weights.get(f"{index}.conv.0.weight")
        kernel = weights.get(f"{index}.weight")
        if block is not None:
            layers.append(Block(block.shape[1], block.shape[0], f"{index}.pool.0.weight" in weights))
        elif kernel is not None:
            layers.append(conv(kernel.shape[1], kernel.shape[0], bias=f"{index}.bias" in weights))
        else:
            layers.append(torch.nn.Upsample(scale_factor=2))
    model = torch.nn.Sequential(*layers).eval()
    model.load_state_dict(weights)
    device = model_management.vae_device()
    dtype = model_management.vae_dtype(device, [torch.float16, torch.bfloat16])
    model.to(device=device, dtype=dtype)
    def decode(latents):
        if latents.shape[1] != model[1].in_channels:
            raise ValueError("Tiny VAE channel count does not match the video latent")
        return model(latents.to(device=device, dtype=dtype)).movedim(1, -1)

    return decode


def load_preview_decoder(latent_format, selection="auto"):
    if selection == "none":
        return None
    if selection == "auto":
        name = getattr(latent_format, "taesd_decoder_name", None)
        if name not in VIDEO_TAES:
            return None
        selection = next((file for file in folder_paths.get_filename_list("vae_approx")
                          if file.startswith(name)), None)
        if selection is None:
            return None
    path = folder_paths.get_full_path("vae_approx", selection)
    if path is None:
        raise ValueError(f"Preview decoder not found: {selection}")
    weights = comfy.utils.load_torch_file(path)
    for prefix in ("", "taesd_decoder.", "decoder."):
        # LightTAEW shares the first convolutions with flat TAESD, but its
        # temporal growth layers require ComfyUI's native TAEHV decoder.
        if prefix + "7.conv.weight" in weights and prefix + "22.bias" in weights:
            break
        if prefix + "1.weight" in weights and prefix + "3.conv.0.weight" in weights:
            flat = {key[len(prefix):]: value for key, value in weights.items()
                    if key.startswith(prefix) and key[len(prefix):].split(".", 1)[0].isdigit()}
            return load_flat_preview_decoder(flat)
    vae = VAE(weights)
    vae.throw_exception_if_invalid()
    if vae.latent_dim != 3:
        raise ValueError(f"Incompatible video preview decoder: {selection}")
    vae.first_stage_model.show_progress_bar = False
    wan_video = getattr(latent_format, "taesd_decoder_name", "") in ("lighttaew2_1", "lighttaew2_2")

    def decode(latents):
        if latents.shape[1] != vae.latent_channels:
            raise ValueError("Tiny VAE channel count does not match the video latent")
        # Preview samples may be nonconsecutive. Keep them independent so that
        # temporal decoder state never restarts partway through a preview loop.
        return vae.decode(latents.unsqueeze(2))[:, 0]

    decode.wan_video = wan_video
    return decode


def video_latent(x0, latent_shapes):
    if getattr(x0, "is_nested", False):
        x0 = x0.unbind()[0]
    if x0.ndim == 3 and latent_shapes and len(latent_shapes[0]) == 5:
        shape = latent_shapes[0]
        x0 = x0[:, :, :prod(shape[1:])].reshape(shape)
    if x0.ndim != 5:
        raise ValueError("Expected video latents in B×C×T×H×W format")
    return x0[:1]


def _correct_wan_start(rgb):
    # A washed-out first sample can repeat at every loop. Preserve motion and timing.
    if len(rgb) < 3:
        return rgb
    sample = rgb[:3, ::4, ::4].float().mean(-1) * 255
    means = sample.mean((1, 2))
    std = sample.std((1, 2), unbiased=False)
    target = means[1:].mean()
    spread = std[1:].mean()
    if not (means[0] - target > 4 and abs(means[1] - means[2]) < 4
            and 5 < std[0] < spread * 0.93 and abs(std[1] - std[2]) < spread * 0.2):
        return rgb
    normalized = (sample - means[:, None, None]) / std[:, None, None]
    if (normalized[0] * normalized[1]).mean() < 0.8:
        return rgb
    rgb = rgb.clone()
    rgb[0] = ((rgb[0] - means[0] / 255) * (spread / std[0]).clamp(max=1.6)
              + target / 255).clamp(0, 1)
    return rgb


@torch.no_grad()
def preview_pixels(x0, latent_shapes, latent_format, fps, decoder=None, first_frame_only=False):
    x0 = video_latent(x0, latent_shapes)
    # A full tiny-VAE clip decode is far more expensive than a Latent2RGB pass, so it gets a
    # lower frame budget; both paths stay well inside what the sampler can absorb per step.
    limit = MAX_DECODED_FRAMES if decoder is not None else MAX_PREVIEW_FRAMES
    if decoder is None:
        factors = getattr(latent_format, "latent_rgb_factors", None)
        if factors is None:
            raise ValueError("The model does not supply Latent2RGB coefficients")
        reshape = getattr(latent_format, "latent_rgb_factors_reshape", None)
        if reshape is not None:
            x0 = reshape(x0)
    length = x0.shape[2]
    if length < 1:
        raise ValueError("No video latent frames available")
    video_frames = output_frame(length - 1, latent_format) + 1
    count = 1 if first_frame_only else min(
        length, limit, max(16, ceil(video_frames / fps * PREVIEW_SAMPLES_PER_SECOND)))
    indices = [round(i * (length - 1) / max(count - 1, 1)) for i in range(count)]
    latents = x0[0].index_select(1, torch.tensor(indices, device=x0.device)).permute(1, 0, 2, 3)
    timestamps = [output_frame(index, latent_format) / fps for index in indices]
    if decoder is not None:
        preview = []
        for start in range(0, count, 8):
            wan_video = getattr(decoder, "wan_video", False)
            rgb = decoder(latents[start:start + 8])[..., :3]
            if wan_video and start == 0:
                rgb = _correct_wan_start(rgb)
            height, width = rgb.shape[1:3]
            scale = min(1, PREVIEW_MAX_SIDE / max(height, width))
            if scale < 1:
                rgb = F.interpolate(
                    rgb.movedim(-1, 1).float(),
                    size=(max(1, round(height * scale)), max(1, round(width * scale))),
                    mode="bilinear", align_corners=False, antialias=True,
                ).movedim(1, -1)
            pixels = rgb.clamp(0, 1).mul(255).to(torch.uint8).cpu().numpy()
            preview.extend(zip(timestamps[start:start + len(pixels)], pixels))
        return preview

    latents = latents.float()
    height, width = latents.shape[-2:]
    scale = min(1, PREVIEW_MAX_SIDE / max(height, width))
    if scale < 1:
        latents = F.interpolate(latents, size=(max(1, round(height * scale)),
                                               max(1, round(width * scale))),
                                mode="bilinear", align_corners=False)
    weight = latents.new_tensor(factors).T
    bias_values = getattr(latent_format, "latent_rgb_factors_bias", None)
    bias = latents.new_tensor(bias_values) if bias_values is not None else None
    rgb = F.linear(latents.movedim(1, -1), weight, bias)
    pixels = rgb.add_(1).mul_(127.5).clamp_(0, 255).to(torch.uint8).cpu().numpy()

    return list(zip(timestamps, pixels))


def encode_frames(preview):
    frames = []
    for timestamp, pixels_at_index in preview:
        buffer = BytesIO()
        Image.fromarray(pixels_at_index).save(buffer, "JPEG", quality=PREVIEW_QUALITY)
        frames.append({
            "time": timestamp,
            "image": base64.b64encode(buffer.getvalue()).decode("ascii"),
        })
    return frames


class _AsyncPreviewEncoder:
    """Bounded, drop-on-full encoder thread so sampling never waits on JPEG encoding."""

    _STOP = object()

    def __init__(self, max_in_flight=2):
        self._queue = queue.Queue(maxsize=max_in_flight)
        self._active = False
        self._thread = threading.Thread(target=self._run, name="xzg-preview-encoder", daemon=True)
        self._thread.start()

    def submit(self, task):
        try:
            self._queue.put_nowait(task)
            return True
        except queue.Full:
            return False

    def busy(self):
        return self._active or not self._queue.empty()

    def _run(self):
        while True:
            task = self._queue.get()
            if task is _AsyncPreviewEncoder._STOP:
                return
            self._active = True
            try:
                task()
            except Exception:
                logging.warning("XZG preview encoding task failed", exc_info=True)
            finally:
                self._active = False

    def shutdown(self, timeout=5.0):
        try:
            self._queue.put(_AsyncPreviewEncoder._STOP, timeout=timeout)
        except queue.Full:
            pass
        self._thread.join(timeout=timeout)


def _suppressed_preview_image(self, preview_format, x0):
    return None


def suppress_default_previews():
    """Mute core's per-step preview decode: it doubles GPU work against our own decode."""
    patched = []
    try:
        targets = [LatentPreviewer]
        stack = list(LatentPreviewer.__subclasses__())
        while stack:
            cls = stack.pop()
            targets.append(cls)
            stack.extend(cls.__subclasses__())
        for cls in targets:
            if "decode_latent_to_preview_image" in cls.__dict__:
                patched.append((cls, cls.__dict__["decode_latent_to_preview_image"]))
                cls.decode_latent_to_preview_image = _suppressed_preview_image
    except Exception:
        logging.warning("Unable to suppress the default sampler preview", exc_info=True)
    return patched


def restore_default_previews(patched):
    for cls, original in patched:
        try:
            cls.decode_latent_to_preview_image = original
        except Exception:
            pass


_WAN_KEY = "xzg_wan_live_preview"
_hook_lock = threading.Lock()


def _wan_preview_window(ctx):
    """Return reference latent count, source frame origin and leading decoded overlap."""
    skip = int(ctx.get("wananim_decode_ref_latents") or 0)
    pad = int(ctx.get("canvas_expansion_px") or 0)
    if "loop_ref_latents" in ctx:
        start = int(ctx["start"])
        overlap = int(ctx["refert_num"])
        manual = ctx["image_embeds"].get("start_ref_image") is not None
        return int(ctx["loop_ref_latents"]), start - pad - (overlap if manual else 0), overlap if start or manual else 0
    return skip or int(bool(ctx.get("has_ref"))), -pad, 0


def _install_wan_hook(module):
    # Both WanAnimatePlus samplers import prepare_callback at sampling time.
    with _hook_lock:
        original = module.prepare_callback
        if getattr(original, _WAN_KEY, False):
            return

        @wraps(original)
        def prepare(model, steps, *args, **kwargs):
            factory = getattr(model, "model_options", {}).get(_WAN_KEY)
            if factory is None or args or kwargs:
                return original(model, steps, *args, **kwargs)
            try:
                return factory(model, steps)
            except Exception:
                logging.exception("XZG Wan preview unavailable, using original callback")
                return original(model, steps)

        setattr(prepare, _WAN_KEY, True)
        module.prepare_callback = prepare


class XZGLiveVideoCompare:
    CATEGORY = "小烛光/视频"
    RETURN_TYPES = ("MODEL",)
    FUNCTION = "attach"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL",),
                "output_fps": ("FLOAT", {"default": 24, "min": 0.1, "max": 240, "step": 0.01,
                                         "tooltip": "填写参考素材与生成视频共用的帧率。"}),
            },
            "optional": {
                "reference_images": ("IMAGE", {"tooltip": "按批次顺序输入参考帧，也可输入单张图像。"}),
                "tiny_vae": (["auto", "none", *folder_paths.get_filename_list("vae_approx")], {"default": "auto"}),
            },
            "hidden": {"unique_id": "UNIQUE_ID", "dynprompt": "DYNPROMPT"},
        }

    def attach(self, model, output_fps, reference_images=None, unique_id=None, tiny_vae="auto",
               dynprompt=None, model_low=None):
        # Loop/expansion copies run under generated ids; the widget listens on the display id.
        node_id = str(unique_id)
        try:
            if dynprompt is not None:
                node_id = str(dynprompt.get_display_node_id(unique_id))
        except Exception:
            pass
        info = {"source": node_id}
        if reference_images is not None:
            try:
                prepare_reference(reference_images, output_fps, info)
            except Exception:
                logging.exception("Unable to prepare XZG reference video")
                info["message"] = "参考画面准备失败，详情见 ComfyUI 控制台。"
                info["message_en"] = "Unable to prepare the reference. See the ComfyUI console."

        # The model clones can be cached across prompts. Only pair stages from the same execution.
        pending_high = {}

        def build_preview(latent_format, *, wan=False, sigmas=None, callback=None, latent_shapes=None,
                          stage=None, execution=None):
            server = PromptServer.instance
            client_id = getattr(server, "client_id", None)
            run_id = uuid4().hex
            offset = 0
            started = False
            try:
                sigma_curve = [value if isfinite(value) else None
                               for value in sigmas.detach().float().cpu().tolist()]
            except Exception:
                sigma_curve = []

            state = {
                "previous": None,
                "last_step_at": perf_counter() if stage else None,
                "final_event": None,
                "decoder": None,
                "decoder_loaded": False,
                "frames_disabled": False,
                "frames_sent": 0,
                "deltas": {},
                "timings": {},
                "warned": False,
            }

            def send(event):
                try:
                    server.send_sync("xzg_live_video_compare", event, client_id)
                except Exception:
                    logging.debug("Unable to send XZG preview event", exc_info=True)

            def base_event(step, total):
                return {"node_id": node_id, "reference": info, "step": step, "total": total,
                        "stage": stage, "stage_offset": offset,
                        "sigmas": sigma_curve, "run_id": run_id,
                        "deltas": list(state["deltas"].items()),
                        "timings": list(state["timings"].items())}

            def encoder_task(event, pixels):
                try:
                    event["frames"] = encode_frames(pixels)
                except Exception:
                    logging.warning("Unable to encode XZG preview frames", exc_info=True)
                send(event)

            def get_decoder():
                if state["decoder_loaded"]:
                    return state["decoder"]
                state["decoder_loaded"] = True
                try:
                    state["decoder"] = load_preview_decoder(latent_format, tiny_vae)
                except Exception:
                    state["decoder"] = None
                    logging.warning("Unable to load XZG preview VAE; falling back to Latent2RGB",
                                    exc_info=True)
                return state["decoder"]

            def render(latent, first_frame_only):
                try:
                    return preview_pixels(latent, None, latent_format, output_fps, get_decoder(),
                                          first_frame_only=first_frame_only)
                except Exception:
                    if state["decoder"] is None:
                        raise
                    # One bad tiny-VAE decode should degrade to Latent2RGB, not kill previews.
                    state["decoder"] = None
                    logging.warning("XZG preview VAE decode failed; falling back to Latent2RGB",
                                    exc_info=True)
                    return preview_pixels(latent, None, latent_format, output_fps,
                                          first_frame_only=first_frame_only)

            def disable_frames(event, reason):
                if not state["warned"]:
                    state["warned"] = True
                    logging.warning("XZG sampling preview frames unavailable (%s); curves only", reason)
                state["frames_disabled"] = True
                event["message"] = "当前采样无法生成即时预览，详情见 ComfyUI 控制台。"
                event["message_en"] = "Live preview is unavailable for this run. See the ComfyUI console."
                send(event)

            @torch.no_grad()
            def preview_callback(step, x0, x, total, origin=0, overlap=0):
                nonlocal started, run_id, offset
                if callback is not None:
                    callback(step, x0, x, total)
                # WanAnimatePlus may prepare several callbacks before using one.
                if stage and not started:
                    started = True
                    if stage == "high":
                        pending_high.clear()
                    elif execution in pending_high:
                        run_id, offset, previous, deltas, timings = pending_high.pop(execution)
                        state.update(previous=previous, deltas=deltas, timings=timings)
                step += offset
                total += offset
                now = perf_counter()
                last = state["last_step_at"]
                if last is not None:
                    state["timings"][step + 1] = (now - last) * 1000
                state["last_step_at"] = now
                event = base_event(step + 1, total)
                try:
                    current = video_latent(x0, latent_shapes)
                except Exception:
                    disable_frames(event, "non-video latents")
                    return
                cpu = current.detach().to(device="cpu", dtype=torch.float32)
                previous = state["previous"]
                if previous is not None and previous.shape == cpu.shape and cpu.numel():
                    value = ((cpu - previous).norm() / sqrt(cpu.numel())).item()
                    if isfinite(value):
                        state["deltas"][step + 1] = value
                state["previous"] = cpu
                if stage == "high" and step + 1 == total and execution is not None:
                    pending_high[execution] = (run_id, total, cpu, state["deltas"], state["timings"])
                event["deltas"] = list(state["deltas"].items())

                if step + 1 == total and not wan:
                    state["final_event"] = event
                    send(dict(event))
                    return

                if state["frames_disabled"]:
                    send(event)
                    return
                # Never decode just to drop the result: if the encoder is still behind and the
                # widget already shows frames, refresh the curves only for this step.
                final_wan = wan and step + 1 == total
                if not final_wan and state["frames_sent"] and encoder.busy():
                    send(event)
                    return
                try:
                    if step == 0 and not wan and not (origin or overlap):
                        first = render(current, True)
                        encoder.submit(lambda: encoder_task(dict(event), first))
                    pixels = render(current, False)
                    if origin or overlap:
                        pixels = [(t + origin / output_fps, p) for t, p in pixels
                                  if round(t * output_fps) >= max(overlap, -origin)]
                        if not pixels:
                            send(event)
                            return
                except Exception:
                    # render() already retried Latent2RGB, so nothing usable is left for this model.
                    logging.debug("XZG preview frame rendering failed", exc_info=True)
                    disable_frames(event, "no usable preview decoder for this model")
                    return
                if final_wan:
                    encoder_task(event, pixels)
                elif encoder.submit(lambda: encoder_task(dict(event), pixels)):
                    state["frames_sent"] += 1
                else:
                    send(event)

            encoder = _AsyncPreviewEncoder(max_in_flight=2)
            if wan:
                return preview_callback, encoder

            def run(executor, noise, latent_image, sampler, denoise_mask, disable_pbar, seed):
                initial = base_event(0, max(0, len(sigma_curve) - 1))
                try:
                    raw = video_latent(noise, latent_shapes)
                    seed_latent = raw
                    if sigma_curve and sigma_curve[0] is not None:
                        seed_latent = raw * sigma_curve[0]
                        state["previous"] = raw.detach().to(device="cpu", dtype=torch.float32) * sigma_curve[0]
                    encoder_task(initial, render(seed_latent, True))
                    state["frames_sent"] += 1
                except Exception:
                    logging.debug("Unable to render XZG initial preview", exc_info=True)
                    send(initial)

                patched = suppress_default_previews()
                try:
                    result = executor(noise, latent_image, sampler, sigmas, denoise_mask, preview_callback,
                                      disable_pbar, seed, latent_shapes=latent_shapes)
                    final_event = state["final_event"]
                    if final_event is not None:
                        try:
                            final_latent = video_latent(result, latent_shapes)
                            final_latent = latent_format.process_in(final_latent)
                            encoder_task(final_event, render(final_latent, False))
                        except Exception:
                            logging.warning("Unable to render the final XZG sampler output", exc_info=True)
                            disable_frames(final_event, "final sampler output could not be rendered")
                    return result
                finally:
                    encoder.shutdown()
                    restore_default_previews(patched)
                    state["previous"] = None
                    if torch.cuda.is_available():
                        try:
                            torch.cuda.empty_cache()
                        except Exception:
                            pass

            return run

        def sample(executor, noise, latent_image, sampler, sigmas, denoise_mask, callback,
                   disable_pbar, seed, latent_shapes=None):
            try:
                latent_format = executor.class_obj.model_patcher.model.latent_format
            except Exception:
                latent_format = None
            run = build_preview(latent_format, sigmas=sigmas, callback=callback, latent_shapes=latent_shapes)
            return run(executor, noise, latent_image, sampler, denoise_mask, disable_pbar, seed)

        patched = model.clone()
        if self.RETURN_TYPES[0] == "WANVIDEOMODEL":
            from nodes import NODE_CLASS_MAPPINGS
            sampler = NODE_CLASS_MAPPINGS.get("WanAnimatePlus Sampler") or NODE_CLASS_MAPPINGS.get("WanAnimatePlus Samplerv2")
            if sampler is None:
                raise RuntimeError("请先安装并启用 ComfyUI-WanAnimatePlus")
            _install_wan_hook(import_module("latent_preview"))
            _install_wan_hook(import_module(".latent_preview", sampler.__module__.rpartition(".")[0]))

            def factory(patcher, steps, stage=None):
                execution = None
                if stage:
                    from comfy_execution.utils import get_executing_context
                    context = get_executing_context()
                    if context is not None:
                        execution = (context.prompt_id, context.list_index)
                fmt = patcher.model.latent_format
                if isinstance(fmt, type):
                    fmt = fmt()
                progress = comfy.utils.ProgressBar(steps)
                preview, encoder = build_preview(fmt, wan=True, stage=stage, execution=execution)

                def on_step(step, x0, x, total):
                    progress.update_absolute(step + 1, total, None)
                    try:
                        # WanAnimatePlus emits T,C,H,W, including in its chunk loops.
                        latent = x0.transpose(0, 1).unsqueeze(0) if x0.ndim == 4 else x0
                        # WanAnimatePlus doesn't pass trim metadata to the callback.
                        # Read only the calling sampler's current window; never retain its frame.
                        import sys
                        skip = origin = overlap = 0
                        if sys._getframe(1).f_globals.get("__name__") == sampler.__module__:
                            skip, origin, overlap = _wan_preview_window(sys._getframe(1).f_locals)
                        if 0 < skip < latent.shape[2]:
                            latent = latent[:, :, skip:]
                        preview(step, latent, x, total, origin, overlap)
                    except Exception:
                        logging.warning("XZG Wan preview skipped", exc_info=True)

                weakref.finalize(on_step, encoder.shutdown)
                return on_step

            if model_low is None:
                patched.model_options[_WAN_KEY] = factory
                low = patched
            else:
                low = model_low.clone()
                patched.model_options[_WAN_KEY] = lambda m, n: factory(m, n, "high")
                low.model_options[_WAN_KEY] = lambda m, n: factory(m, n, "low")
            return {"ui": {"xzg_video_compare": [info]}, "result": (patched, low)}
        patched.add_wrapper_with_key(WrappersMP.OUTER_SAMPLE, "xzg_live_video_compare", sample)
        return {"ui": {"xzg_video_compare": [info]}, "result": (patched,)}


class XZGWanLiveVideoCompare(XZGLiveVideoCompare):
    RETURN_TYPES = ("WANVIDEOMODEL", "WANVIDEOMODEL")
    RETURN_NAMES = ("模型（单模型 / 高噪）", "低噪模型（可选）")
    DESCRIPTION = "Wan Animate 等单模型工作流只需接第一路输入和输出。未接低噪模型时，两路输出均为第一路模型。双模型按高噪、低噪顺序接入两个 WanAnimatePlus 采样器，高噪采样结果接低噪采样器。"

    @classmethod
    def INPUT_TYPES(cls):
        inputs = super().INPUT_TYPES()
        inputs["required"]["model"] = ("WANVIDEOMODEL", {"tooltip": "必接。单模型工作流接入唯一的模型，双模型工作流接入高噪模型。"})
        inputs["optional"] = {
            "model_low": ("WANVIDEOMODEL", {"tooltip": "可选，接低噪模型后启用双阶段预览"}),
            **inputs["optional"],
        }
        return inputs
