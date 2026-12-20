import { app } from "../../scripts/app.js";

app.registerExtension({
    name: "xiaozhuguang.qwenContextPreset",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "XiaozhuguangQwenModelLoader") return;
        const created = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = created?.apply(this, arguments);
            const node = this;
            const preset = node.widgets?.find(w => w.name === "context_preset");
            const context = node.widgets?.find(w => w.name === "context_length");
            if (!preset || !context) return result;
            const callback = preset.callback;
            preset.callback = function (value, ...args) {
                const previous = callback?.call(this, value, ...args);
                const length = Number(String(value).split(" · ")[1]);
                if (Number.isInteger(length) && !node.graph?.configuring) {
                    context.value = length;
                    context.callback?.call(context, length, node);
                    node.setDirtyCanvas?.(true, true);
                }
                return previous;
            };
            return result;
        };

        // Older workflows stored the VRAM profile in this widget slot.
        const configured = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            const result = configured?.apply(this, arguments);
            const preset = this.widgets?.find(w => w.name === "context_preset");
            const context = this.widgets?.find(w => w.name === "context_length");
            if (preset && context && ["24GB", "48GB"].includes(preset.value)) {
                preset.value = context.value <= 8192 ? "低 · 8192"
                    : context.value <= 16384 ? "中 · 16384" : "高 · 32768";
            }
            return result;
        };
    },
});
