import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
const hooks = source.slice(source.indexOf("let previewKey;"), source.indexOf("emptyTrackingViewers.set(node"));
const noop = () => {};

test("switching workflows restores only the matching node and video, with the current annotations", () => {
    const trackingPreviews = new Map();
    function create(graph = "a", id = 9, video_id = "clip") {
        const node = {graph: {id: graph}, id};
        const state = {trackId: 1}, view = {}, requests = [];
        const ctx = {
            trackingPreviews, node, state, view, requests, slider: {style:{}}, frameInfo: {style:{}},
            dataWidget: {value: JSON.stringify({video_id, manual: "latest"})},
            chainCallback: (obj, name, fn) => obj[name] = fn,
            queueMicrotask: fn => fn(), requestAnimationFrame: noop, setTimeout: noop,
            stopPlay: noop, hideProgress: noop, trackingRequest: null, loadedPreview: "",
            previewFirstFrame: null, previewGeneration: 0, failedPreviewFrames: new Set(),
            trackUnlocked: new Set([1, 3]), applyPreviewView: noop, syncSize: noop,
            applyMaskImport: noop, refreshTrackBtns: noop, redraw: noop, syncTimelineRange: noop,
            readData: () => state.manual = JSON.parse(ctx.dataWidget.value).manual,
            loadPreviewFrame: (_, i) => requests.push(i),
        };
        vm.runInNewContext(hooks, ctx);
        node.onConfigure();
        return ctx;
    }
    const first = create();
    first.node.onExecuted({preview: [{preview_str: JSON.stringify({
        video_id: "clip", frames: [{filename:"a"}, {filename:"b"}, {filename:"c"}],
    })}]});
    Object.assign(first.state, {frameIdx: 2, trackId: 3, viewSpan: 2, viewStart: 1, manual: "old"});
    Object.assign(first.view, {zoom: 2, x: 8, y: 9});
    first.node.onRemoved();
    for (const other of [create("b"), create("a", 10), create("a", 9, "other")]) {
        assert.equal(other.state.frames, undefined);
    }
    const back = create();
    assert.deepEqual(back.requests, [2, 0, 1]);
    assert.equal(back.frameInfo.innerText, "2/2");
    assert.equal(back.state.trackId, 3);
    assert.equal(back.state.viewSpan, 2);
    assert.equal(back.state.viewStart, 1);
    assert.equal(back.state.manual, "latest");
    assert.deepEqual(back.view, first.view);
    back.state.frames[2] = {loaded: true};
    back.node.onSerialize();
    assert.equal(create().state.image, back.state.frames[2]);
});
