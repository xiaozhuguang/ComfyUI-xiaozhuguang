import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const START = "XiaozhuguangLoopStart", END = "XiaozhuguangLoopEnd";
const colors = { idle:"#89939f", running:"#55afff", done:"#57d49a", stopped:"#ffb855", error:"#ff7373" };
const panels = new WeakMap();
const runs = new Map();
let timer;

function duration(seconds) {
    const s = Math.floor(seconds);
    return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
        .map(n => String(n).padStart(2, "0")).join(":");
}

function idleLabel(start) {
    const linked = name => start?.inputs?.some(input => input.name === name && input.link != null);
    const value = name => start?.widgets?.find(widget => widget.name === name)?.value;
    if (!start || linked("mode")) return "运行时显示进度";
    if (value("mode") === "遍历数据") return "按输入逐项处理";
    if (linked("count")) return "执行次数由上游输入决定";
    const count = Number(value("count"));
    return count >= 1 ? "共执行 " + count + " 次" : "运行时确定执行次数";
}

function draw(ctx, node, width, y) {
    const p = panels.get(node)?.progress;
    const status = p?.status ?? "idle";
    const color = colors[status];
    const fraction = p?.total ? p.done / p.total : 0;
    const w = width - 32;
    if (w < 60) return;
    ctx.save();
    ctx.translate(16, y);
    ctx.fillStyle = "#19212b";
    ctx.beginPath();
    ctx.roundRect(-6, 2, w + 12, 78, 7);
    ctx.fill();
    ctx.font = 'bold 13px "Microsoft YaHei", sans-serif';
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = color;
    if (!p?.total) {
        const label = p ? "无待处理数据" : idleLabel(panels.get(node)?.start);
        ctx.fillStyle = p ? color : "#dae4ee";
        ctx.fillText(label, 0, 27, w);
        ctx.font = '12px "Microsoft YaHei", sans-serif';
        ctx.fillStyle = "#abbed1";
        ctx.fillText(p ? "已用 " + duration(((p.end ?? Date.now()) - p.begin) / 1000)
            : "尚未运行", 0, 54, w);
        ctx.restore();
        return;
    }
    const title = {
        running: "正在处理第 " + (p.done + 1) + " / " + p.total + " " + p.unit,
        error: "第 " + (p.done + 1) + " " + p.unit + " 执行出错",
        stopped: "循环已中断",
        done: p.total ? "循环完成" : "无待处理数据",
    }[status];
    ctx.fillText(title, 0, 16, Math.max(10, w - 46));
    if (p?.total) {
        ctx.textAlign = "right";
        ctx.fillText(Math.floor(100 * p.done / p.total) + "%", w, 16);
        ctx.textAlign = "left";
    }
    ctx.fillStyle = "#394655";
    ctx.fillRect(0, 29, w, 5);
    ctx.fillStyle = color;
    ctx.fillRect(0, 29, w * fraction, 5);
    ctx.font = '12px "Microsoft YaHei", sans-serif';
    ctx.fillStyle = "#dae4ee";
    ctx.fillText(p ? "已完成 " + p.done + " " + p.unit + "     剩余 " + (p.total - p.done) + " " + p.unit : "已完成 —     剩余 —", 0, 48, w);
    ctx.fillStyle = "#abbed1";
    const elapsed = p ? ((p.end ?? Date.now()) - p.begin) / 1000 : 0;
    const eta = p?.done ? duration((p.updated - p.begin) / 1000 / p.done * (p.total - p.done)) : "待估算";
    ctx.fillText("已用 " + duration(elapsed) + (status === "running" ? "    预计剩余 " + eta : ""), 0, 66, w);
    ctx.restore();
}

function panel(node) {
    if (!panels.has(node)) {
        const widget = { type:"xzgLoopProgress", name:"xzg_loop_progress", options:{serialize:false},
            serialize:false, computeSize: () => [240, 82], draw };
        panels.set(node, {widget});
        node.addCustomWidget(widget);
        const [w,h] = node.computeSize();
        node.setSize([Math.max(w,node.size[0]), Math.max(h,node.size[1])]);
    }
    return panels.get(node);
}

function scan(graph = app.graph, ancestors = [], seen = new Set(), found = new Map()) {
    if (!graph || seen.has(graph)) return found;
    seen.add(graph);
    for (const node of graph._nodes ?? []) {
        if (node.subgraph) scan(node.subgraph, [...ancestors,node], seen, found);
        if (node.type === START || node.type === END) panel(node);
        if (node.type !== START) continue;
        const targets = [...ancestors,node];
        for (const end of graph._nodes) {
            if (end.type !== END) continue;
            const slot = end.inputs?.findIndex(i => i.name === "flow");
            if (slot >= 0 && end.getInputNode(slot) === node) targets.push(end);
        }
        for (const target of targets.slice(ancestors.length)) panel(target).start = node;
        found.set([...ancestors,node].map(n => n.id).join(":"), targets);
    }
    seen.delete(graph);
    if (!ancestors.length) {
        const owners = new Map();
        for (const targets of found.values()) {
            const start = targets.find(n => n.type === START);
            for (const parent of targets) {
                if (!parent.subgraph) continue;
                owners.set(parent, owners.has(parent) ? null : start);
            }
        }
        for (const [parent,start] of owners) panel(parent).start = start;
    }
    return found;
}

function redraw() {
    app.canvas?.setDirty(true, true);
    if (![...runs.values()].some(p => p.status === "running")) {
        clearInterval(timer);
        timer = null;
    } else if (!timer) timer = setInterval(redraw, 1000);
}

function finish(id, status) {
    for (const p of runs.values()) {
        if (p.prompt_id !== id || p.status !== "running") continue;
        p.status = status;
        p.end = Date.now();
    }
    redraw();
}

app.registerExtension({
    name: "Xiaozhuguang.LoopProgress",
    afterConfigureGraph() { queueMicrotask(() => scan()); },
    nodeCreated(node) {
        if (node.type === START || node.type === END || node.subgraph)
            queueMicrotask(() => scan());
    },
    setup() {
        api.addEventListener("execution_start", () => {
            runs.clear();
            for (const targets of scan().values())
                for (const node of targets) panel(node).progress = null;
            redraw();
        });
        api.addEventListener("xzg.loop.progress", ({detail:d}) => {
            let p = runs.get(d.start);
            if (!p || p.prompt_id !== d.prompt_id || !d.done) {
                const targets = scan().get(d.start);
                if (!targets) return;
                p = {begin:Date.now(), targets};
                runs.set(d.start, p);
            }
            Object.assign(p, d, {updated:Date.now()});
            if (d.status !== "running") p.end = p.updated;
            for (const node of p.targets) panel(node).progress = p;
            redraw();
        });
        for (const event of ["execution_error","execution_interrupted","execution_success"]) {
            api.addEventListener(event, ({detail}) => finish(detail.prompt_id,
                event === "execution_error" ? "error" : "stopped"));
        }
    },
});
