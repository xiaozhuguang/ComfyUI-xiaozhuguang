import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const source = fs.readFileSync(new URL("../web/xzg_video_save_davinci.js", import.meta.url), "utf8")
    .replace(/^import\s[\s\S]*?;\r?\n/gm, "");
const loaderSource = fs.readFileSync(new URL("../web/xzg_video_loader.js", import.meta.url), "utf8");
const previewUrlFunction = loaderSource.slice(loaderSource.indexOf("function getVideoUrl"), loaderSource.indexOf("function _extractFilename"));

test("send saved video updates only enabled Godlike loader and preserves output path", async () => {
    const calls = [];
    const widget = { name: "视频", options: { values: [] }, callback: value => calls.push(value) };
    const target = { type: "XiaozhuguangVideoLoaderDaVinci", widgets: [widget] };
    const node = { _xzgVideoOutput: { filename: "clip.mp4", subfolder: "renders", type: "output" },
        graph: { _nodes: [target, { type: target.type, mode: 4 }, { type: "XiaozhuguangVideoLoader" }] } };
    let visible = true;
    let selection;
    const context = vm.createContext({ app: { registerExtension() {} }, URLSearchParams,
        xzgMenuItemVisible: () => visible,
        xzgShowLoaderTargetSelector: (targets, options) => { selection = { targets, options }; }, node });
    vm.runInContext(previewUrlFunction + source + '\n_toast = () => {};', context);
    const items = vm.runInContext("_savedVideoMenu(node)", context);
    await items[0].callback();
    assert.equal(widget.value, "renders/clip.mp4 [output]");
    assert.deepEqual(calls, [widget.value]);
    assert.ok(widget.options.values.includes(widget.value));
    const second = { type: target.type, widgets: [{ name: "视频" }],
        _xzgVideoPlayer: { load(url) { this._src = url; } } };
    node.graph._nodes.push(second);
    vm.runInContext("_savedVideoMenu(node)[0].callback()", context);
    assert.deepEqual(Array.from(selection.targets), [target, second]);
    assert.equal(selection.options.title, "选择目标视频加载器-化神级");
    await selection.options.onSelect(second);
    assert.equal(second.widgets[0].value, "renders/clip.mp4 [output]");
    const preview = new URL(second._xzgVideoPlayer._src, "http://localhost").searchParams;
    assert.equal(preview.get("filename"), "clip.mp4");
    assert.equal(preview.get("subfolder"), "renders");
    assert.equal(preview.get("type"), "output");
    visible = false;
    assert.equal(vm.runInContext("_savedVideoMenu(node).length", context), 0);
    visible = true; delete node._xzgVideoOutput;
    assert.equal(vm.runInContext("_savedVideoMenu(node)[0].disabled", context), true);
});
