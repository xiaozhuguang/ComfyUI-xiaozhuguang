const SAVE_TYPES = new Set(["XiaozhuguangVideoCombine", "XiaozhuguangVideoSaveDaVinci"]);
const NIL_WORKFLOW_ID = "00000000-0000-0000-0000-000000000000";

function withVideoTiming(info) {
    if (!info?.metadata) return info;
    // Disk batch merge supplies the probed timing in metadata.
    return {
        ...info,
        frame_count: info.frame_count > 0 ? info.frame_count : info.metadata.frame_count,
        frame_rate: info.frame_rate > 0 ? info.frame_rate : info.metadata.fps,
    };
}

export function createVideoOutputCache(storage = globalThis.localStorage, session) {
    const pendingKey = "xzg_pending_video_jobs_v1";
    try { session ??= globalThis.sessionStorage; } catch {}
    const outputs = new Map();
    const jobs = new Map();
    const subscribers = new Map();
    const graphKeys = new WeakMap();
    const early = new Map();
    const received = new Map();
    let sequence = 0;
    let eventSequence = 0;
    let queuing = 0;
    let installed = false;

    function persistJobs() {
        if (!session) return;
        const pending = [];
        for (const [id, job] of jobs) {
            const remaining = [...job.ids].filter(node => !job.completed?.has(node));
            if (job.owner.startsWith("workflow:") && remaining.length) {
                pending.push([id, job.owner, remaining]);
            }
        }
        try { session.setItem(pendingKey, JSON.stringify(pending)); } catch {}
    }

    let queueSnapshot;
    async function activePrompts(api) {
        if (!queueSnapshot) {
            queueSnapshot = api.fetchApi("/queue", {cache: "no-store"}).then(async response => {
                if (!response.ok) throw new Error(response.status);
                const {queue_running, queue_pending} = await response.json();
                return new Set([...queue_running, ...queue_pending].map(item => item[1]));
            }).finally(() => setTimeout(() => { queueSnapshot = null; }, 2000));
        }
        return queueSnapshot;
    }

    // 刷新后连接可能收不到原连接的 executed，按提交时的任务编号补取结果。
    async function recover(api, promptId, job) {
        let misses = 0;
        while (jobs.get(promptId) === job && job.completed.size < job.ids.size) {
            try {
                const response = await api.fetchApi("/history/" + encodeURIComponent(promptId), {cache: "no-store"});
                if (!response.ok) throw new Error(response.status);
                const entry = (await response.json())[promptId];
                if (entry) {
                    for (const [node, output] of Object.entries(entry.outputs || {})) {
                        receive({prompt_id: promptId, node, output}, job.order);
                    }
                    break;
                }
                // 历史写入稍晚于完成通知。连续多次离开队列才放弃已取消的任务。
                const active = await activePrompts(api);
                misses = active.has(promptId) ? 0 : misses + 1;
                if (misses >= 3) break;
            } catch { /* 服务暂时断开，等待重连 */ }
            if (job.completed.size < job.ids.size) await new Promise(resolve => setTimeout(resolve, 4000));
        }
        jobs.delete(promptId);
        persistJobs();
    }

    function identity(graph) {
        if (!graph) return "";
        if (graph.id && graph.id !== NIL_WORKFLOW_ID) return `workflow:${graph.id}`;
        // 老工作流没有 UUID 时仅在当前图实例内恢复，不能按节点结构猜归属。
        if (!graphKeys.has(graph)) graphKeys.set(graph, `session:${++sequence}`);
        return graphKeys.get(graph);
    }

    const key = (owner, nodeId) => JSON.stringify([owner, String(nodeId)]);
    const storeKey = (outputKey) => `xzg_video_output_v2:${outputKey}`;

    function save(owner, outputKey, info) {
        outputs.set(outputKey, info);
        if (owner.startsWith("workflow:")) {
            try { storage?.setItem(storeKey(outputKey), JSON.stringify(info)); } catch {}
        }
    }

    function receive(detail, order = ++eventSequence) {
        if (!detail?.output || detail.prompt_id == null) return;
        const promptId = String(detail.prompt_id);
        const job = jobs.get(promptId);
        if (!job) {
            // WebSocket 可能先于 /prompt 的响应返回，只暂存正在提交期间的事件。
            if (queuing) {
                if (!early.has(promptId)) early.set(promptId, []);
                early.get(promptId).push({ detail, order });
            }
            return;
        }
        const nodeId = [detail.node, detail.display_node]
            .filter(id => id != null).map(String).find(id => job.ids.has(id));
        if (!nodeId) return;
        const ui = detail.output.ui || detail.output;
        const info = (ui.videos || ui.video)?.[0];
        if (!info?.filename) return;
        const outputKey = key(job.owner, nodeId);
        if ((received.get(outputKey) || 0) > order) return;
        received.set(outputKey, order);
        const saved = { ...info, type: info.type || "output", subfolder: info.subfolder || "" };
        save(job.owner, outputKey, saved);
        job.completed.add(nodeId);
        persistJobs();
        for (const [node, apply] of subscribers) {
            if (identity(node.graph) === job.owner && String(node.id) === nodeId) apply(detail.output);
        }
    }

    return {
        publish(graph, nodeIds, info) {
            const owner = identity(graph);
            if (!owner || !info?.filename) return;
            const saved = withVideoTiming(info);
            for (const nodeId of nodeIds) {
                const outputKey = key(owner, nodeId);
                received.set(outputKey, ++eventSequence);
                save(owner, outputKey, saved);
                for (const [node, apply] of subscribers) {
                    if (identity(node.graph) === owner && String(node.id) === String(nodeId)) {
                        apply({video: [saved]});
                    }
                }
            }
        },
        get(graph, nodeId) {
            const owner = identity(graph);
            if (!owner) return null;
            const outputKey = key(owner, nodeId);
            if (outputs.has(outputKey)) return outputs.get(outputKey);
            if (!owner.startsWith("workflow:")) return null;
            try { return withVideoTiming(JSON.parse(storage?.getItem(storeKey(outputKey)) || "null")); } catch { return null; }
        },
        restoreCopy(graph, nodeId, info) {
            const owner = identity(graph);
            if (!owner || typeof info?.filename !== "string" || !info.filename) return;
            save(owner, key(owner, nodeId), withVideoTiming(info));
        },
        subscribe(node, apply) {
            subscribers.set(node, apply);
            return () => subscribers.delete(node);
        },
        install(api, app) {
            if (installed) return;
            installed = true;
            const original = api.queuePrompt;
            api.queuePrompt = async function (index, prompt, ...rest) {
                const graph = app.graph;
                const workflowId = prompt?.workflow?.id;
                const owner = workflowId && workflowId !== NIL_WORKFLOW_ID
                    ? `workflow:${workflowId}` : identity(graph);
                const ids = new Set(Object.entries(prompt?.output || {})
                    .filter(([, value]) => SAVE_TYPES.has(value.class_type)).map(([id]) => id));
                queuing++;
                try {
                    const result = await original.call(this, index, prompt, ...rest);
                    if (result?.prompt_id != null && owner && ids.size) {
                        const promptId = String(result.prompt_id);
                        jobs.set(promptId, { owner, ids, completed: new Set() });
                        persistJobs();
                        for (const item of early.get(promptId) || []) receive(item.detail, item.order);
                        early.delete(promptId);
                    }
                    return result;
                } finally {
                    if (--queuing === 0) early.clear();
                }
            };
            api.addEventListener("executed", (event) => receive(event.detail));
            for (const type of ["execution_success", "execution_error", "execution_interrupted"]) {
                api.addEventListener(type, (event) => {
                    const id = String(event.detail?.prompt_id);
                    if (jobs.get(id)?.order) return;
                    if (jobs.delete(id)) persistJobs();
                });
            }
            let pending;
            try { pending = JSON.parse(session?.getItem(pendingKey) || "[]"); } catch { return; }
            if (!Array.isArray(pending)) return;
            for (const item of pending) {
                if (!Array.isArray(item)) continue;
                const [id, owner, ids] = item;
                if (typeof id !== "string" || typeof owner !== "string" ||
                    !owner.startsWith("workflow:") || !Array.isArray(ids)) continue;
                const job = {owner, ids: new Set(ids), completed: new Set(), order: ++eventSequence};
                jobs.set(id, job);
                void recover(api, id, job);
            }
        },
    };
}

export const videoOutputCache = createVideoOutputCache();
