import { app } from "../../scripts/app.js";

const LEGACY_WIDGETS = [
    "cleanup_enabled", "threshold", "method", "shrink", "min_pixels", "min_frames", "edge_grow",
    "repair_enabled", "erode_dilate", "fill_holes", "remove_isolated_pixels", "smooth", "blur",
    "mask_binarize", "mask_threshold", "tapered_corners",
];

app.registerExtension({
    name: "Xiaozhuguang.MaskCleanupRepair",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "XiaozhuguangMaskCleanupRepair") return;
        const configure = nodeType.prototype.configure;
        nodeType.prototype.configure = function (info, ...args) {
            const values = info?.widgets_values;
            // Older workflows start with the cleanup switch; expansion is now first.
            if (Array.isArray(values) && typeof values[0] === "boolean") {
                const saved = Object.fromEntries(LEGACY_WIDGETS.map((name, index) => [name, values[index]]));
                if (!saved.repair_enabled) saved.fill_holes = saved.remove_isolated_pixels = saved.smooth = 0;
                info = { ...info, widgets_values: (this.widgets || []).map(widget =>
                    saved[widget.name] !== undefined ? saved[widget.name] : widget.value) };
            } else if (Array.isArray(values) && typeof values[2] === "boolean") {
                // 新版第 3 项是填补小孔的数值。旧版此处为清理或修复开关。
                const repairIndex = typeof values[4] === "string"
                    ? [6, 7, 8, 9].find(i => typeof values[i] === "boolean")
                    : typeof values[5] === "boolean" ? 5 : 2;
                if (repairIndex !== undefined) {
                    const repairs = values[repairIndex] ? values.slice(repairIndex + 1, repairIndex + 4) : [0, 0, 0];
                    const binary = repairIndex + (typeof values[repairIndex + 4] === "number" ? 5 : 4);
                    const hasThreshold = repairIndex !== 2 || values.length === 12;
                    info = { ...info, widgets_values: [...values.slice(0, 2), ...repairs,
                        ...values.slice(binary, binary + 1), ...values.slice(binary + (hasThreshold ? 2 : 1))] };
                }
            }
            if (Array.isArray(info?.widgets_values) && !info.xzg_zero_off) {
                const saved = [...info.widgets_values];
                for (const name of ["position_smoothing_frames", "scale_smoothing_frames"]) {
                    const index = this.widgets?.findIndex(w => w.name === name) ?? -1;
                    if (index < 0) continue;
                    if (saved[index] === 1) saved[index] = 0;
                    else if (saved[index] === 2) saved[index] = 3;
                }
                info = { ...info, widgets_values: saved };
            }
            return configure?.call(this, info, ...args);
        };
        const serialize = nodeType.prototype.onSerialize;
        nodeType.prototype.onSerialize = function(info, ...args) {
            const result = serialize?.call(this, info, ...args);
            info.xzg_zero_off = true;
            return result;
        };
    },
});
