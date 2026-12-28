import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

function load(file, context) {
    const source = fs.readFileSync(new URL(`../web/${file}`, import.meta.url), "utf8")
        .replace(/^import\s[\s\S]*?;\r?\n/gm, "")
        .replace(/^export /gm, "");
    vm.runInContext(source, context);
}

test("copy action uses the shared endpoint, original files and custom output token", async () => {
    const calls = [], toasts = [];
    const context = vm.createContext({
        xzgT: zh => zh,
        app: { extensionManager: { toast: { add: item => toasts.push(item) } } },
        api: { fetchApi: async (url, options) => {
            calls.push([url, JSON.parse(options.body)]);
            return { ok: true, json: async () => ({ ok: true, copied: true }) };
        } },
    });
    load("xzg_codex_upload.js", context);
    context.button = { disabled: false };
    await vm.runInContext('xzgCopyFiles(["测试 原视频.mp4 [output]"], "video", button, "saved-token")', context);
    assert.equal(calls[0][0], "/xzg/clipboard/files");
    assert.deepEqual(calls[0][1], { filenames: ["测试 原视频.mp4 [output]"], kind: "video", abs_token: "saved-token" });
    assert.equal(toasts[0].life, 2000);
    assert.equal(toasts[0].severity, "info");
    assert.equal(context.button.disabled, false);
    await vm.runInContext('xzgAddToDoubao(["a.png", "b.png"], "image", button)', context);
    assert.equal(calls[1][0], "/xzg/clipboard/files");
    assert.deepEqual(calls[1][1].filenames, ["a.png", "b.png"]);
});

test("orb notification follows the button and flips away from viewport edges", () => {
    const notice = { style: {}, offsetWidth: 180, offsetHeight: 40 };
    const context = vm.createContext({ app: { registerExtension() {} }, innerWidth: 800, innerHeight: 600, notice });
    load("xzg_workflow_media_clipboard.js", context);
    vm.runInContext("copyNotice = notice; canvasCopyButton = {getBoundingClientRect: () => rect}", context);
    const position = (left, top) => {
        context.rect = { left, top, right: left + 46, bottom: top + 46 };
        vm.runInContext("positionCopyNotice()", context);
        return [notice.style.left, notice.style.top];
    };
    assert.deepEqual(position(10, 100), ["66px", "103px"]);
    assert.deepEqual(position(750, 550), ["560px", "552px"]);
    context.innerWidth = 300;
    assert.deepEqual(position(127, 0), ["60px", "56px"]);
});

test("legacy button visibility and ordering merge into one clipboard action", () => {
    const context = vm.createContext({});
    load("xzg_loader_settings.js", context);
    context.node = { properties: {
        xzg_preview_buttons: { codex: false, doubao: true },
        xzg_preview_button_colors: { codex: "#abcdef" },
        xzg_preview_button_order: ["doubao", "codex", "other"],
    } };
    assert.equal(vm.runInContext('xzgPreviewButtonVisible(node, "clipboard")', context), true);
    assert.equal(context.node.properties.xzg_preview_button_colors.clipboard, "#abcdef");
    assert.deepEqual(Array.from(context.node.properties.xzg_preview_button_order), ["clipboard", "other"]);
    context.node = { properties: { xzg_preview_buttons: { codex: false, doubao: false } } };
    assert.equal(vm.runInContext('xzgPreviewButtonVisible(node, "clipboard")', context), false);
});

test("workflow copy lists each file and follows a replacement video in the same loader", () => {
    const context = vm.createContext({
        app: { registerExtension() {} },
        videoOutputCache: { get: () => ({ filename: "saved.mp4", abs_token: "registered" }) },
    });
    load("xzg_workflow_media_clipboard.js", context);
    const video = { name: "file", value: "clip.mp4 [output]" };
    context.graph = { _nodes: [
        { id: 1, type: "LoadImage", widgets: [{ name: "image", value: "a.png" }] },
        { id: 2, type: "XiaozhuguangImageLoader", _xzgClipboardImageNames: all => all ? ["b.png", "c.png"] : ["c.png"] },
        { id: 3, type: "LoadVideo", widgets: [video] },
        { id: 4, type: "XiaozhuguangVideoCombine" },
        { id: 6, type: "LoadImageOutput", widgets: [{ name: "image", value: "out.png" }] },
        { id: 7, type: "LoadAudio", widgets: [{ name: "audio", value: "voice.wav" }] },
        { id: 8, type: "XiaozhuguangAudioLoaderDaVinci", widgets: [{ name: "音频", value: "音乐/a.mp3" }] },
        { id: 9, type: "SaveAudio" },
        { id: 5, type: "LoadVideo", widgets: [{ name: "file", value: "second.mp4" }] },
    ] };
    const evaluate = expression => JSON.parse(vm.runInContext(`JSON.stringify(${expression})`, context));
    const checked = "workflowMedia(graph).filter(item => mediaIncluded(graph, item)).map(mediaGroup)";
    assert.deepEqual(evaluate(checked), [
        { kind: "image", filenames: ["a.png [input]"] },
        { kind: "image", filenames: ["b.png"] },
        { kind: "image", filenames: ["c.png"] },
        { kind: "video", filenames: ["second.mp4 [input]"] },
        { kind: "audio", filenames: ["voice.wav [input]"] },
        { kind: "audio", filenames: ["音乐/a.mp3 [input]"] },
        { kind: "image", filenames: ["out.png [output]"] },
        { kind: "video", filenames: ["clip.mp4 [output]"] },
        { kind: "video", filenames: ["saved.mp4 [output]"], abs_token: "registered" },
    ]);
    context.graph.extra = { xzg_workflow_media_clipboard: {
        rows: [{ kind: "video", source: "node:3" }],
        included: { "image:2:1": true },
    } };
    video.value = "replacement.mp4";
    assert.deepEqual(evaluate(checked), [
        { kind: "image", filenames: ["c.png"] },
        { kind: "video", filenames: ["replacement.mp4 [input]"] },
    ]);
    assert.deepEqual(evaluate("workflowMedia(graph).filter(item => item.node.id === 3).map(item => item.key)"), ["video:3:0"]);
});

test("input and output headers separate saved images and audio, excluding temporary previews", () => {
    let extension;
    const graph = { _nodes: [
        { id: 1, type: "XiaozhuguangAudioSaveDaVinci", _xzgClipboardAudioOutput: () =>
            ({ filename: "song.wav", davinci_abs_token: "token" }) },
        { id: 2, type: "XiaozhuguangImageSave", canvasWidget: { value: { images: [
            {saved_filename: "a.png", saved_subfolder: "folder"}, {saved_filename: "temp.png", saved_type: "temp"},
        ] } } },
        { id: 3, type: "LoadVideo", widgets: [{name: "file", value: "input.mp4"}] },
    ] };
    const labels = [];
    const context = vm.createContext({ app: { graph, registerExtension(ext) { extension = ext; } },
        xzgT: zh => zh, document: { createElement: () => ({ style: {} }) }, labels });
    load("xzg_workflow_media_clipboard.js", context);
    class SaveAudio { type = "SaveAudio"; id = 4; }
    extension.beforeRegisterNodeDef(SaveAudio, { name: "SaveAudio" });
    const audio = new SaveAudio();
    audio.onExecuted({ audio: [{filename: "out.flac", type: "output"}] });
    graph._nodes.push(audio);
    vm.runInContext(`
        for (const item of sectionRows({append: el => labels.push(el.textContent)}, workflowMedia(app.graph))) {
            labels.push(mediaGroup(item).abs_token || item.filename);
        }
        moveMedia(app.graph, "audio:1:0", "video:3:0", false);
    `, context);
    assert.deepEqual(labels, ["输入 · 1", "input.mp4 [input]", "输出 · 3", "folder/a.png [output]", "token", "out.flac [output]"]);
    assert.equal(graph.extra, undefined);
});

test("single copy guides to the loader without an open panel and copies only the clicked file", () => {
    const elements = [];
    const element = () => ({
        style: {}, children: [], handlers: {}, offsetWidth: 340, offsetHeight: 120,
        append(...children) { this.children.push(...children); },
        addEventListener(type, fn) { this.handlers[type] = fn; },
        setAttribute() {}, remove() { this.isConnected = false; }, isConnected: true,
        getBoundingClientRect: () => ({ left: 10, top: 20, width: 300, height: 32 }),
        getContext: () => new Proxy({}, { get: (_, key) => (...args) => {
            if (key === "lineTo") target = args;
        } }),
    });
    const graph = {
        _nodes: [{ id: 1, type: "XiaozhuguangImageLoader", pos: [200, 100], size: [100, 60],
            _xzgClipboardImageNames: () => ["a.png", "分类/b.png"],
            _xzgClipboardImagePreview: index => ({
                getBoundingClientRect: () => ({ left: 200 + index * 50, top: 110, width: 50, height: 40 }),
            }) }],
        extra: { xzg_workflow_media_clipboard: { included: { "image:1:0": false } } },
    };
    let frame, target, copied;
    const context = vm.createContext({
        app: { graph, registerExtension() {}, canvas: { graph, ds: { scale: 1, offset: [0, 0] },
            canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600 }) } } },
        document: { createElement: element, body: { append: el => elements.push(el) }, addEventListener() {} },
        window: { addEventListener() {}, matchMedia: () => ({ matches: true }) },
        innerWidth: 800, innerHeight: 600, AbortController, performance,
        requestAnimationFrame: fn => { frame = fn; }, cancelAnimationFrame() {},
        xzgT: zh => zh, xzgCopyMediaGroups: groups => { copied = JSON.parse(JSON.stringify(groups)); },
    });
    load("xzg_workflow_media_clipboard.js", context);
    vm.runInContext("openSingleMenu({preventDefault(){},stopPropagation(){},clientX:790,clientY:590})", context);
    const menu = elements[0];
    assert.equal(menu.children.length, 1);
    const row = menu.children[0];
    assert.equal(row.children[1].textContent, "b.png");
    row.handlers.pointerenter();
    frame(performance.now());
    assert.deepEqual(target, [275, 130]);
    row.handlers.click();
    assert.deepEqual(copied, [{ kind: "image", filenames: ["分类/b.png"] }]);
    assert.equal(graph.extra.xzg_workflow_media_clipboard.included["image:1:0"], false);
    assert.ok(elements.every(el => !el.isConnected));
});

test("video guide tracks the player center with canvas zoom and pan", () => {
    const node = { pos: [10, 20], size: [400, 500], _xzgVideoPlayer: { _canvas: {
        getBoundingClientRect: () => ({ left: 260, top: 180, width: 320, height: 180 }),
    } } };
    const context = vm.createContext({ app: { registerExtension() {} }, node });
    load("xzg_workflow_media_clipboard.js", context);
    const target = () => Array.from(vm.runInContext(
        'mediaGuideTarget({node, kind:"video"}, {left:20,top:30}, {scale:2,offset:[10,-20]})', context));
    assert.deepEqual(target(), [190, 140]);
    delete node._xzgVideoPlayer;
    assert.deepEqual(target(), [210, 270]);
});

test("old node selections migrate into workflow extra and stay separate between workflows", () => {
    const app = { registerExtension() {} };
    const context = vm.createContext({ app });
    load("xzg_workflow_media_clipboard.js", context);
    context.workflow = { nodes: [
        { id: 1, type: "LoadImage" },
        { id: 2, type: "LoadVideo" },
        { id: 3, type: "XiaozhuguangWorkflowMediaClipboard", properties: { imageSource: "none", videoSource: "node:2" } },
    ] };
    vm.runInContext("migrateLegacyNode(workflow)", context);
    assert.deepEqual(context.workflow.nodes.map(node => node.id), [1, 2]);
    const original = JSON.parse(JSON.stringify(context.workflow.extra));
    assert.deepEqual(original, { xzg_workflow_media_clipboard: {
        open: true, rows: [{ kind: "video", source: "node:2" }],
    } });
    context.graph = { extra: context.workflow.extra, beforeChange() {}, afterChange() {} };
    app.graph = context.graph;
    vm.runInContext("save(graph, { open: false, position: [12, 34] })", context);
    assert.equal(context.graph.extra.xzg_workflow_media_clipboard.open, false);
    assert.deepEqual(Array.from(context.graph.extra.xzg_workflow_media_clipboard.position), [12, 34]);
    app.graph = {};
    assert.equal(vm.runInContext("state().open", context), undefined);
    vm.runInContext("save(graph, { open: true })", context);
    assert.equal(context.graph.extra.xzg_workflow_media_clipboard.open, false);
});

test("showing the copy button updates workflow data without starting a draft save", () => {
    const app = { graph: {}, registerExtension() {} };
    const context = vm.createContext({ app });
    load("xzg_workflow_media_clipboard.js", context);
    vm.runInContext("save(app.graph, { copyButtonVisible: true }, { trackEdit: false })", context);
    const serialized = JSON.parse(JSON.stringify(app.graph));
    assert.equal(serialized.extra.xzg_workflow_media_clipboard.copyButtonVisible, true);
});

test("copy button bounds keep the entire circle inside an offset and clipped canvas", () => {
    const context = vm.createContext({
        app: { registerExtension() {} }, innerWidth: 900, innerHeight: 600,
        canvas: { getBoundingClientRect: () => ({ left: 80, top: 110, right: 1000, bottom: 700 }) },
    });
    load("xzg_workflow_media_clipboard.js", context);
    const position = (x, y) => Array.from(vm.runInContext(
        `clampCopyPosition(copyCanvasBounds(canvas), ${x}, ${y})`, context));
    assert.deepEqual(position(200, 300), [200, 300]);
    assert.deepEqual(position(-300, -400), [80, 110]);
    assert.deepEqual(position(1000, 800), [854, 554]);
});

test("default order follows image slots, video, audio until manually reordered", () => {
    const graph = {
        beforeChange() {}, afterChange() {},
        _nodes: [
            { id: 3, type: "XiaozhuguangAudioLoader", widgets: [{ name: "音频", value: "音频.wav" }] },
            { id: 2, type: "LoadVideo", widgets: [{ name: "file", value: "视频.mp4" }] },
            { id: 1, type: "XiaozhuguangImageLoader", _xzgClipboardImageNames: all =>
                all ? ["z.png", "a.png", "b.png"] : ["b.png"] },
        ],
    };
    const context = vm.createContext({ app: { graph, registerExtension() {} } });
    load("xzg_workflow_media_clipboard.js", context);
    const names = () => Array.from(vm.runInContext("workflowMedia(app.graph).map(item => item.filename)", context));
    assert.deepEqual(names(), ["z.png", "a.png", "b.png", "视频.mp4 [input]", "音频.wav [input]"]);
    vm.runInContext('moveMedia(app.graph, "audio:3:0", "image:1:0", false)', context);
    vm.runInContext('moveMedia(app.graph, "image:1:2", "image:1:0", false)', context);
    assert.deepEqual(names(), ["音频.wav [input]", "b.png", "z.png", "a.png", "视频.mp4 [input]"]);
});

test("reordering mixed media saves the order used for the checked clipboard payload", () => {
    const graph = {
        beforeChange() {}, afterChange() {},
        _nodes: [
            { id: 1, type: "LoadImage", widgets: [{ name: "image", value: "photo.png" }] },
            { id: 2, type: "LoadVideo", widgets: [{ name: "file", value: "first.mp4" }] },
            { id: 3, type: "LoadVideo", widgets: [{ name: "file", value: "second.mp4" }] },
        ],
    };
    let copied;
    const context = vm.createContext({
        app: { graph, registerExtension() {} },
        xzgCopyMediaGroups: groups => { copied = JSON.parse(JSON.stringify(groups)); },
    });
    load("xzg_workflow_media_clipboard.js", context);
    vm.runInContext('moveMedia(app.graph, "video:3:0", "image:1:0", false)', context);
    vm.runInContext('moveMedia(app.graph, "video:2:0", "image:1:0", false)', context);
    vm.runInContext('save(app.graph, { included: { "video:2:0": false } })', context);
    assert.deepEqual(Array.from(graph.extra.xzg_workflow_media_clipboard.mediaOrder), [
        "video:3:0", "video:2:0", "image:1:0",
    ]);
    vm.runInContext("copyCheckedRows({})", context);
    assert.deepEqual(copied, [
        { kind: "video", filenames: ["second.mp4 [input]"] },
        { kind: "image", filenames: ["photo.png [input]"] },
    ]);
});
