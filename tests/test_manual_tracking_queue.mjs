import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import { queueScoped, executionId } from "../web/lib/xzg_scoped_queue.mjs";

test("selected mask tracking nodes support default, custom and cleared shortcuts", async () => {
    const source = fs.readFileSync(new URL("../web/xzg_shortcuts.js", import.meta.url), "utf8");
    let starts = 0;
    let fullscreenOpens = 0;
    let saved = [];
    const node = {
        type: "VideoWatermarkDetector", selected: false,
        xzgStartMaskTracking() { starts++; },
        xzgOpenMaskTrackingFullscreen() { fullscreenOpens++; },
    };
    const ctx = vm.createContext({
        window: {}, document: {addEventListener() {}, querySelector() {}, getElementById() {}},
        app: {canvas: {graph: {_nodes: [node]}}, registerExtension() {}},
        api: {fetchApi: async () => ({ok: true, json: async () => ({shortcuts: saved})})},
    });
    const runtime = source.slice(0, source.indexOf("async function openSettingsDialog"));
    vm.runInContext(runtime.replace(/^import .*;\r?$/gm, "") +
        "\nglobalThis.handleKey = onKeyDown; globalThis.load = loadShortcuts;", ctx);
    const press = (key, options = {}) => {
        let consumed = false;
        ctx.handleKey({key, preventDefault() { consumed = true; }, stopImmediatePropagation() {}, ...options});
        return consumed;
    };
    await ctx.load();
    assert.equal(press("s"), false);
    assert.equal(press("g"), false);
    node.selected = true;
    assert.equal(press("g", {target: {closest: selector => selector.startsWith("input")}}), false);
    assert.equal(press("g"), true);
    press("g", {repeat: true});
    assert.equal(fullscreenOpens, 1);
    assert.equal(press("s", {target: {closest: selector => selector.startsWith("input")}}), false);
    assert.equal(press("s"), true);
    press("s", {repeat: true});
    assert.equal(starts, 1);
    saved = [{action: "start_mask_tracking", key: "T", shift: true}];
    await ctx.load();
    assert.equal(press("s"), false);
    assert.equal(press("T", {shiftKey: true}), true);
    saved[0].key = "";
    await ctx.load();
    assert.equal(press("s"), false);
    assert.equal(starts, 2);
    saved.push({action: "open_mask_tracking_fullscreen", key: "H", ctrl: true});
    await ctx.load();
    assert.equal(press("g"), false);
    assert.equal(press("h", {ctrlKey: true}), true);
    saved[1].key = "";
    await ctx.load();
    assert.equal(press("g"), false);
    assert.equal(press("h", {ctrlKey: true}), false);
    assert.equal(fullscreenOpens, 2);
});

test("external masks filter sparse tracks before replacing existing annotations", () => {
    const source = fs.readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
    const start = source.indexOf("        const applyMaskImport =");
    const original = {1: {0: [{}]}};
    const state = {manualKeyframes: original, srcKey: "video"};
    const notices = [];
    let writes = 0;
    const ctx = vm.createContext({
        state, trackingRequest: null, trackBtns: Array(8), extraSelectedTracks: new Set(),
        trackingNotice: message => notices.push(message), upgradeImportedCurve() {},
        normalizeTrackOrder() {}, refreshTrackBtns() {}, redraw() {}, writeData() { writes++; },
    });
    vm.runInContext(`let pendingMaskImport, trackUnlocked;
        ${source.slice(start, source.indexOf("        let previewKey;", start))}
        globalThis.importMasks = tracks => {
            pendingMaskImport = {id: "import"};
            applyMaskImport({mask_import: [{id: "import", tracks}]});
        };`, ctx);
    const sparse = Object.fromEntries(Array.from({length: 9}, (_, frame) => [frame * 2, {}]));
    const dense = {...sparse, 18: {}};
    ctx.importMasks({0: sparse});
    assert.equal(state.manualKeyframes, original);
    assert.equal(writes, 0);
    assert.match(notices[0], /没有轨道达到 10/);
    ctx.importMasks({0: dense, 1: sparse});
    assert.deepEqual(Object.keys(state.autoTracking.tracks), ["1"]);
    assert.equal(state.autoTracking.tracks[1], dense);
    assert.equal(writes, 1);
});

for (const mode of ["button", "import", "shortcut", "points-shortcut"]) {
    const points = mode === "points-shortcut";
    const button = mode === "button" || mode === "import";
    const importing = mode === "import";
    test(`${mode}: explicitly requests tracking preview without changing the saved graph`, async () => {
        const source = fs.readFileSync(new URL(button ? "../web/xzg_points_editor.js" : "../web/xzg_shortcuts.js", import.meta.url), "utf8");
        const start = source.indexOf(button ? "let pendingMaskImport = null;" : "async function executeNodes(nodes) {");
        const end = source.indexOf(button ? "// 右键菜单追加" : "/** 获取鼠标所在", start);
        const code = source.slice(start, end);
        const original = {
            load: { class_type: "Loader", inputs: {} },
            track: { class_type: points ? "XiaozhuguangPointsEditor" : "VideoWatermarkDetector", inputs: { image: ["load", 0] } },
            unused: { class_type: "SaveImage", inputs: {} },
        };
        if (button) {
            original.mask = { class_type: "MaskSource", inputs: {} };
            original.track.inputs.external_mask = ["mask", 0];
        }
        let submitted;
        const send = async (_, prompt, options) => {
            submitted = prompt;
            assert.deepEqual([...options.partialExecutionTargets], ["track"]);
            return {prompt_id: "tracking"};
        };
        const api = { queuePrompt: send };
        const app = { queuePrompt: async (_, count, ids) => api.queuePrompt(0, { output: original }, {partialExecutionTargets: ids}) };
        const context = vm.createContext({ api, app, queueScoped, executionId, refreshTrackingButtons() {}, node: { id: "track" }, state: {trackId: 1}, queueingUpstream: false, console, hideProgress() {} });
        vm.runInContext(code + (button ? "globalThis.run = runUpstream;" : "globalThis.run = executeNodes;"), context);
        await context.run(button ? importing : [{ id: "track", mode: 0 }], 12);
        assert.deepEqual(Object.keys(submitted.output).sort(), importing ? ["load", "mask", "track"] : ["load", "track"]);
        if (button) {
            assert.deepEqual(original.track.inputs.external_mask, ["mask", 0]);
            assert.equal(submitted.output.track.inputs.external_mask !== undefined, importing);
            assert.equal(typeof submitted.output.track.inputs.mask_import_id === "string", importing);
            assert.equal(submitted.output.track.inputs.mask_import_anchors, importing ? 12 : undefined);
        }
        assert.equal(submitted.output.track.class_type, points ? "XZGPointsEditorLoadPreview" : "XZGManualTrackingLoadPreview");
        assert.equal(original.track.class_type, points ? "XiaozhuguangPointsEditor" : "VideoWatermarkDetector");
        assert.equal(submitted.xzgExecuteToNode, "track");
        assert.equal(submitted.output.unused, undefined);
    });
}
