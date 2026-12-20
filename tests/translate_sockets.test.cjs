const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("translation URL socket cleanup survives creation, paste and workflow reload", () => {
    const frames = [];
    const flush = () => frames.splice(0).forEach(fn => fn());
    let extension;
    const source = fs.readFileSync(path.join(__dirname, "../web/xzg_api_translate.js"), "utf8");
    vm.runInNewContext(source.replace(/^import .*;/, ""), {
        app: { registerExtension(ext) { extension = ext; } },
        requestAnimationFrame: fn => frames.push(fn),
    });
    const node = {
        type: "XiaozhuguangAPITranslate",
        widgets: ["text", "api_url", "api_key", "provider"].map(name => ({ name, value: "Hy-MT2 (GGUF)" })),
        configure(info) { this.inputs = info.inputs; },
        removeInput(i) { this.inputs.splice(i, 1); },
    };
    extension.nodeCreated(node);
    const text = { name: "text" }, seed = { name: "seed", link: 9 };
    node.inputs = [text, { name: "api_url", link: null }, seed];
    flush();
    assert.deepEqual(node.inputs, [text, seed]);
    node.configure({ inputs: [text, { widget: { name: "api_url" } }, seed] });
    flush();
    assert.deepEqual(node.inputs, [text, seed]);
    const linked = { name: "api_url", link: 0 };
    node.inputs = [text, linked, { name: "api_url" }, seed];
    extension.loadedGraphNode(node);
    assert.deepEqual(node.inputs, [text, linked, seed]);
    assert.equal(node.widgets.find(w => w.name === "api_url").hidden, true);
});

test("legacy widget values round trip with the model displayed first", () => {
    let extension;
    const source = fs.readFileSync(path.join(__dirname, "../web/xzg_api_translate.js"), "utf8");
    vm.runInNewContext(source.replace(/^import .*;/, ""), {
        app: { registerExtension(ext) { extension = ext; } },
        requestAnimationFrame: fn => fn(),
    });
    const names = ["text","api_url","api_key","model","target_language","instructions","timeout","provider","seed","control_after_generate","gguf_model","gguf_style","gguf_target","gguf_unload"];
    const node = {
        type: "XiaozhuguangAPITranslate", title: "小珠光翻译",
        widgets: names.map(name => ({ name })),
        configure(info) {
            this.widgets.forEach((w,i) => w.value = info.widgets_values[i]);
            this.onConfigure();
        },
    };
    extension.nodeCreated(node);
    for (const provider of ["Hy-MT2 (GGUF)", "自定义"]) {
        const values = ["Hello","url","key","model","English","",120,provider,42,"fixed","local.gguf","Default","Czech",true];
        node.configure({widgets_values: values});
        const visible = node.widgets.filter(w => !w.hidden);
        assert.equal(visible[0].value, provider === "自定义" ? provider : "local.gguf");
        const info = {widgets_values: node.widgets.map(w => w.value)};
        node.onSerialize(info);
        assert.deepEqual(info.widgets_values, values);
    }
});
