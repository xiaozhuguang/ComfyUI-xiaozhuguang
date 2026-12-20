import { app } from "../../scripts/app.js";
import { xzgT } from "./xzg_i18n.js";

// Walk backwards from disconnected ends. A shared source is a candidate
// only when every outgoing link leads to another candidate.
function findUnusedNodes(graph) {
    const nodes = graph?._nodes ?? [];
    const remaining = new Map();
    const sources = new Map();
    const unused = [];
    const outputFlag = node => (node.constructor?.nodeData ??
        globalThis.LiteGraph?.registered_node_types?.[node.type]?.nodeData)?.output_node;
    const hasResult = nodes.some(node => outputFlag(node) === true);
    for (const node of nodes) {
        // Preserve terminal nodes, virtual links, subgraphs and side effects.
        if (!node.outputs?.length || outputFlag(node) === true ||
            node.isVirtualNode || node.subgraph || node.isSubgraphNode === true ||
            /^(SetNode|GetNode|Anything Everywhere.*)$/i.test(node.type)) continue;
        let count = 0;
        for (const port of node.outputs) {
            for (const id of port?.links ?? []) {
                sources.set(id, node);
                count++;
            }
        }
        if (!count) unused.push(node);
        else if (hasResult && outputFlag(node) === false) remaining.set(node, count);
    }
    // Without a known result, avoid selecting an entire unfinished workflow.
    for (const node of unused) {
        for (const input of node.inputs ?? []) {
            const source = sources.get(input?.link);
            if (!remaining.has(source)) continue;
            const left = remaining.get(source) - 1;
            remaining.set(source, left);
            if (!left) unused.push(source);
        }
    }
    return unused;
}

const highlights = new WeakMap();

function highlight(view, nodes) {
    if (!highlights.has(view) && typeof view.drawNode === "function") {
        const draw = view.drawNode;
        view.drawNode = function (node, ctx, ...args) {
            const result = draw.call(this, node, ctx, ...args);
            const marked = highlights.get(this);
            if (!marked?.has(node)) return result;
            const selected = this.selectedItems?.has?.(node) ??
                (this.selected_nodes?.[node.id] === node || node.is_selected);

            if (!selected || marked.version !== this.graph?._version) {
                marked.delete(node);
                return result;
            }

            // LiteGraph draws in node-local coordinates. Keep strokes in screen pixels.
            const unit = 1 / (this.ds?.scale || 1);
            const title = globalThis.LiteGraph?.NODE_TITLE_HEIGHT ?? 30;
            const collapsed = node.flags?.collapsed;
            const width = collapsed ? node._collapsed_width || node.size[0] : node.size[0];
            const height = collapsed ? 0 : node.size[1];
            ctx.save();
            try {
                ctx.globalAlpha = 1;
                ctx.scale(unit, unit);
                const top = -title / unit - 6;
                const w = width / unit + 12;
                const h = (height + title) / unit + 12;
                ctx.setLineDash([]);
                ctx.lineJoin = "round";
                ctx.fillStyle = "rgba(255, 25, 45, 0.22)";
                ctx.fillRect(0, top + 6, w - 12, h - 12);
                ctx.strokeStyle = "#45000b";
                ctx.lineWidth = 4;
                ctx.strokeRect(-6, top, w, h);
                ctx.strokeStyle = "#ff263f";
                ctx.lineWidth = 2;
                ctx.strokeRect(-6, top, w, h);
                const label = w < 100 ? "!" : xzgT("疑似闲置", "Possibly unused");
                ctx.font = "bold 13px sans-serif";
                ctx.textAlign = "left";
                ctx.textBaseline = "middle";
                ctx.fillStyle = "#cd0024";
                ctx.fillRect(-8, top - 22, ctx.measureText(label).width + 16, 22);
                ctx.fillStyle = "#ffffff";
                ctx.fillText(label, 0, top - 11);
            } finally {
                ctx.restore();
            }
            return result;
        };
    }
    const marked = new WeakSet(nodes);
    marked.version = view.graph?._version;
    highlights.set(view, marked);
}

export function addConnectionHighlightItem(addItem) {
    const view = app.canvas;
    if (!view?.selectNodes) return;
    const count = findUnusedNodes(view.graph).length;
    addItem(`${xzgT("查找闲置节点", "Find unused nodes")} (${count})`, () => {
        const nodes = findUnusedNodes(view.graph);
        if (!nodes.length) return;
        view.deselectAll?.();
        view.selectNodes(nodes, false);
        highlight(view, nodes);
        view.setDirty?.(true, false);
    }, count === 0);
}
