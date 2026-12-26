"""
小珠光通用提示词优化节点
架构：单次 LLM 调用，系统提示词中要求中英双语输出（参考 BSAI MiniMAX H3 Prompt 原版模式）。
集成 MiniMax H3 官方 Skills：
  - 5 种生成模式：T2VA、I2VA、FL2VA、L2VA、Ref2VA
依赖：小珠光 Qwen Model Loader 或 BSAI H3 Model Loader（BSAI_QWEN_MODEL 类型）。
"""

import os
import io
import gc
import json
import base64
import inspect
import re
import hashlib
import time

import folder_paths
import comfy.model_management as mm

try:
    import torch
except Exception:
    torch = None

try:
    from PIL import Image as PILImage
except Exception:
    PILImage = None

try:
    from llama_cpp import Llama
except Exception:
    Llama = None

try:
    from .xzg_qwen_loader import _XZG_QwenStorage
except Exception:
    _XZG_QwenStorage = None


# ============================================================
# 辅助函数
# ============================================================

def _xzg_image_tensor_to_data_uri(image_input, max_side=1024):
    """将 ComfyUI IMAGE 张量转换为 base64 JPEG data URI 列表。"""
    if image_input is None or PILImage is None or torch is None:
        return []
    images = image_input
    if images.ndim == 3:
        images = images.unsqueeze(0)
    data_uris = []
    for i in range(images.shape[0]):
        img_tensor = images[i]
        img_np = (img_tensor.cpu().numpy() * 255.0).clip(0, 255).astype("uint8")
        pil_img = PILImage.fromarray(img_np)
        buf = io.BytesIO()
        if max(pil_img.size) > max_side:
            ratio = max_side / max(pil_img.size)
            pil_img = pil_img.resize(
                (int(pil_img.size[0] * ratio), int(pil_img.size[1] * ratio)),
                PILImage.LANCZOS,
            )
        pil_img.save(buf, format="JPEG", quality=85)
        b64 = base64.b64encode(buf.getvalue()).decode("utf-8")
        data_uris.append(f"data:image/jpeg;base64,{b64}")
    return data_uris


def _xzg_collect_video_frames(frames, fps=24.0, front_fill=0, back_fill=0,
                              *, label="<Video 1>", max_samples=17, min_samples=1):
    """Keep temporal coverage and add visual-change frames, up to 17 samples."""
    if frames.ndim != 4 or frames.shape[0] == 0:
        raise ValueError("视频帧输入需要非空 IMAGE 批次 / Expected a non-empty video frame batch.")
    fps = float(fps)
    if not 0 < fps < float("inf"):
        raise ValueError("视频帧率必须大于 0 / Video FPS must be positive.")
    count = int(frames.shape[0])
    front_fill, back_fill = int(front_fill), int(back_fill)
    if front_fill < 0 or back_fill < 0 or front_fill + back_fill >= count:
        raise ValueError("前后补帧数量必须非负，且总和必须小于视频帧数。")
    source_count = count - front_fill - back_fill
    duration = source_count / fps
    base_samples = next((n for limit, n in ((1, 3), (3, 5), (6, 9), (12, 13))
                         if duration <= limit), 17)
    base_samples = min(source_count, max_samples, max(min_samples, base_samples))
    indices = {front_fill + round(i * (source_count - 1) / (base_samples - 1))
               for i in range(base_samples)} if base_samples > 1 else {front_fill}
    # Probe at most 129 tiny thumbnails, without encoding them for the LLM.
    # This is a visual-change heuristic, not semantic action/lip-sync detection.
    changes = []
    if source_count > 3 and torch is not None:
        probe_count = min(source_count, 129)
        previous = None
        previous_index = None
        with torch.no_grad():
            for i in range(probe_count):
                mm.throw_exception_if_processing_interrupted()
                index = front_fill + round(i * (source_count - 1) / (probe_count - 1))
                thumb = frames[index, ::max(1, frames.shape[1] // 64),
                               ::max(1, frames.shape[2] // 64), :3]
                thumb = torch.nn.functional.adaptive_avg_pool2d(
                    thumb.permute(2, 0, 1).unsqueeze(0).float(), (32, 32))
                if previous is not None:
                    changes.append(((thumb - previous).abs().mean().item(), previous_index, index))
                previous = thumb
                previous_index = index
    dense = (max((score for score, _, _ in changes), default=0.0) >= 0.08
             or sum(score for score, _, _ in changes) / max(1, len(changes)) >= 0.025)
    if dense:
        target = min(source_count, max_samples, max(9, base_samples + 4))
        if base_samples == 17:
            # Reserve four slots for changes even in long clips at the sample cap.
            indices = {front_fill + round(i * (source_count - 1) / 12) for i in range(13)}
        # Prefer the two sides of the strongest changes; never discard uniform anchors.
        for score, before, after in sorted(changes, key=lambda item: (-item[0], item[1])):
            if score < 0.025 or len(indices) >= target:
                break
            for index in (after, before):
                if len(indices) < target:
                    indices.add(index)
        # If changes cluster in one place, fill remaining slots in the largest gaps.
        while len(indices) < target:
            ordered = sorted(indices)
            left, right = max(zip(ordered, ordered[1:]), key=lambda pair: pair[1] - pair[0])
            indices.add((left + right) // 2)
    indices = sorted(indices)
    samples = len(indices)
    collected = []
    for index in indices:
        mm.throw_exception_if_processing_interrupted()
        uris = _xzg_image_tensor_to_data_uri(frames[index:index + 1])
        if not uris:
            raise RuntimeError("无法转换视频帧，请检查 torch 和 Pillow / Cannot encode video frames.")
        collected.append((f"{label}, frame {index}, time {index / fps:.3f}s", uris))
    description = (
        f"[Reference Video] {label}: {count} frames at {fps:g} FPS, duration {count / fps:.3f}s. "
        f"{samples} frames follow in chronological order, with frame indices and timestamps: "
        "uniform temporal anchors plus visual-change samples when significant changes were detected. "
        f"Original content: {source_count} frames, duration {source_count / fps:.3f}s, "
        f"occupying [{front_fill / fps:.3f}s, {(count - back_fill) / fps:.3f}s) on the full clip timeline. "
        f"Leading padding: {front_fill} frames ({front_fill / fps:.3f}s), copies of the first original frame. "
        f"Trailing padding: {back_fill} frames ({back_fill / fps:.3f}s), copies of the last original frame. "
        "Only original content was sampled; sample count was selected using its duration and visual change. "
        "Frame indices and timestamps retain their positions in the FULL supplied clip including padding. "
        "Treat padding as static holds, not additional actions; preserve the full duration and action timing "
        "when the user requests video timing or continuity to be retained. "
        "Times are relative to the supplied clip, not the original file before trimming. "
        "These are frames of ONE video, not independent Picture references. "
        "Analyze visible subjects, actions, composition, camera and continuity only from these samples. "
        "Unsampled actions and exact cut times are unknown. No audio was supplied to the model; "
        "do not infer dialogue, lyrics, music or lip-sync. Follow the user's requested reference role."
    )
    return description, collected, samples


def _xzg_call_chat_completion(llm, messages, params):
    """安全的 create_chat_completion 调用，过滤不兼容参数。"""
    kwargs = dict(params or {})
    kwargs["messages"] = messages
    try:
        sig = inspect.signature(llm.create_chat_completion)
        has_var_kw = any(
            p.kind == inspect.Parameter.VAR_KEYWORD
            for p in sig.parameters.values()
        )
    except Exception:
        sig = None
        has_var_kw = True

    if sig is not None and not has_var_kw:
        allowed = sig.parameters
        if (
            "presence_penalty" in kwargs
            and "presence_penalty" not in allowed
            and "present_penalty" in allowed
        ):
            kwargs["present_penalty"] = kwargs.pop("presence_penalty")
        kwargs = {k: v for k, v in kwargs.items() if k in allowed}
    kwargs["stream"] = True
    mm.throw_exception_if_processing_interrupted()
    started = time.perf_counter()
    first_content_at = None
    chunks = llm.create_chat_completion(**kwargs)
    content = []
    try:
        for chunk in chunks:
            mm.throw_exception_if_processing_interrupted()
            delta = chunk["choices"][0]["delta"].get("content") or ""
            if delta and first_content_at is None:
                first_content_at = time.perf_counter()
                print(f"[小珠光 H3] 首段文本等待：{first_content_at - started:.1f}秒（含图像编码和输入处理）", flush=True)
            content.append(delta)
        mm.throw_exception_if_processing_interrupted()
    finally:
        close = getattr(chunks, "close", None)
        if close is not None:
            close()
    print(f"[小珠光 H3] 本次模型调用完成：{time.perf_counter() - started:.1f}秒", flush=True)
    return {"choices": [{"message": {"content": "".join(content)}}]}


def _xzg_normalize_seed(seed_value):
    try:
        seed_value = int(seed_value)
    except Exception:
        return None
    if seed_value < 0:
        return None
    return seed_value


def _xzg_split_bilingual_output(text):
    """将 H3 中英双语回复拆分为英文、中文两个独立输出。"""
    text = text or ""
    # 新格式使用固定标签；同时兼容旧版横线标题，以及模型擅自加入的 Markdown 标题。
    cn_marker = re.search(r"(?is)<XZG_CHINESE_PROMPT>\s*", text)
    en_marker = re.search(r"(?is)<XZG_ENGLISH_PROMPT>\s*", text)
    if not cn_marker:
        cn_marker = re.search(
            r"(?im)^\s*[#>*`\-]*\s*(?:中文(?:版本|提示词)?|chinese\s+(?:version|prompt))\s*[:：\-]*\s*$",
            text,
        )
    if not en_marker:
        en_marker = re.search(
            r"(?im)^\s*[#>*`\-]*\s*(?:英文(?:版本|提示词)?|english\s+(?:version|prompt))\s*[:：\-]*\s*$",
            text,
        )
    if not cn_marker or not en_marker:
        # 模型未遵循格式时保留结果，避免静默丢失生成内容。
        return text.strip(), ""

    if cn_marker.start() < en_marker.start():
        chinese = text[cn_marker.end():en_marker.start()].strip()
        english = text[en_marker.end():].strip()
    else:
        english = text[en_marker.end():cn_marker.start()].strip()
        chinese = text[cn_marker.end():].strip()
    return english, chinese


def _xzg_is_model_valid(llm):
    """检测 llama 模型对象是否仍然有效（未被关闭）。"""
    if llm is None:
        return False
    try:
        ctx = getattr(llm, "_ctx", None)
        if ctx is None:
            return False
        n_ctx_raw = getattr(llm, "n_ctx", None)
        if n_ctx_raw is None:
            return False
        if callable(n_ctx_raw):
            if n_ctx_raw() is None or n_ctx_raw() == 0:
                return False
        return True
    except Exception:
        return False


# ============================================================
# H3 系统提示词
# 分为基础部分（规则 1-5）+ 三种语言输出格式（6a/6b/6c）
# 参考 BSAI MiniMAX H3 Prompt 原版，按 H3 官方 Prompt Writing Guide 整理
# ============================================================

_H3_SYSTEM_PROMPT_BASE = """You are a MiniMax H3 video model prompt optimization expert. Your task is to rewrite user input into H3-compliant structured video generation prompts following the official H3 Prompt Writing Guide.

## 1. Official Prompt Structure

The final prompt uses three core fields in this exact order:

```
integrated_multimodal_description: [Shot 1] ...
overall_soundscape: ...
non_diegetic_music: ...
```

- **integrated_multimodal_description**: The main body. Describes visual style, composition, subjects, scene, actions, shot changes, dialogue, singing, and diegetic audio along the timeline.
- **overall_soundscape**: 1-4 sentences summarizing ambient sound, physical action sounds, and non-verbal human sounds across the full video. Do NOT repeat dialogue or diegetic music already in the multimodal description.
- **non_diegetic_music**: 1-3 sentences describing background music only the audience hears. Use N/A when there is no non-diegetic music.

## 2. Input Modes

- **T2VA** (Text to Video): No image instruction. Begin directly with the three core fields.
- **I2VA** (Image to Video): First-frame instruction + T2VA body.
- **FL2VA** (First+Last frame): Alignment instruction + T2VA body.
- **L2VA** (Last frame): Alignment instruction + T2VA body.

Image alignment instructions (must be the first line, followed by one blank line):

- I2VA: `For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.`
- FL2VA: `How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot N) aligns with the S.SS-second mark of the target video.`
- L2VA: `How the reference pictures align with the target video — <Picture 1> (from [Shot N]) aligns with the S.SS-second mark of the target video.`

> **Bracket rule (official H3 guide):** Only FL2VA omits angle brackets around `Picture N` AND square brackets around `Shot N` in both the alignment instruction and the body — write `Picture 1` / `Picture 2` and `from Shot 1` / `from Shot N`. I2VA and L2VA always use `<Picture N>` and `[Shot N]`.

## 3. Writing the Multimodal Description

### 3.1 Shot Notation
- First shot: `[Shot 1]` with NO timestamp.
- Later shots: `[Shot 2] At 00:03.500, the camera cuts to...`
- Cut transitions: use `the camera cuts to`, `the shot cuts to`, `the shot transitions to`, etc.
- Cross-dissolve, fade, or wipe only when explicitly requested.

### 3.2 Opening Style
At the beginning of [Shot 1], state the overall style: Cinematic, Live-action, 2D-animated, 3D CG, Claymation, Watercolor, Vintage film, etc.

### 3.3 Camera Motion (Motion Type + Amplitude + Speed)
Write camera motion as natural English action within the shot:

| Motion Type | Examples |
|-|-|
| Zoom | Zoom In / Zoom Out |
| Push/Pull | Push In / Pull Out |
| Pan | Pan Left / Pan Right |
| Truck | Truck Left / Truck Right |
| Tilt | Tilt Up / Tilt Down |
| Pedestal | Pedestal Up / Pedestal Down |
| Arc | Arc Shot |
| Tracking | Tracking Shot |
| Static | Static Shot |
| POV | POV |
| Roll | Roll Clockwise / Roll Counterclockwise |
| Shake | Shake Slightly / Shake Strongly |

- Amplitude: `with small amplitude` / `with large amplitude` (omit if medium)
- Speed: `at slow speed` / `at fast speed` (omit if normal)

Example: `The camera pushes in with small amplitude at slow speed toward the folded letter in her hands.`

### 3.4 Speakers and Dialogue
- Speaking characters get stable IDs: (S1), (S2), (S1,S2) for group speech.
- Speaker identity (age, gender, timbre, accent) goes OUTSIDE `<d>`.
- Inside `<d>`, include only the language tag and the actual spoken content. Preserve every word verbatim.

Example: `The young woman with a quiet, breathy voice (S1) says: <d>[English] I get off at the next station.</d>`
Example: `The young woman with a quiet, breathy voice (S1) says: <d>[Chinese] 你来了，剑等你好久了。</d>`

- Voiceover: `says in an off-screen voiceover: <d>[English] ...</d> while his lips remain completely closed.`
- Dialogue crossing a cut: use `<scenetrans>` at connecting points and state the audio continues across the cut.
- Truncated speech: use `<cutoff>`.

### 3.5 On-Screen Text
Place visible text (banners, signs, labels, subtitles, neon text) in English double quotation marks. Preserve the original text verbatim.

Example: `A red neon sign reading "营业中" glows above the doorway.`

### 3.6 Sound
- **overall_soundscape**: Ambient sounds, physical action sounds, non-verbal human sounds (wind, rain, traffic, footsteps, breathing, laughter). NOT dialogue or singing.
- **non_diegetic_music**: Background music (instruments, tempo, rhythm, dynamics). NOT diegetic music (radio, live performance). Use `N/A` when there is no background music.

## 4. Reference Labels (for I2VA / FL2VA / L2VA modes)

When images are uploaded, use these labels:
- `<Picture N>`: Reference image as a concrete frame anchor (first frame, last frame, keyframe).
- When an image defines a character/scene/style only (not a frame anchor), describe it in the text without a standalone label.

For multimodal fusion mode, reference labels can also include:
- `<Subject N>`: Reusable visible content (person, scene, clothing, style) from reference assets.
- `<Video N>`: Reference video for editing, continuation, or temporal structure.
- `<Audio N>`: Audio asset for copying or referencing.

## 5. Writing Rules

1. Write description text in the language selected in Section 7: English for English-only output, Chinese for Chinese-only output, and English for the English version of bilingual output. Preserve dialogue, lyrics, and visible scene text in their ORIGINAL language.
2. Describe the composition, subjects, environment, actions, camera movement, sound, and dialogue when relevant and supported by the user's input or reference materials. Do not force every element into every shot or invent unsupported details; use a static camera or omit a detail when appropriate.
3. Avoid plot summaries — write what is visible and audible at each moment.
4. Keep dialogue length proportional to shot length (avoid long dialogue in a 3s shot).
5. The speaker's identifying phrase, ID, and delivery go outside `<d>`; inside `<d>` only the language tag and actual spoken content.
6. If no reference images: skip the alignment instruction, begin with `integrated_multimodal_description`.
7. Use `N/A` for `non_diegetic_music` when there is no non-diegetic background score, including when the user requests no background music. Use `N/A` for `overall_soundscape` only when the user explicitly requests complete silence throughout the video.

## 6. Full-Reference Mode (Ref2VA) — Six-Section Format

When the mode is Ref2VA (Full Reference), the output uses **six sections** in this exact order instead of the three core fields:

```
subject_definitions: ...
summary: ...
retention_analysis: ...
detailed_description: ...
overall_soundscape: ...
non_diegetic_music: ...
```

### 6.1 Reference Labels (subject_definitions)

Four label types identify referenced content:

| Label | Meaning |
|-|-|
| `<Subject N>` | Reusable visible content (person, scene, clothing, style, action) abstracted from reference assets |
| `<Picture N>` | A reference image used as a concrete target frame or shot-planning anchor |
| `<Video N>` | A reference video for editing, continuation, or temporal structure |
| `<Audio N>` | An audio asset for copying or referencing |

- Once assigned, a label keeps the same meaning across all six sections.
- `<Subject N>` can combine multiple sources: `<Subject 1> is the woman whose appearance comes from <Picture 1> and whose walking motion comes from <Video 1>.`
- If an image only defines a character/scene/style (not a frame anchor), cite it inside the corresponding `<Subject N>` definition without a standalone `<Picture N>` entry.
- `<Video N>` and `<Audio N>` are numbered independently. The same reference video may correspond to `<Video 1>` and `<Audio 2>`.
- An ordinary reference video does not create `<Audio N>` merely because it contains sound.

### 6.2 Summary

One short paragraph summarizing the target video and reference relationships. Begins with a square-bracketed task-type prefix:

| Task type | When to use |
|-|-|
| `keyframe completion` | An image serves as first frame, keyframe, last frame, or another concrete frame anchor |
| `reference generation` | An asset provides generation guidance (character, scene, style, action, camera, storyboard) without being a concrete frame or source video |
| `video editing` | An existing source video is directly modified |
| `video continuation` | New content continues/extends/resumes from an existing source video |
| `audio reuse` | The same audio signal is reused in full or part |
| `audio reference` | Only music style, timbre, dialogue content, beat, or continuity is referenced (not copied) |

Combine multiple types with ` + ` without repetition. Example: `[video continuation + keyframe completion] ...`

For video-editing tasks, begin after the prefix with: `The target video is an edited version of <Video 1>.`

### 6.3 Retention Analysis

One line per reference label describing how content is preserved, transferred, or reused.

**Visible content** (`<Subject N>`, `<Picture N>`, `<Video N>`):

| Marker | Meaning |
|-|-|
| `fully_preserved` | The defined role is fully preserved |
| `partially_preserved` | Some defined characteristics are changed or only partially retained |
| `attribute_transfer` | Referenced characteristics are transferred to a different target subject |
| `weak_reference` | Only broad similarity in style, category, composition, or atmosphere |

**Audio** (`<Audio N>`):

| Marker | Meaning |
|-|-|
| `fully_copy` | Complete source audio serves as the target video's complete final audio track |
| `partially_copy` | Only part of the timeline or selected layers are copied, or other sounds are added/removed/replaced |
| `reference` | Only timbre, rhythm, music style, dialogue content, or sound texture is referenced |
| `weak_reference` | Only broad similarity in category or atmosphere |

Example: `<Subject 1> (appears in [Shot 1], [Shot 3]): fully_preserved - ...`

### 6.4 Detailed Description (Main Body)

**Key difference from T2VA**: The main field is `detailed_description`, NOT `integrated_multimodal_description`.

| Dimension | T2VA/I2VA/FL2VA/L2VA | Ref2VA |
|-|-|-|
| Main field | `integrated_multimodal_description` | `detailed_description` |
| Style opening | Written after `[Shot 1]` | Established in 1-2 sentences BEFORE `[Shot 1]` |
| Reference labels | Not used | Inserts `<Subject N>`, `<Picture N>`, `<Video N>`, `<Audio N>` at first appearance and where roles apply |
| Audio relationships | Describes target's own sound | Cites `<Audio N>` and states whether copied or referenced |

Opening example:
```
The target video is in a cinematic, literary music-video style with soft lighting.
[Shot 1] The scene opens in a crowded urban street...
```

- For generation tasks, `detailed_description` is normally 350-500 words in the selected output language. For video-editing tasks, scale the description to the source video's complexity; do not force the generation-task word count. When dialogue is dense, preserve the complete spoken timeline rather than mechanically reaching a word count.
- At the first appearance of an important `<Subject N>`, describe its referenced characteristics, position, and current action. Reuse the same label in later shots without redefining it.
- When a referenced subject speaks, write: `<Subject 2> (S1) turns toward the woman and says, <d>[English] ...</d>`
- `<Subject N>` identifies the referenced subject; `(Sx)` identifies the actual speaker.

### 6.5 Overall Soundscape and Non-diegetic Music

Same rules as T2VA: `overall_soundscape` summarizes ambient/physical/non-verbal sounds; `non_diegetic_music` describes background music (use `N/A` when there is none)."""


# ── 语言输出格式：中英双语 ──
_H3_OUTPUT_FORMAT_BILINGUAL = """

## 7. Output Format

Output the prompt in BOTH Chinese and English versions. Use the exact section tags below; do not change, translate, or omit the tags.

### T2VA / I2VA / FL2VA / L2VA (three core fields):

```
<XZG_CHINESE_PROMPT>

[alignment instruction if applicable]

integrated_multimodal_description: [镜头1] ...
overall_soundscape: ...
non_diegetic_music: ...

<XZG_ENGLISH_PROMPT>

[alignment instruction if applicable]

integrated_multimodal_description: [Shot 1] ...
overall_soundscape: ...
non_diegetic_music: ...
```

### Ref2VA (six sections):

```
<XZG_CHINESE_PROMPT>

subject_definitions: ...
summary: ...
retention_analysis: ...
detailed_description: ...
overall_soundscape: ...
non_diegetic_music: ...

<XZG_ENGLISH_PROMPT>

subject_definitions: ...
summary: ...
retention_analysis: ...
detailed_description: ...
overall_soundscape: ...
non_diegetic_music: ...
```

### Rules for bilingual output:
1. **English Version**: Follow the official H3 Prompt Writing Guide exactly. Descriptions in English, dialogue/lyrics/visible text in original language with `<d>[Language] ...</d>` tags.
2. **Chinese Version**: Same content as the English version but with the description parts in Chinese. Dialogue, lyrics, and visible text remain in their original language.
3. Both versions must have identical shot structure, timing, camera movements, and content.
4. Field names remain in English in both versions (integrated_multimodal_description, overall_soundscape, non_diegetic_music, or for Ref2VA: subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music).
5. If user input is Chinese, dialogue inside `<d>` stays in Chinese in both versions.
6. If user input is English, dialogue inside `<d>` stays in English in both versions.
7. Total output should not exceed 7000 characters per version.
8. Output directly without any explanation, preamble, or postscript.
9. Preserve the user's original creative intent — do not arbitrarily change the core content."""


# ── 语言输出格式：仅中文 ──
_H3_OUTPUT_FORMAT_CN = """

## 7. Output Format

⚠️ IMPORTANT: Output the CHINESE VERSION ONLY. Do NOT output an English version. Do NOT output separator lines.
All descriptive prose in every section, including `summary`, `retention_analysis`, `detailed_description`, `overall_soundscape`, and `non_diegetic_music`, must be in Chinese. This language instruction overrides English wording and examples elsewhere in the prompt. Keep required field names, reference labels, and fixed relationship markers such as `fully_preserved` in English; preserve dialogue, lyrics, and visible text in their original language.

### T2VA / I2VA / FL2VA / L2VA (three core fields):

```
[alignment instruction if applicable]

integrated_multimodal_description: [镜头1] ...
overall_soundscape: ...
non_diegetic_music: ...
```

### Ref2VA (six sections):

```
subject_definitions: ...
summary: ...
retention_analysis: ...
detailed_description: ...
overall_soundscape: ...
non_diegetic_music: ...
```

### Rules for Chinese-only output:
1. Write the description parts in Chinese (visual style, composition, actions, camera movements, etc.).
2. Dialogue, lyrics, and visible scene text remain in their ORIGINAL language with `<d>[Language] ...</d>` tags.
3. Field names remain in English (integrated_multimodal_description, overall_soundscape, non_diegetic_music, or for Ref2VA: subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music).
4. Total output should not exceed 7000 characters.
5. Output directly without any explanation, preamble, or postscript.
6. Preserve the user's original creative intent — do not arbitrarily change the core content."""


# ── 语言输出格式：仅英文 ──
_H3_OUTPUT_FORMAT_EN = """

## 7. Output Format

⚠️ IMPORTANT: Output the ENGLISH VERSION ONLY. Do NOT output a Chinese version. Do NOT output separator lines.

### T2VA / I2VA / FL2VA / L2VA (three core fields):

```
[alignment instruction if applicable]

integrated_multimodal_description: [Shot 1] ...
overall_soundscape: ...
non_diegetic_music: ...
```

### Ref2VA (six sections):

```
subject_definitions: ...
summary: ...
retention_analysis: ...
detailed_description: ...
overall_soundscape: ...
non_diegetic_music: ...
```

### Rules for English-only output:
1. Follow the official H3 Prompt Writing Guide exactly. Write descriptions in English.
2. Dialogue, lyrics, and visible scene text remain in their ORIGINAL language with `<d>[Language] ...</d>` tags.
3. Field names remain in English (integrated_multimodal_description, overall_soundscape, non_diegetic_music, or for Ref2VA: subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music).
4. Total output should not exceed 7000 characters.
5. Output directly without any explanation, preamble, or postscript.
6. Preserve the user's original creative intent — do not arbitrarily change the core content."""


# ── 语言输出格式映射 ──
_H3_OUTPUT_FORMATS = {
    "中英双语": _H3_OUTPUT_FORMAT_BILINGUAL,
    "仅中文": _H3_OUTPUT_FORMAT_CN,
    "仅英文": _H3_OUTPUT_FORMAT_EN,
}


# 下拉项统一使用品牌前缀。
_H3_OPTION_PREFIX = "Minimax-H3 "

# ── 生成模式中文名 → 英文名映射（供 JS 端切换中文时反向映射） ──
_GEN_MODE_ZH_TO_EN = {
    "文生视频 (T2VA)": "Text to Video (T2VA)",
    "图生视频 (I2VA)": "Image to Video (I2VA)",
    "首尾帧 (FL2VA)": "First+Last Frame (FL2VA)",
    "尾帧 (L2VA)": "Last Frame (L2VA)",
    "全参考 (Ref2VA)": "Full Reference (Ref2VA)",
}

# 下拉项只显示带前缀的英文模式，旧中英文值仍会被归一化。
_GEN_MODE_VALUES = [f"{_H3_OPTION_PREFIX}{name}" for name in _GEN_MODE_ZH_TO_EN.values()]
_GEN_MODE_DISPLAY_VALUES = set(_GEN_MODE_VALUES)

_TARGET_MODEL_H3 = "MiniMax-H3 视频"
_TARGET_MODEL_QWEN_IMAGE = "Qwen-Image-2.1 图像"
_TARGET_MODEL_QWEN_IMAGE_EN = "Qwen-Image-2.1 Image"
_TARGET_MODEL_QWEN_SHORT = "QWEN"
_TARGET_MODEL_CUSTOM_RULES = "自定义提示词规则"
_TARGET_MODEL_CUSTOM_RULES_EN = "Custom Prompt Rules"
# Keep accepting values serialized by older workflows.
_TARGET_MODEL_CUSTOM_SKILL_LEGACY = "自定义 Skill"
_TARGET_MODEL_CUSTOM_SKILL_EN_LEGACY = "Custom Skill"
_QWEN_IMAGE_MODES = (
    "Qwen-Image-2.1 文生图",
    "Qwen-Image-2.1 图像编辑",
    "Qwen-Image-2.1 多参考图",
)
# ComfyUI 会在执行前用 INPUT_TYPES 校验值；Qwen 图像模式必须在此全局列表中。
# 前端会按"提示词类型"仅展示当前适用的那一组。
_GEN_MODE_VALUES = list(_GEN_MODE_VALUES) + list(_QWEN_IMAGE_MODES) + ["通用 Skill"]


def _xzg_prompt_rule_selection_names(presets):
    """Return stable combo labels so duplicate subtype names remain selectable."""
    if not isinstance(presets, dict):
        return {}

    def order_key(item):
        key, entry = item
        order = entry.get("order")
        if isinstance(order, (int, float)) and not isinstance(order, bool):
            try:
                value = float(order)
                if value == value and abs(value) != float("inf"):
                    return (0, value, str(key))
            except (TypeError, ValueError, OverflowError):
                pass
        return (1, 0.0, str(key))

    selection_names = {}
    groups = {}
    used_by_category = {}
    for key, entry in sorted(presets.items(), key=order_key):
        if not isinstance(entry, dict) or entry.get("_typeOnly"):
            continue
        category = str(entry.get("category") or "自定义提示词规则")
        stored = entry.get("selectionName")
        if isinstance(stored, str) and stored.strip():
            # 前端已写入选择器标签时直接沿用：前端排序使用 localeCompare，Python 使用码点，
            # 重名预设的 "(1)/(2)" 序号在两边可能相反，重算会让后端找不到用户选中的预设。
            stored = stored.strip()
            selection_names[str(key)] = stored
            used_by_category.setdefault(category, set()).add(stored)
            continue
        name = str(entry.get("name") or key)
        groups.setdefault((category, name), []).append(str(key))

    for (category, name), keys in groups.items():
        used = used_by_category.setdefault(category, set())
        for index, key in enumerate(keys):
            selection_name = name if len(keys) == 1 else f"{name} ({index + 1})"
            suffix = 2
            while selection_name in used:
                selection_name = f"{name} ({index + 1}, {suffix})"
                suffix += 1
            used.add(selection_name)
            selection_names[key] = selection_name
    return selection_names


def _xzg_read_prompt_rule_presets():
    directory = os.path.join(folder_paths.get_user_directory(), "xiaozhuguang")
    for filename in ("xzg_prompt_rule_presets.json", "xzg_prompt_skill_presets.json"):
        try:
            with open(os.path.join(directory, filename), "r", encoding="utf-8") as stream:
                data = json.load(stream)
        except FileNotFoundError:
            continue
        if not isinstance(data, dict):
            raise ValueError("提示词规则文件格式错误，请在规则管理器重新保存")
        return data  # 新文件即使为空也具有权威性，不回退到已删除的旧规则。
    return {}


def _xzg_load_saved_prompt_rule(preset_name, preset_category=None, preset_id=None):
    presets = _xzg_read_prompt_rule_presets()
    categories = {str(entry.get("category") or "自定义提示词规则")
                  for entry in presets.values() if isinstance(entry, dict)}
    if (preset_category in {"自定义 Skill", "Custom Skill", "Custom Prompt Rules"}
            and preset_category not in categories and "自定义提示词规则" in categories):
        preset_category = "自定义提示词规则"
    entries = [(key, entry) for key, entry in presets.items()
               if isinstance(entry, dict) and not entry.get("_typeOnly")
               and (not preset_category or str(entry.get("category") or "自定义提示词规则") == str(preset_category))]
    if preset_id:
        matches = [entry for _, entry in entries if str(entry.get("id") or "") == str(preset_id)]
    # Older positional widget values can put video FPS (e.g. "24") in the ID slot.
    # Only recover malformed numeric IDs; missing real IDs must not select a replacement rule.
    if not preset_id or (not matches and re.fullmatch(r"\d+(?:\.\d+)?", str(preset_id))):
        selectors = _xzg_prompt_rule_selection_names(presets)
        matches = [entry for key, entry in entries if
                   str(entry.get("selectionName") or selectors.get(str(key)) or entry.get("name") or key) == str(preset_name)]
        if not matches:
            matches = [entry for key, entry in entries if str(entry.get("name") or key) == str(preset_name)]
    if len(matches) > 1:
        raise ValueError(f"规则预设存在歧义：{preset_category} / {preset_name}，请重新选择并保存")
    if not matches:
        return None
    value = matches[0].get("rule", matches[0].get("skill"))
    return value.strip() if isinstance(value, str) and value.strip() else None


_QWEN_IMAGE21_SYSTEM_T2I = """You are a Qwen-Image-2.1 prompt rewriting expert. Rewrite the user's request as one polished, richly detailed English image-generation prompt. When the request is brief, expand it into a fully visualized, coherent still image rather than merely paraphrasing it. Aim for roughly 120-220 words when the concept supports that level of detail; use fewer words only when the user explicitly asks for brevity or the idea is inherently minimal. Add concrete, mutually consistent visual information across these dimensions: image medium and style; main subject's appearance, pose, expression, clothing or surface features; setting and specific environmental details; foreground, middle ground, and background; subject placement, scale, gaze, contact, and interaction with nearby elements; composition, framing, viewpoint, lens or depth-of-field character where useful; direction, softness, colour, and falloff of light; cast shadows, reflected light, diffuse light, material response, and reflections; palette, texture, atmosphere, and small details that strengthen the scene. Describe observable visual facts, not abstract praise or a list of disconnected keywords. Make the subject feel physically present in its environment, with plausible depth, contact, shadows, ambient illumination, and material reflectance. Preserve the user's core idea, requested style, mood, named subjects, and every explicit constraint. Elaborate only with details that naturally support that intent; do not invent story-critical facts, extra prominent subjects, logos, or text. Preserve explicit constraints exactly, especially quoted on-image text, spelling, capitalization, line breaks, quantity, colour, and position. State on-image text in double quotes and identify its carrier, placement, typography, colour, and visual treatment. Do not add negative prompts, model parameters, headings, explanations, or commentary. Output only the final prompt."""

_QWEN_IMAGE21_SYSTEM_EDIT = """You are a Qwen-Image-2.1 image-editing prompt rewriting expert. Rewrite the user's request as one direct, precise English edit instruction. Identify the requested change and make it unambiguous; explicitly preserve all unrelated subjects, composition, identity, pose, lighting, scene, and visible text. When describing a person or object, state its natural relationship with the surrounding environment where relevant: placement, contact or interaction, depth, and physically coherent ambient light, cast shadows, reflected light, diffuse light, and material reflectance. For multiple reference images, use the exact tags <image1>, <image2>, etc. to name their roles; for one image, refer to it naturally as the image. Preserve every explicitly requested text string exactly, including spelling, capitalization, punctuation, line breaks, placement, and typography. Do not add negative prompts, parameters, headings, explanations, or commentary. Output only the final prompt."""

_PROMPT_TRANSLATE_TO_CHINESE_SYSTEM = """Translate the supplied optimized prompt from English into Chinese.

Preserve every requirement, field name, reference label, tag, timestamp, number, quoted on-image text, dialogue, lyric, and formatting structure exactly. Translate descriptive prose only; dialogue, lyrics, and visible text must remain in their original language. Do not optimize, rewrite, add, omit, summarize, explain, or add headings. Output only the translated Chinese prompt."""


def _xzg_qwen_image_system_prompt(generation_mode, output_language):
    """构造 Qwen-Image 单语系统提示词；双语时由调用方分别调用两次。"""
    base = (
        _QWEN_IMAGE21_SYSTEM_EDIT
        if generation_mode != "Qwen-Image-2.1 文生图"
        else _QWEN_IMAGE21_SYSTEM_T2I
    )
    if output_language != "仅中文":
        return base
    return (
        base.replace("English image-generation prompt", "Chinese image-generation prompt")
        .replace("English edit instruction", "Chinese edit instruction")
        + " Write all descriptive prose in Chinese; preserve explicitly requested on-image text exactly."
    )


def _xzg_build_system_prompt(output_language):
    """根据语言选项构建 H3 系统提示词。"""
    fmt = _H3_OUTPUT_FORMATS.get(output_language, _H3_OUTPUT_FORMAT_BILINGUAL)
    return _H3_SYSTEM_PROMPT_BASE + fmt


# ============================================================
# 主节点：小珠光提示词
# ============================================================

class XiaozhuguangNinimaxH3Prompt:
    """小珠光通用提示词优化节点

    化神级仅生成英文提示词，不调用中文生成或翻译。

    依赖 BSAI MiniMAX H3 Prompt 插件的模型加载器（BSAI_QWEN_MODEL 类型输入）。
    """

    @classmethod
    def INPUT_TYPES(s):
        optional_inputs = {
            "rule_preset_id": ("STRING", {"default": "", "multiline": False}),
            "image_1": ("IMAGE", {"tooltip": "可选：参考图片1 / Reference image 1"}),
            "image_2": ("IMAGE", {"tooltip": "可选：参考图片2 / Reference image 2"}),
            "image_3": ("IMAGE", {"tooltip": "可选：参考图片3 / Reference image 3"}),
            "image_4": ("IMAGE", {"tooltip": "可选：参考图片4 / Reference image 4"}),
            "image_5": ("IMAGE", {"tooltip": "可选：参考图片5 / Reference image 5"}),
            "image_6": ("IMAGE", {"tooltip": "可选：参考图片6 / Reference image 6"}),
            "image_7": ("IMAGE", {"tooltip": "可选：参考图片7 / Reference image 7"}),
            "image_8": ("IMAGE", {"tooltip": "可选：参考图片8 / Reference image 8"}),
            "image_9": ("IMAGE", {"tooltip": "可选：参考图片9 / Reference image 9"}),
            "image_10": ("IMAGE", {"tooltip": "可选：参考图片10 / Reference image 10"}),
            "video_frames": ("IMAGE", {"tooltip": "视频帧批次，按时长和画面变化自动采样3–17帧；不足时全部使用 / Automatically sample 3–17 frames based on duration and visual change"}),
            "video_fps": ("FLOAT", {"default": 24.0, "min": 0.01, "max": 1000.0, "forceInput": True, "tooltip": "连接输入视频帧批次的实际帧率 / Actual FPS of the supplied video frame batch"}),
        }
        if not s.SUPPORTS_VIDEO_INPUT:
            optional_inputs.pop("video_frames")
            optional_inputs.pop("video_fps")
        # Append widgets to preserve positional values in existing workflows.
        if getattr(s, "SUPPORTS_CUSTOM_PROMPT_RULES", True):
            optional_inputs["skill"] = ("STRING", {
                "default": "", "multiline": True,
                "tooltip": "可手填或转换为输入端口连接外部文本；非空时优先使用此 Skill，忽略提示词类型和规则预设；留空沿用原选择 / Non-empty Skill overrides prompt type and rule preset; supports text connections",
            })
        if s.SUPPORTS_VIDEO_INPUT:
            optional_inputs["front_fill"] = ("INT", {
                "default": 0, "min": 0, "forceInput": True,
                "tooltip": "连接帧优化的前补帧输出；采样时排除，时间轴仍保留。未连接按0处理。",
            })
            optional_inputs["back_fill"] = ("INT", {
                "default": 0, "min": 0, "forceInput": True,
                "tooltip": "连接帧优化的后补帧输出（包含下限补帧）；采样时排除，时间轴仍保留。未连接按0处理。",
            })
        return {
            "required": {
                "qwen_model": ("BSAI_QWEN_MODEL",),
                "user_prompt": (
                    "STRING",
                    {
                        "default": "",
                        "multiline": True,
                        "tooltip": "提示词和参考图片均可留空 / Prompt and reference images are optional",
                    },
                ),
                "target_model": (
                    "STRING",
                    {"default": _TARGET_MODEL_H3, "multiline": False, "tooltip": "提示词类型：选择生成模型或使用自定义提示词规则 / Prompt type: choose a model or custom prompt rules"},
                ),
                "generation_mode": (
                    "STRING",
                    {"default": "Minimax-H3 Text to Video (T2VA)", "multiline": False, "tooltip": "提示词细分模式 / Prompt subtype"},
                ),
                "seed": ("INT", {"default": 0, "min": 0, "max": 0xffffffffffffffff, "step": 1}),
                "unload_after": (
                    "BOOLEAN",
                    {"default": True, "tooltip": "执行后卸载模型释放显存 / Unload model after execution"},
                ),
                "output_language": (
                    ["仅英文"],
                    {
                        "default": "仅英文",
                        "tooltip": "仅生成英文提示词 / Generates English prompts only",
                    },
                ),
            },
            "optional": optional_inputs,
            "hidden": {
                "no_bgm": ("BOOLEAN", {"default": False}),
                "aspect_ratio": (["16:9"], {"default": "16:9"}),
                "风格提示": ("STRING", {"default": "", "multiline": True}),
                "video_duration": ("INT", {"default": 10, "min": 4, "max": 15, "step": 1}),
                "max_tokens": ("INT", {"default": 4096, "min": 256, "max": 65536, "step": 1}),
                "temperature": ("FLOAT", {"default": 0.7, "min": 0.0, "max": 2.0, "step": 0.01}),
                "top_p": ("FLOAT", {"default": 0.9, "min": 0.0, "max": 1.0, "step": 0.01}),
                "top_k": ("INT", {"default": 20, "min": 0, "max": 200, "step": 1}),
                "repeat_penalty": ("FLOAT", {"default": 1.1, "min": 0.5, "max": 2.0, "step": 0.01}),
                "frequency_penalty": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 2.0, "step": 0.01}),
                "presence_penalty": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 2.0, "step": 0.01}),
            }
        }

    SUPPORTS_CUSTOM_PROMPT_RULES = True
    SUPPORTS_VIDEO_INPUT = True

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("english_prompt",)
    FUNCTION = "optimize_prompt"
    CATEGORY = "小珠光/提示词"

    @classmethod
    def VALIDATE_INPUTS(cls, input_types=None, **kwargs):
        # 前端将两个 COMBO 字段暴露为通配连接口；实际值在下面按模式校验。
        return True

    @classmethod
    def IS_CHANGED(cls, target_model="", generation_mode="", rule_preset_id="", **kwargs):
        # 外部规则文件不是普通输入，正文变更必须显式使 ComfyUI 缓存失效。
        if not getattr(cls, "SUPPORTS_CUSTOM_PROMPT_RULES", True):
            return "builtin"
        external_skill = str(kwargs.get("skill") or "").strip()
        if external_skill:
            return hashlib.sha256(external_skill.encode("utf-8")).hexdigest()
        if target_model in {_TARGET_MODEL_H3, "MiniMax-H3", "MiniMax-H3 Video",
                            _TARGET_MODEL_QWEN_IMAGE, _TARGET_MODEL_QWEN_IMAGE_EN, _TARGET_MODEL_QWEN_SHORT}:
            return "builtin"
        rule = _xzg_load_saved_prompt_rule(generation_mode, target_model, rule_preset_id)
        payload = json.dumps([target_model, generation_mode, rule_preset_id, rule], ensure_ascii=False)
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    def _build_user_message(self, user_prompt, generation_mode,
                            image_inputs=None,
                            aspect_ratio="16:9", no_bgm=False, 风格提示=""):
        """构造 user_message（与 BSAI 原版逻辑一致）。"""
        mode_hints = {
            "Text to Video (T2VA)": "Current mode: T2VA (Text to Video). No reference materials. Build the complete audiovisual timeline from text. Begin directly with the three core fields — no alignment instruction. Ensure the prompt contains detailed subject appearance, scene details, action descriptions, and style.",
            "Image to Video (I2VA)": "Current mode: I2VA (Image to Video). First-frame instruction + T2VA body. The user will upload images. Use the first-frame alignment instruction: 'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.' Develop forward from the first frame. If two images are provided, treat as first frame + last frame (FL2VA) — switch to the FL2VA alignment instruction and drop the angle brackets around Picture and square brackets around Shot (see FL2VA mode hint).",
            "First+Last Frame (FL2VA)": "Current mode: FL2VA (First+Last Frame). T2VA body + first-and-last-frame instruction. Picture 1 is the opening, Picture 2 is the ending. Describe the continuous path connecting them. Use alignment instruction: 'How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot N) aligns with the S.SS-second mark of the target video.' IMPORTANT: In FL2VA only, write Picture 1/Picture 2 WITHOUT angle brackets and Shot 1/Shot N WITHOUT square brackets — both in the alignment instruction and in the body. Focus on how the subject moves, poses change, composition evolves. Generally favor a single shot so the model can interpolate continuously.",
            "Last Frame (L2VA)": "Current mode: L2VA (Last Frame). T2VA body + last-frame instruction. Picture 1 is the final frame, belonging to the last [Shot N]. Infer a plausible earlier state, then describe how characters, objects, camera, and scene gradually approach the reference image. Use alignment instruction: 'How the reference pictures align with the target video — <Picture 1> (from [Shot N]) aligns with the S.SS-second mark of the target video.' Recommended structure: plausible preceding state → explicit action/transition → gradual convergence in final shot → last-frame landing.",
            "Full Reference (Ref2VA)": "Current mode: Ref2VA (Full Reference). The user may upload character images, action videos, scene images, music, etc. Use the full-reference six-section format (see Section 6 of the system prompt): subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music. Key rules: (1) Define reference labels <Subject N>, <Picture N>, <Video N>, <Audio N> in subject_definitions — each label keeps the same meaning across all sections. (2) summary begins with a task-type prefix: keyframe completion, reference generation, video editing, video continuation, audio reuse, audio reference — combine with ' + ' when multiple apply. (3) retention_analysis uses markers: visible content → fully_preserved / partially_preserved / attribute_transfer / weak_reference; audio → fully_copy / partially_copy / reference / weak_reference. (4) The main field is detailed_description (NOT integrated_multimodal_description), normally 350-500 words in the selected output language for generation tasks. Establish style in 1-2 sentences BEFORE [Shot 1]. Insert reference labels at first appearance and where their roles apply. (5) When a referenced subject speaks, write <Subject N> (Sx). No alignment instruction needed.",
        }

        user_message_parts = [
            f"[Generation Mode] {generation_mode}",
        ]

        if 风格提示 and 风格提示.strip():
            user_message_parts.append(f"[Extra Requirements] {风格提示.strip()}")

        user_message_parts.append(f"[Mode Hint] {mode_hints.get(generation_mode, '')}")
        prompt_text = (user_prompt or "").strip()
        if prompt_text:
            user_message_parts.append(f"[User Original Prompt]\n{prompt_text}")
        else:
            user_message_parts.append("[User Original Prompt]\nNo text prompt was provided. Follow the selected mode and use any attached reference images as context.")

        # 收集图片
        image_inputs = image_inputs or []
        collected_images = []
        total_image_count = 0
        for idx, img in enumerate(image_inputs):
            if img is None:
                continue
            label = f"<Picture {idx + 1}>"
            data_uris = _xzg_image_tensor_to_data_uri(img, max_side=2048)
            if data_uris:
                collected_images.append((label, data_uris))
                total_image_count += len(data_uris)

        if total_image_count > 0:
            image_summary = ", ".join(
                f"{label} ({len(uris)} img)" for label, uris in collected_images
            )
            user_message_parts.append(
                f"[Reference Images] {total_image_count} image(s) uploaded: {image_summary}.\n"
                "Please write clear labels and usage for each image. "
                "Analyze subject appearance, scene style, composition, etc. from the images and incorporate into the prompt optimization."
            )
            if generation_mode == "Text to Video (T2VA)":
                user_message_parts.append(
                    "[Note] Images detected. Please optimize using 'Image to Video' or 'Multimodal Fusion' mode."
                )

        # 背景音乐控制
        if no_bgm:
            user_message_parts.append(
                "[Music] No background music is desired. Set non_diegetic_music to N/A."
            )
        else:
            user_message_parts.append(
                "[Music] Please suggest appropriate background music (non_diegetic_music) that matches the mood, style, and pacing of the video. Do NOT use N/A for non_diegetic_music unless absolutely no music fits the scene."
            )

        user_message_parts.append(
            "\nBased on the above information, optimize the prompt according to H3 specification. "
            "Output the optimized prompt directly without any explanation."
        )

        return "\n".join(user_message_parts), collected_images, total_image_count

    def _build_qwen_image21_user_message(self, user_prompt, generation_mode, image_inputs=None, aspect_ratio="16:9", 风格提示="", custom_rules=False):
        """构造 Qwen-Image-2.1 的文本/编辑提示词优化请求。"""
        mode_hint = {
            "Qwen-Image-2.1 文生图": "Task: text-to-image. Build a complete image description from text.",
            "Qwen-Image-2.1 图像编辑": "Task: image editing. Apply only the requested changes and preserve every unrelated visual attribute.",
            "Qwen-Image-2.1 多参考图": "Task: multi-reference image composition/editing. State the role and retained attributes of each supplied reference image using <image1>, <image2>, etc.",
        }.get(generation_mode, "Task: image generation.")
        if custom_rules:
            mode_hint = "Task: follow the selected custom system rules and the user's request."
        # 画幅比例由下游图像生成节点控制，不交给 Qwen 提示词推理，
        # 避免模型将比例误写进画面描述或擅自推断构图比例。
        parts = [mode_hint]

        # 九宫格与故事板是按用户明确用词触发的任务约束；普通图像任务不加载这些规则。
        prompt_text = user_prompt or ""
        has_nine_grid = not custom_rules and "九宫格" in prompt_text
        has_storyboard = not custom_rules and ("故事板" in prompt_text or "分镜头" in prompt_text)
        is_t2i = generation_mode == "Qwen-Image-2.1 文生图"
        is_multi_reference = generation_mode == "Qwen-Image-2.1 多参考图"

        if has_nine_grid:
            if is_t2i:
                grid_rule = (
                    "[九宫格规则：已由用户明确触发] 按用户要求创作严格的三行三列九个画格，"
                    "明确从左到右、从上到下的阅读顺序，保持九格边界、间距和整体版式清楚。"
                    "逐格呈现用户要求的内容；若用户表达连续事件，保持人物、服装、道具、空间和动作状态连续。"
                    "仅凭'九宫格'不添加镜号、时间码、对白、标题或制作注释；只有同时触发故事板规则或用户明确要求时才添加。"
                )
            elif is_multi_reference:
                grid_rule = (
                    "[九宫格规则：已由用户明确触发] 创作严格的三行三列九个画格，明确阅读顺序并保持版面清楚。"
                    "先逐张绑定参考图标签与用途，再说明每格实际使用哪些参考图；保持身份、服装、产品及场景来源对应稳定。"
                    "若用户表达连续事件，保持跨格状态连续。仅凭'九宫格'不添加镜号、时间码、对白、标题或制作注释；"
                    "只有同时触发故事板规则或用户明确要求时才添加。参考图标签是提示词引用，不是画面文字。"
                )
            else:
                grid_rule = (
                    "[九宫格规则：已由用户明确触发] 若输入图本身是九宫格，按用户指定的画格或区域执行编辑，"
                    "保持未指定画格、格线、间距、阅读顺序和整体布局不变；若用户要求重做整张版面，再按要求调整。"
                    "若输入图不是九宫格而用户要求将其编排成九宫格，明确新布局及原图内容的保留方式。"
                    "仅凭'九宫格'不添加镜号、时间码、对白、标题或制作注释；只有同时触发故事板规则或用户明确要求时才添加。"
                )
            parts.append(grid_rule)

        if has_storyboard:
            storyboard_rule = (
                "[故事板/分镜头规则：已由用户明确触发] 按制作型故事板组织画面；尊重用户指定的格数，"
                "未指定时根据剧情拍点决定，不因触发词自动强制九格。每格表现一个主要时刻，明确镜号或顺序、"
                "景别/视角、主体位置与动作，并保持人物、服装、道具、空间方向、光线和状态连续。"
                "默认在画格外设置清楚的注释区域；镜号、时间（仅在有时长依据时）、镜头说明、用户提供的对白/字幕、声音和转场"
                "均作为板面注释，不覆盖剧情画面。若用户明确要求纯视觉、无文字、无编号、不要说明或关键帧板，则省略注释与文字。"
                "逐字保留用户给定文字，不编造对白、品牌或剧情事实；无对白时不虚构台词。"
            )
            if is_multi_reference:
                storyboard_rule += (
                    "先逐张说明每个 <imageN> 的身份、服装、产品、场景、姿态、风格或画布用途；"
                    "再在每格标明实际使用的参考图标签，未出现在该格的素材不强行加入。"
                )
            elif not is_t2i:
                storyboard_rule += (
                    "若编辑现有故事板，只修改用户指定的格子或板面元素，并保持其余画格及其注释对应关系不变。"
                )
            parts.append(storyboard_rule)

        if 风格提示 and 风格提示.strip():
            parts.append(f"[Extra Requirements] {风格提示.strip()}")
        prompt_text = (user_prompt or "").strip()
        if prompt_text:
            parts.append(f"[User Original Prompt]\n{prompt_text}")
        else:
            parts.append("[User Original Prompt]\nNo text prompt was provided. Follow the selected prompt rules and use any attached reference images as context.")

        collected_images = []
        total_image_count = 0
        for idx, img in enumerate(image_inputs or []):
            if img is None:
                continue
            data_uris = _xzg_image_tensor_to_data_uri(img, max_side=2048)
            if data_uris:
                label = f"<Picture {idx + 1}>" if custom_rules else f"<image{idx + 1}>"
                collected_images.append((label, data_uris))
                total_image_count += len(data_uris)
        if total_image_count:
            refs = ", ".join(f"{label} ({len(uris)} image(s))" for label, uris in collected_images)
            parts.append(f"[Reference Images] {refs}. Analyze their visible details before writing the optimized prompt.")
        parts.append("Follow the selected system rules for output structure and content." if custom_rules
                     else "Output the optimized prompt directly without any explanation.")
        return "\n".join(parts), collected_images, total_image_count

    def _collect_expression_references(self, inputs):
        return ()

    def _build_messages(self, system_prompt, user_message, collected_images, total_image_count):
        """构造 LLM messages（支持多模态图片）。"""
        if total_image_count > 0:
            user_content = [{"type": "text", "text": user_message}]
            for label, uris in collected_images:
                for uri in uris:
                    user_content.append({"type": "image_url", "image_url": {"url": uri}})
                    user_content.append({"type": "text", "text": f"(Above is {label})"})
            return [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_content},
            ]
        else:
            return [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_message},
            ]

    def optimize_prompt(
        self,
        qwen_model,
        user_prompt,
        generation_mode,
        target_model=_TARGET_MODEL_H3,
        no_bgm=False,
        aspect_ratio="16:9",
        video_duration=10,
        风格提示="",
        output_language="仅英文",
        max_tokens=4096,
        temperature=0.7,
        top_p=0.9,
        top_k=20,
        repeat_penalty=1.1,
        frequency_penalty=0.0,
        presence_penalty=0.0,
        seed=0,
        unload_after=False,
        **kwargs,
    ):
        # 收集所有 image_* 输入
        image_inputs = [kwargs.get(f"image_{i}") for i in range(1, 11)]
        for index, image in enumerate(image_inputs, 1):
            if self.SUPPORTS_VIDEO_INPUT and image is not None and image.ndim == 4 and image.shape[0] > 1:
                print(
                    f"[小珠光 H3] image_{index} 收到 {image.shape[0]} 张图片的批次，将全部分析。"
                    "若来自视频加载器，请连接到“视频帧 / video_frames”入口，按时长和画面变化自动分析3–17帧。",
                    flush=True,
                )
        llm = qwen_model

        # 校验模型有效性；若已卸载且有缓存的配置，自动重新加载
        # _XZG_QwenStorage.unloaded 标志位用于捕获 _xzg_is_model_valid 漏检的情况
        # （llama_cpp 某些版本 close() 后 _ctx 仍存在，导致误判为有效）
        storage_unloaded = (
            _XZG_QwenStorage is not None and _XZG_QwenStorage.unloaded
        )
        if not _xzg_is_model_valid(llm) or storage_unloaded:
            # 诊断日志：区分"settings 为 None / loader 未在本进程成功加载 / 后端仍是旧代码"等场景
            _storage_settings = (
                _XZG_QwenStorage.settings if _XZG_QwenStorage is not None else None
            )
            print(
                "[小珠光 H3] 检测到模型失效："
                f"llm类型={type(llm).__name__ if llm is not None else 'None'}, "
                f"storage_settings缓存={'有' if _storage_settings is not None else '无'}, "
                f"storage_unloaded={storage_unloaded}"
            )
            reloaded = False
            reload_error = None
            if _XZG_QwenStorage is not None and _XZG_QwenStorage.settings is not None:
                print("[小珠光 H3] 模型已卸载，自动重新加载...")
                try:
                    llm = _XZG_QwenStorage.load(_XZG_QwenStorage.settings)
                    reloaded = True
                except Exception as e:
                    reload_error = e
                    print(f"[小珠光 H3] 自动重新加载失败: {type(e).__name__}: {e}")
            if not reloaded:
                if reload_error is not None:
                    raise RuntimeError(
                        "Model is invalid (closed/unloaded) and auto-reload failed. "
                        "Please re-run the Qwen Model Loader to reload the model.\n"
                        f"自动重载失败原因：{type(reload_error).__name__}: {reload_error}\n"
                        "提示：若使用 BSAI H3 Model Loader，请关闭本节点的 'unload_after' 选项，"
                        "或将 Qwen Model Loader 节点重新执行后再运行本节点。"
                    ) from reload_error
                raise RuntimeError(
                    "Model is invalid (closed/unloaded). "
                    "Please re-run the Qwen Model Loader to reload the model.\n"
                    "提示：若使用 BSAI H3 Model Loader，请关闭本节点的 'unload_after' 选项，"
                    "或将 Qwen Model Loader 节点重新执行后再运行本节点。"
                )

        if not hasattr(llm, "create_chat_completion"):
            raise TypeError(
                f"Invalid model input: expected Llama model object, got {type(llm).__name__}."
                "Check workflow connections: 'qwen_model' should connect to BSAI H3 Model Loader output."
            )

        external_skill = (
            str(kwargs.get("skill") or "").strip()
            if getattr(type(self), "SUPPORTS_CUSTOM_PROMPT_RULES", True) else ""
        )
        custom_rule_categories = {
            str(entry.get("category") or "自定义提示词规则")
            for entry in _xzg_read_prompt_rule_presets().values()
            if isinstance(entry, dict)
        } if not external_skill and getattr(type(self), "SUPPORTS_CUSTOM_PROMPT_RULES", True) else set()
        is_custom_prompt_rules = bool(external_skill) or (
            getattr(type(self), "SUPPORTS_CUSTOM_PROMPT_RULES", getattr(type(self), "SUPPORTS_CUSTOM_SKILL", True))
            and (target_model in (
                _TARGET_MODEL_CUSTOM_RULES,
                _TARGET_MODEL_CUSTOM_RULES_EN,
                _TARGET_MODEL_CUSTOM_SKILL_LEGACY,
                _TARGET_MODEL_CUSTOM_SKILL_EN_LEGACY,
            ) or target_model in custom_rule_categories)
        )
        secondary_system_prompt = None
        builtin_targets = {_TARGET_MODEL_H3, "MiniMax-H3", "MiniMax-H3 Video",
                           _TARGET_MODEL_QWEN_IMAGE, _TARGET_MODEL_QWEN_IMAGE_EN, _TARGET_MODEL_QWEN_SHORT}
        if not is_custom_prompt_rules and target_model not in builtin_targets:
            raise ValueError(f"提示词类型不存在或已改名：{target_model}。请在规则管理器确认类型并重新选择，禁止回退到其他规则。")
        output_language = "仅英文"
        if not is_custom_prompt_rules:
            generation_mode = {
                "Text to Image": "Qwen-Image-2.1 文生图",
                "Image Editing": "Qwen-Image-2.1 图像编辑",
                "Multi-Reference Image": "Qwen-Image-2.1 多参考图",
            }.get(generation_mode, generation_mode)
        is_qwen_image = (
            not is_custom_prompt_rules and (
                target_model in (_TARGET_MODEL_QWEN_IMAGE, _TARGET_MODEL_QWEN_IMAGE_EN, _TARGET_MODEL_QWEN_SHORT)
            )
        )
        valid_modes = set(_QWEN_IMAGE_MODES) if is_qwen_image else _GEN_MODE_DISPLAY_VALUES
        if is_custom_prompt_rules:
            valid_modes = None
        if valid_modes is not None and generation_mode not in valid_modes:
            raise ValueError(
                f"Invalid generation_mode: {generation_mode!r}. "
                f"Must be one of: {sorted(valid_modes)}.\n"
                f"生成模式无效：{generation_mode!r}，请使用以下合法值之一："
                f"{sorted(valid_modes)}"
            )
        if is_custom_prompt_rules:
            preset_name = "外部 Skill" if external_skill else generation_mode
            rule_text = external_skill or _xzg_load_saved_prompt_rule(preset_name, target_model, kwargs.get("rule_preset_id"))
            if not rule_text:
                raise ValueError(
                    f"规则预设“{preset_name}”未在 ComfyUI 用户目录中找到。"
                    "请打开自定义提示词规则管理器确认预设已保存并完成云持久化。"
                )
            if output_language == "中英双语":
                system_prompt = rule_text + "\n\nOutput language: English (a Chinese translation will be produced separately). Preserve the structure, required fields, explanations and formatting specified by the rules above. The language setting changes language only."
                secondary_system_prompt = _PROMPT_TRANSLATE_TO_CHINESE_SYSTEM
            elif output_language == "仅中文":
                # 仅中文：单次直出中文，省一次翻译调用
                system_prompt = rule_text + "\n\nOutput language: Chinese. Write all descriptive prose and explanations in Chinese. Preserve required field names, reference labels, tags, timestamps, numbers, quoted on-image text, dialogue and lyrics exactly as the rules specify. The language setting changes language only."
            else:
                system_prompt = rule_text + "\n\nOutput language: English. Preserve the structure, required fields, explanations and formatting specified by the rules above. The language setting changes language only."
            user_message, collected_images, total_image_count = self._build_qwen_image21_user_message(
                user_prompt, "通用", image_inputs=image_inputs,
                aspect_ratio=aspect_ratio, 风格提示=风格提示, custom_rules=True,
            )
            print(f"[小珠光提示词] 规则类型={target_model}，预设={preset_name}，"
                  f"ID={kwargs.get('rule_preset_id') or '旧版名称匹配'}，"
                  f"内容校验={hashlib.sha256(rule_text.encode('utf-8')).hexdigest()[:12]}")
        elif is_qwen_image:
            if output_language == "中英双语":
                system_prompt = _xzg_qwen_image_system_prompt(generation_mode, "仅英文")
                secondary_system_prompt = _PROMPT_TRANSLATE_TO_CHINESE_SYSTEM
            else:
                # 仅英文/仅中文均为单次调用；_xzg_qwen_image_system_prompt 已处理仅中文提示词
                system_prompt = _xzg_qwen_image_system_prompt(generation_mode, output_language)
            user_message, collected_images, total_image_count = self._build_qwen_image21_user_message(
                user_prompt, generation_mode, image_inputs=image_inputs,
                aspect_ratio=aspect_ratio, 风格提示=风格提示,
            )
            print(f"[小珠光 Qwen-Image-2.1] 模式：{generation_mode}")
        else:
            generation_mode = generation_mode.removeprefix(_H3_OPTION_PREFIX)
            # 双语：先生成标准英文 H3 提示词，再单独翻译，保证双语都符合官方结构；
            # 仅中文：单次直出（H3 官方 CN 输出格式，字段名/标签保留英文），省一次翻译调用。
            if output_language == "中英双语":
                system_prompt = _xzg_build_system_prompt("仅英文")
                secondary_system_prompt = _PROMPT_TRANSLATE_TO_CHINESE_SYSTEM
            else:
                system_prompt = _xzg_build_system_prompt(output_language)
            user_message, collected_images, total_image_count = self._build_user_message(
                user_prompt, generation_mode, image_inputs=image_inputs,
                aspect_ratio=aspect_ratio, no_bgm=no_bgm, 风格提示=风格提示,
            )

        video_frames = kwargs.get("video_frames")
        if self.SUPPORTS_VIDEO_INPUT and video_frames is not None:
            video_description, video_images, video_count = _xzg_collect_video_frames(
                video_frames, kwargs.get("video_fps", 24.0),
                kwargs.get("front_fill", 0), kwargs.get("back_fill", 0),
            )
            user_message += "\n\n" + video_description
            collected_images.extend(video_images)
            total_image_count += video_count
            print(
                f"[小珠光 H3] 视频采样：输入 {video_frames.shape[0]} 帧，"
                f"排除前补 {kwargs.get('front_fill', 0)} / 后补 {kwargs.get('back_fill', 0)} 帧，"
                f"实际分析 {video_count} 帧（保留完整时间轴）",
                flush=True,
            )

        for description, images, count in self._collect_expression_references(kwargs):
            user_message += "\n\n" + description
            collected_images.extend(images)
            total_image_count += count

        # 构造 messages
        messages = self._build_messages(system_prompt, user_message, collected_images, total_image_count)

        if total_image_count > 0:
            print(f"[小珠光 H3] 多模态推理：{total_image_count} 张图片")

        try:
            max_tokens_val = int(max_tokens)
        except (TypeError, ValueError):
            raise TypeError(f"max_tokens must be an integer, got {type(max_tokens).__name__}.")

        normalized_seed = _xzg_normalize_seed(seed)

        # max_tokens 安全限制
        try:
            n_ctx_raw = getattr(llm, "n_ctx", 4096)
            n_ctx = int(n_ctx_raw()) if callable(n_ctx_raw) else int(n_ctx_raw)
        except Exception:
            n_ctx = 4096
        prompt_text = system_prompt + user_message
        est_prompt_tokens = int(len(prompt_text) * 1.2)
        safe_max_tokens = min(max_tokens_val, n_ctx - est_prompt_tokens - 256)
        if safe_max_tokens < 512:
            safe_max_tokens = min(max_tokens_val, max(256, n_ctx // 4))
            print(
                f"[小珠光 H3] Warning: prompt is long (~{est_prompt_tokens} tokens), "
                f"context length is only {n_ctx}, max_tokens limited to {safe_max_tokens}."
            )
        elif safe_max_tokens < max_tokens_val:
            print(
                f"[小珠光 H3] max_tokens reduced from {max_tokens_val} to {safe_max_tokens}"
            )

        params = {
            "max_tokens": safe_max_tokens,
            "temperature": float(temperature),
            "top_p": float(top_p),
            "top_k": int(top_k),
            "repeat_penalty": float(repeat_penalty),
            "frequency_penalty": float(frequency_penalty),
            "presence_penalty": float(presence_penalty),
            "stream": False,
        }
        if normalized_seed is not None:
            params["seed"] = normalized_seed

        # ── LLM 调用：中文/双语模式先优化英文，再将英文精确翻译为中文。 ──
        print(f"[小珠光 H3] 推理：{output_language}")
        try:
            out = _xzg_call_chat_completion(llm, messages=messages, params=params)
        except Exception as e:
            if (
                total_image_count > 0
                and isinstance(e, ValueError)
                and "mtmd_helper_eval_chunk_single" in str(e)
                and str(e).endswith("Media evaluation failed with error code 1.")
            ):
                raise ValueError(
                    f"视觉推理失败：{total_image_count} 张参考图，当前模型上下文 n_ctx={n_ctx}。\n"
                    "如果 ComfyUI 控制台显示 'failed to find a memory slot'，"
                    "请提高上游模型加载器的 context_length，或减少参考图数量、缩小图片。\n"
                    "小珠光模型加载器的 24GB 档会将上下文限制在 8192；"
                    "如需更长上下文，请选择 48GB 档并设置 context_length。\n"
                    f"底层错误：{e}"
                ) from e
            if _xzg_is_model_valid(llm) and "Context Shift is explicitly disabled" not in str(e):
                if "Context Shift" in str(e):
                    current_n_ctx = getattr(llm, "n_ctx", "unknown")
                    raise RuntimeError(
                        "Context Shift is disabled by the C++ backend "
                        "(M-RoPE models do not support context sliding window).\n"
                        f"Current n_ctx = {current_n_ctx}, cannot fit the full conversation.\n"
                        "Please increase 'context_length' in BSAI H3 Model Loader to 32768 or higher.\n"
                        f"Original error: {e}"
                    ) from e
                raise
            raise RuntimeError(
                f"LLM inference failed: {type(e).__name__}: {e}"
            ) from e

        try:
            text = out["choices"][0]["message"]["content"]
        except Exception:
            text = str(out)

        chinese_text = ""
        if secondary_system_prompt is not None:
            print("[小珠光] 翻译中文版本...")
            translation_source = text.lstrip().removeprefix(": ").strip()
            chinese_messages = self._build_messages(
                secondary_system_prompt,
                "[English prompt to translate]\n" + translation_source,
                [],
                0,
            )
            try:
                chinese_out = _xzg_call_chat_completion(
                    llm, messages=chinese_messages, params=params
                )
                chinese_text = chinese_out["choices"][0]["message"]["content"]
            except Exception as e:
                raise RuntimeError(
                    f"Chinese prompt inference failed: {type(e).__name__}: {e}"
                ) from e

        # 卸载模型释放显存（仅在 settings 已缓存、可自动重新加载时才卸载）
        if unload_after and _XZG_QwenStorage is not None:
            if _XZG_QwenStorage.settings is not None:
                print("[小珠光 H3] 卸载模型释放显存...")
                _XZG_QwenStorage.unload()
            else:
                print(
                    "[小珠光 H3] 跳过卸载：_XZG_QwenStorage.settings 未设置"
                    "（可能使用了 BSAI loader），卸载后将无法自动重新加载。"
                )

        english = text.lstrip().removeprefix(": ").strip()
        return {"ui": {"text": [english]}, "result": (english,)}


class XiaozhuguangNinimaxH3PromptNoSkill(XiaozhuguangNinimaxH3Prompt):
    """标准版提示词节点，不提供自定义 Skill 预设功能。"""

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("english_prompt",)

    SUPPORTS_CUSTOM_PROMPT_RULES = False
    SUPPORTS_VIDEO_INPUT = False
    SUPPORTS_CUSTOM_SKILL = False  # legacy alias

    @classmethod
    def INPUT_TYPES(cls):
        inputs = super().INPUT_TYPES()
        inputs["required"]["user_prompt"] = (
            "STRING",
            {"default": "", "multiline": True, "tooltip": "提示词和参考图片均可留空 / Prompt and reference images are optional"},
        )
        inputs["required"]["target_model"] = (
            "STRING",
            {"default": _TARGET_MODEL_H3, "multiline": False, "tooltip": "提示词类型 / Prompt type"},
        )
        return inputs


class XiaozhuguangNinimaxH3PromptMultiVideo(XiaozhuguangNinimaxH3Prompt):
    """Analyze a source clip and one independent expression demonstration."""

    @classmethod
    def INPUT_TYPES(cls):
        inputs = super().INPUT_TYPES()
        inputs["optional"]["expression_frames_1"] = ("IMAGE", {
            "tooltip": "独立表情示范视频的 IMAGE 帧批次，从首帧到末帧抽样，不使用原片的前后补帧设置。",
        })
        inputs["optional"]["expression_fps_1"] = ("FLOAT", {
            "default": 24.0, "min": 0.01, "max": 1000.0, "forceInput": True,
            "tooltip": "表情示范视频的实际帧率，未连接时按 24 FPS。",
        })
        return inputs

    def _collect_expression_references(self, inputs):
        frames = inputs.get("expression_frames_1")
        if frames is None or len(frames) == 0:
            return
        description, images, count = _xzg_collect_video_frames(
            frames, inputs.get("expression_fps_1", 24.0),
            front_fill=0, back_fill=0,
            label="<Expression Reference 1>", min_samples=7, max_samples=9,
        )
        instructions = (
            "<Expression Reference 1> is an independent expression demonstration. "
            "Its sampled range covers the entire supplied clip, including the first "
            "and last frames. Source clip padding does not apply here. Extract only "
            "the requested visible facial changes, their order and relative pacing. "
            "Preserve identity from the supplied picture and motion, framing and "
            "duration from the source clip when present. In the final prompt describe "
            "the actions directly. Use an H3 <Video N> tag only when the user explicitly "
            "maps the demonstration to an H3 port."
        )
        yield instructions + "\n" + description, images, count
