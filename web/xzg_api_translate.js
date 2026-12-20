import { app } from "../../scripts/app.js";

const PRESETS = {
    "智谱": { api_url: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-flash-250414" },
    "百度千帆": { api_url: "https://qianfan.baidubce.com/v2", model: "ernie-4.5-turbo-128k" },
};
const GGUF_PROVIDER = "Hy-MT2 (GGUF)";
const API_WIDGETS = new Set(["api_key", "model", "target_language", "instructions", "timeout"]);

function removeUnusedUrlInputs(node) {
    // Workflows and pasted nodes can restore widget sockets independently.
    for (let i = (node.inputs?.length ?? 0) - 1; i >= 0; i--) {
        const input = node.inputs[i];
        if (input.link != null) continue;
        if (input.name === "api_url" || input.widget?.name === "api_url") {
            node.removeInput(i);
        }
    }
}

function updateMode(node, provider, resize) {
    const gguf = provider === GGUF_PROVIDER;
    const previousHeight = resize ? node.computeSize()[1] : 0;
    for (const widget of node.widgets) {
        if (widget.name === "provider") {
            if (!resize) widget.hidden = gguf;
        } else if (widget.name === "api_url") {
            widget.hidden = true;
        } else if (API_WIDGETS.has(widget.name)) {
            widget.hidden = gguf;
        } else if (widget.name.startsWith("gguf_")) {
            widget.hidden = !gguf;
        }
    }
    if (resize) {
        const height = node.computeSize()[1];
        node.setSize([node.size[0], Math.max(height, node.size[1] + height - previousHeight)]);
    }
    node.setDirtyCanvas?.(true, true);
}

function applyPreset(node, provider, resetModel) {
    const preset = PRESETS[provider];
    if (!preset) return;
    for (const name of ["api_url", "model"]) {
        const widget = node.widgets?.find(item => item.name === name);
        if (!widget) continue;
        // Loading a workflow must retain an explicitly chosen model.
        if (name === "model" && !resetModel && String(widget.value ?? "").trim()) continue;
        widget.value = preset[name];
        widget.callback?.(widget.value);
    }
    node.setDirtyCanvas?.(true, true);
}

app.registerExtension({
    name: "xiaozhuguang.api_translate.presets",
    loadedGraphNode(node) {
        if ((node.comfyClass || node.type) !== "XiaozhuguangAPITranslate") return;
        removeUnusedUrlInputs(node);
    },
    nodeCreated(node) {
        if ((node.comfyClass || node.type) !== "XiaozhuguangAPITranslate") return;
        // Defer until ComfyUI has finished registering widget inputs and links.
        const scheduleCleanup = () => requestAnimationFrame(() => removeUnusedUrlInputs(node));
        scheduleCleanup();
        const provider = node.widgets?.find(item => item.name === "provider");
        const apiKey = node.widgets?.find(item => item.name === "api_key");
        if (!provider || !apiKey || provider._xzgTranslatePresetInstalled) return;
        provider._xzgTranslatePresetInstalled = true;
        // Hidden widgets still have LiteGraph sockets near the title bar.
        // Keep slot indices stable for saved workflows and existing links.
        const hiddenInput = input => {
            const name = input?.widget?.name ?? input?.name;
            return node.widgets.some(widget => widget.name === name && widget.hidden);
        };
        const hitTest = node.getSlotInPosition;
        if (hitTest) {
            node.getSlotInPosition = function (...args) {
                const hit = hitTest.apply(this, args);
                return hit?.input && hiddenInput(hit.input) ? null : hit;
            };
        }
        const connect = node.onConnectInput;
        node.onConnectInput = function (slot, ...args) {
            if (hiddenInput(this.inputs?.[slot])) return false;
            return connect?.call(this, slot, ...args) ?? true;
        };
        const widgets = [...node.widgets];
        const model = widgets.find(widget => widget.name === "gguf_model");
        const first = [model, provider, apiKey].filter(Boolean);
        const ordered = [...first, ...widgets.filter(widget => !first.includes(widget))];
        const toOriginal = ordered.map(widget => widgets.indexOf(widget));
        node.widgets.splice(0, widgets.length, ...ordered);

        // Keep workflow values in their original order so existing saves still load.
        const configureWidgets = node.configure;
        node.configure = function (info, ...args) {
            if (Array.isArray(info?.widgets_values)) {
                const values = info.widgets_values;
                info = { ...info, widgets_values: [
                    ...toOriginal.map(index => values[index]),
                    ...values.slice(widgets.length),
                ] };
            }
            const result = configureWidgets.call(this, info, ...args);
            scheduleCleanup();
            return result;
        };
        const serialize = node.onSerialize;
        node.onSerialize = function (info, ...args) {
            if (Array.isArray(info.widgets_values)) {
                const values = [...info.widgets_values];
                toOriginal.forEach((index, position) => {
                    info.widgets_values[index] = values[position];
                });
            }
            return serialize?.call(this, info, ...args);
        };

        let lastApiProvider;
        const callback = provider.callback;
        provider.callback = function (value, ...args) {
            const result = callback?.call(this, value, ...args);
            if (PRESETS[value]) {
                applyPreset(node, value, lastApiProvider !== undefined && lastApiProvider !== value);
                lastApiProvider = value;
            }
            updateMode(node, value, true);
            node.graph?.change?.();
            return result;
        };
        const configure = node.onConfigure;
        node.onConfigure = function (...args) {
            const result = configure?.apply(this, args);
            if (provider.value === GGUF_PROVIDER && ["小珠光翻译", "小珠光翻译（旧版）"].includes(this.title)) {
                this.title = "小珠光本地翻译";
            }
            // Older workflows can restore the retired original-text output.
            if (this.outputs?.length > 1) this.removeOutput(1);
            lastApiProvider = PRESETS[provider.value] ? provider.value : undefined;
            applyPreset(this, provider.value, false);
            updateMode(this, provider.value, false);
            return result;
        };
        lastApiProvider = PRESETS[provider.value] ? provider.value : undefined;
        applyPreset(node, provider.value, false);
        updateMode(node, provider.value, false);
    },
});
