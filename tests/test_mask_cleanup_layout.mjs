import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

let extension;
const source = fs.readFileSync(new URL("../web/xzg_mask_cleanup_repair.js", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "");
vm.runInNewContext(source, { app: { registerExtension(value) { extension = value; } } });

const current = ["erode_dilate", "tapered_corners", "fill_holes", "remove_isolated_pixels", "smooth", "mask_binarize", "temporal_smooth_radius", "position_smoothing_frames", "scale_smoothing_frames", "contour_smoothing_radius"];
class Node {
    constructor() { this.widgets = current.map(name => ({ name, value: name === "tapered_corners" || name === "mask_binarize" ? false : null })); }
    configure(info) { info.widgets_values.forEach((value, i) => { this.widgets[i].value = value; }); }
    values() { return Object.fromEntries(this.widgets.map(widget => [widget.name, widget.value])); }
}
extension.beforeRegisterNodeDef(Node, { name: "XiaozhuguangMaskCleanupRepair" });

test("both nodes migrate old smoothing strengths only once and leave contour radius alone", () => {
    let atbc;
    vm.runInNewContext(fs.readFileSync(new URL("../web/xzg_atbc.js", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, ""), {app:{registerExtension(value){ atbc = value; }}});
    class Crop {
        constructor() { this.widgets = current.slice(-3).map(name => ({name})); }
        configure(info) { info.widgets_values.forEach((v,i) => this.widgets[i].value = v); }
    }
    atbc.beforeRegisterNodeDef(Crop, {name:"XiaozhuguangATBC"});
    for (const node of [new Node(), new Crop()]) {
        const prefix = node instanceof Node ? [0,false,0,0,0,false,0] : [];
        const info = {widgets_values:[...prefix,1,2,1], xzg_smoothing_frames:true};
        node.configure(info);
        assert.deepEqual(node.widgets.slice(-3).map(w => w.value), [0,3,1]);
        node.onSerialize(info);
        node.configure(info);
        assert.deepEqual(node.widgets.slice(-3).map(w => w.value), [1,2,1]);
    }
});

test("old cleanup and repair switches do not overwrite expansion", () => {
    const node = new Node();
    node.configure({ widgets_values: [true, .3, "收缩重建", 4, 32, 2, 4, false, 12, 3, 2, 1, 5, true, .7, true] });
    const values = node.values();
    assert.equal(values.erode_dilate, 12);
    assert.equal(values.cleanup_enabled, undefined);
    assert.equal(values.repair_enabled, undefined);
    assert.equal(values.tapered_corners, true);
    assert.equal(values.mask_binarize, true);
    assert.equal(values.mask_threshold, undefined);
    assert.equal(values.smooth, 0);
});

test("workflows predating binary controls keep new defaults", () => {
    const node = new Node();
    node.configure({ widgets_values: [false, .3, "连通区域", 4, 32, 2, 4, false, -3, 0, 0, 0, 0] });
    assert.equal(node.values().erode_dilate, -3);
    assert.equal(node.values().mask_binarize, false);
    assert.equal(node.values().mask_threshold, undefined);
});

test("current workflow order is unchanged on reload", () => {
    const node = new Node();
    const values = [6, true, 2, 0, 3, false, 4, 21, 53, 2];
    const withSwitch = [...values.slice(0, 2), true, ...values.slice(2)];
    node.configure({ widgets_values: withSwitch });
    assert.deepEqual(node.widgets.map(widget => widget.value), values);
    node.configure({ widgets_values: [6, true, false, 2, 1, 3, true, 4, 21, 53, 2] });
    assert.deepEqual(node.widgets.map(widget => widget.value), [6, true, 0, 0, 0, true, 4, 21, 53, 2]);
    const withThreshold = [...withSwitch.slice(0, 7), .8, ...withSwitch.slice(7)];
    node.configure({ widgets_values: withThreshold });
    assert.deepEqual(node.widgets.map(widget => widget.value), values);
    const withCleanup = [...values.slice(0, 2), false, .4, 64, ...withThreshold.slice(2)];
    node.configure({ widgets_values: withCleanup });
    assert.deepEqual(node.widgets.map(widget => widget.value), values);
    const withMethod = [...withCleanup.slice(0, 4), "收缩重建", ...withCleanup.slice(4)];
    node.configure({ widgets_values: withMethod });
    assert.deepEqual(node.widgets.map(widget => widget.value), values);
    const withBlur = [...withMethod.slice(0, 10), 4, ...withMethod.slice(10)];
    node.configure({ widgets_values: withBlur });
    assert.deepEqual(node.widgets.map(widget => widget.value), values);
    const withDuration = [...withBlur.slice(0, 6), 3, ...withBlur.slice(6)];
    node.configure({ widgets_values: withDuration });
    assert.deepEqual(node.widgets.map(widget => widget.value), values);
    const previous = [...withDuration.slice(0, 5), 2, ...withDuration.slice(5)];
    node.configure({ widgets_values: [...previous.slice(0, 8), 4, ...previous.slice(8)] });
    assert.deepEqual(node.widgets.map(widget => widget.value), values);
    node.configure({ widgets_values: previous });
    assert.deepEqual(node.widgets.map(widget => widget.value), values);
    node.configure({ widgets_values: values });
    assert.deepEqual(node.widgets.map(widget => widget.value), values);
});
