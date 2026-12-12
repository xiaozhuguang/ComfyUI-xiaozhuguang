export const ENCRYPTED_WORKFLOW_NODE_TYPE = "XZG_EncryptedWorkflow";
export const ENCRYPTED_WORKFLOW_NODE_TYPES = Object.freeze([
    ENCRYPTED_WORKFLOW_NODE_TYPE,
    "LG_Lock_Local",
]);

function graphLinks(graph) {
    return [...(graph.links?.values?.() ?? Object.values(graph.links ?? {}))].filter(Boolean);
}

export function getEncryptionGraphNodes(node) {
    // Native subgraphs outside the selection connect through their outer slots.
    // Legacy group nodes still expose their executable nodes through getInnerNodes.
    if (node.isSubgraphNode?.()) return [node];
    return node.getInnerNodes?.() ?? [node];
}

export function getEncryptionInputLink(node, slot) {
    if (!node.isSubgraphNode?.()) return node.getInputLink(slot);
    // SubgraphNode.getInputLink resolves an internal output, not an outer input.
    const linkId = node.inputs[slot]?.link;
    return linkId == null ? null : node.graph.getLink(linkId);
}

export function getEncryptionInputNode(node, slot) {
    if (!node.isSubgraphNode?.()) return node.getInputNode(slot);
    const link = getEncryptionInputLink(node, slot);
    return link ? node.graph.getNodeById(link.origin_id) : null;
}

export function validateEncryptionSelection(graph, rootGraph, nodes) {
    if (graph !== rootGraph || nodes.some(node => node.isSubgraphNode?.())) {
        throw new Error('请在主画布选择要加密的普通节点。若要一起加密子图，请先展开子图。');
    }
}

// Check the graph after replacing each selected group with one node.
export function planEncryptedGroups(graph, selectedNodes) {
    const selected = new Map(selectedNodes.map(node => [String(node.id), node]));
    const links = graphLinks(graph);
    const neighbors = new Map([...selected.keys()].map(id => [id, new Set()]));
    for (const link of links) {
        const from = String(link.origin_id), to = String(link.target_id);
        if (selected.has(from) && selected.has(to)) {
            neighbors.get(from).add(to);
            neighbors.get(to).add(from);
        }
    }
    const groups = [], visited = new Set();
    for (const id of selected.keys()) {
        if (visited.has(id)) continue;
        const group = [], stack = [id];
        visited.add(id);
        while (stack.length) {
            const current = stack.pop();
            group.push(selected.get(current));
            for (const next of neighbors.get(current)) {
                if (!visited.has(next)) { visited.add(next); stack.push(next); }
            }
        }
        groups.push(group);
    }

    function isAcyclic(candidateGroups) {
        const owner = new Map();
        candidateGroups.forEach((group, index) => {
            for (const node of group) owner.set(String(node.id), `group:${index}`);
        });
        const outgoing = new Map(), degree = new Map();
        function addScope(scope, scopeLinks, prefix, replaced) {
            const subgraphs = new Set();
            for (const node of scope._nodes || []) {
                const id = String(node.id);
                if (node.isSubgraphNode?.() && !replaced.has(id)) {
                    subgraphs.add(id);
                    addScope(node.subgraph, graphLinks(node.subgraph), `${prefix}${id}/`, new Map());
                }
            }
            function endpoint(id, slot, source) {
                const port = source ? 'out' : 'in';
                if (subgraphs.has(String(id))) return `${prefix}${id}/${port}:${slot}`;
                if (id === scope.inputNode?.id) return `${prefix}in:${slot}`;
                if (id === scope.outputNode?.id) return `${prefix}out:${slot}`;
                return replaced.get(String(id)) ?? `${prefix}node:${id}`;
            }
            for (const link of scopeLinks) {
                const from = endpoint(link.origin_id, link.origin_slot, true);
                const to = endpoint(link.target_id, link.target_slot, false);
                if (from === to && replaced.has(String(link.origin_id))) continue;
                if (!outgoing.has(from)) { outgoing.set(from, new Set()); degree.set(from, 0); }
                if (!outgoing.has(to)) { outgoing.set(to, new Set()); degree.set(to, 0); }
                if (!outgoing.get(from).has(to)) {
                    outgoing.get(from).add(to);
                    degree.set(to, degree.get(to) + 1);
                }
            }
        }
        addScope(graph, links, '', owner);
        const queue = [...degree.keys()].filter(id => degree.get(id) === 0);
        for (let i = 0; i < queue.length; i++) {
            for (const next of outgoing.get(queue[i])) {
                degree.set(next, degree.get(next) - 1);
                if (degree.get(next) === 0) queue.push(next);
            }
        }
        return queue.length === degree.size;
    }

    if (!isAcyclic([])) throw new Error('当前工作流已有依赖循环，请先修正连接后再加密。');
    if (isAcyclic([selectedNodes])) return [selectedNodes];
    if (isAcyclic(groups)) return groups;
    throw new Error('所选节点加密后会形成依赖循环，已取消且未修改工作流。请把所选节点之间遗漏的中间节点一并选中，或缩小选择范围。');
}
