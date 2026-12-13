import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import { queueScoped, executionId, isPartialRun } from "../web/lib/xzg_scoped_queue.mjs";

test("native and editor partial requests bypass video expansion", () => {
    assert.equal(isPartialRun({}, {partialExecutionTargets: ["17:3"]}), true);
    assert.equal(isPartialRun({xzgExecuteToNode: "3"}), true);
    assert.equal(isPartialRun({}, {partialExecutionTargets: []}), false);
    assert.equal(isPartialRun({}), false);
});

test("both live video interceptors forward an unrelated native selection exactly once", async () => {
    const sent = [];
    const api = {async queuePrompt(...args) { sent.push(args); return {prompt_id: "one"}; }};
    const app = {graph: {_nodes: [
        {type: "loader", id: 1, properties: {xzgMultiVideo: true}},
        {type: "scheduler", id: 2},
    ]}};
    const context = vm.createContext({app, api, NODE_TYPE: "loader", SCHEDULER_NODE_TYPE: "scheduler",
        activeSession: null, isPartialRun, setTimeout() { throw new Error("unexpected batch"); }});
    for (const [name, marker] of [["multi_video_queue", "const queuePrompt = api.queuePrompt;"],
        ["video_batch", "const origQueuePrompt = api.queuePrompt;"]]) {
        const source = fs.readFileSync(new URL(`../web/xzg_${name}.js`, import.meta.url), "utf8");
        const start = source.indexOf(marker);
        vm.runInContext(source.slice(start, source.indexOf("\n        };", start) + 11), context);
    }
    const prompt = {output: {1: {}, 2: {}, 3: {}}};
    const options = {partialExecutionTargets: ["3"]};
    await api.queuePrompt(0, prompt, options);
    assert.deepEqual(sent, [[0, prompt, options]]);
});

test("interleaved requests only rewrite their own prompt, even out of order", async () => {
    const waiting = [], sent = [];
    const api = { async queuePrompt(index, prompt, options) {
        sent.push([prompt.tag, options.partialExecutionTargets, options.previewMethod]);
        return {prompt_id: String(sent.length)};
    }};
    const app = {queuePrompt(index, count, ids) {
        return new Promise(resolve => waiting.push(async () => {
            await api.queuePrompt(index, {output: {a: {}}}, {partialExecutionTargets: [...ids], previewMethod: "auto"});
            resolve(true);
        }));
    }};
    const first = queueScoped(app, api, p => { p.tag = "batch"; });
    const dispatch = api.queuePrompt;
    const second = queueScoped(app, api, p => { p.tag = "editor"; return ["a"]; });
    await api.queuePrompt(0, {tag: "normal"}, {partialExecutionTargets: ["other"]});
    await waiting[1]();
    await waiting[0]();
    assert.equal((await first).prompt_id, "3");
    assert.equal((await second).prompt_id, "2");
    assert.equal(api.queuePrompt, dispatch);
    assert.deepEqual(sent, [["normal", ["other"], undefined], ["editor", ["a"], "auto"], ["batch", undefined, "auto"]]);
});

test("failed and expired requests never fall back to full execution", async () => {
    let ids;
    const api = {queuePrompt() { assert.fail("unexpected submission"); }};
    const app = {async queuePrompt(i, n, targets) { ids = targets; return false; }};
    await assert.rejects(queueScoped(app, api, () => {}), /未成功入队/);
    await assert.rejects(api.queuePrompt(0, {}, {partialExecutionTargets: ids}), /已过期/);
});

test("nested intermediate selection executes through a sink without saving or using root IDs", async () => {
    const source = fs.readFileSync(new URL("../web/xzg_shortcuts.js", import.meta.url), "utf8");
    const graph = {};
    const original = {"12": {}, "35:8:12": {inputs: {image: ["35:8:1", 0]}}, "35:8:1": {}, save: {}};
    let sent;
    const api = {async queuePrompt(i, prompt, options) { sent = {prompt, options}; return {prompt_id: "ok"}; }};
    const app = {graph: {}, canvas: {graph}, queuePrompt(i, n, ids) {
        return api.queuePrompt(i, {output: original}, {partialExecutionTargets: ids});
    }};
    const context = {api, app, queueScoped, executionId, console};
    vm.runInNewContext(source.slice(source.indexOf("async function executeNodes"), source.indexOf("/** 获取鼠标所在")), context);
    globalThis.XZGGroup = {_graphExecutionPath: g => g === graph ? [35, 8] : null};
    try {
        assert.equal(await context.executeNodes([{id: 12, graph, outputs: [{}]}]), true);
        const [sink] = sent.options.partialExecutionTargets;
        assert.equal(sent.prompt.output[sink].class_type, "XZGExecuteSelected");
        assert.deepEqual([...sent.prompt.output[sink].inputs.value], ["35:8:12", 0]);
        assert.deepEqual(Object.keys(sent.prompt.output).sort(), ["35:8:1", "35:8:12", sink]);
        assert.equal(original[sink], undefined);
    } finally { delete globalThis.XZGGroup; }
});
