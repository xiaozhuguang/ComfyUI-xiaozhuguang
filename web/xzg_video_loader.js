import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { XiaozhuguangVideoPlayer } from "./xzg_video_player.js";
import { createDecoderPool } from "./xzg_frame_decoder.js";
import { xzgLang } from "./xzg_i18n.js";
import { xzgEnableCanvasPanOnSpace } from "./xzg_save_utils.js";

// 低内存版专用解码器池（B2）：LRU 上限 2，切换视频自动释放最久未用解码器的
// 文件缓冲/帧缓存/音频资源；与共享池/快剪池完全隔离，不影响原版加载器。
const lmDecoderPool = createDecoderPool(2);

// ═══════════════════════════════════════════════════════════════════════
// 双语标签翻译映射
// ═══════════════════════════════════════════════════════════════════════
const _LABEL_MAP = {
    "强制帧率": "Force FPS",
    "视频": "Video",
    "视频比例": "Aspect Ratio",
    "比例模式": "Ratio Mode",
    "自定义宽度": "Custom Width",
    "自定义高度": "Custom Height",
    "跳过帧数": "Skip Frames",
    "帧数上限": "Max Frames",
    "上传视频": "Upload Video",
    "边长模式": "Edge Mode",
    "边长尺寸": "Edge Size",
    "自定义比例": "Custom Ratio",
    "原始比例": "Original",
    "竖屏9:16": "Portrait 9:16",
    "竖屏3:4": "Portrait 3:4",
    "横屏16:9": "Landscape 16:9",
    "横屏4:3": "Landscape 4:3",
    "等比1:1": "Square 1:1",
    "裁剪(crop)": "Crop",
    "拉伸(fill)": "Stretch (Fill)",
    "留边(letterbox)": "Letterbox",
    "内存模式": "Memory Mode",
    "标准": "Standard",
    "低内存": "Low Memory",
    "长边": "Long Edge",
    "短边": "Short Edge",
    "宽度": "Width",
    "高度": "Height",
    "图像": "image",
    "音频": "audio",
    "视频信息": "video info",
    "单击视频播放或暂停/双击视频上传": "Click to play/pause | Double-click to upload",
};

function _tr(zh) {
    const lang = xzgLang();
    return (lang === "en" && _LABEL_MAP[zh]) ? _LABEL_MAP[zh] : zh;
}

const VIDEO_EXTS = ["webm", "mp4", "mkv", "gif", "mov", "avi", "flv", "wmv", "m4v", "mpg", "mpeg", "ts"];
const VIDEO_PREVIEW_WIDGET_NAME = "xzg_video_preview";
const VIDEO_PREVIEW_MIN_H = 100;
const VIDEO_PREVIEW_HINT_H = 24;
const VIDEO_PREVIEW_TOP_GAP = 1;

// 工作流恢复时，多个视频节点若同时初始化 WebCodecs 解码器会抢占主线程/GPU。
// 此队列只调度恢复首帧；用户主动选择/上传视频仍直接加载。
const _xzgVideoRestoreQueue = [];
let _xzgVideoRestoreRunning = false;

function _xzgEnqueueVideoRestore(task) {
    _xzgVideoRestoreQueue.push(task);
    if (_xzgVideoRestoreRunning) return;
    _xzgVideoRestoreRunning = true;
    void (async () => {
        while (_xzgVideoRestoreQueue.length) {
            const next = _xzgVideoRestoreQueue.shift();
            try { await next(); } catch (_) { /* 单节点恢复失败不阻塞后续节点 */ }
        }
        _xzgVideoRestoreRunning = false;
    })();
}

// ═══════════════════════════════════════════════════════════════════════
// 自定义数值 widget（VHS 同款方案：从源头创建 canvas 不认识的 widget 类型）
// ═══════════════════════════════════════════════════════════════════════
function _xzgWidgetNumberMouse(event, [x, y], node) {
    // 防御性检查：如果 widget 实际是 combo（有 options.values），显示下拉列表而非 prompt
    // 覆盖 onConfigure/requestAnimationFrame 时序窗口内 mouse handler 未及时更新的情况
    if (Array.isArray(this.options?.values) && this.options.values.length > 0) {
        if (event.type === 'pointerup' && !app.canvas._xzgValueDragged) {
            if (app.canvas) app.canvas._xzgBlockPrompt = true;
            _xzgShowComboDropdown(this, node, event);
            return true;
        }
        return true;
    }
    const widgetWidth = this._xzgDrawW || this.width || node.size[0];
    const oldValue = this.value;
    const step = this._xzgStep || 1;
    // 拖动时的量化步长：step>1（如自定义宽高 step=8）时 dragStep=1（流畅1像素/单位），否则与 step 相同
    // 也允许外部显式设置 widget._xzgDragStep 覆盖
    const dragStep = this._xzgDragStep ?? (step > 1 ? 1 : step);
    const min = this._xzgMin;
    const max = this._xzgMax;
    // 拖动时的上限（如果设置了 _xzgDragMax，则拖动时用它；输入框输入时用 _xzgMax）
    const dragMax = this._xzgDragMax != null ? this._xzgDragMax : max;

    const clamp = (v, useMax) => {
        const m = useMax != null ? useMax : max;
        if (min != null && v < min) v = min;
        if (m != null && v > m) v = m;
        return v;
    };

    if (event.type === 'pointermove') {
        if (event.deltaX) {
            let newValue = this.value + event.deltaX;
            // 拖动过程中按 dragStep 吸附（宽/高 step=8 时用 dragStep=1 保证流畅）
            if (dragStep > 0) {
                newValue = Math.round(newValue / dragStep) * dragStep;
            }
            // 浮点累加精度修正：极接近整数时归整
            if (Math.abs(newValue - Math.round(newValue)) < 1e-6) {
                newValue = Math.round(newValue);
            }
            this.value = clamp(newValue, dragMax);
            app.canvas._xzgValueDragged = true;
        }
    } else if (event.type === 'pointerup') {
        if (app.canvas._xzgValueDragged) {
            // 松手时按最终 step 吸附（宽高：1→8 倍数；跳过帧数/帧数上限：1→1；强制帧率：0.001→0.001）
            let newValue = this.value;
            if (step > 0) {
                newValue = Math.round(newValue / step) * step;
            }
            if (Math.abs(newValue - Math.round(newValue)) < 1e-6) {
                newValue = Math.round(newValue);
            }
            this.value = clamp(newValue, dragMax);
        } else {
            // 点击 → 弹输入框（输入时用 max）
            app.canvas._xzgAllowPrompt = true;
            app.canvas?.prompt?.(
                this.label || this.name,
                this.value,
                (v) => {
                    let nv = Number(v);
                    if (step > 0) {
                        nv = Math.round(nv / step) * step;
                    }
                    if (Math.abs(nv - Math.round(nv)) < 1e-6) {
                        nv = Math.round(nv);
                    }
                    this.value = clamp(nv, max);
                    if (this.callback) this.callback(this.value);
                    node.setDirtyCanvas?.(true, true);
                },
                event
            );
            return true;
        }
        app.canvas._xzgValueDragged = false;
    }

    if (oldValue !== this.value) {
        if (this.callback) this.callback(this.value);
        node.setDirtyCanvas?.(true, true);
    }
    return true;
}

// 带重置按钮的数值控件鼠标处理器（点击 × 一键归零）
function _xzgWidgetNumberWithResetMouse(event, [x, y], node) {
    // 防御性检查：combo widget 不走重置按钮逻辑，避免 stale _xzgResetRect 误触发
    if (Array.isArray(this.options?.values) && this.options.values.length > 0) {
        if (event.type === 'pointerup' && !app.canvas._xzgValueDragged) {
            if (app.canvas) app.canvas._xzgBlockPrompt = true;
            _xzgShowComboDropdown(this, node, event);
            return true;
        }
        return true;
    }
    if (event.type === 'pointerup' && !app.canvas._xzgValueDragged && this._xzgResetRect) {
        const [rx, ry, rw, rh] = this._xzgResetRect;
        if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) {
            this.value = 0;
            if (this.callback) this.callback(this.value);
            node.setDirtyCanvas?.(true, true);
            return true;
        }
    }
    // 悬停高亮
    if (event.type === 'pointermove' && this._xzgResetRect) {
        const [rx, ry, rw, rh] = this._xzgResetRect;
        const hover = x >= rx && x <= rx + rw && y >= ry && y <= ry + rh;
        if (hover !== this._xzgResetHover) {
            this._xzgResetHover = hover;
            node.setDirtyCanvas?.(true, true);
        }
    }
    return _xzgWidgetNumberMouse.call(this, event, [x, y], node);
}

export function _xzgVideoRowSize(width) {
    // Nodes 1 的布局会再加 4px，而实际绘制仍以 20px 行高进行。
    // 占位设为 16px 后，行距为 20px，18px 的圆角边框之间保留 2px。
    return [width, globalThis.LiteGraph?.vueNodesMode ? 20 : 16];
}

export function _xzgVideoRowLayout(ctx, node, width, y, H) {
    const canvas = ctx.canvas;
    const wrapper = canvas?.parentElement;
    if (canvas !== app.canvas?.canvas && canvas?.classList?.contains("cursor-crosshair")
        && wrapper?.clientWidth && wrapper?.clientHeight) {
        // Nodes 2 的控件使用独立画布。按真实行容器绘制，不能混用缓存行宽、
        // 节点宽度和视口缩放后的位图宽度，否则首次加载和缩放后边距会漂移。
        width = wrapper.clientWidth;
        H = wrapper.clientHeight;
        y = 0;
        canvas.style.width = width + "px";
        canvas.style.height = H + "px";
        if (canvas.width !== width * 2 || canvas.height !== H * 2) {
            canvas.width = width * 2;
            canvas.height = H * 2;
        }
        ctx.setTransform(2, 0, 0, 2, 0, 0);
        return [width, y, H];
    }
    const _nW = node?.size?.[0], _nH = node?.size?.[1];
    if (_nW != null && _nW > 0) width = Math.max(1, Math.min(width, _nW));
    if (_nH != null && _nH > 0) H = Math.max(1, Math.min(H, Math.max(0, _nH - y)));
    return [width, y, H];
}

function _xzgDrawWidget(ctx, node, width, y, H) {
    [width, y, H] = _xzgVideoRowLayout(ctx, node, width, y, H);
    this._xzgDrawW = width;
    // 记录 LiteGraph 实际计算的 y/H，供激光线等需要精确定位的元素使用
    // 解决节点 resize 后硬编码 yOffset 导致位置错乱的问题
    this._xzgLastY = y;
    this._xzgLastH = H;
    const pad = 16;
    const r = 6;
    const w = width - pad * 2;
    ctx.fillStyle = '#2a2a2a';
    ctx.beginPath();
    if (ctx.roundRect) { ctx.roundRect(pad, y + 1, w, H - 2, r); } else { ctx.rect(pad, y + 1, w, H - 2); }
    ctx.fill();
    ctx.strokeStyle = '#444';
    ctx.stroke();
    // 左侧：中文标签
    ctx.fillStyle = '#9ab';
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(this.label || this.name || '', pad + 6, y + H / 2);
    // 右侧：当前值（支持自定义颜色）
    // 拖动中：按 dragStep 显示（宽高 step=8 时 dragStep=1 → 流畅显示 1,2,3…）
    // 非拖动状态：按 step 显示（松手后为 8 的倍数 / step 的整数倍）
    const step = this._xzgStep || 1;
    const dragStep = this._xzgDragStep ?? (step > 1 ? 1 : step);
    const isDragging = !!app.canvas?._xzgValueDragged;
    const displayStep = isDragging ? dragStep : step;
    let displayValue = this.value;
    if (typeof displayValue === 'number' && !Number.isNaN(displayValue)) {
        if (displayStep > 0) {
            displayValue = Math.round(displayValue / displayStep) * displayStep;
        }
        if (Math.abs(displayValue - Math.round(displayValue)) < 1e-6) {
            displayValue = Math.round(displayValue);
        }
    }
    const valueText = String(displayValue);
    ctx.fillStyle = this._xzgValueColor || '#fff';
    ctx.font = '14px sans-serif';
    ctx.textAlign = 'right';
    let valueX = width - pad - 6;
    // 重置按钮（×），点击一键归零
    if (this._xzgShowReset) {
        valueX -= 18; // 左移留出按钮空间
        const btnR = 7;
        const btnCX = width - pad - 6 - btnR;
        const btnCY = y + H / 2;
        this._xzgResetRect = [btnCX - btnR, btnCY - btnR, btnR * 2, btnR * 2];
        // 暗灰色 × 符号
        ctx.strokeStyle = this._xzgResetHover ? '#888' : '#555';
        ctx.lineWidth = 2;
        const s = 4;
        ctx.beginPath();
        ctx.moveTo(btnCX - s, btnCY - s);
        ctx.lineTo(btnCX + s, btnCY + s);
        ctx.moveTo(btnCX + s, btnCY - s);
        ctx.lineTo(btnCX - s, btnCY + s);
        ctx.stroke();
    }
    // 绘制数值（恢复 fillStyle，防止重置按钮影响数值颜色）
    ctx.fillStyle = this._xzgValueColor || '#fff';
    ctx.fillText(valueText, valueX, y + H / 2);
}

// combo / button 同款圆角风格
function _xzgDrawComboWidget(ctx, node, width, y, H) {
    [width, y, H] = _xzgVideoRowLayout(ctx, node, width, y, H);
    this._xzgDrawW = width;
    this._xzgLastY = y;
    this._xzgLastH = H;
    const pad = 16, r = 6;
    const w = width - pad * 2;
    ctx.fillStyle = '#2a2a2a';
    ctx.beginPath();
    if (ctx.roundRect) { ctx.roundRect(pad, y + 1, w, H - 2, r); } else { ctx.rect(pad, y + 1, w, H - 2); }
    ctx.fill();
    ctx.strokeStyle = '#444';
    ctx.stroke();
    // 左侧标签（超长省略）
    ctx.fillStyle = '#9ab';
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const labelText = this.label || this.name || '';
    const labelMaxW = width - pad * 2 - 54; // 留出右侧值+箭头空间，再减3字符
    if (ctx.measureText(labelText).width > labelMaxW) {
        let truncated = labelText;
        while (ctx.measureText(truncated + '…').width > labelMaxW && truncated.length > 0) {
            truncated = truncated.slice(0, -1);
        }
        ctx.fillText(truncated + '…', pad + 6, y + H / 2);
    } else {
        ctx.fillText(labelText, pad + 6, y + H / 2);
    }
    if (this.type === 'toggle') {
        const enabled = !!this.value;
        const right = width - pad - 6;
        const cy = y + H / 2;
        ctx.fillStyle = enabled ? '#4c9b6a' : '#555';
        ctx.beginPath();
        ctx.roundRect(right - 30, cy - 6, 30, 12, 6);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.arc(enabled ? right - 6 : right - 24, cy, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'right';
        ctx.fillText(enabled ? '开启' : '关闭', right - 38, cy);
        return;
    }
    // 右侧：当前值（超长省略）
    const displayText = this._xzgDisplayVal ? this._xzgDisplayVal(String(this.value ?? '')) : String(this.value ?? '');
    ctx.fillStyle = '#fff';
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'right';
    const valMaxW = width - pad * 2 - 54;
    if (ctx.measureText(displayText).width > valMaxW) {
        let truncated = displayText;
        while (ctx.measureText(truncated + '…').width > valMaxW && truncated.length > 0) {
            truncated = truncated.slice(0, -1);
        }
        ctx.fillText(truncated + '…', width - pad - 16, y + H / 2);
    } else {
        ctx.fillText(displayText, width - pad - 16, y + H / 2);
    }
    // 右侧下拉箭头 ▼
    ctx.fillStyle = '#888';
    ctx.beginPath();
    const dx = width - pad - 8, dy = y + H / 2;
    ctx.moveTo(dx - 4, dy - 2);
    ctx.lineTo(dx + 4, dy - 2);
    ctx.lineTo(dx, dy + 3);
    ctx.closePath();
    ctx.fill();
}

// 强制帧率 combo 的 mouse 处理器：点击弹出下拉列表，禁止拖拽
function _xzgFpsComboMouse(event, [x, y], node) {
    if (event.type === 'pointerdown') {
        // 在 pointerdown 时就阻止 prompt，防止 LiteGraph 在 pointerup 后调用 prompt
        if (app.canvas) app.canvas._xzgBlockPrompt = true;
        // 安全网：如果 pointerup 没有触发 _xzgShowComboDropdown（如用户拖走），
        // 500ms 后自动恢复 _xzgBlockPrompt
        setTimeout(() => {
            if (!document.querySelector('.xzg-fps-dropdown') && app.canvas) {
                app.canvas._xzgBlockPrompt = false;
            }
        }, 500);
    }
    if (event.type === 'pointerup') {
        _xzgShowComboDropdown(this, node, event);
        return true;
    }
    return true;
}

const inputVideoHistoryKey = 'xzg.video-loader.input-history';
let inputVideoHistory = [];
try {
    const saved = JSON.parse(localStorage.getItem(inputVideoHistoryKey));
    if (Array.isArray(saved)) inputVideoHistory = saved;
} catch (_) {}

export function rememberInputVideo(name) {
    if (typeof name !== 'string' || /[\\/]/.test(name) || !isVideoFilename(name)) return;
    inputVideoHistory = [name, ...inputVideoHistory.filter((entry) => entry !== name)];
    try {
        localStorage.setItem(inputVideoHistoryKey, JSON.stringify(inputVideoHistory));
    } catch (_) {}
}

// 显示 combo 下拉列表（DOM 方式）
function _xzgShowComboDropdown(widget, node, event) {
    // 移除已有的下拉
    const old = document.querySelector('.xzg-fps-dropdown');
    if (old) old.remove();

    // 下拉打开期间阻止 LiteGraph 原生 prompt 弹出（避免 value 对话框与下拉同时出现）
    if (app.canvas) app.canvas._xzgBlockPrompt = true;

    const showVideoThumbnails = widget.name === '视频';
    let values = widget.options?.values || ["0", "16", "24", "25", "30", "60"];
    if (showVideoThumbnails) {
        const rank = new Map(inputVideoHistory.map((name, index) => [name, index]));
        values = [...values].sort((a, b) =>
            (rank.get(a) ?? rank.size) - (rank.get(b) ?? rank.size));
    }
    const canvasRect = app.canvas?.canvas?.getBoundingClientRect?.();
    if (!canvasRect) return;

    // 计算 widget 在屏幕上的位置
    let wx = event.clientX;
    let wy = event.clientY;
    if (!wx || !wy) {
        // fallback: 优先使用 _xzgDrawComboWidget 中记录的实际绘制位置
        const pad = 16;
        const scale = app.canvas.ds.scale;
        const offset = app.canvas.ds.offset;
        const nodeX = (node.pos?.[0] + offset[0]) * scale + canvasRect.left;
        const nodeY = (node.pos?.[1] + offset[1]) * scale + canvasRect.top;
        const lastY = widget._xzgLastY;
        const lastH = widget._xzgLastH ?? 20;
        const widgetY = (lastY != null)
            ? (nodeY + (lastY + lastH) * scale)
            : (() => {
                // 最终回退：用 computeSize 累加
                const widgetIdx = node.widgets?.indexOf(widget) ?? 0;
                return nodeY + (node.widgets?.slice(0, widgetIdx).reduce((s, w) => s + (w.computeSize?.(node.size[0])?.[1] || 20), 0) || 0) * scale;
            })();
        wx = nodeX + node.size[0] * scale - pad;
        wy = widgetY;
    }

    const dropdown = document.createElement('div');
    dropdown.className = 'xzg-fps-dropdown notranslate';
    dropdown.setAttribute('translate', 'no');
    dropdown.dataset.noTranslate = '1';
    dropdown.dataset.xzgFpsDropdown = '1';
    dropdown.style.cssText = `
        position: fixed; z-index: 99999;
        left: ${Math.max(4, wx - 60)}px; top: ${wy + 4}px;
        min-width: 80px;
        background: #2a2a2a; border: 1px solid #555; border-radius: 6px;
        padding: 4px 0; box-shadow: 0 4px 16px rgba(0,0,0,0.5);
    `;
    if (showVideoThumbnails) {
        const maxWidth = Math.min(420, window.innerWidth - 8);
        const maxHeight = Math.min(440, window.innerHeight - 8);
        Object.assign(dropdown.style, {
            left: `${Math.max(4, Math.min(wx - 60, window.innerWidth - maxWidth - 4))}px`,
            top: `${Math.max(4, Math.min(wy + 4, window.innerHeight - maxHeight - 4))}px`,
            width: `${maxWidth}px`,
            maxHeight: `${maxHeight}px`,
            boxSizing: 'border-box',
            overflowY: 'auto',
            overscrollBehavior: 'contain',
        });
        dropdown.addEventListener('wheel', (e) => e.stopPropagation());
    }

    const createdItems = [];
    values.forEach(v => {
        const item = document.createElement('div');
        item.className = 'notranslate';
        item.setAttribute('translate', 'no');
        item.dataset.noTranslate = '1';
        const displayText = widget._xzgDisplayVal ? widget._xzgDisplayVal(String(v)) : String(v);
        // 使用 dataset 缓存原始正确值，防止被外部 MutationObserver 篡改
        item.dataset.xzgRawValue = String(v);
        item.dataset.xzgDisplay = displayText;
        const label = document.createElement('span');
        label.textContent = displayText;
        createdItems.push({ el: label, expected: displayText });
        const selected = String(v) === String(widget.value);
        item.style.cssText = `
            padding: 4px 16px; cursor: pointer; font-size: 13px;
            color: ${selected ? '#FFD700' : '#ccc'};
            background: ${selected ? '#333' : 'transparent'};
        `;
        if (showVideoThumbnails) {
            item.style.cssText += 'display:flex;align-items:center;gap:10px;overflow-wrap:anywhere;';
            if (isVideoFilename(v)) {
                const thumb = document.createElement('img');
                thumb.alt = '';
                thumb.loading = 'lazy';
                thumb.decoding = 'async';
                thumb.style.cssText = 'width:72px;height:42px;flex:none;object-fit:contain;background:#171717;border-radius:4px;';
                thumb.addEventListener('error', () => { thumb.style.visibility = 'hidden'; }, { once: true });
                thumb.src = api.apiURL(`/xzg/video-loader/input-thumb?name=${encodeURIComponent(v)}`);
                item.appendChild(thumb);
            }
        }
        item.appendChild(label);
        item.onmouseenter = () => { item.style.background = '#444'; };
        item.onmouseleave = () => { item.style.background = selected ? '#333' : 'transparent'; };
        // 阻止 pointerdown 冒泡，防止关闭外部时误关
        item.addEventListener('pointerdown', (e) => e.stopPropagation());
        item.onclick = (e) => {
            e.stopPropagation();
            widget.value = v;
            if (widget.callback) widget.callback(v);
            if (showVideoThumbnails) rememberInputVideo(v);
            node.setDirtyCanvas?.(true, true);
            _closeDropdown();
        };
        dropdown.appendChild(item);
    });

    // 阻止 dropdown 本身的 pointerdown 冒泡
    dropdown.addEventListener('pointerdown', (e) => e.stopPropagation());

    // 关闭下拉并恢复 prompt 权限
    const _closeDropdown = () => {
        dropdown.remove();
        if (app.canvas) app.canvas._xzgBlockPrompt = false;
    };

    // 点击外部关闭（capture 阶段拦截，不受 LiteGraph stopPropagation 影响）
    const close = (e) => {
        if (!dropdown.contains(e.target)) {
            _closeDropdown();
            document.removeEventListener('pointerdown', close, true);
        }
    };
    document.addEventListener('pointerdown', close, true);

    document.body.appendChild(dropdown);

    // 兜底修复：防止 PromptAssistant 或其他使用 MutationObserver 的插件
    // 在 DOM append 后批量改写我们刚刚设置的 textContent（例如把 Custom 误改成"自定义节点"）
    // 分别在 0ms（微任务之后）、10ms、50ms 三重修正
    const repairIfTampered = () => {
        if (!document.body.contains(dropdown)) return;
        createdItems.forEach(({ el, expected }) => {
            if (el.textContent !== expected) {
                console.warn("[小珠光 dropdown] 检测到外部插件篡改下拉项文本，已修复:",
                    JSON.stringify(el.textContent), "->", JSON.stringify(expected));
                el.textContent = expected;
            }
        });
    };
    Promise.resolve().then(repairIfTampered);
    setTimeout(repairIfTampered, 10);
    setTimeout(repairIfTampered, 50);
}

export function _xzgDrawButtonWidget(ctx, node, width, y, H) {
    [width, y, H] = _xzgVideoRowLayout(ctx, node, width, y, H);
    const pad = 16, r = 6;
    const w = width - pad * 2;
    ctx.fillStyle = '#2a2a2a';
    ctx.beginPath();
    if (ctx.roundRect) { ctx.roundRect(pad, y + 1, w, H - 2, r); } else { ctx.rect(pad, y + 1, w, H - 2); }
    ctx.fill();
    ctx.strokeStyle = '#444';
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.font = '13px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(this.label || this.name || this.value || '', width / 2, y + H / 2);
}

// ═══════════════════════════════════════════════════════════════════════
// 激光引导线（参考小珠光编组激光引导线风格）
// ═══════════════════════════════════════════════════════════════════════
let _xzgLaserSvg = null;
let _xzgLaserRafId = null;

function _xzgShowLaserLine(widget, node) {
    _xzgHideLaserLine();

    const player = node._xzgVideoPlayer;
    if (!player) return;

    const isSkip = widget.name === '跳过帧数';
    const markerEl = isSkip ? player._loadRangeStart : player._loadRangeEnd;
    if (!markerEl || markerEl.style.display === 'none') return;

    const color = isSkip ? '#ef4444' : '#3b82f6';
    const glowFilter = `drop-shadow(0 0 4px ${color}88) drop-shadow(0 0 12px ${color}44)`;

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.style.cssText = "position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:100000;";
    svg.id = "xzg-video-loader-laser";

    // 计算控件数值区域屏幕位置（使用 widget 实际绘制位置，跟随节点 resize 变化）
    const getWidgetScreenPos = () => {
        const canvas = app.canvas;
        if (!canvas?.ds || !canvas?.canvas) return null;
        const canvasRect = canvas.canvas.getBoundingClientRect();
        const scale = canvas.ds.scale;
        const offset = canvas.ds.offset;

        // 节点右侧数值区域屏幕坐标（需加 offset 补偿画布平移）
        const valueX = (node.pos[0] + offset[0] + node.size[0] - 50) * scale + canvasRect.left;
        // Y: 优先使用 _xzgDrawWidget 中记录的实际绘制位置（精确跟随 resize）
        // 回退到硬编码值（首次绘制前或异常情况）
        const lastY = widget._xzgLastY;
        const lastH = widget._xzgLastH ?? 20;
        const yOffset = (lastY != null)
            ? (lastY + lastH / 2)
            : ((widget.name === '跳过帧数') ? 217 : 242);
        const sy = (node.pos[1] + offset[1] + yOffset) * scale + canvasRect.top;
        return { x1: valueX, y1: sy };
    };

    const drawLine = () => {
        const canvas = app.canvas;
        if (!canvas?.ds || !canvas?.canvas) return;

        // 获取起点位置（每次重绘重新计算，跟随画布移动/缩放）
        const startPos = getWidgetScreenPos();
        if (!startPos) return;

        // 终点：标记元素屏幕位置（每次重绘重新计算，跟随竖杠移动）
        const markerRect = markerEl.getBoundingClientRect();
        const x2 = markerRect.left + markerRect.width / 2;
        const y2 = markerRect.top + markerRect.height / 2;

        // 清空并重绘
        while (svg.firstChild) svg.removeChild(svg.firstChild);

        // 主线
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("x1", startPos.x1);
        line.setAttribute("y1", startPos.y1);
        line.setAttribute("x2", x2);
        line.setAttribute("y2", y2);
        line.setAttribute("stroke", color);
        line.setAttribute("stroke-width", "2");
        line.setAttribute("stroke-dasharray", "6 4");
        line.style.filter = glowFilter;
        const anim = document.createElementNS("http://www.w3.org/2000/svg", "animate");
        anim.setAttribute("attributeName", "stroke-dashoffset");
        anim.setAttribute("from", "0");
        anim.setAttribute("to", "20");
        anim.setAttribute("dur", "0.5s");
        anim.setAttribute("repeatCount", "indefinite");
        line.appendChild(anim);
        svg.appendChild(line);

        // 终点圆环
        const ring = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        ring.setAttribute("cx", x2);
        ring.setAttribute("cy", y2);
        ring.setAttribute("r", "6");
        ring.setAttribute("fill", "none");
        ring.setAttribute("stroke", color);
        ring.setAttribute("stroke-width", "2");
        ring.style.filter = glowFilter;
        const ringAnim = document.createElementNS("http://www.w3.org/2000/svg", "animate");
        ringAnim.setAttribute("attributeName", "r");
        ringAnim.setAttribute("values", "4;10;4");
        ringAnim.setAttribute("dur", "1s");
        ringAnim.setAttribute("repeatCount", "indefinite");
        ring.appendChild(ringAnim);
        const ringOpacity = document.createElementNS("http://www.w3.org/2000/svg", "animate");
        ringOpacity.setAttribute("attributeName", "opacity");
        ringOpacity.setAttribute("values", "1;0.3;1");
        ringOpacity.setAttribute("dur", "1s");
        ringOpacity.setAttribute("repeatCount", "indefinite");
        ring.appendChild(ringOpacity);
        svg.appendChild(ring);
    };

    drawLine();
    document.body.appendChild(svg);
    _xzgLaserSvg = svg;
    // 独立变量存储 rAF ID，函数引用保持不变 → 循环正确持续
    const loop = () => {
        drawLine();
        _xzgLaserRafId = requestAnimationFrame(loop);
    };
    _xzgLaserRafId = requestAnimationFrame(loop);
}

function _xzgHideLaserLine() {
    if (_xzgLaserRafId) {
        cancelAnimationFrame(_xzgLaserRafId);
        _xzgLaserRafId = null;
    }
    const svg = document.getElementById("xzg-video-loader-laser");
    if (svg) svg.remove();
    _xzgLaserSvg = null;
}

// 带激光引导线 + 重置按钮的数值控件鼠标处理器
function _xzgWidgetNumberWithLaserMouse(event, [x, y], node) {
    // 重置按钮点击
    if (event.type === 'pointerup' && !app.canvas._xzgValueDragged && this._xzgResetRect) {
        const [rx, ry, rw, rh] = this._xzgResetRect;
        if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) {
            this.value = 0;
            if (this.callback) this.callback(this.value);
            node.setDirtyCanvas?.(true, true);
            _xzgHideLaserLine();
            return true;
        }
    }
    // 悬停高亮
    if (event.type === 'pointermove' && this._xzgResetRect) {
        const [rx, ry, rw, rh] = this._xzgResetRect;
        const hover = x >= rx && x <= rx + rw && y >= ry && y <= ry + rh;
        if (hover !== this._xzgResetHover) {
            this._xzgResetHover = hover;
            node.setDirtyCanvas?.(true, true);
        }
    }

    const result = _xzgWidgetNumberMouse.call(this, event, [x, y], node);

    if (event.type === 'pointermove' && event.deltaX) {
        if (!_xzgLaserSvg) {
            _xzgShowLaserLine(this, node);
        }
    } else if (event.type === 'pointerup' || event.type === 'pointerleave') {
        _xzgHideLaserLine();
    }

    return result;
}

// 根据视频比例切换自定义宽度/高度的显示和行为
function _updateRatioWidgets(node) {
    const ratioWidget = node.widgets?.find(w => w.name === "视频比例");
    const wWidget = node.widgets?.find(w => w.name === "自定义宽度");
    const hWidget = node.widgets?.find(w => w.name === "自定义高度");
    if (!ratioWidget || !wWidget || !hWidget) return;

    const isRatio = ratioWidget.value !== "自定义比例";

    if (isRatio) {
        wWidget.options.values = ["1", "2", "3", "4"];
        wWidget._xzgDisplayVal = (v) => _tr(({1:"长边",2:"短边",3:"宽度",4:"高度"})[v] || v);
        wWidget.draw = _xzgDrawComboWidget;
        wWidget.mouse = _xzgFpsComboMouse;
        wWidget._xzgShowReset = false;
        wWidget.label = _tr("边长模式");
        if (wWidget.value < 1 || wWidget.value > 4) wWidget.value = "1";
        hWidget.label = _tr("边长尺寸");
        hWidget.draw = _xzgDrawWidget;
        hWidget.mouse = _xzgWidgetNumberMouse;
        hWidget._xzgShowReset = false;
    } else {
        wWidget.options.values = undefined;
        wWidget._xzgDisplayVal = undefined;
        wWidget.draw = _xzgDrawWidget;
        wWidget.mouse = _xzgWidgetNumberWithResetMouse;
        wWidget._xzgShowReset = true;
        wWidget.label = _tr("自定义宽度");
        // 仅在值无效（边长模式遗留的字符串，或负数）时重置为 0
        // 保留 configure 恢复的数值，避免切换工作流后宽高被冲掉
        if (typeof wWidget.value !== "number" || wWidget.value < 0) wWidget.value = 0;
        hWidget.draw = _xzgDrawWidget;
        hWidget.mouse = _xzgWidgetNumberWithResetMouse;
        hWidget._xzgShowReset = true;
        hWidget.label = _tr("自定义高度");
        if (typeof hWidget.value !== "number" || hWidget.value < 0) hWidget.value = 0;
    }
    node.setDirtyCanvas?.(true, true);
}

// 转为外部输入后仍保留原控件行；保留 converted-widget 类型及序列化逻辑。
function _xzgKeepConvertedWidgetVisible(widget, node) {
    if (widget._xzgKeepConvertedVisible) return;
    widget._xzgKeepConvertedVisible = true;
    const isExternal = () => widget.type === 'converted-widget' ||
        node.inputs?.some(input => input.name === widget.name && input.link != null);
    // 新前端在绘制前设置此状态，跳过自定义 draw，只留下输入插口。
    widget.connectionSuppressed = false;
    let draw = widget.draw;
    let mouse = widget.mouse;
    let computeSize = widget.computeSize;
    const drawVisible = function (ctx, ...args) {
        ctx.save();
        try {
            if (isExternal()) ctx.globalAlpha *= 0.65;
            return draw?.call(this, ctx, ...args);
        } finally {
            ctx.restore();
        }
    };
    const mouseVisible = function (...args) {
        if (isExternal()) return true;
        return mouse?.apply(this, args);
    };
    const sizeVisible = function (width) {
        if (isExternal()) return _xzgVideoRowSize(width);
        return computeSize?.call(this, width) ?? [width, 20];
    };
    // ComfyUI 转换时会将 draw/mouse/computeSize 替换为空函数和负高度。
    // 拦截这些隐藏操作，同时允许本节点继续切换数值/下拉框样式。
    Object.defineProperties(widget, {
        connectionSuppressed: {
            configurable: true,
            get: () => false,
            set(_) { /* 参数行保持可见，外部输入仍由连线提供。 */ },
        },
        draw: {
            configurable: true,
            get: () => drawVisible,
            set(value) {
                if (value !== drawVisible && (!isExternal() ||
                    value === _xzgDrawWidget || value === _xzgDrawComboWidget)) draw = value;
            },
        },
        mouse: {
            configurable: true,
            get: () => mouseVisible,
            set(value) { if (!isExternal() && value !== mouseVisible) mouse = value; },
        },
        computeSize: {
            configurable: true,
            get: () => sizeVisible,
            set(value) { if (!isExternal() && value !== sizeVisible) computeSize = value; },
        },
    });
}

// 统一应用所有 widget 的样式（圆角、颜色、重置按钮等），可重复调用
export function _applyWidgetStyles(node) {
    // 这些栏会随属性面板开/关改变绘制宽度（同「视频」栏修复）：
    // ComfyUI 会把 widget.width 写成面板侧行宽度，导致行绘制/交互命中区超出节点。
    // 这里统一将 width 定义为只读访问器，始终跟随节点实际宽度，忽略污染性写入。
    const _XRG_WIDGET_NAME_FIX = {
        '视频': 1, '上传视频': 1, '多视频队列': 1,
        '强制帧率': 1, '视频比例': 1, '比例模式': 1, '自定义宽度': 1,
        '自定义高度': 1, '跳过帧数': 1, '帧数上限': 1, '内存模式': 1,
        '旋转角度': 1,
    };
    for (const w of node.widgets || []) {
        if (w.name === VIDEO_PREVIEW_WIDGET_NAME) continue;
        if (_XRG_WIDGET_NAME_FIX[w.name] && !w._xzgWidthFixed) {
            w._xzgWidthFixed = true;
            Object.defineProperty(w, 'width', {
                configurable: true,
                get() { return node.size?.[0] || 0; },
                set(_) { /* 忽略外部写入，防止行绘制/命中区溢出节点 */ },
            });
        }
        if (w.name === '强制帧率') {
            w._xzgValueColor = '#FFD700';
            w._xzgShowReset = true;
            w.draw = _xzgDrawWidget;
            w.mouse = _xzgWidgetNumberWithResetMouse;
            w.label = _tr("强制帧率");
            // 拖动时每步 +1（流畅整数），松手/输入按 step=0.001 吸附精度
            w._xzgDragStep = 1;
        } else if (w.name === '视频') {
            w.draw = _xzgDrawComboWidget;
            w.label = _tr("视频");
        } else if (w.name === '视频比例') {
            w.draw = _xzgDrawComboWidget;
            w.mouse = _xzgFpsComboMouse;
            w.value = String(w.value ?? "自定义比例");
            w.options = w.options || {};
            w.options.values = ["自定义比例", "原始比例", "竖屏9:16", "竖屏3:4", "横屏16:9", "横屏4:3", "等比1:1"];
            w._xzgDisplayVal = (v) => _tr(String(v));
            w.label = _tr("视频比例");
        } else if (w.name === '比例模式') {
            w.draw = _xzgDrawComboWidget;
            w.mouse = _xzgFpsComboMouse;
            w.value = String(w.value ?? "裁剪(crop)");
            w.options = w.options || {};
            w.options.values = ["裁剪(crop)", "拉伸(fill)", "留边(letterbox)"];
            w._xzgDisplayVal = (v) => _tr(String(v));
            w.label = _tr("比例模式");
        } else if (w.name === '内存模式') {
            // 化神级「内存模式」（标准/低内存）：与视频比例/比例模式同款下拉；
            // values 兜底：极端情况下自定义 combo 提取不到值时下拉列表为空
            w.draw = _xzgDrawComboWidget;
            w.mouse = _xzgFpsComboMouse;
            w.value = String(w.value ?? "标准");
            w.options = w.options || {};
            if (!Array.isArray(w.options.values) || w.options.values.length === 0) {
                w.options.values = ["标准", "低内存"];
            }
            w._xzgDisplayVal = (v) => _tr(String(v));
            w.label = _tr("内存模式");
        } else if (w.name === '多视频队列') {
            w.draw = _xzgDrawComboWidget;
            delete w.mouse;
            w.label = "多视频队列";
        } else if (w.name === '上传视频') {
            w.draw = _xzgDrawButtonWidget;
            w.label = _tr("上传视频");
        } else if (w.name === '跳过帧数') {
            w._xzgValueColor = '#FF4444';
            w._xzgShowReset = true;
            w.draw = _xzgDrawWidget;
            w.mouse = _xzgWidgetNumberWithLaserMouse;
            w.label = _tr("跳过帧数");
        } else if (w.name === '帧数上限') {
            w._xzgValueColor = '#6699FF';
            w._xzgShowReset = true;
            w.draw = _xzgDrawWidget;
            w.mouse = _xzgWidgetNumberWithLaserMouse;
            w.label = _tr("帧数上限");
        } else if (w.name === '自定义宽度' || w.name === '自定义高度') {
            w._xzgValueColor = w._xzgValueColor || '#fff';
            w._xzgShowReset = true;
            w.draw = _xzgDrawWidget;
            w.mouse = _xzgWidgetNumberWithResetMouse;
            w.label = _tr(w.name);
        }
        if (w.draw === _xzgDrawWidget || w.draw === _xzgDrawComboWidget || w.draw === _xzgDrawButtonWidget) {
            w.computeSize = _xzgVideoRowSize;
        }
        if (w.draw === _xzgDrawWidget || w.draw === _xzgDrawComboWidget) {
            _xzgKeepConvertedWidgetVisible(w, node);
        }
    }
}

function _xzgFixVueWidgetGutter(node) {
    if (!globalThis.LiteGraph?.vueNodesMode) return;
    const id = String(node?.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!id || id === "-1") return;
    const styleId = `xzg-video-widget-gutter-${id}`;
    if (!document.getElementById(styleId)) {
        const style = document.createElement("style");
        style.id = styleId;
        style.textContent = `
        [data-node-id="${id}"] .lg-node-widgets {
            padding-left: 0 !important;
            padding-right: 0 !important;
            row-gap: 2px !important;
            /* 原生第一列给连接控件预留 12px。控件仍在左侧内边距内显示，
               列本身不再把所有自绘行和 DOM 预览向右推。 */
            grid-template-columns: 0 minmax(80px, min-content) minmax(125px, 1fr) !important;
        }
        [data-node-id="${id}"] .lg-node-widgets div:has(> canvas) {
            width: 100% !important;
            margin-left: 0 !important;
            margin-right: 0 !important;
            min-width: 0 !important;
            box-sizing: border-box;
            line-height: 0;
        }
        [data-node-id="${id}"] .lg-node-widgets div > canvas { display: block; }
        [data-node-id="${id}"] .xzg-video-preview-host {
            padding-left: 8px;
            padding-right: 8px;
        }
    `;
        document.head.appendChild(style);
    }

    if (node._xzgVideoVueLayout?.id === id) return;
    node._xzgVideoVueLayout?.dispose();
    const state = { id, frame: 0, settlingFrames: 2, disposed: false, mountObserver: null, resizeObserver: null };
    const redraw = () => {
        state.frame = 0;
        if (state.disposed || !globalThis.LiteGraph?.vueNodesMode) return;
        // WidgetLegacy 的首次绘制可能早于行宽 CSS 生效；DOM 挂载和布局稳定后
        // 重绘独立控件画布，避免一直保留创建时的宽度，直到用户手动 resize。
        for (const widget of node.widgets || []) {
            if (!widget.hidden) widget.triggerDraw?.();
        }
        node._xzgVideoPlayer?.resize?.();
        if (state.settlingFrames > 0) {
            state.settlingFrames--;
            schedule();
        }
    };
    const schedule = () => {
        if (!state.disposed && !state.frame) state.frame = requestAnimationFrame(redraw);
    };
    const watchLayout = () => {
        const grid = document.querySelector(`[data-node-id="${id}"] .lg-node-widgets`);
        if (!grid) return false;
        state.mountObserver?.disconnect();
        state.mountObserver = null;
        state.resizeObserver = new ResizeObserver(schedule);
        state.resizeObserver.observe(grid);
        schedule();
        return true;
    };
    state.dispose = () => {
        state.disposed = true;
        state.mountObserver?.disconnect();
        state.resizeObserver?.disconnect();
        if (state.frame) cancelAnimationFrame(state.frame);
        document.getElementById(styleId)?.remove();
    };
    node._xzgVideoVueLayout = state;
    if (!watchLayout()) {
        state.mountObserver = new MutationObserver(watchLayout);
        state.mountObserver.observe(document.body, { childList: true, subtree: true });
    }
}

export function _xzgCreateNumberWidget(node, inputName, inputData) {
    const opts = inputData[1] || {};
    const w = {
        name: inputName,
        type: 'number',
        value: opts.default ?? 0,
        options: {},
        _xzgStep: opts.step || 1,
        _xzgMin: opts.min,
        _xzgMax: opts.max,
        computeSize: _xzgVideoRowSize,
        draw: _xzgDrawWidget,
        mouse: _xzgWidgetNumberMouse,
        callback(v) { if (this._xzgCb) this._xzgCb(v); },
    };
    if (!node.widgets) node.widgets = [];
    node.widgets.push(w);
    return w;
}

// 自定义 combo widget：从源头创建，绕过 ComfyUI 原生 combo 渲染
// 完全使用小珠光圆角风格 draw + 自定义 DOM 下拉列表
// type 设为 'xzg_combo' 而非 'combo'，防止 LiteGraph processNodeWidgets 识别为原生 combo 弹出 <select>
export function _xzgCreateComboWidget(node, inputName, inputData) {
    // 兼容 ComfyUI 不同版本/前端的传参格式：
    //   1) 老版 object_info 原始格式：[values数组, options对象]
    //   2) V2 规格对象：{values: [...], ...}
    //   3) 新版前端（1.51+）addInputWidget：transformInputSpecV2ToV1 返回
    //      [widgetType字符串, V2规格对象]，下拉选项在 V2 规格 .options 字段，
    //      default/min/max 等在规格顶层 —— 不识别此格式会导致下拉列表为空
    let values = [];
    let opts = {};
    if (Array.isArray(inputData)) {
        if (Array.isArray(inputData[0])) {
            values = inputData[0];
            opts = inputData[1] || {};
        } else if (inputData[1] && typeof inputData[1] === 'object') {
            // [widgetType, V2规格]：values 在规格 .options（或 .values）
            const spec = inputData[1];
            if (Array.isArray(spec.options)) { values = spec.options; }
            else if (Array.isArray(spec.values)) { values = spec.values; }
            opts = spec;
        } else if (Array.isArray(inputData.values)) {
            values = inputData.values;
            opts = inputData;
        }
    } else if (inputData && typeof inputData === 'object') {
        if (Array.isArray(inputData.options)) values = inputData.options;
        else if (Array.isArray(inputData.values)) values = inputData.values;
        opts = inputData;
    }
    const w = {
        name: inputName,
        type: 'xzg_combo',
        value: opts.default != null ? opts.default : (values[0] != null ? values[0] : ""),
        options: { values: values },
        computeSize: _xzgVideoRowSize,
        draw: _xzgDrawComboWidget,
        mouse: _xzgFpsComboMouse,
        callback(v) { if (this._xzgCb) this._xzgCb(v); },
    };
    if (!node.widgets) node.widgets = [];
    node.widgets.push(w);
    return w;
}

// 拦截 canvas.prompt：拖拽后(canvas 自己调的)不弹框
function _xzgPatchCanvasPrompt() {
    if (app.canvas._xzgPromptPatched) return;
    const origPrompt = app.canvas.prompt;
    app.canvas.prompt = function () {
        // 自定义下拉打开期间，彻底阻止原生 prompt 弹出
        if (app.canvas._xzgBlockPrompt) return null;
        if (app.canvas._xzgAllowPrompt) {
            app.canvas._xzgAllowPrompt = false;
            app.canvas._xzgLastPromptMs = Date.now();
            return origPrompt.apply(this, arguments);
        }
        if (app.canvas._xzgValueDragged) {
            app.canvas._xzgValueDragged = false;
            return null;
        }
        if (app.canvas._xzgLastPromptMs && Date.now() - app.canvas._xzgLastPromptMs < 300) {
            return null;
        }
        return origPrompt.apply(this, arguments);
    };
    app.canvas._xzgPromptPatched = true;
}

function isVideoFilename(name) {
    if (!name) return false;
    const ext = name.split(".").pop().toLowerCase();
    return VIDEO_EXTS.includes(ext);
}

export function getVideoUrl(filename) {
    if (!filename || filename === "（不加载视频）") return "";
    let name = filename;
    let type = "input";
    let subfolder = "";
    const suffixes = [" [output]", " [input]", " [temp]"];
    for (const s of suffixes) {
        if (name.endsWith(s)) {
            type = s.trim().slice(1, -1);
            name = name.slice(0, -s.length);
            break;
        }
    }
    name = name.replace(/\\/g, "/");
    const separator = name.lastIndexOf("/");
    if (separator >= 0) {
        subfolder = name.slice(0, separator);
        name = name.slice(separator + 1);
    }
    const params = new URLSearchParams({ filename: name, type });
    if (subfolder) params.set("subfolder", subfolder);
    return `/view?${params.toString()}&rand=${Math.random()}`;
}

function _extractFilename(url) {
    try {
        const params = new URLSearchParams(new URL(url, location.origin).search);
        const name = params.get("filename");
        return name || "video.mp4";
    } catch (_) {
        return "video.mp4";
    }
}

// ═══════════════════════════════════════════════════════════════════════
// 分块上传（并发 + 重试 + 断点续传 + 1GB 限制）
// 比 Load Video UI 的改进：
//   1. 20MB 分块（Load Video UI 10MB）→ 请求数减半
//   2. 3 路并发上传（Load Video UI 顺序）→ 速度提升 ~3 倍
//   3. 每块 3 次重试（Load Video UI 无重试）→ 网络抖动不中断
//   4. 断点续传（Load Video UI 无续传）→ 中断后可恢复
//   5. 1GB 硬限制（Load Video UI 无限制）
// ═══════════════════════════════════════════════════════════════════════
const _XZG_VIDEO_CHUNK_SIZE = 20 * 1024 * 1024;   // 20MB 分块
const _XZG_VIDEO_MAX_SIZE = 1024 * 1024 * 1024;    // 1GB 限制
const _XZG_VIDEO_CONCURRENCY = 3;                   // 3 路并发
const _XZG_VIDEO_RETRY = 3;                         // 每块重试 3 次

function _xzgFormatSize(bytes) {
    if (bytes >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return bytes + ' B';
}

// 视频加载器专用提示弹窗（风格与音频加载器一致，不使用浏览器 alert）
function _xzgVideoAlert(message, title = "提示") {
    const existing = document.querySelector(".xzg-video-alert-overlay");
    if (existing) existing.remove();

    const overlay = document.createElement("div");
    overlay.className = "xzg-video-alert-overlay";
    overlay.style.cssText =
        "position:fixed;inset:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:99999;font-family:sans-serif;";
    overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };

    const dialog = document.createElement("div");
    dialog.style.cssText =
        "background:var(--comfy-menu-bg,#1e1e1e);color:#ddd;border-radius:10px;box-shadow:0 8px 32px rgba(0,0,0,0.5);width:420px;max-width:90vw;border:1px solid rgba(255,255,255,0.1);";
    dialog.onclick = (e) => e.stopPropagation();

    dialog.innerHTML = `
        <div style="padding:14px 18px;border-bottom:1px solid rgba(255,255,255,0.1);display:flex;justify-content:space-between;align-items:center;">
            <div style="font-size:14px;font-weight:bold;color:#FFD700;">${title}</div>
        </div>
        <div style="padding:14px 18px;font-size:12px;line-height:1.6;white-space:pre-wrap;">${message}</div>
        <div style="padding:12px 18px;border-top:1px solid rgba(255,255,255,0.1);display:flex;justify-content:flex-end;">
            <button class="xzg-video-alert-ok" style="padding:6px 16px;background:#FFD700;color:#333;border:none;border-radius:4px;cursor:pointer;font-size:12px;font-weight:bold;">知道了</button>
        </div>
    `;

    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const close = () => {
        document.removeEventListener("keydown", onKey, true);
        overlay.remove();
    };
    dialog.querySelector(".xzg-video-alert-ok").onclick = close;
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    const onKey = (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    };
    document.addEventListener("keydown", onKey, true);
}

// 上传单个分块（带重试）
async function _xzgUploadOneChunk(sessionId, chunkIndex, chunkOffset, chunkBlob) {
    const formData = new FormData();
    formData.append("session_id", sessionId);
    formData.append("chunk_index", chunkIndex);
    formData.append("chunk_offset", chunkOffset);
    formData.append("chunk", chunkBlob);

    for (let attempt = 0; attempt < _XZG_VIDEO_RETRY; attempt++) {
        try {
            // 重试时需要重新构造 FormData（blob 已被消费）
            const fd = attempt === 0 ? formData : new FormData([
                ["session_id", sessionId],
                ["chunk_index", String(chunkIndex)],
                ["chunk_offset", String(chunkOffset)],
                ["chunk", chunkBlob],
            ]);
            const resp = await api.fetchApi("/xzg/video_upload_chunk", { method: "POST", body: fd });
            if (resp.ok) {
                return await resp.json();
            }
            if (resp.status === 404) throw new Error("会话已过期");
            console.warn(`[小珠光] 分块 ${chunkIndex} 上传失败 (HTTP ${resp.status})，重试 ${attempt + 1}/${_XZG_VIDEO_RETRY}`);
        } catch (e) {
            console.warn(`[小珠光] 分块 ${chunkIndex} 上传异常:`, e.message, `，重试 ${attempt + 1}/${_XZG_VIDEO_RETRY}`);
        }
    }
    throw new Error(`分块 ${chunkIndex} 上传失败（已重试 ${_XZG_VIDEO_RETRY} 次）`);
}

// 小文件上传：使用 XHR（upload.onprogress 提供真实字节进度，fetch 无进度事件）
function _xzgUploadSmallFile(file, onBytes) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const body = new FormData();
        body.append("image", file);
        body.append("overwrite", "true");
        body.append("type", "input");
        xhr.open("POST", api.apiURL("/upload/image"));
        xhr.upload.onprogress = (ev) => {
            if (ev.lengthComputable) onBytes?.(ev.loaded, ev.total);
        };
        xhr.onload = () => {
            let data = null;
            try { data = JSON.parse(xhr.responseText); } catch (_) { /* 非 JSON 响应 */ }
            resolve({ status: xhr.status, data });
        };
        xhr.onerror = () => reject(new Error("网络错误"));
        xhr.onabort = () => reject(new Error("上传已取消"));
        xhr.send(body);
    });
}

// 并发上传所有分块
async function _xzgUploadAllChunks(file, sessionId, onProgress) {
    const totalChunks = Math.ceil(file.size / _XZG_VIDEO_CHUNK_SIZE);
    const chunks = [];
    for (let i = 0; i < totalChunks; i++) {
        const offset = i * _XZG_VIDEO_CHUNK_SIZE;
        const end = Math.min(offset + _XZG_VIDEO_CHUNK_SIZE, file.size);
        chunks.push({ index: i, offset, blob: file.slice(offset, end) });
    }

    // 进度按字节累计（而非块数）：最后一块往往远小于 20MB，按块数会导致进度跳变/不准确
    let uploadedBytes = 0;
    let queueIdx = 0;
    const finalResult = { filename: null };

    // 并发 worker
    async function worker() {
        while (queueIdx < chunks.length) {
            const chunk = chunks[queueIdx++];
            const result = await _xzgUploadOneChunk(sessionId, chunk.index, chunk.offset, chunk.blob);
            uploadedBytes += chunk.blob.size;
            if (onProgress) onProgress(uploadedBytes, file.size);
            if (result.status === "done") {
                finalResult.filename = result.filename;
            }
        }
    }

    // 启动 _XZG_VIDEO_CONCURRENCY 个 worker
    const workers = [];
    for (let i = 0; i < _XZG_VIDEO_CONCURRENCY; i++) {
        workers.push(worker());
    }
    await Promise.all(workers);

    // 如果最后一个分块不是由当前 worker 完成的，需要查询状态
    if (!finalResult.filename) {
        const statusResp = await api.fetchApi(`/xzg/video_upload_status?session_id=${sessionId}`);
        if (statusResp.ok) {
            const status = await statusResp.json();
            if (status.done) {
                finalResult.filename = status.filename;
            }
        }
    }

    return finalResult.filename;
}

async function uploadVideoFiles(files, onProgress) {
    const uploaded = [];
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    let doneBytes = 0;
    for (const file of files) {
        try {
            // 1GB 限制
            if (file.size > _XZG_VIDEO_MAX_SIZE) {
                _xzgVideoAlert(
                    `视频 "${file.name}"（${_xzgFormatSize(file.size)}）超过 1GB 限制。\n请压缩后再上传。`,
                    "上传失败"
                );
                continue;
            }

            let filename = null;

            if (file.size <= _XZG_VIDEO_CHUNK_SIZE) {
                // 小文件：走标准上传端点（XHR 以获得真实字节进度）
                const res = await _xzgUploadSmallFile(file, (loaded) => {
                    if (onProgress) onProgress(doneBytes + Math.min(loaded, file.size), totalBytes);
                });
                if (res.status === 200) {
                    if (res.data && res.data.name) filename = res.data.name;
                } else if (res.status === 413) {
                    _xzgVideoAlert(
                        `视频 "${file.name}" 超过服务器上传限制，请使用分块上传。`,
                        "上传失败"
                    );
                }
            } else {
                // 大文件：分块上传
                const totalChunks = Math.ceil(file.size / _XZG_VIDEO_CHUNK_SIZE);
                if (onProgress) onProgress(doneBytes, totalBytes);

                // 启动会话
                const startResp = await api.fetchApi("/xzg/video_upload_start", {
                    method: "POST",
                    body: JSON.stringify({
                        filename: file.name,
                        total_size: file.size,
                        total_chunks: totalChunks,
                        reuse_identical: true,
                    }),
                    headers: { "Content-Type": "application/json" },
                });

                if (!startResp.ok) {
                    const errData = await startResp.json().catch(() => ({}));
                    _xzgVideoAlert(
                        `视频上传启动失败: ${errData.error || startResp.statusText}`,
                        "上传失败"
                    );
                    continue;
                }

                const startData = await startResp.json();
                const sessionId = startData.session_id;

                // 并发上传所有分块（进度按字节）
                filename = await _xzgUploadAllChunks(file, sessionId, (done, total) => {
                    if (onProgress) onProgress(doneBytes + done, totalBytes);
                });

                if (!filename) {
                    _xzgVideoAlert(
                        `视频 "${file.name}" 分块上传未完成，请重试。`,
                        "上传失败"
                    );
                    continue;
                }
            }

            if (filename) {
                uploaded.push(filename);
            }
            doneBytes += file.size;
        } catch (e) {
            console.warn("[小珠光] 视频上传失败:", e);
            _xzgVideoAlert(
                `视频 "${file.name}" 上传失败: ${e.message}`,
                "上传失败"
            );
        }
    }
    return uploaded;
}

// 把值写回「跳过帧数/帧数上限/自定义宽高」控件：
// 若控件已转为 input（有上游连线），同步写回上游 PrimitiveNode / 同名 widget 并触发其 callback，
// 保证红蓝头、预览比例等联动正确；无连线时直接写回本节点 widget。
function _xzgWriteLinkedValue(node, inputName, value) {
    const inp = node.inputs?.find(x => x.name === inputName);
    if (inp && inp.link != null) {
        const graph = node.graph;
        const link = graph?.links?.[inp.link];
        if (link) {
            const originNode = graph.getNodeById(link.origin_id);
            if (originNode) {
                const ws = originNode.widgets || [];
                // 1) 同名 widget；2) PrimitiveNode 标准位置 widgets[0]
                let pw = ws.find(x => x.name === inputName);
                if (!pw && originNode.type === "PrimitiveNode") pw = ws[0];
                if (pw) {
                    pw.value = value;
                    if (typeof pw.callback === "function") pw.callback(value);
                    // 同步序列化值数组与首个 widget（easy int 等节点值实际生效位置）
                    if (originNode.widgets_values && originNode.widgets_values.length > 0) {
                        originNode.widgets_values[0] = value;
                    }
                    if (ws[0] && ws[0] !== pw) {
                        ws[0].value = value;
                        if (typeof ws[0].callback === "function") ws[0].callback(value);
                    }
                    return;
                }
                // 3) 无同名 widget：写首个 widget 与序列化数组
                if (ws[0]) {
                    ws[0].value = value;
                    if (typeof ws[0].callback === "function") ws[0].callback(value);
                }
                if (originNode.widgets_values && originNode.widgets_values.length > 0) {
                    originNode.widgets_values[0] = value;
                }
                return;
            }
        }
    }
    const w = node.widgets?.find(x => x.name === inputName);
    if (w) {
        w.value = value;
        if (typeof w.callback === "function") w.callback(value);
    }
}

async function refreshVideoCombo(videoWidget, selectName) {
    try {
        const resp = await api.fetchApi("/object_info/XiaozhuguangVideoLoader");
        if (!resp.ok) return;
        const info = await resp.json();
        const list = info?.XiaozhuguangVideoLoader?.input?.required?.["视频"]?.[0];
        if (Array.isArray(list)) {
            videoWidget.options.values = list;
            if (selectName && list.includes(selectName)) {
                videoWidget.value = selectName;
                rememberInputVideo(selectName);
            } else if (list.length > 0) {
                videoWidget.value = list[list.length - 1];
            }
            videoWidget.callback?.(videoWidget.value);
        }
    } catch (_) {}
}

export function bindVideoLoaderInteractions(node, isLM = false, opts = {}) {
    // 「从快剪加载」悬浮按钮：仅化神级保留（默认启用）；
    // 视频加载器/低内存版传入 { fastcut: false } 不创建
    const _fastcutEnabled = opts?.fastcut !== false;
    node.resizable = true;
    node.minWidth = 300;
    // Nodes 1 保留原来的尺寸下限；Nodes 2 的预览最小高度由布局控件提供。
    if (!globalThis.LiteGraph?.vueNodesMode) node.minHeight = 500;
    const origSetSize = node.setSize;
    node.setSize = function(sizeOrWidth, height) {
        const args = Array.from(arguments);
        // LiteGraph 的 node.size 可以是 Float32Array，不能仅用 Array.isArray 判断。
        const usesNumbers = typeof sizeOrWidth === "number";
        const size = usesNumbers ? [sizeOrWidth, height] : sizeOrWidth;
        size[0] = Math.max(Number(size[0]) || 0, this.minWidth || 300);
        // LiteGraph 的 computeSize 接收的是输出数组而不是宽度数字。
        const requiredHeight = globalThis.LiteGraph?.vueNodesMode
            ? (this.computeSize?.()?.[1] || 0)
            : (this.minHeight || 500);
        size[1] = Math.max(Number(size[1]) || 0, requiredHeight);
        // LiteGraph setSize 的正式签名始终接收 [width, height]，
        // 即使上游在 Nodes 2 路径传入两个数字，也统一归一化回数组。
        args.splice(0, usesNumbers ? 2 : 1, size);
        return origSetSize?.apply(this, args);
    };
    node.setSize([300, 500]);

    // onNodeCreated 时 LiteGraph 还可能给节点临时 id=-1；等节点真正加入画布后
    // 再按真实 data-node-id 注入 Nodes 2 的行宽修正样式。
    const origOnAdded = node.onAdded;
    node.onAdded = function () {
        const result = origOnAdded?.apply(this, arguments);
        _xzgFixVueWidgetGutter(this);
        return result;
    };

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.multiple = false;
    fileInput.accept = VIDEO_EXTS.map(e => "." + e).join(",");
    fileInput.style.display = "none";
    document.body.appendChild(fileInput);

    const triggerUpload = () => {
        app.canvas.node_widget = null;
        fileInput.multiple = !!node.properties?.xzgMultiVideo;
        fileInput.value = "";
        fileInput.click();
    };

    const playerContainer = document.createElement("div");
    playerContainer.className = "xzg-video-preview-container";
    playerContainer.style.width = "100%";
    playerContainer.style.background = "#1a1a1a";
    playerContainer.style.position = "relative";
    playerContainer.style.pointerEvents = "none";
    // 启用空格+拖动平移画布（DOM widget 默认会拦截 pointer 事件）
    xzgEnableCanvasPanOnSpace(playerContainer);
    // 注入全局 CSS：统一预览区背景色，避免 ComfyUI 默认样式干扰
    if (!document.getElementById("xzg-video-preview-style")) {
        const st = document.createElement("style");
        st.id = "xzg-video-preview-style";
        st.textContent = `
            .xzg-video-preview-container { background: #1a1a1a !important; }
            .xzg-video-preview-container, .xzg-video-preview-container * {
                user-select: none; -webkit-user-select: none;
            }
            .xzg-video-preview-container input,
            .xzg-video-preview-container textarea,
            .xzg-video-preview-container [contenteditable] {
                user-select: text; -webkit-user-select: text;
            }
        `;
        document.head.appendChild(st);
    }

    // Bypass 紫色覆盖层
    const bypassOverlay = document.createElement("div");
    bypassOverlay.style.cssText =
        "position:absolute;inset:0;background-color:rgba(106,36,106,0.6);pointer-events:none;z-index:100;display:none;";
    playerContainer.appendChild(bypassOverlay);

    // 上传进度覆盖层
    const uploadOverlay = document.createElement("div");
    uploadOverlay.style.cssText =
        "position:absolute;inset:0;background:rgba(0,0,0,0.85);display:none;flex-direction:column;align-items:center;justify-content:center;z-index:101;pointer-events:none;";
    const uploadTitle = document.createElement("div");
    uploadTitle.style.cssText = "color:#FFD700;font-size:13px;margin-bottom:8px;";
    uploadOverlay.appendChild(uploadTitle);
    const uploadBarBg = document.createElement("div");
    uploadBarBg.style.cssText = "width:80%;height:6px;background:#333;border-radius:3px;overflow:hidden;";
    const uploadBarFill = document.createElement("div");
    uploadBarFill.style.cssText = "width:0%;height:100%;background:linear-gradient(90deg,#B8860B,#FFD700,#FFF8DC);border-radius:3px;transition:width 0.3s ease;";
    uploadBarBg.appendChild(uploadBarFill);
    uploadOverlay.appendChild(uploadBarBg);
    const uploadPct = document.createElement("div");
    uploadPct.style.cssText = "color:#888;font-size:11px;margin-top:6px;";
    uploadOverlay.appendChild(uploadPct);
    playerContainer.appendChild(uploadOverlay);

    // 快剪联动按钮：点击后静默导出快剪时间线，自动加载到当前节点。
    // 仅化神级保留（默认创建）；视频加载器/低内存版不创建（{ fastcut: false }）
    const _CLAPPER_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none"' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' +
    'style="display:block">' +
    '<path d="M20.2 6 3 11l-.9-2.4c-.3-1.1.3-2.2 1.3-2.5l13.5-4c1.1-.3 2.2.3 2.5 1.3Z"/>' +
    '<path d="m6.2 5.3 3.1 3.9"/>' +
    '<path d="m12.4 3.4 3.1 4"/>' +
    '<path d="M3 11h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>' +
    '</svg>';
    let fastcutBtn = null;
    if (_fastcutEnabled) {
        fastcutBtn = document.createElement("button");
        fastcutBtn.title = "静默导出快剪编辑器的时间线内容并加载到当前节点";
        fastcutBtn.style.cssText =
            "position:absolute;top:6px;right:6px;z-index:102;" +
            "display:inline-flex;align-items:center;gap:4px;" +
            "height:22px;box-sizing:border-box;padding:2px 6px;font-size:11px;line-height:1;" +
            "background:transparent;color:#dcc85b;border:none;" +
            "cursor:pointer;pointer-events:auto;" +
            "transition:color 0.15s,opacity 0.2s;" +
            "opacity:0;";
        fastcutBtn.innerHTML = _CLAPPER_SVG + '<span>快剪</span>';
        playerContainer.appendChild(fastcutBtn);
    }

    // 暴露预览区容器与快剪按钮，供派生节点（如达芬奇导入节点）在浏览区内追加/并排按钮
    node._xzgPreviewContainer = playerContainer;

    node._xzgFastcutBtn = fastcutBtn;

    if (fastcutBtn) {
        // 鼠标进入预览区时显示按钮，离开时隐藏
        // playerContainer 本身 pointer-events:none，通过子元素冒泡的 mouseover/mouseout 监听
        playerContainer.addEventListener("mouseover", () => {
            fastcutBtn.style.opacity = "1";
        });
        playerContainer.addEventListener("mouseout", (e) => {
            // 只有当鼠标真正离开预览区时才隐藏
            // 导入过程中保持可见，让用户看到进度反馈
            if (!playerContainer.contains(e.relatedTarget) && !fastcutBtn.disabled) {
                fastcutBtn.style.opacity = "0";
            }
        });
    }

    // wheel 事件转发：悬浮在从快剪加载按钮/上传遮罩等覆盖层上时，
    // 滚轮仍能触发布局缩放（与 video player 内部 _forwardWheel 保持一致）
    const _xzgForwardWheel = (e) => {
        const cv = app.canvas?.canvas;
        if (!cv) return;
        e.preventDefault();
        e.stopPropagation();
        cv.dispatchEvent(new WheelEvent('wheel', {
            deltaY: e.deltaY, deltaX: e.deltaX,
            clientX: e.clientX, clientY: e.clientY,
            ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey,
            bubbles: true, cancelable: true
        }));
    };
    playerContainer.addEventListener('wheel', _xzgForwardWheel, { passive: false });

    // 注入上传进度条"加载中"流动条纹动画（全局仅一次）
    if (!document.getElementById("xzg-video-loader-stripes-style")) {
        const _stripeStyle = document.createElement("style");
        _stripeStyle.id = "xzg-video-loader-stripes-style";
        _stripeStyle.textContent =
            "@keyframes xzg-progress-stripes { 0% { background-position: 0 0; } 100% { background-position: 28px 0; } }";
        document.head.appendChild(_stripeStyle);
    }

    // 上传/加载进度覆盖层：
    //   phase 为 "loading" 时表示上传已完成、正在加载视频（进度条转流动条纹，无百分比），
    //   避免"进度条在 100% 卡住"的误解；其余阶段按字节显示真实进度。
    const showUploadProgress = (visible, completed, total, phase) => {
        if (visible) {
            uploadOverlay.style.display = "flex";
            if (phase === "loading") {
                uploadTitle.textContent = "上传完成，正在加载视频...";
                uploadBarFill.style.background = "repeating-linear-gradient(45deg,#8a6d0e 0 10px,#FFD700 10px 20px)";
                uploadBarFill.style.width = "100%";
                uploadBarFill.style.animation = "xzg-progress-stripes 0.5s linear infinite";
                uploadPct.textContent = "";
            } else if (total > 0) {
                const pct = Math.min(100, Math.max(0, Math.round((completed / total) * 100)));
                uploadTitle.textContent = "上传视频中...";
                uploadBarFill.style.background = "";
                uploadBarFill.style.width = pct + "%";
                uploadBarFill.style.animation = "";
                uploadPct.textContent = `${pct}%`;
            } else {
                uploadTitle.textContent = "准备上传...";
                uploadBarFill.style.background = "";
                uploadBarFill.style.width = "0%";
                uploadBarFill.style.animation = "";
                uploadPct.textContent = "";
            }
        } else {
            uploadOverlay.style.display = "none";
            uploadBarFill.style.background = "";
            uploadBarFill.style.animation = "";
        }
    };

    const updateBypassState = () => {
        if (node.mode === 4) {
            bypassOverlay.style.display = "block";
        } else {
            bypassOverlay.style.display = "none";
        }
    };
    updateBypassState();

    node._xzgUpdateBypassState = updateBypassState;

    node._xzgSourceFps = null;

    const updateFpsLabel = (sourceFps) => {
        const fpsWidget = node.widgets?.find(w => w.name === "强制帧率");
        if (!fpsWidget) return;
        fpsWidget.label = _tr("强制帧率");
        node.setDirtyCanvas?.(true, true);
    };

    const updateFrameLimitLabel = () => {
        const limitWidget = node.widgets?.find(w => w.name === "帧数上限");
        if (!limitWidget) return;
        limitWidget.label = _tr("帧数上限");
        node.setDirtyCanvas?.(true, true);
    };

    const updateVideoInfoLabels = () => {
        // Canvas 架构：player.videoElement 始终返回 null，改用 player.src 判断
        if (!player.src) return;
        const ratioWidget = node.widgets?.find(w => w.name === "视频比例");
        const wWidget = node.widgets?.find(w => w.name === "自定义宽度");
        const hWidget = node.widgets?.find(w => w.name === "自定义高度");
        const isRatio = ratioWidget?.value !== "自定义比例";
        if (wWidget) {
            wWidget.label = isRatio ? _tr("边长模式") : _tr("自定义宽度");
        }
        if (hWidget) {
            hWidget.label = isRatio ? _tr("边长尺寸") : _tr("自定义高度");
        }
        updateFrameLimitLabel();
    };

    // 在 rAF 回调执行前，先声明引用，让 onLoadedMetadata 可安全调用
    let _syncLoadRange = null;
    // 仅应用加载范围（红蓝头定位），不重置回原视频
    let _applyLoadRange = null;
    // 上传→加载流程标志：上传完成后的"正在加载视频"遮罩由播放器加载完成/失败回调关闭
    let _uploadLoadingActive = false;
    let _uploadFlowToken = 0;
    // 最近一次执行的源视频信息（后端 video_info）：预览加载恢复原视频帧数时的兜底
    let _lastExecutedInfo = null;
    // 以下函数在 rAF 回调内定义（需要时用），这里先声明引用：
    // - updateWidgetBounds：控件 min/max 边界约束（onExecuted 在 bind 作用域，直接调用
    //   rAF 内的 const 会抛 ReferenceError —— TDZ/作用域错误，会导致 onExecuted 中断，
    //   setLoadRange(后端 skip/limit) 不执行，红蓝条仍用前端旧值）
    // - _loadPreviewFromOutput：执行后加载预览视频覆盖预览区（onExecuted 内直接调用，
    //   不依赖 api.addEventListener 的 executed 事件——新版前端该事件可能分发到与插件
    //   import 的 api 不同的实例，导致预览不加载）
    let _loadPreviewFromOutput = null;
    let updateWidgetBounds = null;
    // 预览视频覆盖标志：bind 作用域共享（setTimeout 闭包 / processDrop /
    // 内存模式切换 _xzgSetVideoLoaderMode 都会读写，必须同源）
    let _isPreviewLoaded = false;

    // "比例模式"（裁剪/拉伸/留边）→ 播放器画面适配模式
    // 留边(letterbox) → contain：预览区直接显示完整画面+黑边（surface 背景 #000），
    // 而不是像裁剪模式那样铺满裁剪；拉伸(fill) → fill；裁剪(crop) → cover。
    const _ratioModeToFit = () => {
        const mw = node.widgets?.find(w => w.name === "比例模式");
        const mode = String(mw?.value || "裁剪(crop)");
        if (mode === "拉伸(fill)") return "fill";
        if (mode === "留边(letterbox)") return "contain";
        return "cover";
    };
    const _applyRatioModeFit = () => {
        if (typeof player?.setFitMode !== "function") return;
        player.setFitMode(_ratioModeToFit());
    };

    let player = null;
    let _restoreRequestToken = 0;
    let _finishRestorePreview = null;
    let _restoreFadePending = false;
    let _restorePreviewTimer = null;
    let _restoreRetryTimer = null;
    const _selectedVideoUrl = () => getVideoUrl(node.widgets?.find(w => w.name === "视频")?.value);
    const _selectedVideoValue = () => node.widgets?.find(w => w.name === "视频")?.value;
    // 空选（「（不加载视频）」）时恢复内置占位 logo 视频：后端空选/文件丢失执行时用的就是
    // assets/default_reference.mp4（首次执行会复制到 input/xzg_fallback_reference.mp4）。
    // 工作流切换恢复预览时加载同一文件，保持占位视频不消失（而非退回"双击上传视频"空态）。
    // 文件尚不存在（从未执行过）时 /view 404 → 解码失败 → 播放器自动回退占位文字，无副作用。
    const _NO_VIDEO_VALUE = "（不加载视频）";
    const _FALLBACK_INPUT_NAME = "xzg_fallback_reference.mp4";
    const _fallbackPreviewUrl = () =>
        `/view?filename=${_FALLBACK_INPUT_NAME}&type=input&rand=${Math.random()}`;
    const _isFallbackPreviewSrc = (src) =>
        typeof src === "string" && src.includes(`filename=${_FALLBACK_INPUT_NAME}`);

    const _scheduleVideoPreviewRestore = () => {
        clearTimeout(_restorePreviewTimer);
        clearTimeout(_restoreRetryTimer);
        // 工作流的控件值可能晚于节点创建恢复，必须在配置完成后读取。
        _restorePreviewTimer = setTimeout(() => {
            _restorePreviewTimer = null;
            if (player?._destroyed) return;
            const value = _selectedVideoValue();
            const url = _selectedVideoUrl();
            // 空选（「（不加载视频）」）→ 恢复内置占位 logo 视频，与后端空选执行（兜底视频）预览一致；
            // 真正的空值（下拉尚未填充）→ 保持空态，等 combo 填充后由重试恢复。
            const restoreUrl = url || (value === _NO_VIDEO_VALUE ? _fallbackPreviewUrl() : "");
            _isPreviewLoaded = false;
            _restoreVideoPreviewInQueue(restoreUrl);
            if (!url) {
                // Some workflow imports populate the combo after onConfigure without a callback.
                const delays = [150, 500, 1500];
                const check = () => {
                    if (!player || player._destroyed) return;
                    // 占位 logo 视频不算"已有真实源"：真实视频晚到时仍要换成真实视频
                    if (player.src && !_isFallbackPreviewSrc(player.src)) return;
                    const late = _selectedVideoUrl();
                    if (late) _restoreVideoPreviewInQueue(late);
                    else if (delays.length) _restoreRetryTimer = setTimeout(check, delays.shift());
                };
                _restoreRetryTimer = setTimeout(check, delays.shift());
            }
        }, 0);
    };

    const _playRestoreFade = () => {
        if (!_restoreFadePending) return;
        _restoreFadePending = false;
        // 仅合成层 opacity 动画，不增加视频解码、Canvas 绘制或帧缓存开销。
        playerContainer.style.transition = "opacity 180ms ease-out";
        playerContainer.style.opacity = "0";
        requestAnimationFrame(() => { playerContainer.style.opacity = "1"; });
        setTimeout(() => { playerContainer.style.transition = ""; }, 210);
    };

    const _cancelRestorePreview = () => {
        clearTimeout(_restorePreviewTimer);
        clearTimeout(_restoreRetryTimer);
        _restoreRequestToken++;
        _finishRestorePreview?.();
    };

    node._xzgClearLoadedVideo = () => {
        _cancelRestorePreview();
        _isPreviewLoaded = false;
        _lastExecutedInfo = null;
        const widget = node.widgets?.find(w => w.name === "视频");
        if (widget) {
            widget.value = "（不加载视频）";
            widget.callback?.(widget.value);
        }
        fileInput.value = "";
        // 空选时显示内置占位 logo 视频（与后端空选执行一致），而非"双击上传视频"空态
        player.load(_fallbackPreviewUrl());
        node.setDirtyCanvas?.(true, true);
    };

    const _restoreVideoPreviewInQueue = (url, retry = true) => {
        // 配置恢复可能重复触发；先释放旧任务，避免等待其首帧或超时。
        _finishRestorePreview?.();
        const token = ++_restoreRequestToken;
        // 空视频不会触发 metadata/error，不能占住全局队列等待 20 秒。
        if (!url) {
            _restoreFadePending = false;
            player?.load("");
            return;
        }
        _xzgEnqueueVideoRestore(() => new Promise((resolve) => {
            let completed = false;
            const finish = (failed = false) => {
                if (completed) return;
                completed = true;
                clearTimeout(timeout);
                if (_finishRestorePreview === finish) _finishRestorePreview = null;
                resolve();
                if (failed && retry && token === _restoreRequestToken) {
                    _restoreRetryTimer = setTimeout(() => {
                        if (token !== _restoreRequestToken || !player || player._destroyed ||
                            player.src !== url) return;
                        const fresh = _selectedVideoUrl();
                        // getVideoUrl appends a new cache buster on every call.
                        if (!fresh || fresh.split("&rand=")[0] !== url.split("&rand=")[0]) return;
                        _restoreVideoPreviewInQueue(fresh, false);
                    }, 800);
                }
            };
            // 解码异常或不支持时也不能让一个节点永久卡住整个恢复队列。
            const timeout = setTimeout(finish, 20000);
            if (token !== _restoreRequestToken || !player || player._destroyed) {
                finish();
                return;
            }
            _finishRestorePreview = finish;
            _restoreFadePending = true;
            player.load(url || "");
        }));
    };
    const _lmNow = () => (typeof isLM === "function" ? !!isLM() : !!isLM);
    const _createPlayer = () => {
        const useVueResizeLayout = !!globalThis.LiteGraph?.vueNodesMode;
        player = new XiaozhuguangVideoPlayer({
        allowSaveCurrentFrame: true,
        frameCountOverlay: "range",
        resolutionOverlay: node.type !== "XiaozhuguangVideoLoaderLM",
        node,
        container: playerContainer,
        // 仅 Nodes 2 使用 flex 收缩布局；Nodes 1 保留原来的播放器布局。
        flexContainer: useVueResizeLayout,
        flexMinHeight: useVueResizeLayout ? VIDEO_PREVIEW_MIN_H + VIDEO_PREVIEW_HINT_H : 0,
        maxVideoHeight: useVueResizeLayout ? VIDEO_PREVIEW_MIN_H : 0,
        fit: _ratioModeToFit(),
        onDblClick: triggerUpload,
        // 低内存模式（小珠光视频加载低内存版/化神级内存模式）：B2 LRU 解码器池 / B3 流式打开。
        // 音频维持与原版一致的整段解码（音频 PCM 占比小，流式调度反而引入断续风险）
        ...(_lmNow() ? { decoderPool: lmDecoderPool, streamSource: true } : {}),
        onLoadedMetadata: () => {
            // 上传流程触发的加载完成 → 关闭"正在加载视频"遮罩
            if (_uploadLoadingActive) {
                _uploadLoadingActive = false;
                showUploadProgress(false);
            }
            updateVideoInfoLabels();
            // 只同步红蓝头，不触发 _resetToSourceVideo：
            // 预览视频（合成覆盖）加载完成后若走 _syncLoadRange 会立即把刚盖上的预览重置回原视频，
            // 导致"合成视频只盖一瞬间又显示默认比例"。参数变化时才由 _syncLoadRange 重置。
            _applyLoadRange?.();
            _playRestoreFade();
            _finishRestorePreview?.();
        },
        onSourceFpsDetected: (fps) => {
            if (typeof fps === "number" && fps > 0) {
                node._xzgSourceFps = fps;
                updateFpsLabel(fps);
                updateFrameLimitLabel();
                node.setDirtyCanvas?.(true, true);
            }
        },
        onSaveToDesktop: () => {
            const url = player.getSrc();
            if (!url) return;
            XiaozhuguangVideoPlayer.downloadVideo(url, _extractFilename(url));
        },
        // 拖拽红杠 → 更新跳过帧数（支持上游连线输入：写回上游控件）
        onLoadRangeStartDrag: (value, isEnd) => {
            const skipWidget = node.widgets?.find(w => w.name === "跳过帧数");
            if (!skipWidget) return;
            _xzgWriteLinkedValue(node, "跳过帧数", value);
            if (!isEnd) {
                _xzgShowLaserLine(skipWidget, node);
            } else {
                _xzgHideLaserLine();
            }
            node.setDirtyCanvas?.(true, true);
        },
        // 拖拽蓝杠 → 更新帧数上限（支持上游连线输入：写回上游控件）
        onLoadRangeEndDrag: (value, isEnd) => {
            const limitWidget = node.widgets?.find(w => w.name === "帧数上限");
            if (!limitWidget) return;
            _xzgWriteLinkedValue(node, "帧数上限", value);
            if (!isEnd) {
                _xzgShowLaserLine(limitWidget, node);
            } else {
                _xzgHideLaserLine();
            }
            node.setDirtyCanvas?.(true, true);
        },
        // 上传流程触发的加载失败 → 同样关闭遮罩（播放器内部已展示错误信息）
        onError: () => {
            _restoreFadePending = false;
            if (_uploadLoadingActive) {
                _uploadLoadingActive = false;
                showUploadProgress(false);
            }
            _finishRestorePreview?.(true);
        },
    });
        node._xzgVideoPlayer = player;
        // load 包装（记录 _currentFile 等）必须随播放器实例一起重装：
        // 内存模式切换会销毁重建播放器，只包装初始实例会导致重建后失效
        _installPlayerLoadHook();
    };
    _createPlayer();

    // 动态内存模式（化神级「内存模式」widget 切换用）：
    // decoderPool/streamSource 是构造参数，运行中不可改，必须销毁重建播放器并重载当前视频。
    if (typeof isLM === "function") {
        // 记录上次构建时的模式：widget 值在 callback 触发前已更新，
        // 不能用 _lmNow() 与新值比较（始终相等会直接 return 不重建）
        let _lastBuiltLm = _lmNow();
        node._xzgSetVideoLoaderMode = (lm) => {
            if (_lastBuiltLm === !!lm) return;
            _lastBuiltLm = !!lm;
            _cancelRestorePreview();
            try { player?.destroy?.(); } catch (_e) {}
            _isPreviewLoaded = false;
            _createPlayer();
            playerContainer.appendChild(hintText);
            _scheduleVideoPreviewRestore();
            node.setDirtyCanvas?.(true, true);
        };
    }

    // 片段窗口（秒）→ 全片帧坐标换算：批处理逐段执行时后端返回 segment_start/segment_end，
    // 红杠=段起点帧位置，蓝杠=段终点帧位置，播放条始终显示全片（分母=源总帧数）。
    // 仅当存在片段窗口信息时返回 {skip, limit}，否则返回 null（沿用跳过帧数/帧数上限）。
    // 定义在 bind 作用域：onExecuted（本作用域）与 rAF 内 _applyLoadRange（闭包）都能访问。
    const _segmentRangeOf = (info) => {
        if (!info) return null;
        const segStart = info.segment_start || 0;
        const segEnd = info.segment_end || 0;
        if (!(segEnd > 0) && !(segStart > 0)) return null;
        const fps = info.range_fps || info.source_fps || player.getFrameRate?.() || 0;
        if (!fps || fps <= 0) return null;
        const skip = Math.max(0, Math.round(segStart * fps));
        let limit = 0;
        if (segEnd > segStart) {
            limit = Math.max(0, Math.round(segEnd * fps) - skip);
        }
        return { skip, limit }; // limit=0 表示到片尾
    };

    // UE（easy int 等）节点加载时异步恢复值（widgets_values 被清空转移至 widgets_values_named），
    // 红蓝杠初始读到 0。延迟轮询刷新加载范围，直至值稳定。
    const _ueRefreshLoadRange = () => {
        try {
            // 用户正在拖红蓝杠/进度条时不打扰（拖动本身会写回上游并更新位置）
            if (player._isDraggingMarker || player._isDragging) return;
            // UE（easy int 等）值异步恢复场景：自定义宽高的外部连线值恢复后补同步预览比例。
            // 预览视频已加载时跳过——运行后比例由后端权威值（video_info/预览视频）驱动，
            // 避免把后端实际值覆盖回前端读到的旧值。
            if (!player._previewLoaded) {
                const _cw = _resolveLinkedValue("自定义宽度");
                const _ch = _resolveLinkedValue("自定义高度");
                const _sizeKey = _cw + "x" + _ch;
                if (_sizeKey !== node._xzgLastSyncedSize) {
                    node._xzgLastSyncedSize = _sizeKey;
                    if (typeof syncCustomSize === "function") syncCustomSize();
                }
            }
            const _s = _resolveLinkedValue("跳过帧数");
            const _l = _resolveLinkedValue("帧数上限");
            if (_s !== player._skipFrames || _l !== player._frameLimit) {
                // 外部连线守卫：跳过/上限任一来自连线时，未运行工作流前不按连线值驱动红蓝条
                // （未执行前读不到上游真实输出），运行后由 onExecuted 的后端权威值更新
                const skipInp = node.inputs?.find(x => x.name === "跳过帧数");
                const limitInp = node.inputs?.find(x => x.name === "帧数上限");
                if ((skipInp && skipInp.link != null) || (limitInp && limitInp.link != null)) return;
                // 仅初始化阶段（UE 值异步恢复，player 尚为 0/0）立即修正，避免加载后红蓝条错位；
                // 运行前修改输入值：不自动跳红蓝条，等待运行工作流后由 onExecuted 的 _applyLoadRange 更新
                if (player._skipFrames === 0 || player._frameLimit === 0) {
                    player.setLoadRange(_s, _l);
                    _applyLoadRange?.();
                }
            }
        } catch (_) {}
    };
    // 持续轮询（1s）：上游输入值（easy int 等）随时被修改时，红蓝条无需刷新浏览器即可刷新
    const _uePoll = () => {
        _ueRefreshLoadRange();
        setTimeout(_uePoll, 1000);
    };
    // 延迟首次执行：等 bind 函数同步代码完成，避免引用未初始化的 const
    setTimeout(_uePoll, 500);


    // 阻止拖放视频到预览区时浏览器默认打开新窗口
    const _onDragOver = (e) => {
        e.preventDefault();
        e.stopPropagation();
    };
    playerContainer.addEventListener('dragover', _onDragOver, { capture: true });
    playerContainer.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();

        // 1. 文件拖入 → 上传 + 加载
        const files = Array.from(e.dataTransfer?.files || []).filter(f => isVideoFilename(f.name));
        if (files.length > 0) {
            const dt = new DataTransfer();
            files.forEach(f => dt.items.add(f));
            fileInput.files = dt.files;
            fileInput.dispatchEvent(new Event("change", { bubbles: true }));
            return;
        }

        // 2. ComfyUI 内部拖入
        const textData = e.dataTransfer?.getData('text/plain');
        if (textData) {
            let rawName = textData;
            for (const s of [' [output]', ' [input]', ' [temp]']) {
                if (rawName.endsWith(s)) {
                    rawName = rawName.slice(0, -s.length);
                    break;
                }
            }
            if (isVideoFilename(rawName)) {
                player.load(getVideoUrl(textData));
                if (textData.includes(' [input]') || !textData.includes(' [')) {
                    const videoWidget = node.widgets?.find(w => w.name === "视频");
                    if (videoWidget) {
                        refreshVideoCombo(videoWidget, rawName);
                    }
                }
            }
        }
    }, { capture: true });

    // 追踪外部连线输入的值：当 widget 被转为 input 时，
    // 通过 graph.links 追溯到上游节点（通常是 PrimitiveNode）读取其 widget 值
    function _resolveLinkedValue(inputName) {
    // 先检查对应的 input 是否有连线 → 有连线时优先从连线追溯
    const inp = node.inputs?.find(x => x.name === inputName);
    if (inp && inp.link != null) {
    const graph = node.graph;
    if (graph && graph.links) {
        const link = graph.links[inp.link];
        if (link) {
            const originNode = graph.getNodeById(link.origin_id);
            if (originNode) {
                const _toNum = (v) => {
                    if (v === undefined || v === null || v === "") return null;
                    const n = Number(v);
                    return isNaN(n) ? null : n;
                };
                const _srcWidgets = originNode.widgets || [];
                // 1) 同名 widget（任意上游节点）
                let _pw = _srcWidgets.find(x => x.name === inputName);
                let _n = _pw ? _toNum(_pw.value) : null;
                if (_n !== null) return _n;
                // 2) PrimitiveNode 标准位置 widgets[0]
                if (originNode.type === "PrimitiveNode") {
                    _n = _srcWidgets[0] ? _toNum(_srcWidgets[0].value) : null;
                    if (_n !== null) return _n;
                }
                // 3) 序列化值数组 widgets_values（easy int 等通用数值节点）
                const _srcVals = originNode.widgets_values || [];
                for (let _i = 0; _i < _srcVals.length; _i++) {
                    _n = _toNum(_srcVals[_i]);
                    if (_n !== null) return _n;
                }
                // 3.5) UE 命名序列化值 widgets_values_named（Easy-Use 等 UE 节点的权威存储，加载后 widgets_values 会被清空转移到此处）
                const _srcNamed = originNode.widgets_values_named;
                if (_srcNamed && typeof _srcNamed === "object") {
                    for (const _k of Object.keys(_srcNamed)) {
                        _n = _toNum(_srcNamed[_k]);
                        if (_n !== null) return _n;
                    }
                }
                // 4) 任意节点 widgets 中第一个非空数值（兜底）
                for (let _i = 0; _i < _srcWidgets.length; _i++) {
                    _n = _toNum(_srcWidgets[_i].value);
                    if (_n !== null) return _n;
                }
            }
        }
    }
    }
    // 无连线 → 使用 widget 自身值
    const w = node.widgets?.find(x => x.name === inputName);
    if (w) return Number(w.value) || 0;
    return 0;
}



    const uploadBtn = node.addWidget("button", "上传视频", "upload", triggerUpload);
    uploadBtn.options.serialize = false;

    // 拦截 player.load 自动存储当前文件名（用于序列化恢复）
    // 定义为函数（bind 作用域内声明提升）：每次 _createPlayer 重建播放器后重装
    function _installPlayerLoadHook() {
        if (!player || player._xzgLoadHooked) return;
        player._xzgLoadHooked = true;
        player._currentFile = "";
        const _origPlayerLoad = player.load.bind(player);
        player.load = function (url, opts) {
        if (url) {
            try {
                const p = new URL(url, location.origin);
                this._currentFile = p.searchParams.get("filename") || "";
            } catch (_) { this._currentFile = ""; }
        } else {
            this._currentFile = "";
        }
        // 换新视频（URL 与当前播放源不同）时：若自定义宽高由外部整数连线驱动
        // （本体 widget 值为 0，未手填），未运行前应默认显示新视频的原始比例，
        // 而不是沿用上一次记录的自定义比例（300x711 等旧值）。
        // 本体 widget 有手填值时保留用户设置；运行后由后端 video_info 重新覆盖。
        if (url && url !== player.src) {
            const _wLocal = node.widgets?.find(w => w.name === "自定义宽度");
            const _hLocal = node.widgets?.find(w => w.name === "自定义高度");
            const _wLocalVal = _wLocal ? (Number(_wLocal.value) || 0) : 0;
            const _hLocalVal = _hLocal ? (Number(_hLocal.value) || 0) : 0;
            const _wLinked = _resolveLinkedValue("自定义宽度");
            const _hLinked = _resolveLinkedValue("自定义高度");
            if ((_wLinked > 0 || _hLinked > 0) && _wLocalVal === 0 && _hLocalVal === 0) {
                try { player.setCustomSize(0, 0); } catch (_) { }
            }
        }
        return _origPlayerLoad(url, opts);
    };
    }

    // 换新视频后（上传/下拉切换/快剪加载）重算预览比例：
    // - 视频比例为预设比例（16:9 等）→ 照常应用预设
    // - 自定义宽高由外部连线驱动（本体 widget 未手填）→ 属"上次残留输入"，
    //   未运行工作流前应显示新视频的原始比例，而不是沿用旧连线宽高比
    // - 本体 widget 手填值 → 保留用户设置（沿用 syncCustomSize）
    const applyRatioForNewVideo = () => {
        const rw = node.widgets?.find(w => w.name === "视频比例");
        const rv = rw?.value;
        if (rv && rv !== "自定义比例" && rv !== "原始比例") {
            node._xzgSyncCustomSize?.();
            return;
        }
        const _wLocal = node.widgets?.find(w => w.name === "自定义宽度");
        const _hLocal = node.widgets?.find(w => w.name === "自定义高度");
        const _wLocalVal = _wLocal ? (Number(_wLocal.value) || 0) : 0;
        const _hLocalVal = _hLocal ? (Number(_hLocal.value) || 0) : 0;
        const _wLinked = _resolveLinkedValue("自定义宽度");
        const _hLinked = _resolveLinkedValue("自定义高度");
        if ((_wLinked > 0 || _hLinked > 0) && _wLocalVal === 0 && _hLocalVal === 0) {
            player.setCustomSize(0, 0); // 清除残留连线宽高，未运行前显示新视频原始比例
        } else {
            node._xzgSyncCustomSize?.();
        }
    };

    // 视频播放区域下方的小字描述
    const hintText = document.createElement("div");
    hintText.textContent = _tr("单击视频播放或暂停/双击视频上传");
    hintText.style.cssText = `
        width: 100%; text-align: center; font-size: 11px; color: #666;
        padding: 4px 0 2px; pointer-events: none;
    `;
    if (globalThis.LiteGraph?.vueNodesMode) {
        Object.assign(hintText.style, { flex: "0 0 auto", minWidth: "0", boxSizing: "border-box" });
    }
    playerContainer.appendChild(hintText);

    // 预览的背景和悬浮工具栏都留在内层，外层顶部保持透明，
    // 避免 DOM 预览盖住上一行按钮画布的下边框。
    // A cached workflow can reattach the same DOM widget without onConfigure.
    const dynamicMode = typeof isLM === "function";
    const hostTag = "xzg-video-preview-host";
    if (dynamicMode && !customElements.get(hostTag)) {
        customElements.define(hostTag, class extends HTMLElement {
            connectedCallback() {
                queueMicrotask(() => {
                    if (this.isConnected) this.restorePlayer?.();
                });
            }
        });
    }
    const previewHost = document.createElement(dynamicMode ? hostTag : "div");
    previewHost.className = "xzg-video-preview-host";
    previewHost.style.cssText = `width:100%;height:100%;min-width:0;min-height:0;box-sizing:border-box;padding-top:${VIDEO_PREVIEW_TOP_GAP}px;overflow:hidden;pointer-events:none;`;
    // Nodes 2.0（Vue）：DOM widget 会同时被 grid 宿主（WidgetDOM 的 *:flex-1 拉伸）
    // 和固定定位 overlay（DomWidgets，按画布侧 widget.y/computedHeight 定位）争抢挂载。
    // height:100% 百分比在 auto 高度宿主里会退化，预览区高度与画布侧布局失同步，
    // 视频就会溢出节点被裁剪。这里显式钉死 px 高度（与 computeLayoutSize.minHeight
    // 完全一致），并关掉 flex 拉伸，让 grid 行高/节点测量/overlay 几何三边一致。
    const applyPreviewHostLayout = (enabled) => {
        if (enabled) {
            previewHost.style.flex = "0 0 auto";
            previewHost.style.height =
                `${VIDEO_PREVIEW_MIN_H + VIDEO_PREVIEW_HINT_H + VIDEO_PREVIEW_TOP_GAP}px`;
        } else {
            previewHost.style.flex = "";
            previewHost.style.height = "100%";
        }
    };
    applyPreviewHostLayout(!!globalThis.LiteGraph?.vueNodesMode);
    previewHost.appendChild(playerContainer);
    node._xzgVideoPreviewHost = previewHost;
    node._xzgVideoPreviewContainer = playerContainer;
    if (dynamicMode) {
        previewHost.style.display = "block";
        previewHost.restorePlayer = () => {
            if (!node.graph) return;
            const rebuild = player._destroyed;
            if (rebuild) {
                _cancelRestorePreview();
                if (!fileInput.isConnected) document.body.appendChild(fileInput);
                _createPlayer();
                playerContainer.appendChild(hintText);
                modeSettings?.addEventListener?.("Comfy.VueNodes.Enabled.change", onVideoModeChanged);
            }
            const selected = _selectedVideoUrl();
            const noVideoSelected = _selectedVideoValue() === _NO_VIDEO_VALUE;
            const missing = !player.src || player._placeholder?.style.display === "flex";
            if (rebuild || ((selected || noVideoSelected) && missing && !player._previewLoad && !_finishRestorePreview
                && _restorePreviewTimer == null)) _scheduleVideoPreviewRestore();
            if (!selected && !noVideoSelected && !player.src && player._placeholder) {
                player._placeholder.style.display = "flex";
                playerContainer.style.opacity = "1";
            }
            player.resize();
        };
    }
    const previewWidget = node.addDOMWidget(VIDEO_PREVIEW_WIDGET_NAME, "video", previewHost, {
        hideOnZoom: false,
        getValue() { return player._currentFile || ""; },
        setValue(v) {
            // The non-serialized DOM widget can receive a stale or empty value on tab changes.
            // Only the video combo may select or clear a source in the dynamic loader.
            if (dynamicMode) return;
            if (!v) { player.load(""); return; }
            // 旧版兼容：可能是完整 URL 字符串
            let filename = v;
            if (typeof v === "string" && v.startsWith("/view?")) {
                try {
                    filename = new URL(v, location.origin).searchParams.get("filename") || v;
                } catch (_) { }
            }
            const url = getVideoUrl(filename);
            if (url && url !== player.src) {
                player._currentFile = filename;
                player.load(url);
            } else if (!url) {
                player.load("");
            }
        },
    });
    // 与视频保存节点一致：DOM 预览 widget 的文件名只是显示产物（来源于权威的"视频"下拉框），
    // 不序列化，避免其作为独立字段持久化/进入缓存，防止与下拉框值发散。
    previewWidget.serialize = false;
    if (previewWidget.options) previewWidget.options.serialize = false;
    previewWidget.computeLayoutSize = function () {
        const hintHeight = globalThis.LiteGraph?.vueNodesMode ? VIDEO_PREVIEW_HINT_H : 0;
        return { minHeight: VIDEO_PREVIEW_MIN_H + hintHeight + VIDEO_PREVIEW_TOP_GAP, minWidth: 0 };
    };
    // 修复：ComfyUI（属性面板/线性模式渲染等）会把 DOM widget 的 width 写成
    // 面板侧行宽度（如 368px），而画布侧 DOM 宿主宽度 = widget.width - margin*2，
    // 一旦该值大于节点实际宽度，预览区就会溢出节点（随属性面板开/关变化）。
    // 这里把 width 定义为只读访问器，始终跟随节点实际宽度，忽略污染性写入。
    Object.defineProperty(previewWidget, 'width', {
        configurable: true,
        get() { return node.size?.[0] || 0; },
        set(_) { /* 忽略外部写入，防止预览区溢出节点 */ },
    });
    previewWidget.onRemove = () => {
        _cancelRestorePreview();
        player.destroy();
        fileInput.remove();
    };

    const origOnResize = node.onResize;
    node.onResize = function (size) {
        const r = origOnResize?.apply(this, arguments);
        requestAnimationFrame(() => player.resize());
        return r;
    };

    // 模式切换保留节点实例，不会重新执行 onAdded/onConfigure。
    // 因此必须显式重建新 DOM 的布局监听，并同步播放器布局。
    const modeSettings = app.ui?.settings;
    let modeFrame = 0;
    const onVideoModeChanged = () => {
        if (modeFrame) cancelAnimationFrame(modeFrame);
        modeFrame = requestAnimationFrame(() => {
            modeFrame = 0;
            node._xzgVideoVueLayout?.dispose();
            node._xzgVideoVueLayout = null;
            const enabled = !!globalThis.LiteGraph?.vueNodesMode;
            if (enabled) delete node.minHeight;
            else node.minHeight = 500;
            player.setFlexLayout(enabled, VIDEO_PREVIEW_MIN_H + VIDEO_PREVIEW_HINT_H, VIDEO_PREVIEW_MIN_H);
            applyPreviewHostLayout(enabled);
            Object.assign(hintText.style, {
                flex: enabled ? "0 0 auto" : "",
                minWidth: enabled ? "0" : "",
                boxSizing: enabled ? "border-box" : "",
            });
            _xzgFixVueWidgetGutter(node);
            player.resize();
            node.setDirtyCanvas?.(true, true);
        });
    };
    modeSettings?.addEventListener?.("Comfy.VueNodes.Enabled.change", onVideoModeChanged);
    if (dynamicMode) {
        const added = node.onAdded;
        node.onAdded = function () {
            const result = added?.apply(this, arguments);
            if (previewHost.isConnected) previewHost.restorePlayer();
            return result;
        };
    }

    const origOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        _cancelRestorePreview();
        _xzgHideLaserLine();
        modeSettings?.removeEventListener?.("Comfy.VueNodes.Enabled.change", onVideoModeChanged);
        if (modeFrame) cancelAnimationFrame(modeFrame);
        this._xzgVideoVueLayout?.dispose();
        this._xzgVideoVueLayout = null;
        player.destroy();
        fileInput.remove();
        return origOnRemoved?.apply(this, arguments);
    };

    const origOnConfigure = node.onConfigure;
    node.onConfigure = function (info) {
        origOnConfigure?.apply(this, arguments);
        _scheduleVideoPreviewRestore();
        requestAnimationFrame(() => {
            _xzgFixVueWidgetGutter(node);
            _applyWidgetStyles(node);
            _updateRatioWidgets(node);
            player.resize();
        });
    };

    // 从后端输出捕获视频真实帧率 + 实际加载帧数 + 宽高
    const origOnExecuted = node.onExecuted;
    node.onExecuted = function (output) {
        origOnExecuted?.apply(this, arguments);
        if (!output || !player) return;
        // 执行后立即加载预览视频覆盖预览区（ComfyUI 内置 executed 处理会调用 node.onExecuted，
        // 一定触发；api.addEventListener 的 executed 事件在新版前端可能分发到不同 api 实例，
        // 不能作为唯一路径）。output 即 ui 数据（含 video_preview/video_info）。
        // 只有播放器仍指向同一结果文件时才跳过重复通知。
        _loadPreviewFromOutput?.(output.ui || output);
        // ComfyUI onExecuted output 结构：{ result: [...], ui: {...} }
        // video_info 是返回值数组的第三个元素（index 2）
        const result = output.result || output;
        let vi = null;
        if (Array.isArray(result)) {
            vi = result[2];
        } else if (result && typeof result === "object") {
            // 新版后端把权威 video_info 以"数组包 dict"放入 ui 返回（与 video_preview 同构；
            // ComfyUI 会把 ui 内顶层 dict 键化为键名数组、顶层字符串拆为字符数组，值均丢失）；
            // 兼容旧格式字符串/dict，旧后端则从返回值数组 result[2] 读取
            const rawVi = result.video_info || result.xzg_video_info || null;
            let viTmp = null;
            if (Array.isArray(rawVi) && rawVi.length > 0 && rawVi[0] && typeof rawVi[0] === "object") {
                viTmp = rawVi[0];
            } else if (typeof rawVi === "string") {
                try { viTmp = JSON.parse(rawVi); } catch (_) { viTmp = null; }
            } else if (rawVi && typeof rawVi === "object" && !Array.isArray(rawVi)) {
                viTmp = rawVi;
            }
            vi = viTmp;
        }
        if (vi) {
            // 缓存源视频信息（预览加载恢复原视频帧数时的兜底）
            // 同时缓存后端权威 skip_frames/frame_limit：预览视频覆盖预览区后，
            // _applyLoadRange 以此为准设置红蓝条，避免被前端读值（外部 easy int 等
            // widgets_values 异步迁移）或旧值覆盖，保证蓝条位置 = 红条 + 上限（如跳过100+上限200 → 蓝条300）
            _lastExecutedInfo = {
                source_frame_count: typeof vi.source_frame_count === "number" ? vi.source_frame_count : 0,
                source_fps: typeof vi.source_fps === "number" ? vi.source_fps : 0,
                range_fps: typeof vi.range_fps === "number" ? vi.range_fps : 0,
                range_frame_count: typeof vi.range_frame_count === "number" ? vi.range_frame_count : 0,
                skip_frames: typeof vi.skip_frames === "number" ? vi.skip_frames : 0,
                frame_limit: typeof vi.frame_limit === "number" ? vi.frame_limit : 0,
                // 片段窗口（秒）：批处理逐段执行时红蓝杠应按片段在全片时间线上的位置定位，
                // 而非 skip_frames（批处理时跳过帧数恒 0，会导致红杠压在 0、进度退化成段内坐标）
                segment_start: typeof vi.segment_start === "number" ? vi.segment_start : 0,
                segment_end: typeof vi.segment_end === "number" ? vi.segment_end : 0,
            };
            const fps = vi.range_fps || vi.loaded_fps || vi.source_fps;
            if (typeof fps === "number" && fps > 0) {
                player.applyBackendFps(fps, vi.source_fps, vi.range_frame_count);
            }
            // 原视频真实帧数（后端探测，权威值）优先写入：
            // setTotalFrames(loaded_frame_count) 在 _sourceTotalFrames 为 null 时（原视频尚未加载完即运行）
            // 会用"处理后帧数"顶替，导致红蓝杠基于预览帧数错位（如跳过100+上限240，蓝杠被压到240）。
            if (typeof vi.source_frame_count === "number" && vi.source_frame_count > 0) {
                player._sourceTotalFrames = vi.source_frame_count;
            }
            // 记录原视频分辨率（供视频编辑器继承：自定义宽高为0时用此值）
            const sw = vi.source_width, sh = vi.source_height;
            if (typeof sw === "number" && typeof sh === "number" && sw > 0 && sh > 0) {
                node._xzgSourceWidth = Math.round(sw);
                node._xzgSourceHeight = Math.round(sh);
            }
            // 用后端实际加载的帧数（准确，避免前端推算误差）
            const lf = vi.loaded_frame_count;
            if (typeof lf === "number" && lf > 0) {
                player.setTotalFrames(lf);
            }
            // 用后端实际加载的宽高同步预览比例
            const lw = vi.loaded_width;
            const lh = vi.loaded_height;
            if (typeof lw === "number" && typeof lh === "number" && lw > 0 && lh > 0) {
                player.setCustomSize(lw, lh);
            }
            // 用后端返回的原始宽高/帧数更新标签
            updateVideoInfoLabels();
            // 运行后以后端权威值为准设置加载范围（红蓝条）：
            // 外部 easy int 等连线输入在 ComfyUI 机制下前端读值不可靠（widgets_values 异步迁移），
            // 必须等运行工作流后由后端实际使用的 skip/limit 更新，预览视频覆盖预览区时才正确。
            // 片段窗口（批处理逐段）优先：按 segment_start/segment_end 换算全片帧坐标定位红蓝杠，
            // 否则红杠恒压在 0（skip_frames 为"跳过帧数"控件值，批处理时恒 0）、进度退化成段内坐标。
            if (typeof vi.skip_frames === "number" && typeof vi.frame_limit === "number") {
                updateWidgetBounds?.();
                const segRange = _segmentRangeOf(vi);
                if (segRange) {
                    player.setLoadRange(segRange.skip, segRange.limit);
                } else {
                    player.setLoadRange(Math.max(0, vi.skip_frames), Math.max(0, vi.frame_limit));
                }
            } else {
                // 旧后端无 frame_limit 时回退：从控件/连线读值
                _applyLoadRange?.();
            }
        }
    };

    fileInput.addEventListener("change", async (e) => {
        const files = Array.from(e.target.files || []).filter(f => isVideoFilename(f.name));
        if (files.length === 0) return;
        // 上传进度覆盖层：小文件也显示真实字节进度（此前仅大文件可见，导致"看不到进度条"）
        const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
        const flowToken = ++_uploadFlowToken;
        _uploadLoadingActive = true;
        showUploadProgress(true, 0, totalBytes);
        const uploaded = await uploadVideoFiles(files, (done, total) => {
            if (flowToken !== _uploadFlowToken) return;
            showUploadProgress(true, done, total);
        });
        if (flowToken !== _uploadFlowToken) return; // 已被新一次上传流程接管
        if (uploaded.length > 0) {
            node._xzgAppendVideoQueue?.(uploaded);
            const videoWidget = node.widgets?.find(w => w.name === "视频");
            if (videoWidget) {
                // 上传完成 → 进入"正在加载视频"阶段：刷新列表 + 播放器解码可能耗时
                // （含 HEVC 等编码的后端转码），期间不关闭遮罩，避免"100% 卡很久/无反馈"
                showUploadProgress(true, totalBytes, totalBytes, "loading");
                await refreshVideoCombo(videoWidget, uploaded[0]);
                if (flowToken !== _uploadFlowToken) return;
                player.load(getVideoUrl(videoWidget.value));
                // 上传新视频后重算预览比例：外部连线驱动的残留宽高未运行前
                // 回退为新视频原始比例（详见 applyRatioForNewVideo）
                applyRatioForNewVideo();
                // 遮罩由播放器 onLoadedMetadata/onError 关闭（_uploadLoadingActive 匹配时）
                return;
            }
        }
        _uploadLoadingActive = false;
        showUploadProgress(false);
        fileInput.value = "";
        node.setDirtyCanvas?.(true, true);
    });

    const origProcessDrop = node.processDrop;
    node.processDrop = function (e) {
        // 1. 操作系统文件拖入 → 上传 + 加载
        const files = Array.from(e.dataTransfer?.files || []).filter(f => isVideoFilename(f.name));
        if (files.length > 0) {
            e.preventDefault?.();
            e.stopPropagation?.();
            const dt = new DataTransfer();
            files.forEach(f => dt.items.add(f));
            fileInput.files = dt.files;
            fileInput.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
        }

        // 2. ComfyUI 内部拖入（从预览面板/文件列表拖出视频文件名）
        const textData = e.dataTransfer?.getData('text/plain');
        if (textData) {
            // 去掉 [output]/[input]/[temp] 后缀再判断扩展名
            let rawName = textData;
            for (const s of [' [output]', ' [input]', ' [temp]']) {
                if (rawName.endsWith(s)) {
                    rawName = rawName.slice(0, -s.length);
                    break;
                }
            }
            if (isVideoFilename(rawName)) {
                e.preventDefault?.();
                e.stopPropagation?.();
                // 直接用 getVideoUrl 解析文件名 + 类型，加载视频
                _isPreviewLoaded = false;
                player.load(getVideoUrl(textData));
                // 如果是 input 类型，同步下拉列表
                if (textData.includes(' [input]') || !textData.includes(' [')) {
                    const videoWidget = node.widgets?.find(w => w.name === "视频");
                    if (videoWidget) {
                        refreshVideoCombo(videoWidget, rawName);
                    }
                }
                return true;
            }
        }

        return origProcessDrop?.apply(this, arguments);
    };

    // 用 setTimeout 而非 requestAnimationFrame：后台/最小化的标签页 rAF 会被浏览器暂停，
    // 导致初始化不完整（预览加载、事件注册等不生效，运行工作流后预览区不更新）。
    // setTimeout 在后台同样执行，且 0ms 与"下一帧初始化"语义等价。
    setTimeout(() => {
        const videoWidget = node.widgets?.find(w => w.name === "视频");
        if (videoWidget) {
            const origCb = videoWidget.callback;
            videoWidget.callback = function (value) {
                origCb?.apply(this, arguments);
                const url = getVideoUrl(value);
                _isPreviewLoaded = false;
                _cancelRestorePreview();
                // 空选时显示内置占位 logo 视频（与后端空选执行一致），而非"双击上传视频"空态
                player.load(url || (value === _NO_VIDEO_VALUE ? _fallbackPreviewUrl() : ""));
                applyRatioForNewVideo();
            };
            _scheduleVideoPreviewRestore();
        }

        // 快剪联动按钮：静默导出快剪时间线 → 自动加载到当前节点（仅化神级保留）
        if (fastcutBtn) {
        const _fastcutOriginalText = "快剪";
        // 只更新文字 span，保留前面的 🎬 图标
        const _setFastcutText = (text) => {
            const spans = fastcutBtn.querySelectorAll("span");
            const textSpan = spans[spans.length - 1];
            if (textSpan) textSpan.textContent = text;
        };
        fastcutBtn.addEventListener("mouseenter", () => {
            if (fastcutBtn.disabled) return;
            fastcutBtn.style.color = "#fff";
        });
        fastcutBtn.addEventListener("mouseleave", () => {
            if (fastcutBtn.disabled) return;
            fastcutBtn.style.color = "#dcc85b";
        });
        fastcutBtn.onclick = () => {
            // 防止重复点击
            if (fastcutBtn.disabled) return;
            fastcutBtn.disabled = true;
            _setFastcutText("等待确认...");
            fastcutBtn.style.color = "#fff";

            // 注册回调：用户在快剪中点击"确认"→ 导出完成后加载到当前节点
            // 兼容两种签名：
            //   旧：(filename, type)   → 双字符串
            //   新：(data)             → { filename, type, audio_only, ... }
            window._xzgOnVideoEditorExport = (firstArg, secondArg) => {
                const isObj = firstArg && typeof firstArg === "object" && !Array.isArray(firstArg);
                const data = isObj ? firstArg : null;
                const filename = data ? (data.filename || "") : (firstArg || "");
                const type = data ? (data.type || "output") : (secondArg || "output");
                // 纯音频导出时交给回调消费，当前节点（视频加载器）不处理
                if (data && data.audio_only) return;
                if (data?.clips?.length && node._xzgAppendVideoQueue) {
                    node.properties.xzgMultiVideo = true;
                    const toggle = node.widgets?.find(w => w.name === "多视频队列");
                    if (toggle) toggle.value = true;
                    node._xzgAppendVideoQueue(data.clips.map(clip => `${clip.filename} [${clip.type || "output"}]`));
                    node._xzgVideoPlayer?.resize();
                }
                const annotated = `${filename} [${type}]`;
                if (videoWidget) {
                    videoWidget.value = annotated;
                    videoWidget.callback?.(annotated);
                } else {
                    player.load(getVideoUrl(annotated));
                    applyRatioForNewVideo();
                }
            };

            const confirmCallback = (result) => {
                node._xzgFastcutEditorOpen = false;
                fastcutBtn.disabled = false;
                if (result && result.error) {
                    _setFastcutText("失败");
                    fastcutBtn.style.color = "#ff6b6b";
                    console.warn("[小珠光] 快剪加载失败:", result.error);
                    setTimeout(() => {
                        _setFastcutText(_fastcutOriginalText);
                        fastcutBtn.style.color = "#dcc85b";
                    }, 2000);
                } else if (result && result.filename && !result.audio_only) {
                    _setFastcutText("已加载");
                    fastcutBtn.style.color = "#9FC615";
                    setTimeout(() => {
                        _setFastcutText(_fastcutOriginalText);
                        fastcutBtn.style.color = "#dcc85b";
                    }, 1500);
                } else if (result && result.audio_only) {
                    // 音频导出被视频加载器忽略（交给音频加载器）
                    _setFastcutText("已导出音频");
                    fastcutBtn.style.color = "#9FC615";
                    setTimeout(() => {
                        _setFastcutText(_fastcutOriginalText);
                        fastcutBtn.style.color = "#dcc85b";
                    }, 1500);
                } else {
                    // 无结果（用户直接关闭但未导出）→ 恢复按钮
                    _setFastcutText(_fastcutOriginalText);
                    fastcutBtn.style.color = "#dcc85b";
                }
            };

            // 打开快剪编辑器前隐藏预览区内所有悬浮按钮，避免浮在编辑器上方
            node._xzgFastcutEditorOpen = true;
            try {
                [fastcutBtn, node._xzgDavinciBtn, node._xzgLoaderQuickCutBtn,
                 node._xzgLoaderExportDavinciBtn, node._xzgLoaderOutSettingsBtn,
                 node._xzgLoaderClipboardBtn, node._xzgLoaderSettingsBtn,
                 node._xzgVideoMediaLibraryBtn, node._xzgVideoMediaFavoriteBtn].forEach(b => {
                    b && (b.style.opacity = "0");
                });
            } catch (e) {}
            // 打开快剪编辑器，并传入 confirmCallback
            // modeFilter: "video" → 快剪只显示视频格式、隐藏「导出」按钮（仅「确认」导出）
            if (typeof window._xzgOpenVideoEditor === "function") {
                window._xzgOpenVideoEditor({ confirmCallback, modeFilter: "video",
                    allowMultiClipOutput: !!node._xzgAppendVideoQueue && !node._xzgVideoQueuePending });
            } else {
                // 兼容：启动器未加载（理论上不会发生），恢复按钮
                _setFastcutText("快剪未加载");
                fastcutBtn.style.color = "#ff6b6b";
                fastcutBtn.disabled = false;
                setTimeout(() => {
                    _setFastcutText(_fastcutOriginalText);
                    fastcutBtn.style.color = "#dcc85b";
                }, 2000);
            }
        };
        }
        // 同步强制帧率到播放器
        const fpsWidget = node.widgets?.find(w => w.name === "强制帧率");
        // 帧率变化时更新label（包括播放器初始化和自动检测）
        player.onFpsChange = (fps) => {
            updateFpsLabel(fps);
            updateVideoInfoLabels();
        };
        if (fpsWidget) {
            const origFpsCb = fpsWidget.callback;
            fpsWidget.callback = function (value) {
                origFpsCb?.apply(this, arguments);
                const fps = Number(value);
                if (fps > 0) {
                    player.setFrameRate(fps);
                } else {
                    player.resetFrameRate();
                }
            };
            const initFps = Number(fpsWidget.value);
            if (initFps > 0) {
                player.setFrameRate(initFps);
            } else {
                player.resetFrameRate();
            }
        }
        // 同步自定义宽高到播放器，预览比例随参数变化
        const wWidget = node.widgets?.find(w => w.name === "自定义宽度");
        const hWidget = node.widgets?.find(w => w.name === "自定义高度");


        // ═══════════════════════════════════════════════════════════════════
        // 预览视频重置机制：
        //   工作流运行后，预览视频（转码后的临时文件）会覆盖播放器，
        //   导致播放条总帧数变为处理后的帧数，与原视频不一致。
        //   当分辨率/跳过帧/加载上限变化时，立即重载原视频，
        //   播放条总帧数恢复为原视频总帧数，已有 setCustomSize/setLoadRange
        //   机制会自动应用当前参数进行渲染。
        // ═══════════════════════════════════════════════════════════════════
        // _isPreviewLoaded 声明提升至 bind 作用域（见 let _loadPreviewFromOutput 处）：
        // processDrop 与内存模式切换 _xzgSetVideoLoaderMode 也在 bind 作用域写入该标志，
        // 原先只在 setTimeout 闭包内声明，跨作用域写入会抛 ReferenceError

        const _resetToSourceVideo = () => {
            if (!_isPreviewLoaded) return;
            const vw = node.widgets?.find(w => w.name === "视频");
            if (!vw?.value) return;

            // 保存当前播放头位置（按帧数）
            const fps = player._frameRate || 24;
            const savedFrame = Math.round((player._currentTime || 0) * fps);

            _isPreviewLoaded = false;
            // 延迟一帧执行 load，确保拖动的 pointerup 事件先处理完毕，
            // 避免页面重渲染导致数字输入框意外进入编辑模式
            requestAnimationFrame(() => {
                if (_isPreviewLoaded) return;
                player.setPreviewLoaded(false);
                player.load(getVideoUrl(vw.value));
            });

            // 加载完成后重新应用参数并恢复播放头
            const origOnLoaded = player.onLoadedMetadata;
            player.onLoadedMetadata = function () {
                try {
                    syncCustomSize();
                    // 这里已是"重置后重新加载原视频"，只需应用加载范围，避免再次重置
                    _applyLoadRange?.();
                    // 恢复播放头（clamp 到加载范围内）
                    if (savedFrame > 0) {
                        const skip = Math.max(0, parseInt(_resolveLinkedValue("跳过帧数")) || 0);
                        const limit = Math.max(0, parseInt(_resolveLinkedValue("帧数上限")) || 0);
                        const total = player.getSourceTotalFrames ? player.getSourceTotalFrames() : 0;
                        let end = total > 0 ? total : savedFrame + 1;
                        if (limit > 0) end = Math.min(end, skip + limit);
                        const targetFrame = Math.max(skip, Math.min(savedFrame, Math.max(skip, end - 1)));
                        player.seek(targetFrame / fps);
                    }
                } finally {
                    player.onLoadedMetadata = origOnLoaded;
                    if (origOnLoaded) origOnLoaded.apply(this, arguments);
                }
            };
        };

        const syncCustomSize = () => {
            const ratioW = node.widgets?.find(w => w.name === "视频比例");
            const ratioVal = ratioW?.value;
            // 预设比例模式：根据预设值直接设置预览比例
            if (ratioVal && ratioVal !== "自定义比例") {
                if (ratioVal === "原始比例") {
                    // 清除自定义比例，使用视频原始比例
                    player.setCustomSize(0, 0);
                } else {
                    // 解析 "横屏16:9" / "竖屏9:16" / "等比1:1" 等
                    const m = String(ratioVal).match(/(\d+)\s*[:：]\s*(\d+)/);
                    if (m) {
                        player.setCustomSize(parseInt(m[1], 10), parseInt(m[2], 10), { aspectRatioOnly: true });
                    }
                }
                return;
            }
            // 自定义比例：同时兼容 widget 直接输入和外部连线输入。
            // 外部连线守卫：宽/高任一来自外部连线时，未运行工作流前不驱动预览比例——
            // ComfyUI 机制下未执行前读不到上游真实输出（前端读到的只是上游节点控件
            // 的默认值，如 512），连线接入瞬间/上游值变化时若按它更新会把预览错误地
            // 改成 512×512。保持当前比例不变，运行工作流后由 onExecuted 的后端权威
            // video_info 宽高更新。本地手填 widget（无连线）不受影响，仍即时反馈。
            const cwInp = node.inputs?.find(x => x.name === "自定义宽度");
            const chInp = node.inputs?.find(x => x.name === "自定义高度");
            if ((cwInp && cwInp.link != null) || (chInp && chInp.link != null)) {
                return;
            }
            const cw = _resolveLinkedValue("自定义宽度");
            const ch = _resolveLinkedValue("自定义高度");
            player.setCustomSize(cw, ch);
        };
        // 暴露给右键菜单调用（尽早赋值，避免后续代码异常导致无法访问）
        node._xzgSyncCustomSize = syncCustomSize;
        [wWidget, hWidget].forEach(w => {
            if (!w) return;
            const origCb = w.callback;
            w.callback = function (value) {
                origCb?.apply(this, arguments);
                syncCustomSize();
            };
        });

        // 当连线变化时（widget 被转为 input 或外部连线接入/断开），重新同步预览比例
        const origOnConnectionsChange = node.onConnectionsChange;
        const _xzgUpstreamHooks = new Set();
        const _hookUpstreamWidget = (originNode, inputName) => {
            if (!originNode || !originNode.widgets) return;
            const pw = originNode.widgets[0] || originNode.widgets.find(x => x.name === inputName);
            if (!pw || pw._xzgHooked) return;
            pw._xzgHooked = true;
            _xzgUpstreamHooks.add(pw);
            const origPwCb = pw.callback;
            pw.callback = function (value) {
                origPwCb?.apply(this, arguments);
                // 宽高 → 同步预览比例；跳过/上限 → 同步加载范围（红蓝头）
                if (inputName === "跳过帧数" || inputName === "帧数上限") {
                    _syncLoadRange?.();
                } else {
                    syncCustomSize();
                }
            };
        };
        const _hookAllUpstream = () => {
            ["自定义宽度", "自定义高度", "跳过帧数", "帧数上限"].forEach(name => {
                const inp = node.inputs?.find(x => x.name === name);
                if (!inp || !inp.link) return;
                const graph = node.graph;
                const link = graph?.links?.[inp.link];
                if (!link) return;
                _hookUpstreamWidget(graph.getNodeById(link.origin_id), name);
            });
        };
        node.onConnectionsChange = function (side, slot, connected, link_info) {
            origOnConnectionsChange?.apply(this, arguments);
            // 仅处理 input 侧变化（side === 1 为 input，LiteGraph 约定）
            if (side === 1) {
                const inp = this.inputs?.[slot];
                if (inp && (inp.name === "自定义宽度" || inp.name === "自定义高度" ||
                            inp.name === "跳过帧数" || inp.name === "帧数上限")) {
                    setTimeout(() => { _hookAllUpstream(); syncCustomSize(); _syncLoadRange?.(); }, 0);
                }
            }
        };

        // 工作流加载后重新同步（graph configure 后连线才可用）
        const rotationWidget = node.widgets?.find(w => w.name === "旋转角度");
        const syncRotation = () => player.setSourceRotation(parseInt(rotationWidget.value, 10) || 0);
        if (rotationWidget) {
            const origRotationCb = rotationWidget.callback;
            rotationWidget.callback = function () {
                origRotationCb?.apply(this, arguments);
                _resetToSourceVideo();
                syncRotation();
            };
            syncRotation();
        }
        const origOnAfterGraphConfigured = node.onAfterGraphConfigured;
        node.onAfterGraphConfigured = function () {
            origOnAfterGraphConfigured?.apply(this, arguments);
            if (rotationWidget) syncRotation();
            setTimeout(() => { _hookAllUpstream(); syncCustomSize(); _syncLoadRange?.(); _applyRatioModeFit(); }, 0);
        };

        syncCustomSize();
        const limitWidget = node.widgets?.find(w => w.name === "帧数上限");
        const skipWidget = node.widgets?.find(w => w.name === "跳过帧数");

        // 更新控件的 min/max 边界约束
        updateWidgetBounds = () => {
            if (!skipWidget && !limitWidget) return;
            // 支持上游连线输入：优先读取连线值（widget 转 input 后自身 value 不更新）
            const skipVal = Math.max(0, parseInt(_resolveLinkedValue("跳过帧数")) || 0);
            // 帧数上限只限制拖动时的位置；数值输入沿用节点 BIGMAX，不跟随跳过帧数变化。
            if (limitWidget) {
                const totalFrames = typeof player.getSourceTotalFrames === "function"
                    ? player.getSourceTotalFrames()
                    : (player._sourceTotalFrames || 0);
                if (totalFrames > 0) {
                    limitWidget._xzgDragMax = Math.max(1, totalFrames - skipVal);
                }
            }
        };

        // 仅应用加载范围（红蓝头定位），不重置回原视频。
        // 用于视频/预览加载完成后的 onLoadedMetadata —— 预览（合成覆盖）加载完成后若走
        // _syncLoadRange 会立即把刚盖上的预览重置回原视频（"只盖一瞬间"）。参数变化时才重置。
        _applyLoadRange = () => {
            updateWidgetBounds();
            // 预览视频已加载（运行工作流后）：优先用后端权威 video_info 的 skip/limit。
            // 外部整数输入（easy int 等）时前端读值不可靠（widgets_values 异步迁移），
            // 且后端对越界值做过 clamp；预览加载完成后若被 _applyLoadRange 用前端旧值覆盖，
            // 会导致红蓝条与真实输出不一致（如跳过100+上限200，蓝条应300却被压在200/50）。
            let skip, limit;
            if (_isPreviewLoaded && _lastExecutedInfo
                && typeof _lastExecutedInfo.skip_frames === "number"
                && typeof _lastExecutedInfo.frame_limit === "number") {
                // 片段窗口优先：按片段起点/终点在全片时间线上定位红蓝杠
                const seg = _segmentRangeOf(_lastExecutedInfo);
                if (seg) {
                    skip = seg.skip;
                    limit = seg.limit;
                } else {
                    skip = Math.max(0, _lastExecutedInfo.skip_frames);
                    limit = Math.max(0, _lastExecutedInfo.frame_limit);
                }
            } else {
                // 外部连线守卫：跳过/上限任一来自外部连线时，未运行工作流前不驱动红蓝条——
                // 未执行前读不到上游真实输出（前端读到的只是上游控件默认值），连线接入瞬间
                // /上游值变化时若按它更新会把红蓝条推到错误位置。保持现状，运行工作流后
                // 由 onExecuted 的后端权威值更新。本地手填 widget（无连线）不受影响。
                const skipInp = node.inputs?.find(x => x.name === "跳过帧数");
                const limitInp = node.inputs?.find(x => x.name === "帧数上限");
                if ((skipInp && skipInp.link != null) || (limitInp && limitInp.link != null)) {
                    return;
                }
                // 无连线：读本地控件值（widget 转 input 后自身 value 不更新）
                skip = Math.max(0, parseInt(_resolveLinkedValue("跳过帧数")) || 0);
                limit = Math.max(0, parseInt(_resolveLinkedValue("帧数上限")) || 0);
            }
            if (typeof player.setLoadRange === "function") {
                player.setLoadRange(skip, limit);
            }
        };
        _syncLoadRange = () => {
            // 参数变化（用户交互 / 上游变化）：先重置回原视频再应用加载范围
            _resetToSourceVideo();
            _applyLoadRange();
        };
        // 供外部（如「视频批处理」编排器）调用：清掉最后一次执行覆盖的预览，
        // 回到原始加载的视频（批处理运行时预览会跟随每段输出，结束后需要恢复）
        node._xzgResetLoaderPreview = () => {
            try {
                _lastExecutedInfo = null;
                _resetToSourceVideo();
                _applyLoadRange?.();
            } catch (_) {}
        };
        if (limitWidget) {
            const origLimitCb = limitWidget.callback;
            limitWidget.callback = function (value) {
                origLimitCb?.apply(this, arguments);
                updateFrameLimitLabel();
                // 记下用户设定的基准加载窗口：批处理逐段运行会把该控件改成每段的窗口，
                // 任务被终止/异常退出后靠这个基准复位；「预览分段」也用它校正分段范围
                node.properties = node.properties || {};
                node.properties.xzgBaseLimit = Math.max(0, Math.floor(Number(value ?? limitWidget.value) || 0));
                // 蓝杠拖动中：播放器 _showFrameAtSourceFrame 已实时 seek 截止画面，
                // 此时 _syncLoadRange 会 _resetToSourceVideo 重新加载原视频，覆盖实时预览
                // （表现为画面不跟蓝杠/不断重载）。松手后（isDraggingMarker=false）正常重置。
                if (player._isDraggingMarker && player._draggingMarkerType === 'end') return;
                _syncLoadRange();
            };
        }
        if (skipWidget) {
            const origSkipCb = skipWidget.callback;
            skipWidget.callback = function (value) {
                origSkipCb?.apply(this, arguments);
                // 同上：记录基准跳过帧数，供批处理结束后/重新分段时复位
                node.properties = node.properties || {};
                node.properties.xzgBaseSkip = Math.max(0, Math.floor(Number(value ?? skipWidget.value) || 0));
                // 跳过帧数变化时，帧数上限的 min 跟随变化
                _syncLoadRange();
            };
        }
        updateFrameLimitLabel();
        _syncLoadRange();
        // 视频比例变化时切换自定义宽度/高度的行为
        const ratioWidget = node.widgets?.find(w => w.name === "视频比例");
        if (ratioWidget) {
            const origRatioCb = ratioWidget.callback;
            ratioWidget.callback = function (value) {
                origRatioCb?.apply(this, arguments);
                _updateRatioWidgets(node);
                syncCustomSize();
            };
        }
        _updateRatioWidgets(node);
        // 比例模式（裁剪/拉伸/留边）变化时同步播放器适配模式：
        // 留边(letterbox) 直接用本体/外部宽高即可在预览区看到正确黑边，无需等运行后 temp 视频
        const ratioModeWidget = node.widgets?.find(w => w.name === "比例模式");
        if (ratioModeWidget) {
            const origRmCb = ratioModeWidget.callback;
            ratioModeWidget.callback = function (value) {
                origRmCb?.apply(this, arguments);
                _applyRatioModeFit();
                // 模式切换后 surface 尺寸规则可能变化（铺满 vs 等比留边），重新计算
                player._updateSurfaceSize?.();
            };
        }
        _applyRatioModeFit();

        // ═══════════════════════════════════════════════════════════════════
        // 工作流执行后自动加载预览视频到预览区（立即加载策略）
        // 核心思路：
        //   视频加载器是 OUTPUT_NODE = True，ComfyUI 在节点执行完后立即发送
        //   executed 事件，detail.output 里直接包含 ui.video_preview 数据，
        //   不需要轮询 history，也不用等下游节点执行完毕。
        //   execution_success 兜底处理节点被缓存等极端情况。
        // ═══════════════════════════════════════════════════════════════════

        let _previewLoadedForPrompt = new Set();  // 记录已经加载过 preview 的 prompt_id，避免重复
        let _executedPreviewUrl;

        _loadPreviewFromOutput = (output, promptId) => {
            if (promptId && _previewLoadedForPrompt.has(promptId)) return false;
            if (!output) return false;
            const previewList = output?.video_preview;
            if (!Array.isArray(previewList) || previewList.length === 0) return false;
            const preview = previewList[0];
            const filename = preview?.filename;
            if (!filename) return false;

            // 新版后端把权威 video_info 以"数组包 dict"放入 ui 返回（output.video_info[0]），
            // 预览视频覆盖预览区后用它更新正确比例；兼容旧格式字符串/dict
            // （不兼容 ComfyUI 键化/拆字符数组的格式，其值已丢失）
            const _executedViRaw = output?.video_info || output?.xzg_video_info || null;
            let _executedVi = null;
            if (Array.isArray(_executedViRaw) && _executedViRaw.length > 0
                && _executedViRaw[0] && typeof _executedViRaw[0] === "object") {
                _executedVi = _executedViRaw[0];
            } else if (typeof _executedViRaw === "string") {
                try { _executedVi = JSON.parse(_executedViRaw); } catch (_) { _executedVi = null; }
            } else if (_executedViRaw && typeof _executedViRaw === "object" && !Array.isArray(_executedViRaw)) {
                _executedVi = _executedViRaw;
            }
            const subfolder = preview?.subfolder || "";
            const type = preview?.type || "temp";
            const params = new URLSearchParams({ filename, type, subfolder });
            const url = `/view?${params.toString()}`;
            if (_isPreviewLoaded && _executedPreviewUrl === url && player.getSrc() === url) {
                if (promptId) _previewLoadedForPrompt.add(promptId);
                return true;
            }
            _cancelRestorePreview();
            _restoreFadePending = false;
            _executedPreviewUrl = url;
            console.warn("[小珠光视频加载器] (立即)加载预览视频到预览区: " + filename);
            // 保存原视频总帧数/帧率：预览视频(输出片段)帧数 < 原视频，
            // 播放条分母必须始终是源总帧数（如全片1000帧），不能变成段帧数。
            // load(url, { isPreview: true }) 已让播放器保留 _sourceTotalFrames/_sourceFps，
            // 这里再兜底恢复一次（源视频尚未加载完时用最近一次执行的 video_info）。
            const savedSourceTotalFrames = player._sourceTotalFrames
                || (_lastExecutedInfo ? _lastExecutedInfo.source_frame_count : 0) || 0;
            const savedSourceFps = player._sourceFps
                || (_lastExecutedInfo ? _lastExecutedInfo.source_fps : 0) || 0;
            player.load(url, { isPreview: true });
            _isPreviewLoaded = true;
            // 预览视频解码完成后恢复原视频总帧数/帧率，确保加载范围标记基于原视频计算
            const origOnLoadedPreview = player.onLoadedMetadata;
            player.onLoadedMetadata = function () {
                if (savedSourceTotalFrames) player._sourceTotalFrames = savedSourceTotalFrames;
                if (savedSourceFps) player._sourceFps = savedSourceFps;
                // 预览视频覆盖预览区后，用后端权威宽高覆盖 _customRatio 更新正确比例：
                // 自定义宽高等由外部整数输入（easy int 等）提供时，前端读值不可靠
                // （widgets_values 异步迁移），且 executed 消息不含返回值数组、onExecuted 可能
                // 拿不到 video_info；预览视频本身就是按最终参数转码的，其宽高即最终输出比例，
                // 覆盖后预览区比例与输出一致（参考版本通过临时视频覆盖预览区驱动比例）。
                let _pw = null, _ph = null;
                if (_executedVi && typeof _executedVi.loaded_width === "number" && typeof _executedVi.loaded_height === "number"
                    && _executedVi.loaded_width > 0 && _executedVi.loaded_height > 0) {
                    _pw = _executedVi.loaded_width;
                    _ph = _executedVi.loaded_height;
                }
                const _dec = player._currentDecoder;
                if ((!_pw || !_ph) && _dec && _dec.width && _dec.height) {
                    _pw = _dec.width;
                    _ph = _dec.height;
                }
                if (_pw && _ph) {
                    player.setCustomSize(_pw, _ph);
                }
                // 预览视频已加载：切换到预览坐标（播放起点=0，终点=预览帧数），避免 seek 到预览文件中间/末尾导致播放瞬间结束
                player.setPreviewLoaded(true);
                player._updateLoadRangeMarkers();
                player._updateRangeDisplay();
                player.onLoadedMetadata = origOnLoadedPreview;
                if (origOnLoadedPreview) origOnLoadedPreview.apply(this, arguments);
            };
            node.setDirtyCanvas(true, true);
            if (promptId) _previewLoadedForPrompt.add(promptId);
            return true;
        };

        // executed 事件：OUTPUT_NODE 执行完后立即发送，payload 自带 output
        const _onExecuted = ({ detail }) => {
            if (!detail) return;
            if (String(detail.node) !== String(node.id)) return;
            _loadPreviewFromOutput(detail.output, detail.prompt_id);
        };
        api.addEventListener("executed", _onExecuted);

        // execution_cached：节点被缓存跳过（同样会被视为已执行），也要尝试加载 preview
        const _onExecutionCached = async ({ detail }) => {
            const nodes = detail?.nodes || [];
            if (!nodes.includes(Number(node.id)) && !nodes.includes(String(node.id))) return;
            const promptId = detail?.prompt_id;
            if (!promptId) return;
            try {
                const resp = await fetch(`/api/history/${promptId}`);
                if (!resp.ok) return;
                const history = await resp.json();
                const promptHistory = history?.[promptId] || history;
                const outputs = promptHistory?.outputs || {};
                const nodeOutput = outputs[String(node.id)];
                _loadPreviewFromOutput(nodeOutput, promptId);
            } catch (_) {}
        };
        api.addEventListener("execution_cached", _onExecutionCached);

        // 兜底：execution_success 时若还没加载，从 history 再试一次（比如 OUTPUT_NODE 标记未生效的情况）
        const _onExecutionSuccess = async ({ detail }) => {
            const promptId = detail?.prompt_id;
            if (!promptId) return;
            if (_previewLoadedForPrompt.has(promptId)) return;
            try {
                const resp = await fetch(`/api/history/${promptId}`);
                if (!resp.ok) return;
                const history = await resp.json();
                const promptHistory = history?.[promptId] || history;
                const outputs = promptHistory?.outputs || {};
                const nodeOutput = outputs[String(node.id)];
                _loadPreviewFromOutput(nodeOutput, promptId);
            } catch (_) {}
        };
        api.addEventListener("execution_success", _onExecutionSuccess);

        // 开始新执行时清理旧的 prompt_id 记录（防止内存无限增长）
        const _onExecutionStart = ({ detail }) => {
            // 只保留最近 5 个 prompt_id，避免记录无限增长
            if (_previewLoadedForPrompt.size > 8) {
                const arr = Array.from(_previewLoadedForPrompt);
                _previewLoadedForPrompt = new Set(arr.slice(arr.length - 5));
            }
            // 新执行开始，若被缓存（execution_cached 在 execution_start 之前发）
            // 那 prompt_id 已经在 Set 里了，没关系，_loadPreviewFromOutput 会跳过
        };
        api.addEventListener("execution_start", _onExecutionStart);

        // 节点移除时清理所有事件监听，避免内存泄漏
        const _origOnRemoved = node.onRemoved;
        node.onRemoved = function () {
            try { api.removeEventListener("executed", _onExecuted); } catch (_) {}
            try { api.removeEventListener("execution_cached", _onExecutionCached); } catch (_) {}
            try { api.removeEventListener("execution_success", _onExecutionSuccess); } catch (_) {}
            try { api.removeEventListener("execution_start", _onExecutionStart); } catch (_) {}
            _origOnRemoved?.apply(this, arguments);
        };

        player.resize();
    });
}

app.registerExtension({
    name: "xiaozhuguang.video_loader",
    getCustomWidgets() {
        return {
            XZGINT: (node, name, data) => _xzgCreateNumberWidget(node, name, data),
            XZGFLOAT: (node, name, data) => _xzgCreateNumberWidget(node, name, data),
            XZGCOMBO: (node, name, data) => _xzgCreateComboWidget(node, name, data),
        };
    },
    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        // 低内存版（XiaozhuguangVideoLoaderLM）复用全部前端交互，
        // 仅播放器选项不同（LRU 池/流式打开/流式音频），见 bindVideoLoaderInteractions 的 isLM
        // 「小珠光视频加载-化神级」（XiaozhuguangVideoLoaderDaVinci）由 xzg_video_loader_davinci.js 单独绑定
        const isLM = nodeData.name === "XiaozhuguangVideoLoaderLM";
        if (nodeData.name !== "XiaozhuguangVideoLoader" && !isLM) {
            return;
        }
        {
            // 强制帧率：强制走自定义 number widget，从源头避免原生 combo 列表
            if (nodeData.input?.required?.["强制帧率"]) {
                nodeData.input.required["强制帧率"][1].widgetType = "XZGFLOAT";
            }
            // 注入自定义 widget 类型：INT/FLOAT → XZG 数值控件，combo(数组) → XZGCOMBO 自定义下拉
            // 完全绕过 ComfyUI 原生 combo 渲染，避免出现输入 value 框
            for (const inp of Object.values({ ...nodeData.input?.required, ...nodeData.input?.optional })) {
                if (!inp || !inp[1]) continue;
                if (["INT", "FLOAT"].includes(inp[0])) {
                    inp[1].widgetType ??= "XZG" + inp[0];
                } else if (Array.isArray(inp[0])) {
                    inp[1].widgetType ??= "XZGCOMBO";
                }
            }
            const correctOutputs = [_tr("图像"), _tr("音频"), _tr("视频信息")];
            if (nodeData.outputs && Array.isArray(nodeData.outputs)) {
                nodeData.outputs.forEach((out, i) => {
                    if (correctOutputs[i]) out.name = correctOutputs[i];
                });
            }
            if (nodeData.output_name && Array.isArray(nodeData.output_name)) {
                nodeData.output_name = nodeData.output_name.slice(0, correctOutputs.length).map((n, i) => correctOutputs[i] || n);
            }
            const origOnNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                const r = origOnNodeCreated?.apply(this, arguments);
                // 「从快剪加载」仅化神级保留：视频加载器/低内存版不创建该按钮
                bindVideoLoaderInteractions(this, isLM, { fastcut: false });
                _xzgPatchCanvasPrompt();
                _applyWidgetStyles(this);
                _xzgFixVueWidgetGutter(this);
                if (this.outputs) {
                    this.outputs.forEach((out, i) => {
                        if (correctOutputs[i]) {
                            out.name = correctOutputs[i];
                            out.label = correctOutputs[i];
                        }
                    });
                }
                return r;
            };

            // 绕过状态更新（画布重绘时同步）
            const origOnDrawBackground = nodeType.prototype.onDrawBackground;
            nodeType.prototype.onDrawBackground = function (ctx) {
                if (this._xzgVideoPlayer && this._xzgUpdateBypassState) {
                    this._xzgUpdateBypassState();
                }
                return origOnDrawBackground?.apply(this, arguments);
            };
        }
    },
});
