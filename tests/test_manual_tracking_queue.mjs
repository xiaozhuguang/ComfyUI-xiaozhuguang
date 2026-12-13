import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import { queueScoped, executionId } from "../web/lib/xzg_scoped_queue.mjs";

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
