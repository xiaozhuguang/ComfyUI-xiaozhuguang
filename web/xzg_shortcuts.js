import { queueScoped, executionId } from "./lib/xzg_scoped_queue.mjs";
import { api } from "../../scripts/api.js";
import { app } from "../../scripts/app.js";

/**
 * 小珠光自定义快捷键
 * - 配置持久化在 ComfyUI 用户目录，所有浏览器共享
 * - 遮罩跟踪默认使用 S，仅在选中视频遮罩手工跟踪节点时生效
 * - 支持为"执行工作流"等动作绑定额外快捷键（如 Ctrl+D）
 * - 不覆盖 ComfyUI 原生 Ctrl+Enter，仅追加
 */

const SHORTCUTS_API = "/xzg/shortcuts";
const BROWSER_CTRL_KEYS = new Set(["d", "o", "p", "r", "s", "u"]);
const BROWSER_CTRL_SHIFT_KEYS = new Set(["d", "r"]);
const FIT_GROUP_ACTION = "fit_group_to_nodes";
const DEFAULT_FIT_GROUP_SHORTCUT = { action: FIT_GROUP_ACTION, key: "R", ctrl: true, label: "Ctrl+R" };
const MASK_TRACKING_ACTION = "start_mask_tracking";
const MASK_FULLSCREEN_ACTION = "open_mask_tracking_fullscreen";
const MASK_SHORTCUT_METHODS = {
    [MASK_TRACKING_ACTION]: "xzgStartMaskTracking",
    [MASK_FULLSCREEN_ACTION]: "xzgOpenMaskTrackingFullscreen",
};
const DEFAULT_MASK_SHORTCUTS = [
    { action: MASK_TRACKING_ACTION, key: "S", label: "S" },
    { action: MASK_FULLSCREEN_ACTION, key: "G", label: "G" },
];

/** 获取鼠标在画布上的坐标（优先用 LiteGraph 内部维护的 graph_mouse，兜底自行转换） */
function getCanvasMouse() {
    const c = app?.canvas;
    if (c?.graph_mouse && Array.isArray(c.graph_mouse)) {
        return { x: c.graph_mouse[0], y: c.graph_mouse[1] };
    }
    // 兜底：自行转换
    if (!c) return { x: 0, y: 0 };
    const rect = c.canvas?.getBoundingClientRect?.() || { left: 0, top: 0 };
    const ox = c.canvasX ?? c._offset_x ?? 0;
    const oy = c.canvasY ?? c._offset_y ?? 0;
    const scale = c.ds?.scale ?? c.zoom ?? 1;
    return {
        x: (_lastMouseX - rect.left - ox) / scale,
        y: (_lastMouseY - rect.top - oy) / scale,
    };
}

// 跟踪最后鼠标屏幕坐标（兜底用）
let _lastMouseX = 0, _lastMouseY = 0;
document.addEventListener("mousemove", (e) => { _lastMouseX = e.clientX; _lastMouseY = e.clientY; }, true);

/** 只提交选中节点及其依赖，保留官方排队回调。 */
async function executeNodes(nodes) {
    try {
        const selected = new Map();
        for (const node of nodes || []) {
            if (node.mode === 4 || node.mode === 2 || node.isVirtualNode) continue;
            selected.set(executionId(app, node), node);
        }
        if (!selected.size) return false;
        await queueScoped(app, api, prompt => {
            const source = prompt.output;
            const output = {};
            const targets = [];
            function collect(value) {
                if (!Array.isArray(value)) return;
                if (value.length === 2 && typeof value[0] === "string" && Number.isInteger(value[1])) {
                    add(value[0]);
                } else value.forEach(collect);
            }
            function add(id) {
                if (!source[id] || output[id]) return;
                output[id] = source[id];
                Object.values(source[id].inputs || {}).forEach(collect);
            }
            for (const [id, node] of selected) {
                if (!source[id]) continue;
                add(id);
                const type = source[id].class_type;
                const preview = type === "VideoWatermarkDetector" ? "XZGManualTrackingLoadPreview"
                    : type === "XiaozhuguangPointsEditor" ? "XZGPointsEditorLoadPreview" : null;
                if (preview) output[id] = { ...source[id], class_type: preview };
                if (preview || node.constructor?.nodeData?.output_node) {
                    targets.push(id);
                } else if (node.outputs?.length) {
                    const sink = "__xzg_selected_" + id;
                    output[sink] = { class_type: "XZGExecuteSelected", inputs: { value: [id, 0] } };
                    targets.push(sink);
                }
            }
            if (!targets.length) throw new Error("所选节点没有可执行的输出");
            prompt.output = output;
            prompt.xzgExecuteToNode = [...selected.keys()].join(",");
            return targets;
        });
        return true;
    } catch (error) {
        console.error("[小珠光快捷键] 执行节点失败:", error);
        app.extensionManager?.toast?.add?.({severity: "error", summary: "局部执行失败", detail: error.message, life: 5000});
        return false;
    }
}

/** 获取鼠标所在的 ComfyUI 原生编组（LGraphGroup） */
function getNativeGroupAtMouse() {
    const groups = (app.canvas?.graph ?? app.graph)?._groups;
    if (!groups?.length) return null;
    const { x, y } = getCanvasMouse();
    // 从后往前遍历（后绘制的在上层）
    for (let i = groups.length - 1; i >= 0; i--) {
        const g = groups[i];
        const gx = g.pos?.[0] ?? g.x ?? 0;
        const gy = g.pos?.[1] ?? g.y ?? 0;
        const gw = g.size?.[0] ?? g.w ?? 0;
        const gh = g.size?.[1] ?? g.h ?? 0;
        if (x >= gx && x <= gx + gw && y >= gy && y <= gy + gh) {
            return g;
        }
    }
    return null;
}

/** 获取原生编组内的节点（节点中心点在编组范围内） */
function getNativeGroupNodes(group) {
    const nodes = (app.canvas?.graph ?? app.graph)?._nodes;
    if (!nodes?.length || !group) return [];
    const gx = group.pos?.[0] ?? group.x ?? 0;
    const gy = group.pos?.[1] ?? group.y ?? 0;
    const gw = group.size?.[0] ?? group.w ?? 0;
    const gh = group.size?.[1] ?? group.h ?? 0;
    return nodes.filter(n => {
        const nx = n.pos?.[0] ?? n.x ?? 0;
        const ny = n.pos?.[1] ?? n.y ?? 0;
        const nw = n.size?.[0] ?? 0;
        const nh = n.size?.[1] ?? 0;
        const cx = nx + nw / 2, cy = ny + nh / 2;
        return cx >= gx && cx <= gx + gw && cy >= gy && cy <= gy + gh;
    });
}

// 动作映射：action id -> 执行函数
/** 执行官方命令（封装 extensionManager.command.execute，失败时告警） */
function executeCommand(commandId) {
    try {
        if (app.extensionManager?.command?.execute) {
            app.extensionManager.command.execute(commandId);
        }
    } catch (e) {
        console.warn(`[小珠光快捷键] 执行命令 ${commandId} 失败:`, e);
    }
}

const ACTION_HANDLERS = {
    queue_prompt: () => {
        try {
            if (typeof app.queuePrompt === "function") {
                app.queuePrompt();
            } else if (app.extensionManager?.command?.execute) {
                app.extensionManager.command.execute("Comfy.QueuePrompt");
            }
        } catch (e) {
            console.warn("[小珠光快捷键] 执行失败:", e);
        }
    },

    /** 只执行选中的节点及其上游依赖（未选中任何节点时不执行任何动作） */
    queue_selected: async () => {
        try {
            const graph = app.canvas?.graph ?? app.graph;
            if (!graph?._nodes) return;
            const selected = graph._nodes.filter(n => n.selected && n.mode !== 4);
            if (selected.length === 0) {
                console.log("[小珠光快捷键] 未选中任何节点，跳过执行");
                return;
            }
            // 执行失败也不回退到整个工作流：避免误触发全图运行
            await executeNodes(selected);
        } catch (e) {
            console.warn("[小珠光快捷键] 执行选中节点失败:", e);
        }
    },

    /** 执行鼠标所在编组节点（优先小珠光编组，其次 ComfyUI 原生编组） */
    queue_group_at_mouse: async () => {
        try {
            // 1. 小珠光编组
            const grp = window.XZGGroup;
            if (grp && typeof grp.getGroupAtMouse === "function") {
                const gid = grp.getGroupAtMouse();
                if (gid) {
                    if (typeof grp.queueGroupOutputNodes === "function") {
                        await grp.queueGroupOutputNodes(gid);
                    } else if (typeof grp.getGroupNodes === "function") {
                        const nodes = grp.getGroupNodes(gid);
                        await executeNodes(nodes);
                    }
                    return;
                }
            }
            // 2. ComfyUI 原生编组
            const nativeGroup = getNativeGroupAtMouse();
            if (nativeGroup) {
                const nodes = getNativeGroupNodes(nativeGroup);
                if (nodes.length) {
                    await executeNodes(nodes);
                }
            }
        } catch (e) {
            console.warn("[小珠光快捷键] 执行编组节点失败:", e);
        }
    },

    [FIT_GROUP_ACTION]: (event) => {
        const group = window.XZGGroup;
        const target = group?.getGroupFitTarget?.();
        if (!target?.gid) return false;
        if (!event.repeat) group.fitGroupToNodes(target.gid, target.selectedNodes);
        return true;
    },

    /** 官方中断（Comfy.Interrupt 命令，等价于菜单栏"中断"按钮） */
    interrupt: () => {
        try {
            if (app.extensionManager?.command?.execute) {
                app.extensionManager.command.execute("Comfy.Interrupt");
            } else if (typeof api?.interrupt === "function") {
                api.interrupt();
            }
        } catch (e) {
            console.warn("[小珠光快捷键] 中断执行失败:", e);
        }
    },

    /** 清除待处理任务（Comfy.ClearPendingTasks 命令，等价于队列面板"清空队列"） */
    clear_pending_tasks: () => {
        try {
            if (app.extensionManager?.command?.execute) {
                app.extensionManager.command.execute("Comfy.ClearPendingTasks");
            }
        } catch (e) {
            console.warn("[小珠光快捷键] 清除待处理任务失败:", e);
        }
    },

    /** 将选区转换为子图（Comfy.Graph.ConvertToSubgraph） */
    convert_to_subgraph: () => executeCommand("Comfy.Graph.ConvertToSubgraph"),

    /** 忽略/取消忽略选中节点（Comfy.Canvas.ToggleSelectedNodes.Bypass） */
    bypass_selected: () => executeCommand("Comfy.Canvas.ToggleSelectedNodes.Bypass"),

    /** 调整选中节点大小（Comfy.Canvas.Resize） */
    resize_selected_nodes: () => executeCommand("Comfy.Canvas.Resize"),

    /** 折叠/展开选中节点（Comfy.Canvas.ToggleSelectedNodes.Collapse） */
    collapse_selected: () => executeCommand("Comfy.Canvas.ToggleSelectedNodes.Collapse"),

    /** 切换选中小珠光图片加载器的遮罩编辑模式 */
    toggle_image_loader_mask: () => {
        const nodes = (app.canvas?.graph ?? app.graph)?._nodes;
        if (!nodes?.length) return;
        const selected = nodes.filter(n => n.selected && n.type === "XiaozhuguangImageLoader");
        for (const node of selected) {
            node._xzgImgLoaderUI?.toggleMask?.();
        }
    },

    /** 同步预览：对选中的小珠光视频节点输出做同步预览（无选中时预览全部视频节点） */
    sync_preview: () => {
        try {
            if (typeof window.xzgSyncPreview?.previewSelection === "function") {
                window.xzgSyncPreview.previewSelection();
            } else {
                console.warn("[小珠光快捷键] 同步预览模块未加载");
            }
        } catch (e) {
            console.warn("[小珠光快捷键] 同步预览失败:", e);
        }
    },
};


const ACTION_LABELS = {
    [MASK_TRACKING_ACTION]: "双向跟踪选中的视频遮罩",
    [MASK_FULLSCREEN_ACTION]: "视频遮罩手工跟踪 · 全屏编辑",
    queue_prompt: "执行工作流 (Queue Prompt)",
    queue_selected: "执行选中节点 (Queue Selected)",
    queue_group_at_mouse: "执行鼠标所在编组节点 (Queue Group)",
    [FIT_GROUP_ACTION]: "适应编组节点（所选节点或鼠标所在编组）",
    interrupt: "中断 (Interrupt)",
    clear_pending_tasks: "清除待处理任务 (Clear Pending Tasks)",
    convert_to_subgraph: "选区转换为子图 (Convert to Subgraph)",
    bypass_selected: "忽略/取消忽略选中节点 (Bypass Selected)",
    resize_selected_nodes: "调整选中节点大小 (Resize Selected Nodes)",
    collapse_selected: "折叠/展开选中节点 (Collapse Selected)",
    toggle_image_loader_mask: "切换选中小珠光图片加载器遮罩 (Toggle Image Loader Mask)",
    sync_preview: "同步预览选中的视频 (Sync Preview)",
};

// 快捷键配置（运行时）
let shortcuts = [...DEFAULT_MASK_SHORTCUTS, DEFAULT_FIT_GROUP_SHORTCUT];
let initialized = false;

function withDefaultShortcuts(list) {
    const actions = new Set(list.map(s => s?.action));
    const defaults = DEFAULT_MASK_SHORTCUTS.filter(s => !actions.has(s.action));
    const fitKeyTaken = list.some(s => s?.key && shortcutToText(s) === DEFAULT_FIT_GROUP_SHORTCUT.label);
    if (!actions.has(FIT_GROUP_ACTION) && !fitKeyTaken) defaults.push(DEFAULT_FIT_GROUP_SHORTCUT);
    return [...list, ...defaults];
}

/** 将快捷键对象序列化为显示文本，如 "Ctrl+D" */
function shortcutToText(s) {
    const parts = [];
    if (s.ctrl) parts.push("Ctrl");
    if (s.shift) parts.push("Shift");
    if (s.alt) parts.push("Alt");
    if (s.meta) parts.push("Meta");
    parts.push(s.key.length === 1 ? s.key.toUpperCase() : s.key);
    return parts.join("+");
}

/** 从 KeyboardEvent 构建快捷键对象 */
function eventToShortcut(e) {
    let key = e.key;
    // 忽略纯修饰键
    if (["Control", "Shift", "Alt", "Meta"].includes(key)) return null;
    // 规范化：字母大写，特殊键保留原名
    if (key.length === 1) key = key.toUpperCase();
    return {
        key,
        ctrl: e.ctrlKey,
        shift: e.shiftKey,
        alt: e.altKey,
        meta: e.metaKey,
    };
}

/** 判断 KeyboardEvent 是否匹配某条快捷键 */
function matchShortcut(e, s) {
    if (!s.key) return false;
    let key = e.key;
    if (key.length === 1) key = key.toUpperCase();
    return (
        key === s.key &&
        !!e.ctrlKey === !!s.ctrl &&
        !!e.shiftKey === !!s.shift &&
        !!e.altKey === !!s.alt &&
        !!e.metaKey === !!s.meta
    );
}

/** 从后端加载快捷键（返回后端实际配置，失败时返回 null 而不是清空） */
async function loadShortcuts() {
    try {
        // no-store：避免 GET 被浏览器缓存，确保总是读到后端最新配置
        const res = await api.fetchApi(SHORTCUTS_API, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const list = withDefaultShortcuts(Array.isArray(data.shortcuts) ? data.shortcuts : []);
        shortcuts = list.filter(s => s && s.key);
        return list;
    } catch (e) {
        console.warn("[小珠光快捷键] 加载失败:", e);
        return null;
    }
}

/** 保存快捷键到后端 */
async function saveShortcuts(list) {
    const res = await api.fetchApi(SHORTCUTS_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shortcuts: list }),
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
    }
    shortcuts = withDefaultShortcuts(list).filter(s => s && s.key);
}

/** 全局 keydown 监听（capture 阶段，优先于输入框判断） */
function onKeyDown(e) {
    // 只判断此前的监听器是否已处理，避免下面的浏览器拦截误伤 Ctrl+R。
    const previouslyPrevented = e.defaultPrevented;
    // 只取消浏览器默认动作，事件继续交给 ComfyUI 的快捷键处理。
    if (!e.altKey && !e.metaKey) {
        const key = e.key?.toLowerCase();
        const browserKeys = e.shiftKey ? BROWSER_CTRL_SHIFT_KEYS : BROWSER_CTRL_KEYS;
        if (e.ctrlKey && browserKeys.has(key)) {
            e.preventDefault();
        }
    }
    if (!shortcuts.length) return;
    if ((e.code === "Space" || e.key === " ") && document.querySelector("[data-xzg-video-preview]")) return;
    // 快剪打开时，裸 Z 归预览重置；不能抢先中断并截断编辑器的键盘事件。
    const editor = window._xzgVideoEditorInstance;
    if (editor && !editor._destroyed && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey &&
        (e.key?.toLowerCase() === "z" || e.code === "KeyZ")) return;
    // 快捷键设置对话框打开时，把键盘完全交给对话框的捕获逻辑（onCaptureKey），
    // 避免这里抢先处理导致"无法捕获 / 添加快捷键"。
    if (document.getElementById("xzg-shortcuts-dialog")) return;
    // 输入框 / 文本域 / 可编辑元素内：不触发动作，避免干扰打字。
    // 注意：裸键（如 D、F，无任何修饰键）必须完全放行，不能 preventDefault，
    // 否则会把字符输入也拦截掉，导致输入框里打不出 D / F。
    // 输入法（IME）组合中：完全放行，避免拦截拼音输入与候选词选择。
    if (e.isComposing) return;
    // 输入区判定：input / textarea / select / contenteditable / ComfyUI 属性值(.property_value)，
    // 通过 closest 向上覆盖输入元素内部的子节点（PrimeVue 等封装组件），
    // contenteditable 祖先需处于真正可编辑状态（排除 contenteditable="false"）。
    const t = e.target;
    let inField = false;
    if (t) {
        const ce = t.closest?.("[contenteditable]");
        inField = !!(
            t.closest?.("input, textarea, select, .property_value") ||
            t.isContentEditable ||
            (ce && ce.isContentEditable)
        );
    }

    for (const s of shortcuts) {
        if (!matchShortcut(e, s)) continue;
        if (Object.hasOwn(MASK_SHORTCUT_METHODS, s.action)) {
            if (inField || previouslyPrevented || editor && !editor._destroyed) continue;
            if (s.action === MASK_FULLSCREEN_ACTION && document.querySelector("[data-xzg-mask-tracking-workspace], dialog[open]")) continue;
            const method = MASK_SHORTCUT_METHODS[s.action];
            const graph = app.canvas?.graph ?? app.graph;
            const selected = graph?._nodes?.filter(node => node.selected && node.type === "VideoWatermarkDetector" &&
                node.mode !== 2 && node.mode !== 4 && typeof node[method] === "function");
            if (selected?.length !== 1) continue;
            e.preventDefault();
            e.stopImmediatePropagation();
            if (!e.repeat) selected[0][method]();
            return;
        }
        const handler = ACTION_HANDLERS[s.action];
        if (!handler) continue;
        if (s.action === FIT_GROUP_ACTION) {
            if (inField || previouslyPrevented || (editor && !editor._destroyed) || !handler(e)) continue;
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        // 输入框内：
        // - 裸键（无修饰键）：完全放行，交给输入框正常输入字符；
        // - 带修饰键的组合（如 Ctrl+D）：仍阻止浏览器默认行为（如收藏当前页），但不触发动作。
        if (inField) {
            if (!s.ctrl && !s.shift && !s.alt && !s.meta) continue;
            e.preventDefault();
            return;
        }
        // 画布 / 非输入区域：匹配到快捷键，阻止默认行为并触发动作
        e.preventDefault();
        e.stopImmediatePropagation();
        handler();
        return;
    }
}

/** 创建设置对话框（打开时总是从后端重新拉取真实配置，避免使用启动时缓存的空/旧列表） */
async function openSettingsDialog() {
    // 打开对话框前强制刷新一次后端配置，拿到权威数据再构建编辑列表。
    // 若后端拉取失败则回退到内存缓存；无论何种情况都不允许在"没读到真实配置"时清空后端文件。
    const fresh = await loadShortcuts();
    const base = (fresh !== null) ? fresh : shortcuts;

    // 编辑中的列表：以"全部可用动作"为基准默认全展示（与已设置快捷键一致的展示方式），
    // 已配置的动作带快捷键，未配置的动作显示"未设置"
    const byAction = {};
    for (const s of base) byAction[s.action] = s;
    let editing = Object.keys(ACTION_LABELS).map(action => {
        const s = byAction[action];
        return s ? { ...s } : { action, key: "", ctrl: false, shift: false, alt: false, meta: false, label: "" };
    });

    // 等待加载后再检查，避免连续点击产生多个弹窗。
    if (document.getElementById("xzg-shortcuts-dialog")) return;
    const overlay = document.createElement("dialog");
    overlay.id = "xzg-shortcuts-dialog";
    overlay.style.cssText = "position:fixed;inset:0;margin:0;border:0;padding:0;width:100%;height:100%;max-width:none;max-height:none;background:rgba(0,0,0,0.5);z-index:99999;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;";
    // 设置面板可能有全局表单监听；阻止提交事件传出弹窗。
    overlay.addEventListener("submit", (e) => { e.preventDefault(); e.stopPropagation(); }, true);
    for (const eventName of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick"]) {
        // 冒泡阶段拦截：弹窗按钮的 onclick 先运行，事件再被挡在弹窗内。
        overlay.addEventListener(eventName, (e) => e.stopPropagation());
    }

    const dialog = document.createElement("div");
    dialog.style.cssText = "background:#2a2a2a;color:#e0e0e0;border-radius:10px;padding:24px;width:560px;max-height:80vh;overflow-y:auto;box-shadow:0 8px 32px rgba(0,0,0,0.5);border:1px solid #444;";

    // 正在捕获快捷键的动作索引（-1 表示未在捕获）
    let capturingIdx = -1;
    function closeDialog() {
        window.removeEventListener("keydown", onCaptureKey, true);
        overlay.close();
        overlay.remove();
    }
    overlay.addEventListener("cancel", (e) => {
        e.preventDefault();
        closeDialog();
    });
    overlay.addEventListener("click", (e) => {
        if (e.target === overlay) closeDialog();
    });

    function render() {
        const rowsHtml = editing.map((s, i) => {
            const capturing = (capturingIdx === i);
            return `
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;padding:8px;background:#333;border-radius:6px;">
                <span style="flex:1;font-size:14px;">${ACTION_LABELS[s.action] || s.action}</span>
                <span data-act="key" data-idx="${i}" title="点击设置快捷键" style="background:${s.key ? "#1a1a1a" : "#232323"};padding:4px 10px;border-radius:4px;font-family:monospace;font-size:13px;min-width:80px;text-align:center;cursor:pointer;border:1px solid ${capturing ? "#dcc85b" : "transparent"};">${s.key ? shortcutToText(s) : "未设置"}</span>
                <button data-act="set" data-idx="${i}" style="background:${capturing ? "#e67e22" : "#2980b9"};color:#fff;border:none;border-radius:4px;padding:4px 10px;cursor:pointer;font-size:12px;">${capturing ? "按组合键..." : "设置"}</button>
                <button data-act="del" data-idx="${i}" style="background:#c0392b;color:#fff;border:none;border-radius:4px;padding:4px 10px;cursor:pointer;font-size:12px;${s.key ? "" : "opacity:.4;cursor:not-allowed;"}" ${s.key ? "" : "disabled"}>清除</button>
            </div>
        `;
        }).join("");

        dialog.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
                <h3 style="margin:0;font-size:18px;">小珠光 · 自定义快捷键</h3>
                <button id="xzg-sc-close" style="background:transparent;color:#999;border:none;font-size:20px;cursor:pointer;">&times;</button>
            </div>
            <p style="font-size:12px;color:#999;margin:0 0 16px;">配置保存在服务器端（ComfyUI 用户目录），所有浏览器共享。选中视频遮罩手工跟踪节点时，默认按 G 进入全屏编辑，按 S 启动双向跟踪。点击“设置”可更改键位。</p>
            <div id="xzg-sc-list">${rowsHtml}</div>
            <p id="xzg-sc-hint" style="font-size:12px;color:#888;margin:12px 0 0;">点击某行右侧的"设置"或快捷键文本，然后按下组合键（如 Ctrl+F）进行绑定。</p>
            <div style="margin-top:16px;display:flex;justify-content:flex-end;gap:8px;">
                <button id="xzg-sc-recommend" title="填入原来的推荐键位，点击保存后生效；会替换当前弹窗中的绑定" style="background:#298055;color:#fff;border:none;border-radius:4px;padding:8px 16px;cursor:pointer;font-size:13px;margin-right:auto;">一键推荐快捷键</button>
                <button id="xzg-sc-cancel" style="background:#555;color:#fff;border:none;border-radius:4px;padding:8px 20px;cursor:pointer;font-size:13px;">取消</button>
                <button id="xzg-sc-save" style="background:#2980b9;color:#fff;border:none;border-radius:4px;padding:8px 20px;cursor:pointer;font-size:13px;">保存</button>
            </div>
        `;
        dialog.querySelectorAll("button").forEach(button => { button.type = "button"; });

        // 事件绑定
        dialog.querySelector("#xzg-sc-close").onclick = closeDialog;
        dialog.querySelector("#xzg-sc-cancel").onclick = closeDialog;

        dialog.querySelector("#xzg-sc-recommend").onclick = async (e) => {
            e.preventDefault();
            e.stopPropagation();
            const button = e.currentTarget;
            button.disabled = true;
            try {
                const res = await fetch(new URL("./xzg_shortcuts.default.json", import.meta.url), { cache: "no-store" });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const data = await res.json();
                if (!Array.isArray(data.shortcuts) || !data.shortcuts.length) {
                    throw new Error("推荐快捷键配置为空或格式错误");
                }
                if (!overlay.isConnected) return;
                const recommended = new Map(withDefaultShortcuts(data.shortcuts).map(s => [s.action, s]));
                editing = editing.map(s => recommended.has(s.action) ? { ...recommended.get(s.action) } : s);
                capturingIdx = -1;
                render();
                const hint = dialog.querySelector("#xzg-sc-hint");
                hint.textContent = "已填入推荐键位，会替换当前绑定。请检查与现有功能是否冲突，点击保存后生效。";
                hint.style.color = "#dcc85b";
            } catch (err) {
                if (!overlay.isConnected) return;
                const hint = dialog.querySelector("#xzg-sc-hint");
                hint.textContent = "读取推荐快捷键失败：" + err.message + "。请刷新页面后重试。";
                hint.style.color = "#e74c3c";
            } finally {
                button.disabled = false;
            }
        };

        // 空 key 也要保存：这是用户主动清除的标记，防止后端重启时把默认键补回来。
        dialog.querySelector("#xzg-sc-save").onclick = async (e) => {
            e.preventDefault();
            e.stopPropagation();
            const toSave = editing;
            // 读取失败时，内存中的默认键位不足以还原服务器配置。
            if (fresh === null) {
                alert("无法连接到服务器读取当前快捷键配置，为防止数据丢失已取消保存，请稍后重试。");
                return;
            }
            try {
                await saveShortcuts(toSave);
                closeDialog();
            } catch (e) {
                alert("保存失败: " + e.message);
            }
        };

    }

    function showHint(message, color) {
        const hint = dialog.querySelector("#xzg-sc-hint");
        hint.textContent = message;
        hint.style.color = color;
    }

    // 委托给固定容器，重绘列表后仍可操作。
    dialog.addEventListener("click", (e) => {
        const el = e.target.closest("[data-act][data-idx]");
        if (!el) return;
        const index = Number(el.dataset.idx);
        const item = editing[index];
        if (el.dataset.act === "del") {
            capturingIdx = -1;
            Object.assign(item, { key: "", label: "", ctrl: false, shift: false, alt: false, meta: false });
            render();
            return;
        }
        capturingIdx = index;
        render();
        dialog.querySelector('[data-act="set"][data-idx="' + index + '"]').focus({ preventScroll: true });
        showHint("请按下新快捷键，按 Esc 取消本次设置。", "#dcc85b");
    });

    function onCaptureKey(e) {
        if (capturingIdx < 0) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.key === "Escape") {
            capturingIdx = -1;
            render();
            showHint("已取消设置", "#aaa");
            return;
        }
        const sc = eventToShortcut(e);
        if (!sc) return;
        const dup = editing.find((s, i) => i !== capturingIdx && matchShortcut(e, s));
        if (dup) {
            showHint("该快捷键已被「" + (ACTION_LABELS[dup.action] || dup.action) + "」占用", "#e74c3c");
            return;
        }
        const item = editing[capturingIdx];
        Object.assign(item, sc, { label: shortcutToText(sc) });
        capturingIdx = -1;
        render();
        showHint("已绑定为 " + item.label + "，点击保存后生效。", "#27ae60");
    }

    render();
    overlay.appendChild(dialog);
    // 进入浏览器顶层，避免外层模态设置面板使弹窗无法交互。
    document.body.appendChild(overlay);
    overlay.showModal();
    window.addEventListener("keydown", onCaptureKey, true);
}

/** 在设置面板的 xiaozhuguang 区域注入"自定义快捷键"按钮 */
let _settingsObserver = null;

function injectSettingsButton() {
    // 已注入则跳过
    if (document.getElementById("xzg-shortcuts-setting-btn")) return;
    // 找到最后一个 xiaozhuguang 设置项，在其后插入按钮
    const xzgItems = document.querySelectorAll('[data-setting-id^="xiaozhuguang."]');
    if (xzgItems.length === 0) return;
    const lastItem = xzgItems[xzgItems.length - 1];
    // —— 「其他」分组：分隔线 + 纯文字标题（对齐 EasyUse 排版）——
    const anchorEl = lastItem.nextSibling;
    if (!document.getElementById("xzg-settings-heading-other")) {
        const divider = document.createElement("div");
        divider.className = "my-8 border-t border-border-default";
        divider.id = "xzg-settings-heading-other-divider";
        const head = document.createElement("h3");
        head.className = "text-base";
        head.id = "xzg-settings-heading-other";
        head.textContent = "其他";
        lastItem.parentNode.insertBefore(divider, anchorEl);
        lastItem.parentNode.insertBefore(head, anchorEl);
    }
    const wrapper = document.createElement("div");
    wrapper.className = "setting-item mb-3";
    wrapper.id = "xzg-shortcuts-setting-btn";
    wrapper.innerHTML = `
        <div class="flex min-h-8 flex-row items-center gap-2">
            <div class="form-label flex grow items-center">
                <span class="text-sm text-muted">[小珠光] 自定义快捷键</span>
            </div>
            <div class="form-input flex justify-end">
                <button type="button" class="relative inline-flex items-center justify-center gap-2 cursor-pointer rounded-lg px-4 py-2 text-sm font-medium"
                    style="background:#2980b9;color:#fff;border:none;">配置快捷键</button>
            </div>
        </div>
    `;
    wrapper.querySelector("button").onclick = () => openSettingsDialog();
    lastItem.parentNode.insertBefore(wrapper, anchorEl);
}

function startSettingsObserver() {
    if (_settingsObserver) return;
    _settingsObserver = new MutationObserver(() => {
        // 设置面板打开时尝试注入按钮
        if (document.querySelector('[data-setting-id^="xiaozhuguang."]')) {
            injectSettingsButton();
        }
    });
    _settingsObserver.observe(document.body, { childList: true, subtree: true });
    // 初始也尝试一次
    injectSettingsButton();
}

/** 初始化 */
async function init() {
    if (initialized) return;
    initialized = true;
    window.addEventListener("keydown", onKeyDown, true);
    await loadShortcuts();
    startSettingsObserver();
    console.log(`[小珠光快捷键] 已加载 ${shortcuts.length} 条自定义快捷键`);
}

// ComfyUI 扩展注册
app.registerExtension({
    name: "xiaozhuguang.shortcuts",
    async setup() {
        await init();
    },
});

// 暴露给控制台调试
window.xzgShortcuts = {
    load: loadShortcuts,
    save: saveShortcuts,
    list: () => shortcuts,
    open: openSettingsDialog,
};
