/**
 * 小珠光视频播放器 · Canvas 解码架构
 *
 * 架构设计：
 *   container (根容器)
 *     ├─ videoStage (视频舞台，背景深色)
 *     │    └─ videoSurface (视频画面区域，自适应比例，居中，响应点击)
 *     │         └─ <canvas> (Canvas 解码渲染目标)
 *     │    └─ controlsLayer (控制层，悬浮在视频上)
 *     │         ├─ playOverlay (中央播放/暂停图标)
 *     │         └─ bottomBar (底部控制条：进度条、时间等)
 *     └─ placeholder (无视频时的提示)
 *
 * 核心特性：
 *   - 精确点击区域：只有视频画面区域(videoSurface)响应播放/暂停/双击
 *   - 完全自主控制：无浏览器原生controls，双击不全屏
 *   - 模块化：controlsLayer可独立扩展控制功能
 *   - 高性能：Canvas 直接解码（mediabunny + WebCodecs），无 keyframe 限制
 *   - 响应式：自适应容器，保持视频宽高比
 *
 * 渲染管线：decoderPool → VideoDecoderInstance.renderFrame → canvas
 *   - 帧缓存命中零延迟 drawImage
 *   - 最近帧降级显示（拖动永不卡顿）
 *   - RAF 节流（mousemove 合并到每帧一次）
 */

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import {
    downloadImage,
    downloadVideo,
    xzgTimestamp,
} from "./xzg_save_utils.js";
import { loaderDecoderPool } from "./xzg_frame_decoder.js";

// mediabunny 库加载状态（懒加载）
let _mbLoaded = false;
async function _ensureMediabunny() {
    if (_mbLoaded || window.mb) { _mbLoaded = true; return; }
    await import("./lib/mediabunny.min.mjs").then(m => {
        window.mb = m.default || m;
        _mbLoaded = true;
    }).catch(e => {
        console.error("[小珠光] mediabunny 加载失败:", e);
        throw e;
    });
}

const DEFAULT_BG = "#1a1a1a";
const SURFACE_BG = "#000";

export class XiaozhuguangVideoPlayer {
    constructor(options = {}) {
        this.container = options.container || document.createElement("div");
        this._node = options.node || null;
        // Nodes 2 的视频加载器预览会随节点剩余空间伸缩；允许 flex 子项收缩，
        // 避免视频画面自身的宽高比反过来锁定整个节点的最小高度。
        this._flexContainer = !!options.flexContainer;
        this._flexMinHeight = Math.max(0, Number(options.flexMinHeight) || 0);
        // Vue 模式下画面高度上限（扣除容器内提示行等非画面区域）；缺省等于 flexMinHeight
        this._flexMaxVideoH =
            options.maxVideoHeight != null
                ? Math.max(0, Number(options.maxVideoHeight) || 0)
                : this._flexMinHeight;
        this.onDblClick = options.onDblClick || null;
        this.onLoadedMetadata = options.onLoadedMetadata || null;
        this.onPlay = options.onPlay || null;
        this.playbackReadyGate = options.playbackReadyGate || null;
        this.onPause = options.onPause || null;
        this.onTimeUpdate = options.onTimeUpdate || null;
        this.onEnded = options.onEnded || null;
        this.onError = options.onError || null;
        this.onSaveToDesktop = options.onSaveToDesktop || null;
        this.allowSaveCurrentFrame = !!options.allowSaveCurrentFrame;
        this._enableLoadRange = options.enableLoadRange !== false;
        this.onLoadRangeStartDrag = options.onLoadRangeStartDrag || null;
        this.onLoadRangeEndDrag = options.onLoadRangeEndDrag || null;
        this.onSourceFpsDetected = options.onSourceFpsDetected || null;
        this.placeholderText = options.placeholderText ?? "🎬 双击加载视频";
        // 视频在容器内的适配模式：contain(默认/保持比例留边) | cover(铺满裁剪) | fill(拉伸)
        this._fitMode = options.fit || "contain";
        // 是否显示播放器内置 UI（进度条/红蓝条/时间码/循环·静音按钮）；ui:false 时隐藏
        this._showUi = options.ui !== false;
        this._frameCountOverlayMode = options.frameCountOverlay || null;
        this._showResolutionOverlay = options.resolutionOverlay ?? (this._frameCountOverlayMode === "total");
        // 额外显示帧率行：加载器 range 模式自带；保存节点（total 模式）通过 fpsOverlay 开启
        this._showFpsOverlay = !!options.fpsOverlay || this._frameCountOverlayMode === "range";
        // 独占解码：同步对比预览等多播放器同时 seek/渲染时使用，
        // 避免共享解码器的渲染状态互相抢占（见 _loadDecoderAsync / getExclusive）
        this._exclusiveDecoder = !!options.exclusiveDecoder;
        this._preserveSourceQuality = !!options.preserveSourceQuality;
        this._playbackBufferMaxFrames = Number.isFinite(options.playbackBufferFrames)
            ? Math.max(2, Math.min(24, Math.round(options.playbackBufferFrames))) : 10;
        // 低内存版选项（小珠光视频加载低内存版专用，默认关闭不影响既有播放器）：
        // - decoderPool：自带 LRU 上限的独立解码器池（B2，切换视频自动释放旧解码器）
        // - streamSource：流式打开（B3，UrlSource 按 Range 拉取，整文件不驻留内存）
        // - audioMode:'stream'：音频流式按需解码（B1，不再整段 PCM 驻留）
        this._decoderPool = options.decoderPool || loaderDecoderPool;
        this._streamSource = !!options.streamSource;
        this._audioMode = options.audioMode === "stream" ? "stream" : "full";
        this._streamIter = null;
        this._streamQueue = [];
        this._streamSources = [];
        this._streamTimer = null;
        this._streamDone = false;
        this._streamPulling = false;

        this._canvas = null;          // Canvas 渲染目标（替代 <video>）
        this._currentDecoder = null;  // 当前 VideoDecoderInstance
        this._videoSurface = null;
        this._controlsLayer = null;
        this._playOverlay = null;
        this._bottomBar = null;
        this._timeDisplay = null;
        this._progressContainer = null;
        this._progressBar = null;
        this._progressFill = null;
        this._progressThumb = null;
        this._progressShine = null; // 流星高亮流光
        this._loadRangeStart = null;
        this._loadRangeEnd = null;
        this._loadRangeFill = null;
        this._skipFrames = 0;
        this._frameLimit = 0;
        this._frameDisplay = null;
        // 红蓝条对应的帧数显示（红=起点/跳过帧数，蓝=终点/帧数上限）
        this._redFrameDisplay = null;
        this._blueFrameDisplay = null;
        this._rangeLenDisplay = null; // 红蓝条中间的区间长度标签（帧数上限值）
        this._placeholder = null;
        this._loadingSpinner = null;
        this._stage = null;
        this._contextMenu = null;
        this._contextMenuDesktop = null;
        this._contextMenuSaveAs = null;
        this._contextMenuExtra = null;
        this._src = "";
        this._currentFilename = "";  // 当前视频文件名（用于 decoderPool key）
        this._currentType = "input";  // 当前视频类型
        this._destroyed = false;
        this._dblClickTimer = null;
        this._clickHandled = false;
        this._isDragging = false;
        this._dragOverlay = null;
        this._manualFrameRate = false;
        this._backendFps = false;
        this._detectingFps = false;
        this._videoRatio = 16 / 9;
        this._customRatio = null;
        this._frameRate = 24;
        this._totalFrames = null; // 后端实际加载的帧数（优先使用）
        this._totalFramesFps = null; // 上一条实测帧数对应的帧率（帧率改动后失效）
        this._sourceTotalFrames = null; // 原始视频的总帧数（不受帧率调整影响）
        this._rangeTotalFrames = null; // 当前强制帧率下，跳过/上限控件使用的帧数总量
        this._backendFrameCount = null; // 后端实测总帧数（保存节点/权威 video_info），load 不清空
        this._previewLoaded = false; // 预览视频已加载（转码从 skip 帧开始，播放用预览坐标，起点=0）
        this._previewLoad = false;   // 本次 load 是预览覆盖（片段/转码视频），不污染源视频总帧数/帧率
        this._sourceFps = null;    // 原始视频帧率（decoder.fps）
        this._fpsDetected = false;
        this._resizeObserver = null;
        this._progressRafId = null;
        this._isDraggingMarker = false;
        this._draggingMarkerType = null;
        this._markerDragOverlay = null;
        this._markerDragStartFrame = 0;
        this._markerDragEndFrame = 0;
        // 循环/单次播放：false=单次（播放到蓝杠停止），true=循环（蓝杠→红杠重新开始）
        this._loopPlayback = false;
        this._playbackEnded = false; // 自然播放结束后，下次 play() 从头重播
        this._loopBtn = null;
        // 静音状态
        this._muted = false;
        this._muteBtn = null;
        this._buttonRow = null;

        // ── Canvas 解码相关状态 ──
        this._scrubRafId = null;        // seek RAF 节流 ID
        this._playbackRaf = 0;          // 播放循环 RAF ID
        this._playbackIterator = null;  // 播放迭代器
        this._playbackIteratorDone = false;  // 迭代器是否已耗尽（所有源帧已解码完）
        this._playbackBuffer = [];      // 预缓冲队列
        this._playbackBufferSize = 10;  // 预缓冲帧数
        this._playbackStartFrame = 0;   // 播放起始帧
        this._playbackStartTime = 0;    // 播放起始时间（performance.now）
        this._isBuffering = false;      // 预缓冲锁
        this._audioCtx = null;          // AudioContext
        this._audioGain = null;         // 音量控制节点
        this._audioSource = null;       // 当前音频源
        this._fullAudioBuffer = null;   // 完整音频缓冲
        this._audioPlayStartTime = 0;   // 音频播放起始时间
        this._audioPlayStartOffset = 0; // 音频播放起始偏移
        this._currentTime = 0;          // 当前播放时间（秒）
        this._isPlayingState = false;   // 播放状态（P7: 显式初始化）
        this._playbackRate = 1;         // 播放速率（P16: 支持变速）
        this._loadToken = 0;            // 加载竞态 guard（P1）
        this._audioDecoding = false;    // 音频解码中标志（P4: 防止重复解码）

        this._buildDOM();
    }

    _buildDOM() {
        const el = this.container;
        el.style.position = "relative";
        el.style.width = "100%";
        el.style.height = "100%";
        el.style.background = DEFAULT_BG;
        el.style.overflow = "hidden";
        el.style.pointerEvents = "none";
        if (this._flexContainer) {
            el.style.minWidth = "0";
            el.style.minHeight = this._flexMinHeight + "px";
            el.style.boxSizing = "border-box";
            el.style.display = "flex";
            el.style.flexDirection = "column";
        }

        this._placeholder = document.createElement("div");
        this._placeholder.style.cssText =
            "position:absolute;inset:0;display:flex;align-items:center;justify-content:center;" +
            "color:#666;font-size:12px;z-index:0;pointer-events:auto;cursor:pointer;";
        this._placeholder.textContent = this.placeholderText;
        if (this.onDblClick) {
            this._placeholder.addEventListener("dblclick", this._onPlaceholderDblClick);
        }
        this._placeholder.addEventListener("wheel", this._forwardWheel, { passive: false });
        el.appendChild(this._placeholder);

        this._stage = document.createElement("div");
        this._stage.style.cssText =
            "position:relative;width:100%;height:100%;display:flex;align-items:center;" +
            "justify-content:center;z-index:1;pointer-events:auto;";
        if (this._flexContainer) {
            this._stage.style.flex = "1 1 0";
            this._stage.style.height = "0";
            this._stage.style.minWidth = "0";
            this._stage.style.minHeight = "0";
            this._stage.style.overflow = "hidden";
        }
        this._stage.addEventListener("wheel", this._forwardWheel, { passive: false });
        this._stage.addEventListener("dblclick", this._onStageDblClick);
        this._stage.addEventListener("contextmenu", this._onContextMenu);
        this._stage.addEventListener("pointerdown", this._onContextMenuPointerDown);

        this._videoSurface = document.createElement("div");
        this._videoSurface.style.cssText =
            "position:relative;max-width:100%;max-height:100%;background:" + SURFACE_BG + ";" +
            "cursor:pointer;overflow:visible;display:none;pointer-events:auto;";
        if (this._flexContainer) {
            this._videoSurface.style.minWidth = "0";
            this._videoSurface.style.minHeight = "0";
        }
        this._videoSurface.addEventListener("click", this._onSurfaceClick);
        this._videoSurface.addEventListener("dblclick", this._onSurfaceDblClick);
        this._videoSurface.addEventListener("wheel", this._forwardWheel, { passive: false });
        this._videoSurface.addEventListener("contextmenu", this._onContextMenu);

        // Canvas 解码渲染目标（替代 <video>）
        this._canvas = document.createElement("canvas");
        this._canvas.style.cssText =
            "width:100%;height:100%;display:block;background:#000;object-fit:fill;pointer-events:none;";
        if (this._flexContainer) {
            this._canvas.style.minWidth = "0";
            this._canvas.style.minHeight = "0";
        }
        this._videoSurface.appendChild(this._canvas);

        // 加载进度图：旋转圆环
        this._loadingSpinner = document.createElement("div");
        this._loadingSpinner.style.cssText =
            "position:absolute;inset:0;display:none;align-items:center;justify-content:center;" +
            "z-index:5;pointer-events:none;background:rgba(0,0,0,0.3);";
        const spinnerRing = document.createElement("div");
        spinnerRing.style.cssText =
            "width:36px;height:36px;border:3px solid rgba(255,255,255,0.2);" +
            "border-top-color:#FFD700;border-radius:50%;" +
            "animation:xzgVideoSpin 0.8s linear infinite;";
        this._loadingSpinner.appendChild(spinnerRing);
        this._videoSurface.appendChild(this._loadingSpinner);

        // 注入 keyframes（仅一次）
        if (!document.getElementById("xzg-video-spin-style")) {
            const styleEl = document.createElement("style");
            styleEl.id = "xzg-video-spin-style";
            styleEl.textContent = "@keyframes xzgVideoSpin{to{transform:rotate(360deg);}}";
            document.head.appendChild(styleEl);
        }

        this._controlsLayer = document.createElement("div");
        this._controlsLayer.style.cssText =
            "position:absolute;inset:0;pointer-events:none;z-index:2;";

        // 中央三角播放标记 → 已隐藏，改用左下角小图标
        this._playOverlay = document.createElement("div");
        this._playOverlay.style.display = "none";
        if (this._frameCountOverlayMode) {
            this._frameCountOverlay = document.createElement("div");
            this._frameCountOverlay.style.cssText =
                "position:absolute;left:12px;top:50%;transform:translateY(-50%);" +
                "padding:8px 14px;border-radius:10px;background:rgba(0,0,0,.25);" +
                "color:#fff;font:bold 32px/1.4 sans-serif;text-align:center;white-space:nowrap;" +
                "text-shadow:0 2px 4px #000;pointer-events:none;z-index:3;display:none;";
            this._frameCountLabel = document.createElement("div");
            this._frameCountOverlay.appendChild(this._frameCountLabel);
            if (this._showResolutionOverlay) {
                this._resolutionLabel = document.createElement("div");
                this._resolutionLabel.style.cssText = "font-size:16px;line-height:1.4;";
                this._frameCountOverlay.appendChild(this._resolutionLabel);
                if (this._frameCountOverlayMode === "range" || this._showFpsOverlay) {
                    this._fpsLabel = document.createElement("div");
                    this._fpsLabel.style.cssText = this._resolutionLabel.style.cssText;
                    this._frameCountOverlay.appendChild(this._fpsLabel);
                }
            }
            this._videoSurface.appendChild(this._frameCountOverlay);
        }

        // 播放模式按钮行（左下角，时间码上方）
        this._buttonRow = document.createElement("div");
        this._buttonRow.style.cssText =
            "display:flex;align-items:center;padding:0 6px 4px;gap:8px;" +
            "pointer-events:none;";

        // 循环/单次播放切换按钮（金黄色）
        this._loopBtn = document.createElement("span");
        this._loopBtn.style.cssText =
            "color:#FFD700;font-size:12px;font-family:sans-serif;" +
            "cursor:pointer;pointer-events:auto;user-select:none;" +
            "text-shadow:0 1px 3px rgba(0,0,0,0.6);" +
            "transition:color 0.15s;";
        this._loopBtn.textContent = "→";
        this._loopBtn.addEventListener("pointerdown", (e) => { e.stopPropagation(); });
        this._loopBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            this._loopPlayback = !this._loopPlayback;
            this._loopBtn.textContent = this._loopPlayback ? "⇆" : "→";
        });
        this._buttonRow.appendChild(this._loopBtn);

        // 静音按钮（播放模式按钮右侧，金黄色）
        this._muteBtn = document.createElement("span");
        this._muteBtn.style.cssText =
            "color:#FFD700;font-size:12px;font-family:sans-serif;" +
            "cursor:pointer;pointer-events:auto;user-select:none;" +
            "text-shadow:0 1px 3px rgba(0,0,0,0.6);" +
            "transition:color 0.15s;";
        this._muteBtn.textContent = "🔊";
        this._muteBtn.addEventListener("pointerdown", (e) => { e.stopPropagation(); });
        this._muteBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            this._muted = !this._muted;
            this._applyMute();
            this._muteBtn.textContent = this._muted ? "🔇" : "🔊";
        });
        this._buttonRow.appendChild(this._muteBtn);

        this._bottomBar = document.createElement("div");
        this._bottomBar.style.cssText =
            "position:absolute;left:-1px;right:-1px;bottom:-1px;padding:0 0 4px;" +
            "display:flex;flex-direction:column-reverse;pointer-events:auto;z-index:10;";

        // 时间显示行（紧贴播放条上方），左下角：时间码
        const timeRow = document.createElement("div");
        timeRow.style.cssText =
            "display:flex;align-items:flex-end;padding:0 6px 0;" +
            "line-height:1;pointer-events:none;gap:6px;";

        this._timeDisplay = document.createElement("span");
        this._timeDisplay.style.cssText =
            "color:#fff;font-size:8px;font-family:monospace;" +
            "font-variant-numeric:tabular-nums;" +
            "width:64px;text-shadow:0 1px 3px rgba(0,0,0,0.6);";
        this._timeDisplay.textContent = "00:00 / 00:00";

        // 白色帧数显示（紧贴播放条上方，靠视频右边右对齐）
        this._frameDisplay = document.createElement("span");
        this._frameDisplay.style.cssText =
            "color:#fff;font-size:8px;font-family:monospace;" +
            "font-variant-numeric:tabular-nums;text-shadow:0 1px 3px rgba(0,0,0,0.6);" +
            "white-space:nowrap;pointer-events:none;margin-left:auto;";
        this._frameDisplay.textContent = "";

        timeRow.appendChild(this._timeDisplay);
        timeRow.appendChild(this._frameDisplay);

        // 播放条容器（离底部留空，避免贴近下边缘）
        this._progressContainer = document.createElement("div");
        this._progressContainer.style.cssText =
            "margin-bottom:12px;position:relative;pointer-events:none;";

        // 播放条阴影渐变层：绝对定位跟随播放条实际位置，上下各 5px，透明度 0-50-0
        // pointer-events:none 纯视觉层，不影响底部拖动判定区
        this._progressShade = document.createElement("div");
        this._progressShade.style.cssText =
            "position:absolute;left:-1px;right:-1px;pointer-events:none;" +
            "background:linear-gradient(transparent 0%,rgba(0,0,0,0.5) 50%,transparent 100%);";

        // 暗色播放条轨道（红蓝区间外始终为暗色）
        this._progressBar = document.createElement("div");
        this._progressBar.style.cssText =
            "width:100%;height:3px;background:rgba(255,255,255,0.04);" +
            "pointer-events:none;position:relative;";

        // 已播放填充（从红杠位置开始，始终亮白色）
        this._progressFill = document.createElement("div");
        this._progressFill.style.cssText =
            "position:absolute;left:0;top:0;height:100%;background:rgba(255,255,255,0.95);width:0%;" +
            "pointer-events:none;will-change:left,width;";

        // 激光小亮点（精确位于播放进度位置：一半在填充内，一半在填充外）
        this._progressShine = document.createElement("div");
        this._progressShine.style.cssText =
            "position:absolute;top:50%;right:0;transform:translate(50%,-50%);" +
            "width:3px;height:3px;border-radius:50%;" +
            "background:rgba(255,255,255,0.92);" +
            "pointer-events:none;z-index:5;" +
            "display:none;will-change:opacity,box-shadow,transform,width,height;" +
            "box-shadow:0 0 1.5px 0.6px rgba(255,255,255,0.6),0 0 3px 1.2px rgba(255,255,255,0.28);" +
            "filter:drop-shadow(0 0 1px rgba(255,255,255,0.5));" +
            "animation:xzgLaserPulse 0.9s ease-in-out infinite alternate;";
        this._progressFill.appendChild(this._progressShine);

        // 注入激光小亮点脉冲 keyframes（仅一次）
        if (!document.getElementById("xzg-video-shine-style")) {
            const styleEl = document.createElement("style");
            styleEl.id = "xzg-video-shine-style";
            styleEl.textContent = `
@keyframes xzgLaserPulse {
  0%   { opacity: 0.72; width:3px; height:3px;
         box-shadow:0 0 1.2px 0.5px rgba(255,255,255,0.5),0 0 2.5px 1px rgba(255,255,255,0.22);
         filter:drop-shadow(0 0 0.8px rgba(255,255,255,0.45));
         transform:translate(50%,-50%) scale(1); }
  50%  { opacity: 0.88; width:3.5px; height:3.5px;
         box-shadow:0 0 2px 0.8px rgba(255,255,255,0.72),0 0 4.5px 1.8px rgba(255,255,255,0.38);
         filter:drop-shadow(0 0 1.5px rgba(255,255,255,0.6));
         transform:translate(50%,-50%) scale(1.03); }
  100% { opacity: 0.78; width:3.1px; height:3.1px;
         box-shadow:0 0 1.5px 0.6px rgba(255,255,255,0.62),0 0 3.5px 1.4px rgba(255,255,255,0.3);
         filter:drop-shadow(0 0 1.1px rgba(255,255,255,0.52));
         transform:translate(50%,-50%) scale(1.01); }
}
`;
            document.head.appendChild(styleEl);
        }

        // 播放点圆点指示器（隐藏，不使用绿色圆形播放头）
        this._progressThumb = document.createElement("div");
        this._progressThumb.style.cssText =
            "position:absolute;background:transparent;border-radius:50%;" +
            "pointer-events:none;display:none;transform:translateX(-50%);" +
            "box-shadow:none;";

        // 加载区间填充（白色高亮，表示实际加载的帧范围）
        this._loadRangeFill = document.createElement("div");
        this._loadRangeFill.style.cssText =
            "position:absolute;top:0;height:100%;background:rgba(255,255,255,0.45);" +
            "pointer-events:none;display:none;";

        // 加载区间起始标记（红色竖线，表示跳过帧的分界，8px宽可拖拽）
        this._loadRangeStart = document.createElement("div");
        this._loadRangeStart.style.cssText =
            "position:absolute;top:-2px;width:8px;height:calc(100% + 4px);" +
            "background:linear-gradient(to right,transparent 3px,#ef4444 3px,#ef4444 5px,transparent 5px);" +
            "pointer-events:auto;display:none;transform:translateX(-50%);" +
            "cursor:ew-resize;z-index:5;" +
            "filter:drop-shadow(0 0 4px rgba(239,68,68,0.8));";

        // 红色竖线上方的帧数标签（作为进度条子元素，直接相对进度条定位避免边缘裁剪）
        this._redFrameDisplay = document.createElement("span");
        this._redFrameDisplay.style.cssText =
            "position:absolute;bottom:calc(100% + 2px);left:0;transform:translateX(0);" +
            "color:#FF5555;font-size:7px;font-family:monospace;" +
            "font-variant-numeric:tabular-nums;" +
            "text-shadow:0 1px 3px rgba(0,0,0,0.6);" +
            "white-space:nowrap;pointer-events:none;z-index:6;";
        this._redFrameDisplay.textContent = "";

        // 加载区间结束标记（蓝色竖线，表示加载帧的分界，8px宽可拖拽）
        this._loadRangeEnd = document.createElement("div");
        this._loadRangeEnd.style.cssText =
            "position:absolute;top:-2px;width:8px;height:calc(100% + 4px);" +
            "background:linear-gradient(to right,transparent 3px,#3b82f6 3px,#3b82f6 5px,transparent 5px);" +
            "pointer-events:auto;display:none;transform:translateX(-50%);" +
            "cursor:ew-resize;z-index:5;" +
            "filter:drop-shadow(0 0 4px rgba(59,130,246,0.8));";

        // 蓝色竖线上方的帧数标签（显示"尾部实际帧号"，绿色——它不是帧数上限值，
        // 而是红杠+帧数上限换算出的区间尾帧；帧数上限（区间长度）显示在红蓝条中间）
        this._blueFrameDisplay = document.createElement("span");
        this._blueFrameDisplay.style.cssText =
            "position:absolute;bottom:calc(100% + 2px);left:0;transform:translateX(0);" +
            "color:#3EE06A;font-size:7px;font-family:monospace;" +
            "font-variant-numeric:tabular-nums;" +
            "text-shadow:0 1px 3px rgba(0,0,0,0.6);" +
            "white-space:nowrap;pointer-events:none;z-index:6;";
        this._blueFrameDisplay.textContent = "";

        // 红蓝条中间的区间长度标签（蓝色 = 帧数上限值本身，即红杠到蓝杠的帧区间长度）
        this._rangeLenDisplay = document.createElement("span");
        this._rangeLenDisplay.style.cssText =
            "position:absolute;bottom:calc(100% + 2px);left:0;transform:translateX(-50%);" +
            "color:#5599FF;font-size:7px;font-family:monospace;" +
            "font-variant-numeric:tabular-nums;" +
            "text-shadow:0 1px 3px rgba(0,0,0,0.6);" +
            "white-space:nowrap;pointer-events:none;z-index:6;";
        this._rangeLenDisplay.textContent = "";

        this._progressBar.appendChild(this._loadRangeFill);
        this._progressBar.appendChild(this._loadRangeStart);
        this._progressBar.appendChild(this._loadRangeEnd);
        this._progressBar.appendChild(this._redFrameDisplay);
        this._progressBar.appendChild(this._rangeLenDisplay);
        this._progressBar.appendChild(this._blueFrameDisplay);
        this._progressBar.appendChild(this._progressFill);
        this._progressBar.appendChild(this._progressThumb);
        this._progressContainer.appendChild(this._progressShade);
        this._progressContainer.appendChild(this._progressBar);
        // 标记条可拖拽
        this._loadRangeStart.addEventListener("pointerdown", this._onMarkerDown);
        this._loadRangeEnd.addEventListener("pointerdown", this._onMarkerDown);
        // 整个底部区域（渐变背景到进度条）都是拖动判定区
        this._bottomBar.addEventListener("pointerdown", this._onProgressDown);
        this._bottomBar.addEventListener("pointermove", this._onProgressMove);
        this._bottomBar.addEventListener("pointerup", this._onProgressUp);
        this._bottomBar.addEventListener("wheel", this._forwardWheel, { passive: false });

        // column-reverse 下先添加进度条容器（底部），再添加时间行（紧贴其上），最后添加按钮行（最上层）
        this._bottomBar.appendChild(this._progressContainer);
        this._bottomBar.appendChild(timeRow);
        this._bottomBar.appendChild(this._buttonRow);
        this._controlsLayer.appendChild(this._bottomBar);
        if (!this._showUi) {
            this._bottomBar.style.display = "none";
        }

        this._videoSurface.appendChild(this._controlsLayer);
        this._stage.appendChild(this._videoSurface);
        el.appendChild(this._stage);

        if (typeof ResizeObserver !== "undefined") {
            this._resizeObserver = new ResizeObserver(() => {
                this._updateSurfaceSize();
            });
            this._resizeObserver.observe(el);
        }

        requestAnimationFrame(() => this._updateSurfaceSize());

        // 后台标签页下解码管线（rAF/seek/drawImage）会停摆：隐藏期间收到的新视频
        // 不能直接 load（会卡死在旧画面，回前台也没人重触发）。隐藏时消费方把地址
        // 记入 _pendingVideoUrl，这里在回到前台时统一补加载 —— 不依赖尺寸变化
        // （浏览器后台不改变 DOM 尺寸，ResizeObserver 不会触发）。
        this._onVisibilityChange = () => {
            if (this._destroyed || document.hidden) return;
            const pending = this._pendingVideoUrl;
            if (pending) {
                this._pendingVideoUrl = null;
                this.load(pending);
            }
        };
        document.addEventListener("visibilitychange", this._onVisibilityChange);

        // === 右键菜单 ===
        this._contextMenu = document.createElement("div");
        this._contextMenu.style.cssText =
            "position:fixed;display:none;z-index:99999;min-width:150px;" +
            "background:#2a2a2a;border:1px solid #444;border-radius:6px;" +
            "box-shadow:0 4px 12px rgba(0,0,0,0.5);padding:4px 0;pointer-events:auto;";
        const menuItemStyle =
            "padding:6px 16px;color:#ddd;cursor:pointer;font-size:12px;white-space:nowrap;";

        for (const [key, text] of [["View", "▶ 查看视频"], ["Compare", "▶ 对比视频"]]) {
            const item = document.createElement("div");
            item.style.cssText = menuItemStyle + "color:#dcc85b;font-weight:600;";
            item.textContent = text;
            item.addEventListener("mouseenter", () => { item.style.background = "#3a3a3a"; });
            item.addEventListener("mouseleave", () => { item.style.background = ""; });
            item.addEventListener("click", (e) => {
                e.stopPropagation();
                this._hideContextMenu();
                const preview = window.xzgSyncPreview;
                if (!preview?.isEnabled?.() || !preview.nodeHasVideo(this._node)) return;
                const nodes = key === "View" ? [this._node] : preview.getSelectedVideoNodes();
                if (!nodes.includes(this._node)) nodes.push(this._node);
                if (key === "View" || nodes.length >= 2) preview.previewNodes(nodes);
            });
            this["_contextMenu" + key] = item;
            this._contextMenu.appendChild(item);
        }

        this._contextMenuDesktop = document.createElement("div");
        this._contextMenuDesktop.style.cssText = menuItemStyle;
        this._contextMenuDesktop.innerHTML =
            '<span style="display:inline-block;width:18px;">📥</span> 保存视频';
        this._contextMenuDesktop.addEventListener("click", (e) => {
            e.stopPropagation();
            this._hideContextMenu();
            this.onSaveToDesktop?.();
        });
        this._contextMenu.addEventListener("mouseleave", () => this._hideContextMenu());
        this._contextMenuDesktop.addEventListener("mouseenter", () => {
            this._contextMenuDesktop.style.background = "#3a3a3a";
        });
        this._contextMenuDesktop.addEventListener("mouseleave", () => {
            this._contextMenuDesktop.style.background = "";
        });

        this._contextMenu.appendChild(this._contextMenuDesktop);
        this._contextMenuFrame = document.createElement("div");
        this._contextMenuFrame.style.cssText = menuItemStyle;
        this._contextMenuFrame.textContent = "📷 保存当前帧图片";
        this._contextMenuFrame.addEventListener("mouseenter", () => {
            this._contextMenuFrame.style.background = "#3a3a3a";
        });
        this._contextMenuFrame.addEventListener("mouseleave", () => {
            this._contextMenuFrame.style.background = "";
        });
        this._contextMenuFrame.addEventListener("click", async (e) => {
            e.stopPropagation();
            this._hideContextMenu();
            if (!this.allowSaveCurrentFrame || !this._currentDecoder || !this._canvas?.width || !this._canvas?.height) return;
            try {
                // 在打开保存窗口前截取画面，避免播放继续后保存了另一帧。
                const image = this._canvas.toDataURL("image/png");
                await downloadImage(image, `xzg-frame-${xzgTimestamp()}.png`);
            } catch (error) {
                console.warn("[小珠光] 保存当前帧失败:", error);
                app.extensionManager?.toast?.add({ severity: "error", summary: "保存当前帧失败", detail: error.message, life: 5000 });
            }
        });
        this._contextMenu.appendChild(this._contextMenuFrame);
        // 节点级动态菜单项容器：宿主节点通过 node._xzgPlayerMenuItems() 注入
        // （如化神级视频节点的「截取当前帧发送到加载器」），每次显示菜单时重建。
        this._contextMenuExtra = document.createElement("div");
        this._contextMenu.appendChild(this._contextMenuExtra);
        document.body.appendChild(this._contextMenu);

        document.addEventListener("click", this._onDocClick);
        document.addEventListener("keydown", this._onDocKeyDown);
    }

    setSourceRotation(degrees) {
        this._sourceRotation = degrees;
        this._updateSurfaceSize();
        this._updateFrameCountOverlay();
    }

    _updateSurfaceSize() {
        if (!this._videoSurface || this._destroyed) return;
        const el = this.container;
        const containerW = el.clientWidth || el.offsetWidth || 320;
        let containerH = el.clientHeight || el.offsetHeight || 240;
        // Nodes 2.0（Vue）下 DOM 宿主（grid/overlay）的百分比高度链会退化成错误的
        // 大值，画面按宽度铺开后纵向溢出节点被裁剪。flex 布局时行高已由
        // computeLayoutSize 钉死，直接以它为高度上限，不再信任宿主测量值。
        if (this._flexContainer && this._flexMinHeight > 0) {
            containerH = Math.min(containerH, this._flexMaxVideoH || this._flexMinHeight);
        }

        // 三种模式（裁剪/拉伸/留边）surface 都按目标宽高比例等比缩放，模拟输出画面：
        // 输出视频宽高 = 自定义宽高（或预设比例），裁剪/拉伸/留边只改变画面内容
        // （objectFit cover/fill/contain），不改变画面外框比例。铺满容器是错误行为——
        // 会按容器比例而非目标比例显示（如自定义 300x711 竖屏，容器 16:9 时画面会变横）。
        const rotation = this._previewLoad ? 0 : this._sourceRotation || 0;
        const quarterTurn = rotation === 90 || rotation === 270;
        const sourceRatio = this._videoRatio || 16 / 9;
        const ratio = this._customRatio || (quarterTurn ? 1 / sourceRatio : sourceRatio);
        let w = containerW;
        let h = containerW / ratio;
        if (h > containerH) {
            h = containerH;
            w = containerH * ratio;
        }

        // 尺寸取整，避免亚像素渲染导致视频边缘漏底
        w = Math.round(w);
        h = Math.round(h);

        this._videoSurface.style.width = w + "px";
        this._videoSurface.style.height = h + "px";
        const canvasStyle = this._canvas.style;
        canvasStyle.position = rotation ? "absolute" : "";
        canvasStyle.left = rotation ? "50%" : "";
        canvasStyle.top = rotation ? "50%" : "";
        canvasStyle.width = quarterTurn ? h + "px" : "100%";
        canvasStyle.height = quarterTurn ? w + "px" : "100%";
        canvasStyle.transform = rotation ? `translate(-50%, -50%) rotate(${rotation}deg)` : "";
        this._updateProgressBarSize(h);
        this._positionFrameCountOverlay();
    }

    _updateProgressBarSize(surfaceH) {
        // 播放条轨道高度 ≈ 视频高度的 0.6%（原1.2%缩减50%），最小 3px，最大 8px
        const barH = Math.max(3, Math.min(8, Math.round(surfaceH * 0.006)));
        // 点击热区高度 ≈ 轨道的 8 倍，最小 30px，最大 80px（保持不变，方便交互）
        const hitH = Math.max(30, Math.min(80, Math.round(barH * 8)));
        // 播放点圆点（已隐藏，无需调整尺寸）
        const thumbSize = barH + 6;
        const thumbTop = Math.round((barH - thumbSize) / 2);

        if (this._progressBar) {
            this._progressBar.style.height = barH + "px";
            const marginTop = Math.round((hitH - barH) / 2);
            this._progressBar.style.marginTop = marginTop + "px";
            // 阴影渐变层跟随播放条实际位置：上下各 5px，保证阴影中心与播放条精确对齐
            if (this._progressShade) {
                this._progressShade.style.top = (marginTop - 5) + "px";
                this._progressShade.style.height = (barH + 10) + "px";
            }
            // 帧刻度：每帧 1px 竖线
            this._updateFrameTicks();
            // 进度条宽度变化后，重新定位红蓝帧号标签（像素定位需跟随 resize）
            this._repositionRangeLabels();
        }
        if (this._progressThumb) {
            this._progressThumb.style.width = thumbSize + "px";
            this._progressThumb.style.height = thumbSize + "px";
            this._progressThumb.style.top = thumbTop + "px";
        }
    }

    // 重新定位红蓝帧号标签：resize 后进度条宽度变化，像素定位的标签需要重算
    _repositionRangeLabels() {
        if (!this._progressBar || !this._canvas) return;
        const dur = this.duration;
        if (dur <= 0) return;
        const barW = this._progressBar.offsetWidth || 300;
        // 从竖线的 left 百分比反推标签位置，确保标签始终紧跟竖线
        if (this._loadRangeStart && this._loadRangeStart.style.display !== "none") {
            const leftPct = parseFloat(this._loadRangeStart.style.left) || 0;
            this._positionRedLabel(leftPct, barW);
        }
        if (this._loadRangeEnd && this._loadRangeEnd.style.display !== "none") {
            const leftPct = parseFloat(this._loadRangeEnd.style.left) || 0;
            this._positionBlueLabel(leftPct, barW);
        }
        // 区间长度标签（蓝色）：百分比定位天然跟随宽度，这里仍按竖线位置刷新一次，
        // 保证数值更新/显示切换后始终位于红蓝条正中间
        if (this._rangeLenDisplay && this._rangeLenDisplay.style.display !== "none"
            && this._loadRangeStart && this._loadRangeStart.style.display !== "none"
            && this._loadRangeEnd && this._loadRangeEnd.style.display !== "none") {
            const s = parseFloat(this._loadRangeStart.style.left) || 0;
            const e = parseFloat(this._loadRangeEnd.style.left) || 100;
            this._positionLenLabel(s, e);
        }
    }

    _updateFrameTicks() {
        const dur = this.duration;
        if (!this._canvas || dur <= 0) return;
        const fps = this._frameRate || 24;
        // 播放条始终显示所有帧（原视频总帧数），红蓝杠只标注位置
        const totalFrames = this.getSourceTotalFrames() || Math.round(dur * fps);
        if (totalFrames <= 1) return;
        const bar = this._progressBar;
        if (!bar) return;
        // 延时取 bar 宽度以确保布局完成
        requestAnimationFrame(() => {
            // P18: 防御 destroyed
            if (this._destroyed) return;
            const barW = bar.offsetWidth || 300;
            // 帧边界线 = totalFrames（进度条按帧数等分：30 帧 → 30 格 → 31 个刻度点 0~30）
            const boundaries = totalFrames;
            const spacing = boundaries > 0 ? barW / boundaries : barW;
            if (spacing >= 2) {
                // 每个周期末尾画一条 1px 竖线作为帧边界，底色为暗色
                bar.style.background = `rgba(255,255,255,0.04) repeating-linear-gradient(
                    to right,
                    transparent 0px,
                    transparent ${spacing - 1}px,
                    rgba(255,255,255,0.10) ${spacing - 1}px,
                    rgba(255,255,255,0.10) ${spacing}px
                )`;
            } else {
                bar.style.background = 'rgba(255,255,255,0.04)';
            }
        });
    }

    _formatTime(seconds) {
        if (!isFinite(seconds) || seconds < 0) seconds = 0;
        const m = Math.floor(seconds / 60);
        const s = Math.floor(seconds % 60);
        return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }

    // 更新红蓝条对应的帧数显示
    // 红=起点（跳过帧数 _skipFrames），蓝=终点（_computeEndFrame 计算结果）
    // 注意：预览视频（合成覆盖）加载后，_computeEndFrame 返回的是预览文件坐标（0 起算的帧数），
    // 而蓝标签/蓝条显示在源坐标进度条上，终点帧号必须加上红条偏移（skip + 预览帧数），
    // 例如跳过100帧+上限200帧 → 预览文件200帧，蓝杠覆盖 100…299 帧。
    // 帧号一律 0-based：endFrame 是排他端，蓝标签显示 endFrame-1（337 帧 → 末帧 336），
    // 与右下角「当前帧 / 末帧」（如 0 / 336）同一逻辑；中间蓝字仍是帧数（endFrame-startFrame）。
    _updateRangeDisplay() {
        this._updateFrameCountOverlay();
        if (!this._enableLoadRange) {
            for (const label of [this._redFrameDisplay, this._blueFrameDisplay, this._rangeLenDisplay]) {
                if (label) {
                    label.textContent = "";
                    label.style.display = "none";
                }
            }
            return;
        }
        const dur = this.duration;
        if (!this._redFrameDisplay || !this._canvas || dur <= 0) {
            if (this._redFrameDisplay) this._redFrameDisplay.textContent = "";
            if (this._blueFrameDisplay) this._blueFrameDisplay.textContent = "";
            if (this._rangeLenDisplay) this._rangeLenDisplay.textContent = "";
            return;
        }
        const fps = this._frameRate || 24;
        const startFrame = this._enableLoadRange ? this._skipFrames : 0;
        let endFrame;
        if (!this._enableLoadRange) {
            endFrame = this.getTotalFrames();
        } else if (this._previewLoaded) {
            // 预览已加载：显示源坐标终点 = 红条 + 预览文件实际帧数（预览文件即最终输出片段）
            const previewFrames = this.getTotalFrames() || 0;
            const sourceTotal = this.getSourceTotalFrames() || 0;
            endFrame = previewFrames > 0
                ? Math.min(startFrame + previewFrames, sourceTotal)
                : startFrame + this._frameLimit;
        } else {
            endFrame = this._computeEndFrame();
        }

        // 红色标签：起点帧号（0-based，与主帧数显示一致）
        this._redFrameDisplay.textContent = this._fpsDetected
            ? `${startFrame}`
            : "";

        // 绿色标签（蓝杠处）：区间末帧（0-based）——endFrame 是排他端，减 1 才是末帧；
        // 与右下角「当前帧 / 末帧」一致（337 帧 → 0…336，蓝杠标 336，不是 337）
        const endFrameLabel = Math.max(startFrame, endFrame - 1);
        this._blueFrameDisplay.textContent = this._fpsDetected
            ? `${endFrameLabel}`
            : "";

        // 蓝色标签（红蓝条中间）：帧数上限 = 区间长度（红杠到蓝杠的帧数）
        this._rangeLenDisplay.textContent = this._fpsDetected
            ? `${Math.max(0, endFrame - startFrame)}`
            : "";
    }

    // Canvas 解码架构：不再有 <video> 事件，这些方法保留为空壳兼容外部调用
    _onLoadedMeta = () => {
        // 由 _loadDecoderAsync 触发，不再由 video 事件触发
    };
    _onPlayEvt = () => { /* Canvas 架构由 _startPlaybackLoop 驱动 */ };
    _onPauseEvt = () => { /* Canvas 架构由 _stopPlaybackLoop 驱动 */ };
    _onTimeUpdateEvt = () => { /* Canvas 架构在播放循环中更新 */ };

    // Canvas 架构：_onEndedEvt 仅在非循环模式下由 _startPlaybackLoop 调用
    // P12: 移除循环分支死代码（循环由 _startPlaybackLoop 内联处理）
    _onEndedEvt = () => {
        this._updateFrameCountOverlay();
        this._stopProgressRaf();
        if (this._progressShine) {
            this._progressShine.style.display = "none";
        }
        this.onEnded?.(this);
    };

    _onErrorEvt = (e) => {
        const msg = e?.message || String(e);
        console.warn("[小珠光] 视频加载错误:", msg);
        // P14: 在 UI 上展示错误信息（复用 timeDisplay）
        if (this._loadingSpinner) this._loadingSpinner.style.display = "none";
        if (this._placeholder) this._placeholder.style.display = "flex";
        if (this._videoSurface) this._videoSurface.style.display = "none";
        if (this._timeDisplay) this._timeDisplay.textContent = "错误: " + msg.slice(0, 40);
        // 清理解码器引用
        this._currentDecoder = null;
        this._resetProgress();
        this.onError?.(this, e);
    };

    _updateProgressDisplay(cur, dur) {
        this._updateFrameCountOverlay();
        if (this._isDragging) return;
        if (this._isDraggingMarker) return;

        if (dur > 0) {
            const fps = this._frameRate || 24;
            const sourceTotalFrames = this.getSourceTotalFrames();
            const totalFrames = sourceTotalFrames || this._totalFrames || Math.max(1, Math.round(dur * fps));
            const endFrame = this._computeEndFrame();
            // 预览模式：播放条显示所有帧，进度换算到源坐标（起点=skip），红蓝杠只标注位置
            const base = this._previewLoaded ? this._skipFrames : 0;
            const maxFrame = this._previewLoaded
                ? Math.min(this._skipFrames + (this.getTotalFrames() || 0), totalFrames)
                : endFrame;
            const curFrameIdx = Math.min(Math.floor(cur * fps) + base, maxFrame);
            // 进度条按帧数等分：分母用 totalFrames，使最右侧（curFrameIdx=totalFrames）对应 100%
            const pct = totalFrames > 0 ? (curFrameIdx / totalFrames) * 100 : 0;
            const startPct = this._getStartPct();
            this._progressFill.style.left = startPct + "%";
            this._progressFill.style.width = Math.max(0, pct - startPct) + "%";
            if (this._progressThumb) {
                this._progressThumb.style.left = pct + "%";
                this._progressThumb.style.display = "none";
            }
            // 设了帧数上限时：帧号显示「当前源帧 / 区间末帧」（如跳过 102 + 上限 107 → 102 / 208），
            // 与红蓝杠标注的段窗口一致；没设上限时才显示全片总帧数
            const displayTotal = this._getDisplayTotalFrames(totalFrames);
            if (this._frameDisplay) {
                if (!this._fpsDetected) {
                    this._frameDisplay.textContent = "";
                } else {
                    // 最左=skip，最右=区间末帧（未设上限时=全片总帧数）
                    const shownFrame = Math.min(curFrameIdx, displayTotal);
                    this._frameDisplay.textContent = `${shownFrame} / ${displayTotal}`;
                }
            }
            // 时间显示与源坐标一致：预览播放从 skip 开始；总时间按段窗口末端显示
            this._timeDisplay.textContent = `${this._formatTime(cur + base / fps)} / ${this._formatTime(displayTotal / fps)}`;
            this._updateRangeDisplay();
        }
    }

    _startProgressRaf() {
        this._stopProgressRaf();
        const loop = () => {
            if (this._destroyed || !this._canvas || !this._isPlayingState) return;
            this._updateProgressDisplay(this._currentTime, this.duration || 0);
            this._progressRafId = requestAnimationFrame(loop);
        };
        this._progressRafId = requestAnimationFrame(loop);
    }

    _stopProgressRaf() {
        if (this._progressRafId != null) {
            cancelAnimationFrame(this._progressRafId);
            this._progressRafId = null;
        }
    }

    _onSurfaceClick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        // 立即响应播放/暂停，双击上传通过 _onSurfaceDblClick 回调处理
        // 若双击回调中需要撤销播放，可自行在 onDblClick 中 togglePlay
        this.togglePlay();
    };

    _onSurfaceDblClick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onDblClick?.();
    };

    _onPlaceholderDblClick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onDblClick?.();
    };

    _onStageDblClick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onDblClick?.();
    };

    _forwardWheel = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const cv = app.canvas;
        if (!cv?.canvas || !cv?.ds) return;
        const ds = cv.ds;
        const minS = ds.min_scale || 0.1;
        const maxS = ds.max_scale || 10;

        // 鼠标滚轮 → 画布缩放（以鼠标所在位置为中心）
        const factor = e.deltaY > 0 ? 1 / 1.1 : 1.1;
        const ns = ds.scale * factor;
        if (ns < minS || ns > maxS) return;
        if (typeof ds.changeScale === "function") {
            ds.changeScale(ns, [e.clientX, e.clientY]);
        } else {
            ds.scale = ns;
        }
        cv.setDirty(true, true);
    };

    _seekByClientX(clientX) {
        const dur = this.duration;
        if (!this._canvas || dur <= 0) return;
        const fps = this._frameRate || 24;
        const rect = this._progressBar.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const sourceTotalFrames = this.getSourceTotalFrames();
        const totalFrames = sourceTotalFrames || this._totalFrames || Math.max(1, Math.round(dur * fps));
        const endFrame = this._computeEndFrame();
        // 预览模式：拖动范围 = [skip, min(skip+预览帧数, 源帧数)]，坐标统一为源帧号
        const maxFrame = this._previewLoaded
            ? Math.min(this._skipFrames + (this.getTotalFrames() || 0), totalFrames)
            : endFrame;
        const frameIdx = Math.max(this._skipFrames, Math.min(Math.floor(ratio * totalFrames), maxFrame));
        // 进度条按帧数等分：分母用 totalFrames
        const pct = totalFrames > 0 ? (frameIdx / totalFrames) * 100 : 0;
        if (this._progressFill) {
            const startPct = this._getStartPct();
            this._progressFill.style.left = startPct + "%";
            this._progressFill.style.width = Math.max(0, pct - startPct) + "%";
        }
        if (this._progressThumb) {
            this._progressThumb.style.left = pct + "%";
            this._progressThumb.style.display = "none";
        }
        // 预览模式：源帧号 → 预览文件时间（减去 skip）
        const curTime = this._previewLoaded ? (frameIdx - this._skipFrames) / fps : frameIdx / fps;
        // 分母与 _updateProgressDisplay 保持一致：设了帧数上限时显示段窗口末帧
        const displayTotal = this._getDisplayTotalFrames(totalFrames);
        this._timeDisplay.textContent = `${this._formatTime(frameIdx / fps)} / ${this._formatTime(displayTotal / fps)}`;
        if (this._frameDisplay) {
            if (!this._fpsDetected) this._frameDisplay.textContent = "";
            else this._frameDisplay.textContent = `${Math.min(frameIdx, displayTotal)} / ${displayTotal}`;
        }
        this._updateRangeDisplay();
        this.seek(curTime);
    }

    _onProgressDown = (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        this._isDragging = true;
        if (this._progressShine) {
            this._progressShine.style.display = "block";
        }
        // 拖动播放头 = 立即完全暂停（画面+声音+进度刷新）。
        // 之前只停播放循环、未复位 _isPlayingState：拖动中每次 seek 都会走 seek 的
        // "播放中"分支，反复重启音频播放与解码迭代器——表现为拖动时声音继续、
        // 画面卡顿不跟手（用户反馈"如果还在继续播放就会出问题"即此）。
        this._isPlayingState = false;
        this._stopPlaybackLoop();
        this._stopAudio();
        this._stopProgressRaf();
        this._savedLoop = this._loopPlayback;
        this._seekByClientX(e.clientX);
        if (!this._dragOverlay) {
            this._dragOverlay = document.createElement("div");
            this._dragOverlay.style.cssText =
                "position:fixed;inset:0;z-index:999999;cursor:ew-resize;" +
                "background:transparent;pointer-events:auto;";
        }
        document.body.appendChild(this._dragOverlay);
        this._dragOverlay.addEventListener("pointermove", this._onProgressMove);
        this._dragOverlay.addEventListener("pointerup", this._onProgressUp);
        this._dragOverlay.addEventListener("pointercancel", this._onProgressUp);
        window.addEventListener("mouseup", this._onProgressUp);
        // 兜底修复"偶尔拖动播放条后预览区无响应"：此前鼠标拖到浏览器窗口外松开时，
        // overlay 上的 pointerup 与 window mouseup 都收不到 → overlay 与 _isDragging
        // 残留，全屏透明层罩住预览区，后续点击/拖动全部落空。指针捕获保证 up 必达，
        // window 级 pointerup/pointercancel/blur 再兜一层（alt-tab、切窗口也能复位）。
        try { e.target.setPointerCapture?.(e.pointerId); } catch (_) {}
        window.addEventListener("pointerup", this._onProgressUp);
        window.addEventListener("pointercancel", this._onProgressUp);
        window.addEventListener("blur", this._onDragBlur);
    };

    _onDragBlur = () => {
        // 拖拽中途窗口失焦（alt-tab/切窗口）：立即复位拖拽状态，防止 overlay 残留
        if (this._isDragging) this._cleanupDrag();
    };

    _onProgressMove = (e) => {
        if (!this._isDragging) return;
        e.preventDefault();
        e.stopPropagation();
        this._seekByClientX(e.clientX);
    };

    _cleanupDrag = () => {
        this._isDragging = false;
        if (this._progressShine) {
            this._progressShine.style.display = "none";
        }
        if (this._dragOverlay) {
            this._dragOverlay.removeEventListener("pointermove", this._onProgressMove);
            this._dragOverlay.removeEventListener("pointerup", this._onProgressUp);
            this._dragOverlay.removeEventListener("pointercancel", this._onProgressUp);
            this._dragOverlay.remove();
        }
        window.removeEventListener("mouseup", this._onProgressUp);
        window.removeEventListener("pointerup", this._onProgressUp);
        window.removeEventListener("pointercancel", this._onProgressUp);
        window.removeEventListener("blur", this._onDragBlur);
        if (this._savedLoop !== undefined) {
            this._loopPlayback = this._savedLoop;
            this._savedLoop = undefined;
        }
    };

    _onProgressUp = (e) => {
        if (!this._isDragging) return;
        this._cleanupDrag();
        const suppressClick = (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            window.removeEventListener("click", suppressClick, true);
        };
        window.addEventListener("click", suppressClick, true);
    };

    // ── 标记条拖拽 ──

    // 加载范围终点（0-based 帧号，最大 = totalFrames）
    // 注意：此值为"进度条位置/显示帧号"，实际解码帧索引最大为 totalFrames-1
    _computeEndFrame() {
        // 预览视频已加载：播放终点 = 预览文件实际帧数（转码从 skip 帧开始，坐标从 0 起算）
        if (this._previewLoaded) {
            return this.getTotalFrames() || 0;
        }
        const totalFrames = this.getSourceTotalFrames();
        if (!totalFrames) return 0;
        if (this._frameLimit > 0) {
            return Math.min(this._skipFrames + this._frameLimit, totalFrames);
        }
        return totalFrames;
    }

    _getStartPct() {
        const totalFrames = this.getSourceTotalFrames();
        if (!totalFrames || totalFrames <= 0) return 0;
        // 进度条按帧数等分：分母用 totalFrames
        return (this._skipFrames / totalFrames) * 100;
    }

    // 帧号分母一律是「末帧帧号」（0-based）：337 帧 → 336；跳过102+上限107 → 208。
    // 右下角显示「当前帧号 / 末帧帧号」，与红蓝杠绿标同一量纲。
    _getDisplayTotalFrames(fallback) {
        const totalFrames = this.getSourceTotalFrames()
            || this._totalFrames
            || fallback
            || this.getTotalFrames()
            || 0;
        const lastIndex = totalFrames > 0 ? totalFrames - 1 : 0;
        if (this._frameLimit > 0) {
            const windowLast = this._skipFrames + this._frameLimit - 1;
            if (windowLast > 0) {
                return totalFrames > 0 ? Math.min(windowLast, lastIndex) : windowLast;
            }
        }
        return lastIndex;
    }

    _resetPlaybackToStart() {
        const startPct = this._getStartPct();
        if (this._progressFill) {
            this._progressFill.style.left = startPct + "%";
            this._progressFill.style.width = "0%";
        }
        if (this._canvas) {
            const fps = this._frameRate || 24;
            const seekTime = this._previewLoaded ? 0 : (this._skipFrames / fps);
            this.seek(seekTime);
            const dur = this.duration || 0;
            // 分母与 _updateProgressDisplay 保持一致：设了帧数上限时显示段窗口末帧
            const displayTotal = this._getDisplayTotalFrames(Math.max(1, Math.round(dur * fps)));
            if (this._timeDisplay) {
                this._timeDisplay.textContent = `${this._formatTime(this._skipFrames / fps)} / ${this._formatTime(displayTotal / fps)}`;
            }
            if (this._frameDisplay) {
                if (!this._fpsDetected) {
                    this._frameDisplay.textContent = "";
                } else {
                    // 起点=skip，分母=区间末帧（未设上限时=全片总帧数）
                    this._frameDisplay.textContent = `${Math.min(this._skipFrames, displayTotal)} / ${displayTotal}`;
                }
            }
            this._updateRangeDisplay();
        }
    }

    // 拖动蓝杠（帧数上限）时：把预览画面立即切到「全片帧坐标 sourceFrame」对应的画面，
    // 用于实时观察"加载到这里为止"的截止画面；松手后由 _resetPlaybackToStart 恢复起点。
    _showFrameAtSourceFrame(sourceFrame) {
        const fps = this._frameRate || 24;
        if (fps <= 0) return;
        const totalFrames = this.getSourceTotalFrames();
        if (totalFrames > 0) sourceFrame = Math.max(0, Math.min(sourceFrame, totalFrames - 1));
        // 预览视频坐标起点=0（文件本身已从 skip 帧开始）；未加载预览时用全片坐标
        const frameInPreview = this._previewLoaded ? Math.max(0, sourceFrame - this._skipFrames) : sourceFrame;
        this.seek(frameInPreview / fps);
    }

    _onMarkerDown = (e) => {
        if (!this._enableLoadRange) return;
        if (e.button !== 0) return;
        const dur = this.duration;
        if (!this._canvas || dur <= 0) return;
        const totalFrames = this.getSourceTotalFrames();
        if (!totalFrames || totalFrames <= 1) return;

        e.preventDefault();
        e.stopPropagation();

        this._isDraggingMarker = true;
        this._draggingMarkerType = e.currentTarget === this._loadRangeStart ? 'start' : 'end';
        this._markerDragStartFrame = this._skipFrames;
        // 红杠（跳过帧数）拖动上限 = 全片总帧数：蓝杠位置 = skip+limit 会实时跟随，
        // 不能限制在按下瞬间的 skip+limit（_computeEndFrame）——
        // 否则帧数上限=100 时红杠只能拖到 100 帧，慢速拖动一次按下持续拖就卡死
        this._markerDragEndFrame = (this._draggingMarkerType === 'start')
            ? (this.getSourceTotalFrames() || 0)
            : this._computeEndFrame();

        // 与播放头拖拽一致：红蓝条拖拽期间完全暂停（复位 _isPlayingState，
        // 防止拖动中每次 seek 反复重启音频/迭代器）
        this._isPlayingState = false;
        this._stopPlaybackLoop();
        this._stopAudio();
        this._stopProgressRaf();
        this._savedLoop = this._loopPlayback;

        if (!this._markerDragOverlay) {
            this._markerDragOverlay = document.createElement("div");
            this._markerDragOverlay.style.cssText =
                "position:fixed;inset:0;z-index:999999;cursor:ew-resize;" +
                "background:transparent;pointer-events:auto;";
        }
        document.body.appendChild(this._markerDragOverlay);
        this._markerDragOverlay.addEventListener("pointermove", this._onMarkerMove);
        this._markerDragOverlay.addEventListener("pointerup", this._onMarkerUp);
        this._markerDragOverlay.addEventListener("pointercancel", this._onMarkerUp);
        window.addEventListener("mouseup", this._onMarkerUp);

        this._updateMarkerFromClientX(e.clientX);
    };

    _onMarkerMove = (e) => {
        if (!this._isDraggingMarker) return;
        e.preventDefault();
        e.stopPropagation();
        this._updateMarkerFromClientX(e.clientX);
    };

    _onMarkerUp = (e) => {
        if (!this._isDraggingMarker) return;
        const markerType = this._draggingMarkerType;
        this._isDraggingMarker = false;
        this._draggingMarkerType = null;

        if (this._markerDragOverlay) {
            this._markerDragOverlay.removeEventListener("pointermove", this._onMarkerMove);
            this._markerDragOverlay.removeEventListener("pointerup", this._onMarkerUp);
            this._markerDragOverlay.removeEventListener("pointercancel", this._onMarkerUp);
            this._markerDragOverlay.remove();
        }
        window.removeEventListener("mouseup", this._onMarkerUp);

        if (this._savedLoop !== undefined) {
            this._loopPlayback = this._savedLoop;
            this._savedLoop = undefined;
        }

        this._resetPlaybackToStart();

        if (markerType === 'start') {
            this.onLoadRangeStartDrag?.(this._skipFrames, true);
        } else {
            this.onLoadRangeEndDrag?.(this._frameLimit, true);
        }
    };

    _updateMarkerFromClientX(clientX) {
        const totalFrames = this.getSourceTotalFrames();
        if (!totalFrames || totalFrames <= 1) return;

        const rect = this._progressBar.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        // 进度条按帧数等分：分母用 totalFrames，使最右侧能到达 totalFrames
        const frameIndex = Math.round(ratio * totalFrames);

        if (this._draggingMarkerType === 'start') {
            // 红杠：约束在 [0, endFrame]
            const clamped = Math.max(0, Math.min(frameIndex, this._markerDragEndFrame));
            this._skipFrames = clamped;
            this._updateLoadRangeMarkers();
            // 红蓝标记位置已实时更新，标签数值也必须同帧刷新，不能等松手/重新加载视频。
            this._updateRangeDisplay();
            this._resetPlaybackToStart();
            this.onLoadRangeStartDrag?.(clamped, false);
        } else {
            // 蓝杠：约束在 [startFrame, totalFrames]
            const clamped = Math.max(this._markerDragStartFrame, Math.min(frameIndex, totalFrames));
            // frameIndex → frameLimit（0=加载全部剩余帧）
            const frameLimit = (clamped >= totalFrames) ? 0 : clamped - this._markerDragStartFrame;
            this._frameLimit = frameLimit;
            this._updateLoadRangeMarkers();
            // 实时刷新绿色尾帧号与蓝色区间长度（加载帧上限）。
            this._updateRangeDisplay();
            // 拖动蓝杠（帧数上限）时：预览立即显示蓝杠处画面（"加载到这里为止"的截止画面），
            // 松手后由 _onMarkerUp 的 _resetPlaybackToStart 恢复红杠（起点）位置画面
            this._showFrameAtSourceFrame(clamped);
            this.onLoadRangeEndDrag?.(frameLimit, false);
        }
    }

    getSrc() {
        return this._src || "";
    }

    _onContextMenu = (e) => {
        e.preventDefault();
        if (!this._src) return;
        e.stopPropagation();
        this._showContextMenu(e.clientX, e.clientY);
    };

    _onContextMenuPointerDown = (e) => {
        if (e.button === 2) this._onContextMenu(e);
    };

    _showContextMenu(x, y) {
        const menu = this._contextMenu;
        if (!menu) return;
        const showDesktop = typeof this.onSaveToDesktop === "function";
        const showFrame = this.allowSaveCurrentFrame && !!this._currentDecoder;
        this._contextMenuFrame.style.display = showFrame ? "" : "none";
        const preview = window.xzgSyncPreview;
        const showView = !!(preview?.isEnabled?.() && preview.nodeHasVideo(this._node));
        const nodes = showView ? preview.getSelectedVideoNodes() : [];
        if (showView && !nodes.includes(this._node)) nodes.push(this._node);
        this._contextMenuView.style.display = showView ? "" : "none";
        this._contextMenuCompare.style.display = nodes.length >= 2 ? "" : "none";
        // 宿主节点注入的动态菜单项（node._xzgPlayerMenuItems），如「截取当前帧发送到加载器」
        const extraItems = this._collectNodeMenuItems();
        this._renderExtraContextMenu(extraItems);
        if (!showDesktop && !showView && !showFrame && extraItems.length === 0) return;
        this._contextMenuDesktop.style.display = showDesktop ? "" : "none";
        if (this._node?.type === "XiaozhuguangVideoSaveDaVinci") {
            // 内置项和动态项统一样式；隐藏项不占用分割线位置。
            const rows = [...menu.children].flatMap(el =>
                el === this._contextMenuExtra ? [...el.children] : [el]
            ).filter(el => el.style.display !== "none");
            rows.forEach((el, index) => {
                el.style.fontSize = "14px";
                el.style.borderTop = index ? "1px solid #444" : "none";
            });
        }
        menu.style.left = x + "px";
        menu.style.top = y + "px";
        menu.style.display = "block";
        // 超出视口则反方向弹出
        const rect = menu.getBoundingClientRect();
        if (rect.right > window.innerWidth) menu.style.left = Math.max(0, x - rect.width) + "px";
        if (rect.bottom > window.innerHeight) menu.style.top = Math.max(0, y - rect.height) + "px";
    }

    _hideContextMenu = () => {
        if (this._contextMenu) this._contextMenu.style.display = "none";
    };

    // 收集宿主节点注入的动态菜单项：node._xzgPlayerMenuItems(player) => [{content,color,disabled,callback}]
    // 放在节点上而非播放器实例上，内存模式切换等销毁重建播放器后依然生效。
    _collectNodeMenuItems() {
        try {
            const provider = this._node?._xzgPlayerMenuItems;
            const items = typeof provider === "function" ? provider(this) : null;
            return Array.isArray(items) ? items.filter((i) => i && i.content) : [];
        } catch (e) {
            console.warn("[小珠光] 读取播放器动态菜单项失败:", e);
            return [];
        }
    }

    // 渲染动态菜单项（置于「保存当前帧图片」之后，带分隔线）
    _renderExtraContextMenu(items) {
        const container = this._contextMenuExtra;
        if (!container) return;
        container.replaceChildren();
        for (const item of items || []) {
            const el = document.createElement("div");
            el.style.cssText =
                "padding:6px 16px;font-size:12px;white-space:nowrap;border-top:1px solid #3a3a3a;" +
                "color:" + (item.color || "#ddd") + ";" +
                (item.disabled ? "opacity:.5;cursor:not-allowed;" : "cursor:pointer;");
            el.textContent = item.content;
            if (!item.disabled) {
                el.addEventListener("mouseenter", () => { el.style.background = "#3a3a3a"; });
                el.addEventListener("mouseleave", () => { el.style.background = ""; });
                el.addEventListener("click", (e) => {
                    e.stopPropagation();
                    this._hideContextMenu();
                    item.callback?.(item, undefined, e);
                });
            }
            container.appendChild(el);
        }
        container.style.display = items?.length ? "" : "none";
    }

    _onDocClick = () => {
        this._hideContextMenu();
    };

    _onDocKeyDown = (e) => {
        if (e.key === "Escape") this._hideContextMenu();
    };

    /**
     * 下载视频：统一走 File System Access API（首次默认桌面，二次默认上次路径）。
     * @param {string} url - 视频 URL
     * @param {string} [filename] - 建议文件名（含扩展名），留空则自动生成带时间戳的文件名
     */
    static async downloadVideo(url, filename) {
        await downloadVideo(url, filename || `xzg-video-${xzgTimestamp()}.mp4`);
    }

    /**
     * 另存为视频：与 downloadVideo 相同逻辑，首次默认桌面，二次默认上次路径。
     */
    static async saveAsVideo(url, filename) {
        await downloadVideo(url, filename || `xzg-video-${xzgTimestamp()}.mp4`);
    }

    setFlexLayout(enabled, minHeight = 0, maxVideoH = -1) {
        this._flexContainer = !!enabled;
        this._flexMinHeight = Math.max(0, Number(minHeight) || 0);
        if (maxVideoH >= 0) {
            this._flexMaxVideoH = Math.max(0, Number(maxVideoH) || 0);
        }
        Object.assign(this.container.style, {
            display: enabled ? "flex" : "",
            flexDirection: enabled ? "column" : "",
            minWidth: enabled ? "0" : "",
            minHeight: enabled ? this._flexMinHeight + "px" : "",
            boxSizing: enabled ? "border-box" : "",
        });
        Object.assign(this._stage.style, {
            flex: enabled ? "1 1 0" : "",
            height: enabled ? "0" : "100%",
            minWidth: enabled ? "0" : "",
            minHeight: enabled ? "0" : "",
            overflow: enabled ? "hidden" : "",
        });
        for (const element of [this._videoSurface, this._canvas]) {
            element.style.minWidth = enabled ? "0" : "";
            element.style.minHeight = enabled ? "0" : "";
        }
        this.resize();
    }

    resize() {
        this._updateSurfaceSize();
    }

    _resetProgress() {
        if (this._progressFill) {
            this._progressFill.style.left = "0%";
            this._progressFill.style.width = "0%";
        }
        // 重置时隐藏流星光流
        if (this._progressShine) {
            this._progressShine.style.display = "none";
        }
        if (this._progressThumb) {
            this._progressThumb.style.left = "0%";
            this._progressThumb.style.display = "none";
        }
        if (this._timeDisplay) this._timeDisplay.textContent = "00:00 / 00:00";
        if (this._frameDisplay) this._frameDisplay.textContent = "";
        // 重置时清空红蓝条对应值显示
        this._updateRangeDisplay();
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // Canvas 解码架构核心：load/play/pause/seek
    // ═══════════════════════════════════════════════════════════════════════════

    // 从 URL 中解析 filename 和 type
    _parseVideoUrl(url) {
        if (!url) return { filename: "", type: "input" };
        try {
            const u = new URL(url, location.origin);
            return {
                filename: u.searchParams.get("filename") || "",
                type: u.searchParams.get("type") || "input",
                subfolder: u.searchParams.get("subfolder") || "",
            };
        } catch (_) {
            return { filename: "", type: "input" };
        }
    }

    // 解码源切换：探测视频编码，若 WebCodecs 无法解码（如 HEVC），切换为后端兜底转码的 H.264 产物 URL。
    // 仅在解码入口使用；返回 null 表示原片可直接解码（零开销，沿用原 src）。
    async _ensureDecodableUrl(filename, type, subfolder) {
        try {
            const resp = await api.fetchApi("/xzg/video_ensure_h264", {
                method: "POST",
                body: JSON.stringify({
                    filename,
                    type: type || "input",
                    subfolder: subfolder || "",
                }),
            });
            const data = await resp.json();
            if (!(data && data.transcoded && data.filename)) return null;
            const params = new URLSearchParams({ type: data.type || "input" });
            const slashIdx = data.filename.lastIndexOf("/");
            if (slashIdx >= 0) {
                params.set("subfolder", data.filename.substring(0, slashIdx));
                params.set("filename", data.filename.substring(slashIdx + 1));
            } else {
                params.set("filename", data.filename);
            }
            return `/view?${params.toString()}`;
        } catch (_) {
            return null;
        }
    }

    async _loadDecoderAsync(src) {
        // P1: 竞态 guard —— 每次 load 递增 token，异步完成后校验是否仍是最新
        this._comparisonCacheReady = false;
        this._comparisonFrames = null;
        const token = ++this._loadToken;
        // 对齐 VHS：使用原生 <video> 的节点加载时不弹转圈（即便每次都在 reload 也不显示"读条"）。
        // 加载期间保留上一帧画面，避免黑屏 + 转圈动画造成的"读条"观感。
        if (this._loadingSpinner) this._loadingSpinner.style.display = "none";
        try {
            await _ensureMediabunny();
            if (typeof VideoDecoder === 'undefined') {
                throw new Error("当前浏览器不支持 WebCodecs，请使用 Chrome 94+/Edge 94+/Safari 16.4+");
            }
            const { filename, type, subfolder } = this._parseVideoUrl(src);
            this._currentFilename = filename;
            this._currentType = type;
            // P2: filename 为空时（blob:/data: URL）使用 src 作为 key，避免池化串台
            const poolKey = filename ? (subfolder ? `${subfolder}/${filename}` : filename) : src;
            const poolType = filename ? type : "blob";
            // 解码源切换：HEVC 等 WebCodecs 解不了的编码 → 用后端转码的 H.264 源（懒触发、有缓存）
            let playSrc = src;
            if (filename && !this._previewLoad && !this._preserveSourceQuality) {
                const switched = await this._ensureDecodableUrl(filename, type, subfolder);
                if (switched) playSrc = switched;
            }
            // 预览解码分辨率：优先全分辨率（4320 覆盖 ≤4K，消除降采样锯齿）。
            // 原因：mediabunny 的 CanvasSink 降采样质量较差，把 4K 提前缩到 720p/1080p 后预览再放大
            // 显示会出现明显锯齿；全分辨率解码后由浏览器将大 canvas 平滑缩小到节点尺寸，彻底消除
            // 降采样伪影（显示端始终是"缩小"）。
            // 但 4K 全分辨率解码在低配/大文件/WebCodecs 资源受限场景可能失败，失败时自动降级到
            // 1280 低分辨率保底显示，避免预览丢失（出现"双击上传视频"空态）。
            const previewSides = this._preserveSourceQuality ? [Infinity] : [4320, 1280];
            let lastError = null;
            let loaded = false;
            for (const maxPreviewSide of previewSides) {
                try {
            // 独占解码：池化共享时同一 decoder 的 _renderRafId/_targetFrame/_displayedFrame 为单例状态，
            // 多个播放器连续 seek 时后一个的渲染请求会被前一个抢占（表现为左侧动、右侧静止）
            const decoder = this._exclusiveDecoder
                ? await this._decoderPool.getExclusive(poolKey, poolType, playSrc, maxPreviewSide, { stream: this._streamSource })
                : await this._decoderPool.get(poolKey, poolType, playSrc, null, 0, maxPreviewSide, { stream: this._streamSource });
            // P1: 校验 token，若期间又调用了 load 则放弃本次结果
            // 窗口关闭或切换视频期间，异步解码仍可能刚好完成。
            // 对比预览使用独占解码器；若此时直接 return，会遗留 Blob、帧缓存与 sink
            // 直到页面刷新才有机会回收。失效结果必须由这里主动关闭。
            if (token !== this._loadToken || this._destroyed) {
                if (this._exclusiveDecoder) {
                    try { decoder.close(); } catch (_) {}
                }
                return;
            }
            this._currentDecoder = decoder;
            // 设置视频比例
            if (decoder.width && decoder.height) {
                this._videoRatio = decoder.width / decoder.height;
                this._applyVideoFit();
            }
            // 帧率：直接使用 decoder.fps（mediabunny 精确计算，无需 autoDetectFps）
            // 预览覆盖加载（_previewLoad）：当前 decoder 是片段/转码视频，其帧数≠源总帧数，
            // 不得写入 _sourceTotalFrames/_sourceFps（否则播放条分母变成段帧数、随段变化）
            // 总帧数优先级：后端实测（setBackendFrameCount）> 解码器 frameCount > Math.round(duration×fps) 兜底
            // （容器时长含音轨尾差时 duration×fps 会虚高 1 帧，如 459→460）
            const decoderFps = decoder.fps || 30;
            if (decoderFps > 0 && decoderFps <= 120) {
                if (!this._previewLoad) {
                    this._sourceFps = decoderFps;
                    this._sourceTotalFrames = this._backendFrameCount
                        || decoder.frameCount || Math.round(decoder.duration * decoderFps);
                    if (this._manualFrameRate) {
                        this._rangeTotalFrames = Math.max(1, Math.round(
                            (this._sourceTotalFrames / decoderFps) * this._frameRate));
                    }
                }
                if (!this._manualFrameRate && !this._backendFps) this._frameRate = decoderFps;
                this._fpsDetected = true;
                this._updateFrameTicks();
                this._updateDisplay();
                this._updateLoadRangeMarkers();
                this.onFpsChange?.(this._frameRate);
                this.onSourceFpsDetected?.(decoderFps);
            }
            // P6: 同步 canvas 内部分辨率，避免 drawImage 拉伸模糊
            if (decoder.previewWidth && decoder.previewHeight) {
                this._canvas.width = decoder.previewWidth;
                this._canvas.height = decoder.previewHeight;
            } else if (decoder.width && decoder.height) {
                this._canvas.width = decoder.width;
                this._canvas.height = decoder.height;
            }
            // 隐藏占位提示，显示 canvas
            this._placeholder.style.display = "none";
            this._videoSurface.style.display = "block";
            this._updateSurfaceSize();
            // P6b: 高分辨率(全分辨率)解码时按内存预算收紧播放预缓冲帧数，防止 4K 帧把缓冲撑爆
            const _frameBytes = (this._canvas.width || 1) * (this._canvas.height || 1) * 4;
            this._playbackBufferSize = Math.max(2, Math.min(
                this._playbackBufferMaxFrames,
                Math.floor((200 * 1024 * 1024) / Math.max(_frameBytes, 1))
            ));
            // 渲染首帧
            // 修复首帧黑屏：renderFrame 是 fire-and-forget（只调度 RAF、不等待解码绘制完成），
            // 且部分视频在 time=0 处取不到帧（首帧 PTS 非 0）→ 偶发"首帧黑屏、播放一次后正常"。
            // 改用 renderFrameAwait 真正等待绘制完成（内部带 time=0 时间容错）；不存在时回退旧逻辑。
            const startFrame = this._previewLoad ? 0 : Math.max(0, this._skipFrames || 0);
            const targetFrame = Math.max(0, Math.min(startFrame, Math.max(0, decoder.frameCount - 1)));
            if (typeof decoder.renderFrameAwait === "function") {
                const painted = await decoder.renderFrameAwait(targetFrame, this._canvas);
                if (painted === false) throw new Error("视频首帧未绘制");
            } else {
                await decoder.renderFrame(targetFrame, this._canvas, true);
            }
            if (token !== this._loadToken) return;
            this._currentTime = targetFrame / (this._frameRate || 24);
            this._updateDisplay();
            this._updateLoadRangeMarkers();
            this._updateRangeDisplay();
            // 加载期间用户拖动过播放条：补上被延迟的 seek（见 seek 无解码器分支）
            if (this._pendingSeekTime != null) {
                const _pst = this._pendingSeekTime;
                this._pendingSeekTime = null;
                this.seek(_pst);
            } else if (!this._previewLoad && this._skipFrames > 0) {
                // 源视频重新加载时从当前跳过帧位置起播；预览覆盖文件本身已从
                // 跳过帧开始，仍由 setPreviewLoaded(true) 切换到预览坐标 0。
                this.seek(this._skipFrames / (this._frameRate || 24));
            }
            // P4: 后台预解码音频（不阻塞首帧渲染），避免首次播放时音频延迟
            this._preloadAudio(decoder);
            // 触发 onLoadedMetadata 回调
            this.onLoadedMetadata?.(this);
            this._updateSurfaceSize();
                    loaded = true;
                    break;
                } catch (e) {
                    lastError = e;
                    if (token !== this._loadToken) return;
                    if (maxPreviewSide !== previewSides.at(-1)) {
                        console.warn("[小珠光] 预览解码失败（分辨率上限 " + maxPreviewSide + "），自动降级重试:", e);
                    }
                }
            }
            if (!loaded) {
                throw lastError || new Error("预览解码失败");
            }
        } catch (e) {
            if (token !== this._loadToken) return;
            console.error("[小珠光] Canvas 解码加载失败:", e);
            this._onErrorEvt(e);
        } finally {
            if (token === this._loadToken && this._loadingSpinner) {
                this._loadingSpinner.style.display = "none";
            }
        }
    }

    // P4: 后台预解码音频，首次播放时直接使用，无延迟
    async _preloadAudio(decoder) {
        // 低内存版（B1）：音频改为播放时流式调度，不做整段预解码（数百 MB PCM 不驻留）
        if (this._audioMode === "stream") return;
        if (!decoder || !decoder.hasAudio) return;
        if (this._fullAudioBuffer || this._audioDecoding) return;
        this._audioDecoding = true;
        try {
            this._fullAudioBuffer = await decoder.decodeFullAudio();
        } catch (e) {
            console.warn("[小珠光] 预解码音频失败:", e);
        } finally {
            this._audioDecoding = false;
        }
    }

    load(src, opts = {}) {
        if (this._destroyed) return;
        const wasPreview = this._previewLoad;
        this._src = src || "";
        this._previewLoad = !!(opts && opts.isPreview);
        if (this._sourceRotation != null && (wasPreview || this._previewLoad)) {
            // A decoder may still finish drawing a frame after the source changes.
            // Give it a detached canvas instead of the new source's display target.
            const canvas = this._canvas.cloneNode(false);
            this._canvas.replaceWith(canvas);
            this._canvas = canvas;
        }
        if (this._sourceRotation != null) this._updateSurfaceSize();
        // 只有这一轮 load 的 onLoadedMetadata 完成后才能使用预览坐标。
        // 在切换到新预览期间保留旧的 true 会令普通源视频也从 0 秒起播，
        // 跳过帧数因此失效。
        this._previewLoaded = false;
        this._backendFps = false;
        if (!this._manualFrameRate) {
            this._fpsDetected = false;
        }
        if (this._previewLoad) {
            // 预览覆盖（片段/转码视频盖在预览区）：保留源视频总帧数/帧率，
            // 播放条分母始终是源总帧数（右下角 X / 源总帧数 稳定不变）；
            // 段视频自身帧数由 duration（_totalFrames=null → duration×fps）提供
            this._totalFrames = null;
            this._totalFramesFps = null;
        } else {
            this._sourceFps = null;
            this._sourceTotalFrames = null;
            this._totalFrames = null;
            this._totalFramesFps = null;
            this._rangeTotalFrames = null;
        }
        // 停止播放：加载新视频后进入暂停态。
        // 若不重置 _isPlayingState（旧播放残留 true），后续 seek 恢复播放头时会触发
        // _startAudioPlayback → 新视频只出声、画面静止（视频迭代器未启动）。
        this._isPlayingState = false;
        this._stopPlaybackLoop();
        this._stopAudio();
        // 切换视频时必须清除旧音频缓冲，否则会播放上一个视频的声音
        this._fullAudioBuffer = null;
        this._audioDecoding = false;
        this._stopProgressRaf();
        this._resetProgress();
        this._pendingSeekTime = null;
        if (this._loadRangeStart) this._loadRangeStart.style.display = "none";
        if (this._loadRangeEnd) this._loadRangeEnd.style.display = "none";
        if (this._loadRangeFill) this._loadRangeFill.style.display = "none";
        if (this._rangeLenDisplay) this._rangeLenDisplay.style.display = "none";
        if (this._frameCountOverlay) this._frameCountOverlay.style.display = "none";
        if (src) {
            this._currentDecoder = null;  // 重置引用，_loadDecoderAsync 会重新赋值
            this._placeholder.style.display = "none";
            this._videoSurface.style.display = "block";
            this._loadDecoderAsync(src);
            requestAnimationFrame(() => {
                this._updateSurfaceSize();
            });
        } else {
            // Clearing must invalidate a decoder load already in flight.
            this._loadToken++;
            this._currentDecoder = null;
            this._currentFilename = "";
            this._placeholder.style.display = "flex";
            this._videoSurface.style.display = "none";
            this._videoRatio = 16 / 9;
            if (this._loadingSpinner) this._loadingSpinner.style.display = "none";
        }
    }

    play() {
        if (this._destroyed) return;
        if (!this._canvas || !this._src || !this._currentDecoder) return;
        const fps = this._frameRate || 24;
        // P11: 边界保护 —— _skipFrames 越界时纠正
        const totalFrames = this.getSourceTotalFrames();
        if (totalFrames > 0 && this._skipFrames >= totalFrames) {
            this._skipFrames = Math.max(0, totalFrames - 1);
        }
        const cur = this._currentTime;
        // 预览视频坐标：起点=0（文件本身已从 skip 帧开始）
        const startTime = this._previewLoaded ? 0 : (this._skipFrames / fps);
        const endFrame = this._computeEndFrame();
        const endTime = endFrame / fps;
        // P11: 若 startTime > endTime（无效范围），直接从 0 播放到末尾
        const effectiveStart = startTime <= endTime ? startTime : 0;
        // 播放结束或位置越界时回到起点（含裁剪起点 _skipFrames）
        // 仅当播放头已精确到达末尾（cur >= endTime，1e-6 仅吸收浮点误差）才从头：
        // 暂停在末尾附近（含逐帧浏览到倒数第 1~N 帧）后点击播放应「接着播」，
        // 若用帧时长作容差，末尾几帧会被误判为已播完而跳回起点（对比预览中表现为左侧从头）
        if (this._playbackEnded || cur < effectiveStart || cur >= endTime - 1e-6) {
            this.seek(effectiveStart);
            this._playbackEnded = false;
        }
        this._isPlayingState = true;
        this._updateFrameCountOverlay();
        this._startPlaybackLoop();
        if (!this.playbackReadyGate) this._startAudioPlayback();
        this._startProgressRaf();
        if (this._progressShine) this._progressShine.style.display = "block";
        this.onPlay?.(this);
    }

    pause() {
        this._isPlayingState = false;
        this._updateFrameCountOverlay();
        this._stopPlaybackLoop();
        // P10: 暂停时停止音频源但不丢弃已解码的 buffer，避免重复解码
        this._stopAudioSource();
        this._stopProgressRaf();
        if (this._progressShine && !this._isDragging) {
            this._progressShine.style.display = "none";
        }
        this.onPause?.(this);
    }

    togglePlay() {
        if (!this._canvas || !this._src) return;
        if (this._isPlayingState) {
            this.pause();
        } else {
            this.play();
        }
    }

    // seek：RAF 节流 + 最近帧降级（拖动跟手，不卡顿）
    seek(time) {
        if (!this._canvas) return;
        // 解码器未就绪（视频加载中/失败重建）：记住目标位置，解码完成后补 seek。
        // 此前直接 return——加载完成前拖动播放条会被静默吞掉，表现为预览区无响应。
        if (!this._currentDecoder) {
            this._pendingSeekTime = Math.max(0, time);
            this._currentTime = this._pendingSeekTime;
            return;
        }
        this._playbackEnded = false;
        const dur = this.duration;
        const target = Math.max(0, Math.min(time, dur));
        this._currentTime = target;
        if (this._comparisonFile && !this._comparisonCacheReady && !this._isPlayingState) {
            this._updateProgressDisplay(target, dur);
            return this._seekComparisonFile(target);
        }
        if (this._comparisonCacheReady && !this._isPlayingState) {
            const frames = this._comparisonFrames;
            const index = this._comparisonFile ? this._comparisonFrameIndex(target)
                : Math.max(0, Math.min(frames.length - 1,
                    Math.round((target - frames[0].timestamp) * (this._frameRate || 24))));
            const frame = frames[index];
            this._drawComparisonFrame(frame);
            this._updateProgressDisplay(target, dur);
            return;
        }
        this._updateProgressDisplay(target, dur);
        // P5: 若正在播放，重置音频位置以保持同步
        if (this._isPlayingState) {
            this._startAudioPlayback();
            // 播放中 seek：重置播放循环基准，从新位置继续
            // （否则循环按旧基准推进 expectedFrame，会覆盖 seek 结果，导致对齐/拖动进度条失效）
            const fps = this._frameRate || 24;
            this._playbackStartFrame = Math.max(0, Math.round(target * fps));
            this._playbackMediaStartTime = target;
            this._playbackStartTime = this._comparisonClockTime ?? performance.now();
            this._playbackLastFrame = this._playbackStartFrame - 1;
            try {
                this._currentDecoder.stopPlaybackIterator();
                this._playbackIterator = this._createPlaybackIterator(target);
                this._playbackIteratorDone = false;
                this._playbackBuffer = [];
                this._isBuffering = false;
                this._fillPlaybackBuffer();
            } catch (_) {}
        }
        if (this._comparisonFile) return;
        if (this._scrubRafId) return;
        this._scrubRafId = requestAnimationFrame(() => {
            this._scrubRafId = null;
            const t = this._currentTime;
            const fps = this._frameRate || 24;
            const targetFrame = Math.max(0, Math.min(
                Math.round(t * fps),
                Math.max(0, this._currentDecoder.frameCount - 1)
            ));
            if (this._comparisonCacheReady) {
                const frames = this._comparisonFrames;
                const index = Math.max(0, Math.min(frames.length - 1,
                    Math.round((t - frames[0].timestamp) * fps)));
                this._drawComparisonFrame(frames[index]);
                return;
            }
            this._currentDecoder.renderFrame(targetFrame, this._canvas, true);
        });
    }

    setMuted(muted) {
        this._muted = !!muted;
        this._applyMute();
    }

    _applyMute() {
        if (this._audioGain) {
            this._audioGain.gain.value = this._muted ? 0 : 1;
        }
    }

    setPlaybackRate(rate) {
        // P16: 支持变速播放
        const r = Math.max(0.25, Math.min(4, rate || 1));
        if (this._isPlayingState) {
            // 变速时重置播放起点为当前帧，避免时间漂移
            const fps = this._frameRate || 24;
            this._playbackStartFrame = Math.round(this._currentTime * fps);
            this._playbackStartTime = performance.now();
        }
        this._playbackRate = r;
    }

    setLoop(loop) {
        this._loopPlayback = !!loop;
    }

    setCustomSize(w, h, { aspectRatioOnly = false } = {}) {
        const cw = Math.max(0, Math.floor(w || 0));
        const ch = Math.max(0, Math.floor(h || 0));
        this._customWidth = aspectRatioOnly ? 0 : cw;
        this._customHeight = aspectRatioOnly ? 0 : ch;
        if (cw > 0 && ch > 0) {
            this._customRatio = cw / ch;
        } else {
            this._customRatio = null;
        }
        this._applyVideoFit();
        this._updateSurfaceSize();
        this._updateFrameCountOverlay();
    }

    // 设置画面适配模式：cover(裁剪铺满) | fill(拉伸变形) | contain(留边/完整画面)
    // 由加载器把"比例模式"（裁剪/拉伸/留边）映射后传入，保证预览区与输出一致：
    // 留边(letterbox) 时预览区直接显示完整画面+黑边，而不是裁剪。
    setFitMode(mode) {
        const m = mode === "fill" ? "fill" : (mode === "contain" ? "contain" : "cover");
        if (this._fitMode === m) return;
        this._fitMode = m;
        this._applyVideoFit();
        this._updateSurfaceSize();
    }

    _applyVideoFit() {
        if (!this._canvas) return;
        if (this._fitMode === "cover") {
            // 裁剪铺满：画面按容器比例裁剪边缘
            this._canvas.style.objectFit = "cover";
            this._canvas.style.objectPosition = "center";
            return;
        }
        if (this._fitMode === "fill") {
            // 拉伸变形：画面拉伸填满 surface（surface 已等于容器）
            this._canvas.style.objectFit = "fill";
            this._canvas.style.objectPosition = "center";
            return;
        }
        // contain/留边：完整画面等比缩放，surface 背景（#000）即黑边
        this._canvas.style.objectFit = "contain";
        this._canvas.style.objectPosition = "center";
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // 播放循环：播放迭代器 + 预缓冲队列（参考编辑器架构）
    // ═══════════════════════════════════════════════════════════════════════════
    // Comparison owns this cache for the lifetime of its window.
    async prepareComparisonCache(onProgress = () => {}) {
        const decoder = this._currentDecoder;
        if (!decoder || this._destroyed) throw new Error("视频尚未加载");
        const token = this._loadToken;
        const fps = this._frameRate || 24;
        const startTime = (this._previewLoaded ? 0 : this._skipFrames) / fps;
        const endTime = Math.min(this._computeEndFrame() / fps, decoder.duration || Infinity);
        const frames = [];
        this._comparisonFrames = frames;
        const iterator = decoder.createPlaybackIterator(startTime);
        try {
            while (true) {
                const result = await iterator.next();
                if (this._destroyed || token !== this._loadToken) throw new Error("已关闭视频");
                if (result.done || result.value.timestamp >= endTime) break;
                frames.push(result.value);
                onProgress(Math.max(0, (result.value.timestamp - startTime) / (endTime - startTime)));
            }
            if (!frames.length) throw new Error("没有可缓存的视频帧");
        } finally {
            await decoder.stopPlaybackIterator();
        }
        if (this._destroyed || token !== this._loadToken) throw new Error("已关闭视频");
        this._comparisonCacheReady = true;
        onProgress(1);
    }

    async prepareBackendComparisonCache(src, onProgress) {
        const decoder = this._currentDecoder;
        const fps = this._frameRate || 24;
        const start = (this._previewLoaded ? 0 : this._skipFrames) / fps;
        const end = Math.min(this._computeEndFrame() / fps, decoder.duration);
        const url = new URL(src, location.href);
        const params = url.searchParams;
        if (!params.get("filename") && url.pathname !== "/xzg/davinci/view-abs") {
            return this.prepareComparisonCache(onProgress);
        }
        const controller = new AbortController();
        this._comparisonRequest = controller;
        // 仅在 URL 明确指定代理规格时才缩放缓存。
        const proxyHeight = Math.max(0, Number(params.get("proxy")) || 0);
        try {
            const response = await fetch("/xzg/video_compare_frames", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    token: params.get("token"),
                    filename: params.get("filename"),
                    type: params.get("type") || "input",
                    subfolder: params.get("subfolder") || "",
                    start, end, i420: typeof VideoFrame === "function",
                    max_height: proxyHeight || undefined,
                }),
                signal: controller.signal,
            });
            if (!response.ok || !response.body) {
                throw new Error(`FFmpeg 缓存请求失败（HTTP ${response.status}）`);
            }
            const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
            let pending = "";
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                pending += value;
                const lines = pending.split("\n");
                pending = lines.pop();
                for (const line of lines) {
                    if (!line) continue;
                    const message = JSON.parse(line);
                    if (message.error) throw new Error(message.error);
                    if (message.frames) {
                        const url = `/xzg/video_compare_frames/${encodeURIComponent(message.token)}`;
                        if (this._destroyed || controller.signal.aborted) {
                            this._releaseComparisonFile(url);
                            return;
                        }
                        let offset = 0;
                        const i420 = message.format === "yuv420p";
                        const frames = message.frames.map(([timestamp, width, height]) => {
                            const size = i420
                                ? width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2)
                                : width * height * 4;
                            const frame = { timestamp, width, height, offset, size };
                            offset += size;
                            return frame;
                        });
                        if (!frames.length) {
                            this._releaseComparisonFile(url);
                            throw new Error("FFmpeg returned an empty frame index");
                        }
                        const file = { url, frames, size: offset, i420, color: message.color || null };
                        this._comparisonFile = file;
                        if (message.reused) {
                            console.info("[小珠光视频对比] 命中持久缓存，跳过 FFmpeg 解码", frames.length);
                        }
                        // 按真实单帧字节数收紧/放宽预缓冲：I420 只占 RGBA 的约 1/2.7。
                        const frameBytes = file.frames[0]?.size || 0;
                        if (frameBytes > 0) {
                            this._playbackBufferSize = Math.max(2, Math.min(
                                this._playbackBufferSize || 10,
                                Math.floor((200 * 1024 * 1024) / frameBytes)
                            ));
                        }
                        const timing = { requests: 0, bytes: 0, responseMs: 0, receiveMs: 0, frameViewsMs: 0 };
                        const prepareStart = performance.now();
                        // 小体量：等全部帧缓存完成再允许播放（与旧版一致，最流畅、无逐帧 IO 延迟）。
                        // 超过上限才走按需读取，避免整段原始帧堆进浏览器内存导致崩溃。
                        const fullPreloadLimit = 512 * 1024 * 1024;
                        if (offset <= fullPreloadLimit) {
                            const cachedFrames = [];
                            const batchBytes = 96 * 1024 * 1024;
                            for (let start = 0; start < frames.length;) {
                                let end = start + 1;
                                while (end < frames.length &&
                                    frames[end].offset + frames[end].size - frames[start].offset <= batchBytes) {
                                    end++;
                                }
                                const batch = await this._readComparisonFrames(file, start, end - start, controller.signal, timing);
                                cachedFrames.push(...batch);
                                start = end;
                                onProgress(0.8 + 0.2 * cachedFrames.length / frames.length);
                            }
                            if (this._destroyed || controller.signal.aborted) return;
                            this._comparisonFrames = cachedFrames;
                            this._comparisonCacheReady = true;
                            console.info("[小珠光视频对比] 全量缓存完成", JSON.stringify({
                                filename: params.get("filename") || "绝对路径视频",
                                proxy: proxyHeight ? `${proxyHeight}p` : "original",
                                frames: cachedFrames.length,
                                bytes: offset,
                                elapsedMs: Math.round(performance.now() - prepareStart),
                                ...timing,
                            }));
                            onProgress(1);
                            return;
                        }
                        // 大体量：只预读首帧校验 Range 通路，其余帧在 seek/播放时按需拉取。
                        await this._readComparisonFrames(file, 0, Math.min(2, frames.length), controller.signal, timing);
                        if (this._destroyed || controller.signal.aborted) return;
                        this._comparisonFrames = null;
                        this._comparisonCacheReady = false;
                        this._startComparisonKeepAlive(url);
                        console.info("[小珠光视频对比] 按需读取已启用", JSON.stringify({
                            filename: params.get("filename") || "绝对路径视频",
                            proxy: proxyHeight ? `${proxyHeight}p` : "original",
                            frames: frames.length,
                            frameBytes: frames[0].size,
                            bytes: offset,
                            warmupMs: Math.round(performance.now() - prepareStart),
                            ...timing,
                        }));
                        onProgress(1);
                        return;
                    }
                    onProgress(message.progress * 0.8);
                }
            }
            throw new Error("FFmpeg frame index was not returned");
        } finally {
            controller.abort();
            if (this._comparisonRequest === controller) this._comparisonRequest = null;
        }
    }

    _releaseComparisonFile(url) {
        fetch(url, { method: "DELETE", keepalive: true }).catch(() => {});
    }

    // 按需读取期间服务端缓存仍需存活：默认 30 分钟无访问会回收，定期 HEAD 续期。
    _startComparisonKeepAlive(url) {
        this._stopComparisonKeepAlive();
        this._comparisonKeepAlive = setInterval(() => {
            fetch(url, { method: "HEAD", cache: "no-store" }).catch(() => {});
        }, 10 * 60 * 1000);
    }

    _stopComparisonKeepAlive() {
        if (this._comparisonKeepAlive) {
            clearInterval(this._comparisonKeepAlive);
            this._comparisonKeepAlive = null;
        }
    }

    _comparisonFrameIndex(time) {
        const { frames } = this._comparisonFile;
        let low = 0;
        let high = frames.length;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (frames[middle].timestamp <= time + 0.000001) low = middle + 1;
            else high = middle;
        }
        return Math.max(0, low - 1);
    }

    async _readComparisonFrames(file, start, count, signal, timing) {
        const end = Math.min(start + count, file.frames.length);
        const firstByte = file.frames[start].offset;
        const endByte = file.frames[end]?.offset ?? file.size;
        const requestedAt = performance.now();
        const response = await fetch(file.url, {
            headers: { Range: `bytes=${firstByte}-${endByte - 1}` },
            signal,
        });
        if (response.status !== 206) throw new Error(`读取视频缓存失败（HTTP ${response.status}）`);
        const headersAt = performance.now();
        const data = await response.arrayBuffer();
        const receivedAt = performance.now();
        if (data.byteLength !== endByte - firstByte) throw new Error("视频缓存数据不完整");
        const frames = file.frames.slice(start, end).map(({ timestamp, width, height, offset, size }) => {
            const pixels = new Uint8ClampedArray(data, offset - firstByte, size);
            if (file.i420) return { timestamp, width, height, yuv: pixels, colorSpace: file.color };
            return { timestamp, imageData: new ImageData(pixels, width, height) };
        });
        if (timing) {
            timing.requests++;
            timing.bytes += data.byteLength;
            timing.responseMs += headersAt - requestedAt;
            timing.receiveMs += receivedAt - headersAt;
            timing.frameViewsMs += performance.now() - receivedAt;
        }
        return frames;
    }

    async _seekComparisonFile(time) {
        this._comparisonSeek?.abort();
        const controller = new AbortController();
        this._comparisonSeek = controller;
        try {
            const [frame] = await this._readComparisonFrames(
                this._comparisonFile, this._comparisonFrameIndex(time), 1, controller.signal
            );
            if (!controller.signal.aborted && !this._destroyed && !this._isPlayingState) {
                this._drawComparisonFrame(frame);
            }
        } catch (error) {
            if (!controller.signal.aborted) this.onError?.(error);
        } finally {
            if (this._comparisonSeek === controller) this._comparisonSeek = null;
        }
    }

    _drawComparisonFrame(frame) {
        const ctx = this._canvas.getContext("2d");
        if (frame.imageData || frame.yuv) {
            const { width, height } = frame.imageData || frame;
            if (this._canvas.width !== width || this._canvas.height !== height) {
                this._canvas.width = width;
                this._canvas.height = height;
            }
            if (frame.yuv) {
                const color = frame.colorSpace || {};
                const videoFrame = new VideoFrame(frame.yuv, {
                    format: "I420", codedWidth: width, codedHeight: height,
                    timestamp: Math.round(frame.timestamp * 1000000),
                    colorSpace: {
                        matrix: color.matrix || "bt709",
                        primaries: color.primaries || "bt709",
                        transfer: color.transfer || "bt709",
                        fullRange: !!color.full_range,
                    },
                });
                try {
                    ctx.drawImage(videoFrame, 0, 0);
                } finally {
                    videoFrame.close();
                }
            } else {
                ctx.putImageData(frame.imageData, 0, 0);
            }
        } else {
            ctx.drawImage(frame.canvas, 0, 0, this._canvas.width, this._canvas.height);
        }
    }

    _createPlaybackIterator(time) {
        if (this._comparisonFile && !this._comparisonCacheReady) {
            this._comparisonRead?.abort();
            const controller = new AbortController();
            this._comparisonRead = controller;
            const file = this._comparisonFile;
            // 按帧字节数限制单次 Range 读取量（约 96MB），4K 时自动减小批量
            const frameBytes = file.frames[0]?.size || 1;
            const batchSize = Math.max(1, Math.min(8, Math.floor((96 * 1024 * 1024) / frameBytes)));
            let nextFetch = this._comparisonFrameIndex(time);
            let batch = [];
            let pending = null;
            const startFetch = () => {
                if (pending || nextFetch >= file.frames.length) return;
                const fetchStart = nextFetch;
                const count = Math.min(batchSize, file.frames.length - fetchStart);
                pending = this._readComparisonFrames(file, fetchStart, count, controller.signal)
                    .then((frames) => {
                        nextFetch = fetchStart + frames.length;
                        return frames;
                    });
                pending.catch(() => {});
            };
            const takeBatch = async () => {
                if (!pending) startFetch();
                if (!pending) return false;
                const request = pending;
                pending = null;
                batch = await request;
                // 后台预取下一批，隐藏 Range 读取延迟，避免批边界停顿。
                startFetch();
                return batch.length > 0;
            };
            return {
                next: async () => {
                    if (!batch.length && !(await takeBatch())) return { done: true };
                    return { value: batch.shift(), done: false };
                },
            };
        }
        if (!this._comparisonCacheReady) return this._currentDecoder.createPlaybackIterator(time);
        const frames = this._comparisonFrames;
        let index = this._comparisonFile ? this._comparisonFrameIndex(time)
            : frames.findIndex(frame => frame.timestamp >= time - 0.5 / (this._frameRate || 24));
        if (index < 0) index = frames.length;
        return {next: async () => index < frames.length
            ? {value: frames[index++], done: false} : {done: true}};
    }

    _startPlaybackLoop() {
        this._stopPlaybackLoop();
        if (!this._canvas || !this._currentDecoder) return;
        const decoder = this._currentDecoder;
        const fps = this._frameRate || 24;
        const startLocalTime = this._currentTime;
        const startFrame = Math.max(0, Math.round(startLocalTime * fps));
        // 创建播放迭代器
        this._playbackIterator = this._createPlaybackIterator(startLocalTime);
        if (!this._playbackIterator && this.playbackGroupClock) {
            queueMicrotask(() => {
                if (this._isPlayingState && !this._playbackIterator) {
                    this.onError?.(new Error("无法启动视频顺序解码"));
                }
            });
            return;
        }
        this._playbackIteratorDone = false;
        this._playbackBuffer = [];
        this._playbackStartFrame = startFrame;
        this._playbackMediaStartTime = startLocalTime;
        this._playbackStartTime = performance.now();
        this._isBuffering = false;
        this._fillPlaybackBuffer();
        // P16: 变速播放：frameDuration 除以速率
        const rate = this._playbackRate || 1;
        const frameDuration = 1000 / fps / rate;
        this._playbackLastFrame = startFrame;
        let lastRafTime = performance.now();
        let waitingForGroup = !!this.playbackReadyGate;
        let waitingForFrames = false;
        const loop = (wallTime) => {
            if (!this._isPlayingState || !this._currentDecoder) {
                this._playbackRaf = 0;
                return;
            }
            let now = performance.now();
            if (waitingForGroup) {
                const startTime = this.playbackReadyGate();
                if (startTime == null) {
                    this._playbackRaf = requestAnimationFrame(loop);
                    return;
                }
                waitingForGroup = false;
                this._playbackStartTime = startTime;
                lastRafTime = now;
                this._startAudioPlayback();
            }
            if (this.playbackGroupClock) {
                const groupTime = this.playbackGroupClock(wallTime);
                if (groupTime == null) {
                    if (!waitingForFrames) {
                        waitingForFrames = true;
                        this._stopAudio();
                        this._stopStreamAudio();
                    }
                    this._playbackRaf = requestAnimationFrame(loop);
                    return;
                }
                now = groupTime;
                this._comparisonClockTime = groupTime;
                if (waitingForFrames) {
                    waitingForFrames = false;
                    this._startAudioPlayback();
                }
            }
            // P17: 标签页后台恢复时 RAF 间隔过大，重置计时避免快进追赶
            const rafDelta = now - lastRafTime;
            lastRafTime = now;
            if (rafDelta > 500 && !this.playbackGroupClock) {
                // 后台恢复：重置起始时间，跳到当前应播放的帧
                this._playbackStartTime = now - (this._playbackLastFrame - this._playbackStartFrame) * frameDuration;
            }
            const elapsedMs = now - this._playbackStartTime;
            const expectedFrame = this._playbackStartFrame + Math.floor(elapsedMs / frameDuration);
            const framesToAdvance = Math.min(expectedFrame - this._playbackLastFrame, 5); // P17: 限制单次追赶帧数
            if (this._comparisonFile || this.playbackGroupClock) {
                const targetTime = this._playbackMediaStartTime + Math.max(0, elapsedMs) * rate / 1000;
                let frame;
                while (this._playbackBuffer[0]?.timestamp <= targetTime + 0.000001) {
                    frame = this._playbackBuffer.shift();
                }
                if (frame) {
                    this._drawComparisonFrame(frame);
                    this._currentTime = frame.timestamp;
                    if (!this._comparisonCacheReady) this._fillPlaybackBuffer();
                }
            } else if (framesToAdvance > 0) {
                for (let i = 0; i < framesToAdvance; i++) {
                    if (this._playbackBuffer.length > 0) {
                        const frame = this._playbackBuffer.shift();
                        this._drawComparisonFrame(frame);
                        this._currentTime = frame.timestamp;
                        this._playbackLastFrame++;
                        if (!this._comparisonCacheReady) this._fillPlaybackBuffer();
                    } else {
                        break;
                    }
                }
            }
            // 检查播放结束
            const endFrame = this._computeEndFrame();
            const endTime = endFrame / fps;
            // buffer 耗尽且迭代器已结束：所有源帧已播放完，触发结束
            // 修复：85帧视频最后一帧 timestamp=84/fps < endTime=85/fps，原判断不触发
            if (this._currentTime >= endTime ||
                (this._playbackBuffer.length === 0 && this._playbackIteratorDone && !this._isBuffering)) {
                if (this._loopPlayback) {
                    // P3: 循环回到起点时重建迭代器和清空 buffer，避免第二轮卡死
                    const startTime = this._previewLoaded ? 0 : (this._skipFrames / fps);
                    this._currentTime = startTime;
                    this._playbackIterator = this._createPlaybackIterator(startTime);
                    this._playbackIteratorDone = false;
                    this._playbackBuffer = [];
                    this._playbackStartTime = performance.now();
                    this._playbackMediaStartTime = startTime;
                    const sf = this._previewLoaded ? 0 : this._skipFrames;
                    this._playbackStartFrame = sf;
                    this._playbackLastFrame = sf;
                    this._fillPlaybackBuffer();
                    this._startAudioPlayback();
                } else {
                    // 非循环：定位到结束时间，确保播放头停在最终位置
                    this._currentTime = endTime;
                    this._updateProgressDisplay(endTime, this.duration);
                    this._isPlayingState = false;
                    this._playbackEnded = true;
                    this._onEndedEvt();
                    this._playbackRaf = 0;
                    return;
                }
            }
            this._playbackRaf = requestAnimationFrame(loop);
        };
        this._playbackRaf = requestAnimationFrame(loop);
    }

    async _fillPlaybackBuffer() {
        if (this._isBuffering || !this._isPlayingState) return;
        if (!this._playbackIterator) return;
        if (this._comparisonCacheReady) {
            const frames = this._comparisonFrames;
            const index = this._comparisonFile ? this._comparisonFrameIndex(this._currentTime)
                : frames.findIndex(f => f.timestamp >= this._currentTime - 0.5 / (this._frameRate || 24));
            this._playbackBuffer = index < 0 ? [] : frames.slice(index);
            this._playbackIteratorDone = true;
            return;
        }
        this._isBuffering = true;
        const iterator = this._playbackIterator;
        try {
            while (this._playbackBuffer.length < this._playbackBufferSize && this._isPlayingState) {
                const result = await iterator.next();
                if (iterator !== this._playbackIterator) return;
                if (result.done) {
                    this._playbackIteratorDone = true;  // 所有源帧已解码完
                    break;
                }
                const wc = result.value;
                // 顺序对比解码的 CanvasSink 不复用 canvas，可以直接保留。
                if (wc?.imageData || wc?.yuv || (wc?.canvas && this.playbackGroupClock)) {
                    this._playbackBuffer.push(wc);
                } else if (wc && wc.canvas) {
                    const copy = document.createElement('canvas');
                    copy.width = wc.canvas.width;
                    copy.height = wc.canvas.height;
                    copy.getContext('2d').drawImage(wc.canvas, 0, 0);
                    this._playbackBuffer.push({ canvas: copy, timestamp: wc.timestamp });
                }
            }
        } catch (e) {
            if (iterator !== this._playbackIterator) return;
            console.error("[小珠光] 预缓冲失败:", e);
            if (this._comparisonFile || this.playbackGroupClock) this.onError?.(e);
        } finally {
            if (iterator === this._playbackIterator) this._isBuffering = false;
        }
    }

    _stopPlaybackLoop() {
        this._comparisonClockTime = null;
        this._comparisonRead?.abort();
        this._comparisonRead = null;
        if (this._playbackRaf) {
            cancelAnimationFrame(this._playbackRaf);
            this._playbackRaf = 0;
        }
        this._playbackIterator = null;
        this._playbackIteratorDone = false;
        this._playbackBuffer = [];
        this._isBuffering = false;
        // 释放解码器上的播放迭代器：renderFrame/readFrameCached 在 _playbackIter 活跃时
        // 跳过随机寻址渲染（防与 canvases() 迭代器争抢 sink）。停止播放后若不释放，
        // _playbackIter 残留，后续拖动 seek 的画面更新被屏蔽（只有再次播放才刷新）。
        if (this._currentDecoder && typeof this._currentDecoder.stopPlaybackIterator === "function") {
            this._currentDecoder.stopPlaybackIterator();
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // 音频播放（基于 AudioContext + AudioBufferSink）
    // ═══════════════════════════════════════════════════════════════════════════
    _ensureAudioContext() {
        if (!this._audioCtx) {
            this._audioCtx = new (window.AudioContext || window.webkitAudioContext)();
            this._audioGain = this._audioCtx.createGain();
            this._audioGain.connect(this._audioCtx.destination);
            this._applyMute();
        }
        if (this._audioCtx.state === 'suspended') this._audioCtx.resume();
    }

    async _startAudioPlayback() {
        if (this._destroyed || !this._isPlayingState || !this._currentDecoder || !this._currentDecoder.hasAudio) return;
        const decoder = this._currentDecoder;
        const loadToken = this._loadToken;
        this._ensureAudioContext();
        // 低内存版（B1）：流式音频——不整段解码 PCM 驻留，按 WebAudio 时钟前视调度
        if (this._audioMode === "stream") {
            this._streamAudioStart(this._currentTime);
            return;
        }
        if (!this._fullAudioBuffer) {
            const buffer = await decoder.decodeFullAudio();
            if (this._destroyed || !this._isPlayingState || this._currentDecoder !== decoder || this._loadToken !== loadToken) return;
            this._fullAudioBuffer = buffer;
        }
        if (!this._fullAudioBuffer) return;
        const localTime = this._currentTime;
        // 音频播放时长必须严格限定到（可能被加载上限截断的）画面结束点，否则截断后
        // 画面提前停、声音却一路播完。endTime 与画面播放结束共用 _computeEndFrame()。
        const fps = this._frameRate || this._currentDecoder.fps || 24;
        const endTime = this._computeEndFrame() / fps;
        const playLen = Math.max(endTime - localTime, 0.001);
        this._stopAudioSource();
        try {
            this._audioSource = this._audioCtx.createBufferSource();
            this._audioSource.buffer = this._fullAudioBuffer;
            this._audioSource.connect(this._audioGain);
            this._audioSource.start(0, localTime, playLen);
            this._audioPlayStartOffset = localTime;
            this._audioPlayStartTime = this._audioCtx.currentTime;
        } catch (e) {
            console.warn("[小珠光] 音频播放失败:", e);
        }
    }

    _stopAudioSource() {
        if (this._audioMode === "stream") {
            this._stopStreamAudio();
            return;
        }
        if (this._audioSource) {
            try { this._audioSource.stop(); } catch (_) {}
            this._audioSource = null;
        }
    }

    // ── 流式音频（B1）：前视调度 ────────────────────────────────────────────
    // 原理：以 WebAudio 时钟锚点把"媒体时间↔ctx时间"线性对应；pump 每 150ms
    // 检查未来 1s 内未调度的音频，从解码器 AudioBufferSink 逐段拉取并调度，
    // 任意时刻内存中只有 ~1s 的 PCM + 小排队队列，与视频时长无关。
    _streamAudioStart(localTime) {
        if (!this._currentDecoder || !this._currentDecoder.hasAudio) return;
        this._ensureAudioContext();
        this._stopStreamAudio();
        const fps = this._frameRate || this._currentDecoder.fps || 24;
        this._streamEndMedia = this._computeEndFrame() / fps;
        this._streamAnchorCtx = this._audioCtx.currentTime + 0.08;
        this._streamAnchorMedia = Math.max(0, localTime);
        this._streamQueue = [];
        this._streamDone = false;
        this._streamIter = this._currentDecoder.openAudioIterator(this._streamAnchorMedia);
        this._streamTimer = setInterval(() => { this._streamAudioPump(); }, 150);
        this._streamAudioPump();
    }

    async _streamAudioPump() {
        if (this._audioMode !== "stream" || !this._isPlayingState) return;
        if (this._streamPulling || this._streamDone) return;
        if (!this._streamIter || !this._audioCtx) return;
        this._streamPulling = true;
        try {
            const lookahead = this._audioCtx.currentTime + 1.0;
            // 1) 调度队列里未越界、且按锚点换算后落入前视窗口的音频段
            while (this._streamQueue.length) {
                const item = this._streamQueue[0];
                if (item.timestamp > this._streamEndMedia) { this._streamDone = true; break; }
                const when = this._streamAnchorCtx + (item.timestamp - this._streamAnchorMedia);
                if (when > lookahead) break;
                this._streamQueue.shift();
                try {
                    const src = this._audioCtx.createBufferSource();
                    src.buffer = item.buffer;
                    src.connect(this._audioGain);
                    src.start(Math.max(when, this._audioCtx.currentTime));
                    this._streamSources.push(src);
                    src.onended = () => {
                        const i = this._streamSources.indexOf(src);
                        if (i >= 0) this._streamSources.splice(i, 1);
                    };
                } catch (_) {}
            }
            // 2) 补拉数据（维持 ~16 段排队，覆盖数秒前视窗口）
            while (!this._streamDone && this._streamQueue.length < 16) {
                const next = await this._streamIter.next();
                if (next.done) { this._streamDone = true; break; }
                const w = next.value;
                if (!w?.buffer) continue;
                this._streamQueue.push({ buffer: w.buffer, timestamp: w.timestamp });
                if (w.timestamp > this._streamEndMedia) { this._streamDone = true; break; }
            }
        } finally {
            this._streamPulling = false;
        }
    }

    _stopStreamAudio() {
        if (this._streamTimer) { clearInterval(this._streamTimer); this._streamTimer = null; }
        for (const s of (this._streamSources || [])) {
            try { s.stop(); } catch (_) {}
        }
        this._streamSources = [];
        this._streamQueue = [];
        this._streamIter = null;
        this._streamDone = false;
        this._streamPulling = false;
    }

    _stopAudio() {
        // P10: 仅停止音频源，保留已解码的 _fullAudioBuffer，避免重复解码
        this._stopAudioSource();
    }

    setBackendFrameCount(count) {
        // 后端实测总帧数（权威值）：load 不清空、加载完成后优先采用，
        // 用于保存节点/权威 video_info 提供真实写入帧数，规避 duration×fps 推算虚高（如 459→460）
        if (typeof count === "number" && count > 0) {
            this._backendFrameCount = count;
            if (!this._enableLoadRange) {
                this._totalFrames = count;
                this._sourceTotalFrames = count;
                this._rangeTotalFrames = null;
                this._updateFrameTicks();
                this._updateDisplay();
                this._updateLoadRangeMarkers();
            }
            this._updateFrameCountOverlay();
        }
    }

    clearBackendFrameCount() {
        this._backendFrameCount = null;
        if (!this._enableLoadRange) {
            this._totalFrames = null;
            this._sourceTotalFrames = null;
            this._rangeTotalFrames = null;
            this._updateFrameTicks();
            this._updateDisplay();
            this._updateLoadRangeMarkers();
        }
    }

    setFrameRate(fps) {
        if (typeof fps === "number" && fps > 0) {
            this._frameRate = fps;
            const sourceDuration = this._sourceTotalFrames && this._sourceFps
                ? this._sourceTotalFrames / this._sourceFps : this.duration;
            this._rangeTotalFrames = sourceDuration > 0 ? Math.max(1, Math.round(sourceDuration * fps)) : null;
            this._manualFrameRate = true;
            this._backendFps = false;
            this._fpsDetected = true;
            this._updateFrameTicks();
            this._updateProgressBarSize(this._videoSurface?.offsetHeight || 200);
            this._updateProgressDisplay(this._currentTime || 0, this.duration || 0);
            this._updateLoadRangeMarkers();
            this.onFpsChange?.(fps);
        }
    }

    resetFrameRate() {
        this._manualFrameRate = false;
        this._backendFps = false;
        this._fpsDetected = false;
        this._rangeTotalFrames = null;
        this._totalFrames = null;
        this._frameRate = 24;
        this._updateFrameTicks();
        this._updateProgressBarSize(this._videoSurface?.offsetHeight || 200);
        this._updateDisplay();
        this._updateLoadRangeMarkers();
        this.onFpsChange?.(24);
        // Canvas 架构：fps 由 decoder 直接提供，重新读取
        // 预览覆盖加载（_previewLoad）：decoder 是片段视频，不得覆盖源总帧数/帧率
        if (this._currentDecoder) {
            const fps = this._currentDecoder.fps || 30;
            if (fps > 0 && fps <= 120) {
                this._frameRate = fps;
                if (!this._previewLoad) {
                    this._sourceFps = fps;
                    this._sourceTotalFrames = this._currentDecoder.frameCount || Math.round(this._currentDecoder.duration * fps);
                }
                this._fpsDetected = true;
                this._updateFrameTicks();
                this._updateDisplay();
                this._updateLoadRangeMarkers();
                this.onFpsChange?.(fps);
                this.onSourceFpsDetected?.(fps);
            }
        }
    }

    applyBackendFps(fps, sourceFps = null, rangeFrameCount = null) {
        if (typeof fps === "number" && fps > 0) {
            this._frameRate = fps;
            if (typeof sourceFps === "number" && sourceFps > 0) this._sourceFps = sourceFps;
            const sourceDuration = this._sourceTotalFrames && this._sourceFps
                ? this._sourceTotalFrames / this._sourceFps : this.duration;
            this._rangeTotalFrames = typeof rangeFrameCount === "number" && rangeFrameCount > 0
                ? Math.round(rangeFrameCount)
                : (sourceDuration > 0 ? Math.max(1, Math.round(sourceDuration * fps)) : null);
            this._backendFps = true;
            this._fpsDetected = true;
            this._updateFrameTicks();
            this._updateDisplay();
            this._updateLoadRangeMarkers();
            this.onFpsChange?.(fps);
            this.onSourceFpsDetected?.(this._sourceFps || fps);
        }
    }

    getFrameRate() {
        return this._frameRate || 24;
    }

    setPreviewLoaded(flag) {
        this._previewLoaded = !!flag;
        if (this._previewLoaded) {
            // 切换到预览坐标后，播放头复位到预览文件开头
            this.seek(0);
        }
    }

    getTotalFrames() {
        if (!this._enableLoadRange && this._backendFrameCount) return this._backendFrameCount;
        if (this._totalFrames) return this._totalFrames;
        const dur = this.duration;
        if (dur > 0) {
            return Math.max(1, Math.round(dur * (this._frameRate || 24)));
        }
        return 0;
    }

    getSourceTotalFrames() {
        if (!this._enableLoadRange) return this.getTotalFrames();
        if (this._rangeTotalFrames) return this._rangeTotalFrames;
        if (this._sourceTotalFrames) return this._sourceTotalFrames;
        const dur = this.duration;
        if (dur > 0) {
            const srcFps = this._sourceFps || this._frameRate || 24;
            return Math.max(1, Math.round(dur * srcFps));
        }
        return 0;
    }

    setTotalFrames(count) {
        if (typeof count === "number" && count > 0) {
            this._totalFrames = count;
            // 记录该实测帧数对应的帧率：仅当帧率没再改动时才把实测值当作权威总帧数，
            // 否则改「强制帧率」后总帧数会一直卡在旧值（需运行一次才更新）。
            this._totalFramesFps = this._frameRate || null;
            if (this._sourceTotalFrames === null) {
                this._sourceTotalFrames = count;
            }
            this._updateFrameTicks();
            this._updateDisplay();
            this._updateLoadRangeMarkers();
        }
    }

    setLoadRange(skipFrames, frameLimit) {
        if (!this._enableLoadRange) return;
        this._skipFrames = Math.max(0, parseInt(skipFrames) || 0);
        this._frameLimit = Math.max(0, parseInt(frameLimit) || 0);
        this._updateLoadRangeMarkers();
        this._resetPlaybackToStart();
        this._updateRangeDisplay();
    }

    _updateLoadRangeMarkers() {
        if (!this._enableLoadRange) {
            this._loadRangeStart.style.display = "none";
            this._loadRangeEnd.style.display = "none";
            const visible = this.duration > 0 && this.getTotalFrames() > 0;
            this._loadRangeFill.style.display = visible ? "block" : "none";
            this._loadRangeFill.style.left = "0%";
            this._loadRangeFill.style.width = "100%";
            this._rangeLenDisplay.style.display = "none";
            this._positionLenLabel(0, 100);
            this._redFrameDisplay.style.left = "5px";
            this._redFrameDisplay.style.transform = "translateX(0)";
            this._blueFrameDisplay.style.left = "calc(100% - 5px)";
            this._blueFrameDisplay.style.transform = "translateX(-100%)";
            this._updateRangeDisplay();
            return;
        }
        const dur = this.duration;
        if (!this._progressBar || !this._canvas || dur <= 0) return;
        const totalSourceFrames = this.getSourceTotalFrames();
        if (!totalSourceFrames || totalSourceFrames <= 1) {
            if (this._loadRangeStart) this._loadRangeStart.style.display = "none";
            if (this._loadRangeEnd) this._loadRangeEnd.style.display = "none";
            if (this._loadRangeFill) this._loadRangeFill.style.display = "none";
            if (this._rangeLenDisplay) this._rangeLenDisplay.style.display = "none";
            return;
        }
        const startFrame = this._skipFrames;
        let endFrame;
        if (this._previewLoaded) {
            // 预览已加载：蓝条按源坐标定位 = 红条 + 预览文件实际帧数（与 _updateRangeDisplay 一致），
            // 避免蓝条停在预览帧数（如跳过100+上限200 → 蓝条在300而非200）
            const previewFrames = this.getTotalFrames() || 0;
            endFrame = previewFrames > 0
                ? Math.min(startFrame + previewFrames, totalSourceFrames)
                : startFrame + this._frameLimit;
        } else if (this._frameLimit > 0) {
            endFrame = Math.min(startFrame + this._frameLimit, totalSourceFrames);
        } else {
            endFrame = totalSourceFrames;
        }
        if (startFrame >= totalSourceFrames || endFrame < 0 || startFrame > endFrame) {
            if (this._loadRangeStart) this._loadRangeStart.style.display = "none";
            if (this._loadRangeEnd) this._loadRangeEnd.style.display = "none";
            if (this._loadRangeFill) this._loadRangeFill.style.display = "none";
            if (this._rangeLenDisplay) this._rangeLenDisplay.style.display = "none";
            return;
        }
        // 进度条按帧数等分：分母用 totalSourceFrames，使最右侧（endFrame=totalSourceFrames）对应 100%
        const denom = totalSourceFrames;
        const startPct = (startFrame / denom) * 100;
        const endPct = (endFrame / denom) * 100;
        const barW = this._progressBar.offsetWidth || 300;
        const edgeOffsetPct = barW > 0 ? (1 / barW) * 100 : 0.35;
        const clampedStartPct = Math.max(edgeOffsetPct, startPct);
        const clampedEndPct = Math.min(100 - edgeOffsetPct, endPct);
        if (this._loadRangeStart) {
            this._loadRangeStart.style.display = "block";
            this._loadRangeStart.style.left = clampedStartPct + "%";
            this._positionRedLabel(clampedStartPct, barW);
        }
        if (this._loadRangeEnd) {
            this._loadRangeEnd.style.display = "block";
            this._loadRangeEnd.style.left = clampedEndPct + "%";
            this._positionBlueLabel(clampedEndPct, barW);
        }
        // 区间长度标签（帧数上限值）：定位在红蓝条中间（与竖线一致的 clamp 值）
        if (this._rangeLenDisplay) {
            this._rangeLenDisplay.style.display = "block";
            this._positionLenLabel(clampedStartPct, clampedEndPct);
        }
        if (this._loadRangeFill) {
            this._loadRangeFill.style.display = "block";
            this._loadRangeFill.style.left = startPct + "%";
            this._loadRangeFill.style.width = (endPct - startPct) + "%";
        }
    }

    _positionRedLabel(pct, barW) {
        if (!this._redFrameDisplay) return;
        const centerPx = (pct / 100) * barW;
        const leftPx = centerPx + 5;
        this._redFrameDisplay.style.left = leftPx + "px";
        this._redFrameDisplay.style.transform = "translateX(0)";
    }

    _positionBlueLabel(pct, barW) {
        if (!this._blueFrameDisplay) return;
        const centerPx = (pct / 100) * barW;
        const rightPx = centerPx - 5;
        this._blueFrameDisplay.style.left = rightPx + "px";
        this._blueFrameDisplay.style.transform = "translateX(-100%)";
    }

    // 区间长度标签（帧数上限值）：水平居中于红蓝条之间。
    // 用百分比定位（translateX(-50%) 自身居中），进度条宽度变化（节点/窗口 resize）
    // 时自动保持居中，无需像素重算
    _positionLenLabel(startPct, endPct) {
        if (!this._rangeLenDisplay) return;
        const midPct = (startPct + endPct) / 2;
        this._rangeLenDisplay.style.left = midPct + "%";
        this._rangeLenDisplay.style.transform = "translateX(-50%)";
    }

    // Canvas 架构：fps 由 decoder 精确提供，无需复杂的 autoDetectFps
    // 保留空壳方法兼容外部调用（_onPlayEvt 等历史代码可能引用）
    autoDetectFps() {
        if (this._manualFrameRate || this._backendFps || this._detectingFps) return;
        if (!this._currentDecoder) return;
        const fps = this._currentDecoder.fps || 30;
        if (fps > 0 && fps <= 120) {
            this._frameRate = fps;
            if (!this._previewLoad) {
                this._sourceFps = fps;
                this._sourceTotalFrames = this._currentDecoder.frameCount || Math.round(this._currentDecoder.duration * fps);
            }
            this._fpsDetected = true;
            this._updateFrameTicks();
            this._updateDisplay();
            this._updateLoadRangeMarkers();
            this.onFpsChange?.(fps);
            this.onSourceFpsDetected?.(fps);
        }
    }

    _updateFrameCountOverlay() {
        const overlay = this._frameCountOverlay;
        if (!overlay) return;
        let count;
        if (this._frameCountOverlayMode === "range") {
            // 后端实测帧数仅在「帧率没再被改动」时才算权威：
            // 改「强制帧率」后总帧数必须立刻按新帧率换算，否则要运行一次才更新。
            const fps = this._frameRate || 0;
            const backendAuthoritative = !!this._totalFrames && this._totalFramesFps != null
                && Math.abs(this._totalFramesFps - fps) < 1e-6;
            if (backendAuthoritative) {
                count = this._totalFrames;
            } else {
                const totalFrames = this.getSourceTotalFrames();
                const endFrame = totalFrames > 0
                    ? (this._frameLimit > 0
                        ? Math.min(this._skipFrames + this._frameLimit, totalFrames)
                        : totalFrames)
                    : (this.getTotalFrames() || 0);
                count = Math.max(0, endFrame - this._skipFrames);
            }
        } else {
            count = this._backendFrameCount || this.getTotalFrames();
        }
        this._frameCountLabel.textContent = String(Math.round(count || 0));
        if (this._resolutionLabel) {
            let width = this.videoWidth;
            let height = this.videoHeight;
            if (!this._previewLoad && (this._sourceRotation === 90 || this._sourceRotation === 270)) {
                [width, height] = [height, width];
            }
            const ratio = width > 0 && height > 0 ? width / height : 0;
            if (this._customWidth || this._customHeight) {
                width = this._customWidth || (ratio ? Math.round(this._customHeight * ratio / 8) * 8 : 0);
                height = this._customHeight || (ratio ? Math.round(this._customWidth / ratio / 8) * 8 : 0);
            }
            const hasResolution = width > 0 && height > 0;
            this._resolutionLabel.textContent = hasResolution ? `${width} × ${height}` : "";
            this._resolutionLabel.style.display = hasResolution ? "block" : "none";
        }
        if (this._fpsLabel) {
            const fps = this.getFrameRate();
            this._fpsLabel.textContent = `${Number(fps.toFixed(2))} fps`;
        }
        overlay.style.display = this._src && this._currentDecoder && !this._isPlayingState
            && Number.isFinite(count) ? "block" : "none";
        this._positionFrameCountOverlay();
    }

    _positionFrameCountOverlay() {
        const overlay = this._frameCountOverlay;
        if (!overlay || overlay.style.display === "none") return;
        const leftGutter = this._videoSurface.offsetLeft;
        const badgeWidth = overlay.offsetWidth;
        // 留白放得下时居中摆放，窄节点则沿用画面内的位置。
        overlay.style.left = leftGutter >= badgeWidth + 8
            ? `-${Math.floor((leftGutter + badgeWidth) / 2)}px`
            : "12px";
    }

    _updateDisplay() {
        this._updateProgressDisplay(this._currentTime || 0, this.duration || 0);
    }

    // Canvas 架构 getters
    get isPlaying() { return !!this._isPlayingState; }
    // 对比窗口用此状态区分“文件已加载”与“当前预读帧是否充足”。
    // 不暴露内部队列本身，避免外部误修改播放状态。
    getPlaybackBufferState() {
        return {
            bufferedFrames: this._playbackBuffer.length,
            targetFrames: this._playbackBufferSize,
            isFilling: this._isBuffering,
            exhausted: this._playbackIteratorDone,
        };
    }
    get currentTime() { return this._currentTime ?? 0; }
    get duration() { return this._currentDecoder?.duration ?? 0; }
    get videoWidth() { return this._currentDecoder?.width ?? 0; }
    get videoHeight() { return this._currentDecoder?.height ?? 0; }
    // 兼容外部访问：返回 null（Canvas 架构无 video 元素）
    get videoElement() { return null; }
    get src() { return this._src; }

    setPlaceholder(text) {
        if (this._placeholder) this._placeholder.textContent = text;
    }

    destroy() {
        this._comparisonRequest?.abort();
        this._comparisonSeek?.abort();
        this._stopComparisonKeepAlive();
        if (this._comparisonFile) {
            this._releaseComparisonFile(this._comparisonFile.url);
            this._comparisonFile = null;
        }
        this._comparisonCacheReady = false;
        this._comparisonFrames = null;
        if (this._destroyed) return;
        this._destroyed = true;
        this._isPlayingState = false;
        // 使仍在进行的 _loadDecoderAsync 结果失效。配合其完成后的 close，
        // 保证关闭同步对比窗口不会留下迟到的独占解码器。
        this._loadToken++;
        // Canvas 架构清理
        this._stopPlaybackLoop();
        this._stopAudio();
        this._stopStreamAudio();
        this._stopProgressRaf();
        if (this._onVisibilityChange) {
            document.removeEventListener("visibilitychange", this._onVisibilityChange);
            this._onVisibilityChange = null;
        }
        if (this._scrubRafId) {
            cancelAnimationFrame(this._scrubRafId);
            this._scrubRafId = null;
        }
        if (this._audioCtx) {
            try { this._audioCtx.close(); } catch (_) {}
            this._audioCtx = null;
            this._audioGain = null;
            this._audioSource = null;
        }
        // 释放当前解码器引用（池化管理，不主动销毁；独占解码器需主动 close 防泄漏）
        if (this._exclusiveDecoder && this._currentDecoder) {
            try { this._currentDecoder.close(); } catch (_) {}
        }
        this._currentDecoder = null;
        if (this._dblClickTimer) {
            clearTimeout(this._dblClickTimer);
            this._dblClickTimer = null;
        }
        if (this._resizeObserver) {
            this._resizeObserver.disconnect();
            this._resizeObserver = null;
        }
        if (this._placeholder) {
            this._placeholder.removeEventListener("dblclick", this._onPlaceholderDblClick);
            this._placeholder.removeEventListener("wheel", this._forwardWheel);
            this._placeholder.remove();
        }
        if (this._bottomBar) {
            // P8: 修正事件类型为 pointerdown（与注册时一致）
            this._bottomBar.removeEventListener("pointerdown", this._onProgressDown);
            this._bottomBar.removeEventListener("wheel", this._forwardWheel);
        }
        // P8: 从 document 清理改为从 window 清理（与注册位置一致）
        window.removeEventListener("mousemove", this._onProgressMove);
        window.removeEventListener("mouseup", this._onProgressUp);
        window.removeEventListener("mouseup", this._onMarkerUp);
        if (this._markerDragOverlay) {
            this._markerDragOverlay.removeEventListener("pointermove", this._onMarkerMove);
            this._markerDragOverlay.removeEventListener("pointerup", this._onMarkerUp);
            this._markerDragOverlay.removeEventListener("pointercancel", this._onMarkerUp);
            this._markerDragOverlay.remove();
            this._markerDragOverlay = null;
        }
        if (this._loadRangeStart) {
            this._loadRangeStart.removeEventListener("pointerdown", this._onMarkerDown);
        }
        if (this._loadRangeEnd) {
            this._loadRangeEnd.removeEventListener("pointerdown", this._onMarkerDown);
        }
        if (this._videoSurface) {
            this._videoSurface.removeEventListener("click", this._onSurfaceClick);
            this._videoSurface.removeEventListener("dblclick", this._onSurfaceDblClick);
            this._videoSurface.removeEventListener("wheel", this._forwardWheel);
            this._videoSurface.removeEventListener("contextmenu", this._onContextMenu);
        }
        if (this._placeholder) this._placeholder.remove();
        if (this._loadingSpinner) this._loadingSpinner.remove();
        if (this._canvas) {
            // 移除 DOM 节点不会在所有浏览器中立即释放 Canvas backing store；
            // 先归零可主动归还高分辨率对比预览占用的图像内存。
            this._canvas.width = 0;
            this._canvas.height = 0;
            this._canvas.remove();
        }
        if (this._videoSurface) this._videoSurface.remove();
        if (this._progressContainer) this._progressContainer.remove();
        if (this._progressThumb) this._progressThumb.remove();
        if (this._frameDisplay) this._frameDisplay.remove();
        if (this._stage) {
            this._stage.removeEventListener("wheel", this._forwardWheel);
            this._stage.removeEventListener("dblclick", this._onStageDblClick);
            this._stage.removeEventListener("contextmenu", this._onContextMenu);
            this._stage.removeEventListener("pointerdown", this._onContextMenuPointerDown);
            this._stage.remove();
        }
        this._canvas = null;
        this._videoSurface = null;
        this._loadingSpinner = null;
        this._controlsLayer = null;
        this._playOverlay = null;
        this._bottomBar = null;
        this._timeDisplay = null;
        this._progressContainer = null;
        this._progressBar = null;
        this._progressFill = null;
        this._progressThumb = null;
        this._progressShine = null;
        this._loadRangeStart = null;
        this._loadRangeEnd = null;
        this._loadRangeFill = null;
        this._frameDisplay = null;
        this._redFrameDisplay = null;
        this._blueFrameDisplay = null;
        this._rangeLenDisplay = null;
        this._loopBtn = null;
        this._muteBtn = null;
        this._buttonRow = null;
        this._placeholder = null;
        this._stage = null;
        this._progressRafId = null;
        if (this._contextMenu) {
            document.removeEventListener("click", this._onDocClick);
            document.removeEventListener("keydown", this._onDocKeyDown);
            this._contextMenu.remove();
        }
        this._contextMenu = null;
        this._contextMenuView = null;
        this._contextMenuCompare = null;
        this._node = null;
        this._contextMenuDesktop = null;
        this._contextMenuExtra = null;
    }
}
