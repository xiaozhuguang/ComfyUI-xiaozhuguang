// 小珠光图像-蒙版预览：按「填充模式」把当前用不到的控件置灰、禁止交互。
// 纯前端增强，不参与计算；后端仍然对每个控件做完整校验。
import { app } from "/scripts/app.js";

const NODE_NAME = "XiaozhuguangImageMaskPreview";

// 每种填充模式下真正生效的控件（其余一律置灰）
const ENABLED = {
    "纯色": ["fill_mode", "mask_opacity", "mask_color", "invert_mask"],
    "马赛克": ["fill_mode", "mask_opacity", "invert_mask", "mosaic_block"],
    "彩色马赛克": ["fill_mode", "mask_opacity", "invert_mask", "mosaic_block"],
    "多色边框": ["fill_mode", "mask_opacity", "invert_mask",
                 "border_width", "border_colors", "border_fill"],
};
const FALLBACK = ENABLED["纯色"];
const KNOWN = new Set([
    "fill_mode", "mask_opacity", "mask_color", "invert_mask",
    "border_width", "border_colors", "border_fill", "mosaic_block",
]);

function setWidgetEnabled(widget, enabled) {
    widget._xzgDisabled = !enabled;
    widget.disabled = !enabled;
    const el = widget.element || widget.inputEl;
    if (el && el.style) {
        el.style.opacity = enabled ? "" : "0.35";
        el.style.filter = enabled ? "" : "grayscale(1)";
        el.style.pointerEvents = enabled ? "" : "none";
        el.style.cursor = enabled ? "" : "not-allowed";
        if (el.setAttribute) el.setAttribute("aria-disabled", String(!enabled));
        const inner = el.querySelector ? el.querySelector("input, select, textarea, button") : null;
        if (inner) {
            inner.disabled = !enabled;
            inner.style.cursor = enabled ? "" : "not-allowed";
        }
        if (el.tagName && /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(el.tagName)) el.disabled = !enabled;
    } else if (!widget._xzgGuard) {
        // 没有 DOM 元素（画布绘制的控件）：吞掉回调，点了也不会改值
        const orig = widget.callback;
        widget._xzgGuard = { orig };
        widget.callback = function () {
            if (widget._xzgDisabled) return undefined;
            return orig ? orig.apply(this, arguments) : undefined;
        };
    }
    try { widget.computeSize?.(200); } catch (e) {}
}

function applyWidgetStates(node) {
    if (!node.widgets) return;
    const modeWidget = node.widgets.find((w) => w.name === "fill_mode");
    const mode = modeWidget ? modeWidget.value : "纯色";
    const allow = new Set(ENABLED[mode] || FALLBACK);
    for (const w of node.widgets) {
        if (!KNOWN.has(w.name)) continue;
        setWidgetEnabled(w, allow.has(w.name) || w.name === "fill_mode");
    }
    node.setDirtyCanvas?.(true, true);
}

app.registerExtension({
    name: "XZG.MaskPreview.WidgetState",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_NAME) return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = onNodeCreated ? onNodeCreated.apply(this, arguments) : undefined;
            const node = this;
            const modeWidget = node.widgets?.find((w) => w.name === "fill_mode");
            if (modeWidget) {
                const origCallback = modeWidget.callback;
                modeWidget.callback = function () {
                    const out = origCallback ? origCallback.apply(this, arguments) : undefined;
                    setTimeout(() => applyWidgetStates(node), 0);
                    return out;
                };
                // 右键“转为输入”后值可能由连线驱动，这里只在控件本身变化时刷新
            }
            const onConfigure = node.onConfigure;
            node.onConfigure = function () {
                const out = onConfigure ? onConfigure.apply(this, arguments) : undefined;
                setTimeout(() => applyWidgetStates(node), 0);
                return out;
            };
            [0, 80, 400].forEach((delay) => setTimeout(() => applyWidgetStates(node), delay));
            return result;
        };
    },
    async setup() {
        // 已存在的工作流（扩展加载前就创建好的节点）补一次
        const graph = app.graph;
        if (!graph?._nodes) return;
        for (const node of graph._nodes) {
            if (node.type === NODE_NAME) applyWidgetStates(node);
        }
    },
});
