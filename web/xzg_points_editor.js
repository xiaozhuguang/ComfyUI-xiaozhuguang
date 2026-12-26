import { queueScoped, executionId, isPartialRun } from "./lib/xzg_scoped_queue.mjs";
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { xzgT } from "./xzg_i18n.js";

const maskHistoryRecorders = new WeakMap();
const emptyTrackingViewers = new WeakMap();
// 标签切换会重建节点。只保留预览清单和视图，标注始终从 regions_data 读取。
const trackingPreviews = new Map();
// 同一页面的全部手工跟踪节点共用一次加点提示。
let trackingPinHintShown = false;
api.addEventListener("xzg_manual_tracking_empty", ({detail}) => {
    if (!detail) return;
    const node = app.graph?.getNodeById(detail.node);
    const showInViewer = node && emptyTrackingViewers.get(node);
    if (showInViewer) showInViewer(detail);
    else showEmptyTrackingDialog(detail.message);
});
const queueMaskHistory = api.queuePrompt;
api.queuePrompt = async function (index, prompt, ...args) {
    const pending = [];
    if (!isPartialRun(prompt, args[0])) {
        for (const [id, entry] of Object.entries(prompt?.output || {})) {
            if (entry.class_type !== "VideoWatermarkDetector") continue;
            const node = app.graph?.getNodeById(id);
            const record = node && maskHistoryRecorders.get(node);
            const data = entry.inputs?.regions_data;
            if (record && typeof data === "string") pending.push([record, data]);
        }
    }
    const result = await queueMaskHistory.call(this, index, prompt, ...args);
    if (result?.prompt_id != null) {
        for (const [record, data] of pending) record(data);
    }
    return result;
};

const getRealURL = obj => {
    return api.apiURL(`/view?filename=${encodeURIComponent(obj.filename)}&type=${obj.type}&subfolder=${obj.subfolder}&rand=${Math.random()}`)
}

const chainCallback = (object, property, callback) => {
    if (object == undefined) {
        console.error("Tried to add callback to non-existant object")
        return;
    }
    if (property in object) {
        const callback_orig = object[property]
        object[property] = function () {
            const r = callback_orig.apply(this, arguments);
            callback.apply(this, arguments);
            return r
        };
    } else {
        object[property] = callback;
    }
}

// ============================================================================
// 会话级点缓存：切换工作流 / 更换图片均不丢失；仅刷新浏览器（模块重载）后清空
// key: `${workflowKey}::${nodeId}`，value 与 info widget 的 JSON 同构
// ============================================================================
const POINTS_SESSION_CACHE = new Map();

const getSessionWfKey = () => {
    try {
        const wfStore = app?.extensionManager?.workflow;
        if (wfStore?.workflows && Array.isArray(wfStore.workflows) && typeof wfStore.isActive === 'function') {
            const wf = wfStore.workflows.find(w => wfStore.isActive(w));
            if (wf) return String(wf.path || wf.name || wf.id || "");
        }
    } catch (e) {}
    return "";
};

const sessionCacheKey = (node) => `${getSessionWfKey()}::${node?.id}`;

app.registerExtension({
    name: "Comfy.Xiaozhuguang.PointsEditor",
    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        const nodeName = nodeData.name;
        if (nodeName === "XiaozhuguangPointsEditor") {
            chainCallback(nodeType.prototype, "onNodeCreated", function() {
                const container = document.createElement("div");
                // 高度由 ComfyUI 的 DOM widget 布局统一管理，避免画布缩放后出现透明溢出区域。
                container.style.cssText = "position: relative; width: 100%; min-width: 0; min-height: 0; background: #0f1011; overflow: hidden; box-sizing: border-box; border-radius: 4px; margin: 0; padding: 0; display: flex; flex-direction: column;";

                const toolbar = document.createElement("div");
                toolbar.style.cssText = "flex: 0 0 32px; width: 100%; background: #222; display: flex; align-items: center; justify-content: space-between; padding: 0 4px; box-sizing: border-box; border-bottom: 1px solid #333; z-index: 10;";

                const leftGroup = document.createElement("div");
                leftGroup.style.display = "flex";
                leftGroup.style.gap = "4px";

                const createBtn = (iconSvg, title, onClick, isActive = false) => {
                    const btn = document.createElement("div");
                    btn.style.cssText = `width: 24px; height: 24px; display: flex; align-items: center; justify-content: center; cursor: pointer; border-radius: 4px; color: ${isActive ? '#fff' : '#ccc'}; background-color: ${isActive ? '#444' : 'transparent'};`;
                    btn.innerHTML = iconSvg;
                    btn.title = title;
                    btn.onmouseover = () => { if (!btn.classList.contains("active")) btn.style.backgroundColor = "#333"; };
                    btn.onmouseout = () => { if (!btn.classList.contains("active")) btn.style.backgroundColor = "transparent"; };
                    btn.onclick = onClick;
                    return btn;
                };

                const undoIcon = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z"/></svg>`;
                const redoIcon = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M18.4 10.6C16.55 9 14.15 8 11.5 8c-4.65 0-8.58 3.03-9.96 7.22L3.9 16c1.05-3.19 4.05-5.5 7.6-5.5 1.95 0 3.73.72 5.12 1.88L13 16h9V7l-3.6 3.6z"/></svg>`;
                const resetIcon = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>`;
                const pointIcon = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>`;
                const boxIcon = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2" stroke-dasharray="4 4"/></svg>`;
                const undoBtn = createBtn(undoIcon, "撤销", () => this.undo());
                const redoBtn = createBtn(redoIcon, "重做", () => this.redo());
                const resetBtn = createBtn(resetIcon, "清空全部", () => {
                    const { positivePoints, negativePoints, bboxes } = this.canvasWidget;
                    if (positivePoints.length === 0 && negativePoints.length === 0 && bboxes.length === 0) return;
                    this.canvasWidget.positivePoints = [];
                    this.canvasWidget.negativePoints = [];
                    this.canvasWidget.bboxes = [];
                    this.canvasWidget.history = [];
                    this.canvasWidget.historyIndex = -1;
                    this.redrawCanvas();
                    this.updateUndoRedoUI();
                    this.updateWidgetValue();
                });

                leftGroup.appendChild(undoBtn);
                leftGroup.appendChild(redoBtn);
                leftGroup.appendChild(resetBtn);

                const rightGroup = document.createElement("div");
                rightGroup.style.display = "flex";
                rightGroup.style.gap = "4px";

                let pointBtn, boxBtn;

                const setMode = (mode) => {
                    this.canvasWidget.mode = mode;
                    pointBtn.style.backgroundColor = mode === 'point' ? '#444' : 'transparent';
                    pointBtn.classList.toggle("active", mode === 'point');
                    pointBtn.style.color = mode === 'point' ? '#fff' : '#ccc';
                    boxBtn.style.backgroundColor = mode === 'box' ? '#444' : 'transparent';
                    boxBtn.classList.toggle("active", mode === 'box');
                    boxBtn.style.color = mode === 'box' ? '#fff' : '#ccc';
                    // 修复 7: 框模式用 crosshair，点模式也用 crosshair（统一）
                    canvas.style.cursor = 'crosshair';
                };

                pointBtn = createBtn(pointIcon, "点模式 (P)", () => setMode('point'), true);
                pointBtn.classList.add("active");
                boxBtn = createBtn(boxIcon, "框模式 (B)", () => setMode('box'), false);

                rightGroup.appendChild(pointBtn);
                rightGroup.appendChild(boxBtn);

                toolbar.appendChild(leftGroup);
                toolbar.appendChild(rightGroup);
                container.appendChild(toolbar);

                const canvasWrapper = document.createElement("div");
                canvasWrapper.style.cssText = "flex: 1 1 0; width: 100%; min-width: 0; min-height: 0; position: relative; overflow: hidden; display: flex; align-items: center; justify-content: center; background: #0f1011;";
                container.appendChild(canvasWrapper);

                const canvas = document.createElement("canvas");
                canvas.width = 512;
                canvas.height = 512;
                canvas.style.cssText = "display: block; width: 100%; height: 100%; min-width: 0; min-height: 0; object-fit: contain; cursor: crosshair;";
                canvasWrapper.appendChild(canvas);

                const ctx = canvas.getContext("2d");

                const tracker = document.createElement("div");
                // 始终占位 48px：播放条槽（20px）+ 帧显示行，多帧/单帧布局统一，避免切换时画布尺寸跳变
                tracker.style.cssText = "flex: 0 0 48px; width: 100%; background: #222; display: flex; flex-direction: column; align-items: stretch; gap: 3px; padding: 4px 8px; box-sizing: border-box; border-top: 1px solid #333;";

                // 播放条槽（无阴影背景）：播放头滑块放入其中，位于帧显示上方
                const kfBar = document.createElement("div");
                kfBar.className = "xzg-kfbar";
                kfBar.style.cssText = "position:relative;width:100%;height:20px;background:transparent;border-radius:2px;";

                const frameInfo = document.createElement("div");
                frameInfo.style.cssText = "color: #ccc; font-family: monospace; font-size: 14px; min-width: 40px; text-align: center; user-select: none;";
                frameInfo.innerText = "0/0";

                const slider = document.createElement("input");
                slider.type = "range";
                slider.min = "0";
                slider.max = "0";
                slider.value = "0";
                slider.step = "1";
                slider.disabled = true;
                slider.style.cssText = "position:absolute;left:0;top:50%;transform:translateY(-50%);width:100%;height:4px;cursor:default;accent-color:#e8c547;opacity:0.3;pointer-events:none;";

                tracker.appendChild(kfBar);
                kfBar.appendChild(slider);
                tracker.appendChild(frameInfo);
                container.appendChild(tracker);

                slider.addEventListener("input", (e) => {
                    // 帧号 0..总帧数：v=0 第1帧，v=总帧数显示最后一帧画面（30帧时 0..30，0/30、29/30、30/30）
                    const v = parseInt(e.target.value);
                    this.canvasWidget.frameIndex = v;
                    const idx = Math.min(v, Math.max(0, this.canvasWidget.previewFrames.length - 1));
                    this.canvasWidget.frameInfo.innerText = `${v}/${this.canvasWidget.previewFrames.length}`;
                    this.updateWidgetValue();

                    const img = new Image();
                    img.onload = () => {
                        applyCanvasImage(img);
                    };
                    img.src = getRealURL(this.canvasWidget.previewFrames[idx]);
                });

                this.canvasWidget = {
                    canvas: canvas,
                    canvasWrapper: canvasWrapper,   // prototype.redrawCanvas 通过它取容器尺寸
                    ctx: ctx,
                    container: container,
                    tracker: tracker,
                    slider: slider,
                    frameInfo: frameInfo,
                    image: null,
                    positivePoints: [],
                    negativePoints: [],
                    bboxes: [],
                    hoveredItem: null,     // 修复 1: 悬停标记 {type:'point', subType:'pos'|'neg', index}
                    movingItem: null,       // 修复 1: 拖拽移动中的项目
                    mode: 'point',
                    history: [],
                    historyIndex: -1,
                    isDrawingBox: false,
                    currentBox: null,
                    frameIndex: 0,
                    previewFrames: [],
                    clarity: 1.0,           // 修复 8: 前端知晓清晰度
                    MAX_HISTORY: 50,        // 修复 5: 限制历史数量
                    // 性能优化：原图渲染的离屏缓存 + rAF 合并标记
                    _baseCache: (() => { const c = document.createElement("canvas"); c.width = 1; c.height = 1; return c; })(),
                    _baseKey: null,          // { image, w, h }：决定是否重建原图缓存
                    _redrawScheduled: false,
                };

                // 修复（同「视频加载器」栏）：显式传 hideOnZoom: false，
                // 否则 ComfyUI 默认 hideOnZoom: true，画布缩放低于阈值（low_quality）时
                // 会把整个点编辑器 DOM 设成 display:none，缩小画布后预览即消失。
                const widget = this.addDOMWidget("canvas", "points_editor", container, { hideOnZoom: false });
                // DOM widget 的外层可能比可见内容更大。根容器默认点击穿透，只有真实
                // 交互区接收事件，避免节点下方的透明占位拦截画布拖动或滚轮缩放。
                container.style.pointerEvents = "none";
                toolbar.style.pointerEvents = "auto";
                canvasWrapper.style.pointerEvents = "auto";
                tracker.style.pointerEvents = "auto";
                // 修复（同「视频/音频」栏）：ComfyUI 会把 DOM widget 的 width 写成面板侧行宽度，
                // 而画布侧 DOM 宿主宽度 = widget.width - margin*2，一旦该值大于节点实际宽度，
                // 点编辑画布就会溢出节点、且随属性面板开/关变化。
                // 这里把 width 改为只读访问器，始终跟随节点实际宽度（node），忽略污染性写入。
                const _xzgPtNode = this;
                Object.defineProperty(widget, 'width', {
                    configurable: true,
                    get() { return _xzgPtNode?.size?.[0] || 0; },
                    set(_) { /* 忽略外部写入，防止点编辑画布溢出节点 */ },
                });
                this.canvasWidget.domWidget = widget;

                const infoWidget = this.widgets.find(w => w.name == 'info')
                if (infoWidget) {
                    infoWidget.computeSize = _ => [0, 0];
                    infoWidget.hidden = true;
                    this._infoWidget = infoWidget;
                    setTimeout(() => {
                        if (infoWidget.element) infoWidget.element.style.display = 'none';
                        if (infoWidget.inputEl) infoWidget.inputEl.style.display = 'none';
                    }, 50);
                }
                setTimeout(_ => {
                    // 恢复优先级：会话缓存（切工作流回来 / 撤销删除） > info widget（工作流文件保存的点）
                    let data = null;
                    try {
                        const cached = POINTS_SESSION_CACHE.get(sessionCacheKey(this));
                        if (cached) data = cached;
                    } catch (e) {}
                    if (!data && infoWidget && infoWidget.value) {
                        try { data = JSON.parse(infoWidget.value); } catch (e) { data = null; }
                    }
                    if (data) {
                        if (Array.isArray(data.positive_coords)) {
                            this.canvasWidget.positivePoints = data.positive_coords.map(p => ({ x: p.x, y: p.y }));
                        }
                        if (Array.isArray(data.negative_coords)) {
                            this.canvasWidget.negativePoints = data.negative_coords.map(p => ({ x: p.x, y: p.y }));
                        }
                        if (Array.isArray(data.bbox)) {
                            this.canvasWidget.bboxes = data.bbox.map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h }));
                        }
                        if (typeof data.frame_index === 'number' && this.canvasWidget.slider) {
                            this.canvasWidget.frameIndex = data.frame_index;
                            this.canvasWidget.slider.value = data.frame_index;
                            // 刷新后尚未执行（无预览帧）：显示 0/0，避免无画面却出现 "12/1" 这类残留帧号
                            this.canvasWidget.frameInfo.innerText = this.canvasWidget.previewFrames.length
                                ? `${data.frame_index}/${this.canvasWidget.previewFrames.length}`
                                : "0/0";
                        }
                        // 同步回 info widget：未执行前保存工作流也能带上点数据
                        if (infoWidget) {
                            infoWidget.value = JSON.stringify({
                                positive_coords: this.canvasWidget.positivePoints,
                                negative_coords: this.canvasWidget.negativePoints,
                                bbox: this.canvasWidget.bboxes,
                                frame_index: this.canvasWidget.frameIndex
                            });
                        }
                        this.redrawCanvas();
                    }
                }, 1)

                // 不设置 computeSize（旧的 [width, -1] 会短路 ComfyUI 的弹性布局，
                // 导致 DOM 容器在缩放时溢出节点）。由 computeLayoutSize 提供最小高度，
                // 其余空间交给前端 DOM widget 统一计算和缩放。
                widget.computeLayoutSize = () => ({ minHeight: 270, minWidth: 0 });
                chainCallback(this, "onDrawForeground", function(ctx) {
                    syncCanvasSize();
                });
                if (typeof ResizeObserver !== "undefined") {
                    const resizeObserver = new ResizeObserver(() => syncCanvasSize());
                    resizeObserver.observe(canvasWrapper);
                    chainCallback(this, "onRemoved", () => resizeObserver.disconnect());
                }

                chainCallback(this, "onExecuted", function(message) {
                    if (message.preview && message.preview[0]) {
                        const { preview_str } = message.preview[0];
                        const previewData = JSON.parse(preview_str);
                        this.canvasWidget.previewFrames = previewData;
                        // 不再因图像变化（is_init）重置点：换图/重跑仅更新预览，点与历史保留
                        if (previewData.length > 1) {
                            // 多帧：启用滑条
                            slider.disabled = false;
                            slider.style.opacity = "1";
                            slider.style.pointerEvents = "";
                            slider.style.cursor = "pointer";
                            slider.max = previewData.length;
                            slider.value = Math.min(this.canvasWidget.frameIndex, previewData.length);
                            this.canvasWidget.frameInfo.innerText = `${Math.min(this.canvasWidget.frameIndex, previewData.length)}/${previewData.length}`;
                        } else {
                            // 单帧：tracker 保持占位，禁用滑条，布局与多帧一致
                            slider.disabled = true;
                            slider.style.opacity = "0.3";
                            slider.style.pointerEvents = "none";
                            slider.style.cursor = "default";
                            slider.max = 0;
                            slider.value = 0;
                            this.canvasWidget.frameIndex = 0;
                            this.canvasWidget.frameInfo.innerText = previewData.length === 1 ? "0/1" : "0/0";
                        }

                        const img = new Image();
                        img.onload = () => {
                            applyCanvasImage(img);
                        };

                        if (previewData?.length > 0) {
                            if (this.canvasWidget.frameIndex > previewData.length) {
                                // 新预览帧数变少：钳制到顶端（保持查看位置，不重置点）。画面索引取 min(v, 总帧数-1) →
                                this.canvasWidget.frameIndex = previewData.length;
                            }
                            slider.value = Math.min(this.canvasWidget.frameIndex, previewData.length);
                            this.canvasWidget.frameInfo.innerText = `${Math.min(this.canvasWidget.frameIndex, previewData.length)}/${previewData.length}`;
                            img.src = getRealURL(previewData[Math.min(this.canvasWidget.frameIndex, previewData.length - 1)]);
                        }
                    }
                });

                // 修复 5: 优化历史记录——限制数量，使用浅拷贝替代深拷贝
                this.addToHistory = () => {
                    const { positivePoints, negativePoints, bboxes, history, historyIndex, MAX_HISTORY } = this.canvasWidget;
                    if (historyIndex < history.length - 1) {
                        this.canvasWidget.history = history.slice(0, historyIndex + 1);
                    }
                    const state = {
                        positivePoints: positivePoints.map(p => ({ x: p.x, y: p.y })),
                        negativePoints: negativePoints.map(p => ({ x: p.x, y: p.y })),
                        bboxes: bboxes.map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h }))
                    };
                    this.canvasWidget.history.push(state);
                    this.canvasWidget.historyIndex++;
                    // 限制历史数量
                    if (this.canvasWidget.history.length > MAX_HISTORY) {
                        this.canvasWidget.history.shift();
                        this.canvasWidget.historyIndex--;
                    }
                    this.updateUndoRedoUI();
                    this.updateWidgetValue();
                };

                this.undo = () => {
                    const { history, historyIndex } = this.canvasWidget;
                    if (historyIndex > 0) {
                        this.canvasWidget.historyIndex--;
                        const state = history[this.canvasWidget.historyIndex];
                        this.restoreState(state);
                    } else if (historyIndex === 0) {
                        this.canvasWidget.historyIndex--;
                        this.restoreState({ positivePoints: [], negativePoints: [], bboxes: [] });
                    }
                    this.updateUndoRedoUI();
                };

                this.redo = () => {
                    const { history, historyIndex } = this.canvasWidget;
                    if (historyIndex < history.length - 1) {
                        this.canvasWidget.historyIndex++;
                        const state = history[this.canvasWidget.historyIndex];
                        this.restoreState(state);
                    }
                    this.updateUndoRedoUI();
                };

                this.restoreState = (state) => {
                    this.canvasWidget.positivePoints = state.positivePoints.map(p => ({ x: p.x, y: p.y }));
                    this.canvasWidget.negativePoints = state.negativePoints.map(p => ({ x: p.x, y: p.y }));
                    this.canvasWidget.bboxes = state.bboxes.map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h }));
                    this.redrawCanvas();
                    this.updateWidgetValue();
                };

                this.updateUndoRedoUI = () => {
                    const { historyIndex, history, positivePoints, negativePoints, bboxes } = this.canvasWidget;
                    undoBtn.style.color = historyIndex >= 0 ? '#ccc' : '#555';
                    undoBtn.style.cursor = historyIndex >= 0 ? 'pointer' : 'default';
                    redoBtn.style.color = historyIndex < history.length - 1 ? '#ccc' : '#555';
                    redoBtn.style.cursor = historyIndex < history.length - 1 ? 'pointer' : 'default';
                    const hasContent = positivePoints.length > 0 || negativePoints.length > 0 || bboxes.length > 0;
                    resetBtn.style.color = hasContent ? '#ccc' : '#555';
                    resetBtn.style.cursor = hasContent ? 'pointer' : 'default';
                };

                this.updateWidgetValue = () => {
                    const { positivePoints, negativePoints, bboxes, image, frameIndex } = this.canvasWidget;
                    // 输出真实帧索引：UI 帧号 clamp 到 [0, 总帧数-1]
                    const realIdx = Math.min(frameIndex, Math.max(0, this.canvasWidget.previewFrames.length - 1));
                    const info_widget = this._infoWidget;
                    if (info_widget) {
                        info_widget.value = image ? JSON.stringify({
                            positive_coords: positivePoints,
                            negative_coords: negativePoints,
                            bbox: bboxes,
                            frame_index: realIdx
                        }) : '';
                    }
                    // 写入会话缓存（深拷贝）：换图 / 切工作流后不丢失，仅刷新浏览器清空
                    try {
                        POINTS_SESSION_CACHE.set(sessionCacheKey(this), {
                            positive_coords: positivePoints.map(p => ({ x: p.x, y: p.y })),
                            negative_coords: negativePoints.map(p => ({ x: p.x, y: p.y })),
                            bbox: bboxes.map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h })),
                            frame_index: realIdx
                        });
                    } catch (e) {}
                }

                // 性能优化：用 requestAnimationFrame 合并 mousemove 期间的多次重绘，一帧只画一次
                this.scheduleRedraw = () => {
                    const w = this.canvasWidget;
                    if (w._redrawScheduled) return;
                    w._redrawScheduled = true;
                    requestAnimationFrame(() => {
                        w._redrawScheduled = false;
                        this.redrawCanvas();
                    });
                };

                // ===== 黑边布局：画布位图 = 容器尺寸（×devicePixelRatio），图像在中间 contain 显示 =====
                // 四周强制保留 ≥ MIN_EDGE_BLACK(15px) 黑边；比例不适配造成的黑色留白也属于黑边（均可起笔框选）。
                const MIN_EDGE_BLACK = 15;
                const calcImageLayout = () => {
                    const dispW = canvasWrapper.clientWidth || 1;
                    const dispH = canvasWrapper.clientHeight || 1;
                    const w = this.canvasWidget;
                    const imgW = w.image ? (w.image.width || 1) : 1;
                    const imgH = w.image ? (w.image.height || 1) : 1;
                    const cw = Math.max(1, dispW - MIN_EDGE_BLACK * 2);
                    const ch = Math.max(1, dispH - MIN_EDGE_BLACK * 2);
                    const imgRatio = imgW / imgH;
                    const cRatio = cw / ch;
                    let drawW, drawH;
                    if (imgRatio > cRatio) { drawW = cw; drawH = cw / imgRatio; }
                    else { drawH = ch; drawW = ch * imgRatio; }
                    return {
                        dispW, dispH, imgW, imgH,
                        imgLeft: (dispW - drawW) / 2,
                        imgTop: (dispH - drawH) / 2,
                        drawW, drawH,
                        scale: drawW / imgW,
                    };
                };
                // redrawCanvas 是 prototype 方法，闭包变量不可达：把布局函数挂到 canvasWidget 供其调用
                this.canvasWidget.calcImageLayout = calcImageLayout;

                // 画布位图尺寸 = 容器像素 × devicePixelRatio（高分屏清晰）；节点 resize / 换图 / 跨屏时才变化
                const syncCanvasSize = () => {
                    const dpr = window.devicePixelRatio || 1;
                    const bw = Math.max(1, Math.round((canvasWrapper.clientWidth || 1) * dpr));
                    const bh = Math.max(1, Math.round((canvasWrapper.clientHeight || 1) * dpr));
                    if (canvas.width !== bw || canvas.height !== bh) {
                        canvas.width = bw;
                        canvas.height = bh;
                        this.redrawCanvas();
                    }
                };

                // 换图/换帧：更新当前图像并重绘（位图尺寸由 syncCanvasSize 同步）
                const applyCanvasImage = (img) => {
                    this.canvasWidget.image = img;
                    syncCanvasSize();
                    this.redrawCanvas();
                };

                // 坐标转换：屏幕像素 → 图像坐标（基于图像在画布内的 contain 布局）
                // allowOut=true（画框）时允许坐标进入四周黑边（强制 5px 边距 + 比例不适配留白），
                // 从而可以从黑边起笔、向图像内框选；点模式仍钳制在图像范围内。
                const getCoords = (e, allowOut = false) => {
                    const rect = canvas.getBoundingClientRect();
                    const L = calcImageLayout();
                    // ComfyUI 缩放画布时 DOM widget 层整体被 CSS transform scale：
                    // getBoundingClientRect() 返回缩放后的屏幕尺寸，而布局计算基于
                    // clientWidth（CSS 布局尺寸）。把屏幕偏移按 rect/布局 比值归一化，
                    // 回到与绘制一致的布局坐标系，否则缩放后画框/悬停会错位不跟手。
                    const kx = rect.width > 0 ? L.dispW / rect.width : 1;
                    const ky = rect.height > 0 ? L.dispH / rect.height : 1;
                    const cssX = (e.clientX - rect.left) * kx;
                    const cssY = (e.clientY - rect.top) * ky;
                    let x = (cssX - L.imgLeft) / L.scale;
                    let y = (cssY - L.imgTop) / L.scale;
                    if (allowOut) {
                        const mx = Math.max(L.imgLeft / L.scale, MIN_EDGE_BLACK / L.scale);
                        const my = Math.max(L.imgTop / L.scale, MIN_EDGE_BLACK / L.scale);
                        return {
                            x: Math.max(-mx, Math.min(L.imgW + mx, x)),
                            y: Math.max(-my, Math.min(L.imgH + my, y))
                        };
                    }
                    return {
                        x: Math.max(0, Math.min(L.imgW, x)),
                        y: Math.max(0, Math.min(L.imgH, y))
                    };
                };

                // 修复 1: 查找附近的可交互项目
                const findHitItem = (coords, image) => {
                    if (!image) return null;
                    const w = this.canvasWidget;
                    const pointRadius = Math.max(4, Math.min(image.width, image.height) * 0.015);
                    // 先检查正面点
                    for (let i = w.positivePoints.length - 1; i >= 0; i--) {
                        const p = w.positivePoints[i];
                        if (Math.hypot(coords.x - p.x, coords.y - p.y) < pointRadius) {
                            return { type: 'point', subType: 'pos', index: i };
                        }
                    }
                    // 再检查负面点
                    for (let i = w.negativePoints.length - 1; i >= 0; i--) {
                        const p = w.negativePoints[i];
                        if (Math.hypot(coords.x - p.x, coords.y - p.y) < pointRadius) {
                            return { type: 'point', subType: 'neg', index: i };
                        }
                    }
                    // 检查边界框
                    for (let i = w.bboxes.length - 1; i >= 0; i--) {
                        const b = w.bboxes[i];
                        if (coords.x >= b.x && coords.x <= b.x + b.w && coords.y >= b.y && coords.y <= b.y + b.h) {
                            return { type: 'box', index: i };
                        }
                    }
                    return null;
                };

                canvasWrapper.addEventListener('pointerdown', (e) => {
                    // 指针捕获：从边缘按下并拖出画布/节点时，后续 pointermove/pointerup
                    // 仍持续派发到本元素，避免松手在画布外导致事件丢失、框永远画不完。
                    try { canvasWrapper.setPointerCapture(e.pointerId); } catch (_) {}
                    const coords = getCoords(e);
                    const w = this.canvasWidget;
                    if (!w.image) return;

                    // 修复 1: Shift+左键 = 拖拽移动已有点/框
                    if (e.shiftKey && e.button === 0) {
                        const hit = findHitItem(coords, w.image);
                        if (hit) {
                            w.movingItem = { ...hit, startX: coords.x, startY: coords.y };
                            return;
                        }
                    }

                    const { mode } = w;
                    if (mode === 'point') {
                        // 修复 1: 右键点击已有项 = 删除
                        if (e.button === 2) {
                            const hit = findHitItem(coords, w.image);
                            if (hit) {
                                e.preventDefault();
                                if (hit.type === 'point') {
                                    if (hit.subType === 'pos') w.positivePoints.splice(hit.index, 1);
                                    else w.negativePoints.splice(hit.index, 1);
                                } else {
                                    w.bboxes.splice(hit.index, 1);
                                }
                                w.hoveredItem = null;
                                this.addToHistory();
                                this.redrawCanvas();
                                return;
                            }
                        }

                        if (e.button === 0) {
                            // 左键不覆盖已有项 = 添加新点
                            const hit = findHitItem(coords, w.image);
                            if (!hit) {
                                w.positivePoints.push({ x: coords.x, y: coords.y });
                                this.addToHistory();
                                this.redrawCanvas();
                            }
                        } else if (e.button === 2 && !findHitItem(coords, w.image)) {
                            // 右键空白处 = 添加负面点
                            w.negativePoints.push({ x: coords.x, y: coords.y });
                            this.addToHistory();
                            this.redrawCanvas();
                        }
                    } else if (mode === 'box') {
                        if (e.button === 0) {
                            const hit = findHitItem(coords, w.image);
                            if (!hit || hit.type !== 'box') {
                                // 画框允许从黑边起笔：用含黑边范围的坐标
                                const c2 = getCoords(e, true);
                                w.isDrawingBox = true;
                                w.currentBox = { x: c2.x, y: c2.y, w: 0, h: 0 };
                            }
                        } else if (e.button === 2) {
                            const hit = findHitItem(coords, w.image);
                            if (hit && hit.type === 'box') {
                                e.preventDefault();
                                w.bboxes.splice(hit.index, 1);
                                w.hoveredItem = null;
                                this.addToHistory();
                                this.redrawCanvas();
                                return;
                            }
                        }
                    }
                });

                canvasWrapper.addEventListener('pointermove', (e) => {
                    const w = this.canvasWidget;
                    const coords = getCoords(e);
                    if (!w.image) return;

                    // 修复 1: 拖拽移动项目
                    if (w.movingItem) {
                        const dx = coords.x - w.movingItem.startX;
                        const dy = coords.y - w.movingItem.startY;
                        if (w.movingItem.type === 'point') {
                            const arr = w.movingItem.subType === 'pos' ? w.positivePoints : w.negativePoints;
                            if (arr[w.movingItem.index]) {
                                arr[w.movingItem.index].x += dx;
                                arr[w.movingItem.index].y += dy;
                            }
                        } else {
                            if (w.bboxes[w.movingItem.index]) {
                                w.bboxes[w.movingItem.index].x += dx;
                                w.bboxes[w.movingItem.index].y += dy;
                            }
                        }
                        w.movingItem.startX = coords.x;
                        w.movingItem.startY = coords.y;
                        this.scheduleRedraw();
                        return;
                    }

                    const { mode, isDrawingBox, currentBox } = w;
                    // 修复 1: 悬停检测
                    w.hoveredItem = findHitItem(coords, w.image);
                    canvas.style.cursor = w.hoveredItem ? 'pointer' : 'crosshair';

                    if (mode === 'box' && isDrawingBox && currentBox) {
                        // 框终点允许进入黑边（与起点一致用含黑边坐标）
                        const c2 = getCoords(e, true);
                        currentBox.w = c2.x - currentBox.x;
                        currentBox.h = c2.y - currentBox.y;
                        this.scheduleRedraw();
                    }
                });

                canvasWrapper.addEventListener('pointerup', (e) => {
                    const w = this.canvasWidget;
                    if (!w.image) return;

                    // 修复 1: 结束拖拽（记录历史）
                    if (w.movingItem) {
                        this.addToHistory();
                        w.movingItem = null;
                        this.redrawCanvas();
                        return;
                    }

                    const { mode, isDrawingBox, currentBox } = w;
                    if (mode === 'box' && isDrawingBox && currentBox) {
                        // 外边缘封闭：允许从黑边起笔/收笔，但最终换算时把超出图像
                        // 范围的部分钳制回图像边缘（黑边部分不计入实际框体）
                        const _iw = w.image ? w.image.width : 0;
                        const _ih = w.image ? w.image.height : 0;
                        const _bx1 = Math.min(currentBox.x, currentBox.x + currentBox.w);
                        const _by1 = Math.min(currentBox.y, currentBox.y + currentBox.h);
                        const _bx2 = Math.max(currentBox.x, currentBox.x + currentBox.w);
                        const _by2 = Math.max(currentBox.y, currentBox.y + currentBox.h);
                        const box = {
                            x: Math.max(0, Math.min(_bx1, _iw)),
                            y: Math.max(0, Math.min(_by1, _ih)),
                            w: 0,
                            h: 0
                        };
                        box.w = Math.max(0, Math.min(_bx2, _iw)) - box.x;
                        box.h = Math.max(0, Math.min(_by2, _ih)) - box.y;
                        if (box.w > 5 && box.h > 5) {
                            w.bboxes.push(box);
                            this.addToHistory();
                        }
                        w.isDrawingBox = false;
                        w.currentBox = null;
                        this.redrawCanvas();
                    }
                });

                // 滚轮事件转发给 ComfyUI 画布（整个节点区域都需要）
                const forwardWheel = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const cvs = app.canvas?.canvas;
                    if (cvs) {
                        const ev = new WheelEvent('wheel', {
                            deltaX: e.deltaX, deltaY: e.deltaY,
                            deltaMode: e.deltaMode,
                            clientX: e.clientX, clientY: e.clientY,
                            bubbles: true, cancelable: true
                        });
                        cvs.dispatchEvent(ev);
                    }
                };
                container.addEventListener('wheel', forwardWheel, { passive: false });

                canvasWrapper.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                });

                // 修复 1: 键盘快捷键
                const onKeyDown = (e) => {
                    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
                    switch (e.key.toLowerCase()) {
                        case 'delete':
                        case 'backspace':
                            // 删除最后添加的项目（简单实现）
                            if (this.canvasWidget.bboxes.length > 0) {
                                this.canvasWidget.bboxes.pop();
                                this.addToHistory();
                                this.redrawCanvas();
                            } else if (this.canvasWidget.positivePoints.length > 0) {
                                this.canvasWidget.positivePoints.pop();
                                this.addToHistory();
                                this.redrawCanvas();
                            } else if (this.canvasWidget.negativePoints.length > 0) {
                                this.canvasWidget.negativePoints.pop();
                                this.addToHistory();
                                this.redrawCanvas();
                            }
                            break;
                        case 'z':
                            if (e.ctrlKey && !e.shiftKey) {
                                e.preventDefault();
                                this.undo();
                            } else if (e.ctrlKey && e.shiftKey) {
                                e.preventDefault();
                                this.redo();
                            }
                            break;
                        case 'p':
                            setMode('point');
                            break;
                        case 'b':
                            setMode('box');
                            break;
                    }
                };
                document.addEventListener('keydown', onKeyDown);
                this._cleanupKeys = () => document.removeEventListener('keydown', onKeyDown);

                syncCanvasSize();
                this.redrawCanvas();

                // 只设置宽度限制初始大小，高度由 computeSize 动态决定
                const MIN_W = 270;
                const MIN_H = 350;
                const nodeWidth = Math.max(MIN_W, this.size[0] || MIN_W);
                const nodeHeight = Math.max(MIN_H, this.size[1] || MIN_H);
                this.setSize([nodeWidth, nodeHeight]);

                // 包装 setSize 强制最小尺寸约束，防止拖动过小
                const origSetSize = this.setSize.bind(this);
                this.setSize = function (size) {
                    const w = Math.max(size?.[0] || this.size?.[0] || MIN_W, MIN_W);
                    const h = Math.max(size?.[1] || this.size?.[1] || MIN_H, MIN_H);
                    return origSetSize([w, h]);
                };

                this.updateUndoRedoUI();
            });

            nodeType.prototype.redrawCanvas = function() {
                const { canvas, ctx, image, positivePoints, negativePoints, bboxes, currentBox, mode, _baseCache, _baseKey, canvasWrapper, calcImageLayout } = this.canvasWidget;
                const dpr = window.devicePixelRatio || 1;
                // 位图 = 容器 × dpr：之后统一用 CSS px 坐标绘制
                ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

                // 性能优化：无图像时画占位提示（文本绘制开销小，直接画一次即可）
                if (!image) {
                    if (this.canvasWidget._baseKey) this.canvasWidget._baseKey = null;
                    const dw = canvasWrapper.clientWidth || 300;
                    const dh = canvasWrapper.clientHeight || 300;
                    ctx.clearRect(0, 0, dw, dh);
                    ctx.fillStyle = "#0f1011";
                    ctx.fillRect(0, 0, dw, dh);
                    ctx.fillStyle = "#ddd";
                    ctx.font = "34px sans-serif";
                    ctx.textAlign = "center";
                    ctx.fillText("🖼️", dw / 2, dh / 2 - 50);
                    ctx.font = "20px sans-serif";
                    ctx.fillText("从您自己的图像或视频开始", dw / 2, dh / 2 + 10);
                    const tips = [
                        "左键：加正面点 | 右键：加负面点",
                        "左键拖动：画框  | 右键：删点/框",
                    ];
                    tips.forEach((t, i) => {
                        ctx.font = "14px sans-serif";
                        ctx.fillText(t, dw / 2, dh / 2 + 50 + i * 22);
                    });
                    return;
                }

                const L = calcImageLayout();

                // 性能优化：原图只在换图时才写进离屏 _baseCache（尺寸 = 图像原始像素），
                // 绘制时再缩放到画布上的显示区域；节点 resize 不清缓存。
                if (!_baseKey || _baseKey.image !== image) {
                    _baseCache.width = image.width || 1;
                    _baseCache.height = image.height || 1;
                    const bctx = _baseCache.getContext("2d");
                    bctx.clearRect(0, 0, _baseCache.width, _baseCache.height);
                    bctx.drawImage(image, 0, 0);
                    this.canvasWidget._baseKey = { image };
                }

                ctx.clearRect(0, 0, L.dispW, L.dispH);
                // 黑边：铺满整个画布（含强制 5px 边距与比例不适配留白，均可框选起笔）
                ctx.fillStyle = "#000000";
                ctx.fillRect(0, 0, L.dispW, L.dispH);
                // 图像居中绘制在黑色留白内
                ctx.drawImage(_baseCache, L.imgLeft, L.imgTop, L.drawW, L.drawH);

                let pointSize = Math.max(2, Math.min(L.drawW, L.drawH) * 0.008);

                // 绘制边界框（图像坐标 → 画布 CSS px：imgLeft + 图像像素 × scale）
                ctx.lineWidth = 2;
                for (const box of bboxes) {
                    const hit = this.canvasWidget.hoveredItem;
                    const isHovered = hit && hit.type === 'box' && bboxes[hit.index] === box;
                    ctx.strokeStyle = isHovered ? "#66bbff" : "#3399ff";
                    ctx.fillStyle = isHovered ? "rgba(102, 187, 255, 0.2)" : "rgba(51, 153, 255, 0.1)";
                    ctx.lineWidth = isHovered ? 3 : 2;
                    ctx.strokeRect(L.imgLeft + box.x * L.scale, L.imgTop + box.y * L.scale, box.w * L.scale, box.h * L.scale);
                    ctx.fillRect(L.imgLeft + box.x * L.scale, L.imgTop + box.y * L.scale, box.w * L.scale, box.h * L.scale);
                }

                if (currentBox) {
                    // 实时预览框同样在外边缘封闭：黑边内的拖拽段不显示框体，
                    // 预览框始终与最终换算结果一致（钳制在图像范围内）
                    const _iw = image ? image.width : 0;
                    const _ih = image ? image.height : 0;
                    const _bx1 = Math.min(currentBox.x, currentBox.x + currentBox.w);
                    const _by1 = Math.min(currentBox.y, currentBox.y + currentBox.h);
                    const _cx1 = Math.max(0, Math.min(_bx1, _iw));
                    const _cy1 = Math.max(0, Math.min(_by1, _ih));
                    const _cx2 = Math.max(0, Math.min(_bx1 + Math.abs(currentBox.w), _iw));
                    const _cy2 = Math.max(0, Math.min(_by1 + Math.abs(currentBox.h), _ih));
                    ctx.strokeStyle = "#0ff";
                    ctx.lineWidth = 2;
                    ctx.setLineDash([5, 5]);
                    ctx.strokeRect(L.imgLeft + _cx1 * L.scale, L.imgTop + _cy1 * L.scale, (_cx2 - _cx1) * L.scale, (_cy2 - _cy1) * L.scale);
                    ctx.setLineDash([]);
                }

                // 正面点
                for (let i = 0; i < positivePoints.length; i++) {
                    const point = positivePoints[i];
                    const hit = this.canvasWidget.hoveredItem;
                    const isHovered = hit && hit.type === 'point' && hit.subType === 'pos' && hit.index === i;
                    ctx.strokeStyle = isHovered ? "#33cc33" : "#139613";
                    ctx.fillStyle = isHovered ? "#33cc33" : "#139613";
                    ctx.lineWidth = isHovered ? 3 : 2;
                    ctx.beginPath();
                    ctx.arc(L.imgLeft + point.x * L.scale, L.imgTop + point.y * L.scale, pointSize, 0, 2 * Math.PI);
                    ctx.fill();
                    ctx.stroke();
                }

                // 负面点
                for (let i = 0; i < negativePoints.length; i++) {
                    const point = negativePoints[i];
                    const hit = this.canvasWidget.hoveredItem;
                    const isHovered = hit && hit.type === 'point' && hit.subType === 'neg' && hit.index === i;
                    ctx.strokeStyle = isHovered ? "#ff4444" : "#8A1616";
                    ctx.fillStyle = isHovered ? "#ff4444" : "#8A1616";
                    ctx.lineWidth = isHovered ? 3 : 2;
                    ctx.beginPath();
                    ctx.arc(L.imgLeft + point.x * L.scale, L.imgTop + point.y * L.scale, pointSize, 0, 2 * Math.PI);
                    ctx.fill();
                    ctx.stroke();
                }
            };
        }
    }
})

/* ============================================================================
 * 视频遮罩手工跟踪（原视频水印检测）- 区域标注视窗
 * 挂在「已被验证能加载」的 xzg_points_editor 模块内（复用其 import/chainCallback/getRealURL）。
 * 原因：独立模块 xzg_watermark_detect.js 在本 fork 的前端预加载中被丢弃（vite:preloadError），
 * 导致它从未执行；而点编辑器作为早期文件已进入预加载清单，可稳定加载。
 * 功能：执行后在预览帧上画「检测区 / 排除区」多框，写入 regions_data（后端按区域过滤）。
 * ========================================================================== */
function wm_ensureViewer(node) {
    if (node.wmdetWidget) return;   // 已有视窗
    try {
        const dataWidget = node.widgets?.find(w => w.name === 'regions_data');
        if (!dataWidget) {
            // 找不到新参数多半是后端未重启：旧版本 widget 名为 detect_region/detect_region_data
            const hasOld = node.widgets?.some(w => w.name === 'detect_region') || node.widgets?.some(w => w.name === 'detect_region_data');
            console.error(`[小珠光视频遮罩手工跟踪] 找不到 filter_enabled/regions_data widget（hasOld=${!!hasOld}）。若 hasOld=true，请完全重启 ComfyUI 后端再刷新页面。`);
            return;
        }

        // ---- 容器（工具栏 + 帧控制栏 + 画布）----
        const container = document.createElement("div");
        container.style.cssText = "position: relative; width: 100%; background: #0f1011; overflow: hidden; box-sizing: border-box; border-radius: 4px; margin: 0; padding: 0; display: flex; flex-direction: column;";
        let trackingRequest = null;
        let previewFirstFrame = null;

        const toolbar = document.createElement("div");
        // 加高 8px（28→36）：容纳加大 4px 后的「加载视频」行，避免文字贴边
        toolbar.style.cssText = "flex:0 0 54px;width:100%;background:var(--xzg-wmdet-toolbar-bg,#222);display:flex;align-items:center;gap:12px;padding:0 12px;box-sizing:border-box;border-bottom:1px solid #333;z-index:10;overflow-x:auto;scrollbar-width:thin;";
        container.appendChild(toolbar);
        // 工具栏（加载视频这一栏）屏蔽浏览器原生右键菜单；
        // 轨道数字等自带右键菜单的元素会 stopPropagation，不受影响
        for (const eventType of ["pointerdown", "pointerup", "click", "dblclick", "contextmenu", "keydown"]) {
            toolbar.addEventListener(eventType, event => {
                const disabled = event.target.closest('[aria-disabled="true"]');
                const trackingLocked = container.classList.contains("xzg-wmdet-tracking") &&
                    event.target.closest(".xzg-wmdet-dim-controls, .xzg-wmdet-tracking-group > :not(.xzg-wmdet-tracking-active, .xzg-wmdet-tracking-group)");
                if (!disabled && !trackingLocked) return;
                event.preventDefault();
                event.stopImmediatePropagation();
            }, true);
        }
        toolbar.classList.add("xzg-wmdet-toolbar");
        toolbar.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            e.stopPropagation();
        });

        let tStyle = document.getElementById("xzg-wmdet-title-css");
        if (!tStyle) { tStyle = document.createElement("style"); tStyle.id = "xzg-wmdet-title-css"; document.head.appendChild(tStyle); }
        tStyle.textContent = `.xzg-wmdet-title{font-family:sans-serif;font-size:14px;user-select:none;}
.xzg-wmdet-t-off{color:#e8c547;}
.xzg-wmdet-t-filter{background:linear-gradient(120deg,#3ef558 30%,#000000 50%,#3ef558 70%);background-size:200% 100%;-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;animation:xzgWmdetSweep 4.5s linear infinite;}
.xzg-wmdet-t-manual{background:linear-gradient(120deg,#cba46c 30%,#000000 50%,#cba46c 70%);background-size:200% 100%;-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;animation:xzgWmdetSweep 4.5s linear infinite;}
.xzg-wmdet-run-gold{color:#d8d8d8;animation:none;font-weight:400;}
.xzg-wmdet-ft-off{color:#e53935;animation:none;font-size:14px;font-weight:400;}
.xzg-wmdet-ft-filter{color:#3ef558;animation:none;font-size:14px;font-weight:400;}
.xzg-wmdet-ft-manual{color:#cba46c;animation:none;font-size:14px;font-weight:400;}
.xzg-wmdet-number{width:27px;height:24px;box-sizing:border-box;background:#151515;color:#eee;border:1px solid #555;border-radius:4px;padding:2px 1px;text-align:center;user-select:text;font:12px/1.2 sans-serif;}
.xzg-wmdet-number:focus{border-color:#555!important;outline:none!important;box-shadow:none!important;}
.xzg-wmdet-tracking > .xzg-wmdet-dim::after{content:"";position:absolute;inset:0;background:rgba(0,0,0,.6);z-index:31;cursor:wait;}
.xzg-wmdet-tracking{--xzg-wmdet-toolbar-bg:#0e0e0e;}
.xzg-wmdet-tracking .xzg-wmdet-dim-controls,.xzg-wmdet-tracking .xzg-wmdet-tracking-group > :not(.xzg-wmdet-tracking-active, .xzg-wmdet-tracking-group){filter:brightness(.4);}
.xzg-wmdet-toolbar [aria-disabled="true"]:not(.xzg-wmdet-tracking-active, .xzg-wmdet-tracking-group),.xzg-wmdet-toolbar :not([aria-disabled="true"]) > input:disabled,.xzg-wmdet-playback:disabled{filter:grayscale(1);opacity:.45;cursor:default!important;}
.xzg-wmdet-toolbar .xzg-wmdet-clear-button[aria-disabled="true"]{color:#777!important;}
.xzg-wmdet-toolbar{container-type:inline-size;}
.xzg-wmdet-toolbar .xzg-wmdet-transparent-button{zoom:var(--toolbar-button-scale, 1);}
.xzg-wmdet-transparent-button{background:transparent!important;}
.xzg-wmdet-tracking .xzg-wmdet-tracking-active{font-variant-numeric:tabular-nums;min-width:34px!important;}
@keyframes xzgWmdetSweep{0%{background-position:130% 0;}100%{background-position:-30% 0;}}`;
        const remainingTracking = document.createElement("div");
        const trackBar = document.createElement("div");
        trackBar.style.cssText = "display:flex;flex:0 0 auto;align-items:center;justify-content:flex-start;gap:5px;";
        const colorTracks = document.createElement("div");
        colorTracks.style.cssText = "display:flex;align-items:center;gap:calc(3px + var(--toolbar-spacing, 0px));";
        trackBar.appendChild(colorTracks);
        const trackBtns = [];
        let trackUnlocked = new Set([1]);
        const extraSelectedTracks = new Set();
        const selectTrack = (tid, keepSelection = false) => {
            if (state.globalEditPreview) clearGlobalEditPreview();
            if (!keepSelection) extraSelectedTracks.clear();
            extraSelectedTracks.delete(tid);
            state.curveDraft = null; state.curveDrag = null; state.rectDrag = null;
            state.trackingAreaDraft = null;
            state.pinDrag = null;
            state.trackId = tid; state.shapeSelected = true;
            refreshTrackBtns();
            redraw();
        };
        const toggleTrackSelection = tid => {
            if (tid === state.trackId) {
                const next = extraSelectedTracks.values().next().value;
                if (next !== undefined) selectTrack(next, true);
                return;
            }
            if (!extraSelectedTracks.delete(tid)) extraSelectedTracks.add(tid);
            refreshTrackBtns();
        };
        const deleteTracks = tids => {
            const curDeleted = tids.includes(state.trackId);
            for (const tid of tids) {
                delete state.manualKeyframes[tid];
                delete state.autoTracking.tracks[tid];
                if (state.autoTracking.external_tracks) delete state.autoTracking.external_tracks[tid];
                if (state.trackingAreas) delete state.trackingAreas[tid];
                delete state.trackingPins?.[tid];
                delete state.emptyRanges[tid];
                delete state.hiddenTransitions[tid];
                trackUnlocked.delete(tid);
                extraSelectedTracks.delete(tid);
            }
            if (!trackUnlocked.size) trackUnlocked.add(1);
            // 删除后立即压缩编号：后面的轨道顺次前移，始终保持 1..N 连续、不跳号
            normalizeTrackOrder();
            if (curDeleted) selectTrack(Math.min(...trackUnlocked));
            else { refreshTrackBtns(); redraw(); }
            writeData();
        };
        for (let t = 1; t <= 8; t++) {
            (function(t){
                const b = document.createElement("div");
                // 随工具栏整体放大：框 14→20px、数字 14→18px，间隙 4→6px
                b.style.cssText = "width:20px;height:20px;display:flex;align-items:center;justify-content:center;cursor:pointer;border-radius:4px;font-size:14px;font-weight:400;user-select:none;border:none;position:relative;font-variant-numeric:tabular-nums;";
                b.innerText = String(t);
                // 选中圆点：当前选中轨道数字的高亮框下方的小圆点提醒（与数字同一中心）
                const dot = document.createElement("div");
                dot.style.cssText = "position:absolute;left:0;right:0;margin:0 auto;bottom:-5px;width:4px;height:4px;border-radius:50%;display:none;";
                b.appendChild(dot);
                b._dot = dot;
                b.onclick = (e) => {
                    e.stopPropagation();
                    if (e.ctrlKey) toggleTrackSelection(t);
                    else selectTrack(t);
                };
                b.addEventListener("contextmenu", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const selected = t === state.trackId || extraSelectedTracks.has(t);
                    const tids = selected ? [state.trackId, ...extraSelectedTracks] : [t];
                    const items = [];
                    if (tids.some(tid => Object.keys(state.trackingPins?.[tid] || {}).length)) items.push({
                        label: "清空所选轨道的跟踪点（保留遮罩）",
                        fn: () => {
                            for (const tid of tids) delete state.trackingPins[tid];
                            writeData();
                            redraw();
                        },
                    });
                    items.push({
                        label: tids.length > 1 ? "删除所选分类" : "删除当前分类",
                        fn: () => deleteTracks(tids),
                    });
                    showBarMenu(e.clientX, e.clientY, items);
                });
                Object.assign(b.style, {width: "24px", height: "30px", fontSize: "14px"});
                colorTracks.appendChild(b); trackBtns.push(b);
            })(t);
        }
        const addTrackBtn = document.createElement("button");
        addTrackBtn.type = "button";
        addTrackBtn.textContent = "+";
        addTrackBtn.setAttribute("aria-label", "增加颜色轨道");
        addTrackBtn.style.cssText = "width:22px;height:22px;padding:0;line-height:1;border:none;border-radius:4px;background:transparent;color:#aaa;font-size:14px;cursor:pointer;";
        addTrackBtn.onclick = e => {
            e.stopPropagation();
            const next = trackBtns.findIndex((_, index) => !trackUnlocked.has(index + 1)) + 1;
            if (!next) return;
            if (e.detail > 0) addTrackBtn.blur();
            trackUnlocked.add(next);
            selectTrack(next);
            writeData();
        };
        Object.assign(addTrackBtn.style, {width: "24px", height: "32px", fontSize: "14px"});
        colorTracks.appendChild(addTrackBtn);
        const fillEdgesBtn = document.createElement("button");
        fillEdgesBtn.type = "button";
        fillEdgesBtn.style.cssText = "width:36px;height:36px;padding:0;border:none;border-radius:4px;color:#eee;cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0;";
        fillEdgesBtn.style.cssText += ";width:auto;min-width:54px;padding:0 6px;font-size:12px;white-space:nowrap;text-align:center;";
        const refreshFillEdgesBtn = () => {
            const allowEmpty = !state.fillEdges;
            fillEdgesBtn.textContent = allowEmpty ? "允空 开" : "允空 关";
            fillEdgesBtn.setAttribute("aria-label", allowEmpty
                ? "允许遮罩为空：轨道首尾没有标注的帧留空（点击关闭）"
                : "允许遮罩为空：关闭，轨道首尾沿用最近的遮罩（点击开启）");
            fillEdgesBtn.setAttribute("aria-pressed", String(allowEmpty));
            fillEdgesBtn.style.background = allowEmpty ? "#6b522b" : "#3a3a3c";
        };
        fillEdgesBtn.onclick = (e) => {
            e.stopPropagation();
            // Pointer clicks should not leave the toggle focused during frame stepping.
            if (e.detail > 0) fillEdgesBtn.blur();
            closeBarMenu();
            state.fillEdges = !state.fillEdges;
            // 关闭「允许遮罩为空」= 全片每帧都要有遮罩：清掉之前记录的留空区间
            if (state.fillEdges && Object.keys(state.emptyRanges).length) state.emptyRanges = {};
            refreshFillEdgesBtn();
            writeData();
            redraw();
        };
        trackBar.appendChild(fillEdgesBtn);
        // 仅显示当前分类：激活后播放条三角与画布画框只显示当前颜色轨道。
        // 文案/配色随状态切换：激活=当前分类色的单色文案；关闭=按 1-8 轨道色逐字对应的多彩文案
        let _solo = false;
        const soloBtn = document.createElement("div");
        soloBtn.style.cssText = "height:20px;padding:0 8px;display:flex;align-items:center;justify-content:center;cursor:pointer;border-radius:4px;background:#3a3a3c;font-size:14px;font-weight:400;user-select:none;white-space:nowrap;flex-shrink:0;margin-left:4px;border:none;box-sizing:border-box;";
        soloBtn.setAttribute("aria-label", "仅显示当前颜色分类的关键帧与画框（再次点击恢复显示全部分类）");
        const SOLO_TEXT_ON = "当前轨道";
        soloBtn.style.color = "#fff";
        const refreshSoloBtn = () => {
            soloBtn.textContent = _solo ? SOLO_TEXT_ON : "全部轨道";
            soloBtn.style.backgroundColor = _solo ? "#4a4a4e" : "#3a3a3c";
        };
        soloBtn.onclick = (e) => {
            e.stopPropagation();
            if (!state.image || soloBtn.getAttribute("aria-disabled") === "true") return;
            _solo = !_solo;
            refreshSoloBtn();
            redraw(); // redraw 内部会 drawKfBar，播放条三角与画布同步刷新
        };
        soloBtn.onmouseover = () => { if (!_solo) soloBtn.style.backgroundColor = "#4a4a4e"; };
        soloBtn.onmouseout = () => { if (!_solo) soloBtn.style.backgroundColor = "#3a3a3c"; };
        // 注意：此处不能立即调用 refreshSoloBtn()——state/TRACK_COLORS 尚未初始化（定义在后方），
        // 立即执行会抛错并中断整个视窗创建。初始填充由稍后的 applySwitch→refreshTrackBtns 完成
        const toolbarDivider = document.createElement("span");
        toolbarDivider.setAttribute("aria-hidden", "true");
        toolbarDivider.style.cssText = "flex:0 0 1px;height:24px;background:#666;pointer-events:none;";
        colorTracks.prepend(toolbarDivider);
        colorTracks.append(soloBtn, toolbarDivider.cloneNode());
        const mkCtrlBtn = (label, title) => {
            const btn = document.createElement("div");
            btn.textContent = label;
            btn.setAttribute("aria-label", title);
            btn.style.cssText = "height:20px;min-width:20px;padding:0 4px;display:flex;align-items:center;justify-content:center;cursor:pointer;border-radius:4px;background:#3a3a3c;font-size:14px;color:#ccc;user-select:none;white-space:nowrap;flex-shrink:0;margin-left:4px;border:none;box-sizing:border-box;";
            btn.onmouseover = () => {
                if (btn.getAttribute("aria-disabled") !== "true") btn.style.backgroundColor = "#4a4a4e";
            };
            btn.onmouseout = () => { btn.style.backgroundColor = "#3a3a3c"; };
            return btn;
        };
        let playbackRequest = null;
        const stopPlay = () => {
            if (playbackRequest === null) return;
            cancelAnimationFrame(playbackRequest);
            playbackRequest = null;
            refreshPlaybackButton();
        };
        const togglePlayback = () => {
            if (playbackRequest !== null) { stopPlay(); return; }
            const last = state.frames.length - 1;
            if (last < 1) return;
            if (state.frameIdx >= last) showFrame(0);
            const startFrame = state.frameIdx;
            const startedAt = performance.now();
            const frameDurationMs = 100; // 10 FPS
            const tick = now => {
                const frame = startFrame + Math.floor((now - startedAt) / frameDurationMs);
                const nextFrame = Math.min(frame, last);
                if (nextFrame > state.frameIdx) showFrame(nextFrame);
                if (frame > last) { stopPlay(); return; }
                playbackRequest = requestAnimationFrame(tick);
            };
            playbackRequest = requestAnimationFrame(tick);
            refreshPlaybackButton();
        };
        const trackingButtonIcon = direction => {
            const leftArrow = '<path d="M2 12h6m-3-3-3 3 3 3"/>';
            const rightArrow = '<path d="M30 12h-6m3-3 3 3-3 3"/>';
            return `<svg width="30" height="34" viewBox="2 0 28 24" fill="none" stroke="currentColor" stroke-width="1.0" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 8V5h3M23 8V5h-3M9 16v3h3M23 16v3h-3M16 9v6m-3-3h6"/>${direction <= 0 ? leftArrow : ""}${direction >= 0 ? rightArrow : ""}</svg>`;
        };
        const trackDirections = [
            [-1, "向后跟踪", "← 靶标方向：向后跟踪"],
            [0, "双向跟踪", "靶标双向：向前及向后跟踪"],
            [1, "向前跟踪", "靶标方向：向前跟踪"],
        ];
        const mkTrackingBtn = (label, title) => {
            const btn = mkCtrlBtn(label, title);
            btn.style.backgroundColor = "#24445a";
            btn.style.color = "#d8efff";
            btn.style.border = "none";
            btn.onmouseover = () => {
                if (btn.getAttribute("aria-disabled") !== "true") btn.style.backgroundColor = "#315b75";
            };
            btn.onmouseout = () => { btn.style.backgroundColor = "#24445a"; };
            return btn;
        };
        const autoTrackBtns = trackDirections.map(([direction, label, title]) => {
            const btn = mkTrackingBtn(label, `${title}。画好遮罩后 Shift+左键添加跟踪点（优先于独立区域），按住 Shift+左键拖动调整，Shift+右键删除。绿：正常，黄：待确认，红：丢失`);
            btn.innerHTML = trackingButtonIcon(direction);
            btn.setAttribute("aria-label", label);
            btn.style.width = "58px";
            btn.style.minWidth = "58px";
            btn.style.padding = "0 6px";
            btn.style.height = "44px";
            btn.style.display = "inline-flex";
            btn.style.alignItems = "center";
            btn.style.justifyContent = "center";
            btn.onclick = e => {
                e.stopPropagation();
                if (!trackingRequest) runMaskTracking(direction);
            };
            // 自动跟踪按钮不再提供右键菜单：右键为浏览器原生行为，不弹任何条目
            btn.oncontextmenu = e => {
                e.preventDefault();
                e.stopPropagation();
            };
            return btn;
        });
        toolbar.appendChild(trackBar);
        // 键盘 ← / → 逐帧，↑ / ↓ 跳转关键帧：仅当鼠标悬停在本预览面板内时生效（pointerenter/leave 维护标记），
        // 避免抢占 ComfyUI 画布与其他节点的按键；输入类元素聚焦时忽略。
        // 注意：ComfyUI 前端的"跳转上/下一个节点"快捷键监听在 window 捕获/冒泡阶段，
        // 必须在 window 捕获阶段最先拦截（stopImmediatePropagation）才能屏蔽它
        let _panelHover = false;
        let workspace = null;
        container.addEventListener("pointerenter", () => { _panelHover = true; });
        container.addEventListener("pointerleave", () => { _panelHover = false; });
        window.addEventListener("keydown", (e) => {
            if (trackingRequest) {
                e.preventDefault();
                e.stopImmediatePropagation();
                return;
            }
            if ((!_panelHover && !workspace) || !container.isConnected) return;
            const isSpace = e.code === "Space" || e.key === " ";
            const isHorizontalArrow = e.key === "ArrowLeft" || e.key === "ArrowRight";
            const isVerticalArrow = e.key === "ArrowUp" || e.key === "ArrowDown";
            if (!isSpace && !isHorizontalArrow && !isVerticalArrow) return;
            if (e.altKey || e.metaKey) return;
            const ae = document.activeElement;
            if (ae && ((ae.matches("input, textarea, select") && !(isVerticalArrow && ae === slider)) ||
                ae.isContentEditable ||
                (isSpace && ae.matches("button")))) return;
            e.preventDefault();
            e.stopImmediatePropagation(); // 阻止 ComfyUI 的节点跳转快捷键
            if (isSpace) {
                if (e.repeat) return;
                togglePlayback();
                return;
            }
            stopPlay(); // 手动步进时停止正/反向自动播放
            const nf = state.frames.length;
            if (!nf) return;
            const delta = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1;
            if (isVerticalArrow) {
                const tracks = _solo ? [state.manualKeyframes[state.trackId]] : Object.values(state.manualKeyframes);
                let next = delta < 0 ? -1 : nf;
                for (const keys of tracks) {
                    for (const [key, regions] of Object.entries(keys || {})) {
                        const frame = Number(key);
                        if (!Number.isInteger(frame) || frame < 0 || frame >= nf || !regions?.length) continue;
                        if (delta < 0 ? frame < state.frameIdx && frame > next : frame > state.frameIdx && frame < next) {
                            next = frame;
                        }
                    }
                }
                if (next >= 0 && next < nf) showFrame(next);
                return;
            }
            const to = Math.max(0, Math.min(nf - 1, state.frameIdx + delta));
            if (to !== state.frameIdx) showFrame(to);
        }, true);
        const activeAutoTracks = () => state.autoTracking.video_id === state.srcKey ? state.autoTracking.tracks : {};
        const populatedTrackIds = () => {
            const auto = state.autoTracking;
            const tracks = !state.srcKey || auto.video_id === state.srcKey ? auto.tracks : {};
            return trackBtns.map((_, index) => index + 1).filter(tid =>
                Object.values(state.manualKeyframes[tid] || {}).some(fr => Array.isArray(fr) && fr.length) ||
                Object.values(tracks[tid] || {}).some(Boolean));
        };
        const refreshTrackBtns = () => {
            populatedTrackIds().forEach(tid => trackUnlocked.add(tid));
            for (const tid of extraSelectedTracks) {
                if (tid === state.trackId || !trackUnlocked.has(tid)) extraSelectedTracks.delete(tid);
            }
            refreshSoloBtn();
            clearCurBtn.style.color = TRACK_COLORS[state.trackId - 1];
            trackBtns.forEach((b, idx) => {
                const tid = idx + 1;
                const color = TRACK_COLORS[idx];
                const active = tid === state.trackId;
                const selected = active || extraSelectedTracks.has(tid);
                b.style.display = trackUnlocked.has(tid) ? "flex" : "none";
                b.setAttribute("aria-label", `轨道 ${tid}，Ctrl + 单击多选`);
                b.style.color = color;
                b._dot.style.display = selected ? "block" : "none";
                b._dot.style.background = color;
            });
            addTrackBtn.hidden = trackUnlocked.size >= trackBtns.length;
            trackBar.style.display = (state.mode === "manual") ? "flex" : "none";
            remainingTracking.style.display = trackBar.style.display;
            refreshToolBtn();
        };
        // 轨道编号归一：有内容的轨道按原编号优先占 1..k，空轨道接在其后，
        // 编号永远从 1 连续、不跳号（删除轨道 / 导入遮罩 / 恢复旧数据后都要跑一次）。
        // 返回 old→new 的映射（无变化返回 null），调用方可据此跟随"同一个逻辑轨道"。
        const remapTidKeyed = (obj, map) => {
            if (!obj || typeof obj !== "object") return obj;
            const out = {};
            for (const [key, value] of Object.entries(obj)) {
                const tid = Number(key);
                if (!Number.isInteger(tid)) { out[key] = value; continue; }
                out[map.get(tid) ?? tid] = value;
            }
            return out;
        };
        const normalizeTrackOrder = () => {
            const content = new Set(populatedTrackIds());
            for (const [tid, ranges] of Object.entries(state.emptyRanges || {})) {
                if (Array.isArray(ranges) && ranges.length) content.add(Number(tid));
            }
            const inRange = tid => Number.isInteger(tid) && tid >= 1 && tid <= trackBtns.length;
            const contentTids = [...content].filter(inRange).sort((a, b) => a - b);
            const visibleTids = [...trackUnlocked].filter(inRange).sort((a, b) => a - b);
            // 轨道数由"有内容的轨道数"决定：只有一个遮罩时就是一条 1 号轨道，
            // 不会因为历史跳号而多出一条空格子；完全没内容时保留 1 条空轨道起步
            const total = contentTids.length ? contentTids.length : Math.max(1, visibleTids.length);
            const order = [...contentTids];
            for (const tid of visibleTids) if (!order.includes(tid)) order.push(tid);
            const map = new Map();
            order.slice(0, total).forEach((tid, index) => {
                const next = index + 1;
                if (next !== tid) map.set(tid, next);
            });
            if (!map.size) return null;
            const remap = obj => remapTidKeyed(obj, map);
            state.manualKeyframes = remap(state.manualKeyframes);
            state.emptyRanges = remap(state.emptyRanges);
            state.hiddenTransitions = remap(state.hiddenTransitions);
            state.trackingAreas = remap(state.trackingAreas);
            state.trackingPins = remap(state.trackingPins);
            if (state.autoTracking) {
                state.autoTracking.tracks = remap(state.autoTracking.tracks || {});
                if (state.autoTracking.external_tracks) state.autoTracking.external_tracks = remap(state.autoTracking.external_tracks);
            }
            const nextTrackId = map.get(state.trackId) ?? state.trackId;
            const nextExtra = new Set();
            for (const tid of extraSelectedTracks) nextExtra.add(map.get(tid) ?? tid);
            extraSelectedTracks.clear();
            for (const tid of nextExtra) if (tid !== nextTrackId) extraSelectedTracks.add(tid);
            trackUnlocked = new Set(Array.from({length: total}, (_, i) => i + 1));
            state.trackId = nextTrackId <= total ? nextTrackId : Math.min(...trackUnlocked);
            return map;
        };

        // 标注工具切换：▭ 框选 / ✎ 手绘（仅手工跟踪模式显示）
        const toolBtn = document.createElement("div");
        toolBtn.style.cssText = "height:20px;min-width:64px;padding:0 8px;margin-left:4px;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;border-radius:4px;background:#3a3a3c;font-size:14px;font-weight:400;user-select:none;border:none;box-sizing:border-box;white-space:nowrap;flex-shrink:0;";
        toolBtn.onmouseover = () => {
            if (toolBtn.getAttribute("aria-disabled") !== "true") toolBtn.style.backgroundColor = "#4a4a4e";
        };
        toolBtn.onmouseout = () => { toolBtn.style.backgroundColor = "#3a3a3c"; };
        toolBtn.setAttribute("aria-label", "标注工具：框选 / 曲线；点击打点自动生成弧线，可拖动方向手柄，点击首点闭合；当前关键帧可拖点调整");
        toolbar.insertBefore(toolBtn, trackBar);
        const refreshToolBtn = () => {
            const locked = isImportedCurveTrack();
            if (locked) {
                state.tool = "brush";
                toolBtn.style.backgroundColor = "#3a3a3c";
            }
            toolBtn.style.cursor = locked ? "default" : "pointer";
            toolBtn.setAttribute("aria-disabled", String(locked || !state.image));
            const c = TRACK_COLORS[(state.trackId-1) % TRACK_COLORS.length];
            toolBtn.style.display = (state.mode === "manual") ? "flex" : "none";
            toolBtn.style.color = c;
            toolBtn.style.borderColor = "transparent";
            if (state.tool === "brush") {
                toolBtn.innerHTML = "<span>✎</span> 曲线";
            } else {
                // 长方形框图标（宽>高），与文字同为块级 flex 项，保证垂直居中
                toolBtn.innerHTML = '<svg style="display:block;flex-shrink:0" width="16" height="13" viewBox="0 0 12 10" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.5" y="1.5" width="9" height="7" rx="1"/></svg><span style="display:block;line-height:13px">框选</span>';
            }
        };
        toolBtn.onclick = (e) => {
            e.stopPropagation();
            if (isImportedCurveTrack()) return;
            state.curveDraft = state.curveDrag = state.rectDrag = null;
            state.tool = state.tool === "rect" ? "brush" : "rect";
            writeData(false);
            refreshToolBtn();
            redraw();
        };
        const editScopeBtn = document.createElement("button");
        editScopeBtn.type = "button";
        editScopeBtn.style.cssText = "flex:0 0 52px;box-sizing:border-box;display:flex;align-items:center;justify-content:center;white-space:nowrap;font-size:14px;border:none;border-radius:4px;background:#3a3a3c;color:#d8d8d8;cursor:pointer;";
        editScopeBtn.textContent = "帧";
        editScopeBtn.setAttribute("aria-label", "全局/帧：切换当前轨道的编辑范围");
        editScopeBtn.setAttribute("aria-pressed", "false");
        const setGlobalEdit = enabled => {
            state.globalEdit = enabled;
            editScopeBtn.textContent = enabled ? "全局" : "帧";
            editScopeBtn.setAttribute("aria-pressed", String(enabled));
        };
        editScopeBtn.onclick = e => {
            e.stopPropagation();
            if (trackingRequest || state.curveDraft || state.curveDrag || state.rectDrag || state.drawing) return;
            setGlobalEdit(!state.globalEdit);
        };
        toolbar.insertBefore(editScopeBtn, trackBar);

        const right = document.createElement("div");
        right.style.display = "flex";
        right.style.alignItems = "center";
        right.style.gap = "6px";
        right.style.flexShrink = "0";
        right.style.marginLeft = "auto";   // 无论其他元素隐藏与否，右侧组始终贴右
        toolbar.appendChild(right);
        const scrubSensitivity = document.createElement("label");
        scrubSensitivity.style.cssText = "display:flex;align-items:center;gap:5px;color:#bbb;font:12px sans-serif;white-space:nowrap;flex-shrink:0;";
        scrubSensitivity.innerHTML = '<svg width="14" height="21" viewBox="0 0 17 25" fill="none" stroke="#fff" stroke-width="1.5" aria-hidden="true"><rect x="1" y="1" width="15" height="23" rx="7"/><path d="M8.5 1v9M1 10h15"/><path fill="#fff" stroke="none" d="M9.4 2.1A6 6 0 0 1 15 8v1H9.4z"/></svg>';
        const scrubFramesInput = document.createElement("input");
        scrubFramesInput.type = "text";
        scrubFramesInput.setAttribute("aria-label", "右键灵敏度");
        scrubFramesInput.inputMode = "numeric";
        const sensitivityKey = "xzg.manualMask.scrubSensitivity";
        const normalizeSensitivity = value => String(Math.max(1, Math.min(99999, parseInt(value, 10) || 10)));
        const readSensitivity = () => {
            try {
                scrubFramesInput.value = normalizeSensitivity(localStorage.getItem(sensitivityKey));
            } catch {}
        };
        const saveSensitivity = () => {
            scrubFramesInput.value = normalizeSensitivity(scrubFramesInput.value);
            try { localStorage.setItem(sensitivityKey, scrubFramesInput.value); } catch {}
        };
        scrubFramesInput.value = "10";
        readSensitivity();
        container.addEventListener("pointerenter", readSensitivity);
        scrubFramesInput.classList.add("xzg-wmdet-number");
        scrubFramesInput.addEventListener("change", saveSensitivity);
        scrubFramesInput.addEventListener("keydown", e => e.stopPropagation());
        scrubSensitivity.appendChild(scrubFramesInput);
        toolbar.insertBefore(scrubSensitivity, right);

        const hint = document.createElement("div");
        hint.style.cssText = "color: #777; font-size:14px; user-select: none; display: none; white-space: nowrap;";
        hint.innerText = "左键框选";
        right.appendChild(hint);


        // 「引入上游图片」按钮：手动执行当前节点（含上游）引入画面（切换模式不再自动引入）
        const runBtn = document.createElement("div");
        // 加高 8px（20→28）、文字加大 4px（14→18，⏎ 符号随字号等比变大）
        runBtn.style.cssText = "height: 20px; min-width: 64px; padding: 0 8px; display: flex; align-items: center; justify-content: center; cursor: pointer; border-radius: 4px; background: #3a3a3c; color: #d8d8d8; font-size:14px; font-weight: 400; user-select: none; box-sizing: border-box; white-space: nowrap; flex-shrink: 0;";
        runBtn.innerHTML = '<span style="display:block;transform:translateY(-1px)">加载视频<span style="font-size:14px">⏎</span></span>';
        runBtn.setAttribute("aria-label", "执行当前节点（含上游），预览检测画面");
        runBtn.onmouseover = () => { runBtn.style.backgroundColor = "#4a4a4e"; };
        runBtn.onmouseout = () => { runBtn.style.backgroundColor = "#3a3a3c"; };
        // 加载视频：不清空已画标注（持久化方案——同视频重复执行保留标注）
        runBtn.onclick = (e) => { e.stopPropagation(); startProgress(); runUpstream(); };
        // 颜色/文字跟随模式：手工跟踪=暗金+短文案（旧自动检测模式的荧光绿分支已下线，仅保留防御）
        const updateRunBtn = () => {
            const m = state.mode;
            runBtn.style.display = "flex";
            runBtn.style.color = (m === "filter") ? "#3ef558" : "#cba46c";
            runBtn.innerHTML = (m === "filter")
                ? '<span style="display:block;transform:translateY(-1px)">加载视频<span style="font-size:14px">⏎</span></span>'
                  + '<span style="color:#888;font-weight:400;margin-left:20px">1、不操作为全域跟踪</span>'
                  + '<span style="color:#888;font-weight:400;margin-left:20px">2、点击加载时候，画方框为限定区域跟踪</span>'
                : '<span style="display:block;transform:translateY(-1px)">加载视频<span style="font-size:14px">⏎</span></span>';
        };

        // 仅执行到本节点（含上游）：按钮 / 右键菜单共用
        let queueingUpstream = false;
        let pendingMaskImport = null;
        const defaultImportAnchors = 14;
        const runUpstream = async (importMask = false, anchorCount = defaultImportAnchors) => {
            if (queueingUpstream) return;
            const request = importMask === true ? {
                id: `${Date.now()}-${Math.random()}`,
                trackId: state.trackId,
            } : null;
            queueingUpstream = true;
            refreshTrackingButtons();
            try {
                const targetId = executionId(app, node);
                await queueScoped(app, api, prompt => {
                    const oldOutput = prompt.output;
                    if (!oldOutput?.[targetId]) throw new Error("当前节点未包含在执行图中，请重新加载工作流后重试");
                    const newOutput = {};
                    const inputs = {...oldOutput[targetId].inputs};
                    if (request) {
                        if (!Array.isArray(inputs.external_mask)) throw new Error("请先连接外部遮罩");
                        inputs.mask_import_id = request.id;
                        inputs.mask_import_anchors = anchorCount;
                        pendingMaskImport = request;
                    } else {
                        delete inputs.external_mask;
                    }
                    const visited = new Set();
                    const collect = (val) => {
                        if (!Array.isArray(val)) return;
                        const sid = String(val[0]);
                        if (val.length === 2 && typeof val[0] === "string" && Number.isInteger(val[1]) && oldOutput[sid]) {
                            addNode(sid);
                            return;
                        }
                        for (const it of val) collect(it);
                    };
                    const addNode = (id) => {
                        const id2 = String(id);
                        if (visited.has(id2)) return;
                        const def = oldOutput[id2];
                        if (!def) return;
                        visited.add(id2);
                        newOutput[id2] = id2 === targetId
                            ? {...def, inputs, class_type: "XZGManualTrackingLoadPreview"} : def;
                        const ins = newOutput[id2].inputs || {};
                        for (const k of Object.keys(ins)) collect(ins[k]);
                    };
                    addNode(targetId);
                    prompt.output = newOutput;
                    return [targetId];
                });
            } catch (err) {
                if (request && pendingMaskImport === request) pendingMaskImport = null;
                if (request) trackingNotice(err.message || "外部遮罩导入请求失败", "warn");
                console.error("[小珠光视频遮罩手工跟踪] 执行失败:", err);
                hideProgress();
            } finally {
                queueingUpstream = false;
                refreshTrackingButtons();
            }
        };

        // 右键菜单追加：仅执行到本节点
        {
            const origGet = node.getExtraMenuOptions ? node.getExtraMenuOptions.bind(node) : null;
            node.getExtraMenuOptions = function (canvas, options) {
                if (origGet) { try { origGet(canvas, options); } catch (e) {} }
                options.push({
                    content: "仅执行到本节点（含上游）",
                    callback: runUpstream,
                });
            };
        }
        // 模式固定为手工跟踪（旧版三态模型下拉已取消）。
        // model_name 控件保留为隐藏占位：维持旧工作流 widgets_values 对位，
        // 避免删除首控件导致 regions_data（手工标注）整体错位丢失。
        const modelWidget = node.widgets?.find(w => w.name === 'model_name');
        if (modelWidget) {
            modelWidget.computeSize = () => [0, 0];
            modelWidget.hidden = true;
            setTimeout(() => {
                const el = modelWidget.element || modelWidget.inputEl;
                if (el) el.style.display = 'none';
            }, 50);
        }
        toolbar.insertBefore(runBtn, toolbar.firstChild);

        const clearBtn = document.createElement("div");
        // 小垃圾桶：清除所选轨道的跟踪结果
        const clearCurBtn = document.createElement("div");
        clearCurBtn.style.cssText = "width: 20px; height: 20px; display: flex; align-items: center; justify-content: center; cursor: pointer; border-radius: 4px; color: #ccc; user-select: none; flex-shrink: 0;";
        clearCurBtn.innerHTML = '<svg width="14.4" height="14.4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6M14 11v6"></path><path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"></path></svg>';
        clearCurBtn.setAttribute("aria-label", "清空所选轨道的内容：跟踪 + 关键帧 + 画框（轨道本身保留）");
        clearCurBtn.onmouseover = () => { clearCurBtn.style.backgroundColor = "#333"; };
        clearCurBtn.onmouseout = () => { clearCurBtn.style.backgroundColor = "transparent"; };
        clearCurBtn.onclick = (e) => {
            e.stopPropagation();
            const tids = [state.trackId, ...extraSelectedTracks];
            if (tids.includes(pendingMaskImport?.trackId)) pendingMaskImport = null;
            for (const tid of tids) {
                // 跟踪结果
                delete state.autoTracking.tracks[tid];
                if (state.autoTracking.external_tracks) delete state.autoTracking.external_tracks[tid];
                // 手工关键帧 + 留空区间（画框内容）
                delete state.manualKeyframes[tid];
                delete state.emptyRanges[tid];
                delete state.hiddenTransitions[tid];
                // 该轨道的跟踪区域草稿
                if (state.trackingAreas) delete state.trackingAreas[tid];
                delete state.trackingPins?.[tid];
                if (state.curveDraft && state.curveDraft.tid === tid) state.curveDraft = null;
                if (state.curveDrag && state.curveDrag.tid === tid) state.curveDrag = null;
                if (state.rectDrag && state.rectDrag.tid === tid) state.rectDrag = null;
            }
            // 轨道条保留，但清空后如果中间出现空洞，顺次前移保持 1..N 连续
            normalizeTrackOrder();
            writeData();
            refreshTrackBtns();
            redraw();
        };
        clearBtn.style.cssText = "width: 20px; height: 20px; display: flex; align-items: center; justify-content: center; cursor: pointer; border-radius: 4px; color: #ccc; font-size:14px; user-select: none; flex-shrink: 0;";
        clearBtn.innerHTML = '<svg width="16.8" height="16.8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6M14 11v6"></path><path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"></path></svg>';
        clearBtn.setAttribute("aria-label", "清空全部跟踪，保留空的 1 号轨道");
        clearBtn.onmouseover = () => {
            if (clearBtn.getAttribute("aria-disabled") !== "true") clearBtn.style.backgroundColor = "#333";
        };
        clearBtn.onmouseout = () => { clearBtn.style.backgroundColor = "transparent"; };
        clearBtn.onclick = (e) => {
            e.stopPropagation();
            if (!state.image || clearBtn.getAttribute("aria-disabled") === "true") return;
            pendingMaskImport = null;
            clearRegions();
            writeData();
            redraw();
            refreshTrackBtns();
        };
        const clearGroup = document.createElement("div");
        clearGroup.style.cssText = "display:flex;align-items:center;gap:3px;";
        for (const button of [clearCurBtn, clearBtn]) {
            Object.assign(button.style, {width: "27px", height: "34px"});
            button.classList.add("xzg-wmdet-clear-button");
            const icon = button.querySelector("svg");
            icon.setAttribute("width", button === clearCurBtn ? "18" : "21");
            icon.setAttribute("height", button === clearCurBtn ? "18" : "21");
            clearGroup.appendChild(button);
        }
        soloBtn.after(clearGroup);

        hint.innerText = "左键框选 (检测区)";

        const view = {zoom: 1, x: 0, y: 0};
        const resetViewBtn = mkCtrlBtn("恢复视图", "恢复预览的默认大小和居中位置");
        Object.assign(resetViewBtn.style, {
            position: "absolute", top: "12px", right: "12px", zIndex: "30",
            height: "34px", padding: "0 10px", margin: "0",
            color: "#FFD700", pointerEvents: "auto",
        });
        resetViewBtn.addEventListener("pointerdown", e => e.stopPropagation());
        resetViewBtn.onclick = e => {
            e.stopPropagation();
            if (resetViewBtn.getAttribute("aria-disabled") !== "true") resetPreviewView();
        };
        const trackingGroup = document.createElement("div");
        trackingGroup.style.cssText = "display:flex;align-items:center;gap:6px;";
        for (const button of autoTrackBtns) {
            Object.assign(button.style, {height: "34px", flex: "0 0 30px", minWidth: "0", padding: "0", margin: "0", fontSize: "12px", lineHeight: "20px"});
        }
        const undoBtn = mkCtrlBtn("", "撤销上一步");
        undoBtn.setAttribute("aria-label", "撤销");
        undoBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 5l-5 5 5 5m-5-5h11a6 6 0 0 1 6 6v3"/></svg>';
        const redoBtn = mkCtrlBtn("", "恢复已撤销的操作");
        redoBtn.setAttribute("aria-label", "重做");
        redoBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 5l5 5-5 5m5-5H10a6 6 0 0 0-6 6v3"/></svg>';
        for (const [button, direction] of [[undoBtn, -1], [redoBtn, 1]]) {
            button.style.height = "34px";
            button.style.padding = "0 4px";
            button.style.marginLeft = "0";
            button.onclick = e => { e.stopPropagation(); stepEditHistory(direction); };
        }
        const historyBtn = mkCtrlBtn("", "查看自动保存的遮罩版本");
        historyBtn.setAttribute("aria-label", "历史");
        historyBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11a9 9 0 1 1 2 7m-2-11v5h5m4-5v5l4 2"/></svg>';
        Object.assign(historyBtn.style, {height: "34px", padding: "0 4px", marginLeft: "0"});
        historyBtn.onclick = e => {
            e.stopPropagation();
            openMaskHistory();
        };
        const importMaskBtn = mkTrackingBtn("", "导入遮罩 · 按有效帧数过滤轨道，替换现有遮罩");
        importMaskBtn.setAttribute("aria-label", "导入遮罩");
        importMaskBtn.innerHTML = '<svg width="24" height="24" viewBox="0 0 36 36" aria-hidden="true"><rect width="36" height="36" rx="6" fill="#fff"/><path d="M0 6a6 6 0 0 1 6-6h12v36H6a6 6 0 0 1-6-6z" fill="#000"/><path d="M6 18h18m-5-5 5 5-5 5" fill="none" stroke="#fff" stroke-width="5"/><path d="M6 18h18m-5-5 5 5-5 5" fill="none" stroke="#000" stroke-width="2"/></svg>';
        Object.assign(importMaskBtn.style, {height: "34px", width: "34px", padding: "0", marginLeft: "0", border: "none"});
        const importAnchorsInput = document.createElement("input");
        importAnchorsInput.type = "text";
        importAnchorsInput.inputMode = "numeric";
        importAnchorsInput.maxLength = 2;
        importAnchorsInput.setAttribute("aria-label", "导入锚点数");
        importAnchorsInput.classList.add("xzg-wmdet-number");
        importAnchorsInput.addEventListener("keydown", e => {
            e.stopPropagation();
            if (e.key === "Enter") {
                e.preventDefault();
                importAnchorsInput.blur();
            }
        });
        const readImportAnchors = () => {
            importAnchorsInput.value = String(node.properties?.maskImportAnchors ?? defaultImportAnchors);
        };
        const parseImportAnchors = () => {
            const value = importAnchorsInput.value.trim();
            if (!value) return defaultImportAnchors;
            const count = Number(value);
            return /^\d+$/.test(value) && count >= 3 && count <= 64 ? count : null;
        };
        const saveImportAnchors = () => {
            const count = parseImportAnchors();
            if (count !== null) node.setProperty("maskImportAnchors", count);
            return count;
        };
        readImportAnchors();
        importAnchorsInput.addEventListener("change", () => {
            const count = saveImportAnchors();
            if (count === null) return;
            resizeImportedCurves(count);
            readImportAnchors();
        });
        importMaskBtn.onclick = e => {
            e.stopPropagation();
            if (trackingRequest || state.curveDraft || state.curveDrag || state.rectDrag || state.drawing) {
                trackingNotice("请先结束当前编辑或跟踪", "warn");
                return;
            }
            const count = saveImportAnchors();
            if (count === null) {
                trackingNotice("导入锚点数请输入 3–64 的整数", "warn");
                importAnchorsInput.focus();
                return;
            }
            runUpstream(true, count);
        };
        const divider = toolbarDivider.cloneNode();
        const trackingDirections = document.createElement("div");
        trackingDirections.style.cssText = "display:flex;align-items:center;gap:calc(5px + var(--toolbar-spacing, 0px));";
        trackingDirections.classList.add("xzg-wmdet-tracking-group");
        const convertTrackBtn = mkTrackingBtn("转关键帧", "将所选轨道的有效跟踪结果逐帧转为关键帧，失效帧自然补间，清除跟踪数据和跟踪点。可撤销");
        Object.assign(convertTrackBtn.style, {height: "34px", padding: "0 6px", whiteSpace: "nowrap"});
        convertTrackBtn.onclick = e => {
            e.stopPropagation();
            if (convertTrackBtn.getAttribute("aria-disabled") !== "true") convertTrackingToKeys();
        };
        const cloudTrackBtn = mkTrackingBtn("云跟踪", "在闭合曲线内自动采样特征点，从当前帧向两侧跟踪遮罩");
        cloudTrackBtn.onclick = e => {
            e.stopPropagation();
            if (cloudTrackBtn.getAttribute("aria-disabled") !== "true") runMaskTracking(0, true);
        };
        trackingDirections.append(...autoTrackBtns, cloudTrackBtn, convertTrackBtn);
        // 导入遮罩 + 锚点数 与右侧三个跟踪按钮之间加一条竖向分割线，区分「导入」和「跟踪」两块
        trackingGroup.append(divider, importMaskBtn, importAnchorsInput,
            divider.cloneNode(), trackingDirections, divider.cloneNode());
        trackBar.appendChild(trackingGroup);
        remainingTracking.style.cssText = "display:flex;align-items:center;gap:calc(4px + var(--toolbar-spacing, 0px));";
        remainingTracking.classList.add("xzg-wmdet-tracking-group");
        remainingTracking.append(undoBtn, redoBtn, historyBtn);

        // Keep the toolbar controls on one row.
        const leadingTools = document.createElement("div");
        const trailingTools = document.createElement("div");
        leadingTools.style.cssText = "display:flex;align-items:center;gap:calc(12px + var(--toolbar-spacing, 0px));flex:0 0 max-content;";
        trailingTools.style.cssText = "display:flex;align-items:center;gap:6px;flex:1 0 max-content;";
        const editTools = document.createElement("div");
        editTools.style.cssText = "display:flex;align-items:center;gap:4px;";
        editTools.append(toolBtn, editScopeBtn);
        leadingTools.append(runBtn, editTools, trackBar);
        trailingTools.append(remainingTracking, scrubSensitivity, right);
        const toolbarRow = document.createElement("div");
        toolbarRow.style.cssText = "display:flex;align-items:center;gap:8px;flex:1 0 max-content;";
        toolbarRow.append(leadingTools, trailingTools);
        toolbar.appendChild(toolbarRow);
        Object.assign(toolbar.style, {
            flex: "0 0 auto", flexWrap: "nowrap", columnGap: "8px",
            minHeight: "54px", paddingBlock: "8px",
        });
        const fullscreenBtn = mkCtrlBtn("", "全屏编辑");
        Object.assign(fullscreenBtn.style, {height: "34px", width: "38px", padding: "0", color: "#ffda65"});
        const updateFullscreenButton = (expanded) => {
            const label = expanded ? "退出全屏" : "全屏编辑";
            const arrows = expanded ? "M6 16l5-4m-4 0h4v4m7-8l-5 4m0-4v4h4" : "M13 11l5-4m-4 0h4v4m-7 2l-5 4m0-4v4h4";
            fullscreenBtn.setAttribute("aria-label", label);
            fullscreenBtn.innerHTML = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="display:block;margin:auto;filter:drop-shadow(0 0 3px #e6a418)"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="${arrows}"/></svg>`;
        };
        updateFullscreenButton(false);
        fullscreenBtn.onclick = e => {
            e.stopPropagation();
            if (workspace) closeWorkspace();
            else openWorkspace();
        };
        const playbackBtn = document.createElement("button");
        playbackBtn.type = "button"; playbackBtn.disabled = true;
        playbackBtn.classList.add("xzg-wmdet-playback");
        playbackBtn.style.cssText = "width:32px;height:32px;flex:0 0 32px;border:1px solid #666;border-radius:50%;padding:0;display:grid;place-items:center;background:#3a3a3c;color:#fff;cursor:pointer;";
        const refreshPlaybackButton = () => {
            const playing = playbackRequest !== null;
            playbackBtn.setAttribute("aria-label", playing ? "暂停" : "播放");
            playbackBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${playing ? "M6 4h4v16H6z M14 4h4v16h-4z" : "M8 3l14 9-14 9z"}"/></svg>`;
        };
        playbackBtn.onclick = e => {
            e.stopPropagation();
            if (e.detail > 0) playbackBtn.blur();
            togglePlayback();
        };
        for (const button of [
            runBtn, toolBtn, editScopeBtn, ...trackBtns, addTrackBtn, soloBtn, fillEdgesBtn,
            importMaskBtn, ...autoTrackBtns, cloudTrackBtn, convertTrackBtn, undoBtn, redoBtn, clearCurBtn, clearBtn,
            historyBtn, fullscreenBtn, playbackBtn, resetViewBtn,
        ]) {
            button.classList.add("xzg-wmdet-transparent-button");
        }
        refreshPlaybackButton();
        right.appendChild(fullscreenBtn);
        for (const button of [runBtn, toolBtn, editScopeBtn, soloBtn]) {
            Object.assign(button.style, {height: "34px", padding: "0 10px", marginLeft: "0", marginRight: "0"});
        }
        soloBtn.style.paddingInline = "5px";
        toolBtn.style.paddingInline = "4px";
        editScopeBtn.style.paddingInline = "4px";
        editScopeBtn.style.flexBasis = "36px";

        // 播放控件固定在首行，关键帧轨道在下方增加高度。
        const playbackRowHeight = 44;
        const laneHeight = 18;
        const tracker = document.createElement("div");
        tracker.style.cssText = `flex:0 0 ${playbackRowHeight + 1}px;width:100%;background:#222;position:relative;display:grid;grid-template-columns:32px auto minmax(0,1fr);grid-template-rows:${playbackRowHeight}px;align-items:center;padding:0 5% 0 8px;box-sizing:border-box;border-bottom:1px solid #333;column-gap:4px;`;
        container.appendChild(tracker);
        tracker.appendChild(playbackBtn);
        // 播放条和关键帧三角均屏蔽浏览器原生右键菜单。
        tracker.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            e.stopPropagation();
        });

        const frameInfo = document.createElement("div");
        frameInfo.style.cssText = "color: #ccc; font-family: monospace; font-size: 14px; min-width: 44px; text-align: right; user-select: none;";
        frameInfo.innerText = "0/0";
        tracker.appendChild(frameInfo);


        const slider = document.createElement("input");
        slider.type = "range";
        slider.min = "0";
        slider.max = "0";
        slider.value = "0";
        slider.step = "1";
        slider.disabled = true;
        slider.style.cssText = "justify-self:stretch;min-width:0;height:4px;cursor:default;accent-color:#e8c547;opacity:0.3;pointer-events:none;position:relative;z-index:4;";
        // 播放头手柄：圆形 → 三角形+竖杠（金色，与 accent-color 一致）。
        // 实心倒三角 + 下方竖线，SVG data URI 作为 thumb 背景；
        // 全局注入一次，多个节点共用。thumb 宽 16px 高 20px，
        // getThumbRadius() 读到 16px/2=8px，竖杠对齐公式自动适用。
        if (!document.getElementById('xzg-wmdet-slider-style')) {
            const st = document.createElement('style');
            st.id = 'xzg-wmdet-slider-style';
            st.textContent = `
.xzg-wmdet-slider{-webkit-appearance:none;appearance:none;background:transparent;height:4px;will-change:transform;transform:translateZ(0);}
.xzg-wmdet-slider::-webkit-slider-runnable-track{height:4px;border-radius:2px;background:transparent;}
.xzg-wmdet-slider::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:16px;height:35px;margin-top:-15px;background:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 35'><circle cx='8' cy='6' r='5.5' fill='%23ffffff'/><line x1='8' y1='11.5' x2='8' y2='34' stroke='%23ffffff' stroke-width='2.4'/></svg>") no-repeat center/contain;border:none;cursor:pointer;}
.xzg-wmdet-slider::-moz-range-track{height:4px;border-radius:2px;background:transparent;}
.xzg-wmdet-slider::-moz-range-thumb{width:16px;height:35px;background:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 35'><circle cx='8' cy='6' r='5.5' fill='%23ffffff'/><line x1='8' y1='11.5' x2='8' y2='34' stroke='%23ffffff' stroke-width='2.4'/></svg>") no-repeat center/contain;border:none;border-radius:0;cursor:pointer;}
`;
            document.head.appendChild(st);
        }
        slider.classList.add('xzg-wmdet-slider');
        tracker.appendChild(slider);
        // 播放条刻度层：覆盖滑块区域，绘制 0..N 刻度竖线与关键帧竖杠（pointer-events:none 不挡滑块拖动）
        const kfBar = document.createElement("div");
        // z-index 7 高于点击判定区(6)：关键帧三角需要可点击（pointer-events:auto），
        // 层内其余元素仍 pointer-events:none，拖动换帧不受影响
        kfBar.style.cssText = "position:absolute;left:0;top:0;height:100%;pointer-events:none;z-index:7;overflow:hidden;";
        tracker.appendChild(kfBar);
        // 播放条拖动判定区：覆盖滑块区域（不含播放/暂停按钮与左侧帧显示），点击/拖动换算为帧值
        const hitzone = document.createElement("div");
        hitzone.style.cssText = "position:absolute;top:0;right:0;bottom:0;left:0;z-index:6;cursor:pointer;";
        tracker.appendChild(hitzone);
        requestAnimationFrame(() => { hitzone.style.left = (slider.offsetLeft || 0) + "px"; });
        let dragging = false;
        let previewScrub = null;
        let suppressPreviewContextMenuUntil = 0;
        window.addEventListener("contextmenu", e => {
            if (!previewScrub && Date.now() > suppressPreviewContextMenuUntil) return;
            e.preventDefault();
            e.stopImmediatePropagation();
        }, true);
        window.addEventListener("pointermove", e => {
            if (previewScrub?.pointerId !== e.pointerId) return;
            suppressPreviewContextMenuUntil = Date.now() + 800;
            e.preventDefault();
            if (!previewScrub.mode) {
                const dx = Math.abs(e.clientX - previewScrub.startX);
                const dy = Math.abs(e.clientY - previewScrub.startY);
                if (Math.max(dx, dy) < 4) return;
                previewScrub.mode = dy > dx ? "vertical" : "seek";
            }
            if (previewScrub.mode !== "seek") return;
            const frame = Math.round(previewScrub.startFrame +
                (e.clientX - previewScrub.startX) / previewScrub.width *
                previewScrub.frameSpan);
            showFrame(Math.max(0, Math.min(state.frames.length - 1, frame)));
        }, true);
        const endPreviewScrub = e => {
            if (previewScrub?.pointerId !== e.pointerId) return;
            const { mode, startX, startY } = previewScrub;
            previewScrub = null;
            suppressPreviewContextMenuUntil = Date.now() + 800;
            if (e.type === "pointerup" && !mode &&
                Math.max(Math.abs(e.clientX - startX), Math.abs(e.clientY - startY)) < 4) {
                handleCurveRightClick(e);
            }
        };
        window.addEventListener("pointerup", endPreviewScrub, true);
        window.addEventListener("pointercancel", endPreviewScrub, true);
        window.addEventListener("blur", () => {
            if (previewScrub) endPreviewScrub({pointerId: previewScrub.pointerId, type: "blur"});
        });
        // 播放头拖动残影：按下时在播放头"原位置"放一个半透明同款播放头（三角+竖杠），
        // 拖动期间保持不动作为原位置参照；松开后播放头已落实到新位置，残影消失。
        let thumbGhost = null;
        const removeThumbGhost = () => { if (thumbGhost) { thumbGhost.remove(); thumbGhost = null; } };
        const spawnThumbGhost = () => {
            removeThumbGhost();
            const nf = state.frames.length;
            if (nf < 1 || slider.clientWidth <= 0) return;
            // 与 setFrameFromX 同一套几何换算：thumb 宽 16px，水平行程 = 宽度-16；
            // 垂直方向 thumb(35px) 相对 4px 轨道 margin-top:-15px
            const win = timelineWindow();
            const frac = win.count > 1 ? (state.frameIdx - win.start) / (win.count - 1) : 0;
            thumbGhost = document.createElement("div");
            thumbGhost.style.cssText = `position:absolute;width:16px;height:35px;opacity:0.65;pointer-events:none;z-index:5;background:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 35'><circle cx='8' cy='6' r='5.2' fill='none' stroke='%23ffffff' stroke-width='1.6' stroke-dasharray='3 2'/><line x1='8' y1='13' x2='8' y2='34' stroke='%23ffffff' stroke-width='2.4' stroke-dasharray='4 3'/></svg>") no-repeat center/contain;`;
            thumbGhost.style.left = (slider.offsetLeft + frac * Math.max(0, slider.clientWidth - 16)) + "px";
            thumbGhost.style.top = (slider.offsetTop - 15) + "px";
            tracker.appendChild(thumbGhost);
        };
        const setFrameFromX = (clientX) => {
            const nf = state.frames.length;
            if (nf < 1) return;
            const rect = slider.getBoundingClientRect();
            const w = rect.width;
            if (w <= 0) return;
            const r = 8;
            let frac = (clientX - rect.left - r) / (w - 2 * r);
            // 放大时间轴后拖到播放条两端继续往外拖：窗口跟着平移，长视频里也能走到任意帧
            if (state.viewSpan && (frac < 0 || frac > 1)) {
                const count = state.viewSpan;
                const dir = frac > 1 ? 1 : -1;
                const next = Math.max(0, Math.min(nf - count, state.viewStart + dir));
                if (next !== state.viewStart) {
                    state.viewStart = next;
                    syncTimelineRange();
                    drawKfBar();
                }
            }
            frac = Math.max(0, Math.min(1, frac));
            const win = timelineWindow();
            const fr = win.start + Math.round(frac * Math.max(0, win.count - 1));
            if (fr !== state.frameIdx) showFrame(fr);
        };
        hitzone.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            dragging = true;
            hitzone.setPointerCapture(e.pointerId);
            spawnThumbGhost(); // 先在播放头原位置留半透明残影，再让播放头跳到点击处
            setFrameFromX(e.clientX);
        });
        hitzone.addEventListener("contextmenu", e => {
            e.preventDefault();
            e.stopPropagation();
            if (trackingRequest || !state.frames.length) return;
            const bounds = slider.getBoundingClientRect();
            if (!bounds.width) return;
            const radius = getThumbRadius() * bounds.width / (slider.clientWidth || bounds.width);
            const win = timelineWindow();
            const frame = win.start + Math.round(Math.max(0, Math.min(1,
                (e.clientX - bounds.left - radius) / Math.max(1, bounds.width - 2 * radius))) *
                Math.max(0, win.count - 1));
            const items = [];
            // 右键分两套菜单：
            // 播放条那一行（含右侧空白）→ 只出时间轴缩放；轨道条那一行 → 只出遮罩内容相关项。
            // 行高判定必须用布局像素：节点面板会被 ComfyUI 画布缩放整体 transform，
            // clientY 是屏幕像素，要按「实际高度／布局高度」的比例还原，否则缩放后轨道行会被判成播放条行。
            const laneTids = [...trackUnlocked].sort((a, b) => a - b)
                .filter(tid => !_solo || tid === state.trackId);
            const trackerRect = tracker.getBoundingClientRect();
            const layoutH = tracker.offsetHeight || 0;
            const yScale = layoutH > 0 && trackerRect.height > 0 ? trackerRect.height / layoutH : 1;
            const localY = (e.clientY - trackerRect.top) / (yScale || 1);
            const laneIndex = localY < playbackRowHeight + 1 ? -1
                : Math.floor((localY - playbackRowHeight - 1) / laneHeight);
            const trackId = laneIndex >= 0 && laneIndex < laneTids.length ? laneTids[laneIndex] : null;
            if (trackId === null) {
                // 已经正好是 100 帧窗口时不再重复给这一项，避免点了没反应的假菜单
                if (state.frames.length > 100 && state.viewSpan !== 100) {
                    items.push({label: "显示当前 100 帧（放大时间轴）", color: "#43b860", fn: () => zoomTimeline(100)});
                }
                if (state.viewSpan) {
                    items.push({label: "恢复播放条全帧", color: "#fff", fn: () => zoomTimeline(0)});
                }
                if (!items.length) return;
                showBarMenu(e.clientX, e.clientY, items);
                return;
            }
            // 同一对关键帧之间的实线、虚线共用区间菜单。
            if (state.frames.length) {
                const dashed = findTransitionInterval(trackId, frame);
                if (dashed) {
                    const items = dashedSegmentMenuItems(trackId, dashed[0], dashed[1]);
                    if (items.length) showBarMenu(e.clientX, e.clientY, items);
                    return;
                }
            }
            const keys = state.manualKeyframes[trackId] || {};
            const anchors = Object.keys(keys).map(Number)
                .filter(index => Number.isInteger(index) && index >= 0 &&
                    index < state.frames.length && keys[index]?.length)
                .sort((a, b) => a - b);
            const left = anchors.findLast(index => index < frame);
            const right = anchors.find(index => index > frame);
            // 当前帧是否落在留空（轨道黑色）段里：黑色段只允许「恢复」，不再提供「清空」
            const emptyHit = (state.emptyRanges?.[trackId] || [])
                .filter(range => Array.isArray(range) && frame >= range[0] && frame <= range[1]);
            // 点在关键帧上或没有关键帧时，只有下面的「恢复留空」可能可用
            if (!keys[frame]?.length && anchors.length) {
                const frames = activeAutoTracks()[trackId];
                // 允许遮罩为空（fillEdges=false）时：清空两个关键帧之间的绘制内容并留空
                // 只对中间段生效：两端关键帧各自保留内容，中间帧既无关键帧也无插值
                if (!state.fillEdges && !emptyHit.length && left !== undefined && right !== undefined && right - left > 1) {
                    items.push({
                        label: "删除区间遮罩",
                        color: "#ff6961",
                        fn: () => {
                            if (state.fillEdges || trackingRequest || state.manualKeyframes[trackId] !== keys) return;
                            if (!keys[left]?.length || !keys[right]?.length) return;
                            // 1) 删掉中间的手工关键帧
                            for (const key of Object.keys(keys).map(Number)) {
                                if (key > left && key < right && keys[key]?.length) delete keys[key];
                            }
                            deleteIntervalMasks(trackId, left, right);
                            writeData();
                            refreshTrackBtns();
                            redraw();
                        },
                    });
                }
                if (frames) {
                    const first = left === undefined ? -Infinity : (state.sampleIdx[left] ?? left);
                    const last = right === undefined ? Infinity : (state.sampleIdx[right] ?? right);
                    const trackedKeys = Object.keys(frames).filter(key => Number(key) > first && Number(key) < last);
                    if (trackedKeys.length) items.push({
                        label: "清除这一段区间的自动跟踪",
                        fn: () => {
                            const tracks = activeAutoTracks();
                            if (trackingRequest || tracks[trackId] !== frames || state.manualKeyframes[trackId] !== keys) return;
                            clearIntervalTracking(trackId, left ?? -Infinity, right ?? Infinity);
                            writeData();
                            redraw();
                        },
                    });
                }
            }
            // 留空段的逆操作：把这一段重新插值，绘制内容回来（与「清空…留空」成对）
            if (emptyHit.length) {
                items.push({
                    label: "恢复这一段遮罩内容（取消留空）",
                    color: "#3ef558",
                    fn: () => {
                        const keep = (state.emptyRanges[trackId] || [])
                            .filter(range => !(Array.isArray(range) && frame >= range[0] && frame <= range[1]));
                        setEmptyRanges(trackId, keep);
                        writeData();
                        refreshTrackBtns();
                        redraw();
                    },
                });
            }
            if (!items.length) return;
            showBarMenu(e.clientX, e.clientY, items);
        });
        // Alt + 滚轮：拉伸/压缩播放条（时间轴缩放）。非 Alt 滚轮照旧交给外层（预览缩放/画布）
        tracker.addEventListener("wheel", e => {
            if (!e.altKey) return;
            e.preventDefault();
            e.stopPropagation();
            const nf = state.frames.length;
            if (nf < 2) return;
            const cur = state.viewSpan || nf;
            if (e.deltaY < 0 && cur <= MIN_VIEW_SPAN) return;
            const next = e.deltaY < 0 ? Math.round(cur / 2) : Math.round(cur * 2);
            zoomTimeline(next >= nf ? 0 : next);
        }, {passive: false});
        window.addEventListener("mousemove", (e) => {
            if (dragging) setFrameFromX(e.clientX);
        });
        window.addEventListener("pointermove", e => {
            if (dragging) setFrameFromX(e.clientX);
        }, true);
        window.addEventListener("mouseup", () => {
            dragging = false;
            removeThumbGhost(); // 播放头落实新位置，残影消失
        });
        const stopTimelineDrag = () => {
            dragging = false;
            removeThumbGhost();
        };
        window.addEventListener("pointerup", stopTimelineDrag, true);
        window.addEventListener("pointercancel", stopTimelineDrag, true);
        window.addEventListener("blur", stopTimelineDrag);

        const canvasWrapper = document.createElement("div");
        // flex:1 让它吃掉 tool 条/帧条之外的全部容器高度，否则高度由 canvas 子元素推导，
        // 画面大小会被锁死、无法随预览窗自适应；padding:30px 为视频四周保留黑色留边，
        // 画方框时不会贴到节点内边缘。
        canvasWrapper.style.cssText = "flex:1; width:100%; min-height:0; box-sizing:border-box; position:relative; overflow:hidden; padding:30px; display:flex; align-items:center; justify-content:center; background:#0f1011;";
        container.appendChild(canvasWrapper);

        const canvas = document.createElement("canvas");
        canvas.width = 512;
        canvas.height = 320;
        // canvas 显示尺寸由 _updateSurfaceCss 按「图像宽高比」直接写 inline px，
        // 显示框与图像严格同比例、不依赖容器高度或 object-fit → 视频绝不变形。
        canvas.style.cssText = "display: block; cursor: crosshair;";
        canvasWrapper.appendChild(canvas);
        const ctx = canvas.getContext("2d");

        // ---- 手绘黑边显示 overlay ----
        // 主画布位图 = 图像本身（黑边是 wrapper 的 30px 留白，在 canvas 元素之外），
        // 黑边内的笔画画在主画布上会被位图边界裁掉。此 overlay 覆盖整个 wrapper
        // （含黑边），仅承载绘制期间的实时笔迹；松手即清除——存储的多边形轮廓
        // 仍由主画布裁剪到视频区显示，遮罩后端用完整多边形（边角覆盖不受影响）。
        const brushOverlay = document.createElement("canvas");
        brushOverlay.style.cssText = "position:absolute; inset:0; width:100%; height:100%; pointer-events:none; z-index:2;";
        canvasWrapper.appendChild(brushOverlay);
        canvasWrapper.appendChild(resetViewBtn);
        const syncBrushOverlaySize = () => {
            const dpr = window.devicePixelRatio || 1;
            // 位图跟随实际屏幕尺寸，而非未缩放的节点布局尺寸。
            // 放大预览时增加像素数量，避免控制点和曲线被拉伸模糊。
            const rect = brushOverlay.getBoundingClientRect();
            const bw = Math.max(1, Math.round((rect.width || 1) * dpr));
            const bh = Math.max(1, Math.round((rect.height || 1) * dpr));
            if (brushOverlay.width !== bw || brushOverlay.height !== bh) {
                brushOverlay.width = bw;
                brushOverlay.height = bh;
            }
        };
        const clearBrushOverlay = () => {
            brushOverlay.getContext("2d").setTransform(1, 0, 0, 1, 0, 0);
            brushOverlay.getContext("2d").clearRect(0, 0, brushOverlay.width, brushOverlay.height);
        };
        const overlayScreenScale = () => {
            const width = brushOverlay.clientWidth;
            return width > 0 ? brushOverlay.getBoundingClientRect().width / width : 1;
        };
        // Keep editing controls compact when the canvas or video is magnified.
        const controlScreenScale = () => {
            const width = canvas.clientWidth;
            const scale = width > 0 ? canvas.getBoundingClientRect().width / width : overlayScreenScale();
            return Math.min(1, scale);
        };
        const curveOutline = (curve, closed = true) => {
            if (!curve.some(node => node.roundness !== undefined)) return curve;
            const point = (a, b, t) => ({x:a.x+(b.x-a.x)*t, y:a.y+(b.y-a.y)*t});
            return curve.flatMap((node, i) => {
                const prev = curve[i-1] || (closed ? curve.at(-1) : node);
                const next = curve[i+1] || (closed ? curve[0] : node);
                const amount = node.roundness ?? .25;
                const entry = point(node, prev, amount), exit = point(node, next, amount);
                return [
                    {...entry, in:entry, out:point(entry,node,2/3)},
                    {...exit, in:point(exit,node,2/3), out:exit},
                ];
            });
        };
        const curveCornerGuide = (prev, node, next) => {
            const tangent = (a, b, t) => {
                const u = 1 - t;
                return Object.fromEntries(['x', 'y'].map(axis => [axis,
                    u*u*(a.out[axis]-a[axis]) + 2*u*t*(b.in[axis]-a.out[axis]) + t*t*(b[axis]-b.in[axis])]));
            };
            const start = cubicPoint(prev, node, .7), end = cubicPoint(node, next, .3);
            const incoming = tangent(prev, node, .7), outgoing = tangent(node, next, .3);
            const cross = incoming.x*outgoing.y - incoming.y*outgoing.x;
            if (Math.abs(cross) < 1e-10) return null;
            const dx = end.x-start.x, dy = end.y-start.y;
            const t = (dx*outgoing.y-dy*outgoing.x)/cross;
            const s = (dx*incoming.y-dy*incoming.x)/cross;
            if (t <= 0 || s >= 0) return null;
            const joint = {x:start.x+t*incoming.x, y:start.y+t*incoming.y};
            if (Math.hypot(joint.x-node.x,joint.y-node.y) > Math.hypot(dx,dy)) return null;
            return {start, joint, end};
        };
        const showCurveCornerGuides = () => !state.autoTracking?.external_tracks?.[state.trackId];
        const curveControls = (curve, cr, scale, closed = true) => {
            const xs = curve.map(a => a.x), ys = curve.map(a => a.y);
            const left = Math.min(...xs), right = Math.max(...xs);
            const top = Math.min(...ys), bottom = Math.max(...ys);
            const pad = 12 * scale;
            const box = {x1:left-pad/cr.width, y1:top-pad/cr.height,
                x2:right+pad/cr.width, y2:bottom+pad/cr.height};
            const showGuides = showCurveCornerGuides();
            const guides = curve.map((node, i) => {
                const prev = curve[i - 1] || (closed ? curve.at(-1) : null);
                const next = curve[i + 1] || (closed ? curve[0] : null);
                return showGuides && node.roundness === undefined && prev && next && curve.length >= 3
                    ? curveCornerGuide(prev, node, next) : null;
            });
            const anchors = curve.map((node, i) => guides[i]?.joint || node);
            const area = closed ? curve.reduce((sum, node, i) => {
                const next = curve[(i + 1) % curve.length];
                return sum + node.x * next.y - next.x * node.y;
            }, 0) : 0;
            const winding = area < 0 ? -1 : 1;
            const direction = (from, to, fallbackFrom, fallbackTo) => {
                let x = (to.x - from.x) * cr.width, y = (to.y - from.y) * cr.height;
                if (Math.hypot(x, y) < 1e-6) {
                    x = (fallbackTo.x - fallbackFrom.x) * cr.width;
                    y = (fallbackTo.y - fallbackFrom.y) * cr.height;
                }
                const length = Math.hypot(x, y) || 1;
                return {x:x / length, y:y / length};
            };
            const handles = curve.map((a, i) => {
                const prev = curve[i - 1] || (closed ? curve.at(-1) : a);
                const next = curve[i + 1] || (closed ? curve[0] : a);
                const useTangents = a.roundness === undefined;
                const before = direction(useTangents && prev !== a ? a.in : prev, a, prev, a);
                const after = direction(a, useTangents && next !== a ? a.out : next, a, next);
                let dx = winding * (before.y + after.y), dy = -winding * (before.x + after.x);
                if (Math.hypot(dx, dy) < .05) {
                    dx = winding * after.y;
                    dy = -winding * after.x;
                }
                if (!useTangents && a.lockedNormal) {
                    dx = a.lockedNormal.x * cr.width;
                    dy = a.lockedNormal.y * cr.height;
                }
                const length = Math.hypot(dx, dy);
                const ux = length ? dx/length : 0, uy = length ? dy/length : -1;
                const tangent = (Math.hypot((a.in.x-a.x)*cr.width,(a.in.y-a.y)*cr.height) +
                    Math.hypot((a.out.x-a.x)*cr.width,(a.out.y-a.y)*cr.height)) / 2;
                const reach = nodeHandleReach(a, scale, tangent);
                const anchor = anchors[i];
                return {x:anchor.x+ux*reach/cr.width, y:anchor.y+uy*reach/cr.height, ux, uy};
            });
            return {box, handles, guides, anchors};
        };
        const nodeHandleReach = (node, scale, tangent) => 10 * scale +
            (node.roundness === undefined ? Math.min(26 * scale, tangent) : 52 * scale * node.roundness);
        let cloudPreview = null;
        const currentPins = () => state.pinDrag?.points ??
            state.trackingPins?.[state.trackId]?.[state.frameIdx]?.points ?? [];
        const trackHasPins = () => {
            if (currentPins().length) return true;
            const frames = state.trackingPins?.[state.trackId];
            for (const frame in frames) {
                if (frames[frame]?.points?.length) return true;
            }
            return false;
        };
        const isNaturalTransitionFrame = (frameIdx = state.frameIdx) => {
            const {trackId} = state;
            const interval = findTransitionInterval(trackId, frameIdx);
            if (!interval) return false;
            const [left, right] = interval;
            if (state.hiddenTransitions?.[trackId]?.some(([a, b]) => a === left && b === right)) return false;
            const auto = state.autoTracking;
            const regions = auto?.video_id === state.srcKey ? auto?.tracks?.[trackId] : null;
            return !hasTrackedFrameBetween(regions, left, right);
        };
        let activePinHint = null;
        const hidePinHint = () => {
            activePinHint?.element.remove();
            activePinHint = null;
        };
        const drawActiveOverlay = () => {
            if (activePinHint && (activePinHint.trackId !== state.trackId ||
                activePinHint.frameIdx !== state.frameIdx || activePinHint.srcKey !== state.srcKey ||
                !state.image || state.drawing || state.curveDraft || trackHasPins())) hidePinHint();
            if (!state.image) { clearBrushOverlay(); return; }
            const region = state.shapeSelected ? visibleTrackRegions(state.trackId, editFrame())[0] : null;
            const curve = state.curveDraft || region?.curve;
            const rect = state.shapeSelected && !state.curveDraft && region && !region.poly ? region : null;
            const hasBrush = !!curve?.length;
            const hasRect = !!state.drawing;
            const hasTracks = state.mode === "manual";
            if (!hasBrush && !hasRect && !rect && !hasTracks) { clearBrushOverlay(); return; }
            syncBrushOverlaySize();
            const bctx = brushOverlay.getContext("2d");
            // 用 overlay 位图和实际屏幕尺寸的比例映射绘图坐标。
            // 控制点大小限制在屏幕尺寸内，轮廓线按节点缩放绘制。
            const or = brushOverlay.getBoundingClientRect();
            bctx.setTransform(1, 0, 0, 1, 0, 0);
            bctx.clearRect(0, 0, brushOverlay.width, brushOverlay.height);
            if (!or.width || !or.height) return;
            bctx.setTransform(brushOverlay.width / or.width, 0, 0, brushOverlay.height / or.height, 0, 0);
            const cr = canvas.getBoundingClientRect();
            if (!cr.width) return;
            const controlScale = controlScreenScale();
            const lineScale = overlayScreenScale();
            bctx.lineWidth = 1;
            const anchorHalf = 5 * controlScale;
            const handleRadius = 4 * controlScale;
            const cc = state.mode === "manual" ? TRACK_COLORS[(state.trackId - 1) % 8] : "#22c55e";
            const hover = state.controlHover;
            const highlight = "#00ffff";
            bctx.lineJoin = "round";
            bctx.lineCap = "round";
            const videoBounds = new Path2D();
            const videoX = cr.left - or.left, videoY = cr.top - or.top;
            videoBounds.rect(videoX, videoY, cr.width, cr.height);
            const strokeMask = () => {
                bctx.save();
                bctx.clip(videoBounds);
                bctx.stroke();
                // 只补画遮罩内部的视频边框，保留曲线多次出入画面的交点。
                bctx.clip("evenodd");
                bctx.lineWidth *= 2;
                bctx.strokeRect(videoX, videoY, cr.width, cr.height);
                bctx.restore();
            };
            // Keep image pixels separate so zoom never enlarges a rasterized outline.
            if (hasTracks) {
                bctx.save();
                bctx.beginPath();
                bctx.rect(cr.left-or.left, cr.top-or.top, cr.width, cr.height);
                bctx.clip();
                for (const tid of Object.keys(state.manualKeyframes).map(Number)) {
                    if (_solo && tid !== state.trackId) continue;
                    for (const r of visibleTrackRegions(tid, tid === state.trackId ? editFrame() : state.frameIdx)) {
                        if (!state.curveDraft && tid === state.trackId && region?.curve) continue;
                        const pos = p => [cr.left-or.left+p.x*cr.width, cr.top-or.top+p.y*cr.height];
                        bctx.strokeStyle = TRACK_COLORS[(tid-1)%TRACK_COLORS.length];
                        bctx.beginPath();
                        if (r.curve?.length) {
                            const outline = curveOutline(r.curve);
                            bctx.moveTo(...pos(outline[0]));
                            outline.forEach((a,i) => {
                                const b=outline[(i+1)%outline.length];
                                bctx.bezierCurveTo(...pos(a.out),...pos(b.in),...pos(b));
                            });
                            bctx.closePath();
                        } else if (r.poly?.length) {
                            r.poly.forEach(([x,y],i) => i ? bctx.lineTo(...pos({x,y})) : bctx.moveTo(...pos({x,y})));
                            bctx.closePath();
                        } else {
                            const [x,y]=pos({x:r.x1,y:r.y1});
                            bctx.rect(x,y,(r.x2-r.x1)*cr.width,(r.y2-r.y1)*cr.height);
                        }
                        strokeMask();
                    }
                }
                const area = state.trackingAreas?.[state.trackId]?.[state.frameIdx];
                if (area) {
                    bctx.strokeStyle = "#80ffff";
                    bctx.setLineDash([4 * controlScale, 4 * controlScale]);
                    bctx.strokeRect(cr.left - or.left + area.x1 * cr.width,
                        cr.top - or.top + area.y1 * cr.height, (area.x2 - area.x1) * cr.width,
                        (area.y2 - area.y1) * cr.height);
                }
                bctx.restore();
                bctx.setLineDash([]);
            }
            if (hasTracks && (state.curveDrag || state.rectDrag) && !state.curveDraft) {
                const frame = editFrame();
                const pos = ({x, y}) => [videoX + x * cr.width, videoY + y * cr.height];
                bctx.save();
                bctx.clip(videoBounds);
                bctx.lineWidth = controlScale;
                bctx.setLineDash([5 * controlScale, 4 * controlScale]);
                for (const index of [frame - 5, frame + 5]) {
                    if (index < 0 || index >= state.frames.length) continue;
                    const reference = visibleTrackRegions(state.trackId, index)[0];
                    if (!reference) continue;
                    bctx.strokeStyle = index < frame ? "#ff4040" : "#38e66e";
                    bctx.beginPath();
                    if (reference.curve?.length) {
                        const outline = curveOutline(reference.curve, true);
                        bctx.moveTo(...pos(outline[0]));
                        for (let i = 0; i < outline.length; i++) {
                            const a = outline[i], b = outline[(i + 1) % outline.length];
                            bctx.bezierCurveTo(...pos(a.out), ...pos(b.in), ...pos(b));
                        }
                        bctx.closePath();
                    } else if (reference.poly?.length) {
                        const [[x, y], ...rest] = reference.poly;
                        bctx.moveTo(...pos({x, y}));
                        for (const [x, y] of rest) bctx.lineTo(...pos({x, y}));
                        bctx.closePath();
                    } else {
                        bctx.rect(...pos({x: reference.x1, y: reference.y1}),
                            (reference.x2 - reference.x1) * cr.width, (reference.y2 - reference.y1) * cr.height);
                    }
                    bctx.stroke();
                }
                bctx.restore();
            }
            if (hasBrush) {
                const pos = p => [cr.left - or.left + p.x * cr.width, cr.top - or.top + p.y * cr.height];
                bctx.strokeStyle = cc;
                bctx.fillStyle = cc;
                bctx.beginPath();
                let previewCurve = curve;
                const pointer = state.curvePreviewPointer;
                if (state.curveDraft && !state.curveDrag && pointer) {
                    const point = {x:(pointer.clientX-cr.left)/cr.width, y:(pointer.clientY-cr.top)/cr.height};
                    const near = anchor => Math.hypot((anchor.x-point.x)*cr.width, (anchor.y-point.y)*cr.height)
                        < CURVE_CONTROL_HIT_RADIUS * controlScale;
                    if (!near(curve.at(-1)) && !(curve.length >= 3 && near(curve[0]))) {
                        previewCurve = [...curve, {...point, in:point, out:point, roundness:.25}];
                    }
                }
                const closed = !state.curveDraft || previewCurve.length >= 3;
                const outline = curveOutline(previewCurve, closed);
                bctx.moveTo(...pos(outline[0]));
                const count = closed ? outline.length : outline.length - 1;
                for (let i = 0; i < count; i++) {
                    const a = outline[i], b = outline[(i + 1) % outline.length];
                    bctx.bezierCurveTo(...pos(a.out), ...pos(b.in), ...pos(b));
                }
                if (closed) bctx.closePath();
                bctx.save();
                bctx.lineWidth = 2 * controlScale;
                if (closed) strokeMask();
                else bctx.stroke();
                bctx.restore();
                if (showCurveCornerGuides()) {
                    bctx.strokeStyle = "#467aff";
                    bctx.setLineDash([5 * lineScale, 4 * lineScale]);
                    bctx.save();
                    if (closed) {
                        // Show only the portions of the anchor polygon outside the outline.
                        bctx.rect(0, 0, or.width, or.height);
                        bctx.clip("evenodd");
                    }
                    bctx.beginPath();
                    bctx.moveTo(...pos(previewCurve[0]));
                    for (const anchor of previewCurve.slice(1)) bctx.lineTo(...pos(anchor));
                    if (closed) bctx.closePath();
                    bctx.stroke();
                    bctx.restore();
                    bctx.setLineDash([]);
                }
                const {box, handles, guides, anchors} = curveControls(previewCurve, cr, controlScale, closed);
                if (!state.curveDraft) {
                    const [left, top] = pos({x:box.x1, y:box.y1});
                    const [right, bottom] = pos({x:box.x2, y:box.y2});
                    bctx.strokeStyle = "#fff";
                    bctx.setLineDash([3 * lineScale, 3 * lineScale]);
                    bctx.strokeRect(left, top, right-left, bottom-top);
                    bctx.setLineDash([]);
                    bctx.fillStyle = "#fff";
                    const cornerHalf = Math.min(handleRadius, (right - left) / 12, (bottom - top) / 12);
                    for (const x of [left, (left + right)/2, right]) {
                        for (const y of [top, (top + bottom)/2, bottom]) {
                            if (x === (left + right)/2 && y === (top + bottom)/2) continue;
                            bctx.fillRect(x-cornerHalf, y-cornerHalf, 2*cornerHalf, 2*cornerHalf);
                        }
                    }
                }
                curve.forEach((a, i) => {
                    const [hx, hy] = pos(handles[i]);
                    bctx.strokeStyle = "#467aff";
                    const guide = guides[i];
                    if (guide) {
                        bctx.setLineDash([5 * lineScale, 4 * lineScale]);
                        bctx.beginPath();
                        bctx.moveTo(...pos(guide.start));
                        bctx.lineTo(...pos(guide.joint));
                        bctx.lineTo(...pos(guide.end));
                        bctx.stroke();
                        bctx.setLineDash([]);
                    }
                    bctx.beginPath(); bctx.moveTo(...pos(guide?.joint || a)); bctx.lineTo(hx, hy); bctx.stroke();
                    bctx.fillStyle = hover?.kind === "handle" && hover.index === i ? highlight : "#467aff";
                    bctx.beginPath();
                    bctx.arc(hx, hy, handleRadius, 0, 2 * Math.PI);
                    bctx.fill();
                    const [x, y] = pos(anchors[i]);
                    bctx.fillStyle = hover?.kind === "anchor" && hover.index === i ? highlight : "#dbe8ff";
                    bctx.strokeStyle = "#467aff";
                    bctx.fillRect(x - anchorHalf, y - anchorHalf, anchorHalf * 2, anchorHalf * 2);
                    bctx.strokeRect(x - anchorHalf, y - anchorHalf, anchorHalf * 2, anchorHalf * 2);
                });
            }
            if (rect) {
                const side = Math.min(10 * controlScale, Math.abs(rect.x2 - rect.x1) * cr.width / 6,
                                      Math.abs(rect.y2 - rect.y1) * cr.height / 6);
                const half = side / 2;
                bctx.strokeStyle = "#101820"; bctx.fillStyle = "#FFD700";
                for (const [x, y] of [[rect.x1, rect.y1], [rect.x2, rect.y1], [rect.x2, rect.y2], [rect.x1, rect.y2]]) {
                    const keys = hover?.keys;
                    bctx.fillStyle = keys?.length === 2 && rect[keys[0]] === x && rect[keys[1]] === y
                        ? highlight : "#FFD700";
                    const px = cr.left-or.left+x*cr.width, py = cr.top-or.top+y*cr.height;
                    bctx.fillRect(px-half, py-half, side, side);
                    bctx.strokeRect(px-half, py-half, side, side);
                }
                bctx.lineWidth = 1;
            }
            const showPins = hasTracks && !state.curveDraft && !isNaturalTransitionFrame();
            if (showPins && !state.drawing && (activePinHint || (!trackingPinHintShown && !trackHasPins()))) {
                const hintRect = rect || (() => {
                    const r = visibleTrackRegions(state.trackId, state.frameIdx)[0];
                    return (r && !r.poly && !r.curve) ? r : null;
                })();
                if (hintRect) {
                    if (!trackingPinHintShown) {
                        trackingPinHintShown = true;
                        // 提示独立于画布，到时直接移除，全屏静止时也无需等待重绘。
                        const element = document.createElement("span");
                        element.textContent = "Shift+左键增加跟踪点";
                        element.style.cssText = "position:absolute;z-index:3;pointer-events:none;white-space:nowrap;font:14px/1 sans-serif;padding:3px 5px;background:rgba(16,20,25,.84);color:#ffd700;";
                        canvasWrapper.appendChild(element);
                        activePinHint = {element, trackId: state.trackId, frameIdx: state.frameIdx, srcKey: state.srcKey};
                        setTimeout(hidePinHint, 4000);
                    }
                    const {element} = activePinHint;
                    const right = (cr.left - or.left + hintRect.x2 * cr.width) * brushOverlay.clientWidth / or.width;
                    const top = (cr.top - or.top + hintRect.y1 * cr.height) * brushOverlay.clientHeight / or.height;
                    element.style.left = `${Math.max(2, right - element.offsetWidth)}px`;
                    element.style.top = `${Math.max(2, top - element.offsetHeight - 3)}px`;
                } else {
                    hidePinHint();
                }
            }
            if (hasRect) {
                // 仅裁剪预览，保留画外坐标用于插值。
                const iw = canvas.width || 1, ih = canvas.height || 1;
                const rx1 = Math.min(state.drawing.x1, state.drawing.x2) / iw;
                const ry1 = Math.min(state.drawing.y1, state.drawing.y2) / ih;
                const rx2 = Math.max(state.drawing.x1, state.drawing.x2) / iw;
                const ry2 = Math.max(state.drawing.y1, state.drawing.y2) / ih;
                bctx.strokeStyle = cc;
                bctx.setLineDash([]);
                bctx.beginPath();
                bctx.rect(cr.left - or.left + rx1 * cr.width, cr.top - or.top + ry1 * cr.height,
                    (rx2 - rx1) * cr.width, (ry2 - ry1) * cr.height);
                strokeMask();
                bctx.setLineDash([]);
            }
            if (showPins) {
                const pinScale = canvas.clientWidth ? cr.width / canvas.clientWidth : lineScale;
                if (cloudPreview && cloudPreview.generation === previewGeneration &&
                    cloudPreview.trackId === state.trackId && cloudPreview.snapshot === dataWidget.value) {
                    bctx.fillStyle = "#55d8ff";
                    const radius = 1.6 * pinScale;
                    for (const [x, y] of cloudPreview.frames.get(state.frameIdx) ?? []) {
                        bctx.fillRect(cr.left - or.left + x * cr.width - radius,
                            cr.top - or.top + y * cr.height - radius, radius * 2, radius * 2);
                    }
                }
                const arm = 7.5 * pinScale;
                const thickness = 1.5 * pinScale;
                for (const [x, y, quality] of currentPins()) {
                    bctx.fillStyle = quality === 0 ? "#ff5252" : "#41ef86";
                    const px = cr.left - or.left + x * cr.width, py = cr.top - or.top + y * cr.height;
                    bctx.fillRect(px - arm, py - thickness / 2, arm * 2, thickness);
                    bctx.fillRect(px - thickness / 2, py - arm, thickness, arm * 2);
                }
            }
        };

        // 开关关闭时的提示遮罩（视窗始终可见，仅禁用框选）
        const overlay = document.createElement("div");
        overlay.style.cssText = "position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; background: rgba(120,40,120,0.6); color: #fff; font-size: 14px; z-index: 5; pointer-events: none; text-align: center; gap: 6px;";
        overlay.innerHTML = '';
        overlay.style.display = "none";
        canvasWrapper.appendChild(overlay);

        // ---- 加载进度条：点击「加载视频」后显示，实时反映后端检测进度 ----
        const progEl = document.createElement("div");
        progEl.style.cssText = "position:absolute;left:0;top:0;right:0;height:18px;background:rgba(0,0,0,0.6);display:none;align-items:center;overflow:hidden;z-index:6;pointer-events:none;box-sizing:border-box;border-bottom:1px solid #333;";
        const progFill = document.createElement("div");
        progFill.style.cssText = "position:absolute;left:0;top:0;bottom:0;width:0%;background:linear-gradient(90deg,#e8c547,#ffd700);transition:width .15s linear;";
        const progText = document.createElement("span");
        progText.style.cssText = "position:absolute;left:0;right:0;text-align:center;color:#fff;font-size:11px;line-height:18px;";
        progText.textContent = "加载中…";
        progEl.appendChild(progFill);
        progEl.appendChild(progText);
        canvasWrapper.appendChild(progEl);

        let runActive = false;
        let runProgTimer = null;
        const updateProg = (v, m) => {
            if (!runActive) return;
            let pct = 0;
            if (m > 0) pct = Math.max(0, Math.min(1, v / m));
            progFill.style.width = (pct * 100) + "%";
            progText.textContent = (m > 0) ? Math.round(pct * 100) + "%" : "加载中…";
        };
        const startProgress = () => {
            runActive = true;
            progFill.style.width = "0%";
            progText.textContent = "加载中…";
            progEl.style.display = "flex";
            clearTimeout(runProgTimer);
            runProgTimer = setTimeout(hideProgress, 120000);   // 兜底防卡住
            const g = (window.__xzgWmProgG = window.__xzgWmProgG || { list: [], bound: false });
            const bind = () => {
                if (g.bound || !window.api) return;
                g.bound = true;
                try {
                    window.api.addEventListener("progress", (e) => {
                        const d = (e && e.detail) || {};
                        const v = (typeof d.value === "number") ? d.value : 0;
                        const m = (typeof d.max === "number") ? d.max : 0;
                        (g.list || []).slice().forEach(t => { try { t(v, m); } catch (_) {} });
                    });
                } catch (_) {}
            };
            if (!g.list.includes(updateProg)) g.list.push(updateProg);
            bind();
        };
        function hideProgress() {
            runActive = false;
            clearTimeout(runProgTimer);
            progEl.style.display = "none";
            const g = window.__xzgWmProgG;
            if (g && g.list) { const i = g.list.indexOf(updateProg); if (i >= 0) g.list.splice(i, 1); }
        }

        // ---- DOM widget 注册（缩小画布时视窗不消失）----
        const widget = node.addDOMWidget("wmdet", "watermark_detect", container, { hideOnZoom: false });
        node.wmdetWidget = widget;

        // ---- 高度治理（方向1：高度单一来源 = 前端布局，根治节点下方死区）----
        // 死区根因链（已核实前端 1.51.9 源码）：
        //   1) 旧 widget.computeSize 返回 [width,-1] → _arrangeWidgets 的 computeSize
        //      分支优先，computedHeight = -1+4 = 3px，computeLayoutSize(minHeight:220)
        //      分支被短路成死代码 → 前端 DomWidgets 给 wrapper 的高度≈0；
        //   2) 容器真实高度由 syncH 手写（node高-widget.y-16，画布逻辑像素），
        //      而定位由前端按缩放换算 —— 高度不随缩放、位置随缩放，缩小画布(ds<1)时
        //      容器底边越过节点绘制底边 d·(1-ds)-16px，形成溢出条带；
        //   3) 溢出条带被 canvasWrapper(flex:1, pointer-events:auto) 填满 → 滚轮/拖画布失效。
        // 新方案：删除 computeSize 占位，让 _arrangeWidgets 走 computeLayoutSize 弹性
        // 分支（minHeight 保底 + 吸收节点剩余空间）；前端 DomWidget 组件会为
        // widget.element 挂 h-full/w-full 并按布局结果统一定位/定尺寸 —— 高度单一来源。
        // pointer-events 治理维持不变：容器 eventless，仅交互子区域恢复 auto。
        const _enablePTE = (el) => { if (el) el.style.pointerEvents = "auto"; };
        if (container) container.style.pointerEvents = "none";
        _enablePTE(toolbar);   // 执行按钮/框选/手绘/轨道 1-8/关/垃圾桶
        _enablePTE(trackBar);  // 手工跟踪轨道按钮
        _enablePTE(tracker);   // 帧号 + 播放条拖动区(hitzone)
        _enablePTE(canvasWrapper); // 画布框选/涂抹、overlay 与进度条自身已显式 none
        // 宽度防溢出（同点编辑器）：始终跟随节点实际宽度
        const _xzgNode = node;
        Object.defineProperty(widget, 'width', {
            configurable: true,
            get() { return _xzgNode?.size?.[0] || 0; },
            set(_) { /* 忽略外部写入 */ },
        });
        // 注意：不再设置 widget.computeSize（旧返回 [width,-1]）——
        // 高度由 computeLayoutSize + 前端布局接管（见下方尺寸管理段）。

        // 隐藏 regions_data 输入框
        dataWidget.computeSize = () => [0, 0];
        dataWidget.hidden = true;
        setTimeout(() => { if (dataWidget.element || dataWidget.inputEl) (dataWidget.element || dataWidget.inputEl).style.display = 'none'; }, 50);

        // ---- 状态 ----
        const state = {
            image: null,            // 当前显示帧
            mode: 'off',            // 初始化即固定 'manual'（off/filter 仅存于历史防御分支）
            manualKeyframes: {},
            // 允许遮罩为空时的留空区间：{tid: [[起帧, 止帧]]}（显示帧号，含两端）
            // 关键帧之间存在但被右键清空的帧，前端不插值、后端也不生成遮罩
            emptyRanges: {},
            hiddenTransitions: {},
            globalEdit: false,
            autoTracking: {tracks: {}},
            fillEdges: true,
            trackId: 1,
            sampleIdx: [],
            frames: [],             // 预加载的采样帧 Image 数组
            frameIdx: 0,
            detectRegions: [],      // 检测区（归一化 0~1 {x1,y1,x2,y2}）
            excludeRegions: [],     // 排除区（归一化 0~1 {x1,y1,x2,y2}）
            // (mode 已在上方定义)         // 'detect' | 'exclude'
            drawing: null,          // 正在画的框（图像坐标）
            shapeSelected: true, curveDraft: null, curveDrag: null, rectDrag: null,
            tool: 'rect',           // 'rect' 框选 | 'brush' 贝塞尔曲线
            // 播放条时间轴缩放：viewSpan=0 表示全帧显示（默认，且刷新浏览器即回到全帧）；
            // >0 时只显示 [viewStart, viewStart+viewSpan-1] 这段帧，长视频才看得到逐帧刻度
            viewSpan: 0,
            viewStart: 0,
        };

        // ---- 播放条时间轴缩放（窗口显示） ----
        // 不写进 regions 数据、不做持久化：每次刷新浏览器都回到全帧显示，避免用户不会还原。
        const MIN_VIEW_SPAN = 10;
        const timelineWindow = () => {
            const nf = (state.frames || []).length;
            if (!nf) return {start: 0, end: 0, count: 0};
            if (!state.viewSpan || state.viewSpan >= nf) {
                state.viewSpan = 0;
                state.viewStart = 0;
                return {start: 0, end: nf - 1, count: nf};
            }
            const count = Math.max(2, Math.min(nf, Math.round(state.viewSpan)));
            const start = Math.max(0, Math.min(nf - count, Math.round(state.viewStart || 0)));
            state.viewSpan = count;
            state.viewStart = start;
            return {start, end: start + count - 1, count};
        };
        // 播放头所在帧必须落在窗口内：跳到窗口外的帧时窗口自动平移，播放头不会丢
        const ensureFrameInWindow = (frame) => {
            const nf = (state.frames || []).length;
            if (!nf || !state.viewSpan) return;
            const {start, count} = timelineWindow();
            if (frame >= start && frame <= start + count - 1) return;
            state.viewStart = Math.max(0, Math.min(nf - count, frame < start ? frame : frame - count + 1));
        };
        // 滑块 min/max 跟着窗口走；改 min/max 后浏览器可能夹住 value，这里统一回写当前帧
        const syncTimelineRange = () => {
            const {start, end} = timelineWindow();
            if (slider.min !== String(start)) slider.min = String(start);
            if (slider.max !== String(end)) slider.max = String(end);
            if (parseInt(slider.value) !== state.frameIdx) slider.value = String(state.frameIdx);
        };
        // span=0 恢复全帧；否则以播放头为中心展开窗口
        const zoomTimeline = (span) => {
            const nf = (state.frames || []).length;
            if (!nf) return;
            if (!span || span >= nf) {
                state.viewSpan = 0;
                state.viewStart = 0;
            } else {
                const count = Math.max(MIN_VIEW_SPAN, Math.min(nf, Math.round(span)));
                state.viewSpan = count;
                state.viewStart = Math.max(0, Math.min(nf - count, state.frameIdx - Math.floor(count / 2)));
            }
            syncTimelineRange();
            drawKfBar();
        };

        // ---- 图像 contain 居中布局 ----
        const TRACK_COLORS = ['#e6534a','#43b860','#dfb92b','#398ce0','#b78c59','#32a8b9','#ad62d4','#a9a9a9'];
        const calcLayout = () => {
            // 画布内部像素固定为图像分辨率（见 syncSize：state.image 加载后一次性设置），
            // 画面与检测框都按此坐标绘制；canvas 的 CSS 尺寸由 _updateSurfaceCss 在 30px 留边内
            // 以 contain 方式精确设定，浏览器等比显示。
            const iw = canvas.width || 1, ih = canvas.height || 1;
            return { dispW: iw, dispH: ih, imgW: iw, imgH: ih, left: 0, top: 0, dw: iw, dh: ih, scale: 1 };
        };

        // contain 适配 + 严格等比：canvas 在「去掉 30px 黑边后」的可视区域内，
        // 取容器宽/高 ÷ 图像宽/高的较小缩放系数，直接写 inline 宽高，由 flex 居中的宿主
        // 自动居中。画面始终完整可见、任意节点宽高组合都不变形也不被裁切，比例始终不变。
        const PAD = 30; // 视频与节点框之间的黑色留边（与 wrapper 的 padding:30px 保持一致）
        const _updateSurfaceCss = () => {
            const av = (canvasWrapper.clientWidth || 0) - 2 * PAD;
            const ah = (canvasWrapper.clientHeight || 0) - 2 * PAD;
            if (av < 1 || ah < 1) return;
            const iw = canvas.width || 1, ih = canvas.height || 1;
            const s = Math.min(av / iw, ah / ih);
            const wPx = Math.max(1, Math.round(iw * s)) + "px";
            const hPx = Math.max(1, Math.round(ih * s)) + "px";
            if (canvas.style.width !== wPx) canvas.style.width = wPx;
            if (canvas.style.height !== hPx) canvas.style.height = hPx;
        };
        const syncSize = () => {
            // canvas 内部像素固定为图像分辨率：state.image 加载后一次性设置，之后不再随容器变化，
            // 从根上避免「画布像素=y 随节点高度→ 画面缩放/跳变」。
            const iw = state.image ? (state.image.width || 0) : 0;
            const ih = state.image ? (state.image.height || 0) : 0;
            if (iw > 0 && ih > 0 && (canvas.width !== iw || canvas.height !== ih)) {
                canvas.width = iw; canvas.height = ih; redraw();
            }
            _updateSurfaceCss();
            // 播放条横条/竖杠每次同步都刷新：首次布局（宽为 0）时绘制会跳过，
            // 布局完成后若不触发尺寸变化就永远不会补画，故无条件执行
            drawKfBar();
        };

        // 屏幕坐标 → 图像坐标（含 ComfyUI 画布缩放归一化，与点编辑器一致）
        const toImg = (e) => {
            const rect = canvas.getBoundingClientRect();
            const L = calcLayout();
            const kx = rect.width > 0 ? L.dispW / rect.width : 1;
            const ky = rect.height > 0 ? L.dispH / rect.height : 1;
            const cssX = (e.clientX - rect.left) * kx;
            const cssY = (e.clientY - rect.top) * ky;
            return { x: (cssX - L.left) / L.scale, y: (cssY - L.top) / L.scale };
        };

        // ---- 绘制 ----
        // 手绘轨迹按弧长均匀重采样为 n 点（闭合轮廓，顶点数固定便于插值）
        const resamplePoly = (pts, n) => {
            if (!pts || !pts.length) return [];
            if (pts.length === 1) { const p = pts[0]; return Array(n).fill([p.x, p.y]); }
            const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
            const seg = []; let total = 0;
            for (let i = 1; i < pts.length; i++) { const d = dist(pts[i-1], pts[i]); seg.push(d); total += d; }
            if (total < 1e-9) { const p = pts[0]; return Array(n).fill([p.x, p.y]); }
            const out = []; let acc = 0, si = 0;
            for (let i = 0; i < n; i++) {
                const target = (i / n) * total;
                while (si < seg.length - 1 && acc + seg[si] < target) { acc += seg[si]; si++; }
                const tt = Math.max(0, Math.min(1, (target - acc) / (seg[si] || 1)));
                const a = pts[si], b = pts[si + 1];
                out.push([a.x + (b.x - a.x) * tt, a.y + (b.y - a.y) * tt]);
            }
            return out;
        };
        const resizeImportedCurves = count => {
            if (trackingRequest || state.curveDrag || state.rectDrag || state.drawing) return;
            const auto = state.autoTracking;
            if (state.srcKey && auto.video_id !== state.srcKey) return;
            const close = outline => [...outline, outline[0]];
            let changed = false;
            for (const track of Object.keys(auto.external_tracks || {})) {
                for (const region of Object.values(auto.tracks[track] || {})) {
                    if (!region.curve?.length || region.curve.length === count) continue;
                    const source = region.import_anchors ?? region.curve.map(({x, y}) => [x, y]);
                    let points = source.map(([x, y]) => ({x, y}));
                    if (points.length > count) {
                        points = resamplePoly(close(points), count).map(([x, y]) => ({x, y}));
                    }
                    while (points.length < count) {
                        let longest = -1, edge = 0;
                        points.forEach((point, i) => {
                            const next = points[(i + 1) % points.length];
                            const length = (next.x - point.x) ** 2 + (next.y - point.y) ** 2;
                            if (length > longest) { longest = length; edge = i; }
                        });
                        const a = points[edge], b = points[(edge + 1) % points.length];
                        points.splice(edge + 1, 0, {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2});
                    }
                    region.import_anchors = source;
                    region.curve = points.map(point => ({...point, auto:false}));
                    region.curve.forEach((_, i) => smoothImportedAnchor(region.curve, i));
                    region.poly = curvePoly(region.curve);
                    changed = true;
                }
            }
            if (changed) {
                writeData();
                redraw();
            }
        };
        // Automatic smooth tangents: short edges limit handles to avoid large overshoots.
        // Explicitly adjusted handles remain manual when neighbouring anchors change.
        const smoothCurve = (curve, closed) => {
            if (curve.length < 2) return;
            curve.forEach((a, i) => {
                if (!a.auto) return;
                const prev = curve[i > 0 ? i-1 : closed ? curve.length-1 : 0];
                const next = curve[i+1 < curve.length ? i+1 : closed ? 0 : i];
                const dx = next.x-prev.x, dy = next.y-prev.y;
                const length = Math.hypot(dx,dy);
                const before = Math.hypot(a.x-prev.x,a.y-prev.y)/3;
                const after = Math.hypot(next.x-a.x,next.y-a.y)/3;
                const ux = length > 1e-9 ? dx/length : 0;
                const uy = length > 1e-9 ? dy/length : 0;
                a.in = {x:a.x-ux*before, y:a.y-uy*before};
                a.out = {x:a.x+ux*after, y:a.y+uy*after};
            });
        };
        const isCurveCorner = a => Math.hypot(a.in.x-a.x,a.in.y-a.y)<1e-9 && Math.hypot(a.out.x-a.x,a.out.y-a.y)<1e-9;
        const toggleCurveCorner = (curve, i, closed) => {
            const a=curve[i];
            if (a.roundness !== undefined) {
                a.roundness = a.roundness ? 0 : .25;
                return;
            }
            if (isCurveCorner(a)) {
                if (a.smoothHandles) {
                    const h=a.smoothHandles;
                    a.in={x:a.x+h.in.x,y:a.y+h.in.y};
                    a.out={x:a.x+h.out.x,y:a.y+h.out.y};
                    a.auto=h.auto;
                    delete a.smoothHandles;
                } else a.auto=true;
                smoothCurve(curve,closed);
            } else {
                a.smoothHandles={in:{x:a.in.x-a.x,y:a.in.y-a.y},out:{x:a.out.x-a.x,y:a.out.y-a.y},auto:a.auto};
                a.in={x:a.x,y:a.y}; a.out={x:a.x,y:a.y}; a.auto=false;
            }
        };
        const cubicPoint = (a, b, t) => {
            const u = 1-t;
            const value = k => u*u*u*a[k]+3*u*u*t*a.out[k]+3*u*t*t*b.in[k]+t*t*t*b[k];
            return {x:value('x'), y:value('y')};
        };
        // 命中范围以节点布局像素为基准，与可见手柄一起随画布缩放。
        const CONTROL_HIT_RADIUS = 15;
        const CURVE_CONTROL_HIT_RADIUS = 10;
        const OUTLINE_HIT_RADIUS = 8;
        const hitCurveSegment = (curve, p, width, height, closed) => {
            const outline = curveOutline(curve, closed);
            let best = null;
            const distance = q => ((q.x-p.x)*width)**2+((q.y-p.y)*height)**2;
            for (let i=0; i<(closed ? outline.length : outline.length-1); i++) {
                if (outline !== curve && i % 2 === 0) continue;
                const a=outline[i], b=outline[(i+1)%outline.length];
                // Search each small interval, including curves with multiple local minima.
                for (let j=0; j<64; j++) {
                    let lo=j/64, hi=(j+1)/64;
                    for (let k=0; k<12; k++) {
                        const l=lo+(hi-lo)/3, r=hi-(hi-lo)/3;
                        if (distance(cubicPoint(a,b,l)) < distance(cubicPoint(a,b,r))) hi=r; else lo=l;
                    }
                    const t=(lo+hi)/2, d=distance(cubicPoint(a,b,t));
                    if (d<(OUTLINE_HIT_RADIUS * controlScreenScale())**2 && (!best || d<best.d)) {
                        best={i:outline === curve ? i : Math.floor(i/2),t,d,point:cubicPoint(a,b,t)};
                    }
                }
            }
            return best;
        };
        const insideCurve = (curve, p) => {
            const pts=curvePoly(curve);
            let inside=false;
            for (let i=0,j=pts.length-1;i<pts.length;j=i++) {
                const [x,y]=pts[i], [u,v]=pts[j];
                if ((y>p.y)!==(v>p.y) && p.x<(u-x)*(p.y-y)/(v-y)+x) inside=!inside;
            }
            return inside;
        };
        const hitEditableRegion = (r, p, cr) => {
            // Rectangles can be activated anywhere inside; curves retain outline selection.
            if (r.curve) return insideCurve(r.curve,p) || !!hitCurveSegment(r.curve,p,cr.width,cr.height,true);
            if (!r.poly && p.x>=r.x1 && p.x<=r.x2 && p.y>=r.y1 && p.y<=r.y2) return true;
            const vertices=r.poly || [[r.x1,r.y1],[r.x2,r.y1],[r.x2,r.y2],[r.x1,r.y2]];
            const px=p.x*cr.width, py=p.y*cr.height;
            return vertices.some((v,i) => {
                const w=vertices[(i+1)%vertices.length];
                const ax=v[0]*cr.width, ay=v[1]*cr.height;
                const dx=(w[0]-v[0])*cr.width, dy=(w[1]-v[1])*cr.height;
                const length=dx*dx+dy*dy;
                const t=length ? Math.max(0,Math.min(1,((px-ax)*dx+(py-ay)*dy)/length)) : 0;
                return Math.hypot(px-ax-t*dx,py-ay-t*dy)<OUTLINE_HIT_RADIUS * controlScreenScale();
            });
        };
        const splitCurveSegment = (curve, i, t) => {
            const a=curve[i], b=curve[(i+1)%curve.length];
            const lerp=(p,q)=>({x:p.x+(q.x-p.x)*t,y:p.y+(q.y-p.y)*t});
            const p=lerp(a,a.out), q=lerp(a.out,b.in), r=lerp(b.in,b);
            const u=lerp(p,q), v=lerp(q,r), point=lerp(u,v);
            a.out=p; b.in=r; a.auto=false; b.auto=false;
            curve.splice(i+1,0,{...point,in:u,out:v,auto:false});
            return i+1;
        };
        // Keep editable cubic anchors alongside the polygon consumed by the mask backend.
        const curvePoly = (curve) => {
            curve = curveOutline(curve);
            const pts = [];
            curve.forEach((a, i) => {
                const b = curve[(i + 1) % curve.length];
                for (let j = 0; j < 32; j++) {
                    const t = j / 32, u = 1 - t;
                    const value = k => u*u*u*a[k] + 3*u*u*t*a.out[k] + 3*u*t*t*b.in[k] + t*t*t*b[k];
                    pts.push({x: value('x'), y: value('y')});
                }
            });
            pts.push({...pts[0]});
            return resamplePoly(pts, 96);
        };
        const importedAnchorTangent = (curve, i, bisect = false) => {
            const a = curve[i], prev = curve[(i + curve.length - 1) % curve.length], next = curve[(i + 1) % curve.length];
            const ix = a.x - prev.x, iy = a.y - prev.y;
            const ox = next.x - a.x, oy = next.y - a.y;
            const before = Math.hypot(ix, iy), after = Math.hypot(ox, oy);
            let x = ix + ox, y = iy + oy;
            if (bisect || x * ix + y * iy < 0 || x * ox + y * oy < 0) {
                x = ix / (before || 1) + ox / (after || 1);
                y = iy / (before || 1) + oy / (after || 1);
            }
            const length = Math.hypot(x, y) || 1;
            return {x:x / length, y:y / length, before, after};
        };
        const smoothImportedAnchor = (curve, i) => {
            const a = curve[i], {x, y, before, after} = importedAnchorTangent(curve, i);
            a.in = {x:a.x - x * before / 3, y:a.y - y * before / 3};
            a.out = {x:a.x + x * after / 3, y:a.y + y * after / 3};
        };
        const upgradeImportedCurve = (region, dimensions) => {
            const curve = region?.curve;
            if (!Array.isArray(curve) || curve.length < 3) return false;
            let changed = false;
            curve.forEach((a, i) => {
                if (!a.in || !a.out || a.roundness !== undefined || isCurveCorner(a)) return;
                const prev = curve[(i + curve.length - 1) % curve.length], next = curve[(i + 1) % curve.length];
                const legacyHandle = (handle, neighbor) =>
                    Math.hypot(3 * (handle.x - a.x) - (neighbor.x - a.x),
                               3 * (handle.y - a.y) - (neighbor.y - a.y)) < 1e-8;
                const cross = (prev.x - a.x) * (next.y - a.y) - (prev.y - a.y) * (next.x - a.x);
                const legacy = Math.abs(cross) >= 1e-12 && legacyHandle(a.in, prev) && legacyHandle(a.out, next);
                const {x, y, before, after} = importedAnchorTangent(curve, i, true);
                const reach = Math.min(before, after) / 3;
                const matches = (inLength, outLength) =>
                    Math.hypot(a.in.x - a.x + x * inLength, a.in.y - a.y + y * inLength) < 1e-8 &&
                    Math.hypot(a.out.x - a.x - x * outLength, a.out.y - a.y - y * outLength) < 1e-8;
                if (!legacy && !matches(reach, reach) && !matches(before / 3, after / 3)) return;
                const target = importedAnchorTangent(curve, i);
                if (matches(before / 3, after / 3) && Math.hypot(target.x - x, target.y - y) < 1e-8) return;
                smoothImportedAnchor(curve, i);
                changed = true;
            });
            if (dimensions) {
                changed = limitImportedCurveHandles(curve, dimensions.width, dimensions.height) || changed;
            }
            if (changed) region.poly = curvePoly(curve);
            return changed;
        };
        const limitImportedCurveHandles = (curve, width, height) => {
            if (width <= 0 || height <= 0) return false;
            let changed = false;
            for (let i = 0; i < curve.length; i++) {
                const a = curve[i];
                if (isCurveCorner(a)) continue;
                const prev = curve[(i + curve.length - 1) % curve.length], next = curve[(i + 1) % curve.length];
                const forward = (handle, neighbor) =>
                    (handle.x - a.x) * (neighbor.x - a.x) * width ** 2 +
                    (handle.y - a.y) * (neighbor.y - a.y) * height ** 2;
                if (forward(a.in, prev) < 0 || forward(a.out, next) < 0) {
                    smoothImportedAnchor(curve, i);
                    changed = true;
                }
            }
            for (let i = 0; i < curve.length; i++) {
                const a = curve[i], b = curve[(i + 1) % curve.length];
                const dx = (b.x - a.x) * width, dy = (b.y - a.y) * height;
                const lengthSquared = dx * dx + dy * dy;
                if (!lengthSquared) {
                    changed ||= a.out.x !== a.x || a.out.y !== a.y || b.in.x !== b.x || b.in.y !== b.y;
                    a.out = {x:a.x, y:a.y};
                    b.in = {x:b.x, y:b.y};
                    continue;
                }
                const limit = (anchor, handle, sign) => {
                    const x = (handle.x - anchor.x) * width, y = (handle.y - anchor.y) * height;
                    const along = sign * (x * dx + y * dy) / lengthSquared;
                    const across = (dx * y - dy * x) / lengthSquared;
                    const scale = along <= 0 ? 0 : Math.min(1, 1 / (3 * along), .2 / Math.max(Math.abs(across), .2));
                    if (scale >= 1 || (!x && !y)) return;
                    handle.x = anchor.x + x * scale / width;
                    handle.y = anchor.y + y * scale / height;
                    changed = true;
                };
                limit(a, a.out, 1);
                limit(b, b.in, -1);
            }
            return changed;
        };
        const clearGlobalEditPreview = () => {
            const preview = state.globalEditPreview;
            if (preview) delete preview.keys[preview.frame];
            state.globalEditPreview = null;
        };
        const globalTrackRegions = () => {
            const tid = state.trackId;
            const auto = state.autoTracking;
            return new Set([
                ...Object.values(state.manualKeyframes[tid] || {}).flat(),
                ...Object.values(auto?.video_id === state.srcKey ? auto?.tracks?.[tid] || {} : {}),
            ]);
        };
        const applyGlobalCurveEdit = (curve, original, drag) => {
            for (const region of globalTrackRegions()) {
                if (!region?.curve || region.curve === curve) continue;
                const target = region.curve;
                if (drag.kind === "bounds") {
                    const box = curveControls(target, canvas.getBoundingClientRect(), controlScreenScale()).box;
                    for (const [key, ratio] of Object.entries(drag.ratios || {})) {
                        const axis = key[0];
                        const pivot = box[axis + (key[1] === "1" ? "2" : "1")];
                        for (const node of target) {
                            for (const point of [node, node.in, node.out]) point[axis] = pivot + (point[axis] - pivot) * ratio;
                        }
                    }
                } else if (drag.kind === "whole") {
                    const dx = curve[0].x - original[0].x, dy = curve[0].y - original[0].y;
                    for (const node of target) {
                        for (const point of [node, node.in, node.out]) { point.x += dx; point.y += dy; }
                    }
                } else {
                    if (target.length !== original.length) continue;
                    const base = original.map(node => [node.x, node.y]);
                    const points = target.map(node => [node.x, node.y]);
                    const reversed = polySignedArea(base) * polySignedArea(points) < 0;
                    const aligned = alignPoly(points, base);
                    original.forEach((node, i) => {
                        const edited = curve[i];
                        const index = points.findIndex(([x, y]) => x === aligned[i][0] && y === aligned[i][1]);
                        const dest = target[index];
                        for (const side of ["anchor", "in", "out"]) {
                            const point = side === "anchor" ? dest : dest[reversed ? (side === "in" ? "out" : "in") : side];
                            const before = side === "anchor" ? node : node[side];
                            const after = side === "anchor" ? edited : edited[side];
                            point.x += after.x - before.x;
                            point.y += after.y - before.y;
                        }
                        if (edited.roundness !== node.roundness) {
                            dest.roundness = Math.max(0, Math.min(.5,
                                (dest.roundness ?? .25) + (edited.roundness ?? .25) - (node.roundness ?? .25)));
                        }
                    });
                }
                region.poly = curvePoly(target);
            }
        };
        const correctionSpan = (keys, start, direction, matches) => {
            for (let frame = start + direction; frame >= 0 && frame < state.frames.length; frame += direction) {
                const key = keys?.[frame]?.[0];
                if (key) return matches(key) ? Math.abs(frame - start) : 12;
            }
            return 12;
        };
        const saveCurve = (curve, original, drag) => {
            if (state.globalEdit && drag) {
                clearGlobalEditPreview();
                if (original && JSON.stringify(curve) !== JSON.stringify(original)) {
                    applyGlobalCurveEdit(curve, original, drag);
                    writeData();
                }
                refreshTrackBtns();
                return;
            }
            const tid = state.trackId;
            const auto = state.autoTracking;
            const frames = auto?.video_id === state.srcKey ? auto?.tracks?.[tid] : null;
            if (original?.length === curve.length && frames && !auto.external_tracks?.[tid]) {
                const start = state.frameIdx;
                for (const direction of [-1, 1]) {
                    const span = correctionSpan(state.manualKeyframes[tid], start, direction,
                        region => region.curve?.length === curve.length);
                    for (let distance = 1; distance < span; distance++) {
                        const frame = start + direction * distance;
                        if (frame < 0 || frame >= state.frames.length || state.manualKeyframes[tid]?.[frame]?.length) break;
                        const region = frames[state.sampleIdx?.[frame] ?? frame];
                        if (region?.curve?.length !== curve.length) break;
                        const weight = 1 - distance / span;
                        region.curve.forEach((node, i) => {
                            const offset = (point, edited, base) => {
                                point.x += (edited.x - base.x) * weight;
                                point.y += (edited.y - base.y) * weight;
                            };
                            offset(node, curve[i], original[i]);
                            offset(node.in, curve[i].in, original[i].in);
                            offset(node.out, curve[i].out, original[i].out);
                            if (curve[i].roundness !== undefined && node.roundness !== undefined) {
                                node.roundness = Math.max(0, Math.min(.5,
                                    node.roundness + (curve[i].roundness - (original[i].roundness ?? .25)) * weight));
                            }
                        });
                        region.poly = curvePoly(region.curve);
                        region.manual_transition = true;
                    }
                }
            }
            state.manualKeyframes[tid] ||= {};
            state.manualKeyframes[tid][editFrame()] = [{curve, poly: curvePoly(curve)}];
            writeData(); refreshTrackBtns();
        };
        const cancelCurve = () => {
            if (state.curveDrag && !state.curveDraft) saveCurve(state.curveDrag.curve, state.curveDrag.original, state.curveDrag);
            if (state.globalEditPreview) clearGlobalEditPreview();
            finishRectDrag();
            state.curveDraft = null; state.curveDrag = null; redraw();
        };
        window.addEventListener('keydown', e => {
            if (!_panelHover || e.key !== 'Escape') return;
            e.preventDefault(); e.stopPropagation(); cancelCurve();
        });
        // Delete / Backspace：删除播放头所在帧的关键帧（鼠标停在关键帧三角上点一下即为选中）。
        // 用 capture 抢在 ComfyUI 的节点删除之前，只在本帧确实有关键帧时才拦截，其余情况不干预。
        window.addEventListener('keydown', e => {
            if (e.key !== 'Delete' && e.key !== 'Backspace') return;
            if (e.repeat || !_panelHover) return;
            const el = e.target;
            if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
            if (trackingRequest || !state.frames.length) return;
            if (state.curveDraft || state.rectDrag || state.curveDrag) return;
            const frame = state.frameIdx, tid = state.trackId;
            const km = state.manualKeyframes[tid];
            if (!km || !km[frame]?.length) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            if (!removeManualKeyframe(tid, frame)) return;
            writeData();
            refreshTrackBtns();
            redraw();
        }, true);
        // 多边形有向面积（符号判定绕向；归一化坐标与像素坐标绕向一致）
        const polySignedArea = (pts) => {
            let s = 0;
            for (let i = 0; i < pts.length; i++) {
                const a = pts[i], b = pts[(i + 1) % pts.length];
                s += a[0] * b[1] - b[0] * a[1];
            }
            return s / 2;
        };
        // 多边形插值对齐：绕向统一（反则反转）+ 起点对齐（旋转到距前帧首点最近）——
        // 两帧关键帧绘制方向/起笔位置不同时，中间帧不再翻转折叠，只做形状渐变
        const alignPoly = (pb, pa) => {
            let pts = pb.map(p => [p[0], p[1]]);
            if (polySignedArea(pts) * polySignedArea(pa) < 0) pts.reverse();
            const center = points => points.reduce(([x, y], p) => [x + p[0] / points.length, y + p[1] / points.length], [0, 0]);
            const [ax, ay] = center(pa), [bx, by] = center(pts);
            let bi = 0, bd = Infinity;
            for (let i = 0; i < pts.length; i++) {
                const d = pa.reduce((sum, [x, y], j) => {
                    const [u, v] = pts[(i + j) % pts.length];
                    return sum + ((u - bx) - (x - ax)) ** 2 + ((v - by) - (y - ay)) ** 2;
                }, 0);
                if (d < bd) { bd = d; bi = i; }
            }
            return pts.slice(bi).concat(pts.slice(0, bi));
        };
        // Match the backend's monotone interpolation of rectangle centers and sizes.
        const interpolateRectangle = (kfs, keys, index, t) => {
            const a = keys[index - 1], b = keys[index], span = b - a;
            const box = frame => {
                const r = kfs[frame]?.[0];
                if (!r || r.poly || r.curve) return null;
                return [(r.x1 + r.x2) / 2, (r.y1 + r.y2) / 2, r.x2 - r.x1, r.y2 - r.y1];
            };
            const tangent = (first, second, leftSpan, rightSpan) => {
                if (first * second <= 0) return 0;
                const w1 = 2 * rightSpan + leftSpan, w2 = rightSpan + 2 * leftSpan;
                return (w1 + w2) / (w1 / first + w2 / second);
            };
            const previous = box(keys[index - 2]), following = box(keys[index + 1]);
            const right = box(b);
            const [x, y, w, h] = box(a).map((start, i) => {
                const end = right[i], slope = (end - start) / span;
                const leftSpan = a - keys[index - 2], rightSpan = keys[index + 1] - b;
                const edgeSlope = state.fillEdges ? 0 : slope;
                const m0 = previous ? tangent((start - previous[i]) / leftSpan, slope, leftSpan, span) : edgeSlope;
                const m1 = following ? tangent(slope, (following[i] - end) / rightSpan, span, rightSpan) : edgeSlope;
                const ramp = .2;
                const cruise = (slope - ramp * (m0 + m1) / 2) / (1 - ramp);
                if (t < ramp) return start + span * t * (m0 + (cruise - m0) * t / (2 * ramp));
                if (t > 1 - ramp) {
                    const tail = 1 - t;
                    return end - span * tail * (m1 + (cruise - m1) * tail / (2 * ramp));
                }
                return start + span * (m0 * ramp / 2 + cruise * (t - ramp / 2));
            });
            return {x1:x - w / 2, y1:y - h / 2, x2:x + w / 2, y2:y + h / 2};
        };
        // Resolve the same outline for drawing, hovering and promotion to a keyframe.
        const isImportedCurveTrack = (tid = state.trackId) => {
            const auto = state.autoTracking;
            return !!auto?.external_tracks?.[tid] && (!state.srcKey || auto.video_id === state.srcKey);
        };
        // 留空区间：允许遮罩为空时，右键清空两关键帧之间后记录的「无遮罩帧段」
        const inEmptyRange = (tid, frame) => !state.fillEdges && (state.emptyRanges?.[tid] || [])
            .some(range => Array.isArray(range) && frame >= range[0] && frame <= range[1]);
        // 规范化：裁到有效帧范围、按关键帧切分（关键帧本身永不留空）、合并相邻/重叠段
        const normalizeEmptyRanges = (tid, ranges) => {
            const list = (ranges || []).filter(range => Array.isArray(range)
                && Number.isFinite(range[0]) && Number.isFinite(range[1]));
            if (!list.length) return [];
            const nf = state.frames.length;
            const kfs = state.manualKeyframes[tid] || {};
            const kfFrames = Object.keys(kfs).map(Number)
                .filter(k => Number.isInteger(k) && kfs[k]?.length).sort((a, b) => a - b);
            const out = [];
            for (const range of list) {
                let a = Math.round(Math.min(range[0], range[1]));
                let b = Math.round(Math.max(range[0], range[1]));
                if (nf) { a = Math.max(0, a); b = Math.min(nf - 1, b); }
                if (b < a) continue;
                let start = a;
                for (const k of kfFrames) {
                    if (k < start || k > b) continue;
                    if (k - 1 >= start) out.push([start, k - 1]);
                    start = k + 1;
                }
                if (start <= b) out.push([start, b]);
            }
            out.sort((x, y) => x[0] - y[0]);
            const merged = [];
            for (const seg of out) {
                const last = merged[merged.length - 1];
                if (last && seg[0] <= last[1] + 1) last[1] = Math.max(last[1], seg[1]);
                else merged.push([...seg]);
            }
            return merged;
        };
        const setEmptyRanges = (tid, ranges) => {
            const normalized = state.fillEdges ? [] : normalizeEmptyRanges(tid, ranges);
            if (normalized.length) state.emptyRanges[tid] = normalized;
            else delete state.emptyRanges[tid];
            return normalized;
        };
        const canRemoveKeyframe = (tid, frame) => {
            const keys = state.manualKeyframes[tid];
            if (!keys?.[frame]?.length) return false;
            if (!state.fillEdges || Object.keys(keys).some(f => Number(f) !== frame && keys[f]?.length)) return true;
            return Object.values(activeAutoTracks()[tid] || {}).some(Boolean);
        };
        // 删除关键帧后由跟踪或相邻关键帧接管，只有区间删除才登记留空。
        const removeManualKeyframe = (tid, frame) => {
            if (!canRemoveKeyframe(tid, frame)) return false;
            delete state.manualKeyframes[tid][frame];
            return true;
        };
        // 自然过渡（虚线）段判定：该帧无关键帧、无有效跟踪（失败占位帧不算数据）、不在留空区，
        // 且夹在两颗可插值的手工关键帧之间。时间轴绘制与右键判定共用这一套规则。
        const findTransitionInterval = (tid, frame) => {
            const kfs = state.manualKeyframes?.[tid] || {};
            if (kfs[frame]?.length || inEmptyRange(tid, frame)) return null;
            const auto = state.autoTracking;
            const tracked = auto?.video_id === state.srcKey
                ? auto?.tracks?.[tid]?.[state.sampleIdx?.[frame] ?? frame] : null;
            const authored = Object.keys(kfs).map(Number)
                .filter(f => Number.isInteger(f) && f >= 0 && f < state.frames.length && kfs[f]?.length)
                .sort((a, b) => a - b);
            const leftKf = authored.findLast(k => k < frame);
            const rightKf = authored.find(k => k > frame);
            if (!Number.isInteger(leftKf) || !Number.isInteger(rightKf)) return null;
            const a = kfs[leftKf][0], b = kfs[rightKf][0];
            const canInterpolate = state.fillEdges || (!a.poly && !b.poly) ||
                (a.curve && a.curve.length === b.curve?.length) ||
                (a.poly?.length >= 3 && a.poly.length === b.poly?.length);
            return canInterpolate || tracked ? [leftKf, rightKf] : null;
        };
        // 跟踪框按视频原帧编号保存，跟踪点按预览帧编号保存。
        const hasTrackedFrameBetween = (regions, left, right) => {
            if (!regions) return false;
            const first = state.sampleIdx?.[left] ?? left;
            const last = state.sampleIdx?.[right] ?? right;
            for (let i = first + 1; i < last; i++) {
                if (regions[i] && regions[i].tracking_reliable !== false) return true;
            }
            return false;
        };
        const clearIntervalTracking = (tid, left, right, includeManualPins = false) => {
            const tracks = activeAutoTracks();
            const regions = tracks[tid];
            const first = state.sampleIdx?.[left] ?? left;
            const last = state.sampleIdx?.[right] ?? right;
            for (const index of Object.keys(regions || {})) {
                if (index > first && index < last) delete regions[index];
            }
            if (regions && !Object.keys(regions).length) delete tracks[tid];
            const pins = state.trackingPins?.[tid];
            for (const frame of Object.keys(pins || {})) {
                if (frame > left && frame < right && (includeManualPins || !pins[frame]?.manual)) delete pins[frame];
            }
        };
        const removeNaturalTransition = (tid, left, right) => {
            clearIntervalTracking(tid, left, right, true);
            const pairs = state.hiddenTransitions[tid] || [];
            if (!pairs.some(([a, b]) => a === left && b === right)) {
                state.hiddenTransitions[tid] = [...pairs, [left, right]];
            }
        };
        const deleteIntervalMasks = (tid, left, right) => {
            removeNaturalTransition(tid, left, right);
            setEmptyRanges(tid, [...(state.emptyRanges[tid] || []), [left + 1, right - 1]]);
        };
        // 清除跟踪后恢复关键帧插值，旧工作流的静止区间仍可恢复过渡。
        const dashedSegmentMenuItems = (tid, leftKf, rightKf) => {
            const hidden = state.hiddenTransitions[tid] || [];
            const matches = ([a, b]) => a === leftKf && b === rightKf;
            const hasData = hasTrackedFrameBetween(activeAutoTracks()[tid], leftKf, rightKf);
            const restore = hidden.some(matches) && !hasData;
            const keys = state.manualKeyframes[tid];
            const canEdit = () => !trackingRequest && state.manualKeyframes[tid] === keys &&
                keys[leftKf]?.length && keys[rightKf]?.length;
            const items = [];
            items.push({
                label: hasData ? "删除跟踪数据" : restore ? "增加自然过渡" : "删除自然过渡",
                fn: () => {
                    if (!canEdit()) return;
                    if (hasData || restore) {
                        if (hasData) clearIntervalTracking(tid, leftKf, rightKf);
                        state.hiddenTransitions[tid] = hidden.filter(p => !matches(p));
                    } else {
                        removeNaturalTransition(tid, leftKf, rightKf);
                    }
                    writeData();
                    redraw();
                },
            });
            if (state.fillEdges === false) {
                items.push({
                    label: "删除区间遮罩",
                    color: "#ff6961",
                    fn: () => {
                        if (state.fillEdges || !canEdit()) return;
                        deleteIntervalMasks(tid, leftKf, rightKf);
                        writeData();
                        refreshTrackBtns();
                        redraw();
                    },
                });
            }
            return items;
        };
        const visibleTrackRegions = (tid, frame) => {
            const kfs = state.manualKeyframes[tid] || {};
            if (kfs[frame]?.length) return kfs[frame];
            if (inEmptyRange(tid, frame)) return [];
            const auto = state.autoTracking;
            const tracked = auto?.video_id === state.srcKey
                ? auto?.tracks?.[tid]?.[state.sampleIdx?.[frame] ?? frame] : null;
            // 跟踪失败占位帧：两侧都有手工关键帧时按自然过渡插值显示，否则保留占位框供红点修正
            const failedBetweenKeys = () => {
                if (!tracked || tracked.tracking_reliable !== false) return false;
                const ks = Object.keys(kfs).map(Number).filter(k => kfs[k]?.length);
                return ks.some(k => k < frame) && ks.some(k => k > frame);
            };
            if (tracked && !failedBetweenKeys()) return [tracked];
            const keys = Object.keys(kfs).map(Number)
                .filter(k => Number.isInteger(k) && k >= 0 && k < state.frames.length && kfs[k]?.length)
                .sort((a,b)=>a-b);
            if (!keys.length) {
                const regions = auto?.video_id === state.srcKey && auto?.tracks?.[tid];
                if (!state.fillEdges || !regions) return [];
                const actual = state.sampleIdx?.[frame] ?? frame;
                let nearest, distance = Infinity;
                for (const index of Object.keys(regions)) {
                    const delta = Math.abs(Number(index) - actual);
                    if (regions[index] && delta < distance) {
                        nearest = regions[index];
                        distance = delta;
                    }
                }
                return nearest ? [nearest] : [];
            }
            const before = keys.filter(k => k < frame).at(-1);
            const after = keys.find(k => k > frame);
            if (before === undefined || after === undefined) {
                return state.fillEdges
                    ? kfs[before ?? after] : [];
            }
            const regions = auto?.video_id === state.srcKey ? auto?.tracks?.[tid] : null;
            if (hasTrackedFrameBetween(regions, before, after) ||
                state.hiddenTransitions?.[tid]?.some(([left, right]) => left === before && right === after)) {
                return kfs[before];
            }
            const a = kfs[before][0], b = kfs[after][0], t = (frame-before)/(after-before);
            const mix = (x,y) => x+(y-x)*t;
            if (a.curve && b.curve && a.curve.length === b.curve.length) {
                // Match anchor order and winding before interpolating handles.
                const pa = a.curve.map(q => [q.x,q.y]);
                const pb = b.curve.map(q => [q.x,q.y]);
                const aligned = alignPoly(pb,pa);
                const reverse = polySignedArea(pa)*polySignedArea(pb)<0;
                const curve = a.curve.map((q,i) => {
                    const j = pb.findIndex(v => v[0]===aligned[i][0] && v[1]===aligned[i][1]);
                    const r = b.curve[j];
                    const point = (u,v) => ({x:mix(u.x,v.x), y:mix(u.y,v.y)});
                    const node = {...point(q,r), in:point(q.in,reverse?r.out:r.in), out:point(q.out,reverse?r.in:r.out), auto:false};
                    if (q.roundness !== undefined || r.roundness !== undefined) node.roundness = mix(q.roundness ?? .25, r.roundness ?? .25);
                    return node;
                });
                return [{curve, poly:curvePoly(curve)}];
            }
            if (a.poly && b.poly && a.poly.length===b.poly.length && a.poly.length>=3) {
                const aligned = alignPoly(b.poly,a.poly);
                return [{poly:a.poly.map((q,i)=>[mix(q[0],aligned[i][0]),mix(q[1],aligned[i][1])])}];
            }
            if (!a.poly && !b.poly) return [interpolateRectangle(kfs, keys, keys.indexOf(after), t)];
            return state.fillEdges ? kfs[t < 0.5 ? before : after] : [];
        };
        const editFrame = () => state.frameIdx;
        const promoteVisibleRegion = tid => {
            const kfs = state.manualKeyframes[tid] ||= {};
            const frame = tid === state.trackId ? editFrame() : state.frameIdx;
            if (kfs[frame]?.length) return kfs[frame][0];
            const regions = JSON.parse(JSON.stringify(visibleTrackRegions(tid,frame)));
            if (!regions.length) return null;
            // Old polygon-only tracks remain editable as closed, straight cubic segments.
            for (const r of regions) if (r.poly && !r.curve) {
                r.curve = r.poly.map(([x,y])=>({x,y,in:{x,y},out:{x,y},auto:false}));
            }
            kfs[frame] = regions;
            if (state.globalEdit) state.globalEditPreview = {keys: kfs, frame};
            return regions[0];
        };
        const convertTrackingToKeys = () => {
            stopPlay();
            clearGlobalEditPreview();
            const tracks = activeAutoTracks();
            let added = 0, converted = 0;
            for (const tid of [state.trackId, ...extraSelectedTracks]) {
                const regions = tracks[tid];
                if (!regions || !Object.keys(regions).length) continue;
                const keys = {...state.manualKeyframes[tid]};
                for (let frame = 0; frame < state.frames.length; frame++) {
                    const region = regions[state.sampleIdx?.[frame] ?? frame];
                    if (!region || region.tracking_reliable === false || keys[frame]?.length || inEmptyRange(tid, frame)) continue;
                    const key = structuredClone(region);
                    delete key.tracking_reliable;
                    if (key.poly && !key.curve) {
                        key.curve = key.poly.map(([x,y]) => ({x,y,in:{x,y},out:{x,y},auto:false}));
                    }
                    keys[frame] = [key];
                    added++;
                }
                if (!Object.values(keys).some(list => list?.length)) continue;
                state.manualKeyframes[tid] = keys;
                delete tracks[tid];
                delete state.autoTracking.external_tracks?.[tid];
                delete state.trackingPins[tid];
                delete state.trackingAreas[tid];
                delete state.hiddenTransitions[tid];
                converted++;
            }
            if (!converted) return trackingNotice("没有可转换的有效跟踪结果", "warn");
            trackingPinHintShown = true;
            hidePinHint();
            writeData();
            refreshTrackBtns();
            redraw();
            trackingNotice(`已转换 ${converted} 条轨道，新增 ${added} 个关键帧，可撤销`);
        };
        const drawRegionBox = (r, color, fill, label) => {
            const L = calcLayout();
            ctx.save();
            if (r.poly && Array.isArray(r.poly) && r.poly.length >= 3) {
                // 多边形：1px 实线、无填充（与矩形框一致的细线样式）。
                // 裁剪到视频区显示：手绘允许画进黑边（绘制中黑边内实时显示笔迹），
                // 松手成关键帧后黑边内轮廓不再显示，仅显示视频区内的部分；
                // 数据仍保存完整多边形（含黑边段），后端遮罩由 fillPoly 按画布裁剪，
                // 边角覆盖能力不受影响。
                ctx.save();
                ctx.beginPath();
                ctx.rect(L.left, L.top, L.dw, L.dh);
                ctx.clip();
                ctx.strokeStyle = color;
                ctx.lineWidth = 1;
                ctx.beginPath();
                r.poly.forEach((p, i) => {
                    const px = L.left + p[0] * L.dw, py = L.top + p[1] * L.dh;
                    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
                });
                ctx.closePath();
                ctx.stroke();
                if (fill) { ctx.fillStyle = fill; ctx.fill(); }
                ctx.restore();
                if (label) { ctx.fillStyle = color; ctx.font = "14px sans-serif"; ctx.textAlign = "left"; ctx.fillText(label, L.left + r.poly[0][0] * L.dw + 3, L.top + r.poly[0][1] * L.dh + 14); }
                ctx.restore();
                return;
            }
            const px = L.left + r.x1 * L.dw, py = L.top + r.y1 * L.dh;
            const pw = (r.x2 - r.x1) * L.dw, ph = (r.y2 - r.y1) * L.dh;
            ctx.strokeStyle = color;
            ctx.lineWidth = 1;
            ctx.strokeRect(px, py, pw, ph);
            if (fill) { ctx.fillStyle = fill; ctx.fillRect(px, py, pw, ph); }
            if (label) { ctx.fillStyle = color; ctx.font = "14px sans-serif"; ctx.textAlign = "left"; ctx.fillText(label, px + 3, py + 14); }
            ctx.restore();
        };

        // 命中检测（图像像素坐标）：多边形用射线法，矩形用包含判断
        const hitTestBox = (r, px, py, L) => {
            if (r && r.poly && Array.isArray(r.poly) && r.poly.length >= 3) {
                let inside = false;
                const pts = r.poly.map(p => [p[0] * L.imgW, p[1] * L.imgH]);
                for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
                    const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
                    if (((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / (yj - yi) + xi)) inside = !inside;
                }
                return inside;
            }
            return px >= r.x1 * L.imgW && px <= r.x2 * L.imgW && py >= r.y1 * L.imgH && py <= r.y2 * L.imgH;
        };

        const redraw = () => {
            refreshTrackingButtons();
            refreshResetViewButton();
            playbackBtn.disabled = playbackRequest === null && state.frames.length < 2;
            drawKfBar();
            const L = calcLayout();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, L.dispW, L.dispH);
            ctx.fillStyle = "#0f1011";
            ctx.fillRect(0, 0, L.dispW, L.dispH);
            if (state.image) {
                ctx.drawImage(state.image, L.left, L.top, L.dw, L.dh);
                state.detectRegions.forEach(r => drawRegionBox(r, "#22c55e", null, "检测"));
                // 标注轮廓由屏幕分辨率 overlay 绘制，视频画布仅保留图像。
                // 方框/涂抹的实时预览均已迁移至 brushOverlay（覆盖含黑边的整个 wrapper 区域）：
                // 主画布位图=图像本身，黑边内笔画会被位图边界裁掉，主画布不再负责实时预览
            }
            drawActiveOverlay();
        };

        // 读取原生 range thumb 的真实半径（WebKit/Moz），读不到兜底 8px。
        // 刻度/竖杠坐标系必须基于此半径：thumb 中心只落在 [r, 宽-r] 区间。
        const getThumbRadius = () => {
            // thumb 宽度由本文件注入样式固定为 16px，半径恒定 8px。
            // 不动态读取计算样式，避免个别浏览器伪元素返回异常值导致对齐/宽度计算错误
            return 8;
        };

        // ---- 轨道和画布的右键菜单 ----
        let _barMenuEl = null;
        const closeBarMenu = () => { if (_barMenuEl) { _barMenuEl.remove(); _barMenuEl = null; } };
        const showBarMenu = (x, y, items) => {
            closeBarMenu();
            const menu = document.createElement("div");
            menu.style.cssText = "position:fixed;z-index:100000;min-width:130px;padding:4px;background:rgba(24,26,33,0.97);border:1px solid rgba(255,255,255,0.16);border-radius:8px;box-shadow:0 8px 28px rgba(0,0,0,0.55);color:#e8e8e8;font:13px/1.4 sans-serif;user-select:none;";
            items.forEach(({ label, fn, color }) => {
                const it = document.createElement("div");
                it.style.cssText = "padding:6px 12px;border-radius:5px;cursor:pointer;white-space:nowrap;";
                if (color) it.style.color = color;
                it.innerText = label;
                it.addEventListener("mouseenter", () => { it.style.background = "rgba(255,255,255,0.08)"; });
                it.addEventListener("mouseleave", () => { it.style.background = "transparent"; });
                it.addEventListener("click", (ev) => { ev.stopPropagation(); closeBarMenu(); fn(); });
                menu.appendChild(it);
            });
            (workspace?.overlay || document.body).appendChild(menu);
            const r = menu.getBoundingClientRect();
            menu.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 4)) + "px";
            menu.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) + "px";
            _barMenuEl = menu;
        };
        // 点击菜单外任意处关闭
        document.addEventListener("pointerdown", (e) => {
            if (_barMenuEl && !_barMenuEl.contains(e.target)) closeBarMenu();
        }, true);

        // ---- 关键帧三角：只响应点击跳转，不响应拖动移位 ----
        // 三角很小，拖动很容易被误判成「点一下」却把关键帧挪到别的帧上；
        // 因此彻底禁用拖动移动，选中后要改位置请重新在该帧点遮罩存关键帧、再删旧的。

        const drawKfBar = () => {
            const nf = (state.frames || []).length;
            const kfsAll = state.manualKeyframes || {};
            const tids = nf ? [...trackUnlocked].sort((a, b) => a - b)
                .filter(tid => !_solo || tid === state.trackId) : [];
            const requiredHeight = `${playbackRowHeight + 1 + tids.length * laneHeight}px`;
            if (tracker.style.flexBasis !== requiredHeight) tracker.style.flexBasis = requiredHeight;
            // 以滑块 content box 为基准（补偿可能的 border/padding），
            // 保证刻度坐标与浏览器定位 thumb 使用的坐标系完全一致
            const left = slider.offsetLeft + ((slider.offsetWidth - slider.clientWidth) / 2);
            const barHeight = 4;
            const barTop = slider.offsetTop + (slider.offsetHeight - barHeight) / 2;
            const w = slider.clientWidth || slider.offsetWidth;
            if (!w) { kfBar.innerHTML = ""; requestAnimationFrame(() => drawKfBar()); return; }
            kfBar.style.left = left + "px";
            kfBar.style.right = Math.max(0, tracker.clientWidth - left - w) + "px";
            // 点击判定区左边界与滑条左缘保持同步（帧号文本宽度变化会推移滑条位置）
            hitzone.style.left = left + "px";
            // 播放头 thumb 中心只落在 [r, 宽-r] 区间（原生 range 行为），
            // 横条/竖杠按同一坐标系摆放，才能与播放头竖条一一对齐
            const r = getThumbRadius();
            const usable = Math.max(0, w - 2 * r);
            // 时间轴窗口：viewSpan=0 时窗口=全帧；放大后只把窗口内的帧画到播放条上，
            // 帧数变少 → 刻度自动变密，逐帧刻度才看得清。窗口外的元素由 overflow:hidden 裁掉。
            if (state.viewSpan) ensureFrameInWindow(state.frameIdx);
            const win = timelineWindow();
            syncTimelineRange();
            frameInfo.title = state.viewSpan
                ? "时间轴只显示部分帧（Alt+滚轮缩放，右键可恢复全帧）"
                : "时间轴显示全帧（Alt+滚轮可放大）";
            const spanDiv = Math.max(1, win.count - 1);  // 窗口内首末帧作为刻度分母
            const posX = (i) => r + (win.count > 1 ? ((i - win.start) / spanDiv) * usable : 0);
            const frag = document.createDocumentFragment();
            // 播放条横条：始终显示，两端对齐 thumb 中心可达范围 [r, 宽-r]
            const bar = document.createElement("div");
            const barW = nf > 0 ? Math.max(0, posX(win.end) - posX(win.start)) : usable;
            const barLeft = Math.max(0, Math.min(w - 2, posX(win.start)));
            bar.style.cssText = `position:absolute;left:${barLeft}px;top:${barTop}px;width:${Math.max(4, barW)}px;height:${barHeight}px;border-radius:${barHeight / 2}px;background:#5f5f5f;pointer-events:none;`;
            frag.appendChild(bar);
            if (nf > 1 && usable >= 12) {
                // 随窗口内可见帧数调整刻度间隔，主刻度每五格一条。
                const minStep = Math.max(1, spanDiv * 12 / usable);
                const scale = 10 ** Math.floor(Math.log10(minStep));
                const step = scale * [1, 2, 5, 10].find(value => value * scale >= minStep);
                // 刻度按绝对帧号对齐（首帧补到 step 的整数倍），缩放/平移时刻度不错位
                for (let frame = Math.ceil(win.start / step) * step; frame <= win.end; frame += step) {
                    const major = frame % (5 * step) === 0;
                    const height = major ? 7 : 4;
                    const tickColor = state.viewSpan === 100 ? "#43b860" : (major ? "#aaa" : "#777");
                    const tick = document.createElement("div");
                    tick.style.cssText = `position:absolute;left:${posX(frame)}px;top:${barTop - height - 3}px;width:1px;height:${height}px;background:${tickColor};pointer-events:none;`;
                    frag.appendChild(tick);
                }
            }
            const tracks = activeAutoTracks();
            const drawTrackingSegments = (tid, top, color, external) => {
                const tracked = tracks[tid] || {};
                const keys = kfsAll[tid] || {};
                const regionAt = frame => tracked[state.sampleIdx?.[frame] ?? frame];
                const hasTracking = frame => frame >= 0 && frame < nf &&
                    !!regionAt(frame) && regionAt(frame).tracking_reliable !== false;
                // 仅检查关键帧之间能否插值，避免每次播放都生成整段曲线。
                const authored = Object.keys(keys).map(Number)
                    .filter(f => f >= 0 && f < nf && keys[f]?.length).sort((a,b) => a-b);
                const dash = `repeating-linear-gradient(to right, ${color} 0 4px, transparent 4px 7px)`;
                // 连续关键帧之间没有中间帧，按连续区间补画虚线。
                for (let i = 0; i < authored.length; i++) {
                    const first = authored[i];
                    if (hasTracking(first)) continue;
                    while (authored[i + 1] === authored[i] + 1 && !hasTracking(authored[i + 1])) i++;
                    const left = Math.max(first, win.start), right = Math.min(authored[i], win.end);
                    if (right <= left) continue;
                    const line = document.createElement("div");
                    line.style.cssText = `position:absolute;left:${posX(left)}px;top:${top}px;width:${posX(right)-posX(left)}px;height:2px;background:${dash};pointer-events:none;`;
                    frag.appendChild(line);
                }
                let next = 0;
                let intervalTracked = false;
                const blanks = state.fillEdges ? [] : state.emptyRanges?.[tid] || [];
                const segmentColor = frame => {
                    if (blanks.some(([a, b]) => frame >= a && frame <= b)) return null;
                    // 手工关键帧可作为任一方向的跟踪端点，不要求两侧都有数据。
                    if (hasTracking(frame) || (keys[frame]?.length &&
                        (hasTracking(frame - 1) || hasTracking(frame + 1)))) return color;
                    // 跟踪失败帧（tracking_reliable=false）只是占位、不算有效数据：
                    // 两侧都有可插值的关键帧时，按虚线自然过渡处理（与后端插值一致）
                    const region = regionAt(frame);
                    if (keys[frame]?.length || (region && region.tracking_reliable !== false)) {
                        return external ? color + "55" : null;
                    }
                    if (authored.length < 2) return external && region ? color + "55" : null;
                    if (next < authored.length && authored[next] < frame) {
                        while (next < authored.length && authored[next] < frame) next++;
                        intervalTracked = next < authored.length &&
                            hasTrackedFrameBetween(tracked, authored[next - 1], authored[next]);
                    }
                    if (intervalTracked) return null;
                    const a = keys[authored[next - 1]]?.[0], b = keys[authored[next]]?.[0];
                    if (!a || !b) return external && region ? color + "55" : null;
                    if (state.hiddenTransitions?.[tid]?.some(([left, right]) =>
                        left === authored[next - 1] && right === authored[next])) return null;
                    const canInterpolate = state.fillEdges || (!a.poly && !b.poly) ||
                        (a.curve && a.curve.length === b.curve?.length) ||
                        (a.poly?.length >= 3 && a.poly.length === b.poly?.length);
                    return canInterpolate ? dash : null;
                };
                let start = win.start, paint = null;
                for (let frame = win.start; frame <= win.end + 1; frame++) {
                    const nextPaint = frame > win.end ? null : segmentColor(frame);
                    if (paint === nextPaint) continue;
                    if (paint) {
                        // frame 是段后的第一帧。首尾对齐帧中心，单帧用居中的小点。
                        const interpolated = paint.startsWith("repeating-linear-gradient");
                        const first = posX(interpolated && keys[start - 1]?.length && start > win.start ? start - 1 : start);
                        const last = posX(interpolated && keys[frame]?.length && frame <= win.end ? frame : frame - 1);
                        const width = Math.max(2, last - first);
                        const x = (first + last - width) / 2;
                        const segment = document.createElement("div");
                        if (!interpolated) {
                            segment.style.cssText = `position:absolute;left:${x}px;top:${top}px;width:${width}px;height:2px;background:${paint};pointer-events:none;`;
                            frag.appendChild(segment);
                        } else {
                            segment.style.cssText = `position:absolute;left:0;top:4px;width:100%;height:2px;background:${paint};pointer-events:none;`;
                            // 虚线只有 2px 高，直接右键很难命中：外套一层 10px 高的透明点击区，
                            const hitWrap = document.createElement("div");
                            hitWrap.style.cssText = `position:absolute;left:${x}px;top:${top - 4}px;width:${width}px;height:10px;pointer-events:none;`;
                            hitWrap.appendChild(segment);
                            frag.appendChild(hitWrap);
                            // 虚线段内部不含关键帧和有效跟踪帧，两端关键帧取段外最近的两颗
                            const leftKf = authored.findLast(k => k < start);
                            const rightKf = authored.find(k => k >= frame);
                            if (Number.isInteger(leftKf) && Number.isInteger(rightKf) && rightKf - leftKf > 1) {
                                hitWrap.style.pointerEvents = "auto";
                                hitWrap.style.cursor = "context-menu";
                                hitWrap.title = "自然过渡段";
                                hitWrap.addEventListener("contextmenu", e => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    const items = dashedSegmentMenuItems(tid, leftKf, rightKf);
                                    if (items.length) showBarMenu(e.clientX, e.clientY, items);
                                });
                            }
                        }
                    }
                    paint = nextPaint;
                    start = frame;
                }
            };
            // 每个已建立的颜色分类占用独立播放条，关键帧不会挤在同一行。
            tids.forEach((tid, lane) => {
                const kfs = kfsAll[tid] || {};
                const trackColor = TRACK_COLORS[(tid - 1) % TRACK_COLORS.length];
                const laneY = playbackRowHeight + 1 + lane * laneHeight;
                const laneBar = document.createElement("div");
                const external = isImportedCurveTrack(tid);
                const baseColor = external && !state.fillEdges ? "#000000" : trackColor + "55";
                laneBar.style.cssText = `position:absolute;left:${posX(win.start)}px;top:${laneY + 8}px;width:${Math.max(4, posX(win.end) - posX(win.start))}px;height:2px;border-radius:1px;background:${baseColor};pointer-events:none;`;
                frag.appendChild(laneBar);
                drawTrackingSegments(tid, laneY + 8, trackColor, external);
                // 留空区间画成黑色：这些帧没有遮罩（关键帧之间被清空）。
                // 画在跟踪段之后，保证黑色压住任何残留的绿色跟踪段。
                for (const range of (state.fillEdges ? [] : state.emptyRanges[tid] || [])) {
                    // 只有紧贴关键帧的一端才向外扩一整帧顶到三角形；
                    // 悬空的一端（例如删掉关键帧留下的单帧空档）按半帧收在帧格内，不被撑大三倍
                    const hasLeftKey = !!kfs[range[0] - 1]?.length;
                    const hasRightKey = !!kfs[range[1] + 1]?.length;
                    const from = hasLeftKey ? range[0] - 1 : Math.max(0, range[0] - .5);
                    const to = hasRightKey ? range[1] + 1 : Math.min(nf - 1, range[1] + .5);
                    const x = posX(from);
                    const end = posX(to);
                    const blank = document.createElement("div");
                    blank.style.cssText = `position:absolute;left:${x}px;top:${laneY + 8}px;width:${Math.max(1, end - x)}px;height:2px;background:#000000;pointer-events:none;`;
                    frag.appendChild(blank);
                }
                Object.keys(kfs).map(Number).forEach(fr => {
                    if (!Array.isArray(kfs[fr]) || !kfs[fr].length) return;
                    // 时间轴放大时窗口外的关键帧不画（既看不到也点不到，避免误抓）
                    if (fr < win.start || fr > win.end) return;
                    // 点击热区仅包住三角（16×16，四周留少量余量），不向下延伸到播放条区域，
                    // 避免误触发：三角下方仍走播放条的拖拽换帧判定
                    const hit = document.createElement("div");
                    hit.style.cssText = `position:absolute;left:${posX(fr) - 8}px;top:${laneY}px;width:16px;height:16px;display:flex;align-items:center;justify-content:center;cursor:pointer;pointer-events:auto;`;
                    hit.title = `第 ${fr} 帧关键帧（点击跳转 / 右键删除）`;
                    hit.addEventListener("contextmenu", e => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!canRemoveKeyframe(tid, fr)) return;
                        showBarMenu(e.clientX, e.clientY, [{
                            label: "删除关键帧",
                            color: "#ff6961",
                            fn: () => {
                                if (state.manualKeyframes[tid] !== kfs || !kfs[fr]?.length) return;
                                removeManualKeyframe(tid, fr);
                                writeData();
                                refreshTrackBtns();
                                redraw();
                            },
                        }]);
                    });
                    // 只响应点击跳转；按下不做任何移位处理，避免「想点一下」把关键帧拖到别的帧
                    hit.addEventListener("mousedown", (e) => {
                        if (e.button !== 0) return;
                        e.preventDefault();
                        e.stopPropagation();
                    });
                    const mark = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                    mark.setAttribute("width", "14");
                    mark.setAttribute("height", "12");
                    mark.setAttribute("viewBox", "0 0 14 12");
                    mark.style.cssText = "display:block;flex-shrink:0;margin-top:1px;";
                    // 高亮规则：播放头停在关键帧帧号上（三角形正下方）→ 白边高亮；
                    // 鼠标悬停 → 同样高亮；两者都不满足 → 纯色无边框。
                    // showFrame → redraw → drawKfBar 会随播放头移动自动刷新
                    const active = fr === state.frameIdx;
                    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
                    path.setAttribute("d", "M1 1 L13 1 L7 11 Z");
                    path.setAttribute("fill", trackColor);
                    path.setAttribute("stroke", "#ffffff");
                    path.setAttribute("stroke-width", active ? "1.5" : "0");
                    path.setAttribute("stroke-linejoin", "round");
                    if (active) mark.style.filter = "drop-shadow(0 0 3px #ffffff)";
                    mark.appendChild(path);
                    hit.addEventListener("mouseenter", () => {
                        path.setAttribute("stroke-width", "1.5");
                        mark.style.filter = "drop-shadow(0 0 3px #ffffff)";
                    });
                    hit.addEventListener("mouseleave", () => {
                        // 移开鼠标后：若播放头仍停在该帧则保持高亮，否则恢复无边框
                        const stillActive = fr === state.frameIdx;
                        path.setAttribute("stroke-width", stillActive ? "1.5" : "0");
                        mark.style.filter = stillActive ? "drop-shadow(0 0 3px #ffffff)" : "";
                    });
                    hit.appendChild(mark);
                    hit.addEventListener("click", (e) => {
                        e.stopPropagation();
                        showFrame(fr);
                    });
                    frag.appendChild(hit);
                });
            });
            kfBar.innerHTML = "";
            kfBar.appendChild(frag);
        };

        // ---- 帧切换 ----
        const clearRegions = () => {
            state.detectRegions = [];
            state.excludeRegions = [];
            state.manualKeyframes = {};
            state.emptyRanges = {};
            state.hiddenTransitions = {};
            state.autoTracking = {tracks: {}};
            state.trackingAreas = {};
            state.trackingPins = {};
            state.pinDrag = null;
            state.trackingAreaDraft = null;
            state.drawing = state.curveDraft = state.curveDrag = state.rectDrag = null;
            state.trackId = 1;
            state.viewSpan = 0; state.viewStart = 0;   // 载入新视频回到全帧显示
            trackUnlocked = new Set([1]);
            extraSelectedTracks.clear();
        };
        const showFrame = (i) => {
            const nf = state.frames.length;
            if (!nf) return;
            if (state.globalEditPreview) clearGlobalEditPreview();
            state.trackingAreaDraft = null;
            state.pinDrag = null;
            // 0..N-1 索引语义：v=0 首帧，v=N-1 末帧（12 帧显示 0-11）
            i = Math.max(0, Math.min(nf - 1, i));
            // 时间轴放大时跳到窗口外的帧，窗口自动平移过去，播放头始终可见
            ensureFrameInWindow(i);
            // 跳帧预览不做任何清空：检测区/排除区框是跨帧全局的，画框后拖动播放头应保持；
            // 清空只发生在「载入新视频」时（见 onExecuted 里的 video_id 判断）
            state.frameIdx = i; state.shapeSelected = true;
            state.image = state.frames[i];
            state.curveDraft = null; state.curveDrag = null; state.rectDrag = null;
            clearBrushOverlay();
            frameInfo.innerText = `${i}/${nf - 1}`;
            slider.value = i;
            redraw();
        };
        slider.addEventListener("input", (e) => { stopPlay(); showFrame(parseInt(e.target.value)); });

        // 整个帧栏点击/拖动跳转：点空白处按 x 比例跳帧

        // ---- 框选交互 ----
        // 拖动画框的重绘节流：高频 pointermove 合并到每帧一次，拖动预览更流畅
        let _drawRAF = null;
        const scheduleRedraw = () => {
            if (_drawRAF) return;
            _drawRAF = requestAnimationFrame(() => { _drawRAF = null; redraw(); });
        };
        const curveToggleCursor = rounded => {
            const shape=rounded ? 'M12 27 Q12 12 27 12' : 'M12 27 L12 12 L27 12';
            const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"><path d="M2 2 L2 17 L6 13 L10 21 L13 19 L9 11 L15 11 Z" fill="white" stroke="black" stroke-width="1.5"/><path d="${shape}" fill="none" stroke="#101820" stroke-width="5"/><path d="${shape}" fill="none" stroke="#80ffff" stroke-width="2.5"/></svg>`;
            return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 2 2, pointer`;
        };
        const cornerCursor=curveToggleCursor(false), smoothCursor=curveToggleCursor(true);
        let curveHoverPointer=null, curveAltDown=false;
        // Shift 键实时状态：按住时改成十字光标，方便精确落点（Shift+左键加跟踪点）
        let shiftAddDown=false;
        const rectDragTarget = (r, p, cr, hitRadius = CONTROL_HIT_RADIUS) => {
            if (!r || r.poly) return null;
            const radius = hitRadius * controlScreenScale();
            const width = (r.x2-r.x1)*cr.width, height = (r.y2-r.y1)*cr.height;
            const handleRadius = Math.min(radius, Math.min(width, height)/3);
            const corners = [['x1','y1'], ['x2','y1'], ['x2','y2'], ['x1','y2']];
            const corner = corners.find(([x,y]) => Math.hypot((r[x]-p.x)*cr.width, (r[y]-p.y)*cr.height)
                < Math.min(radius + 3 * controlScreenScale(), Math.min(width, height)/2));
            if (corner) return {keys:corner, cursor:(corner[0]==='x1') === (corner[1]==='y1') ? 'nwse-resize' : 'nesw-resize'};
            const inX = p.x >= r.x1 && p.x <= r.x2, inY = p.y >= r.y1 && p.y <= r.y2;
            const edges = [['x1',inY,cr.width,p.x], ['x2',inY,cr.width,p.x], ['y1',inX,cr.height,p.y], ['y2',inX,cr.height,p.y]];
            const edge = edges.filter(([key,inside,scale,v]) => inside && Math.abs(r[key]-v)*scale < handleRadius)
                .sort((a,b) => Math.abs(r[a[0]]-a[3])*a[2] - Math.abs(r[b[0]]-b[3])*b[2])[0];
            if (edge) return {keys:[edge[0]], cursor:edge[0][0]==='x' ? 'ew-resize' : 'ns-resize'};
            const inset = Math.min(handleRadius + 3 * controlScreenScale(), Math.min(width, height)*.4);
            return inX && inY && Math.min((p.x-r.x1)*cr.width, (r.x2-p.x)*cr.width,
                (p.y-r.y1)*cr.height, (r.y2-p.y)*cr.height) >= inset ? {keys:[], cursor:'move'} : null;
        };
        const curveBoundsTarget = (box, p, cr) => {
            const width = (box.x2 - box.x1) * cr.width, height = (box.y2 - box.y1) * cr.height;
            const radius = Math.min(6 * controlScreenScale(), width / 4, height / 4);
            const x = (p.x - box.x1) * cr.width, y = (p.y - box.y1) * cr.height;
            const near = (u, v) => Math.max(Math.abs(u - x), Math.abs(v - y)) <= radius;
            for (const [xKey, edgeX] of [['x1', 0], ['x2', width]]) {
                for (const [yKey, edgeY] of [['y1', 0], ['y2', height]]) {
                    if (near(edgeX, edgeY)) {
                        return {keys:[xKey, yKey], cursor:xKey[1] === yKey[1] ? 'nwse-resize' : 'nesw-resize'};
                    }
                }
            }
            if (near(0, height / 2)) return {keys:['x1'], cursor:'ew-resize'};
            if (near(width, height / 2)) return {keys:['x2'], cursor:'ew-resize'};
            if (near(width / 2, 0)) return {keys:['y1'], cursor:'ns-resize'};
            if (near(width / 2, height)) return {keys:['y2'], cursor:'ns-resize'};
            const vertical = y >= -radius && y <= height + radius &&
                Math.min(Math.abs(x), Math.abs(x - width)) <= radius;
            const horizontal = x >= -radius && x <= width + radius &&
                Math.min(Math.abs(y), Math.abs(y - height)) <= radius;
            return vertical || horizontal ? {keys:[], cursor:'default'} : null;
        };
        const canMoveCurve = (curve, p, cr) => {
            if (!insideCurve(curve, p)) return false;
            const points = curvePoly(curve);
            const margin = 8 * controlScreenScale();
            return points.every(([x,y], i) => {
                const [u,v] = points[(i+1)%points.length];
                const dx = (u-x)*cr.width, dy = (v-y)*cr.height;
                const px = (p.x-x)*cr.width, py = (p.y-y)*cr.height;
                const t = Math.max(0, Math.min(1, (px*dx+py*dy)/(dx*dx+dy*dy || 1)));
                return Math.hypot(px-t*dx,py-t*dy) >= margin;
            });
        };
        const pinPosition = e => {
            const {x, y} = toImg(e), {imgW, imgH} = calcLayout();
            return [x / imgW, y / imgH, 2];
        };
        const savePins = points => {
            const tracks = state.trackingPins ||= {};
            const frames = tracks[state.trackId] ||= {};
            if (points.length) frames[state.frameIdx] = {manual: true, points};
            else delete frames[state.frameIdx];
            writeData();
            redraw();
        };
        const beginPinEdit = e => {
            if (!state.image || state.mode !== "manual" || state.curveDraft || state.trackingAreaDraft ||
                (e.button !== 0 && !(e.button === 2 && e.shiftKey))) return false;
            const points = [...currentPins()];
            if (!points.length && !e.shiftKey) return false;
            if (isNaturalTransitionFrame()) return false;
            const p = pinPosition(e), cr = canvas.getBoundingClientRect();
            let closest = 9 * controlScreenScale(), index = -1;
            points.forEach(([x, y], i) => {
                const distance = Math.hypot((x - p[0]) * cr.width, (y - p[1]) * cr.height);
                if (distance < closest) { closest = distance; index = i; }
            });
            if (!e.shiftKey) return index >= 0;
            if (index < 0 && (e.button !== 0 || p.slice(0, 2).some(v => v < 0 || v > 1) ||
                !visibleTrackRegions(state.trackId, state.frameIdx)[0])) return false;
            stopPlay();
            e.preventDefault();
            e.stopPropagation();
            if (e.button === 2) {
                suppressPreviewContextMenuUntil = Date.now() + 800;
                points.splice(index, 1);
                savePins(points);
                return true;
            }
            const adding = index < 0;
            if (adding && points.length >= 32) {
                trackingNotice("每帧最多添加 32 个跟踪点", "warn");
                return true;
            }
            if (adding) index = points.push(p) - 1;
            state.pinDrag = {points, index, adding, pointerId: e.pointerId, start: e};
            try { canvasWrapper.setPointerCapture(e.pointerId); } catch (_) {}
            drawActiveOverlay();
            return true;
        };
        const updateCurveCursor = () => {
            let cursor='crosshair', title='';
            let hover = null;
            if (curveHoverPointer && state.image && state.mode==='manual') {
                const cr=canvas.getBoundingClientRect();
                const p={x:(curveHoverPointer.clientX-cr.left)/cr.width,y:(curveHoverPointer.clientY-cr.top)/cr.height};
                const near=q=>Math.hypot((q.x-p.x)*cr.width,(q.y-p.y)*cr.height)<CURVE_CONTROL_HIT_RADIUS * controlScreenScale();
                const region = state.shapeSelected ? visibleTrackRegions(state.trackId, editFrame())[0] : null;
                const curve = state.curveDraft || region?.curve;
                const controls = curve?.length ? curveControls(curve, cr, controlScreenScale(), !state.curveDraft || curve.length >= 3) : null;
                const anchorIndex = controls?.anchors.findIndex(near) ?? -1;
                const handleIndex = controls?.handles.findIndex(near) ?? -1;
                const anchor = curve?.[anchorIndex];
                const bounds = !state.curveDraft && controls ? curveBoundsTarget(controls.box,p,cr) : null;
                if (state.curveDrag?.kind === 'bounds') {
                    cursor = state.curveDrag.cursor;
                } else if (state.rectDrag) {
                    const {keys, cursor: dragCursor} = state.rectDrag;
                    hover = keys.length ? {kind:"resize", keys} : {kind:"whole"};
                    cursor = dragCursor || "move";
                } else if (state.curveDrag) {
                    const {kind, i:index} = state.curveDrag;
                    hover = {kind:kind === "roundness" ? "handle" : kind, index};
                    cursor = "move";
                } else if (shiftAddDown && !state.pinDrag && state.mode === 'manual' &&
                    p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 &&
                    visibleTrackRegions(state.trackId, editFrame())[0]) {
                    // 按住 Shift：十字光标，便于精确选择加跟踪点的位置（Shift+左键落点）
                    cursor = "crosshair";
                } else if (bounds?.keys.length) {
                    cursor = bounds.cursor;
                } else if (anchor && curveAltDown && !state.curveDrag) {
                    const rounded=anchor.roundness === undefined ? isCurveCorner(anchor) : anchor.roundness === 0;
                    cursor=rounded?smoothCursor:cornerCursor;
                    title=rounded?'Alt 单击：恢复平滑曲线':'Alt 单击：转换为尖角';
                } else if (anchor || handleIndex >= 0) {
                    hover = anchor ? {kind:"anchor", index:anchorIndex} : {kind:"handle", index:handleIndex};
                    cursor = "move";
                }
                else if (bounds) {
                    cursor = bounds.cursor;
                } else if (!state.curveDraft) {
                    const rect = curve?.length ? null : rectDragTarget(region, p, cr);
                    if (rect?.keys.length) {
                        cursor=rect.cursor;
                        if (!curve) hover = {kind:"resize", keys:rect.keys};
                    } else if (rect || (curve && canMoveCurve(curve,p,cr))) {
                        cursor = "move";
                        hover = {kind:"whole"};
                    }
                    if (!rect) {
                        const r = visibleTrackRegions(state.trackId, editFrame())[0];
                        if (r && hitEditableRegion(r, p, cr)) cursor = 'pointer';
                        // 空白处按下即可整体移动当前遮罩：光标提示 move
                        else if (r && state.mode === 'manual' && (state.tool !== 'brush' || r.curve)) cursor = 'move';
                    }
                }
            }
            // The canvas has its own cursor style, so update both the image and its black border.
            canvasWrapper.style.cursor=cursor;
            canvas.style.cursor=cursor;
            canvasWrapper.title=title;
            if (JSON.stringify(state.controlHover) !== JSON.stringify(hover)) {
                state.controlHover = hover;
                drawActiveOverlay();
            }
        };
        canvasWrapper.addEventListener('pointerenter', e => {
            curveHoverPointer={clientX:e.clientX,clientY:e.clientY}; curveAltDown=e.altKey;
            shiftAddDown=e.shiftKey; updateCurveCursor();
            state.curvePreviewPointer = curveHoverPointer;
            if (state.curveDraft) drawActiveOverlay();
        });
        canvasWrapper.addEventListener('pointerleave', () => {
            state.curvePreviewPointer = curveHoverPointer = null;
            updateCurveCursor();
            if (state.curveDraft) drawActiveOverlay();
        });
        window.addEventListener('keydown', e => { if(e.key==='Alt') { if (_panelHover) e.preventDefault(); curveAltDown=true; updateCurveCursor(); }
            else if (e.key === 'Shift' && !shiftAddDown) { shiftAddDown = true; updateCurveCursor(); } });
        window.addEventListener('keyup', e => { if(e.key==='Alt') { curveAltDown=false; updateCurveCursor(); }
            else if (e.key === 'Shift') { shiftAddDown = false; updateCurveCursor(); } });
        window.addEventListener('blur', () => { curveAltDown=false; shiftAddDown=false; updateCurveCursor(); });
        const finishCurveDraft = () => {
            const curve = state.curveDraft;
            if (!curve || curve.length < 3) return;
            smoothCurve(curve, true);
            state.curveDraft = state.curveDrag = null;
            saveCurve(curve);
            updateCurveCursor();
            redraw();
        };
        canvasWrapper.addEventListener('pointerdown', (e) => {
            if (beginPinEdit(e)) return;
            beginMaskEdit(e);
        });
        function beginMaskEdit(e) {
            if (e.button === 2 && state.mode === 'manual' && state.curveDraft) {
                e.preventDefault();
                e.stopPropagation();
                suppressPreviewContextMenuUntil = Date.now() + 800;
                stopPlay();
                closeBarMenu();
                finishCurveDraft();
                return;
            }
            if (e.button === 2 && state.image && state.frames.length) {
                e.preventDefault();
                e.stopPropagation();
                const bounds = canvas.getBoundingClientRect();
                if (!bounds.width) return;
                previewScrub = {
                    pointerId: e.pointerId,
                    startX: e.clientX,
                    startY: e.clientY,
                    startFrame: state.frameIdx,
                    width: bounds.width,
                    frameSpan: Math.max(1, parseInt(scrubFramesInput.value, 10) || 10),
                };
                suppressPreviewContextMenuUntil = Date.now() + 800;
                try { canvasWrapper.setPointerCapture(e.pointerId); } catch (_) {}
                stopPlay();
                return;
            }
            stopPlay();
            if (!state.image) return;
            if (state.mode === 'off') return;   // 关：禁用框选
            if (e.button !== 0) return;
            try { canvasWrapper.setPointerCapture(e.pointerId); } catch (_) {}
            const c = toImg(e);
            if (state.trackingAreaDraft) {
                state.drawing = {start: c, x1: c.x, y1: c.y, x2: c.x, y2: c.y};
                return;
            }
            const frame = editFrame();
            if (!state.curveDraft && state.mode === 'manual') {
                const L=calcLayout(), cr=canvas.getBoundingClientRect();
                const p={x:c.x/L.imgW,y:c.y/L.imgH};
                const selectedVisible = visibleTrackRegions(state.trackId, frame)[0];
                const rectTarget = (state.tool !== "brush" || state.globalEdit)
                    ? rectDragTarget(selectedVisible, p, cr) : null;
                if (rectTarget) {
                    const target = rectTarget;
                    const region = promoteVisibleRegion(state.trackId);
                    if (region) {
                        state.shapeSelected = true;
                        if (!isImportedCurveTrack()) state.tool = "rect";
                        state.rectDrag = {
                            region,
                            keys: target.keys,
                            cursor: target.cursor,
                            start: p,
                            original: {...region},
                        };
                        refreshTrackBtns();
                        refreshToolBtn();
                        updateCurveCursor();
                        redraw();
                        return;
                    }
                }
                const hasCurrentKeyframe = !!state.manualKeyframes[state.trackId]?.[frame]?.length;
                const tids = [state.trackId];
                for (const tid of tids) {
                    if (tid===state.trackId && state.shapeSelected && state.manualKeyframes[tid]?.[frame]?.length) continue;
                    const visible=visibleTrackRegions(tid,frame)[0];
                    if (hasCurrentKeyframe && state.tool === 'brush' &&
                        visible && !visible.curve && !visible.poly) continue;
                    const target = rectDragTarget(visible,p,cr);
                    const selectedCurve = tid === state.trackId && state.shapeSelected ? visible?.curve : null;
                    const controls = selectedCurve?.length ? curveControls(selectedCurve, cr, controlScreenScale()) : null;
                    const bounds = controls && curveBoundsTarget(controls.box,p,cr);
                    const handle = controls && [...controls.anchors, ...controls.handles].some(point =>
                        Math.hypot((point.x-p.x)*cr.width, (point.y-p.y)*cr.height) <
                            CURVE_CONTROL_HIT_RADIUS * controlScreenScale());
                    if (bounds && !bounds.keys.length && !handle) return;
                    if (!visible || (!target && !handle && !bounds && !hitEditableRegion(visible,p,cr))) continue;
                    const promoted = !state.manualKeyframes[tid]?.[frame]?.length;
                    const r=promoteVisibleRegion(tid);
                    const curve=r.curve;
                    if (r) {
                        state.trackId=tid; state.shapeSelected=true;
                        state.tool = curve || isImportedCurveTrack(tid) ? "brush" : "rect";
                        if (!r.poly && !curve) {
                            if (target) state.rectDrag={
                                region:r, keys:target.keys, cursor:target.cursor, start:p,
                                original:{...r},
                            };
                        }
                        if (promoted && !state.globalEdit && !state.rectDrag && !curve) writeData();
                        if (selectedCurve) break;
                        if (curve && canMoveCurve(curve,p,cr)) state.curveDrag={curve,kind:'whole',p};
                        else if (curve && promoted && !state.globalEdit) writeData();
                        refreshTrackBtns(); refreshToolBtn(); updateCurveCursor(); redraw(); return;
                    }
                }
            }
            if (state.mode === "manual" &&
                !state.manualKeyframes[state.trackId]?.[frame]?.length &&
                visibleTrackRegions(state.trackId, frame).length) {
                // 插值/跟踪帧：空白处拖动时再提升为关键帧并整体移动（不拖就不落关键帧）
                const visible = visibleTrackRegions(state.trackId, frame)[0];
                if (visible && !visible.curve && !visible.poly && (state.tool !== 'brush' || state.globalEdit)) {
                    const L = calcLayout(), p = {x: c.x / L.imgW, y: c.y / L.imgH};
                    state.shapeSelected = true;
                    state.rectDrag = {region: null, keys: [], cursor: 'move', start: p,
                        original: {...visible}, pendingPromote: true};
                    updateCurveCursor(); redraw(); return;
                }
                return;
            }
            const region = state.manualKeyframes[state.trackId]?.[frame]?.[0];
            // An interpolated or tracked curve also occupies this frame, even before it is promoted.
            if (!state.curveDraft && !region) {
                const visible = visibleTrackRegions(state.trackId, frame)[0];
                if (visible?.curve || visible?.poly) return;
            }
            if (state.shapeSelected && state.tool !== 'brush' && !state.curveDraft && region && !region.poly) {
                const cr = canvas.getBoundingClientRect(), L = calcLayout();
                const p = {x:c.x/L.imgW, y:c.y/L.imgH};
                const target = rectDragTarget(region,p,cr);
                if (target) { state.rectDrag = {region, keys:target.keys, cursor:target.cursor, start:p, original:{...region}}; updateCurveCursor(); return; }
            }
            if (state.mode === "manual" && (state.curveDraft || (region?.curve && state.shapeSelected) ||
                (state.tool === "brush" && !region?.poly && !region?.curve))) {
                const L = calcLayout(), p = {x: c.x / L.imgW, y: c.y / L.imgH};
                const cr = canvas.getBoundingClientRect();
                const near = q => Math.hypot((q.x-p.x)*cr.width, (q.y-p.y)*cr.height) < CURVE_CONTROL_HIT_RADIUS * controlScreenScale();
                let curve = state.curveDraft || state.manualKeyframes[state.trackId]?.[frame]?.[0]?.curve;
                if (!e.altKey && state.curveDraft?.length >= 3 && near(curve[0])) {
                    smoothCurve(curve, true); state.curveDraft = null; saveCurve(curve); redraw(); return;
                }
                if (curve) {
                    // Anchors take priority over coincident handles. Alt-drag separates a handle.
                    const controls = curveControls(curve, cr, controlScreenScale(), !state.curveDraft || curve.length >= 3);
                    const target = state.curveDraft ? null : curveBoundsTarget(controls.box,p,cr);
                    for (let i = 0; i < curve.length; i++) {
                        if (!target?.keys.length && near(controls.anchors[i])) {
                            const kind = e.altKey ? (curve[i].roundness === undefined ? 'out' : 'roundness') : 'anchor';
                            state.curveDrag = {curve, i, kind, p, fresh:e.altKey, cornerClick:e.altKey};
                            return;
                        }
                    }
                    const i = controls.handles.findIndex(near);
                    if (i >= 0 && !target?.keys.length) {
                        state.curveDrag = {curve, i, kind:'roundness', p, handle:controls.handles[i]};
                        return;
                    }
                    if (target?.keys.length) {
                        state.curveDrag = {curve, kind:'bounds', p, box:controls.box, keys:target.keys, cursor:target.cursor};
                        updateCurveCursor();
                        return;
                    }
                    if (target) return;
                }
                if (!state.globalEdit && !state.curveDraft && curve?.length >= 2 && !e.altKey) {
                    const hit = hitCurveSegment(curve,p,cr.width,cr.height,!state.curveDraft);
                    if (hit) {
                        let i = hit.i + 1;
                        if (curve[hit.i].roundness !== undefined) {
                            const point = hit.point;
                            curve.splice(i, 0, {...point, in:{...point}, out:{...point}, roundness:0, auto:false});
                        } else i = splitCurveSegment(curve,hit.i,hit.t);
                        state.curveDrag={curve,i,kind:'anchor',p};
                        if (!state.curveDraft) saveCurve(curve);
                        redraw(); return;
                    }
                }
                if (!state.curveDraft && region?.curve) {
                    // 曲线轮廓：锚点/手柄/轮廓线都没命中时，按住即整体移动（含轮廓外空白处）
                    state.curveDrag={curve,kind:'whole',p,fresh:true}; updateCurveCursor(); redraw(); return;
                }
                if (!state.curveDraft) { curve = state.curveDraft = []; state.shapeSelected=true; }
                curve.push({...p, in:{...p}, out:{...p}, roundness:.25, auto:false});
                smoothCurve(curve, false);
                state.curveDrag = {curve, i:curve.length-1, kind:'roundness', p, fresh:true};
                redraw(); return;
            }
            if (state.mode === 'manual' && region) {
                // 空白处（框外任意位置）按住左键拖动：整体移动当前遮罩
                if (state.tool !== 'brush' || state.globalEdit) {
                    const L = calcLayout();
                    const p = {x: c.x / L.imgW, y: c.y / L.imgH};
                    state.shapeSelected = true;
                    state.rectDrag = {region, keys: [], cursor: 'move', start: p, original: {...region}};
                    updateCurveCursor(); redraw(); return;
                }
                return;
            }
            state.shapeSelected=true;
            state.drawing = { start: c, x1: c.x, y1: c.y, x2: c.x, y2: c.y };
        }

        const updateDrawingRect = e => {
            const drawing = state.drawing;
            const {x, y} = toImg(e);
            // 画框固定为自由矩形：不再用 Shift 锁定正方形
            Object.assign(drawing, {x1: drawing.start.x, y1: drawing.start.y, x2: x, y2: y});
        };

        canvasWrapper.addEventListener('pointermove', (e) => {
            if (state.pinDrag && state.pinDrag.pointerId === e.pointerId) {
                const drag = state.pinDrag;
                if (drag.adding && Math.hypot(e.clientX - drag.start.clientX, e.clientY - drag.start.clientY) > 4) {
                    // Shift+左键按下后拖出去，交给遮罩编辑（移动/调框），不再原地画点。
                    state.pinDrag = null;
                    beginMaskEdit(drag.start);
                } else {
                    drag.points[drag.index] = pinPosition(e).map((v, i) => i === 2 ? v : Math.max(0, Math.min(1, v)));
                    drag.moved = true;
                    drawActiveOverlay();
                    return;
                }
            }
            if (previewScrub?.pointerId === e.pointerId) return;
            curveHoverPointer={clientX:e.clientX,clientY:e.clientY}; curveAltDown=e.altKey;
            shiftAddDown=e.shiftKey;
            state.curvePreviewPointer = curveHoverPointer;
            updateCurveCursor();
            if (state.rectDrag) {
                const drag = state.rectDrag;
                let {region, keys, start, original} = drag, c = toImg(e), L = calcLayout();
                const dx = c.x/L.imgW-start.x, dy = c.y/L.imgH-start.y;
                if (!drag.moved) {
                    const cr = canvas.getBoundingClientRect();
                    if (Math.hypot(dx*cr.width, dy*cr.height) < 3) return;
                    drag.moved = true;
                }
                // 插值/跟踪帧的空白处拖动：确认真的在拖了才提升为关键帧
                if (drag.pendingPromote && !region) {
                    const promoted = promoteVisibleRegion(state.trackId);
                    if (!promoted) { state.rectDrag = null; return; }
                    region = drag.region = promoted;
                    original = drag.original = {...promoted};
                    drag.pendingPromote = false;
                }
                if (!keys.length) {
                    if (Number.isFinite(original.x1)) {
                        region.x1 = original.x1 + dx;
                        region.x2 = original.x2 + dx;
                        region.y1 = original.y1 + dy;
                        region.y2 = original.y2 + dy;
                    }
                    if (original.poly?.length) region.poly = original.poly.map(([x,y]) => [x+dx, y+dy]);
                } else if (e.altKey) {
                    const cx = (original.x1 + original.x2) / 2;
                    const cy = (original.y1 + original.y2) / 2;
                    const xKey = keys.find(key => key[0] === 'x');
                    const yKey = keys.find(key => key[0] === 'y');
                    // Alt 拖动角点：以矩形中心对称缩放（不再有 Shift 等比锁定）
                    const halfWidth = xKey ? Math.max(1, (original[xKey] + dx - cx) * L.imgW * (xKey === 'x1' ? -1 : 1))
                        : (original.x2 - original.x1) * L.imgW / 2;
                    const halfHeight = yKey ? Math.max(1, (original[yKey] + dy - cy) * L.imgH * (yKey === 'y1' ? -1 : 1))
                        : (original.y2 - original.y1) * L.imgH / 2;
                    const rx = halfWidth / L.imgW;
                    const ry = halfHeight / L.imgH;
                    Object.assign(region, {x1: cx - rx, x2: cx + rx, y1: cy - ry, y2: cy + ry});
                } else {
                    Object.assign(region, original);
                    for (const key of keys) {
                        region[key] = original[key] + (key[0] === 'x' ? dx : dy);
                    }
                }
                redraw(); return;
            }
            if (state.curveDrag) {
                const d = state.curveDrag, a = d.curve[d.i], c = toImg(e), L = calcLayout();
                if (!state.curveDraft) d.original ||= JSON.parse(JSON.stringify(d.curve));
                const p = {x:c.x/L.imgW, y:c.y/L.imgH};
                if (d.fresh) {
                    const cr = canvas.getBoundingClientRect();
                    if (Math.hypot((p.x-d.p.x)*cr.width,(p.y-d.p.y)*cr.height) < 3) return;
                    d.fresh = false; d.cornerClick = false;
                }
                if (!state.curveDraft && !d.preservedHandleDirections && (d.kind === 'whole' || d.kind === 'anchor')) {
                    const cr = canvas.getBoundingClientRect();
                    const {handles} = curveControls(d.curve, cr, controlScreenScale());
                        d.curve.forEach((node, i) => {
                            if (node.roundness !== undefined) {
                                node.lockedNormal ??= {x: handles[i].ux / cr.width, y: handles[i].uy / cr.height};
                            }
                        });
                    d.preservedHandleDirections = true;
                }
                if (d.kind === 'bounds') {
                    for (const key of d.keys) {
                        const axis = key[0];
                        const pivot = d.box[axis + (key[1] === '1' ? '2' : '1')];
                        const ratio = Math.max(.01, 1 + (p[axis]-d.p[axis]) / (d.box[key]-pivot));
                        (d.ratios ||= {})[key] = ratio;
                        d.curve.forEach((node, i) => {
                            const base = d.original[i];
                            node[axis] = pivot + (base[axis]-pivot)*ratio;
                            for (const side of ['in','out']) node[side][axis] = pivot + (base[side][axis]-pivot)*ratio;
                            node.auto = false;
                        });
                    }
                } else if (d.kind === 'roundness') {
                    const cr = canvas.getBoundingClientRect(), scale = controlScreenScale();
                    const handle = d.handle || curveControls(d.curve, cr, scale, !state.curveDraft || d.curve.length >= 3).handles[d.i];
                    const initial = d.initialPointer ||= d.p;
                    const delta = (p.x-initial.x)*cr.width*handle.ux + (p.y-initial.y)*cr.height*handle.uy;
                    if (a.roundness !== undefined) {
                        d.handle = handle;
                        d.initialRoundness ??= a.roundness;
                        a.roundness = Math.max(0, Math.min(.5, d.initialRoundness + delta/(52*scale)));
                    } else {
                    const base = d.original?.[d.i] || a;
                    const originalTangent = d.tangent ??= (Math.hypot((base.in.x-base.x)*cr.width,(base.in.y-base.y)*cr.height) +
                        Math.hypot((base.out.x-base.x)*cr.width,(base.out.y-base.y)*cr.height)) / 2;
                    d.handle = handle;
                    if (isImportedCurveTrack()) {
                        smoothImportedAnchor(d.curve, d.i);
                    } else {
                        a.auto = true;
                        smoothCurve(d.curve, !state.curveDraft);
                    }
                    const tangent = (Math.hypot((a.in.x-a.x)*cr.width,(a.in.y-a.y)*cr.height) +
                        Math.hypot((a.out.x-a.x)*cr.width,(a.out.y-a.y)*cr.height)) / 2;
                    const roundness = Math.max(0, Math.min(2, (originalTangent + delta)/Math.max(1, tangent)));
                    for (const side of ['in','out']) {
                        a[side].x = a.x + (a[side].x-a.x)*roundness;
                        a[side].y = a.y + (a[side].y-a.y)*roundness;
                    }
                    a.auto = false;
                    }
                } else if (d.kind === 'whole') {
                    const dx=p.x-d.p.x, dy=p.y-d.p.y;
                    for (const anchor of d.curve) {
                        for (const q of [anchor,anchor.in,anchor.out]) { q.x+=dx; q.y+=dy; }
                    }
                } else if (d.kind === 'anchor') {
                    const dx = (p.x - d.p.x) * .8, dy = (p.y - d.p.y) * .8;
                    if (!state.curveDraft && isImportedCurveTrack() && a.roundness === undefined) {
                        d.curve.forEach((node, i) => {
                            const base = d.original[i];
                            for (const side of ['in', 'out']) {
                                node[side] = {x:base[side].x + node.x - base.x, y:base[side].y + node.y - base.y};
                            }
                        });
                    }
                    for (const q of [a, a.in, a.out]) { q.x += dx; q.y += dy; }
                    if (!state.curveDraft && isImportedCurveTrack() && a.roundness === undefined && !isCurveCorner(a)) {
                        const turn = (a.in.x - a.x) * (a.out.y - a.y) - (a.in.y - a.y) * (a.out.x - a.x);
                        if (Math.abs(turn) > 1e-10) smoothImportedAnchor(d.curve, d.i);
                    }
                    if (state.curveDraft) smoothCurve(d.curve, false);
                } else {
                    a.auto = false;
                    a[d.kind] = {...p};
                    if (!e.altKey) a[d.kind === 'in' ? 'out' : 'in'] = {x:2*a.x-p.x, y:2*a.y-p.y};
                }
                if (d.kind !== 'bounds') d.p = p;
                if (!state.curveDraft) {
                    if (d.kind !== 'whole' && isImportedCurveTrack() && !d.curve.some(node => node.roundness !== undefined)) {
                        const cr = canvas.getBoundingClientRect();
                        limitImportedCurveHandles(d.curve, cr.width, cr.height);
                    }
                    const r = state.manualKeyframes[state.trackId]?.[editFrame()]?.[0];
                    if (r?.curve === d.curve) r.poly = curvePoly(d.curve);
                }
                redraw(); return;
            }
            if (!state.drawing) {
                if (state.curveDraft) drawActiveOverlay();
                return;
            }
            updateDrawingRect(e);
            // 方框实时预览走 overlay（黑边内可见、逐事件刷新跟手）
            drawActiveOverlay();
        });

        canvasWrapper.addEventListener('pointerup', (e) => {
            if (state.pinDrag && state.pinDrag.pointerId === e.pointerId) {
                const drag = state.pinDrag;
                state.pinDrag = null;
                if (drag.adding || drag.moved) savePins(drag.points);
                return;
            }
            if (previewScrub?.pointerId === e.pointerId) {
                previewScrub = null;
                return;
            }
            if (state.rectDrag) { finishRectDrag(); redraw(); return; }
            if (state.curveDrag) {
                const d = state.curveDrag, curve = d.curve;
                if (d.cornerClick) {
                    if (state.globalEdit && !state.curveDraft) d.original ||= JSON.parse(JSON.stringify(curve));
                    toggleCurveCorner(curve,d.i,!state.curveDraft);
                }
                state.curveDrag = null;
                if (!state.curveDraft) saveCurve(curve, d.original, d);
                updateCurveCursor(); redraw(); return;
            }
            if (state.globalEditPreview) {
                clearGlobalEditPreview();
                redraw();
            }
            if (!state.drawing) return;
            updateDrawingRect(e);
            const L = calcLayout();
            const r = {
                x1: Math.min(state.drawing.x1, state.drawing.x2) / L.imgW,
                y1: Math.min(state.drawing.y1, state.drawing.y2) / L.imgH,
                x2: Math.max(state.drawing.x1, state.drawing.x2) / L.imgW,
                y2: Math.max(state.drawing.y1, state.drawing.y2) / L.imgH,
            };
            if (state.trackingAreaDraft || state.mode !== "manual") {
                for (const edge of Object.keys(r)) r[edge] = Math.max(0, Math.min(1, r[edge]));
            }
            state.drawing = null;
            clearBrushOverlay();
            if (state.trackingAreaDraft) {
                const {track, frame} = state.trackingAreaDraft;
                state.trackingAreaDraft = null;
                if (r.x2 > r.x1 && r.y2 > r.y1) {
                    state.trackingAreas ||= {};
                    (state.trackingAreas[track] ||= {})[frame] = r;
                    writeData();
                }
                redraw();
                return;
            }
            if (!(r.x2 - r.x1 > 0.002 && r.y2 - r.y1 > 0.002)) return;   // 极小框忽略
            if (state.mode === "manual") {
                const tid = state.trackId;
                if (!state.manualKeyframes[tid]) state.manualKeyframes[tid] = {};
                state.manualKeyframes[tid][state.frameIdx] = [r];
            } else {
                state.detectRegions.push(r);
            }
            writeData();
            redraw();
            refreshTrackBtns();
        });

        const finishRectDrag = () => {
            if (!state.rectDrag) return;
            const {region: r, original} = state.rectDrag;
            if (!r) { state.rectDrag = null; return; }   // 空白处按下但未拖动：不提升关键帧、不落数据
            const edges = ["x1", "y1", "x2", "y2"];
            // 纯多边形轮廓（只有顶点、没有矩形字段）不参与矩形归一化，避免写入 NaN
            const hasRect = edges.every(edge => Number.isFinite(r[edge]) && Number.isFinite(original[edge]));
            if (hasRect) {
                if (r.x1 === r.x2) { r.x1 = original.x1; r.x2 = original.x2; }
                if (r.y1 === r.y2) { r.y1 = original.y1; r.y2 = original.y2; }
                [r.x1, r.x2] = [Math.min(r.x1,r.x2), Math.max(r.x1,r.x2)];
                [r.y1, r.y2] = [Math.min(r.y1,r.y2), Math.max(r.y1,r.y2)];
            }
            const changed = hasRect
                ? edges.some(edge => r[edge] !== original[edge])
                : JSON.stringify(r.poly) !== JSON.stringify(original.poly);
            if (changed) delete r.tracking_origin;
            if (state.globalEdit) {
                clearGlobalEditPreview();
                if (changed) {
                    for (const region of globalTrackRegions()) {
                        if (region === r || !region || region.curve || !edges.every(edge => Number.isFinite(region[edge]))) continue;
                        const previous = {...region};
                        for (const axis of ["x", "y"]) {
                            const low = axis + "1", high = axis + "2";
                            const width = original[high] - original[low];
                            const ratio = width > 0 ? (r[high] - r[low]) / width : 1;
                            const sizeDelta = (previous[high] - previous[low]) * (ratio - 1);
                            const anchor = Math.abs(r[high] - original[high]) + Math.abs(r[low] - original[low]);
                            const lowShare = anchor ? Math.abs(r[low] - original[low]) / anchor : 0;
                            const shift = ratio === 1 ? r[low] - original[low] : 0;
                            region[low] = previous[low] + shift - sizeDelta * lowShare;
                            region[high] = previous[high] + shift + sizeDelta * (1 - lowShare);
                        }
                        if (region.poly?.length === 4) {
                            region.poly = region.poly.map(([x, y], corner) => {
                                const horizontal = corner === 0 || corner === 3 ? "x1" : "x2";
                                const vertical = corner < 2 ? "y1" : "y2";
                                return [x + region[horizontal] - previous[horizontal], y + region[vertical] - previous[vertical]];
                            });
                        }
                        delete region.tracking_origin;
                    }
                    writeData();
                }
                state.rectDrag = null;
                refreshTrackBtns();
                updateCurveCursor();
                return;
            }
            const auto = state.autoTracking;
            const track = state.trackId;
            const frames = auto?.video_id === state.srcKey ? auto?.tracks?.[track] : null;
            if (hasRect && changed && frames) {
                const start = state.frameIdx;
                const keys = state.manualKeyframes[track];
                for (const direction of [-1, 1]) {
                    const transitionFrames = correctionSpan(keys, start, direction,
                        region => edges.every(edge => Number.isFinite(region[edge])));
                    const pending = [];
                    let anchor = null;
                    let distance = 0;
                    for (let frame = start + direction; frame >= 0 && frame < state.frames.length; frame += direction) {
                        distance++;
                        const manual = keys[frame]?.[0];
                        const tracked = frames[state.sampleIdx?.[frame] ?? frame];
                        const target = manual || tracked;
                        if (!target || !edges.every(edge => Number.isFinite(target[edge]))) break;
                        if (manual || (distance >= transitionFrames && tracked.tracking_reliable !== false)) {
                            anchor = target;
                            break;
                        }
                        pending.push(tracked);
                    }
                    const span = anchor ? distance : Math.max(transitionFrames, pending.length + 1);
                    const corrected = pending.map((tracked, index) => {
                        const t = (index + 1) / span;
                        const result = {};
                        for (const edge of edges) {
                            const base = tracked.tracking_reliable === false
                                ? original[edge] + ((anchor?.[edge] ?? original[edge]) - original[edge]) * t
                                : tracked[edge];
                            result[edge] = base + (r[edge] - original[edge]) * (1 - t);
                        }
                        return result;
                    });
                    for (let i = 0; i < pending.length; i++) {
                        const tracked = pending[i];
                        const next = corrected[i];
                        if (tracked.poly?.length === 4) {
                            tracked.poly = tracked.poly.map(([x, y], corner) => {
                                const horizontal = corner === 0 || corner === 3 ? "x1" : "x2";
                                const vertical = corner < 2 ? "y1" : "y2";
                                return [x + next[horizontal] - tracked[horizontal],
                                    y + next[vertical] - tracked[vertical]];
                            });
                        }
                        Object.assign(tracked, next, {manual_transition: true});
                    }
                }
            }
            state.rectDrag = null; writeData(); refreshTrackBtns(); updateCurveCursor();
        };
        canvasWrapper.addEventListener('pointercancel', () => {
            state.pinDrag = null;
            previewScrub = null;
            finishRectDrag();
            if (state.curveDrag && !state.curveDraft) saveCurve(state.curveDrag.curve, state.curveDrag.original, state.curveDrag);
            if (state.globalEditPreview) clearGlobalEditPreview();
            state.trackingAreaDraft = null;
            state.curveDrag = null; state.drawing = null; redraw();
        });
        const handleCurveRightClick = (e) => {
            closeBarMenu();
            if (!state.image || state.mode !== 'manual') return;
            if (state.curveDraft) {
                finishCurveDraft();
                return;
            }
            stopPlay();
            const frame = editFrame();
            const L = calcLayout(), c = toImg(e);
            const p = {x:c.x/L.imgW, y:c.y/L.imgH};
            const cr = canvas.getBoundingClientRect();
            const curve = state.shapeSelected && state.manualKeyframes[state.trackId]?.[frame]?.[0]?.curve;
            if (curve) {
                const distance = q => Math.hypot((q.x-p.x)*cr.width, (q.y-p.y)*cr.height);
                const {anchors, handles} = curveControls(curve, cr, controlScreenScale(), true);
                let closest = CURVE_CONTROL_HIT_RADIUS * controlScreenScale();
                let index = -1;
                for (let i = 0; i < curve.length; i++) {
                    const d = Math.min(distance(anchors[i]), distance(handles[i]));
                    if (d >= closest) continue;
                    closest = d;
                    index = i;
                }
                if (!state.globalEdit && index !== -1 && curve.length > 3) {
                    curve.splice(index, 1);
                    smoothCurve(curve, true);
                    saveCurve(curve);
                    updateCurveCursor();
                    redraw();
                    return;
                }
                if (index !== -1 || insideCurve(curve, p) ||
                    hitCurveSegment(curve, p, cr.width, cr.height, true)) {
                    if (state.fillEdges) return;
                    const track = state.trackId;
                    const keys = state.manualKeyframes[track];
                    showBarMenu(e.clientX, e.clientY, [{
                        label: "删除关键帧",
                        fn: () => {
                            if (state.fillEdges || keys[frame]?.[0]?.curve !== curve) return;
                            if (!removeManualKeyframe(track, frame)) return;
                            writeData();
                            refreshTrackBtns();
                            redraw();
                        },
                    }]);
                    return;
                }
            }
        };
        canvasWrapper.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!e.shiftKey) handleCurveRightClick(e);
        });

        // 滚轮事件转发给 ComfyUI 画布（预览区不拦截滚轮，保持画布缩放）
        const forwardWheel = (e) => {
            e.preventDefault();
            e.stopPropagation();
            if ((workspace || e.ctrlKey) && canvasWrapper.contains(e.target)) {
                if (!state.image || !e.deltaY) return;
                const zoom = Math.max(0.1, Math.min(8, view.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
                const bounds = canvas.getBoundingClientRect();
                const scale = previewScreenScale();
                const ratio = zoom / view.zoom;
                view.x += (e.clientX - bounds.left - bounds.width / 2) * (1 - ratio) / scale;
                view.y += (e.clientY - bounds.top - bounds.height / 2) * (1 - ratio) / scale;
                view.zoom = zoom;
                applyPreviewView();
                return;
            }
            if (workspace) return;
            const cvs = app.canvas?.canvas;
            if (cvs) {
                const ev = new WheelEvent('wheel', {
                    deltaX: e.deltaX, deltaY: e.deltaY,
                    deltaMode: e.deltaMode,
                    clientX: e.clientX, clientY: e.clientY,
                    bubbles: true, cancelable: true
                });
                cvs.dispatchEvent(ev);
            }
        };
        container.addEventListener('wheel', forwardWheel, { passive: false });

        let viewDrag = null;
        const previewScreenScale = () => canvasWrapper.getBoundingClientRect().width / canvasWrapper.offsetWidth || 1;
        function refreshResetViewButton() {
            const disabled = !state.image || (view.zoom === 1 && view.x === 0 && view.y === 0);
            resetViewBtn.setAttribute("aria-disabled", String(disabled));
            resetViewBtn.style.color = disabled ? "#888" : "#FFD700";
            resetViewBtn.style.cursor = disabled ? "default" : "pointer";
        }
        const applyPreviewView = () => {
            refreshResetViewButton();
            canvas.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
            drawActiveOverlay();
        };
        const resetPreviewView = () => {
            Object.assign(view, {zoom: 1, x: 0, y: 0});
            applyPreviewView();
        };
        canvasWrapper.addEventListener("pointerdown", e => {
            const pan = (e.ctrlKey && e.button === 0) || e.button === 1;
            if (!state.image || !pan || viewDrag ||
                state.drawing || state.rectDrag || state.curveDrag) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            stopPlay();
            canvasWrapper.setPointerCapture(e.pointerId);
            viewDrag = {id: e.pointerId, x: e.clientX, y: e.clientY, left: view.x, top: view.y};
            canvas.style.cursor = canvasWrapper.style.cursor = "move";
        }, true);
        canvasWrapper.addEventListener("pointermove", e => {
            if (viewDrag?.id !== e.pointerId) return;
            e.stopImmediatePropagation();
            const scale = previewScreenScale();
            view.x = viewDrag.left + (e.clientX - viewDrag.x) / scale;
            view.y = viewDrag.top + (e.clientY - viewDrag.y) / scale;
            applyPreviewView();
        }, true);
        const endViewDrag = e => {
            if (viewDrag?.id !== e.pointerId) return;
            e.stopImmediatePropagation();
            viewDrag = null;
            canvas.style.cursor = canvasWrapper.style.cursor = "crosshair";
        };
        for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) {
            canvasWrapper.addEventListener(event, endViewDrag, true);
        }

        const openWorkspace = () => {
            const parent = container.parentElement;
            if (workspace || !parent) return;
            closeBarMenu();
            const anchor = document.createComment("xzg-video-mask-workspace");
            parent.insertBefore(anchor, container);
            const overlay = document.createElement("div");
            overlay.dataset.xzgMaskTrackingWorkspace = "";
            overlay.style.cssText = "position:fixed;inset:0;z-index:1000000;display:flex;box-sizing:border-box;padding:14px;background:#0f1011;";
            overlay.addEventListener("pointerdown", e => e.stopPropagation());
            workspace = {anchor, overlay, style: container.style.cssText};
            overlay.appendChild(container);
            Object.assign(container.style, {height: "100%", flex: "1 1 auto", pointerEvents: "auto"});
            document.body.appendChild(overlay);
            updateFullscreenButton(true);
            syncSize();
            redraw();
        };
        const closeWorkspace = () => {
            if (!workspace) return;
            const {anchor, overlay, style} = workspace;
            workspace = null;
            closeBarMenu();
            stopPlay();
            _panelHover = false;
            if (anchor.isConnected) anchor.replaceWith(container);
            container.style.cssText = style;
            overlay.remove();
            updateFullscreenButton(false);
            if (container.isConnected) {
                resetPreviewView();
                syncSize();
                redraw();
            }
        };
        const onWorkspaceEscape = e => {
            if (!workspace || e.key !== "Escape" || document.querySelector(".xzg-empty-tracking-dialog[open]")) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            if (_barMenuEl) closeBarMenu();
            else if (state.curveDraft || state.curveDrag || state.rectDrag) cancelCurve();
            else closeWorkspace();
        };
        node.xzgOpenMaskTrackingFullscreen = openWorkspace;
        window.addEventListener("keydown", onWorkspaceEscape, true);
        chainCallback(node, "onRemoved", () => {
            delete node.xzgOpenMaskTrackingFullscreen;
            closeWorkspace();
            window.removeEventListener("keydown", onWorkspaceEscape, true);
        });

        // ---- 数据回写（{detect:[...], exclude:[...]}）----
        const undoHistory = [], redoHistory = [];
        const refreshEditHistory = () => {
            for (const [button, entries] of [[undoBtn, undoHistory], [redoBtn, redoHistory]]) {
                button.setAttribute("aria-disabled", String(!entries.length));
                button.style.cursor = entries.length ? "pointer" : "default";
                button.style.opacity = entries.length ? "1" : ".4";
            }
        };
        const resetEditHistory = () => {
            undoHistory.length = redoHistory.length = 0;
            refreshEditHistory();
        };
        const canUseMaskHistory = () => !trackingRequest && !state.curveDraft &&
            !state.curveDrag && !state.rectDrag && !state.drawing && !state.trackingAreaDraft;
        const maskHistoryUrl = "/xzg/manual-mask/history/shared";
        const requestMaskHistory = async (url, options) => {
            const response = await api.fetchApi(url, options);
            if (!response.ok) {
                const {error} = await response.json().catch(() => ({}));
                if (response.status === 400 && error === "无效的遮罩历史标识") {
                    throw new Error("当前 ComfyUI 后端尚未加载共享遮罩历史，请重启 ComfyUI 后端并刷新页面");
                }
                throw new Error(error || `遮罩历史读写失败（HTTP ${response.status}）`);
            }
            return response.json();
        };
        const storeMaskHistory = async entry => {
            const legacy = node.properties?.maskHistory;
            const versions = Array.isArray(legacy) ? legacy.slice(0, 10) : [];
            if (entry) versions.push(entry);
            if (!versions.length) return;
            await requestMaskHistory(maskHistoryUrl, {
                method: "POST",
                headers: {"Content-Type": "application/json"},
                body: JSON.stringify(versions),
            });
            if (node.properties.maskHistory === legacy && legacy) {
                delete node.properties.maskHistory;
                node.setDirtyCanvas?.(true, true);
            }
        };
        const saveMaskVersion = async data => {
            try {
                const videoId = JSON.parse(data)?.video_id;
                if (videoId) await storeMaskHistory({videoId, savedAt: Date.now(), data});
                else await storeMaskHistory();
            } catch (error) {
                trackingNotice(error.message, "warn");
            }
        };
        maskHistoryRecorders.set(node, saveMaskVersion);
        const openMaskHistory = async () => {
            if (!state.srcKey || !canUseMaskHistory()) {
                trackingNotice("请先加载视频并结束当前编辑或跟踪");
                return;
            }
            const videoId = state.srcKey;
            try {
                await storeMaskHistory();
                const url = `${maskHistoryUrl}?video=${encodeURIComponent(videoId)}`;
                const versions = await requestMaskHistory(url);
                if (state.srcKey !== videoId || !canUseMaskHistory()) return;
                if (!versions.length) {
                    trackingNotice("当前视频暂无历史版本。完成自动跟踪或运行工作流后会自动记录。");
                    return;
                }
                const items = versions.map(version => ({
                    label: `恢复 ${new Date(version.savedAt).toLocaleString(undefined, {hour12:false})}`,
                    fn: async () => {
                        const previous = dataWidget.value;
                        try {
                            const {data} = await requestMaskHistory(`${url}&version=${encodeURIComponent(version.id)}`);
                            if (state.srcKey !== videoId || !canUseMaskHistory() ||
                                dataWidget.value !== previous || previous === data) return;
                            undoHistory.push(previous || "{}");
                            if (undoHistory.length > 30) undoHistory.shift();
                            redoHistory.length = 0;
                            dataWidget.value = data;
                            trackUnlocked = new Set([1, state.trackId]);
                            readData();
                            refreshTrackBtns();
                            refreshEditHistory();
                            redraw();
                            node.setDirtyCanvas?.(true, true);
                        } catch (error) {
                            trackingNotice(error.message, "warn");
                        }
                    },
                }));
                const bounds = historyBtn.getBoundingClientRect();
                showBarMenu(bounds.left, bounds.bottom + 4, items);
            } catch (error) {
                trackingNotice(error.message, "warn");
            }
        };
        const stepEditHistory = direction => {
            if (trackingRequest || state.curveDrag || state.rectDrag || state.drawing) return;
            const [from, to] = direction < 0 ? [undoHistory, redoHistory] : [redoHistory, undoHistory];
            if (!from.length) return;
            to.push(dataWidget.value);
            dataWidget.value = from.pop();
            state.curveDraft = state.trackingAreaDraft = null;
            trackUnlocked = new Set([1, state.trackId]);
            extraSelectedTracks.clear();
            readData();
            refreshTrackBtns();
            refreshEditHistory();
            redraw();
            node.setDirtyCanvas?.(true, true);
        };
        const writeData = (record = true) => {
            if (!dataWidget) return;
            // 留空区间随关键帧重算：区间内新画的关键帧会把它切开，不会把内容一起吞掉
            for (const tid of Object.keys(state.emptyRanges)) setEmptyRanges(tid, state.emptyRanges[tid]);
            const data = { detect: state.detectRegions, exclude: state.excludeRegions, mode: state.mode, tool: state.tool, manual: state.manualKeyframes, fill_edges: state.fillEdges, sample_idx: state.sampleIdx || [] };
            for (const [tid, pairs] of Object.entries(state.hiddenTransitions)) {
                const keys = state.manualKeyframes[tid] || {};
                const frames = Object.keys(keys).map(Number).filter(f => keys[f]?.length).sort((a,b) => a-b);
                const valid = pairs.filter(([a,b]) => keys[a]?.length && frames[frames.indexOf(a)+1] === b);
                if (valid.length) state.hiddenTransitions[tid] = valid;
                else delete state.hiddenTransitions[tid];
            }
            if (Object.keys(state.hiddenTransitions).length) data.hidden_transitions = state.hiddenTransitions;
            if (!state.fillEdges && Object.keys(state.emptyRanges).length) data.empty = state.emptyRanges;
            data.track_ids = [...trackUnlocked].sort((a, b) => a - b);
            if (state.srcKey) data.video_id = state.srcKey;
            if (state.trackingAreas) data.tracking_areas = state.trackingAreas;
            if (Object.keys(state.trackingPins || {}).length) data.tracking_pins = state.trackingPins;
            if (Object.keys(state.autoTracking.tracks).length || Object.keys(state.autoTracking.external_tracks || {}).length) {
                data.auto_tracking = state.autoTracking;
            }
            const value = JSON.stringify(data);
            if (record && value !== dataWidget.value) {
                undoHistory.push(dataWidget.value || "{}");
                if (undoHistory.length > 30) undoHistory.shift();
                redoHistory.length = 0;
                refreshEditHistory();
            }
            dataWidget.value = value;
            // 不调 callback，避免画框时自动触发节点执行
            try { node.setDirtyCanvas(true, true); } catch (e) {}
        };

        // 恢复工作流已保存的区域（可反复调用：节点创建 / 执行 / 延迟兜底都会重新同步，
        // 保证前端视窗能看到与后端一致的检测/排除框，消除"刷新/重启后框不见了但仍生效"的不一致）
        const readData = () => {
            try {
                if (!dataWidget || !dataWidget.value) return;
                const d = JSON.parse(dataWidget.value);
                if (!d) return;
                state.detectRegions = Array.isArray(d.detect) ? d.detect.filter(v => v && typeof v.x1 === 'number') : [];
                state.excludeRegions = Array.isArray(d.exclude) ? d.exclude.filter(v => v && typeof v.x1 === 'number') : [];
                // 仅手工跟踪模式（旧版模式下拉已隐藏取消）
                state.mode = 'manual';
                state.tool = d.tool === "brush" ? "brush" : "rect";
                state.fillEdges = d.fill_edges !== false;
                refreshFillEdgesBtn();
                state.manualKeyframes = (d.manual && typeof d.manual === 'object') ? d.manual : {};
                state.emptyRanges = {};
                state.hiddenTransitions = d.hidden_transitions || {};
                if (state.fillEdges && d.empty) {
                    // 旧版本误将删除虚线写成留空，恢复两端之间的遮罩。
                    for (const [tid, ranges] of Object.entries(d.empty)) {
                        if (Array.isArray(ranges)) state.hiddenTransitions[tid] = ranges.map(([a,b]) => [a-1,b+1]);
                    }
                }
                if (!state.fillEdges && d.empty && typeof d.empty === 'object') {
                    for (const [tid, ranges] of Object.entries(d.empty)) {
                        if (Array.isArray(ranges) && ranges.length) setEmptyRanges(Number(tid), ranges);
                    }
                }
                state.autoTracking = d.auto_tracking?.tracks && typeof d.auto_tracking.tracks === 'object'
                    ? d.auto_tracking : {tracks: {}};
                let upgraded = false;
                for (const tid of Object.keys(state.autoTracking.external_tracks || {})) {
                    for (const region of Object.values(state.autoTracking.tracks[tid] || {})) {
                        if (upgradeImportedCurve(region)) upgraded = true;
                    }
                    for (const regions of Object.values(state.manualKeyframes[tid] || {})) {
                        if (!Array.isArray(regions)) continue;
                        for (const region of regions) {
                            if (upgradeImportedCurve(region)) upgraded = true;
                        }
                    }
                }
                if (upgraded) dataWidget.value = JSON.stringify(d);
                if (Array.isArray(d.track_ids)) {
                    trackUnlocked = new Set(d.track_ids.filter(tid => Number.isInteger(tid) && tid >= 1 && tid <= trackBtns.length));
                    populatedTrackIds().forEach(tid => trackUnlocked.add(tid));
                    if (!trackUnlocked.size) trackUnlocked.add(1);
                    if (!trackUnlocked.has(state.trackId)) state.trackId = Math.min(...trackUnlocked);
                } else {
                    // 老数据没有 track_ids：只保留真正有内容的轨道，避免恢复出多余的空轨道
                    trackUnlocked = new Set(populatedTrackIds());
                    if (!trackUnlocked.size) trackUnlocked.add(1);
                }
                // 旧数据里轨道编号可能跳号（例如只剩 5 号有内容）：恢复时压缩成 1..N，
                // 保证"只有一个遮罩就一定在 1 号轨道"，并把归一后的结果落回 widgets
                state.trackingAreas = d.tracking_areas || {};
                state.trackingPins = d.tracking_pins || {};
                state.pinDrag = null;
                if (normalizeTrackOrder()) writeData(false);
                refreshToolBtn();
                if (state.image) { try { syncSize(); } catch (e) {} redraw(); }
            } catch (e) {}
        };
        readData();
        refreshEditHistory();
        refreshFillEdgesBtn();

        // ---- 开关：控制框选可用性 ----
        const applySwitch = () => {
            stopPlay();
            const m = state.mode;
            const active = m !== "off";
            overlay.style.display = active ? "none" : "";
            hint.innerText = (m === "filter") ? "左键框选 (检测区)"
                           : (m === "manual") ? "框选 / 曲线打点；点击首点闭合，Esc 取消" : "未启用";
            runBtn.className = "xzg-wmdet-run-gold";
            updateRunBtn();
            if (!active) { if (state.detectRegions.length) { state.detectRegions = []; writeData(); } }
            syncSize();
            refreshTrackBtns();
            redraw();
        };
        // 初始化：固定手工跟踪模式（无模式下拉）
        state.mode = "manual";
        applySwitch();
        updateRunBtn();  // 初始化执行按钮颜色

        // ---- 绕过/静音状态跟随（与其他节点观感一致，且与画布着色零时差）----
        // 画布对 bypass(mode=4) 节点整体按 alpha=0.2 绘制（静音 mode=2 为 0.4，
        // 底色 NODE_BYPASS_BGCOLOR=#FF00FF），但 DOM 预览浮在 canvas 之上不受影响。
        // 这里按同样的透明度衰减整个预览区，让画布上节点自身的品红底色透出来。
        // 同步时机：挂在 node.onDrawForeground（节点每帧被绘制时触发）——画布着色
        // 与预览衰减同帧生效，无时差；带变更守卫避免每帧样式写入。
        let _lastTint = null;
        const applyModeTint = () => {
            const m = node.mode;
            const v = (m === 4) ? "0.2" : (m === 2) ? "0.4" : "";
            if (v !== _lastTint) { _lastTint = v; container.style.opacity = v; }
        };
        applyModeTint();
        chainCallback(node, "onDrawForeground", applyModeTint);
        const _tintTimer = setInterval(applyModeTint, 1000);  // 兜底：节点未被绘制时（如滚出视口）也能收敛
        chainCallback(node, "onRemoved", () => clearInterval(_tintTimer));

        // 旧工作流迁移：按标注 JSON 字符串的位置恢复 regions_data，
        // 避免过往控件顺序变化覆盖手工标注。
        chainCallback(node, "onConfigure", function () {
            readImportAnchors();
            try {
                const vals = this.widgets_values;
                if (!Array.isArray(vals)) return;
                // regions_data 是唯一的 JSON 字符串，以其位置判定格式
                let ri = vals.findIndex(v => typeof v === 'string' && v.length > 2 && v.indexOf('"manual"') >= 0);
                if (ri < 0) {
                    // 空标注兜底：按长度特征定位
                    if (typeof vals[1] === 'string') ri = 1;
                    else if (vals.length === 8 || vals.length === 9) ri = 7;
                    else if (vals.length === 5 || vals.length === 6) ri = 4;
                    else if (vals.length === 3 || vals.length === 4) ri = 2;
                }
                if (ri < 0) return;
                const byName = {};
                (this.widgets || []).forEach(w => { if (w && w.name) byName[w.name] = w; });
                const setW = (name, v) => {
                    if (byName[name] && v !== undefined) try { byName[name].value = v; } catch (e) {}
                };
                setW('model_name', '手工跟踪');          // 模式下拉已取消，占位值固定
                setW('regions_data', typeof vals[ri] === 'string' ? vals[ri] : '');
                resetEditHistory();
                try { readData(); } catch (e) {}   // 重映射后同步视窗标注
            } catch (e) {}
        });

        // ---- 接收预览帧（后端 execute 发来的视频采样帧）----
        let loadedPreview = "";
        let previewGeneration = 0;
        let pendingEmptyNotice = null;
        const revealEmptyNotice = () => {
            if (!pendingEmptyNotice) return;
            const message = pendingEmptyNotice;
            pendingEmptyNotice = null;
            requestAnimationFrame(() => requestAnimationFrame(() => {
                if (container.isConnected) showEmptyTrackingDialog(message);
            }));
        };
        const failedPreviewFrames = new Set();
        const loadPreviewFrame = (file, index, generation) => {
            failedPreviewFrames.delete(index);
            const img = new Image();
            img.onload = () => {
                if (generation !== previewGeneration) return;
                state.frames[index] = img;
                if (index === state.frameIdx) {
                    state.image = img;
                    syncSize();
                    redraw();
                    revealEmptyNotice();
                }
            };
            img.onerror = () => {
                if (generation !== previewGeneration) return;
                failedPreviewFrames.add(index);
                if (index === state.frameIdx) revealEmptyNotice();
            };
            img.src = getRealURL(file);
        };
        for (const surface of [tracker, canvasWrapper]) surface.classList.add("xzg-wmdet-dim");
        for (const controls of [colorTracks, right]) controls.classList.add("xzg-wmdet-dim-controls");
        trackingGroup.classList.add("xzg-wmdet-tracking-group");
        const trackingProgress = document.createElement("progress");
        trackingProgress.setAttribute("aria-label", "遮罩跟踪进度");
        trackingProgress.style.cssText = "position:absolute;inset:0 0 auto;width:100%;height:8px;z-index:32;accent-color:#30d158;pointer-events:none;";
        trackingProgress.hidden = true;
        canvasWrapper.appendChild(trackingProgress);
        const trackingNotice = (message, type = "info") => {
            app.extensionManager?.toast?.add({
                summary: "遮罩自动跟踪", detail: message, severity: type, life: 5000,
            });
        };
        function refreshTrackingButtons() {
            for (const control of [...trackBtns, addTrackBtn, soloBtn, fillEdgesBtn]) {
                control.setAttribute("aria-disabled", String(!state.image));
            }
            toolBtn.setAttribute("aria-disabled", String(!state.image || isImportedCurveTrack()));
            const editing = state.curveDraft || state.curveDrag || state.rectDrag || state.drawing;
            const trackData = [state.manualKeyframes, state.emptyRanges, state.trackingAreas, state.trackingPins,
                state.autoTracking?.tracks, state.autoTracking?.external_tracks];
            const hasTrackData = trackId => trackData.some(data =>
                Object.keys(data?.[trackId] ?? {}).length > 0);
            const selectedTracks = [state.trackId, ...extraSelectedTracks];
            const trackIds = trackData.flatMap(data => Object.keys(data ?? {}));
            const busy = Boolean(trackingRequest || editing || state.trackingAreaDraft);
            convertTrackBtn.setAttribute("aria-disabled", String(busy || !state.image || state.pinDrag ||
                !selectedTracks.some(tid => Object.keys(activeAutoTracks()[tid] || {}).length)));
            editScopeBtn.setAttribute("aria-disabled", String(!state.image || Boolean(trackingRequest || editing)));
            runBtn.setAttribute("aria-disabled", String(Boolean(queueingUpstream || trackingRequest)));
            clearCurBtn.setAttribute("aria-disabled", String(busy || !selectedTracks.some(hasTrackData)));
            scrubFramesInput.disabled = !state.image;
            scrubSensitivity.setAttribute("aria-disabled", String(!state.image));
            clearBtn.setAttribute("aria-disabled", String(!state.image || busy ||
                !(trackIds.some(hasTrackData) || trackUnlocked.size > 1)));
            historyBtn.setAttribute("aria-disabled", String(busy || !state.srcKey));
            const maskInput = node.inputs?.find(input => input.name === "external_mask");
            const importDisabled = maskInput?.link == null || Boolean(queueingUpstream || trackingRequest || editing);
            importMaskBtn.setAttribute("aria-disabled", String(importDisabled));
            importAnchorsInput.disabled = importDisabled;
            const canTrack = Boolean(previewFirstFrame && state.frames.length >= 2 &&
                visibleTrackRegions(state.trackId, state.frameIdx)[0]);
            const canGoBack = state.frameIdx > 0;
            const canGoForward = state.frameIdx < state.frames.length - 1;
            cloudTrackBtn.setAttribute("aria-disabled", String(busy || state.pinDrag != null || !canTrack ||
                !(canGoBack || canGoForward) || !visibleTrackRegions(state.trackId, state.frameIdx)[0]?.curve?.length));
            for (const [index, [direction]] of trackDirections.entries()) {
                const hasFrames = direction < 0 ? canGoBack : direction > 0 ? canGoForward : canGoBack || canGoForward;
                autoTrackBtns[index].setAttribute("aria-disabled", String(Boolean(trackingRequest || editing || !canTrack || !hasFrames)));
            }
        }
        const trackingSpans = (direction, start, keys) => {
            if (isNaturalTransitionFrame(start)) return [];
            const spans = [];
            for (const step of direction ? [direction] : [-1, 1]) {
                let end = start;
                let checkedInterval = false;
                for (let frame = start + step; frame >= 0 && frame < state.frames.length; frame += step) {
                    if (keys[frame]?.length) {
                        // 仅把端点交给跟踪器做位置校正，关键帧本身不参与写入。
                        if (end !== start) end = frame;
                        break;
                    }
                    // 相邻关键帧之间共用一次判定，避开显式留空的帧。
                    if (!checkedInterval && !inEmptyRange(state.trackId, frame)) {
                        if (isNaturalTransitionFrame(frame)) {
                            end = start;
                            break;
                        }
                        checkedInterval = true;
                    }
                    end = frame;
                }
                if (end !== start) spans.push({step, end});
            }
            return spans;
        };
        const runMaskTracking = async (direction, cloud = false) => {
            const {trackId, frameIdx: start, srcKey: videoId} = state;
            const keys = state.manualKeyframes[trackId] || {};
            const source = visibleTrackRegions(trackId, start)[0];
            if (!previewFirstFrame || state.frames.length < 2) {
                trackingNotice("请先加载至少两帧视频", "warn");
                return;
            }
            if (!source) {
                trackingNotice("请在当前轨道画好遮罩，再从这一帧开始跟踪", "warn");
                return;
            }
            if (cloud && !source.curve?.length) return;
            const spans = trackingSpans(direction, start, keys);
            if (!spans.length) {
                trackingNotice("该方向没有可跟踪的帧，已保留关键帧和自然过渡");
                return;
            }
            const area = state.trackingAreas?.[trackId]?.[start];
            const corners = ({x1, y1, x2, y2}) => [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
            const outline = source.poly || corners(source);
            const pins = cloud ? [] : currentPins().filter(p => p[2] !== 0).map(([x, y]) => [x, y]);
            if (!cloud && !pins.length && currentPins().length) {
                trackingNotice("跟踪点已全部丢失，请按住 Shift+左键拖动红点修正位置，或清空跟踪点", "warn");
                return;
            }
            const polygon = !cloud && area && !pins.length ? corners(area) : outline;
            const generation = previewGeneration;
            const snapshot = dataWidget.value;
            const controller = new AbortController();
            trackingRequest = controller;
            const buttonIndex = trackDirections.findIndex(([step]) => step === direction);
            const button = cloud ? cloudTrackBtn : autoTrackBtns[buttonIndex];
            const total = spans.reduce((sum, span) => sum + Math.abs(span.end - start), 0);
            const updateProgress = processed => {
                trackingProgress.value = Math.max(trackingProgress.value, processed);
                button.textContent = `${Math.floor(100 * trackingProgress.value / total)}%`;
                button.setAttribute("aria-label", `遮罩跟踪进度 ${button.textContent}`);
            };
            const blockInteraction = e => {
                e.preventDefault();
                e.stopImmediatePropagation();
            };
            const blockedEvents = ["pointerdown", "pointermove", "pointerup", "mousedown", "mousemove",
                "mouseup", "click", "dblclick", "auxclick", "contextmenu", "wheel", "touchstart", "touchmove", "keyup"];
            let completed = 0;
            let progressTimer;
            try {
                for (const event of blockedEvents) {
                    window.addEventListener(event, blockInteraction, {capture: true, passive: false});
                }
                trackingProgress.max = total;
                trackingProgress.value = 0;
                updateProgress(0);
                trackingProgress.hidden = false;
                container.classList.add("xzg-wmdet-tracking");
                button.classList.add("xzg-wmdet-tracking-active");
                refreshTrackingButtons();
                closeBarMenu();
                stopTimelineDrag();
                stopPlay();
                const results = [];
                for (const {step, end} of spans) {
                    const offset = completed;
                    const job = Array.from(crypto.getRandomValues(new Uint8Array(16)),
                        byte => byte.toString(16).padStart(2, "0")).join("");
                    const poll = async () => {
                        try {
                            const response = await api.fetchApi(`/xzg/manual-mask/progress/${job}`,
                                {signal: controller.signal, cache: "no-store"});
                            if (response.ok) {
                                const {processed} = await response.json();
                                if (trackingRequest === controller && !controller.signal.aborted) {
                                    updateProgress(offset + processed);
                                }
                            }
                        } catch {}
                    };
                    progressTimer = setInterval(poll, 250);
                    const response = await api.fetchApi("/xzg/manual-mask/track", {
                        method: "POST",
                        headers: {"Content-Type": "application/json"},
                        body: JSON.stringify({video_id: videoId, first_frame: previewFirstFrame, start, end, polygon, job,
                            pins: pins.length ? pins : undefined, cloud: cloud || undefined}),
                        signal: controller.signal,
                    });
                    if (response.status === 404) throw new Error("请重启 ComfyUI 后端并重新加载视频");
                    const result = await response.json();
                    if (!response.ok) throw new Error(result.error || "跟踪请求失败");
                    if (pins.length && result.pins?.length !== result.transforms.length)
                        throw new Error("请重启 ComfyUI 后端以启用手动跟踪点");
                    if (cloud && result.cloud_frames?.length !== result.transforms.length)
                        throw new Error("请重启 ComfyUI 后端以启用云跟踪");
                    clearInterval(progressTimer);
                    completed += result.transforms.length;
                    updateProgress(completed);
                    results.push({step, end, result});
                    if (controller.signal.aborted || generation !== previewGeneration) return;
                }
                if (snapshot !== dataWidget.value) {
                    trackingNotice("遮罩已编辑，请从当前标注重新跟踪");
                    return;
                }
                const tracks = activeAutoTracks();
                if (!keys[start]?.length) {
                    keys[start] = [JSON.parse(JSON.stringify(source))];
                    if (start === 0) keys[start][0].tracking_origin = true;
                }
                state.manualKeyframes[trackId] = keys;
                const frames = tracks[trackId] ||= {};
                for (const {step, end, result} of results) {
                    const transforms = result.transforms;
                    for (let frame = start + step; frame !== end + step; frame += step) {
                        if (keys[frame]?.length) continue;
                        delete frames[state.sampleIdx[frame] ?? frame];
                        if (!cloud && !state.trackingPins?.[trackId]?.[frame]?.manual)
                            delete state.trackingPins?.[trackId]?.[frame];
                    }
                    const projectRegion = matrix => {
                        const evaluate = ([a, b, c], x, y) => a*x + b*y + c;
                        const weight = (x, y) => matrix[2] ? evaluate(matrix[2], x, y) : 1;
                        const weights = outline.map(point => weight(...point));
                        const minimum = Math.max(...weights) * .15;
                        if (weights.some(w => !Number.isFinite(w) || w <= 0 || w < minimum)) return null;
                        const map = (x, y) => [evaluate(matrix[0], x, y) / weight(x, y),
                            evaluate(matrix[1], x, y) / weight(x, y)];
                        const region = {poly: outline.map(point => map(...point))};
                        if (region.poly.some(point => point.some(v => !Number.isFinite(v)))) return null;
                        if (!source.poly) {
                            if (pins.length) {
                                const xs = region.poly.map(p => p[0]), ys = region.poly.map(p => p[1]);
                                return {x1: Math.min(...xs), y1: Math.min(...ys),
                                    x2: Math.max(...xs), y2: Math.max(...ys)};
                            }
                            const [cx, cy] = map((source.x1 + source.x2) / 2, (source.y1 + source.y2) / 2);
                            const scale = Math.sqrt(Math.abs(polySignedArea(region.poly)) /
                                Math.abs(polySignedArea(outline)));
                            if (!Number.isFinite(scale) || scale <= 0) return null;
                            const halfWidth = (source.x2 - source.x1) * scale / 2;
                            const halfHeight = (source.y2 - source.y1) * scale / 2;
                            return {x1: cx - halfWidth, y1: cy - halfHeight,
                                x2: cx + halfWidth, y2: cy + halfHeight};
                        }
                        if (source.curve?.every(q => [q, q.in, q.out].every(({x, y}) => {
                            const w = weight(x, y);
                            return w > 0 && w >= minimum && map(x, y).every(Number.isFinite);
                        }))) {
                            const point = ({x, y}) => {
                                const [u, v] = map(x, y);
                                return {x: u, y: v};
                            };
                            region.curve = source.curve.map(q => ({
                                ...q, ...point(q), in: point(q.in), out: point(q.out), auto: false,
                            }));
                        }
                        return region;
                    };
                    const anchor = transforms.length === Math.abs(end - start) && result.reliable?.at(-1) !== false
                        ? keys[end]?.[0] : null;
                    const projectedEnd = anchor ? projectRegion(transforms.at(-1)) : null;
                    const targetPoly = anchor && (anchor.poly || corners(anchor));
                    const endPoly = projectedEnd?.poly;
                    const aligned = endPoly && targetPoly.length === endPoly.length ? alignPoly(targetPoly, endPoly) : null;
                    const endCurve = projectedEnd?.curve;
                    const targetCurve = anchor?.curve;
                    const matchingCurves = endCurve && targetCurve?.length === endCurve.length;
                    const edges = ["x1", "y1", "x2", "y2"];
                    let lastRectangle = source;
                    transforms.forEach((matrix, index) => {
                        const frame = start + step * (index + 1);
                        if (keys[frame]?.length) return;
                        if (result.pins && !state.trackingPins[trackId][frame]?.manual) {
                            state.trackingPins[trackId][frame] = {points: result.pins[index]};
                        }
                        const region = result.reliable?.[index] === false ? null : projectRegion(matrix);
                        const frameKey = state.sampleIdx[frame] ?? frame;
                        if (!region) {
                            if (!source.poly) frames[frameKey] = {...lastRectangle, tracking_reliable: false};
                            return;
                        }
                        if (projectedEnd) {
                            const t = (index + 1) / transforms.length;
                            if (!region.poly) {
                                if (!anchor.poly) {
                                    for (const edge of edges) region[edge] += (anchor[edge] - projectedEnd[edge]) * t;
                                }
                            } else if (matchingCurves && region.curve) {
                                const shift = (point, from, to) => ({
                                    x: point.x + (to.x - from.x) * t,
                                    y: point.y + (to.y - from.y) * t,
                                });
                                region.curve = region.curve.map((node, i) => {
                                    const from = endCurve[i], to = targetCurve[i];
                                    const corrected = {...node, ...shift(node, from, to),
                                        in: shift(node.in, from.in, to.in), out: shift(node.out, from.out, to.out)};
                                    if (from.roundness !== undefined || to.roundness !== undefined) {
                                        corrected.roundness = (from.roundness ?? .25)
                                            + ((to.roundness ?? .25) - (from.roundness ?? .25)) * t;
                                    }
                                    return corrected;
                                });
                                region.poly = curvePoly(region.curve);
                            } else {
                                const sample = points => resamplePoly([...points, points[0]].map(([x,y]) => ({x,y})), 96);
                                const points = region.poly;
                                const baseline = aligned ? endPoly : sample(endPoly);
                                const target = aligned || alignPoly(sample(targetPoly), baseline);
                                region.poly = (aligned ? points : sample(points)).map(([x,y], i) => [
                                    x + (target[i][0] - baseline[i][0]) * t,
                                    y + (target[i][1] - baseline[i][1]) * t,
                                ]);
                                delete region.curve;
                            }
                        }
                        if (!source.poly) lastRectangle = region;
                        region.tracking_reliable = true;
                        frames[frameKey] = region;
                    });
                }
                state.autoTracking = {...state.autoTracking, video_id: videoId, tracks};
                if (pins.length && results.some(({result}) => result.reliable.includes(false)))
                    trackingNotice("部分帧跟踪失败，时间轴已淡化。可按住 Shift+左键拖动红点修正后继续跟踪。", "warn");
                writeData();
                if (cloud) {
                    const frames = new Map([[start, results[0].result.cloud_start]]);
                    for (const {step, result} of results) {
                        result.cloud_frames.forEach((points, index) => {
                            frames.set(start + step * (index + 1), points);
                        });
                    }
                    cloudPreview = {frames, trackId, generation, snapshot: dataWidget.value};
                }
                void saveMaskVersion(dataWidget.value);
                if (direction && state.trackId === trackId && state.frameIdx === start) {
                    showFrame(start + direction * results[0].result.transforms.length);
                } else redraw();
                await new Promise(resolve => setTimeout(resolve, 600));
            } catch (error) {
                if (!controller.signal.aborted) trackingNotice(error.message || "跟踪失败", "error");
            } finally {
                clearInterval(progressTimer);
                for (const event of blockedEvents) window.removeEventListener(event, blockInteraction, true);
                trackingRequest = null;
                trackingProgress.hidden = true;
                container.classList.remove("xzg-wmdet-tracking");
                button.classList.remove("xzg-wmdet-tracking-active");
                refreshTrackingButtons();
                if (cloud) button.textContent = "云跟踪";
                else button.innerHTML = trackingButtonIcon(direction);
                button.setAttribute("aria-label", cloud ? "云跟踪" : trackDirections[buttonIndex][1]);
            }
        };
        node.xzgStartMaskTracking = () => {
            if (trackingRequest || state.curveDraft || state.curveDrag || state.rectDrag ||
                state.drawing || state.trackingAreaDraft || state.pinDrag) return;
            runMaskTracking(0);
        };
        const resetEditScopeOnReconnect = () => {
            if (!state.globalEdit) return;
            if (state.curveDrag || state.rectDrag) cancelCurve();
            setGlobalEdit(false);
        };
        api.addEventListener("reconnected", resetEditScopeOnReconnect);
        chainCallback(node, "onRemoved", () => {
            api.removeEventListener("reconnected", resetEditScopeOnReconnect);
            delete node.xzgStartMaskTracking;
            trackingRequest?.abort();
        });
        const applyMaskImport = message => {
            const payload = message.mask_import?.[0];
            const request = pendingMaskImport;
            if (!request || payload?.id !== request.id) return;
            pendingMaskImport = null;
            if (trackingRequest || state.curveDraft || state.curveDrag || state.rectDrag || state.drawing) {
                trackingNotice("当前正在编辑或跟踪，请结束后重新导入遮罩", "warn");
                return;
            }
            const candidates = Object.entries(payload.tracks ?? (payload.regions ? {0: payload.regions} : {}))
                .filter(([, regions]) => Object.keys(regions).length);
            if (!candidates.length) {
                trackingNotice("外部遮罩中没有可转换的闭合轮廓", "warn");
                return;
            }
            const minFrames = 10;
            const imported = candidates.filter(([, regions]) => Object.keys(regions).length >= minFrames);
            const skipped = candidates.length - imported.length;
            if (!imported.length) {
                trackingNotice(`没有轨道达到 ${minFrames} 个有效帧，已保留现有遮罩`, "warn");
                return;
            }
            // 导入是「整体替换」语义：先把现有绘制内容（关键帧/曲线/留空/跟踪点/跟踪区域）
            // 和轨道全部清掉，再从外部遮罩重新铺一遍，避免旧框和新框叠在一起。
            state.detectRegions = [];
            state.excludeRegions = [];
            state.manualKeyframes = {};
            state.emptyRanges = {};
            state.hiddenTransitions = {};
            state.trackingAreas = {};
            state.trackingPins = {};
            state.autoTracking = {video_id: state.srcKey, tracks: {}, external_tracks: {}};
            state.drawing = state.curveDraft = state.curveDrag = state.rectDrag = null;
            state.pinDrag = null;
            state.trackingAreaDraft = null;
            trackUnlocked = new Set([1]);
            extraSelectedTracks.clear();
            state.trackId = 1;
            const tracks = {};
            const externalTracks = {...state.autoTracking.external_tracks};
            const dimensions = {
                width: payload.width || state.image?.naturalWidth || 1,
                height: payload.height || state.image?.naturalHeight || 1,
            };
            let firstTid = null;
            for (const [offset, regions] of imported) {
                const tid = Number(offset) % trackBtns.length + 1;   // 轨道已清空，直接从 1 号开始排
                if (firstTid === null) firstTid = tid;
                Object.values(regions).forEach(region => upgradeImportedCurve(region, dimensions));
                state.manualKeyframes[tid] ||= {};
                tracks[tid] = regions;
                externalTracks[tid] = true;
                trackUnlocked.add(tid);
            }
            state.autoTracking = {video_id: state.srcKey, tracks, external_tracks: externalTracks};
            // 导入后压缩编号：单个外部遮罩落在 1 号轨道，多轨道按内容顺序排成 1..N
            const importMap = normalizeTrackOrder();
            state.trackId = (importMap && firstTid !== null && importMap.get(firstTid)) || firstTid || state.trackId;
            state.tool = "brush";
            state.shapeSelected = true;
            refreshTrackBtns();
            writeData();
            redraw();
            if (skipped) trackingNotice(`已过滤 ${skipped} 条少于 ${minFrames} 个有效帧的轨道`);
        };
        let previewKey;
        let removed = false;
        const cacheKey = video => JSON.stringify([node.graph?.id, node.id, video]);
        const rememberPreview = () => {
            if (!previewKey || removed) return;
            const {frameIdx, trackId, viewStart, viewSpan} = state;
            trackingPreviews.delete(previewKey);
            trackingPreviews.set(previewKey, {
                preview_str: loadedPreview, frameIdx, trackId, viewStart, viewSpan,
                view: {...view},
                // 不让后台标签长期占用数百帧解码内存。
                frames: typeof WeakRef === "function" ? new WeakRef(state.frames) : null,
            });
            if (trackingPreviews.size > 24) trackingPreviews.delete(trackingPreviews.keys().next().value);
        };
        chainCallback(node, "onSerialize", rememberPreview);
        chainCallback(node, "onRemoved", () => {
            rememberPreview();
            removed = true;
            ++previewGeneration;
            stopPlay();
        });
        const receivePreview = (message, resume) => {
            if (removed) return;
            hideProgress();
            const pv = (Array.isArray(message.preview) ? message.preview[0] : message.preview) || {};
            if (!pv || !pv.preview_str) return;
            try {
            const pd0 = JSON.parse(pv.preview_str);
                const pd = (pd0 && pd0.frames) ? pd0.frames : pd0;
                if (Array.isArray(pd) && pd.length > 0) {
                    state.viewSpan = resume?.viewSpan ?? 0;
                    state.viewStart = resume?.viewStart ?? 0;
                    if (pv.preview_str === loadedPreview) {
                        state.image = state.frames[state.frameIdx] || null;
                        readData();
                        applyMaskImport(message);
                        syncSize();
                        drawKfBar();
                        redraw();
                        for (const index of failedPreviewFrames) {
                            loadPreviewFrame(pd[index], index, previewGeneration);
                        }
                        return;
                    }
                    stopPlay();
                    trackingRequest?.abort();
                    loadedPreview = pv.preview_str;
                    previewFirstFrame = pd[0]?.filename;
                    const generation = ++previewGeneration;
                    failedPreviewFrames.clear();
                    state.sampleIdx = pd0.sample_idx || [];
                    const newKey = pd0.video_id;
                    let saved = {};
                    try { saved = JSON.parse(dataWidget.value) || {}; } catch {}
                    const previousKey = saved.video_id || state.srcKey || saved.auto_tracking?.video_id;
                    // 总帧数与图片加载进度无关，关键帧刻度从载入开始就固定。
                    previewKey = newKey ? cacheKey(newKey) : null;
                    state.frames = resume?.frames?.deref() || new Array(pd.length);
                    state.frameIdx = resume?.frameIdx ?? 0;
                    state.image = state.frames[state.frameIdx] || null;
                    readData();
                    if (newKey && previousKey && newKey !== previousKey) {
                        clearRegions();
                        resetPreviewView();
                    }
                    if (newKey) {
                        state.srcKey = newKey;
                        if (saved.video_id !== newKey) {
                            writeData(false);
                            resetEditHistory();
                        }
                    }
                    applyMaskImport(message);
                    if (resume) {
                        if (trackUnlocked.has(resume.trackId)) state.trackId = resume.trackId;
                        Object.assign(view, resume.view);
                        applyPreviewView();
                        if (state.image) syncSize();
                    }
                    refreshTrackBtns();
                    redraw();
                    rememberPreview();
                    const current = state.frameIdx;
                    if (!state.image) loadPreviewFrame(pd[current], current, generation);
                    pd.forEach((file, index) => {
                        if (index !== current && !state.frames[index]) loadPreviewFrame(file, index, generation);
                    });
                    syncTimelineRange();   // 滑块 min/max 跟随时间轴窗口（新视频为全帧 0..N-1）
                    slider.value = current;
                    slider.disabled = pd.length < 2;
                    slider.style.opacity = pd.length < 2 ? "0.3" : "1";
                    slider.style.pointerEvents = pd.length < 2 ? "none" : "";
                    slider.style.cursor = pd.length < 2 ? "default" : "pointer";
                    frameInfo.innerText = `${current}/${pd.length - 1}`;
                    // 帧号文本宽度固定：按最大帧号位数预留（如 120 帧 → "i/120" 最多 7 字符）。
                    // 否则 38/120 → 100/120 两位变三位时文本变宽，挤压 flex:1 的滑条，
                    // 导致右侧播放条在拖动过程中变窄/位移。monospace 下 1ch = 一个字符宽。
                    const digits = String(Math.max(0, pd.length - 1)).length;
                    frameInfo.style.minWidth = `max(44px, ${(2 * digits + 1)}ch)`;
                    // 修复：加载视频后播放头默认不显示、要拖动一次才出现。
                    // 播放头由 ::-webkit-slider-thumb 伪元素绘制，仅用 JS 改 max/value
                    // 不会触发伪元素重绘（布局克隆/时序问题），首次拖动的值变化才触发原生重绘。
                    // 同步 display 往返 + 强制 reflow 让浏览器立即重绘滑块；
                    // 同时补画播放条横条/关键帧标记（onExecuted 原本不触发 drawKfBar，
                    // 若首帧 onload 时布局未稳定，横条会缺席到下一次 resize 才补上）。
                    requestAnimationFrame(() => {
                        slider.style.display = "none";
                        void slider.offsetHeight;   // 强制 reflow
                        slider.style.display = "";
                        try { drawKfBar(); } catch (e) {}
                    });
                    // 横条缺失修复：加载瞬间前端布局可能尚未稳定，drawKfBar 会以过期的
                    // slider.clientWidth 画出几乎零宽的横条，之后无尺寸变化就不再重画
                    //（拖动才会经 redraw→drawKfBar 补上）。这里错峰多次重画兜底。
                    [120, 300, 700].forEach((t) => setTimeout(() => { try { drawKfBar(); } catch (e) {} }, t));
                }
            } catch (e) {}
        };
        chainCallback(node, "onExecuted", message => receivePreview(message));
        const restorePreview = () => {
            if (removed || loadedPreview || !trackingPreviews.size) return;
            let video;
            try { video = JSON.parse(dataWidget.value)?.video_id; } catch { return; }
            const saved = video && trackingPreviews.get(cacheKey(video));
            if (saved) receivePreview({preview: saved}, saved);
        };
        chainCallback(node, "onConfigure", () => queueMicrotask(restorePreview));
        emptyTrackingViewers.set(node, detail => {
            receivePreview(detail);
            pendingEmptyNotice = detail.message;
            if (state.image || !state.frames.length) revealEmptyNotice();
        });

        // ---- 尺寸管理（方向1：高度单一来源 = 前端布局，同视频加载器模式）----
        // computeSize 占位已删除：_arrangeWidgets 走 computeLayoutSize 弹性分支，
        // minHeight 保底 + 吸收节点剩余空间；前端 DomWidget 组件为容器挂 h-full/w-full
        // 并按布局结果统一克隆定位/定尺寸。此处不再写 container.style.height
        //（旧 syncH 双写高度 + 定位随缩放换算，是"节点下方死区"的根源）。
        const MIN_PREVIEW_H = 238;
        // 为轨道、空遮罩开关、播放和清理按钮留出一行的宽度。
        const MIN_NODE_W = 940;
        // 本 DOM widget 顶部 y：优先用 LiteGraph 绘制时记录的 widget.y；
        // 否则自己累加前面可见 widget 的 computeSize 高度回退。（仅用于一次性初始尺寸）
        const measureTop = (sizeW) => {
            if (typeof widget.y === 'number' && isFinite(widget.y) && widget.y > 0) return widget.y;
            let top = 0;
            try {
                const idx = node.widgets.indexOf(widget);
                const limit = idx >= 0 ? idx : node.widgets.length;
                for (let i = 0; i < limit; i++) {
                    const w = node.widgets[i];
                    if (!w || w === dataWidget || w.hidden) continue;
                    if (typeof w.computeSize === 'function') {
                        const cs = w.computeSize(sizeW);
                        if (Array.isArray(cs) && cs[1] > 0) top += cs[1];
                    }
                }
            } catch (e) {}
            return top;
        };

        // 告知 ComfyUI 此 DOM widget 的最小高度（同视频加载器；
        // 删除 computeSize 占位后，此弹性分支才真正参与布局与空间分配）
        try { widget.computeLayoutSize = function () { return { minHeight: MIN_PREVIEW_H, minWidth: 0 }; }; } catch (e) {}

        // 初始把节点撑到足够高：参数区 + 最小视窗（仅建节点时一次性；此后高度由前端布局管理）
        const initW = Math.max(MIN_NODE_W, (node.size[0] || MIN_NODE_W));
        const initH = Math.max(MIN_PREVIEW_H + measureTop(initW) + 20, node.size[1] || 0);
        node.setSize([initW, initH]);

        // 画面适配：节点/布局尺寸变化时重算视频 contain 尺寸与播放条（不再写容器高度）
        const originalSetSize = node.setSize;
        node.setSize = function (size) {
            return originalSetSize.call(this, [Math.max(MIN_NODE_W, size[0]), size[1]]);
        };
        chainCallback(node, "onResize", () => {
            if (node.size[0] < MIN_NODE_W) node.size[0] = MIN_NODE_W;
            syncSize();
        });
        if (typeof ResizeObserver !== "undefined") {
            const toolbarResize = new ResizeObserver(() => {
                const available = toolbar.clientWidth - 24;
                if (available <= 0) return;
                const expansion = Math.min(1, Math.max(0, (available - MIN_NODE_W) / 1700));
                toolbar.style.setProperty("--toolbar-spacing", `${expansion * 30}px`);
                toolbar.style.setProperty("--toolbar-button-scale", String(1 + expansion));
                toolbarRow.style.zoom = "1";
                const needed = toolbarRow.scrollWidth;
                if (needed > available) {
                    toolbarRow.style.zoom = String((available - 1) / needed);
                }
            });
            for (const element of [toolbar, leadingTools, trailingTools]) toolbarResize.observe(element);
            chainCallback(node, "onRemoved", () => toolbarResize.disconnect());
        }
        // CSS transform/zoom 不触发 ResizeObserver。缩放后若保留旧位图，
        // 需重新生成清晰位图，并保留控制点随画布缩放后的尺寸。
        // 在 DOM 布局完成后同步实际显示几何，使静止与拖动采用同一绘制比例。
        let overlayGeometry = "", overlayWatchStopped = false, overlayWatchFrame = 0;
        const watchOverlayGeometry = () => {
            if (overlayWatchStopped) return;
            if (brushOverlay.isConnected) {
                const r = brushOverlay.getBoundingClientRect();
                const c = canvas.getBoundingClientRect();
                const geometry = [r.width, r.height, c.width, c.height,
                    c.left - r.left, c.top - r.top, window.devicePixelRatio].join(",");
                if (geometry !== overlayGeometry) {
                    overlayGeometry = geometry;
                    drawActiveOverlay();
                }
            }
            overlayWatchFrame = requestAnimationFrame(watchOverlayGeometry);
        };
        overlayWatchFrame = requestAnimationFrame(watchOverlayGeometry);
        chainCallback(node, "onRemoved", () => {
            overlayWatchStopped = true;
            cancelAnimationFrame(overlayWatchFrame);
        });
        if (typeof ResizeObserver !== "undefined") {
            try {
                const ro = new ResizeObserver(() => { try { syncSize(); } catch (e) {} });
                ro.observe(canvasWrapper);
                // 播放条几何自愈：tracker/滑块任何尺寸变化（执行后前端重排版、字体加载、
                // 帧号文本变宽等）都立即重画横条/关键帧标记，横条不再依赖拖动来“补画”
                const ro2 = new ResizeObserver(() => { try { drawKfBar(); } catch (e) {} });
                ro2.observe(tracker);
                ro2.observe(slider);
            } catch (e) {}
        }
        applySwitch();
        chainCallback(node, "onConnectionsChange", () => queueMicrotask(refreshTrackingButtons));
        refreshTrackingButtons();
        // 布局稳定后补画一次播放条横条/竖杠（首次布局宽为 0 时可能被跳过）
        setTimeout(() => { try { drawKfBar(); } catch (e) {} }, 250);
        // 延迟兜底：ComfyUI 加载工作流时 widget 值晚于 onNodeCreated 填充，
        // 到点再同步一次，确保视窗画出与后端一致的标注（持久化方案：刷新后恢复已画框）
        setTimeout(() => { if (!removed) { try { restorePreview(); readData(); applySwitch(); } catch (e) {} } }, 450);
        console.log("[小珠光视频遮罩手工跟踪] 视窗创建完成");
    } catch (err) {
        console.error("[小珠光视频遮罩手工跟踪] 视窗创建异常:", err);
    }
}

function showEmptyTrackingDialog(message) {
    document.querySelector(".xzg-empty-tracking-dialog")?.close();
    const dialog = document.createElement("dialog");
    dialog.className = "xzg-empty-tracking-dialog";
    dialog.setAttribute("aria-labelledby", "xzg-empty-tracking-title");
    dialog.style.cssText = "width:min(420px,85vw);padding:20px;background:#1c1c1e;color:#ddd;border:1px solid #56534b;border-radius:10px;box-shadow:0 12px 40px #0008;font:14px/1.5 sans-serif;";
    const title = document.createElement("h2");
    title.id = "xzg-empty-tracking-title";
    title.style.cssText = "margin:0 0 12px;color:#e2bc79;font-size:16px;";
    title.textContent = message;
    const hint = document.createElement("p");
    hint.style.margin = "0 0 18px";
    hint.textContent = "工作流已停止。请在跟踪器中绘制遮罩，再运行工作流。";
    const dismiss = document.createElement("button");
    dismiss.style.cssText = "display:block;margin-left:auto;padding:6px 14px;border:0;border-radius:4px;background:#d2ae72;color:#222;cursor:pointer;";
    dismiss.textContent = "知道了";
    dismiss.onclick = () => dialog.close();
    dialog.addEventListener("close", () => dialog.remove(), {once: true});
    dialog.append(title, hint, dismiss);
    document.body.appendChild(dialog);
    dialog.showModal();
    dismiss.focus();
}

// 注册水印检测节点：复用点编辑器已验证的加载机制（beforeRegisterNodeDef + onNodeCreated 链）
app.registerExtension({
    name: "Comfy.Xiaozhuguang.WatermarkDetect",
    setup() {
        const canvas = app.canvas;
        const showContextMenu = canvas?.processContextMenu;
        if (typeof showContextMenu !== "function") return;
        canvas.processContextMenu = function (node, event, ...rest) {
            if (node?.type === "VideoWatermarkDetector") {
                event?.preventDefault();
                return;
            }
            return showContextMenu.call(this, node, event, ...rest);
        };
    },
    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        if (nodeData.name !== "VideoWatermarkDetector") return;
        const displayName = "小珠光视频遮罩手工跟踪";
        const legacyTitles = new Set(["水印", "视频水印检测", "视频水印检测-小珠光", "小珠光视频水印检测", "VideoWatermarkDetector"]);
        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            if (!this.title || legacyTitles.has(this.title)) this.title = displayName;
            wm_applyLabels(this);
            wm_ensureViewer(this);
        });
        chainCallback(nodeType.prototype, "onConfigure", function () {
            if (!this.title || legacyTitles.has(this.title)) this.title = displayName;
            wm_applyLabels(this);
        });
    }
});

// 水印检测节点参数标签双语（中文 / English），不改后端参数名（工作流序列化不受影响）
const WM_LABEL_MAP = [
    ["model_name", "模型", "Model"],
    ["regions_data", "区域数据", "Regions data"],
];
function wm_applyLabels(node) {
    if (!node || !node.widgets) return;
    // 隐藏控件仍用于序列化，但其输入口会叠在图像端口附近。
    for (let i = (node.inputs?.length ?? 0) - 1; i >= 0; i--) {
        if (["model_name", "regions_data", "temporal_dilate", "color_index", "fps"].includes(node.inputs[i].name)) {
            node.removeInput(i);
        }
    }
    for (const w of node.widgets) {
        const hit = WM_LABEL_MAP.find(([name]) => name === w.name);
        if (hit) w.label = xzgT(hit[1], hit[2]);
    }
    const externalMask = node.inputs?.find(input => input.name === "external_mask");
    if (externalMask) externalMask.label = xzgT("外部遮罩", "External mask");
}

// 补建：工作流恢复时可能已有节点实例，稍后统一挂接
setTimeout(() => {
    try {
        const g = app.graph;
        if (g && g._nodes) g._nodes.forEach(n => { if (n.type === "VideoWatermarkDetector") { wm_applyLabels(n); wm_ensureViewer(n); } });
    } catch (e) {}
}, 300);
setTimeout(() => {
    try {
        const g = app.graph;
        if (g && g._nodes) g._nodes.forEach(n => { if (n.type === "VideoWatermarkDetector") { wm_applyLabels(n); wm_ensureViewer(n); } });
    } catch (e) {}
}, 1200);
