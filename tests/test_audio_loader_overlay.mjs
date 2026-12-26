import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../web/xzg_audio_loader.js", import.meta.url), "utf8")
    .replace(/^import\s[\s\S]*?;\r?\n/gm, "");

function installAudioOverlay() {
    const rootGraph = {};
    const subgraph = {};
    const canvas = Object.assign(new EventTarget(), {
        parentElement: { appendChild(element) { element.parentElement = this; } },
        getBoundingClientRect: () => ({ left: 50, top: 26, right: 650, bottom: 426, width: 600, height: 400 }),
    });
    const graphCanvas = { canvas, graph: subgraph, ds: { scale: 1, offset: [0, 0] } };
    const overlay = { style: {}, append() {}, remove() { this.parentElement = null; }, addEventListener() {} };
    const settingsButton = { style: {}, offsetHeight: 20, offsetWidth: 20, setAttribute() {} };
    const sendButton = { style: {}, offsetHeight: 20, offsetWidth: 36, matches: () => false };
    const document = Object.assign(new EventTarget(), { createElement: () => overlay });
    const viewer = { _drawW: 180, _drawH: 120, _drawY: 24, drawOnNode() {} };
    const node = {
        graph: subgraph, pos: [40, 30], size: [180, 180],
        _xzgWaveformViewer: viewer, _xzgAudioLoaderQuickCutBtn: sendButton,
    };
    const context = vm.createContext({
        app: { canvas: graphCanvas, registerExtension() {} },
        document, node,
        xzgT: zh => zh,
        xzgGetPreviewButtonGap: () => 4,
        xzgOrderedPreviewActions: (_, actions) => [...actions],
        xzgPreviewButtonVisible: () => true,
        xzgCloseLoaderSettings() {},
        settingsButton,
    });
    vm.runInContext(source, context);
    vm.runInContext("_createAudioLoaderAction = () => settingsButton; _installAudioLoaderLayout(node);", context);
    return { rootGraph, subgraph, canvas, graphCanvas, overlay, settingsButton, sendButton, document, viewer, node };
}

test("audio settings follow their subgraph across canvas switches", () => {
    const { rootGraph, subgraph, canvas, graphCanvas, overlay, settingsButton, document, viewer, node } = installAudioOverlay();
    assert.equal(settingsButton.style.opacity, "1");

    graphCanvas.graph = rootGraph;
    canvas.dispatchEvent(new Event("litegraph:set-graph"));
    assert.equal(overlay.style.display, "none", "hide immediately on leaving the subgraph");
    document.dispatchEvent(new Event("pointermove"));
    assert.equal(overlay.style.display, "none", "pointer movement on the parent graph must keep it hidden");

    graphCanvas.graph = subgraph;
    canvas.dispatchEvent(new Event("litegraph:set-graph"));
    viewer.drawOnNode();
    assert.equal(overlay.style.display, "", "restore the settings button when the waveform is visible again");
    assert.equal(settingsButton.style.pointerEvents, "auto");

    node.onRemoved();
    assert.equal(overlay.parentElement, null);
});

test("audio buttons follow fractional canvas zoom and disappear when the waveform leaves the viewport", () => {
    const { graphCanvas, overlay, settingsButton, sendButton, node } = installAudioOverlay();

    graphCanvas.ds.scale = 0.625;
    graphCanvas.ds.offset = [5, -12];
    graphCanvas.onDrawOverlay?.();
    assert.equal(settingsButton.style.left, "33.125px");
    assert.equal(settingsButton.style.top, "87.5px");
    assert.equal(settingsButton.style.top, sendButton.style.top);
    assert.equal(settingsButton.style.transform, "scale(0.625)");
    assert.equal(settingsButton.style.transform, sendButton.style.transform);

    graphCanvas.ds.offset = [-400, -12];
    graphCanvas.onDrawOverlay();
    assert.equal(overlay.style.display, "none");

    graphCanvas.ds.offset = [5, -12];
    graphCanvas.onDrawOverlay();
    assert.equal(overlay.style.display, "");

    node.onRemoved();
    graphCanvas.onDrawOverlay();
    assert.equal(overlay.parentElement, null);
});
