const dispatchers = new WeakMap();
const prefix = "__xzg_request_";
let sequence = 0;

export function isPartialRun(prompt, options) {
    return !!(prompt?.xzgExecuteToNode || options?.partialExecutionTargets?.length);
}

// The frontend forwards queueNodeIds to api.queuePrompt as partialExecutionTargets.
// Resolve this request only, even if an unrelated submission reaches the API first.
function dispatcher(api) {
    if (dispatchers.has(api)) return dispatchers.get(api);
    const pending = new Map();
    const send = api.queuePrompt;
    api.queuePrompt = async function (index, prompt, options, ...rest) {
        const ids = options?.partialExecutionTargets;
        const key = ids?.[0];
        if (ids?.length !== 1 || typeof key !== "string" || !key.startsWith(prefix)) {
            return send.call(this, index, prompt, options, ...rest);
        }
        const request = pending.get(key);
        if (!request) throw new Error("局部执行请求已过期，请重试");
        pending.delete(key);
        try {
            if (request.app.graph !== request.graph) throw new Error("工作流已切换，取消提交");
            const targets = request.prepare(prompt);
            if (!Object.keys(prompt.output || {}).length) throw new Error("没有可执行节点");
            if (targets?.length) prompt.xzgExecuteToNode ??= targets.join(",");
            const result = await send.call(this, index, prompt,
                { ...options, partialExecutionTargets: targets }, ...rest);
            if (!result?.prompt_id) throw new Error("任务未获得排队编号");
            request.result = result;
            return result;
        } catch (error) {
            request.error = error;
            throw error;
        }
    };
    dispatchers.set(api, pending);
    return pending;
}

export async function queueScoped(app, api, prepare) {
    const pending = dispatcher(api);
    const key = prefix + (++sequence);
    const request = { app, graph: app.graph, prepare };
    pending.set(key, request);
    try {
        const accepted = await app.queuePrompt(0, 1, [key]);
        if (request.error) throw request.error;
        if (!request.result || accepted === false) throw new Error("未成功入队，请检查执行错误或稍后重试");
        return request.result;
    } finally {
        pending.delete(key);
    }
}

export function executionId(app, node) {
    const graph = node.graph ?? app.canvas?.graph ?? app.graph;
    if (graph === app.graph) return String(node.id);
    const path = globalThis.XZGGroup?._graphExecutionPath(graph);
    if (!path?.length) throw new Error("无法定位当前子图，请重新打开子图");
    return [...path, node.id].join(":");
}
