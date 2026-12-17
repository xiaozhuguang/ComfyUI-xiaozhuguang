import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {test} from "node:test";

const source = fs.readFileSync(new URL("../web/xzg_workflows.js", import.meta.url), "utf8");
const method = source.slice(source.indexOf("    async _activateOwnedWorkflowTab("),
    source.indexOf("    async _closeOwnedWorkflowTabs("));

test("one click activates the right tab even when load updates in place", async () => {
    const left = {path:"left", isLoaded:true, activeState:{id:1}};
    const right = {path:"right", async load() {
        this.isLoaded = true;
        this.activeState = {id:2};
    }};
    const store = {openWorkflows:[left, right], activeWorkflow:left,
        isActive(w) {return w === this.activeWorkflow;}};
    const calls = [];
    const app = {extensionManager:{workflow:store}, loadGraphData(state, _, __, workflow) {
        calls.push(state.id);
        store.activeWorkflow = workflow;
    }};
    const tabs = vm.runInNewContext("({" + method + "})", {app});
    await tabs._activateOwnedWorkflowTab(right);
    assert.equal(store.activeWorkflow, right);
    await tabs._activateOwnedWorkflowTab(left);
    const replacement = {...right, activeState:{id:3}};
    store.openWorkflows[1] = replacement;
    await tabs._activateOwnedWorkflowTab(right);
    assert.equal(store.activeWorkflow, replacement);
    assert.deepEqual(calls, [2,1,3]);
});
