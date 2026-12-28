import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

test("Ctrl+R fits once while suppressing browser reload", () => {
    const source = fs.readFileSync(new URL("../web/xzg_shortcuts.js", import.meta.url), "utf8");
    const calls = [];
    const selectedNodes = [{id: 1}];
    const window = { XZGGroup: {
        getGroupFitTarget: () => ({gid: "group", selectedNodes}),
        fitGroupToNodes: (...args) => calls.push(args),
    }};
    const document = {getElementById() {}, addEventListener() {}};
    const runtime = source.slice(0, source.indexOf("async function openSettingsDialog"));
    const handle = vm.runInNewContext(runtime.replace(/^import .*;\r?$/gm, "") + "\nonKeyDown",
        {window, document, app: {registerExtension() {}}});
    function press(options = {}) {
        const event = new Event("keydown", {cancelable: true});
        if (options.consumed) event.preventDefault();
        handle(Object.assign(event, {key: "r", ctrlKey: true, repeat: options.repeat}));
        assert.ok(event.defaultPrevented);
    }
    press();
    press({repeat: true});
    press({consumed: true});
    window.XZGGroup.getGroupFitTarget = () => null;
    press();
    assert.deepEqual(calls, [["group", selectedNodes]]);
});
