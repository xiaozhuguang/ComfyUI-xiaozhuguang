import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const source = fs.readFileSync(new URL("../web/xzg_video_loader.js", import.meta.url), "utf8");

test("configured workflow restores a retained host and skips an abandoned tab", () => {
    const file = fs.readFileSync(new URL("../web/xzg_video_loader_davinci.js", import.meta.url), "utf8");
    const hook = file.slice(file.indexOf("    afterConfigureGraph()"), file.indexOf("    getCustomWidgets()"));
    let pending, calls = 0;
    const host = { restorePlayer() { calls++; } };
    const app = { graph: { _nodes: [{ type: "loader", _xzgVideoPreviewHost: host }] } };
    const ext = vm.runInNewContext("({" + hook + "})", {
        app, DAVINCI_NODE: "loader", requestAnimationFrame(fn) { pending = fn; },
    });
    ext.afterConfigureGraph();
    pending();
    assert.equal(calls, 1);
    ext.afterConfigureGraph();
    app.graph = { _nodes: [] };
    pending();
    assert.equal(calls, 1);
});

test("DaVinci workflow remount restores empty and selected players without stale DOM writes", () => {
    const start = source.indexOf("    // A cached workflow");
    const end = source.indexOf("    previewHost.className", start);
    const attach = source.indexOf("    if (dynamicMode) {", end);
    const stop = source.indexOf("    previewWidget.serialize", attach);
    let Host, widget, selected = "", builds = 0, restores = 0;
    const node = { graph: {}, addDOMWidget(name, type, host, options) {
        widget = options;
        return {};
    }};
    const context = vm.createContext({
        node, isLM() {}, HTMLElement: class { style = {}; isConnected = true; },
        customElements: { get: () => Host, define: (_, type) => { Host = type; } },
        document: { createElement: () => new Host(), body: { appendChild() {} } },
        queueMicrotask: fn => fn(), player: { _destroyed: true }, playerContainer: { appendChild() {} },
        fileInput: {}, hintText: {}, modeSettings: null, VIDEO_PREVIEW_WIDGET_NAME: "preview",
        _cancelRestorePreview() {}, _finishRestorePreview: null, _restorePreviewTimer: null,
        _selectedVideoUrl: () => selected, _selectedVideoValue: () => selected,
        _NO_VIDEO_VALUE: "（不加载视频）", _scheduleVideoPreviewRestore() { restores++; },
        _createPlayer() { builds++; context.player = { src: selected, resize() {} }; },
    });
    vm.runInContext(source.slice(start, end) + source.slice(attach, stop), context);
    const host = vm.runInContext("previewHost", context);
    host.connectedCallback();
    assert.equal(builds, 1);
    selected = "saved.mp4";
    context.player._destroyed = true;
    host.connectedCallback();
    widget.setValue("");
    widget.setValue("old.mp4");
    host.connectedCallback();
    assert.equal(context.player.src, selected);
    assert.equal(builds, 2);
    assert.equal(restores, 2);
    node.graph = null;
    context.player._destroyed = true;
    host.connectedCallback();
    assert.equal(builds, 2);
});

test("empty and superseded restores release the shared preview queue immediately", async () => {
    const timers = new Map();
    const loaded = [];
    let nextTimer = 0;
    const context = vm.createContext({
        player: { load(url) { this.src = url; loaded.push(url); } },
        _selectedVideoUrl: () => "/view?filename=retry.mp4&type=input&rand=2",
        setTimeout(callback) { timers.set(++nextTimer, callback); return nextTimer; },
        clearTimeout(id) { timers.delete(id); },
    });
    const queueStart = source.indexOf("const _xzgVideoRestoreQueue = [];");
    const queueEnd = source.indexOf("// ═", queueStart);
    const restoreStart = source.indexOf("    const _restoreVideoPreviewInQueue =");
    const restoreEnd = source.indexOf("    const _lmNow", restoreStart);
    vm.runInContext(`${source.slice(queueStart, queueEnd)}
        let _restoreRequestToken = 0;
        let _finishRestorePreview = null;
        let _restoreFadePending = false;
        ${source.slice(restoreStart, restoreEnd)}`, context);
    const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

    vm.runInContext('_restoreVideoPreviewInQueue("")', context);
    assert.equal(timers.size, 0);
    vm.runInContext('_restoreVideoPreviewInQueue("/view?filename=retry.mp4&type=input&rand=1"); _finishRestorePreview(true)', context);
    await flush();
    const [retry] = timers.values();
    timers.clear();
    retry();
    await flush();
    assert.deepEqual(loaded.slice(-2), ["/view?filename=retry.mp4&type=input&rand=1",
        "/view?filename=retry.mp4&type=input&rand=2"]);
    vm.runInContext('_finishRestorePreview(true)', context);
    await flush();
    assert.equal(timers.size, 0);
    vm.runInContext('_restoreVideoPreviewInQueue("first.mp4")', context);
    assert.equal(loaded.at(-1), "first.mp4");
    vm.runInContext('_restoreVideoPreviewInQueue("latest.mp4")', context);
    await flush();
    assert.equal(loaded.at(-1), "latest.mp4");
    assert.equal(timers.size, 1);
    vm.runInContext('_restoreVideoPreviewInQueue("")', context);
    await flush();
    assert.equal(timers.size, 0);
    vm.runInContext('_restoreVideoPreviewInQueue("next-workflow.mp4")', context);
    assert.equal(loaded.at(-1), "next-workflow.mp4");
    vm.runInContext('_finishRestorePreview()', context);
    await flush();
    assert.equal(timers.size, 0);
});

test("workflow configuration restores preview from the final video widget value", () => {
    const timers = new Map();
    const loaded = [];
    let nextTimer = 0;
    const node = { widgets: [{ name: "视频", value: "default.mp4" }] };
    const player = { _destroyed: false, resize() {} };
    const context = vm.createContext({
        node, player,
        setTimeout(callback) { timers.set(++nextTimer, callback); return nextTimer; },
        clearTimeout(id) { timers.delete(id); },
        requestAnimationFrame() {},
        getVideoUrl: value => value === "（不加载视频）" ? "" : value,
        _restoreVideoPreviewInQueue: url => loaded.push(url),
    });
    const start = source.indexOf("    let _restorePreviewTimer = null;");
    const end = source.indexOf("    const _playRestoreFade", start);
    const configureStart = source.indexOf("    const origOnConfigure = node.onConfigure;", end);
    const configureEnd = source.indexOf("    // 从后端输出", configureStart);
    vm.runInContext(`let _isPreviewLoaded = false;\n${source.slice(start, end)}\n${source.slice(configureStart, configureEnd)}`, context);
    const flush = () => {
        const callbacks = [...timers.values()];
        timers.clear();
        callbacks.forEach(callback => callback());
    };

    // Node initialization can finish before async workflow widget restoration.
    vm.runInContext("_scheduleVideoPreviewRestore()", context);
    flush();
    assert.deepEqual(loaded, ["default.mp4"]);
    node.widgets[0].value = "saved.mp4";
    node.onConfigure({});
    flush();
    assert.deepEqual(loaded, ["default.mp4", "saved.mp4"]);

    // Multiple configurations before the timer fires use the latest selection.
    node.onConfigure({});
    node.widgets[0].value = "other.mp4";
    node.onConfigure({});
    assert.equal(timers.size, 1);
    flush();
    assert.equal(loaded.at(-1), "other.mp4");

    const isFallbackUrl = (url) =>
        typeof url === "string" && url.includes("filename=xzg_fallback_reference.mp4");

    node.widgets[0].value = "（不加载视频）";
    node.onConfigure({});
    flush();
    // 空选不再清空成空态，而是恢复内置占位 logo 视频（与后端空选执行一致）
    assert.ok(isFallbackUrl(loaded.at(-1)));
    // 占位视频已进恢复队列；真实视频晚到仍会被重试换成真实视频
    flush();
    node.widgets[0].value = "late.mp4";
    flush();
    assert.equal(loaded.at(-1), "late.mp4");
    node.widgets[0].value = "（不加载视频）";
    node.onConfigure({});
    flush();
    assert.ok(isFallbackUrl(loaded.at(-1)));
    node.widgets[0].value = "stale.mp4";
    player.src = "output.mp4";
    flush();
    // 已加载真实源（output.mp4）时重试不覆盖，也不回退空态
    assert.ok(isFallbackUrl(loaded.at(-1)));

    node.onConfigure({});
    player._destroyed = true;
    const count = loaded.length;
    flush();
    assert.equal(loaded.length, count);
});
