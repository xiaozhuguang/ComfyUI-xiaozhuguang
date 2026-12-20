import { app } from "../../scripts/app.js";
import { xzgT } from "./xzg_i18n.js";

function simplify(info) {
    const values = info.widgets_values;
    if (Array.isArray(values) && values.length > 1) {
        info.widgets_values = [values[1]];
    }
    if (info.inputs) {
        info.inputs = info.inputs.filter(input =>
            ["image", "mask", "kilopixels"].includes(input.name));
    }
    delete info.xzg_margin_percent;
    delete info.xzg_smoothing_frames;
    delete info.xzg_zero_off;
}

function migrateGraph(graph) {
    const targets = new Map();
    for (const node of graph.nodes ?? []) {
        if (node.type !== "XiaozhuguangATBC") continue;
        simplify(node);
        targets.set(node.id, node.inputs ?? []);
    }
    const removed = new Set();
    if (targets.size && Array.isArray(graph.links)) {
        graph.links = graph.links.filter(link => {
            if (!link) return true;
            const inputs = targets.get(link.target_id ?? link[3]);
            if (!inputs) return true;
            const id = link.id ?? link[0];
            const slot = inputs.findIndex(input => input.link === id);
            if (slot < 0) {
                removed.add(id);
                return false;
            }
            if (Array.isArray(link)) link[4] = slot;
            else link.target_slot = slot;
            return true;
        });
    }
    if (removed.size) {
        for (const node of graph.nodes) {
            for (const output of node.outputs ?? []) {
                if (output.links) output.links = output.links.filter(id => !removed.has(id));
            }
        }
    }
    for (const sub of graph.definitions?.subgraphs ?? []) migrateGraph(sub);
}

app.registerExtension({
    name: "xiaozhuguang.atbcCropToggle",
    beforeConfigureGraph: migrateGraph,
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name === "XiaozhuguangATBC") {
            const configure = nodeType.prototype.configure;
            nodeType.prototype.configure = function(info, ...args) {
                simplify(info);
                return configure.call(this, info, ...args);
            };
            return;
        }
        if (nodeData.name !== "XiaozhuguangATBCV2") return;
        const smoothingWidgets = ["position_smoothing_frames", "scale_smoothing_frames"];
        const defaultFillColor = nodeData.input?.optional?.fill_color?.[1]?.default ?? "#FFFFFF";
        const needsDefaultFillColor = value => typeof value !== "string" || value.trim() === "1";
        const sync = node => {
            const mask = node.inputs?.find(input => input.name === "mask");
            if (mask) {
                mask.type = "MASK";
                mask.label = mask.localized_name = xzgT("遮罩", "Mask");
            }
            const widget = name => node.widgets?.find(w => w.name === name);
            const color = widget("fill_color");
            if (color && needsDefaultFillColor(color.value)) color.value = defaultFillColor;
            const margin = widget("margin_percent");
            if (margin && !Number.isFinite(margin.value)) margin.value = 10;
            for (const name of smoothingWidgets) {
                const item = widget(name);
                const defaultValue = nodeData.input?.optional?.[name]?.[1]?.default;
                if (item && !Number.isFinite(item.value) && Number.isFinite(defaultValue)) {
                    item.value = defaultValue;
                }
            }
            node.setDirtyCanvas?.(true, true);
        };
        const created = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function (...args) {
            const result = created?.apply(this, args);
            sync(this);
            return result;
        };
        const connections = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function (...args) {
            const result = connections?.apply(this, args);
            setTimeout(() => sync(this), 0);
            return result;
        };
        const configure = nodeType.prototype.configure;
        nodeType.prototype.configure = function (info, ...args) {
            const index = this.widgets?.findIndex(w => w.name === "enable_crop") ?? -1;
            const values = info?.widgets_values;
            // Old schema: smooth at 6, sum at 7, pixels at 8, mode at 9.
            // New schema places smooth directly below mode, at 9.
            if (Array.isArray(values) && typeof values[6] === "number" && typeof values[7] === "boolean") {
                info = { ...info, widgets_values: [...values] };
                const [smooth] = info.widgets_values.splice(6, 1);
                info.widgets_values.splice(9, 0, smooth);
            }
            // The crop toggle replaces the former numeric threshold in the same slot.
            // Legacy thresholds must not be restored as boolean widget values.
            if (index >= 0 && Array.isArray(values) && typeof values[index] === "number") {
                info = { ...info, widgets_values: [...info.widgets_values] };
                info.widgets_values[index] = true;
            }
            // Remove the retired pixel-expansion slot after normalizing the old order.
            const normalized = info?.widgets_values;
            if (Array.isArray(normalized) && typeof normalized[7] === "number"
                && ["遮罩平滑", "视频稳定跟踪"].includes(normalized[8])) {
                info = { ...info, widgets_values: [...normalized] };
                info.widgets_values.splice(7, 1);
            }
            const marginIndex = this.widgets?.findIndex(w => w.name === "margin_percent") ?? -1;
            if (marginIndex >= 0 && Array.isArray(info?.widgets_values)) {
                const saved = [...info.widgets_values];
                if (["遮罩平滑", "逐帧裁剪", "视频稳定跟踪", "人脸构图"].includes(saved[marginIndex])) {
                    saved.splice(marginIndex, 1);
                    if (typeof saved[marginIndex] === "number") saved.splice(marginIndex, 1);
                    if (["稳定优先", "紧凑优先"].includes(saved[marginIndex])) saved.splice(marginIndex, 1);
                    if (["固定大小", "动态缩放"].includes(saved[marginIndex])) saved.splice(marginIndex, 1);
                    if (["扩充", "变形"].includes(saved[marginIndex])) saved.splice(marginIndex, 1);
                    info = { ...info, widgets_values: saved };
                }
            }
            if (marginIndex >= 0 && Array.isArray(info?.widgets_values) && !info.xzg_margin_percent) {
                const values = [...info.widgets_values];
                values[marginIndex] = 10;
                info = { ...info, widgets_values: values };
            }
            if (Array.isArray(info?.widgets_values) && !info.xzg_zero_off) {
                const values = [...info.widgets_values];
                for (const name of smoothingWidgets) {
                    const index = this.widgets?.findIndex(w => w.name === name) ?? -1;
                    if (index >= 0 && Number.isFinite(values[index])) {
                        const frames = info.xzg_smoothing_frames ? values[index]
                            : Math.min(240, Math.round(values[index] * 6));
                        values[index] = frames <= 1 ? 0 : Math.max(3, frames);
                    }
                }
                info = { ...info, widgets_values: values };
            }
            const colorIndex = this.widgets?.findIndex(w => w.name === "fill_color") ?? -1;
            const savedValues = info?.widgets_values;
            if (colorIndex >= 0 && Array.isArray(savedValues) && colorIndex < savedValues.length
                && needsDefaultFillColor(savedValues[colorIndex])) {
                const values = [...savedValues];
                values[colorIndex] = defaultFillColor;
                info = { ...info, widgets_values: values };
            }
            const result = configure?.call(this, info, ...args);
            sync(this);
            return result;
        };
        const serialize = nodeType.prototype.onSerialize;
        nodeType.prototype.onSerialize = function(info, ...args) {
            const result = serialize?.call(this, info, ...args);
            info.xzg_margin_percent = true;
            info.xzg_smoothing_frames = true;
            info.xzg_zero_off = true;
            return result;
        };
    },
});
