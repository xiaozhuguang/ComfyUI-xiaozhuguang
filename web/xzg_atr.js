import { app } from "../../scripts/app.js";

function simplify(info, removed = new Set()) {
    info.widgets_values = [];
    delete info.xzg_atr_manual_last;
    delete info.xzg_atr_auto_controls;
    if (info.inputs) {
        info.inputs = info.inputs.filter(input => {
            if (["original_image", "processed_image", "crop_box", "mask"].includes(input.name)) return true;
            if (input.link != null) removed.add(input.link);
            return false;
        });
    }
    for (const output of info.outputs?.splice(1) ?? []) {
        for (const id of output.links ?? []) removed.add(id);
    }
}

function migrateGraph(graph) {
    const removed = new Set();
    const slots = new Map();
    for (const node of graph.nodes ?? []) {
        if (node.type !== "XiaozhuguangATR") continue;
        simplify(node, removed);
        node.inputs?.forEach((input, i) => {
            if (input.link != null) slots.set(input.link, i);
        });
    }
    if (removed.size) {
        graph.links = (graph.links ?? []).filter(link => !link || !removed.has(link.id ?? link[0]));
        for (const node of graph.nodes) {
            for (const input of node.inputs ?? []) {
                if (removed.has(input.link)) input.link = null;
            }
            for (const output of node.outputs ?? []) {
                if (output.links) output.links = output.links.filter(id => !removed.has(id));
            }
        }
    }
    for (const link of graph.links ?? []) {
        if (!link) continue;
        const slot = slots.get(link.id ?? link[0]);
        if (slot == null) continue;
        if (Array.isArray(link)) link[4] = slot;
        else link.target_slot = slot;
    }
    for (const sub of graph.definitions?.subgraphs ?? []) migrateGraph(sub);
}

app.registerExtension({
    name: "xiaozhuguang.atrManualControlsOrder",
    beforeConfigureGraph: migrateGraph,
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (!["XiaozhuguangATR", "XiaozhuguangATRV2"].includes(nodeData.name)) return;
        const configure = nodeType.prototype.configure;
        if (nodeData.name === "XiaozhuguangATR") {
            nodeType.prototype.configure = function (info, ...args) {
                simplify(info);
                return configure.call(this, info, ...args);
            };
            return;
        }

        nodeType.prototype.configure = function (info, ...args) {
            if (Array.isArray(info?.widgets_values) && ![2, 3].includes(info.xzg_atr_auto_controls)) {
                let values = [...info.widgets_values];
                if (!info.xzg_atr_auto_controls && info.xzg_atr_manual_last) {
                    values = values.slice(0, -2);
                } else if (!info.xzg_atr_auto_controls && typeof values[0] === "number" && typeof values[1] === "number") {
                    values = values.slice(2);
                }
                // The automatic toggle was appended after seam_preview.
                if (values.length > 6) values = values.slice(0, 6);
                info = { ...info, widgets_values: values };
            }
            if (Array.isArray(info?.widgets_values) && info.xzg_atr_auto_controls !== 3) {
                const v = info.widgets_values;
                info = { ...info, widgets_values: [v[0], v[2], v[4], v[5]] };
            }
            return configure?.call(this, info, ...args);
        };
        const serialize = nodeType.prototype.onSerialize;
        nodeType.prototype.onSerialize = function (info, ...args) {
            const result = serialize?.call(this, info, ...args);
            info.xzg_atr_auto_controls = 3;
            delete info.xzg_atr_manual_last;
            return result;
        };
    },
});
