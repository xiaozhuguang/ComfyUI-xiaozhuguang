/**
 * 小珠光编组功能 - DOM 覆盖层版（固定框体 + 可拖拽调整大小）
 * 选中节点 → Ctrl+G → 创建固定大小编组框
 */

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { xzgT } from "./xzg_i18n.js";
import { cloudLoad, cloudSave } from "./xzg_cloud_store.js";

// 编组设置云存储键（快捷键/开关面板快捷键/画布移动隐藏/面板位置宽度）
const XZG_GROUP_STATE_KEY = "xzg_group_state";
// 标题配置云存储键（与节点收藏器共用：新建标题节点时的默认样式）
const GROUP_PRESETS_KEY = "xzg_group_presets";
const GROUP_PRESET_COUNT = 5;
const DEFAULT_GROUP_STYLE = Object.freeze({
    title: '右键标题栏设置',
    fontSize: 25,
    titleColor: '#ffffff',
    headerHidden: false,
    runButtonEnabled: false,
    headerBgColor: 'rgba(0,0,0,1)',
    bgColor: 'rgba(0,0,0,0.71)',
    colorHue: 48, colorSat: 100, colorLit: 55,
    borderWidth: 2, borderOpacity: 1,
    effect: 'none', effectSpeed: 3,
    fadeEnabled: false, fadeInDuration: 1000
});
const UNPACK_SEPARATION_SETTING = "xiaozhuguang.Toggle.EnableSubgraphUnpackSeparation";

const MODE_ALWAYS = 0;
const MODE_BYPASS = 4;

/**
 * 编组开关面板的位置夹取：始终留在画布可视区域内。
 * 面板 z-index 是 100001，而「工作流管理器」是 ComfyUI 原生侧栏（层级很低），
 * 靠调层级压不住它，所以用几何夹取把面板挡在画布范围里，
 * 与 xzg_audio_loader 里操作按钮的处理方式一致。
 */
function xzgClampPanelToCanvas(panel, left, top) {
    try {
        const rect = app.canvas?.canvas?.getBoundingClientRect();
        const pad = 8;
        const w = panel?.offsetWidth || 285;
        const h = panel?.offsetHeight || 420;
        const area = rect && rect.width > 80 && rect.height > 80
            ? rect
            : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
        const maxLeft = Math.max(area.left + pad, area.right - w - pad);
        const maxTop = Math.max(area.top + pad, area.bottom - h - pad);
        return {
            left: Math.max(area.left + pad, Math.min(maxLeft, Number.isFinite(left) ? left : area.left + pad)),
            top: Math.max(area.top + pad, Math.min(maxTop, Number.isFinite(top) ? top : area.top + pad)),
        };
    } catch (e) {
        return { left, top };
    }
}

/** 节点拖动→编组跟随会话：一旦某编组开始跟随，本次鼠标按下到松开期间
 *  不再因自动收纳新节点 / 碰到外部节点 而中途停止跟随。
 *  会话在全局 mousedown 捕获（非编组按钮/锁按钮/面板）开始准备，
 *  任一编组首次满足"完全选中+有位移增量"时锁定，全局 mouseup/touchend 释放。
 */
const _XZG_NODE_DRAG_SESSION = {
    active: false,
    lockedGids: new Set(),
    startSelSnapshot: null, // Set<selIdStr>  锁定瞬间的选中集合快照
    startTs: 0,
    lastMovedTs: 0,
};

const XZGGroup = {
    initialized: false,
    // 编组设置云持久化
    _groupCloudTimer: null,
    _groupCloudStarted: false,
    groups: {},       // groupId → {id, title, nodeIds, bypassed, bounds, fontSize}
    groupEls: {},
    overlay: null,
    canvasMoveHideActive: false,
    fadeOutDuration: 0,
    fadeInDuration: 1000,
    _lastOffsetX: null,
    _lastOffsetY: null,
    _lastScale: null,
    _canvasMoving: false,
    _groupFadeActive: false,

    _copyGroups(groups) { return JSON.parse(JSON.stringify(groups || {})); },

    _groupGraph() { return this._activeGraph || app?.canvas?.graph || app?.graph; },

    _canRestoreNodeGroup(graph, gid) {
        // 子图中的节点可能仍带着主图的编组备份。子图仅恢复自身明确保存的编组，
        // 不能仅凭节点上的旧标记重建主图框体；主图继续兼容旧工作流的节点备份。
        return graph === app.graph || !!gid && (
            Object.prototype.hasOwnProperty.call(graph?.extra?.xzgGroups || {}, gid) ||
            Object.prototype.hasOwnProperty.call(this.groups, gid)
        );
    },

    _saveGraphGroups(graph) {
        if (!graph || this._graphLoading || app.configuringGraph) return;
        graph.extra ||= {};
        const groups = graph === this._activeGraph ? this.groups : graph.extra.xzgGroups || {};
        graph.extra.xzgGroups = this._copyGroups(groups);
        this._groupsSource = graph === this._activeGraph ? graph.extra.xzgGroups : this._groupsSource;
        const key = graph === app.graph ? 'xzg_groups_backup' : `xzg_groups_backup:${graph.id}`;
        try {
            if (Object.keys(groups).length) localStorage.setItem(key, JSON.stringify(groups));
            else localStorage.removeItem(key);
        } catch (e) {}
    },

    _activateGroupGraph(graph) {
        this._activeGraph = graph;
        this.groups = this._copyGroups(graph?.extra?.xzgGroups);
        this._groupsSource = graph?.extra?.xzgGroups;
        this._needRestore = false;
        this._pendingGroups = null;
        this._positionsPending = true;
        this.rebuildAllEls();
        app.canvas?.setDirty?.(true, true);
    },

    _switchGraph() {
        if (this._graphLoading || app.configuringGraph) return;
        const graph = app.canvas?.graph || app.graph;
        if (!graph) return;
        this._installGroupGraphHooks(graph.constructor);
        this._installGroupGraphHooks(graph);
        if (graph !== this._activeGraph) {
            this._saveGraphGroups(this._activeGraph);
            this._activateGroupGraph(graph);
        } else if (graph.extra?.xzgGroups !== this._groupsSource) {
            // Initial hydration may happen after the extension has initialized.
            this._activateGroupGraph(graph);
        }
    },

    _installGroupGraphHooks(Graph) {
        if (!Graph) return;
        const self = this, proto = Graph.prototype || Graph;
        if (Object.prototype.hasOwnProperty.call(proto, '_xzgGraphGroupsHooked')) return;
        proto._xzgGraphGroupsHooked = true;
        for (const method of ['serialize', 'asSerialisable']) {
            const original = proto[method];
            if (!original || original._xzgGroupHook) continue;
            proto[method] = function(...args) {
                self._switchGraph();
                self._saveGraphGroups(this);
                const data = original.apply(this, args);
                if (self._isCopying || self._isPasting) {
                    delete data._xzgGroups;
                    if (data.extra) delete data.extra.xzgGroups;
                    for (const node of data.nodes || []) { delete node._xzgGroupId; delete node._xzgGroup; }
                } else {
                    data.extra ||= {};
                    data.extra.xzgGroups = self._copyGroups(this.extra?.xzgGroups);
                }
                return data;
            };
        }
        const clear = proto.clear;
        if (clear && !clear._xzgGroupHook) proto.clear = function(...args) {
            const result = clear.apply(this, args);
            if (this === app.graph) {
                app.canvas?.setGraph?.(this);
                if (app.canvas) app.canvas.graph = this;
            }
            if (this === self._activeGraph || this === app.graph) self._activateGroupGraph(this);
            return result;
        };
        const configure = proto.configure;
        if (configure && !configure._xzgGroupHook) proto.configure = function(data, ...args) {
            const result = configure.call(this, data, ...args);
            this.extra ||= {};
            this.extra.xzgGroups = self._copyGroups(data?._xzgGroups || data?.extra?.xzgGroups);
            if (this === self._activeGraph) self._activateGroupGraph(this);
            return result;
        };
        const unpack = proto._unpackSubgraphImpl;
        if (unpack && !unpack._xzgGroupHook) proto._unpackSubgraphImpl = function(container, ...args) {
            const nodes = [...(container.subgraph?._nodes || [])];
            const groups = self._copyGroups(container.subgraph?.extra?.xzgGroups);
            const before = new Set(this._nodes);
            const separate = app.ui?.settings?.getSettingValue?.(UNPACK_SEPARATION_SETTING) !== false;
            const previousGroups = new Set(separate ? this.groups : undefined);
            const previousReroutes = new Set(separate ? this.reroutes?.values() : undefined);
            const containerTop = separate ? self._getUnpackNodeBounds(container)[1] : 0;
            const visualGroups = this === self._activeGraph ? self.groups : this.extra?.xzgGroups;
            const groupBottoms = separate ? [
                ...[...previousGroups].map(group => {
                    const [, top, , height] = group.boundingRect ?? [...group.pos, ...group.size];
                    return top + height;
                }),
                ...Object.values(visualGroups ?? {}).map(({ bounds }) => bounds && bounds.y + bounds.h),
            ].filter(Number.isFinite) : [];
            const result = unpack.call(this, container, ...args);
            const newNodes = this._nodes.filter(node => !before.has(node));
            const offsetY = separate ? self._getUnpackOffsetY(
                newNodes, this._nodes.filter(node => before.has(node) && node !== container), containerTop, groupBottoms,
            ) : 0;
            if (offsetY !== 0) {
                const newGroups = (this.groups ?? []).filter(group => !previousGroups.has(group));
                const newReroutes = [...(this.reroutes?.values() ?? [])].filter(reroute => !previousReroutes.has(reroute));
                for (const item of [...newNodes, ...newGroups, ...newReroutes]) {
                    item.pos = [item.pos[0], item.pos[1] + offsetY];
                }
                for (const node of newNodes) node.updateArea?.();
            }
            self._restoreUnpackedGroups(this, container.id, nodes, groups, newNodes);
            app.canvas?.setDirty?.(true, true);
            return result;
        };
        for (const name of ['serialize', 'asSerialisable', 'clear', 'configure', '_unpackSubgraphImpl']) {
            if (Object.prototype.hasOwnProperty.call(proto, name) && typeof proto[name] === 'function') proto[name]._xzgGroupHook = true;
        }
    },

    _getUnpackNodeBounds(node) {
        node.updateArea?.();
        return node.boundingRect ?? [node.pos[0], node.pos[1], node.size[0], node.size[1]];
    },

    _getUnpackOffsetY(newNodes, existingNodes, containerTop, groupBottoms) {
        if (!newNodes.length) return 0;
        const unpackedTop = Math.min(...newNodes.map(node => this._getUnpackNodeBounds(node)[1]));
        const nodeBottoms = existingNodes.map(node => {
            const [, top, , height] = this._getUnpackNodeBounds(node);
            return top + height;
        });
        const existingBottom = Math.max(...nodeBottoms, ...groupBottoms);
        const separation = 200;
        return Math.max(containerTop, existingBottom + separation) - unpackedTop;
    },

    _onSubgraphOpened({ subgraph, closingGraph, fromNode }) {
        this._openedSubgraphs ||= new WeakMap();
        this._openedSubgraphs.set(subgraph, { graph: closingGraph, node: fromNode });
        this._switchGraph();
    },

    _graphExecutionPath(target, graph = app.graph, seen = new Set()) {
        if (target === graph) return [];
        if (!graph || seen.has(graph)) return null;
        seen.add(graph);
        // Shared subgraph definitions can be instantiated more than once.
        // Follow the active breadcrumb before searching the graph by identity.
        const path = [];
        const visited = new Set();
        for (let current = target; current && !visited.has(current);) {
            visited.add(current);
            const opened = this._openedSubgraphs?.get(current);
            if (opened?.node?.subgraph !== current || !opened.graph?._nodes?.includes(opened.node)) break;
            path.unshift(opened.node.id);
            current = opened.graph;
            if (current === graph) return path;
        }
        for (const node of graph._nodes || []) {
            if (!node.subgraph) continue;
            const path = this._graphExecutionPath(target, node.subgraph, seen);
            if (path) return [node.id, ...path];
        }
        return null;
    },

    getGroupOutputExecutionIds(gid) {
        const path = this._graphExecutionPath(this._groupGraph());
        if (!path) return [];
        const ids = [];
        const visit = (node, prefix, seen) => {
            if (!node || node.mode === 2 || node.mode === 4) return;
            const next = [...prefix, node.id];
            if (node.subgraph) {
                if (seen.has(node.subgraph)) return;
                const nested = new Set(seen); nested.add(node.subgraph);
                for (const child of node.subgraph._nodes || []) visit(child, next, nested);
            } else if (node.constructor?.nodeData?.output_node) ids.push(next.join(':'));
        };
        for (const node of this.getGroupNodes(gid)) visit(node, path, new Set());
        return ids;
    },

    _onSubgraphConverted(container) {
        const graph = container.graph || this._groupGraph(), sub = container.subgraph;
        if (!sub) return;
        const groups = graph === this._activeGraph ? this.groups : graph.extra?.xzgGroups || {};
        sub.extra ||= {}; sub.extra.xzgGroups ||= {};
        const moved = new Set((sub._nodes || []).map(n => String(n.id)));
        for (const [id, group] of Object.entries(groups)) {
            const selected = group.nodeIds.filter(id => moved.has(String(id)));
            if (!selected.length) continue;
            const hasChild = Object.values(groups).some(child => child !== group && child.nodeIds.some(id => !moved.has(String(id))) && child.bounds && group.bounds &&
                child.bounds.w * child.bounds.h < group.bounds.w * group.bounds.h && this._isFullyContained(group.bounds, child.bounds));
            if (selected.length === group.nodeIds.length && !hasChild) {
                sub.extra.xzgGroups[id] = this._copyGroups(group);
                delete groups[id];
            } else {
                group.nodeIds = [...group.nodeIds.filter(id => !moved.has(String(id))), container.id];
                container._xzgGroupId = id;
                for (const node of sub._nodes || []) if (node._xzgGroupId === id) this._clearNodeGroupData(node);
            }
        }
        this._saveGraphGroups(graph);
        this.rebuildAllEls();
    },

    _restoreUnpackedGroups(graph, containerId, sourceNodes, sourceGroups, newNodes) {
        const groups = graph === this._activeGraph ? this.groups : ((graph.extra ||= {}).xzgGroups ||= {});
        const mapping = new Map(sourceNodes.map((n, i) => [String(n.id), newNodes[i]]));
        const offset = sourceNodes.length && newNodes.length ? [0, 1].map(i => (newNodes[0].pos?.[i] || 0) - (sourceNodes[0].pos?.[i] || 0)) : [0, 0];
        for (const group of Object.values(groups)) {
            const hasContainer = group.nodeIds.some(id => String(id) === String(containerId));
            if (hasContainer) {
                group.nodeIds = [...group.nodeIds.filter(id => String(id) !== String(containerId)), ...newNodes.map(n => n.id)];
            }
        }
        for (const source of Object.values(sourceGroups)) {
            const group = this._copyGroups(source);
            let id = group.id, suffix = 1;
            while (groups[id]) id = `${group.id}_${suffix++}`;
            group.id = id;
            group.nodeIds = group.nodeIds.map(id => mapping.get(String(id))?.id).filter(id => id != null);
            if (group.bounds) { group.bounds.x += offset[0]; group.bounds.y += offset[1]; }
            groups[id] = group;
            for (const node of newNodes) if (group.nodeIds.includes(node.id)) node._xzgGroupId = id;
        }
        this._saveGraphGroups(graph);
        this.rebuildAllEls();
    },

    init() {
        if (this.initialized) return;
        this.initialized = true;
        this.shortcutKey = localStorage.getItem('xzg_shortcut') || 'g';
        // 编组开关面板快捷键（默认 B）
        this.toggleShortcut = this.getToggleShortcut();
        // 加载画布移动隐藏设置
        try {
            if (localStorage.getItem('xzg_group_move_hide') === 'true') {
                this.canvasMoveHideActive = true;
            }
        } catch(e) {}
        console.log('[小珠光编组] 初始化 ✓');

        // 云持久化：本地先同步生效，再异步以服务端为准覆盖
        this._cloudRestore();

        this.injectStyles();
        this.createOverlay();
        this.setupKeyboardShortcut();
        this.setupCanvasMenu();

        // 节点拖动→编组跟随会话：全局 mouseup/touchend 统一结束锁定
        const resetDragSession = () => {
            const s = _XZG_NODE_DRAG_SESSION;
            if (s.active) {
                s.active = false;
                s.lockedGids.clear();
                s.startSelSnapshot = null;
                s.startTs = 0;
                s.lastMovedTs = 0;
            }
        };
        document.addEventListener('mouseup', resetDragSession, true);
        document.addEventListener('touchend', resetDragSession, true);
        document.addEventListener('touchcancel', resetDragSession, true);
        // 键盘 Esc 也结束（用户可能按 Esc 取消拖动）
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape') resetDragSession();
        }, true);

        // ── 运行时注入补丁（优先执行，绕过 ES module 编译缓存导致方法丢失的问题）
        // 即便对象字面量里方法被正确加载，也安全（注入前检查 typeof === 'function'）
        this._ensureRuntimePatches();
        this.setupSerializationHooks();
        this.startSyncLoop();
        this.waitForGraph();

        // Also cover instance methods installed by other frontend extensions.
        this._installGroupGraphHooks(app.graph);
        const canvas = app.canvas?.canvas;
        canvas?.addEventListener('subgraph-opened', event => this._onSubgraphOpened(event.detail));
        canvas?.addEventListener('subgraph-converted', event => this._onSubgraphConverted(event.detail.subgraphNode));
        this._switchGraph();

        // 额外保障：基于 extra 的持久化（新版 ComfyUI 前端兼容）
        this._setupExtraBasedPersistence();

        // LiteGraph 就绪后安装剪贴板钩子（必须在此处调用，因为需要 LG.LGraphCanvas.prototype）
        this.setupClipboardHook();

        // 编组背景色绘制到画布节点下层（onDrawBackground）
        this.setupCanvasBgDraw();

        // 注册全局钩子：供箭头工具切换编组边框的 pointer-events
        // 箭头模式激活时，编组边框穿透事件，避免拖动箭头经过编组时被拦截导致"停止"
        window.__xzg_setArrowModeActive = (active) => this.setArrowModeActive(active);
    },

    // 箭头模式切换：动态调整编组框交互元素的 pointer-events
    // 激活时设为 none 让事件穿透，避免拖动箭头经过编组时被边框/标题栏/手柄拦截导致"停止"
    // 关闭时恢复 auto，编组框可正常拖动移动/调整大小
    setArrowModeActive(active) {
        const pe = active ? 'none' : 'auto';
        for (const el of Object.values(this.groupEls)) {
            if (!el) continue;
            el.querySelectorAll('.xzg-border-left, .xzg-border-right, .xzg-border-bottom, .xzg-resize-handle, .xzg-group-header')
               .forEach(b => { b.style.pointerEvents = pe; });
        }
    },

    /* ── 运行时注入：确保功能1/2 所需的方法存在，并包装 updatePositions
     * 这是唯一绕过 ES module 浏览器编译缓存的方法 —— 无论磁盘文件和缓存 module
     * 版本是否一致，只要 init() 被调用，补丁就会被保证应用到当前 XZGGroup 实例。
     */
    _ensureRuntimePatches() {
        const self = this;
        // 1) 注入 _collectAllNodeIdsInGroup
        if (typeof self._collectAllNodeIdsInGroup !== 'function') {
            self._collectAllNodeIdsInGroup = function(gid, visitedGroups) {
                if (!self.groups[gid]) return [];
                visitedGroups = visitedGroups || new Set();
                if (visitedGroups.has(gid)) return [];
                visitedGroups.add(gid);
                const nodeIds = [];
                const pushId = (id) => {
                    if (id == null) return;
                    if (!nodeIds.some(x => self._idEq(x, id))) nodeIds.push(id);
                };
                for (const id of (self.groups[gid].nodeIds || [])) pushId(id);
                const g = self.groups[gid];
                const gArea = g.bounds ? g.bounds.w * g.bounds.h : 0;
                for (const [childGid, childG] of Object.entries(self.groups)) {
                    if (childGid === gid || !childG.bounds) continue;
                    const childArea = childG.bounds.w * childG.bounds.h;
                    if (gArea > 0 && childArea < gArea && g.bounds && self._isFullyContained(g.bounds, childG.bounds)) {
                        for (const id of self._collectAllNodeIdsInGroup(childGid, visitedGroups)) pushId(id);
                    }
                }
                return nodeIds;
            };
        }
        // 2) 注入 _syncSelectedGroupsFollowNodes，并包装 updatePositions
        if (typeof self._syncSelectedGroupsFollowNodes !== 'function') {
            self._syncSelectedGroupsFollowNodes = function() {
                // 已禁用：编组不再跟随节点移动。重置会话状态避免残留。
                self._nodePosCache = null;
                const s = typeof _XZG_NODE_DRAG_SESSION !== 'undefined' ? _XZG_NODE_DRAG_SESSION : null;
                if (s && s.active) { s.active=false; s.lockedGids.clear(); s.startSelSnapshot=null; s.startTs=0; s.lastMovedTs=0; }
                return;
            };
            // 兜底注入已改为空操作，下方为原逻辑（已禁用，保留备查）
            self._syncSelectedGroupsFollowNodes_DISABLED_ORIGINAL_FALLBACK = function() {
                const c = app?.canvas;
                const graph = XZGGroup._groupGraph();
                if (!c?.selected_nodes || !graph?._nodes) return;
                const selMap = c.selected_nodes;
                if (!selMap || typeof selMap !== 'object') return;
                const selIdSet = new Set();
                for (const n of Object.values(selMap)) {
                    if (n && n.id != null) selIdSet.add(String(n.id));
                }
                if (selIdSet.size === 0) {
                    self._nodePosCache = null;
                    const s = _XZG_NODE_DRAG_SESSION;
                    if (s.active) { s.active=false; s.lockedGids.clear(); s.startSelSnapshot=null; s.startTs=0; s.lastMovedTs=0; }
                    return;
                }

                const nowPos = new Map();
                for (const idStr of selIdSet) {
                    const n = graph._nodes.find(x => String(x.id) === idStr);
                    if (n && n.pos && n.pos.length >= 2) {
                        nowPos.set(idStr, [Number(n.pos[0]) || 0, Number(n.pos[1]) || 0]);
                    }
                }
                const prev = self._nodePosCache;
                if (!prev) { self._nodePosCache = nowPos; return; }

                // 跟随会话锁定（同主方法实现：首次移动→锁定，后续帧直接复用 lockedGids）
                const session = _XZG_NODE_DRAG_SESSION;
                let fullySelectedGids;
                if (session.active && session.lockedGids.size > 0) {
                    // 选中集合变更时兜底解除锁定
                    let selChanged = false;
                    if (session.startSelSnapshot) {
                        if (session.startSelSnapshot.size !== selIdSet.size) selChanged = true;
                        else for (const v of session.startSelSnapshot) { if (!selIdSet.has(v)) { selChanged = true; break; } }
                    }
                    if (selChanged) {
                        session.active = false; session.lockedGids.clear();
                        session.startSelSnapshot = null; session.startTs = 0; session.lastMovedTs = 0;
                    } else {
                        fullySelectedGids = [...session.lockedGids].filter(gid => self.groups[gid]?.bounds);
                    }
                }
                if (!fullySelectedGids) {
                    fullySelectedGids = [];
                    for (const [gid, g] of Object.entries(self.groups)) {
                        if (!g.bounds) continue;
                        const allNodeIds = self._collectAllNodeIdsInGroup(gid);
                        if (allNodeIds.length <= 1) continue;
                        const baseSel = session.startSelSnapshot || selIdSet;
                        if (allNodeIds.every(id => baseSel.has(String(id)))) fullySelectedGids.push(gid);
                    }
                }
                if (fullySelectedGids.length === 0) { self._nodePosCache = nowPos; return; }

                const movedGids = new Set();
                let anyChanged = false;
                const nowTs = Date.now();
                for (const gid of fullySelectedGids) {
                    const g = self.groups[gid];
                    if (movedGids.has(gid) || !g?.bounds) continue;
                    const allNodeIds = self._collectAllNodeIdsInGroup(gid);
                    let sumDx = 0, sumDy = 0, count = 0;
                    for (const id of allNodeIds) {
                        const idStr = String(id);
                        const now = nowPos.get(idStr);
                        const old = prev.get(idStr);
                        if (now && old) { sumDx += now[0] - old[0]; sumDy += now[1] - old[1]; count++; }
                    }
                    if (count > 0) {
                        const dx = sumDx / count, dy = sumDy / count;
                        if (Math.abs(dx) > 0.0001 || Math.abs(dy) > 0.0001) {
                            g.bounds.x += dx; g.bounds.y += dy; anyChanged = true;
                            if (!session.active) { session.active = true; session.startTs = nowTs; session.startSelSnapshot = new Set(selIdSet); }
                            if (!session.lockedGids.has(gid)) session.lockedGids.add(gid);
                            session.lastMovedTs = nowTs;
                        }
                    }
                    movedGids.add(gid);
                }
                if (session.active && session.lastMovedTs > 0 && nowTs - session.lastMovedTs > 600) {
                    session.active = false; session.lockedGids.clear();
                    session.startSelSnapshot = null; session.startTs = 0; session.lastMovedTs = 0;
                }
                self._nodePosCache = anyChanged ? null : nowPos;
            };
        }
        // 3) 把 updatePositions 包一层：在开头调用新同步方法（确保每帧被调用）
        if (!self._updatePositionsPatched) {
            const origUpdatePositions = self.updatePositions.bind(self);
            self.updatePositions = function() {
                self._syncSelectedGroupsFollowNodes();
                return origUpdatePositions.apply(self, arguments);
            };
            self._updatePositionsPatched = true;
        }
    },

    /* ── 鼠标中键事件转发：设置 pointer-events: none 后向画布派发事件 ── */
    _dispatchMiddleDown(clientX, clientY) {
        const targets = [];
        // 1) elementFromPoint 找到的实际下方元素（跳过已设 pointer-events: none 的编组元素）
        const under = document.elementFromPoint(clientX, clientY);
        if (under) targets.push(under);
        // 2) app.canvas.canvas（画布 DOM 元素）
        const cvs = app?.canvas?.canvas;
        if (cvs && !targets.includes(cvs)) targets.push(cvs);
        // 3) app.canvas 的 container/父元素
        const container = app?.canvas?.graphcanvas?.parentElement || app?.canvas?.canvas?.parentElement;
        if (container && !targets.includes(container)) targets.push(container);

        const opts = { clientX, clientY, button: 1, buttons: 4, bubbles: true, cancelable: true };
        for (const t of targets) {
            t.dispatchEvent(new MouseEvent('mousedown', opts));
            t.dispatchEvent(new PointerEvent('pointerdown', {
                ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true
            }));
        }
    },

    /* ── 注入样式 ── */
    injectStyles() {
        if (document.getElementById('xzg-group-styles')) return;
        const style = document.createElement('style');
        style.id = 'xzg-group-styles';
        style.textContent = `
@keyframes xzgPanelFadeIn { from { opacity:0; transform:translateY(-8px) scale(0.97); } to { opacity:1; transform:translateY(0) scale(1); } }
.xzg-group-toggle-switch {
    position: relative;
    width: 52px;
    height: 20px;
    border: none;
    border-radius: 10px;
    background: #555;
    cursor: pointer;
    padding: 0;
    transition: background 0.2s;
    flex-shrink: 0;
}
.xzg-group-toggle-switch[data-checked="true"] {
    background: #353535;
}
.xzg-group-toggle-switch .xzg-group-toggle-slider {
    position: absolute;
    top: 3px;
    left: 3px;
    width: 14px;
    height: 14px;
    background: #fff;
    border-radius: 50%;
    transition: left 0.2s;
    pointer-events: none;
}
.xzg-group-toggle-switch[data-checked="true"] .xzg-group-toggle-slider {
    left: 35px;
}
.xzg-group-toggle-switch .xzg-group-toggle-label {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    font-size: 11px;
    color: #fff;
    pointer-events: none;
    font-weight: bold;
    user-select: none;
}
.xzg-group-toggle-switch[data-checked="false"] .xzg-group-toggle-label {
    right: 8px;
}
.xzg-group-toggle-switch[data-checked="true"] .xzg-group-toggle-label {
    left: 8px;
}
`;
        document.head.appendChild(style);
    },

    /* ── 覆盖层 ── */
    createOverlay() {
        const o = document.createElement('div');
        o.id = 'xzg-group-overlay';
        const fadeDur = this.fadeOutDuration / 1000;
        o.style.cssText = `position:fixed;pointer-events:none;z-index:0;overflow:visible;transition:opacity ${fadeDur}s ease;clip-path:inset(0 0 0 0);`;
        this.overlay = o;
    },

    _updateOverlayTransition(type) {
        if (!this.overlay) return;
        const fadeDur = type === 'in' ? this.fadeInDuration : this.fadeOutDuration;
        this.overlay.style.transition = `opacity ${fadeDur / 1000}s ease`;
    },

    syncOverlayPosition() {
        const c = app?.canvas?.canvas;
        if (!c?.parentElement || !this.overlay) return;
        // Keep group controls above the canvas pixels and below floating tools.
        if (this.overlay.parentElement !== c.parentElement) {
            c.insertAdjacentElement('afterend', this.overlay);
        }
        const r = c.getBoundingClientRect();
        this.overlay.style.left = r.left + 'px';
        this.overlay.style.top = r.top + 'px';
        this.overlay.style.width = r.width + 'px';
        this.overlay.style.height = r.height + 'px';
        this._clipOverlayToNodes(r.width, r.height);
    },

    // DOM 标题、边框和按钮共用裁剪路径，节点范围内的鼠标事件也穿透到画布。
    _clipOverlayToNodes(width, height) {
        const ds = app.canvas?.ds;
        const boxes = [];
        if (ds && Object.keys(this.groupEls).length) {
            const [ox, oy] = ds.offset;
            const scale = ds.scale;
            for (const node of this._groupGraph()?._nodes || []) {
                let bounds = node.boundingRect;
                if (!bounds && node.pos && node.size) {
                    const title = globalThis.LiteGraph?.NODE_TITLE_HEIGHT || 30;
                    const collapsed = node.flags?.collapsed;
                    bounds = [node.pos[0], node.pos[1] - title,
                        collapsed ? node._collapsed_width || node.size[0] : node.size[0],
                        title + (collapsed ? 0 : node.size[1])];
                }
                if (!bounds) continue;
                const [x, y, w, h] = bounds;
                const left = Math.floor((x + ox - 5) * scale);
                const top = Math.floor((y + oy) * scale);
                const right = Math.ceil((x + ox + w + 5) * scale);
                const bottom = Math.ceil((y + oy + h) * scale);
                if (w > 0 && h > 0 && right > 0 && bottom > 0 && left < width && top < height)
                    boxes.push([Math.max(0, left), Math.max(0, top), Math.min(width, right), Math.min(height, bottom)]);
            }
        }
        const key = [width, height, ...boxes].join(',');
        if (this._clipKey === key && this._clipLayer === this.overlay) return;
        this._clipKey = key;
        this._clipLayer = this.overlay;
        if (!boxes.length) {
            this.overlay.style.clipPath = 'inset(0)';
            return;
        }
        // 合并相交节点，防止 evenodd 在重叠处把标题栏重新露出来。
        const holes = [];
        for (const box of boxes) {
            let pieces = [box];
            for (const [l, t, r, b] of holes) {
                if (box[2] <= l || box[0] >= r || box[3] <= t || box[1] >= b) continue;
                const next = [];
                for (const part of pieces) {
                    const [x, y, u, v] = part;
                    if (u <= l || x >= r || v <= t || y >= b) { next.push(part); continue; }
                    if (x < l) next.push([x, y, l, v]);
                    if (u > r) next.push([r, y, u, v]);
                    if (y < t) next.push([Math.max(x,l), y, Math.min(u,r), t]);
                    if (v > b) next.push([Math.max(x,l), b, Math.min(u,r), v]);
                }
                pieces = next;
                if (!pieces.length) break;
            }
            holes.push(...pieces);
        }
        const path = holes.map(([l,t,r,b]) => `M${l} ${t}H${r}V${b}H${l}Z`).join('');
        this.overlay.style.clipPath = `path(evenodd, "M0 0H${width}V${height}H0Z${path}")`;
    },

    _lastMouseX: 0,
    _lastMouseY: 0,

    _setupMouseTracker() {
        const self = this;
        document.addEventListener('mousemove', e => {
            self._lastMouseX = e.clientX;
            self._lastMouseY = e.clientY;
            self._updateRunButtonHover();
        }, true);
        const clearMouse = () => {
            self._lastMouseX = self._lastMouseY = -Infinity;
            self._updateRunButtonHover();
        };
        document.documentElement.addEventListener('mouseleave', clearMouse);
        window.addEventListener('blur', clearMouse);
    },

    _updateRunButtonHover() {
        const canvas = app?.canvas?.canvas;
        if (!canvas) return;
        const cr = canvas.getBoundingClientRect();
        const x = this._lastMouseX, y = this._lastMouseY;
        const onCanvas = x >= cr.left && x <= cr.right && y >= cr.top && y <= cr.bottom;
        for (const el of Object.values(this.groupEls)) {
            const btn = this._ensureRefs(el).runBtn;
            if (!btn) continue;
            const gid = el.dataset.groupId;
            const g = gid ? this.groups?.[gid] : null;
            const btnEnabled = g?.runButtonEnabled;
            const r = el.getBoundingClientRect();
            const hovered = btnEnabled && !g?.bypassed && onCanvas && r.width > 0 && r.height > 0 &&
                x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
            btn.style.visibility = hovered ? 'visible' : 'hidden';
            btn.style.opacity = hovered ? '0.5' : '0';
            btn.style.transform = hovered ? 'scale(1)' : 'scale(0.75)';
        }
    },

    getGroupAtMouse() {
        const cx = this._lastMouseX, cy = this._lastMouseY;
        const sortedGids = Object.keys(this.groups).sort((a, b) => {
            const ga = this.groups[a]?.bounds, gb = this.groups[b]?.bounds;
            if (!ga || !gb) return 0;
            return (ga.w * ga.h) - (gb.w * gb.h);
        });
        for (const gid of sortedGids) {
            const el = this.groupEls[gid];
            if (!el) continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0) continue;
            if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) {
                return gid;
            }
        }
        return null;
    },

    _collectChildGroupIds(gid) {
        const result = new Set([gid]);
        const group = this.groups[gid];
        if (!group?.bounds) return result;
        const bounds = group.bounds;
        for (const [otherGid, otherGroup] of Object.entries(this.groups)) {
            if (otherGid === gid) continue;
            const ob = otherGroup.bounds;
            if (!ob) continue;
            if (ob.x >= bounds.x && ob.x + ob.w <= bounds.x + bounds.w &&
                ob.y >= bounds.y && ob.y + ob.h <= bounds.y + bounds.h) {
                result.add(otherGid);
            }
        }
        return result;
    },

    getGroupNodes(gid) {
        const g = this.groups[gid];
        if (!g?.bounds) return [];
        const bounds = g.bounds;
        const graph = this._groupGraph();
        if (!graph?._nodes) return [];
        const nodes = [];
        for (const n of graph._nodes) {
            const center = this._getNodeCenter(n);
            if (!center) continue;
            if (center.x >= bounds.x && center.x <= bounds.x + bounds.w &&
                center.y >= bounds.y && center.y <= bounds.y + bounds.h) {
                nodes.push(n);
            }
        }
        return nodes;
    },

    getOutputNodes(nodes) {
        if (!nodes || !nodes.length) return [];
        return nodes.filter((n) => {
            return n.mode != LiteGraph.NEVER && n.constructor?.nodeData?.output_node;
        });
    },

    _recursiveAddQueueNodes(nodeId, oldOutput, newOutput) {
        let currentId = String(nodeId);
        let currentNode = oldOutput[currentId];
        if (newOutput[currentId] == null && currentNode) {
            newOutput[currentId] = currentNode;
            for (const inputValue of Object.values(currentNode.inputs || [])) {
                if (Array.isArray(inputValue)) {
                    this._recursiveAddQueueNodes(inputValue[0], oldOutput, newOutput);
                }
            }
        }
        return newOutput;
    },

    async queueGroupOutputNodes(gid) {
        const ids = this.getGroupOutputExecutionIds(gid);
        if (!ids.length) return false;
        try { return (await app.queuePrompt(0, 1, ids)) !== false; }
        catch (e) { console.error('[小珠光编组] 执行编组内节点失败:', e); return false; }
    },

    /* ── 云持久化（编组设置 + 标题配置） ── */
    _collectGroupState() {
        const get = (k, d) => { try { const r = localStorage.getItem(k); return r !== null ? r : d; } catch(e) { return d; } };
        let pos = null, width = null;
        try { pos = JSON.parse(localStorage.getItem('xzg_toggle_panel_pos') || 'null'); } catch(e) {}
        try { width = parseInt(localStorage.getItem('xzg_toggle_panel_width'), 10) || null; } catch(e) {}
        return {
            shortcut: get('xzg_shortcut', 'g'),
            toggleShortcut: this.getToggleShortcut(),
            moveHide: get('xzg_group_move_hide', 'false'),
            panelPos: pos,
            panelWidth: width
        };
    },

    _queueCloudSave() {
        if (this._groupCloudTimer) clearTimeout(this._groupCloudTimer);
        const self = this;
        this._groupCloudTimer = setTimeout(() => {
            this._groupCloudTimer = null;
            cloudSave(XZG_GROUP_STATE_KEY, self._collectGroupState()).catch(() => {});
        }, 500);
    },

    _persistGroupLocal(s) {
        const set = (k, v) => { try { localStorage.setItem(k, v); } catch(e) {} };
        if (typeof s.shortcut === 'string') set('xzg_shortcut', s.shortcut);
        if (s.toggleShortcut && typeof s.toggleShortcut === 'object' && s.toggleShortcut.key) set('xzg_toggle_shortcut', JSON.stringify(s.toggleShortcut));
        if (s.moveHide === 'true' || s.moveHide === 'false') set('xzg_group_move_hide', s.moveHide);
        if (s.panelPos && typeof s.panelPos === 'object') set('xzg_toggle_panel_pos', JSON.stringify(s.panelPos));
        if (typeof s.panelWidth === 'number') set('xzg_toggle_panel_width', String(s.panelWidth));
    },

    async _cloudRestore() {
        if (this._groupCloudStarted) return;
        this._groupCloudStarted = true;
        try {
            const s = await cloudLoad(XZG_GROUP_STATE_KEY, { fallbackValue: null });
            if (!s || typeof s !== 'object') return;
            this._persistGroupLocal(s);
            // 重读内存态，本次会话立即生效
            this.shortcutKey = localStorage.getItem('xzg_shortcut') || 'g';
            this.toggleShortcut = this.getToggleShortcut();
            this.canvasMoveHideActive = localStorage.getItem('xzg_group_move_hide') === 'true';
        } catch (e) {
            console.warn('[小珠光编组] 从云同步设置失败:', e);
        }
    },

    /* ── 快捷键 ── */
    setupKeyboardShortcut() {
        const self = this;
        this._setupMouseTracker();

        document.addEventListener('keydown', function h(e) {
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable) return;

            // Ctrl+? 新建编组（弹出官方/小珠光选项，避免吞掉官方编组）
            const k = self.shortcutKey || 'g';
            if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === k.toLowerCase()) {
                e.preventDefault();
                e.stopPropagation(); e.stopImmediatePropagation();
                self.showGroupTypeMenu(e);
                return;
            }

            // 编组开关面板快捷键（可自定义，默认 B）
            const ts = self.toggleShortcut || { key: 'b', ctrl: false, alt: false, shift: false, meta: false };
            if (e.key.toLowerCase() === ts.key.toLowerCase() &&
                !!e.ctrlKey === !!ts.ctrl && !!e.altKey === !!ts.alt &&
                !!e.shiftKey === !!ts.shift && !!e.metaKey === !!ts.meta) {
                e.preventDefault();
                e.stopPropagation(); e.stopImmediatePropagation();
                self.showTogglePanel();
                return;
            }
        }, true);
    },

    /* ── 右键菜单 ── */
    setupCanvasMenu() {
        if (window._xzg_group_menu_extended) return;
        window._xzg_group_menu_extended = true;
        const self = this;
        try {
            const LG = window.LiteGraph || (app.canvas?.constructor);
            if (!LG?.LGraphCanvas?.prototype?.getCanvasMenuOptions) return;
            const orig = LG.LGraphCanvas.prototype.getCanvasMenuOptions;
            LG.LGraphCanvas.prototype.getCanvasMenuOptions = function() {
                const opts = orig.apply(this, arguments);
                if (!opts?.length) return opts;
                const selectedNodes = Object.values(this.selected_nodes || {}).filter(
                    node => node?.pos && typeof node.pos[0] === 'number'
                );
                if (selectedNodes.length >= 2) {
                    opts.splice(0, 0, {
                        content: '📦 ' + xzgT('小珠光编组','Xiaozhuguang Group') + ' (' + xzgT('快捷键','Shortcut') + 'Ctrl+' + (self.shortcutKey || 'g').toUpperCase() + ')',
                        color: '#FFD700',
                        callback: () => self.createGroupFromSelection()
                    });
                }
                if (Object.keys(self.groups).length > 0) {
                    // 编组开关面板快捷键文本（动态读取自定义值）
                    const ts = self.toggleShortcut || { key: 'b', ctrl: false, alt: false, shift: false, meta: false };
                    const tsParts = [];
                    if (ts.ctrl) tsParts.push('Ctrl');
                    if (ts.alt) tsParts.push('Alt');
                    if (ts.shift) tsParts.push('Shift');
                    if (ts.meta) tsParts.push('Meta');
                    tsParts.push(ts.key.toUpperCase());
                    opts.splice(1, 0, {
                        content: '🔧 ' + xzgT('编组开关面板','Group Toggle Panel') + ' (' + xzgT('快捷键','Shortcut') + ' ' + tsParts.join('+') + ')',
                        color: '#FFD700',
                        callback: () => self.showTogglePanel()
                    });
                }
                return opts;
            };
        } catch (e) {}
    },

    /* ── Ctrl+单击框体=绕过 ── */
    setupBodyBypass() {
        const self = this;
        document.addEventListener('mousedown', e => {
            if (!e.ctrlKey || e.button !== 0) return;
            if (e.target.closest?.('.xzg-fit-btn')) return;
            const cx = e.clientX, cy = e.clientY;
            // 按面积从小到大排序，确保小框优先检测（大框内的小框先被识别）
            const sortedGids = Object.keys(this.groups).sort((a, b) => {
                const ga = this.groups[a]?.bounds, gb = this.groups[b]?.bounds;
                if (!ga || !gb) return 0;
                return (ga.w * ga.h) - (gb.w * gb.h);
            });
            for (const gid of sortedGids) {
                const el = this.groupEls[gid];
                if (!el) continue;
                const r = el.getBoundingClientRect();
                if (r.width === 0) continue;
                if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) {
                    e.preventDefault(); e.stopPropagation();
                    e.stopImmediatePropagation();
                    this.toggleBypassUnified(gid);
                    return;
                }
            }
        }, true);
    },

    /* ── 同步循环 ── */
    startSyncLoop() {
        const self = this;
        const loop = () => {
            self._switchGraph();
            if (self._graphLoading || app.configuringGraph) { self._raf = requestAnimationFrame(loop); return; }
            self.syncOverlayPosition();
            self._updateRunButtonHover();
            // 有未恢复的编组数据且 graph 有节点时立即恢复（不依赖 canvas）
            if (self._needRestore && self._pendingGroups && XZGGroup._groupGraph()?._nodes?.length) {
                self.restoreGroups();
            }
            const canvas = app.canvas;
            const ds = canvas?.ds;
            const last = self._positionView;
            const viewChanged = ds && (!last || last.ds !== ds || last.scale !== ds.scale ||
                last.x !== ds.offset[0] || last.y !== ds.offset[1]) && Object.keys(self.groupEls).length > 0;
            if (canvas?._xzgBgDrawHooked && (self._positionsPending || viewChanged || self._canvasMoving || self._groupFadeActive)) {
                canvas.setDirty?.(true, true);
            } else if (self._positionsPending || viewChanged || self._hasActiveEffect()) {
                self.updatePositions();
            }
            self._raf = requestAnimationFrame(loop);
        };
        this._raf = requestAnimationFrame(loop);
        this._syncLoopStarted = true;

        // 立即响应画布缩放/平移，消除渲染延迟
        this._setupImmediateSync();
    },

    /** 是否有编组开启了边框动画特效（彩虹/脉冲/流光/流光呼吸/发光，未被绕过） */
    _hasActiveEffect() {
        for (const g of Object.values(this.groups)) {
            if (g && !g.bypassed && g.effect && g.effect !== 'none') return true;
        }
        return false;
    },

    /* ── 立即同步：消除画布缩放时编组框的渲染延迟 ── */
    _setupImmediateSync() {
        if (this._immediateSyncReady) return;
        this._immediateSyncReady = true;
        const self = this;

        // 缩放/平移/拖拽时不再直接写 DOM 尺寸（避免编组框“提前缩/滞后”），
        // 仅请求重绘：由 canvas 绘制帧内（onDrawBackground）的 updatePositions
        // 与节点在同一帧、同一 scale 更新，达到真正同步
        const syncNow = () => {
            const c = app?.canvas; if (c) c.setDirty?.(true, true);
            // 缩放/平移事件触发瞬间立即置交互标志：updatePositions 据此跳过特效重样式，
            // 不等 rAF 那一轮（修复刷新后第一次缩放前几帧特效首次光栅化导致的严重卡顿）
            self._userZooming = true;
            if (self._userZoomTimer) clearTimeout(self._userZoomTimer);
            self._userZoomTimer = setTimeout(() => { self._userZooming = false; }, 250);
        };

        const tryHook = () => {
            const canvas = app?.canvas;
            const ds = canvas?.ds;
            if (!ds) { setTimeout(tryHook, 100); return; }

            // Hook changeScale：缩放时立即更新位置
            const origCS = ds.changeScale;
            ds.changeScale = function() {
                origCS.apply(this, arguments);
                syncNow();
            };

            // Hook changeOffset：平移时立即更新位置
            const origCO = ds.changeOffset;
            ds.changeOffset = function() {
                origCO.apply(this, arguments);
                syncNow();
            };

            // Hook processMouseMove：画布拖拽平移时同步更新
            // LiteGraph 在 processMouseMove 中直接修改 ds.offset，不走 changeOffset
            if (canvas && typeof canvas.processMouseMove === 'function') {
                const origPMM = canvas.processMouseMove;
                canvas.processMouseMove = function() {
                    const r = origPMM.apply(this, arguments);
                    if (this.dragging_canvas) syncNow();
                    return r;
                };
            }

            // 监听 canvas 上的 wheel 事件（缩放）
            const cv = canvas?.canvas;
            if (cv) {
                cv.addEventListener('wheel', () => syncNow(), { passive: true });
            }

            console.log('[小珠光编组] 即时同步钩子已安装');
        };
        tryHook();
    },

    /** 缓存每个编组框的DOM子元素引用，避免每帧 querySelector */
    _ensureRefs(el) {
        if (!el._xzgRefs) {
            el._xzgRefs = {
                title: el.querySelector('.xzg-group-title-text'),
                delBtn: el.querySelector('.xzg-delete-btn'),
                lockBtn: el.querySelector('.xzg-lock-btn'),
                fitBtn: el.querySelector('.xzg-fit-btn'),
                runBtn: el.querySelector('.xzg-run-group-btn'),
                rpath: el.querySelector('.xzg-resize-handle svg path'),
                leftFifth: el.querySelector('.xzg-left-fifth'),
                leftFifthIcon: el.querySelector('.xzg-left-fifth-icon'),
                rightFifth: el.querySelector('.xzg-right-fifth'),
                rightFifthIcon: el.querySelector('.xzg-right-fifth-icon')
            };
        }
        return el._xzgRefs;
    },

    updatePositions() {
        this._switchGraph();
        // 功能1：编组内所有节点被选中并拖动 → bounds 跟随节点平移（增量更新）
        // 放在所有编组 bounds 计算之前，先让编组位移更新
        this._syncSelectedGroupsFollowNodes();

        const c = app?.canvas;
        if (!c?.ds) return;
        const scale = c.ds.scale || 1;
        const ox = c.ds.offset[0] || 0;
        const oy = c.ds.offset[1] || 0;
        const view = { ds: c.ds, scale: c.ds.scale, x: c.ds.offset[0], y: c.ds.offset[1] };
        const canvasRect = c.canvas.getBoundingClientRect();
        const mouseX = this._lastMouseX - canvasRect.left;
        const mouseY = this._lastMouseY - canvasRect.top;
        const mouseOnCanvas = mouseX >= 0 && mouseX <= canvasRect.width &&
            mouseY >= 0 && mouseY <= canvasRect.height;

        if (Object.keys(this.groups).length === 0) {
            const graph = XZGGroup._groupGraph();
            if (graph?._nodes?.length) {
                let hasGroupData = false;
                for (const n of graph._nodes) {
                    const gid = n._xzgGroupId || n._xzgGroupData?.id || n._xzgGroup?.id || n.properties?._xzgGroup?.id;
                    if (gid && this._canRestoreNodeGroup(graph, gid)) {
                        hasGroupData = true;
                        break;
                    }
                }
                if (hasGroupData) {
                    console.log('[小珠光编组] 检测到编组数据丢失，自动恢复');
                    this._needRestore = true;
                    this.restoreGroups();
                }
            }
        }

        for (const [gid, g] of Object.entries(this.groups)) {
            const el = this.groupEls[gid];
            if (!el) continue;
            const b = g.bounds;
            if (!b) { el.style.display = 'none'; continue; }
            el.style.display = 'block';
            // 标题文字/栏高度跟随画布缩放（无标题时保留最小操作区域）
            // 超出基准高度部分编组框整体向外（向上）扩展，避免向内遮挡节点
            const fs = (g.fontSize || 20) * scale;
            const showTitle = (g.title || '').trim() !== '';
            const baseHeaderHeight = 18 * scale;
            const headerHeight = Math.max(baseHeaderHeight, fs + 4 * scale);
            const extraTop = headerHeight - baseHeaderHeight;

            // 编组框整体上移并增高，使 CSS 边框也跟随扩展
            // 注意：canvas 坐标转屏幕坐标为 screenX = canvasRect.left + (canvasX + ds.offset[0]) * ds.scale
            // ds.offset 的单位是画布逻辑坐标（与 node.pos 一致），不是屏幕像素
            // 相对于 overlay（位于 canvasRect）的 CSS 位置为 (b.x + ox) * scale
            el.style.left = ((b.x + ox) * scale) + 'px';
            el.style.top = ((b.y + oy) * scale - extraTop) + 'px';
            el.style.width = (b.w * scale) + 'px';
            el.style.height = (b.h * scale + extraTop) + 'px';

            const runBtn = this._ensureRefs(el).runBtn;
            if (runBtn) {
                const left = (b.x + ox) * scale;
                const top = (b.y + oy) * scale - extraTop;
                const hovered = g.runButtonEnabled && !g.bypassed && mouseOnCanvas && mouseX >= left && mouseX <= left + b.w * scale &&
                    mouseY >= top && mouseY <= top + b.h * scale + extraTop;
                runBtn.style.visibility = hovered ? 'visible' : 'hidden';
                runBtn.style.opacity = hovered ? '0.5' : '0';
                runBtn.style.transform = hovered ? 'scale(1)' : 'scale(0.75)';
                runBtn.style.top = headerHeight + 'px';
                runBtn.style.right = (8 * scale) + 'px';
                runBtn.style.width = runBtn.style.height = (104 * scale) + 'px';
                runBtn.style.padding = '0';
                runBtn.style.boxSizing = 'border-box';
                // 命中区域为 104*scale（视觉圆环的 2 倍），视觉圆环保持 52*scale 并留在标题栏下方 6*scale 处
                const runVis = runBtn.querySelector('.xzg-run-group-btn-visual');
                if (runVis) {
                    runVis.style.width = runVis.style.height = (52 * scale) + 'px';
                    runVis.style.marginTop = (6 * scale) + 'px';
                }
            }

            const header = el.querySelector('.xzg-group-header');
            if (header) {
                const padV = 2 * scale;
                header.style.height = headerHeight + 'px';
                header.style.paddingLeft = (6 * scale) + 'px';
                header.style.paddingRight = (6 * scale) + 'px';
                header.style.paddingTop = padV + 'px';
                header.style.paddingBottom = padV + 'px';
                // 标题栏背景：一键隐藏标题栏时透明（透出 canvas 整体背景），否则用 headerBgColor（含标题为空场景）
                header.style.background = g.headerHidden ? 'transparent' : (g.headerBgColor || 'rgba(0,0,0,0.4)');
            }
            const span = el.querySelector('.xzg-group-title-text');
            if (span) {
                span.style.fontSize = fs + 'px';
                span.style.color = g.titleColor || '#FFD700';
                span.style.display = (showTitle && !g.headerHidden) ? '' : 'none';
            }
            const delBtn = el.querySelector('.xzg-delete-btn');
            if (delBtn) {
                delBtn.style.fontSize = (18 * scale) + 'px';
                delBtn.style.marginLeft = (4 * scale) + 'px';
            }
            const lockBtn = el.querySelector('.xzg-lock-btn');
            if (lockBtn) {
                const lockSvg = lockBtn.querySelector('svg');
                if (lockSvg) {
                    const sz = Math.round(headerHeight * 0.55);
                    lockSvg.style.width = sz + 'px';
                    lockSvg.style.height = sz + 'px';
                }
                lockBtn.style.marginLeft = (4 * scale) + 'px';
            }
            const fitBtn = this._ensureRefs(el).fitBtn;
            if (fitBtn) fitBtn.style.fontSize = (headerHeight * 0.55) + 'px';
            ['xzg-left-fifth-icon', 'xzg-right-fifth-icon'].forEach(cls => {
                const icon = el.querySelector('.' + cls);
                if (icon) { icon.style.fontSize = (12 * scale) + 'px'; icon.style.display = g.headerHidden ? 'none' : ''; }
            });
            const lfEl = el.querySelector('.xzg-left-fifth');
            const rfEl = el.querySelector('.xzg-right-fifth');
            if (lfEl) { lfEl.style.borderRight = g.headerHidden ? '1px solid transparent' : ''; lfEl.style.background = g.headerHidden ? 'transparent' : 'rgba(255,255,255,0.04)'; }
            if (rfEl) { rfEl.style.borderLeft = g.headerHidden ? '1px solid transparent' : ''; rfEl.style.background = g.headerHidden ? 'transparent' : 'rgba(255,255,255,0.04)'; }
            ['xzg-border-left', 'xzg-border-right'].forEach(cls => {
                const be = el.querySelector('.' + cls);
                if (be) be.style.top = headerHeight + 'px';
            });

            // 自动收纳/释放节点（降低频率：每10帧检测一次）
            if (!el._xzgSyncFrame || el._xzgSyncFrame <= 0) {
                this.syncNodeMembership(g, b);
                el._xzgSyncFrame = 10;
            }
            el._xzgSyncFrame--;

            // 每帧同步样式 + 动画效果
            this.updateGroupStyle(gid);
            if (g.bypassed) continue;

            // 画布正在缩放/平移时：真正卸掉重光栅化属性（辉光 boxShadow / 渐变 borderImage），
            // 让编组框退化成轻量可缓存的合成层——位置 left/top 变化只做合成平移、即时上屏，
            // 不再每帧整块重新光栅化（这才是开特效后边框滞后于节点的根因）。
            // 停止移动 250ms 后由 rAF 恢复完整特效。
            if (this._canvasMoving || this._userZooming) {
                el.style.boxShadow = 'none';
                el.style.borderImage = 'none';
                continue;
            }

            const e = g.effect;
            if (!e || e === 'none') {
                el.style.boxShadow = 'none';
                el.style.borderImage = 'none';
                el.style.background = 'transparent';
                continue;
            }

            const refs = this._ensureRefs(el);
            const spd = (g.effectSpeed || 3) * 5 / 9;
            const bw = (g.borderWidth || 2) * scale;
            const bo = g.borderOpacity ?? 1;

            // 非marquee效果重置文字样式
            if (e !== 'marquee' && e !== 'marqueebreathe') {
                el.style.overflow = '';
                el.style.background = 'transparent';
                if (refs.title) {
                    refs.title.style.background = '';
                    refs.title.style.webkitBackgroundClip = '';
                    refs.title.style.webkitTextFillColor = '';
                    refs.title.style.backgroundClip = '';
                }
            }

            // 给效果帧更新左/右箭头和竖线颜色的辅助函数
            const updateIndicators = (hue, sat, lit, op) => {
                if (refs.leftFifth) refs.leftFifth.style.borderRightColor = `hsla(${hue},${sat}%,${lit}%,${op*0.3})`;
                if (refs.leftFifthIcon) refs.leftFifthIcon.style.color = `hsla(${hue},${sat}%,${lit}%,${op*0.55})`;
                if (refs.rightFifth) refs.rightFifth.style.borderLeftColor = `hsla(${hue},${sat}%,${lit}%,${op*0.3})`;
                if (refs.rightFifthIcon) refs.rightFifthIcon.style.color = `hsla(${hue},${sat}%,${lit}%,${op*0.55})`;
            };

            switch (e) {
            case 'rainbow': {
                const t = (Date.now() / 4500) * spd;
                const h = (t * 360) % 360;
                el.style.borderImage = 'none';
                el.style.border = `${bw}px solid hsla(${h},80%,55%,${bo})`;
                el.style.boxShadow = 'none';
                if (refs.delBtn) refs.delBtn.style.color = `hsla(${h},80%,55%,${Math.min(bo + 0.1, 1)})`;
                if (refs.rpath) refs.rpath.setAttribute('stroke', `hsla(${h},80%,55%,${bo})`);
                if (refs.title) refs.title.style.color = `hsla(${h},80%,55%,0.85)`;
                updateIndicators(h, 80, 55, bo);
                break;
            }
            case 'pulse': {
                const t = (Date.now() / 2000) * spd;
                const a = Math.abs(Math.sin(t));
                const h = g.colorHue ?? 48;
                el.style.borderImage = 'none';
                el.style.border = `${bw}px solid hsla(${h},${g.colorSat||100}%,${g.colorLit||55}%,${a.toFixed(2)})`;
                el.style.boxShadow = 'none';
                if (refs.delBtn) refs.delBtn.style.color = `hsla(${h},${g.colorSat||100}%,${g.colorLit||55}%,${a.toFixed(2)})`;
                if (refs.rpath) refs.rpath.setAttribute('stroke', `hsla(${h},${g.colorSat||100}%,${g.colorLit||55}%,${(0.3+a*0.7).toFixed(2)})`);
                if (refs.title) refs.title.style.color = `hsla(${h},${g.colorSat||100}%,${g.colorLit||55}%,${a.toFixed(2)})`;
                updateIndicators(h, g.colorSat||100, g.colorLit||55, a);
                break;
            }
            case 'marquee': {
                const t = (Date.now() / 2500) * spd;
                const angle = (t * 360) % 360;
                const h0 = (t * 360) % 360;
                el.style.border = `${Math.max(1, bw)}px solid transparent`;
                el.style.borderRadius = '8px';
                el.style.overflow = 'hidden';
                el.style.borderImage = `conic-gradient(from ${angle}deg, hsl(0,100%,65%), hsl(30,100%,65%), hsl(60,100%,65%), hsl(90,100%,65%), hsl(120,100%,65%), hsl(150,100%,65%), hsl(180,100%,65%), hsl(210,100%,65%), hsl(240,100%,65%), hsl(270,100%,65%), hsl(300,100%,65%), hsl(330,100%,65%), hsl(360,100%,65%)) 1`;
                el.style.boxShadow = 'none';
                if (refs.delBtn) refs.delBtn.style.color = `hsla(${h0},100%,65%,0.6)`;
                if (refs.rpath) refs.rpath.setAttribute('stroke', `hsla(${h0},100%,65%,0.7)`);
                if (refs.title) {
                    refs.title.style.background = `linear-gradient(90deg, hsl(${h0},100%,65%), hsl(${(h0+60)%360},100%,65%), hsl(${(h0+120)%360},100%,65%), hsl(${(h0+180)%360},100%,65%), hsl(${(h0+240)%360},100%,65%), hsl(${(h0+300)%360},100%,65%), hsl(${h0},100%,65%))`;
                    refs.title.style.webkitBackgroundClip = 'text';
                    refs.title.style.webkitTextFillColor = 'transparent';
                    refs.title.style.backgroundClip = 'text';
                    refs.title.style.color = 'transparent';
                }
                updateIndicators(h0, 100, 65, 1);
                break;
            }
            case 'marqueebreathe': {
                const t = (Date.now() / 2500) * spd;
                const wave = Math.abs(Math.sin(t * 2));
                const angle = (t * 360) % 360;
                const h0 = (t * 360) % 360;
                el.style.overflow = 'hidden';
                el.style.border = `${Math.max(1, bw)}px solid transparent`;
                el.style.borderRadius = '8px';
                el.style.borderImage = `conic-gradient(from ${angle}deg, hsl(0,100%,${5+wave*60}%), hsl(30,100%,${5+wave*60}%), hsl(60,100%,${5+wave*60}%), hsl(90,100%,${5+wave*60}%), hsl(120,100%,${5+wave*60}%), hsl(150,100%,${5+wave*60}%), hsl(180,100%,${5+wave*60}%), hsl(210,100%,${5+wave*60}%), hsl(240,100%,${5+wave*60}%), hsl(270,100%,${5+wave*60}%), hsl(300,100%,${5+wave*60}%), hsl(330,100%,${5+wave*60}%), hsl(360,100%,${5+wave*60}%)) 1`;
                el.style.boxShadow = 'none';
                const lv = 5 + wave * 60;
                if (refs.delBtn) refs.delBtn.style.color = `hsla(${h0},100%,${lv}%,0.6)`;
                if (refs.rpath) refs.rpath.setAttribute('stroke', `hsla(${h0},100%,${lv}%,0.7)`);
                if (refs.title) {
                    refs.title.style.background = `linear-gradient(90deg, hsl(${h0},100%,${lv}%), hsl(${(h0+60)%360},100%,${lv}%), hsl(${(h0+120)%360},100%,${lv}%), hsl(${(h0+180)%360},100%,${lv}%), hsl(${(h0+240)%360},100%,${lv}%), hsl(${(h0+300)%360},100%,${lv}%), hsl(${h0},100%,${lv}%))`;
                    refs.title.style.webkitBackgroundClip = 'text';
                    refs.title.style.webkitTextFillColor = 'transparent';
                    refs.title.style.backgroundClip = 'text';
                    refs.title.style.color = 'transparent';
                }
                updateIndicators(h0, 100, lv, 1);
                break;
            }
            case 'glow': {
                const t = (Date.now() / 1250) * spd;
                const a = 0.4 + Math.abs(Math.sin(t)) * 0.6;
                const h = g.colorHue ?? 48;
                const s = g.colorSat ?? 100;
                const l = g.colorLit ?? 55;
                el.style.borderImage = 'none';
                el.style.border = `${bw}px solid hsla(${h},${s}%,${l}%,${bo})`;
                el.style.boxShadow = `0 0 3px hsla(${h},${s}%,${l}%,1), 0 0 12px hsla(${h},${s}%,${l}%,${a.toFixed(2)}), 0 0 35px hsla(${h},${s}%,${l}%,${(a*0.5).toFixed(2)})`;
                if (refs.delBtn) refs.delBtn.style.color = `hsla(${h},${s}%,${l}%,${Math.min(bo + 0.1, 1)})`;
                if (refs.rpath) refs.rpath.setAttribute('stroke', `hsla(${h},${s}%,${l}%,${bo})`);
                if (refs.title) refs.title.style.color = `hsla(${h},${s}%,${l}%,0.85)`;
                updateIndicators(h, s, l, bo);
                break;
            }
            case 'glowbreathe': {
                // 辉光+明暗呼吸：边框/文字/竖杠按 pulse（呼吸）节律明暗，
                // 辉光阴影三层随同一呼吸值强弱变化（内圈保留基础辉光，谷值不完全消失）
                const t = (Date.now() / 2000) * spd;
                const a = Math.abs(Math.sin(t));
                const h = g.colorHue ?? 48;
                const s = g.colorSat ?? 100;
                const l = g.colorLit ?? 55;
                el.style.borderImage = 'none';
                el.style.border = `${bw}px solid hsla(${h},${s}%,${l}%,${a.toFixed(2)})`;
                el.style.boxShadow = `0 0 3px hsla(${h},${s}%,${l}%,${(0.5+a*0.5).toFixed(2)}), 0 0 12px hsla(${h},${s}%,${l}%,${a.toFixed(2)}), 0 0 35px hsla(${h},${s}%,${l}%,${(a*0.5).toFixed(2)})`;
                if (refs.delBtn) refs.delBtn.style.color = `hsla(${h},${s}%,${l}%,${a.toFixed(2)})`;
                if (refs.rpath) refs.rpath.setAttribute('stroke', `hsla(${h},${s}%,${l}%,${(0.3+a*0.7).toFixed(2)})`);
                if (refs.title) refs.title.style.color = `hsla(${h},${s}%,${l}%,${a.toFixed(2)})`;
                updateIndicators(h, s, l, a);
                break;
            }
            default:
                el.style.boxShadow = 'none';
                el.style.borderImage = 'none';
                el.style.background = 'transparent';
            }
        }

        // 编组几何变化时触发画布重绘（canvas 背景层跟随 DOM 框体：拖动框体/调整大小/收纳节点）
        let bgHash = 0;
        for (const g of Object.values(this.groups)) {
            if (!g?.bounds) continue;
            bgHash = (bgHash * 31 + Math.round((g.bounds.x + g.bounds.y) * 10)
                + Math.round((g.bounds.w + g.bounds.h) * 10) * 7
                + (g.fontSize || 20) * 3) | 0;
        }
        if (this._lastBgHash !== bgHash) {
            this._lastBgHash = bgHash;
            XZGGroup._groupGraph()?.setDirtyCanvas?.(true, true);
        }
        this._positionsPending = false;
        this._positionView = view;
    },

    /* ── 画布移动检测：移动时隐藏编组，停止后渐入（按编组独立控制） ── */
    _checkCanvasMovement() {
        if (!this.overlay) return;
        const c = app?.canvas;
        if (!c?.ds) return;
        const scale = c.ds.scale || 1;
        const ox = c.ds.offset[0] || 0;
        const oy = c.ds.offset[1] || 0;

        const moved = this._lastOffsetX !== null && (
            Math.abs(ox - this._lastOffsetX) > 0.5 ||
            Math.abs(oy - this._lastOffsetY) > 0.5 ||
            Math.abs(scale - this._lastScale) > 0.001
        );

        this._lastOffsetX = ox;
        this._lastOffsetY = oy;
        this._lastScale = scale;

        const wasMoving = this._canvasMoving;
        this._canvasMoving = moved && Object.values(this.groups).some(g => g.fadeEnabled);
        if (this._canvasMoving) {
            for (const g of Object.values(this.groups)) delete g._fadeStart;
        } else if (wasMoving) {
            const now = performance.now();
            for (const g of Object.values(this.groups)) {
                if (!g.fadeEnabled) continue;
                g._fadeStart = now;
                g._fadeDur = this._flashGroupActive ? 100 : (g.fadeInDuration ?? 1000);
            }
        }
    },

    /* ── 画布背景绘制：编组背景色画在 LiteGraph 节点下层（不遮挡节点） ── */
    _drawGroupBackgrounds(lgc, ctx) {
        if (!ctx || !lgc?.ds) return;
        const sc = lgc.ds.scale || 1;
        const now = performance.now();
        let anyAnimating = false;
        for (const [gid, g] of Object.entries(this.groups)) {
            if (!g?.bounds) continue;
            let opacity = 1;
            if (g.fadeEnabled && this._canvasMoving) {
                opacity = 0;
            } else if (g.fadeEnabled && g._fadeStart !== undefined) {
                const duration = g._fadeDur;
                const t = duration > 0 ? Math.min(1, (now - g._fadeStart) / duration) : 1;
                opacity = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
                if (t < 1) anyAnimating = true;
                else delete g._fadeStart;
            } else {
                delete g._fadeStart;
            }

            // 边框与背景共用本次画布绘制的透明度，包括没有填充色的编组。
            const el = this.groupEls[gid];
            const borderOpacity = String(opacity);
            if (el && el.style.opacity !== borderOpacity) el.style.opacity = borderOpacity;
            const rgba = g.bgColor;
            if (opacity <= 0 || !rgba) continue;
            const m = rgba.match(/rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*(?:,\s*([\d.]+)\s*)?\)/);
            if (!m || (m[1] !== undefined && !(parseFloat(m[1]) > 0))) continue;
            const b = g.bounds;
            // 标题栏区域不绘制背景：标题栏颜色由 DOM 层的 headerBgColor 独立控制，
            // 避免 canvas 背景透过半透明标题栏混色影响标题栏观感
            // DOM 内容区顶部 = b.y + 18（标题栏基准高度 18，graph 空间，与字号无关）
            // 一键隐藏标题栏：背景从顶部整体绘制（含标题栏区域），标题栏 DOM 背景透明透出，消除分界线
            // 一键隐藏标题栏：背景从顶部整体绘制；大字号时编组框上移 extraTop，背景同步上移覆盖，避免顶部透明带
            let topExtra = 0;
            if (g.headerHidden) {
                const fsH = (g.fontSize || 20) * sc;
                const baseH = 18 * sc;
                const hH = Math.max(baseH, fsH + 4 * sc);
                topExtra = (hH - baseH) / sc;
            }
            const gy = g.headerHidden ? (b.y - topExtra) : (b.y + 18);
            const gh = g.headerHidden ? (b.h + topExtra) : (b.h - 18);
            if (gh <= 0) continue;

            // 圆角换算到 graph 空间，与 DOM 的 8px 屏幕圆角视觉一致
            let r = 8 / sc;
            r = Math.max(0, Math.min(r, b.w / 2, gh / 2));

            ctx.save();
            ctx.globalAlpha = ctx.globalAlpha * opacity * (lgc.editor_alpha ?? 1);
            ctx.fillStyle = rgba;
            ctx.beginPath();
            // 顶部两角紧贴标题栏底边（无圆角），底部两角与 DOM 框体圆角对齐
            if (ctx.roundRect) ctx.roundRect(b.x, gy, b.w, gh, g.headerHidden ? [r, r, r, r] : [0, 0, r, r]);
            else ctx.rect(b.x, gy, b.w, gh);
            ctx.fill();
            ctx.restore();
        }
        this._groupFadeActive = anyAnimating;
    },

    setupCanvasBgDraw(retryCount = 0) {
        const self = this;
        const c = app?.canvas;
        if (!c || !c.ctx) {
            if (retryCount < 60) {
                setTimeout(() => self.setupCanvasBgDraw(retryCount + 1), 100);
            } else {
                console.warn('[小珠光编组] 画布背景绘制钩子安装失败：canvas 超时未就绪');
            }
            return;
        }
        if (c._xzgBgDrawHooked) return;
        c._xzgBgDrawHooked = true;
        // 面包屑返回主图/进入嵌套子图也走 setGraph，立即清掉上一张图的覆盖层。
        c.canvas?.addEventListener('litegraph:set-graph', () => self._switchGraph());
        // 挂载到 onDrawBackground：在背景网格之后、连线与节点之前绘制（节点下层）
        const prevFn = c.onDrawBackground;
        c.onDrawBackground = function(ctx, vis) {
            if (typeof prevFn === 'function') prevFn.call(this, ctx, vis);
            // 在此与 canvas 同帧更新 DOM 框体位置/尺寸：此时 ds.scale 已是最新，
            // 节点将在本次 render 内用同一 scale 绘制，编组框不再“提前缩/滞后”，
            // 与节点、原生编组保持同一帧的缩放同步
            self._checkCanvasMovement();
            self.updatePositions();
            self._drawGroupBackgrounds(this, ctx);
        };
        console.log('[小珠光编组] 画布背景绘制钩子已安装（节点下层）');
    },

    /* ── 清理节点上的冗余编组数据 ── */
    _clearNodeGroupData(n) {
        if (!n) return;
        n._xzgGroupId = null;
        n._xzgGroupData = null;
        delete n._xzgGroup; // 清除 configure 时从数据批量拷贝的残留字段
        if (n.properties) {
            delete n.properties._xzgGroup;
        }
    },

    _idEq(a, b) {
        return a === b || a == b;
    },

    _idInArray(arr, id) {
        return arr.some(x => this._idEq(x, id));
    },

    _idInSet(set, id) {
        for (const v of set) {
            if (this._idEq(v, id)) return true;
        }
        return false;
    },

    /* ── 自动收纳/释放节点 ── */
    syncNodeMembership(group, bounds) {
        const graph = XZGGroup._groupGraph();
        if (!graph?._nodes) return;
        if (!bounds) return;

        const inBounds = new Set();
        const inBoundsNodes = [];

        graph._nodes.forEach(n => {
            const center = this._getNodeCenter(n);
            if (!center) return;
            if (center.x >= bounds.x && center.x <= bounds.x + bounds.w &&
                center.y >= bounds.y && center.y <= bounds.y + bounds.h) {
                inBounds.add(n.id);
                inBoundsNodes.push(n);
                if (!this._idInArray(group.nodeIds, n.id)) {
                    group.nodeIds.push(n.id);
                }
            }
        });

        const prevCount = group.nodeIds.length;
        const newCount = inBounds.size;

        if (prevCount > 0 && newCount === 0) {
            group.nodeIds = [];
            return;
        }

        if (prevCount > 0 && newCount < prevCount * 0.3) {
            return;
        }

        group.nodeIds = group.nodeIds.filter(nid => this._idInSet(inBounds, nid));
    },

    /* ── 计算包围盒 ── */
    calcBounds(nodeIds) {
        const g = XZGGroup._groupGraph();
        if (!g?._nodes) return null;
        let minX = 1/0, minY = 1/0, maxX = -1/0, maxY = -1/0, f = false;
        for (const nid of nodeIds) {
            const n = g._nodes.find(x => x.id === nid || x.id == nid);
            if (!n?.pos) continue;
            const w = n.size?.[0] || 200, h = n.size?.[1] || 100;
            minX = Math.min(minX, n.pos[0]); minY = Math.min(minY, n.pos[1]);
            maxX = Math.max(maxX, n.pos[0] + w); maxY = Math.max(maxY, n.pos[1] + h);
            f = true;
        }
        if (!f) return null;
        const p = 20;
        const topPad = 58;
        return { x: minX - p, y: minY - topPad, w: maxX - minX + p * 2, h: maxY - minY + topPad + p };
    },

    /* ── 创建编组 ── */

    /** 创建 ComfyUI 原生编组（LGraphGroup）包裹选中节点 */
    createNativeGroupFromSelection() {
        const c = app?.canvas;
        if (!c?.selected_nodes) return;
        const sel = Object.values(c.selected_nodes).filter(n => n?.pos && typeof n.pos[0] === 'number');
        if (sel.length < 1) return;

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const n of sel) {
            const x = n.pos[0], y = n.pos[1];
            const w = n.size?.[0] || 100;
            const h = n.size?.[1] || 80;
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x + w > maxX) maxX = x + w;
            if (y + h > maxY) maxY = y + h;
        }
        const pad = 24;
        const group = new LiteGraph.LGraphGroup();
        group.title = "Group";
        group.pos = [minX - pad, minY - pad - 24];
        group.size = [maxX - minX + pad * 2, maxY - minY + pad * 2 + 24];
        XZGGroup._groupGraph().add(group);
        XZGGroup._groupGraph().setDirtyCanvas(true, true);
    },

    /** Ctrl+G 弹出编组类型选择菜单（官方编组 / 小珠光编组） */
    showGroupTypeMenu(e) {
        const old = document.getElementById('xzg-group-type-menu');
        if (old) old.remove();

        const menu = document.createElement('div');
        menu.id = 'xzg-group-type-menu';
        // 屏幕中央显示（键盘事件无鼠标坐标）
        const mx = window.innerWidth / 2 - 90;
        const my = window.innerHeight / 2 - 60;
        menu.style.cssText = `position:fixed;left:${mx}px;top:${my}px;z-index:99999;background:#2a2a2a;border:1px solid #555;border-radius:8px;padding:6px 0;min-width:180px;box-shadow:0 6px 20px rgba(0,0,0,0.6);font-family:system-ui,sans-serif;`;

        const items = [
            { label: '📦 官方编组', action: 'native' },
            { label: '✨ 小珠光编组', action: 'xzg' },
        ];

        const self = this;
        for (const item of items) {
            const div = document.createElement('div');
            div.style.cssText = 'padding:10px 16px;cursor:pointer;color:#e0e0e0;font-size:14px;';
            div.textContent = item.label;
            div.onmouseenter = () => { div.style.background = '#3a3a3a'; };
            div.onmouseleave = () => { div.style.background = 'transparent'; };
            div.onclick = () => {
                menu.remove();
                if (item.action === 'native') self.createNativeGroupFromSelection();
                else self.createGroupFromSelection();
            };
            menu.appendChild(div);
        }

        document.body.appendChild(menu);

        // 点击菜单外任意区域（含画布）或按 Esc 关闭
        const close = (ev) => {
            if (menu.contains(ev.target)) return;
            cleanup();
        };
        const onKey = (ev) => {
            if (ev.key === 'Escape') cleanup();
        };
        const cleanup = () => {
            menu.remove();
            window.removeEventListener('pointerdown', close, true);
            window.removeEventListener('keydown', onKey, true);
        };
        window.addEventListener('pointerdown', close, true);
        window.addEventListener('keydown', onKey, true);
    },

    createGroupFromSelection() {
        const c = app?.canvas;
        if (!c?.selected_nodes) { alert('[小珠光编组] 请框选节点'); return; }
        const sel = Object.values(c.selected_nodes).filter(n => n?.pos && typeof n.pos[0] === 'number');
        if (sel.length < 1) { alert('[小珠光编组] 请至少选1个节点'); return; }

        const nids = sel.map(n => n.id);
        const bounds = this.calcBounds(nids) || { x: 0, y: 0, w: 300, h: 200 };

        // 找出完全位于新编组内部的旧编组（它们将成为子编组，大控制小）
        const childGroupIds = new Set();
        const newGroupArea = bounds.w * bounds.h;
        for (const [otherGid, otherG] of Object.entries(this.groups)) {
            const ob = otherG.bounds;
            if (!ob) continue;
            const otherArea = ob.w * ob.h;
            if (otherArea >= newGroupArea) continue; // 小不控制大
            if (this._isFullyContained(bounds, ob)) {
                childGroupIds.add(otherGid);
            }
        }

        // 新编组只收纳未被任何子编组包含的选中节点
        const self = this;
        const directNodeIds = nids.filter(nid => {
            const n = sel.find(x => self._idEq(x.id, nid));
            return !(n._xzgGroupId && self._idInSet(childGroupIds, n._xzgGroupId));
        });

        // 计算新编组将控制的所有节点（直接节点 + 子编组节点）
        const controlledNodeIds = new Set(directNodeIds);
        childGroupIds.forEach(cgId => this.groups[cgId]?.nodeIds.forEach(id => controlledNodeIds.add(id)));

        if (controlledNodeIds.size === 0) {
            console.log('[小珠光编组] 没有可控制节点，跳过创建');
            return;
        }

        // 收集某个编组控制的所有节点（自身 + 完全位于内部的子编组，仅限面积更小的编组）
        const collectControlled = (gid) => {
            const g = this.groups[gid];
            if (!g) return new Set();
            const ids = new Set(g.nodeIds);
            const gArea = g.bounds.w * g.bounds.h;
            for (const [otherGid, otherG] of Object.entries(this.groups)) {
                if (otherGid === gid) continue;
                if (!otherG.bounds) continue;
                const otherArea = otherG.bounds.w * otherG.bounds.h;
                if (otherArea >= gArea) continue; // 小不控制大
                if (this._isFullyContained(g.bounds, otherG.bounds)) otherG.nodeIds.forEach(id => ids.add(id));
            }
            return ids;
        };

        // 防重复：已有编组控制相同节点集合且 bounds 高度重叠，则不再创建
        for (const [otherGid, otherG] of Object.entries(this.groups)) {
            const otherControlled = collectControlled(otherGid);
            if (otherControlled.size !== controlledNodeIds.size) continue;
            let allMatch = true;
            for (const id of controlledNodeIds) if (!otherControlled.has(id)) { allMatch = false; break; }
            if (!allMatch) continue;
            if (this._getIoU(bounds, otherG.bounds) > 0.9) {
                console.log('[小珠光编组] 选中区域已存在等效编组，跳过创建:', otherGid);
                return;
            }
        }

        const gid = 'g_' + Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
        this.groups[gid] = {
            ...DEFAULT_GROUP_STYLE,
            id: gid,
            nodeIds: directNodeIds,
            bypassed: false,
            locked: false,
            hidden: false,
            bounds: bounds,
            fadeOutDuration: 0
        };

        // 标记节点归入新编组（同时保留节点在其他编组中的归属）
        directNodeIds.forEach(nid => {
            const n = sel.find(x => x.id === nid || x.id == nid);
            if (n) {
                n._xzgGroupId = gid;
            }
        });

        this.renderGroup(gid);
        XZGGroup._groupGraph()?.setDirtyCanvas?.(true, true);
        XZGGroup._groupGraph()?.change?.();
        this.syncGroupsToExtra();
        console.log('[小珠光编组] 创建:', gid, directNodeIds.length, '直接节点', childGroupIds.size, '子编组');
    },

    killGroup(gid) {
        const el = this.groupEls[gid];
        if (el) {
            delete el._xzgRefs; // 清空缓存引用
            el.parentElement?.removeChild(el);
        }
        delete this.groupEls[gid];
        delete this.groups[gid];
    },

    /* ── 渲染 ── */
    renderGroup(gid) {
        const g = this.groups[gid];
        if (!g) return;
        let el = this.groupEls[gid];
        if (!el) {
            el = this.buildGroupEl(g);
            this.groupEls[gid] = el;
            this.overlay.appendChild(el);
        }
        this.updateGroupStyle(gid);
    },

    buildGroupEl(group) {
        const self = this;
        const el = document.createElement('div');
        el.className = 'xzg-group-box';
        el.dataset.groupId = group.id;
        const bw = group.borderWidth || 2;
        const bo = group.borderOpacity ?? 1;
        el.style.cssText = `position:absolute;pointer-events:none;border:${bw}px solid hsla(48,100%,55%,${bo});border-radius:8px;background:transparent;box-sizing:border-box;z-index:5;`;
        const scale = app?.canvas?.ds?.scale || 1;
        const fs = (group.fontSize || 20) * scale;
        const showTitle = (group.title || '').trim() !== '';
        const headerHeight = Math.max(18 * scale, fs + 4 * scale);
        const fitLabel = xzgT('适应组内节点', 'Fit group to nodes');
        el.innerHTML = `
            <div class="xzg-group-header" style="display:flex;align-items:center;padding:0;background:${group.headerHidden ? 'transparent' : (group.headerBgColor || 'rgba(0,0,0,0.4)')};border-radius:7px 7px 0 0;cursor:pointer;user-select:none;pointer-events:auto;height:${headerHeight}px;box-sizing:border-box;overflow:visible;z-index:4;">
                <div class="xzg-left-fifth" title="点击此区域：该编组开启，同级其他全部绕过" style="display:flex;align-items:center;justify-content:center;width:20%;height:100%;flex-shrink:0;background:${group.headerHidden ? 'transparent' : 'rgba(255,255,255,0.04)'};border-right:${group.headerHidden ? '1px solid transparent' : '1px solid rgba(255,255,255,0.1)'};position:relative;">
                    <span class="xzg-left-fifth-icon" style="font-size:9px;color:rgba(255,215,0,0.35);line-height:1;pointer-events:none;${group.headerHidden ? 'display:none;' : ''}">●</span>
                </div>
                <div style="flex:1 1 auto;min-width:0;overflow:hidden;padding:0;display:flex;align-items:center;justify-content:center;height:100%;">
                    <span class="xzg-group-title-text" style="color:${group.titleColor || '#FFD700'};font-size:${fs}px;font-weight:400;white-space:nowrap;line-height:1;overflow:hidden;text-overflow:ellipsis;${(!showTitle || group.headerHidden) ? 'display:none;' : ''}"></span>
                </div>
                <div class="xzg-right-fifth" title="点击此区域：该编组绕过，同级其他全部开启" style="display:flex;align-items:center;justify-content:center;width:20%;height:100%;flex-shrink:0;background:${group.headerHidden ? 'transparent' : 'rgba(255,255,255,0.04)'};border-left:${group.headerHidden ? '1px solid transparent' : '1px solid rgba(255,255,255,0.1)'};position:relative;">
                    <span class="xzg-right-fifth-icon" style="font-size:9px;color:rgba(255,215,0,0.35);line-height:1;pointer-events:none;${group.headerHidden ? 'display:none;' : ''}">●</span>
                </div>
                <button type="button" class="xzg-fit-btn" title="${fitLabel}" aria-label="${fitLabel}" style="border:none;background:none;padding:0 2px;flex-shrink:0;font-size:${headerHeight * 0.55}px;line-height:1;display:flex;align-items:center;"><svg viewBox="0 0 16 16" width="1em" height="1em" fill="none" aria-hidden="true" style="pointer-events:none;"><path d="M1 5V1h4m6 0h4v4m0 6v4h-4m-6 0H1v-4M5 5h6v6H5z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></button>
                <button class="xzg-lock-btn" title="锁定/解锁编组，Ctrl+鼠标左键锁定/解锁所有编组" style="border:none;background:none;cursor:pointer;padding:0 2px;flex-shrink:0;line-height:1;display:flex;align-items:center;"><svg viewBox="0 0 16 16" width="${Math.round(headerHeight * 0.55)}" height="${Math.round(headerHeight * 0.55)}"><path d="M4 7V5a4 4 0 018 0v2h1v7H3V7h1zm2 0h4V5a2 2 0 00-4 0v2z" fill="currentColor"/></svg></button>
                <button class="xzg-delete-btn" title="删除编组" style="border:none;background:none;cursor:pointer;padding:0 2px;flex-shrink:0;font-size:${headerHeight * 0.7}px;color:hsla(48,100%,55%,0.5);line-height:1;display:flex;align-items:center;">×</button>
            </div>
            <button type="button" class="xzg-run-group-btn" title="执行当前编组（F）" aria-label="执行当前编组" style="position:absolute;right:${8 * scale}px;top:${headerHeight}px;width:${104 * scale}px;height:${104 * scale}px;display:flex;align-items:flex-start;justify-content:flex-end;padding:0;border:none;border-radius:0;background:transparent;opacity:0;transform:scale(0.75);transition:opacity .3s ease-in-out,transform .3s ease-in-out,visibility .3s ease-in-out;cursor:pointer;pointer-events:auto;visibility:hidden;z-index:5;"><span class="xzg-run-group-btn-visual" style="display:block;width:${52 * scale}px;height:${52 * scale}px;margin-top:${6 * scale}px;"><svg viewBox="0 0 104 104" width="100%" height="100%" fill="none" aria-hidden="true" style="display:block;pointer-events:none;"><circle cx="52" cy="52" r="30.7" stroke="#FFD11A" stroke-width="12" fill="none" opacity="0.35" style="filter:blur(3px)"/><circle cx="52" cy="52" r="30.7" stroke="#FFD11A" stroke-width="4.5" fill="none"/></svg></span></button>
            <div class="xzg-border-left" style="position:absolute;left:-3px;top:${headerHeight}px;width:10px;bottom:-3px;pointer-events:auto;z-index:2;"></div>
            <div class="xzg-border-right" style="position:absolute;right:-3px;top:${headerHeight}px;width:10px;bottom:-3px;pointer-events:auto;z-index:2;"></div>
            <div class="xzg-border-bottom" style="position:absolute;left:7px;right:7px;bottom:-3px;height:10px;pointer-events:auto;z-index:2;"></div>
            <div class="xzg-resize-handle" title="拖动调整大小" style="position:absolute;right:2px;bottom:2px;width:14px;height:14px;cursor:nwse-resize;pointer-events:auto;opacity:0.6;z-index:3;">
                <svg viewBox="0 0 14 14" width="14" height="14"><path d="M12 2L2 12 M8 12h4v-4" stroke="#FFD700" stroke-width="1.5" fill="none"/></svg>
            </div>
        `;

        el.querySelector('.xzg-group-title-text').textContent = group.title ?? '';
        // 悬浮执行按钮：复用 F 键的编组执行方法
        const runBtn = el.querySelector('.xzg-run-group-btn');
        for (const eventName of ['pointerdown', 'mousedown', 'mouseup', 'dblclick', 'contextmenu']) {
            runBtn.addEventListener(eventName, e => { e.stopPropagation(); e.preventDefault(); });
        }
        // 按钮覆盖画布时，将滚轮交回画布原有的缩放处理。
        runBtn.addEventListener('wheel', e => {
            const canvas = app?.canvas?.canvas;
            if (!canvas) return;
            e.preventDefault();
            e.stopPropagation();
            canvas.dispatchEvent(new WheelEvent('wheel', {
                bubbles: true,
                cancelable: true,
                clientX: e.clientX,
                clientY: e.clientY,
                deltaX: e.deltaX,
                deltaY: e.deltaY,
                deltaZ: e.deltaZ,
                deltaMode: e.deltaMode,
                ctrlKey: e.ctrlKey,
                shiftKey: e.shiftKey,
                altKey: e.altKey,
                metaKey: e.metaKey,
                view: window
            }));
        }, { passive: false });
        runBtn.addEventListener('click', async e => {
            e.stopPropagation();
            e.preventDefault();
            if (runBtn.disabled) return;
            runBtn.disabled = true;
            runBtn.style.opacity = '0.25';
            try {
                await self.queueGroupOutputNodes(group.id);
            } finally {
                runBtn.disabled = false;
                runBtn.style.opacity = '0.5';
            }
        });

        const fitBtn = el.querySelector('.xzg-fit-btn');
        fitBtn.addEventListener('mousedown', e => {
            if (e.button === 1) return; // 保留标题栏上的中键平移
            e.stopPropagation();
        });
        fitBtn.addEventListener('click', e => {
            e.stopPropagation();
            self.fitGroupToNodes(group.id);
        });

        // 删除按钮
        el.querySelector('.xzg-delete-btn').addEventListener('mousedown', e => { e.stopPropagation(); e.preventDefault(); });
        el.querySelector('.xzg-delete-btn').addEventListener('click', e => { e.stopPropagation(); e.preventDefault(); self.removeGroup(group.id); });
        // 锁定按钮
        el.querySelector('.xzg-lock-btn').addEventListener('mousedown', e => { e.stopPropagation(); e.preventDefault(); });
        el.querySelector('.xzg-lock-btn').addEventListener('click', e => { e.stopPropagation(); e.preventDefault(); if (e.ctrlKey) { self.toggleLockAll(group.id); } else { self.toggleLock(group.id); } });

        // 将当前编组框提升到 overlay 最前面
        const bringToFront = () => { el.parentElement?.appendChild(el); };

        // 边框点击：提升层级（便于选中重叠在下层的编组框）
        ['xzg-border-left', 'xzg-border-right', 'xzg-border-bottom'].forEach(cls => {
            const borderEl = el.querySelector('.' + cls);
            if (!borderEl) return;
            borderEl.addEventListener('mousedown', e => {
                // 鼠标中键 → 透传到画布以支持画布平移
                if (e.button === 1) {
                    e.preventDefault();
                    e.stopPropagation();
                    const el2 = e.currentTarget;
                    el2.style.pointerEvents = 'none';
                    self._dispatchMiddleDown(e.clientX, e.clientY);
                    const restore = () => {
                        el2.style.pointerEvents = 'auto';
                        document.removeEventListener('mouseup', restore);
                    };
                    document.addEventListener('mouseup', restore);
                    return;
                }
                if (e.button !== 0) return;
                e.preventDefault(); e.stopPropagation();
                bringToFront();
            });
            // 边框区域拦截了滚轮事件，需转发到画布以支持缩放
            borderEl.addEventListener('wheel', e => {
                e.preventDefault();
                const cv = app?.canvas;
                if (!cv?.ds) return;
                const d = e.deltaY > 0 ? -1 : 1;
                const ns = cv.ds.scale * (1 + d * 0.1);
                if (ns < 0.1 || ns > 10) return;
                const rc = cv.canvas.getBoundingClientRect();
                cv.ds.changeScale(ns, [e.clientX - rc.left, e.clientY - rc.top]);
                cv.setDirty(true, true);
            }, { passive: false });
        });

        // 标题栏操作：左键单击=绕过/选中，左键按住拖动=移动组（Ctrl+拖动=仅移动框体），右键任意位置=设置
        const headerEl = el.querySelector('.xzg-group-header');
        let startX, startY, dragged;
        headerEl.addEventListener('mousedown', e => {
            // 鼠标中键 → 透传到画布以支持画布平移
            if (e.button === 1) {
                e.preventDefault();
                e.stopPropagation();
                const el2 = e.currentTarget;
                el2.style.pointerEvents = 'none';
                self._dispatchMiddleDown(e.clientX, e.clientY);
                const restore = () => {
                    el2.style.pointerEvents = 'auto';
                    document.removeEventListener('mouseup', restore);
                };
                document.addEventListener('mouseup', restore);
                return;
            }
            if (e.target.tagName === 'BUTTON') return;
            if (e.button === 2) return; // 右键不处理绕过
            if (e.target === el.querySelector('.xzg-group-title-text') && e.detail !== 1) return;
            e.preventDefault();
            bringToFront();
            startX = e.clientX; startY = e.clientY; dragged = false;
            const downE = e;
            // 判断点击区域：左1/5=聚焦开启，右1/5=绕过静音，中间=简单切换
            const headerRect = headerEl.getBoundingClientRect();
            const relX = e.clientX - headerRect.left;
            const isLeftFifth = relX < (headerRect.width / 5);
            const isRightFifth = relX > (headerRect.width * 4 / 5);
            const onMove = ev => {
                if (Math.abs(ev.clientX - startX) > 3 || Math.abs(ev.clientY - startY) > 3) {
                    if (group.locked) return;
                    dragged = true;
                    document.removeEventListener('mousemove', onMove);
                    // Ctrl+拖动标题栏：仅移动框体，节点不跟随
                    self.startDrag(group.id, downE, !!downE.ctrlKey);
                }
            };
            document.addEventListener('mousemove', onMove);
            const onUp = () => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                // Ctrl 留给「仅拖框体」，不触发绕过；普通点击才绕过/开启
                if (!dragged && !downE.ctrlKey) {
                    if (isLeftFifth) {
                        self.toggleBypassUnified(group.id);
                    } else if (isRightFifth) {
                        self.toggleBypassMute(group.id);
                    } else {
                        self.toggleBypass(group.id);
                    }
                }
            };
            document.addEventListener('mouseup', onUp, { once: true });
        });

        // 右键标题栏 → 设置（排除操作按钮）
        headerEl.addEventListener('contextmenu', e => {
            if (e.target.closest('.xzg-fit-btn, .xzg-delete-btn, .xzg-lock-btn')) return;
            e.preventDefault(); e.stopPropagation();
            self.openSettings(group);
        });
        // 滚轮缩放
        headerEl.addEventListener('wheel', e => {
            e.preventDefault(); e.stopPropagation();
            const cv = app?.canvas;
            if (!cv?.ds) return;
            const d = e.deltaY > 0 ? -1 : 1;
            const ns = cv.ds.scale * (1 + d * 0.1);
            if (ns < 0.1 || ns > 10) return;
            const rc = cv.canvas.getBoundingClientRect();
            cv.ds.changeScale(ns, [e.clientX - rc.left, e.clientY - rc.top]);
            cv.setDirty(true, true);
        });

        // 调整大小手柄
        const resizeHandle = el.querySelector('.xzg-resize-handle');
        resizeHandle.addEventListener('mousedown', e => {
            // 鼠标中键 → 透传到画布以支持画布平移
            if (e.button === 1) {
                e.preventDefault();
                e.stopPropagation();
                const el2 = e.currentTarget;
                el2.style.pointerEvents = 'none';
                self._dispatchMiddleDown(e.clientX, e.clientY);
                const restore = () => {
                    el2.style.pointerEvents = 'auto';
                    document.removeEventListener('mouseup', restore);
                };
                document.addEventListener('mouseup', restore);
                return;
            }
            e.stopPropagation(); e.preventDefault();
            self.startResize(group.id, e);
        });
        resizeHandle.addEventListener('wheel', e => {
            e.preventDefault();
            const cv = app?.canvas;
            if (!cv?.ds) return;
            const d = e.deltaY > 0 ? -1 : 1;
            const ns = cv.ds.scale * (1 + d * 0.1);
            if (ns < 0.1 || ns > 10) return;
            const rc = cv.canvas.getBoundingClientRect();
            cv.ds.changeScale(ns, [e.clientX - rc.left, e.clientY - rc.top]);
            cv.setDirty(true, true);
        }, { passive: false });

        return el;
    },

    // HSL ↔ Hex 转换
    hslToHex(h, s, l) {
        s /= 100; l /= 100;
        const a = s * Math.min(l, 1 - l);
        const f = n => { const k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1))); };
        return '#' + [0,8,4].map(n => f(n).toString(16).padStart(2,'0')).join('');
    },
    hexToHsl(hex) {
        let r = parseInt(hex.slice(1,3),16)/255, g = parseInt(hex.slice(3,5),16)/255, b = parseInt(hex.slice(5,7),16)/255;
        const mx = Math.max(r,g,b), mn = Math.min(r,g,b);
        let h = 0, s = 0, l = (mx + mn) / 2;
        if (mx !== mn) {
            const d = mx - mn;
            s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
            if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
            else if (mx === g) h = (b - r) / d + 2;
            else h = (r - g) / d + 4;
            h = Math.round(h * 60);
        }
        return { h, s: Math.round(s * 100), l: Math.round(l * 100) };
    },

    getGroupPresets() {
        try {
            const saved = JSON.parse(localStorage.getItem(GROUP_PRESETS_KEY) || '[]');
            if (Array.isArray(saved)) return saved.slice(0, GROUP_PRESET_COUNT);
        } catch (e) {}
        return [];
    },

    /* ── 设置弹窗 ── */
    openSettings(group) {
        const self = this;
        const gid = group.id;
        const runButtonWasEnabled = group.runButtonEnabled;

        // 保存快照，防止取消后仍未还原
        const snapshot = Object.fromEntries(Object.keys(DEFAULT_GROUP_STYLE).map(key => [key, group[key]]));
        const revertSnapshot = () => {
            Object.assign(group, snapshot);
            // 重建 DOM 恢复视觉状态
            this.rebuildGroupEl(group);
            XZGGroup._groupGraph()?.setDirtyCanvas?.(true, true);
        };

        // 移除已有弹窗
        const old = document.querySelector('.xzg-settings-modal');
        if (old) old.remove();

        const modal = document.createElement('div');
        modal.className = 'xzg-settings-modal';
        modal.style.cssText = `position:fixed;left:0;top:0;background:#1e1e1e;border:1px solid rgba(255,255,255,0.15);border-radius:10px;padding:0 16px 16px 16px;z-index:9999;min-width:300px;max-width:calc(100vw - 20px);max-height:calc(100vh - 20px);overflow-y:auto;box-shadow:0 0 20px rgba(0,0,0,0.8);visibility:hidden;`;
        const curH = group.colorHue ?? 48, curS = group.colorSat ?? 100, curL = group.colorLit ?? 55;

        const curKey = this.shortcutKey || 'g';
        const initRgba = group.headerBgColor || 'rgba(0,0,0,0.4)';
        const parsedHeaderAlpha = parseFloat(initRgba.replace(/^rgba?\([\d,.\s]+,\s*([\d.]+)\)$/,'$1'));
        const initAlpha = Number.isFinite(parsedHeaderAlpha) ? parsedHeaderAlpha : 0.4;
        const initHex = (() => {
            const m = initRgba.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/);
            if (m) return '#' + [m[1],m[2],m[3]].map(x => parseInt(x).toString(16).padStart(2,'0')).join('');
            return '#000000';
        })();
        const bgInitRgba = group.bgColor || 'rgba(0,0,0,0)';
        const bgInitAlpha = (() => {
            const a = parseFloat(bgInitRgba.replace(/^rgba?\([\d,.\s]+,\s*([\d.]+)\)$/,'$1'));
            return isNaN(a) ? 0 : a;
        })();
        const bgInitHex = (() => {
            const m = bgInitRgba.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/);
            if (m) return '#' + [m[1],m[2],m[3]].map(x => parseInt(x).toString(16).padStart(2,'0')).join('');
            return '#000000';
        })();
        modal.innerHTML = `
            <div class="xzg-modal-drag-handle" style="display:flex;align-items:center;justify-content:space-between;padding:10px 0 8px 0;margin-bottom:10px;cursor:move;user-select:none;">
                <span style="color:#fff;font-size:16px;font-weight:600;">编组设置</span>
                <div style="display:flex;align-items:center;gap:6px;cursor:default;">
                    <span style="color:#fff;font-size:12px;">快捷键</span>
                    <span style="color:#aaa;font-size:12px;">Ctrl +</span>
                    <input class="xzg-set-shortcut" value="${curKey}" maxlength="1" style="width:40px;height:24px;padding:0 4px;background:#2a2a2a;border:1px solid rgba(255,255,255,0.15);border-radius:4px;color:#fff;font-size:12px;text-align:center;text-transform:uppercase;box-sizing:border-box;cursor:text;">
                </div>
            </div>
            <div style="margin-bottom:10px;">
                <label style="color:#ff8c00;font-size:14px;display:block;margin-bottom:6px;font-weight:600;">标题栏设置</label>
                <div style="display:flex;align-items:center;gap:8px;height:24px;margin-bottom:6px;flex-wrap:nowrap;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">一键隐藏标题栏</label>
                    <button type="button" class="xzg-set-header-hidden-toggle" data-checked="${group.headerHidden ? 'true' : 'false'}" style="flex-shrink:0;display:flex;align-items:center;gap:6px;height:20px;padding:0 8px;background:transparent;border:none;cursor:pointer;" title="开启后标题栏背景与填充色一致，隐藏圆点/竖杠，保留适应节点、锁定与删除">
                        <span class="xzg-fade-toggle-track" style="width:32px;height:20px;border-radius:10px;background:${group.headerHidden ? '#dcc85b' : '#a855f7'};position:relative;transition:background 0.2s;">
                            <span class="xzg-fade-toggle-thumb" style="position:absolute;left:${group.headerHidden ? '14px' : '2px'};top:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left 0.2s;"></span>
                        </span>
                        <span class="xzg-fade-toggle-label" style="font-size:12px;font-weight:bold;color:${group.headerHidden ? '#FFD700' : '#777'};min-width:20px;">${group.headerHidden ? '开' : '关'}</span>
                    </button>
                    <span style="flex:1;min-width:6px;"></span>
                    <span style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;">悬浮执行按钮</span>
                    <button type="button" class="xzg-set-runbtn-toggle" data-checked="${runButtonWasEnabled ? 'true' : 'false'}" style="flex-shrink:0;display:flex;align-items:center;gap:6px;height:20px;padding:0 4px;background:transparent;border:none;cursor:pointer;" title="鼠标移入编组时是否显示右上角悬浮执行按钮">
                        <span class="xzg-fade-toggle-track" style="width:32px;height:20px;border-radius:10px;background:${runButtonWasEnabled ? '#dcc85b' : '#a855f7'};position:relative;transition:background 0.2s;">
                            <span class="xzg-fade-toggle-thumb" style="position:absolute;left:${runButtonWasEnabled ? '14px' : '2px'};top:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left 0.2s;"></span>
                        </span>
                        <span class="xzg-fade-toggle-label" style="font-size:12px;font-weight:bold;color:${runButtonWasEnabled ? '#FFD700' : '#777'};min-width:20px;">${runButtonWasEnabled ? '开' : '关'}</span>
                    </button>
                </div>
                <div style="display:flex;align-items:center;gap:8px;height:24px;margin-bottom:6px;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">名称</label>
                    <input class="xzg-set-title" style="flex:1;height:24px;padding:0 8px;background:#2a2a2a;border:1px solid rgba(255,255,255,0.08);border-radius:4px;color:#fff;font-size:12px;box-sizing:border-box;">
                    <div style="width:72px;flex-shrink:0;"></div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;height:24px;margin-bottom:6px;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">文字大小</label>
                    <input class="xzg-set-fontsize" type="range" min="6" max="48" value="${group.fontSize || 20}" style="flex:1;height:24px;margin:0;">
                    <div style="width:72px;flex-shrink:0;display:flex;align-items:center;justify-content:flex-start;gap:6px;height:24px;">
                        <span class="xzg-set-fs-val" style="color:#fff;font-size:12px;width:28px;text-align:left;">${group.fontSize || 20}</span>
                        <div class="xzg-title-color-swatch" style="width:22px;height:22px;border-radius:4px;cursor:pointer;background:${group.titleColor || '#FFD700'};border:1px solid rgba(255,255,255,0.2);flex-shrink:0;"></div>
                    </div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;height:24px;margin-bottom:6px;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">背景色</label>
                    <div class="xzg-header-color-bar" style="flex:1;height:19px;border-radius:4px;cursor:pointer;background:linear-gradient(90deg,#f00,#ff0,#0f0,#0ff,#00f,#f0f);border:1px solid rgba(255,255,255,0.2);position:relative;">
                        <input class="xzg-set-headerbgcolor" type="color" value="${initHex}" style="position:absolute;top:0;left:0;width:100%;height:100%;opacity:0;cursor:pointer;">
                    </div>
                    <div style="width:72px;flex-shrink:0;display:flex;align-items:center;justify-content:flex-end;height:24px;">
                        <button class="xzg-reset-headerbg" type="button" style="height:22px;padding:0 10px;background:#3a3a3a;border:1px solid rgba(255,255,255,0.15);border-radius:4px;color:#fff;font-size:12px;cursor:pointer;white-space:nowrap;line-height:1;">重置</button>
                    </div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;height:24px;">
                    <span style="color:#fff;font-size:12px;flex-shrink:0;width:72px;">透明度</span>
                    <input class="xzg-set-headeropacity" type="range" min="0" max="100" value="${Math.round((group.headerBgColor || 'rgba(0,0,0,0.4)').replace(/^rgba?\([\d,.\s]+,\s*([\d.]+)\)$/,'$1') * 100)}" style="flex:1;height:24px;margin:0;">
                    <div style="width:72px;flex-shrink:0;display:flex;align-items:center;justify-content:flex-start;height:24px;">
                        <span class="xzg-header-opacity-val" style="color:#fff;font-size:12px;width:36px;text-align:left;">${Math.round((group.headerBgColor || 'rgba(0,0,0,0.4)').replace(/^rgba?\([\d,.\s]+,\s*([\d.]+)\)$/,'$1') * 100)}%</span>
                    </div>
                </div>
            </div>
            <div style="border-top:1px solid rgba(255,255,255,0.1);margin-bottom:10px;padding-top:0;"></div>
            <div style="margin-bottom:10px;">
                <label style="color:#ff8c00;font-size:14px;display:block;margin-bottom:6px;font-weight:600;">背景设置</label>
                <div style="display:flex;align-items:center;gap:8px;height:24px;margin-bottom:6px;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">背景颜色</label>
                    <div class="xzg-bg-color-bar" style="flex:1;height:19px;border-radius:4px;cursor:pointer;background:linear-gradient(90deg,#f00,#ff0,#0f0,#0ff,#00f,#f0f);border:1px solid rgba(255,255,255,0.2);position:relative;">
                        <input class="xzg-set-bgcolor" type="color" value="${bgInitHex}" style="position:absolute;top:0;left:0;width:100%;height:100%;opacity:0;cursor:pointer;">
                    </div>
                    <div style="width:72px;flex-shrink:0;display:flex;align-items:center;justify-content:flex-end;height:24px;">
                        <button class="xzg-reset-bg" type="button" style="height:22px;padding:0 10px;background:#3a3a3a;border:1px solid rgba(255,255,255,0.15);border-radius:4px;color:#fff;font-size:12px;cursor:pointer;white-space:nowrap;line-height:1;">重置</button>
                    </div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;height:24px;">
                    <span style="color:#fff;font-size:12px;flex-shrink:0;width:72px;">透明度</span>
                    <input class="xzg-set-bgopacity" type="range" min="0" max="100" value="${Math.round(bgInitAlpha * 100)}" style="flex:1;height:24px;margin:0;">
                    <div style="width:72px;flex-shrink:0;display:flex;align-items:center;justify-content:flex-start;height:24px;">
                        <span class="xzg-bg-opacity-val" style="color:#fff;font-size:12px;width:36px;text-align:left;">${Math.round(bgInitAlpha * 100)}%</span>
                    </div>
                </div>
            </div>
            <div style="border-top:1px solid rgba(255,255,255,0.1);margin-bottom:10px;padding-top:0;"></div>
            <div style="margin-bottom:10px;">
                <label style="color:#ff8c00;font-size:14px;display:block;margin-bottom:6px;font-weight:600;">边框设置</label>
                <div style="display:flex;align-items:center;gap:8px;height:24px;margin-bottom:6px;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">边框颜色</label>
                    <div class="xzg-custom-color-trigger" style="flex:1;height:19px;border-radius:4px;cursor:pointer;background:linear-gradient(90deg,#f00,#ff0,#0f0,#0ff,#00f,#f0f);border:1px solid rgba(255,255,255,0.2);"></div>
                    <div style="width:72px;flex-shrink:0;"></div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;height:24px;margin-bottom:6px;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">边框粗细</label>
                    <input class="xzg-set-borderwidth" type="range" min="1" max="10" value="${group.borderWidth||2}" style="flex:1;height:24px;margin:0;">
                    <div style="width:72px;flex-shrink:0;display:flex;align-items:center;justify-content:flex-start;height:24px;">
                        <span class="xzg-set-bw-val" style="color:#fff;font-size:12px;text-align:left;">${group.borderWidth||2}px</span>
                    </div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;height:24px;margin-bottom:6px;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">边框透明度</label>
                    <input class="xzg-set-borderopacity" type="range" min="5" max="100" value="${Math.round((group.borderOpacity??1)*100)}" style="flex:1;height:24px;margin:0;">
                    <div style="width:72px;flex-shrink:0;display:flex;align-items:center;justify-content:flex-start;height:24px;">
                        <span class="xzg-set-bo-val" style="color:#fff;font-size:12px;text-align:left;">${Math.round((group.borderOpacity??1)*100)}%</span>
                    </div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;height:24px;margin-bottom:6px;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">边框动画</label>
                    <select class="xzg-set-effect" style="flex:1;height:24px;padding:0 8px;background:#2a2a2a;border:1px solid rgba(255,255,255,0.15);border-radius:4px;color:#fff;font-size:12px;box-sizing:border-box;">
                        <option value="none" ${!group.effect||group.effect==='none'?'selected':''}>无</option>
                        <option value="rainbow" ${group.effect==='rainbow'?'selected':''}>渐变彩虹</option>
                        <option value="pulse" ${group.effect==='pulse'?'selected':''}>明暗呼吸</option>
                        <option value="glow" ${group.effect==='glow'?'selected':''}>辉光</option>
                        <option value="glowbreathe" ${group.effect==='glowbreathe'?'selected':''}>辉光+明暗呼吸</option>
                        <option value="marquee" ${group.effect==='marquee'?'selected':''}>流光溢彩</option>
                        <option value="marqueebreathe" ${group.effect==='marqueebreathe'?'selected':''}>流光溢彩+明暗呼吸</option>
                    </select>
                    <div style="width:72px;flex-shrink:0;"></div>
                </div>
                <div class="xzg-effect-speed-row" style="display:${group.effect && group.effect !== 'none' ? 'flex' : 'none'};align-items:center;gap:8px;height:24px;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">动画速度</label>
                    <input class="xzg-set-speed" type="range" min="1" max="10" value="${group.effectSpeed||3}" style="flex:1;height:24px;margin:0;">
                    <div style="width:72px;flex-shrink:0;display:flex;align-items:center;justify-content:flex-start;height:24px;">
                        <span class="xzg-set-spd-val" style="color:#fff;font-size:12px;text-align:left;">${group.effectSpeed||3}</span>
                    </div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;height:24px;margin-top:6px;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">边框渐入</label>
                    <button type="button" class="xzg-set-fade-toggle" data-checked="${group.fadeEnabled !== false ? 'true' : 'false'}" style="flex-shrink:0;display:flex;align-items:center;gap:6px;height:20px;padding:0 8px;background:transparent;border:none;cursor:pointer;">
                        <span class="xzg-fade-toggle-track" style="width:32px;height:20px;border-radius:10px;background:${group.fadeEnabled !== false ? '#dcc85b' : '#a855f7'};position:relative;transition:background 0.2s;">
                            <span class="xzg-fade-toggle-thumb" style="position:absolute;left:${group.fadeEnabled !== false ? '14px' : '2px'};top:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left 0.2s;"></span>
                        </span>
                        <span class="xzg-fade-toggle-label" style="font-size:12px;font-weight:bold;color:${group.fadeEnabled !== false ? '#FFD700' : '#777'};min-width:20px;">${group.fadeEnabled !== false ? '开' : '关'}</span>
                    </button>
                </div>
                <div class="xzg-fade-duration-row" style="display:${group.fadeEnabled !== false ? 'flex' : 'none'};align-items:center;gap:8px;height:24px;">
                    <label style="color:#fff;font-size:12px;flex-shrink:0;white-space:nowrap;width:72px;">渐入时长</label>
                    <input class="xzg-set-fade-duration" type="range" min="100" max="8000" step="100" value="${group.fadeInDuration ?? 1000}" style="flex:1;height:24px;margin:0;">
                    <div style="width:72px;flex-shrink:0;display:flex;align-items:center;justify-content:flex-start;height:24px;">
                        <span class="xzg-set-fade-val" style="color:#fff;font-size:12px;text-align:left;">${(group.fadeInDuration ?? 1000) / 1000}s</span>
                    </div>
                </div>
            </div>
            <div style="display:flex;gap:8px;justify-content:space-between;padding-top:4px;">
                <div style="display:flex;gap:8px;">
                    <button class="xzg-set-help" type="button" style="height:24px;padding:0 12px;background:transparent;border:none;color:#FFD700;cursor:pointer;font-size:12px;font-weight:bold;">使用说明</button>
                    <button class="xzg-set-apply-all" type="button" style="height:24px;padding:0 12px;background:#665500;border:1px solid rgba(255,255,255,0.15);border-radius:4px;color:#FFD700;cursor:pointer;font-size:12px;" title="将颜色和动画应用到所有编组">应用到全部</button>
                </div>
                <div style="display:flex;gap:8px;">
                    <button class="xzg-set-cancel" type="button" style="height:24px;padding:0 16px;background:#333;border:1px solid rgba(255,255,255,0.2);border-radius:4px;color:#fff;cursor:pointer;font-size:12px;">取消</button>
                    <button class="xzg-set-apply" type="button" style="height:24px;padding:0 16px;background:#444;border:1px solid rgba(255,255,255,0.2);border-radius:4px;color:#fff;cursor:pointer;font-size:12px;">应用</button>
                </div>
            </div>
            <div style="margin-top:12px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.1);">
                <div style="display:flex;gap:8px;align-items:center;">
                    <select class="xzg-preset-slot" aria-label="自定义配置" style="flex:1;min-width:0;height:24px;background:#2a2a2a;color:#fff;border:1px solid #555;border-radius:4px;">
                        ${Array.from({ length: GROUP_PRESET_COUNT }, (_, index) => `<option value="${index}">自定义配置 ${index + 1}</option>`).join('')}
                    </select>
                    <button class="xzg-preset-load" type="button" style="height:24px;padding:0 12px;background:#333;border:1px solid #555;border-radius:4px;color:#eee;font-size:12px;">载入</button>
                    <button class="xzg-preset-save" type="button" style="height:24px;padding:0 12px;background:#444;border:1px solid #555;border-radius:4px;color:#fff;font-size:12px;">保存当前配置</button>
                </div>
                <div class="xzg-preset-status" role="status" style="min-height:16px;margin-top:4px;color:#aaa;font-size:12px;"></div>
            </div>
        `;
        const titleInput = modal.querySelector('.xzg-set-title');
        titleInput.value = group.title ?? '';
        document.body.appendChild(modal);

        const clampPosition = () => {
            const r = modal.getBoundingClientRect();
            const maxLeft = window.innerWidth - r.width - 10;
            const maxTop = window.innerHeight - r.height - 10;
            let left = parseFloat(modal.style.left) || 0;
            let top = parseFloat(modal.style.top) || 0;
            left = Math.max(10, Math.min(left, maxLeft));
            top = Math.max(10, Math.min(top, maxTop));
            modal.style.left = left + 'px';
            modal.style.top = top + 'px';
        };

        (function makeDraggable(el, handle) {
            let ox, oy, moving = false;
            handle.addEventListener('mousedown', e => {
                if (e.button !== 0) return;
                if (e.target.closest('input, button, select')) return;
                e.preventDefault();
                const r = el.getBoundingClientRect();
                ox = e.clientX - r.left;
                oy = e.clientY - r.top;
                moving = true;
                const onMove = ev => {
                    if (!moving) return;
                    const maxLeft = window.innerWidth - r.width - 10;
                    const maxTop = window.innerHeight - r.height - 10;
                    let nx = ev.clientX - ox;
                    let ny = ev.clientY - oy;
                    nx = Math.max(10, Math.min(nx, maxLeft));
                    ny = Math.max(10, Math.min(ny, maxTop));
                    el.style.left = nx + 'px';
                    el.style.top = ny + 'px';
                };
                const onUp = () => {
                    moving = false;
                    document.removeEventListener('mousemove', onMove);
                    document.removeEventListener('mouseup', onUp);
                };
                document.addEventListener('mousemove', onMove);
                document.addEventListener('mouseup', onUp);
            });
        })(modal, modal.querySelector('.xzg-modal-drag-handle'));

        const initLeft = Math.max(10, window.innerWidth - modal.offsetWidth - 20);
        const initTop = Math.max(10, (window.innerHeight - modal.offsetHeight) / 2);
        modal.style.left = initLeft + 'px';
        modal.style.top = initTop + 'px';
        modal.style.visibility = 'visible';
        clampPosition();

        // 边框动画下拉（实时预览）
        const effectSel = modal.querySelector('.xzg-set-effect');
        const effectSpeedRow = modal.querySelector('.xzg-effect-speed-row');
        const updateEffectSpeedRow = () => {
            if (effectSpeedRow) effectSpeedRow.style.display = (group.effect && group.effect !== 'none') ? 'flex' : 'none';
        };
        effectSel.addEventListener('change', () => {
            group.effect = effectSel.value;
            updateEffectSpeedRow();
            self.updateGroupStyle(group.id);
        });

        // 速度滑块
        const spdR = modal.querySelector('.xzg-set-speed');
        const spdV = modal.querySelector('.xzg-set-spd-val');
        spdR.addEventListener('input', () => {
            spdV.textContent = spdR.value;
            group.effectSpeed = parseInt(spdR.value) || 3;
        });

        // 边框粗细滑块（实时预览）
        const bwR = modal.querySelector('.xzg-set-borderwidth');
        const bwV = modal.querySelector('.xzg-set-bw-val');
        bwR.addEventListener('input', () => {
            bwV.textContent = bwR.value;
            group.borderWidth = parseInt(bwR.value) || 2;
            self.updateGroupStyle(group.id);
        });

        // 边框透明度滑块（实时预览）
        const boR = modal.querySelector('.xzg-set-borderopacity');
        const boV = modal.querySelector('.xzg-set-bo-val');
        boR.addEventListener('input', () => {
            boV.textContent = boR.value;
            group.borderOpacity = (parseInt(boR.value) || 100) / 100;
            self.updateGroupStyle(group.id);
        });

        // 边框渐入开关
        const fadeToggle = modal.querySelector('.xzg-set-fade-toggle');
        const fadeDurationRow = modal.querySelector('.xzg-fade-duration-row');
        const updateFadeToggle = (enabled) => {
            fadeToggle.dataset.checked = enabled ? 'true' : 'false';
            const track = fadeToggle.querySelector('.xzg-fade-toggle-track');
            const thumb = fadeToggle.querySelector('.xzg-fade-toggle-thumb');
            const label = fadeToggle.querySelector('.xzg-fade-toggle-label');
            if (track) track.style.background = enabled ? '#dcc85b' : '#a855f7';
            if (thumb) thumb.style.left = enabled ? '14px' : '2px';
            if (label) {
                label.textContent = enabled ? '开' : '关';
                label.style.color = enabled ? '#FFD700' : '#777';
            }
            if (fadeDurationRow) fadeDurationRow.style.display = enabled ? 'flex' : 'none';
            group.fadeEnabled = enabled;
            app.canvas?.setDirty?.(true, true);
        };
        fadeToggle.addEventListener('click', () => {
            const isOn = fadeToggle.dataset.checked === 'true';
            updateFadeToggle(!isOn);
        });

        // 一键隐藏标题栏开关
        const headerHiddenToggle = modal.querySelector('.xzg-set-header-hidden-toggle');
        if (headerHiddenToggle) {
            const updateHeaderHiddenToggle = (enabled) => {
                headerHiddenToggle.dataset.checked = enabled ? 'true' : 'false';
                const track = headerHiddenToggle.querySelector('.xzg-fade-toggle-track');
                const thumb = headerHiddenToggle.querySelector('.xzg-fade-toggle-thumb');
                const label = headerHiddenToggle.querySelector('.xzg-fade-toggle-label');
                if (track) track.style.background = enabled ? '#dcc85b' : '#a855f7';
                if (thumb) thumb.style.left = enabled ? '14px' : '2px';
                if (label) { label.textContent = enabled ? '开' : '关'; label.style.color = enabled ? '#FFD700' : '#777'; }
            };
            headerHiddenToggle.addEventListener('click', () => {
                const isOn = headerHiddenToggle.dataset.checked === 'true';
                const next = !isOn;
                updateHeaderHiddenToggle(next);
                // 实时预览：立即应用并刷新编组视觉（背景/圆点/竖杠/标题/左右1/5），无需关闭弹窗
                group.headerHidden = next;
                app.canvas?.setDirty?.(true, true);
            });
        }

        // 悬浮执行按钮开关（独立控制，置于"一键隐藏标题栏"开关右侧）
        const runBtnToggle = modal.querySelector('.xzg-set-runbtn-toggle');
        if (runBtnToggle) {
            const updateRunBtnToggle = (enabled) => {
                runBtnToggle.dataset.checked = enabled ? 'true' : 'false';
                const track = runBtnToggle.querySelector('.xzg-fade-toggle-track');
                const thumb = runBtnToggle.querySelector('.xzg-fade-toggle-thumb');
                const label = runBtnToggle.querySelector('.xzg-fade-toggle-label');
                if (track) track.style.background = enabled ? '#dcc85b' : '#a855f7';
                if (thumb) thumb.style.left = enabled ? '14px' : '2px';
                if (label) { label.textContent = enabled ? '开' : '关'; label.style.color = enabled ? '#FFD700' : '#777'; }
            };
            runBtnToggle.addEventListener('click', () => {
                const isOn = runBtnToggle.dataset.checked === 'true';
                const next = !isOn;
                updateRunBtnToggle(next);
                // 实时预览：立即应用并刷新编组，无需关闭弹窗
                group.runButtonEnabled = next;
                app.canvas?.setDirty?.(true, true);
            });
        }

        // 渐入时间滑块
        const fadeDurR = modal.querySelector('.xzg-set-fade-duration');
        const fadeDurV = modal.querySelector('.xzg-set-fade-val');
        fadeDurR.addEventListener('input', () => {
            const v = parseInt(fadeDurR.value) || 1000;
            fadeDurV.textContent = (v / 1000).toFixed(1) + 's';
            group.fadeInDuration = v;
        });

        // 标题大小滑块
        const fsR = modal.querySelector('.xzg-set-fontsize');
        const fsV = modal.querySelector('.xzg-set-fs-val');
        fsR.addEventListener('input', () => {
            const v = parseInt(fsR.value) || 20;
            fsV.textContent = v;
            group.fontSize = v;
            // 实时预览标题栏大小：完整刷新（标题栏高度/编组框上移增高/锁定删除按钮/文字大小）
            app.canvas?.setDirty?.(true, true);
        });

        // 文字颜色 - 隐藏颜色选择器
        const titleColorPicker = document.createElement('input');
        titleColorPicker.type = 'color';
        titleColorPicker.value = group.titleColor || '#FFD700';
        titleColorPicker.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;padding:0;border:0;opacity:0;';
        modal.appendChild(titleColorPicker);
        const titleColorSwatch = modal.querySelector('.xzg-title-color-swatch');
        if (titleColorSwatch) {
            titleColorSwatch.addEventListener('click', () => titleColorPicker.click());
        }
        titleColorPicker.addEventListener('input', () => {
            const c = titleColorPicker.value;
            titleColorSwatch.style.background = c;
            group.titleColor = c;
            const span = self.groupEls[group.id]?.querySelector('.xzg-group-title-text');
            if (span) span.style.color = c;
        });

        // 隐藏颜色选择器（边框自定义颜色）
        let sel = { h: curH, s: curS, l: curL };
        const hiddenPicker = document.createElement('input');
        hiddenPicker.type = 'color';
        hiddenPicker.value = this.hslToHex(curH, curS, curL);
        hiddenPicker.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;padding:0;border:0;opacity:0;';
        modal.appendChild(hiddenPicker);

        const syncColorFromHSL = (h, s, l) => {
            sel = { h, s, l };
            hiddenPicker.value = this.hslToHex(h, s, l);
            // 实时预览到编组框体
            group.colorHue = h;
            group.colorSat = s;
            group.colorLit = l;
            this.updateGroupStyle(group.id);
        };
        syncColorFromHSL(curH, curS, curL);

        // 七彩条点击→弹出系统颜色选择器
        const colorTrigger = modal.querySelector('.xzg-custom-color-trigger');
        if (colorTrigger) {
            colorTrigger.addEventListener('click', () => hiddenPicker.click());
        }

        // 选色后更新
        hiddenPicker.addEventListener('input', () => {
            const hsl = this.hexToHsl(hiddenPicker.value);
            syncColorFromHSL(hsl.h, hsl.s, hsl.l);
        });

        // 标题栏背景色 - 颜色选择器已在 HTML 中
        const headerColorPicker = modal.querySelector('.xzg-set-headerbgcolor');
        const headerOpacitySlider = modal.querySelector('.xzg-set-headeropacity');
        const headerOpacityVal = modal.querySelector('.xzg-header-opacity-val');
        let headerAlpha = initAlpha;

        // 缓存 header 元素引用
        const groupEl = this.groupEls[group.id];
        const headerEl = groupEl ? groupEl.querySelector('.xzg-group-header') : null;

        const updateHeaderBg = () => {
            const hex = headerColorPicker.value;
            const r = parseInt(hex.slice(1,3),16);
            const g = parseInt(hex.slice(3,5),16);
            const b = parseInt(hex.slice(5,7),16);
            const rgba = `rgba(${r},${g},${b},${headerAlpha})`;
            group.headerBgColor = rgba;
            // 一键隐藏标题栏开启时：预览无效果（header 背景保持透明透出画布背景）
            if (headerEl) headerEl.style.background = group.headerHidden ? 'transparent' : rgba;
        };

        headerColorPicker.addEventListener('input', updateHeaderBg);
        headerColorPicker.addEventListener('change', updateHeaderBg);

        // 透明度滑块
        headerOpacitySlider.addEventListener('input', () => {
            headerAlpha = parseInt(headerOpacitySlider.value) / 100;
            headerOpacityVal.textContent = headerOpacitySlider.value + '%';
            updateHeaderBg();
        });

        // 重置按钮
        const resetHeaderBgBtn = modal.querySelector('.xzg-reset-headerbg');
        if (resetHeaderBgBtn) {
            resetHeaderBgBtn.addEventListener('click', () => {
                headerColorPicker.value = '#000000';
                headerAlpha = 0.4;
                headerOpacitySlider.value = 40;
                headerOpacityVal.textContent = '40%';
                updateHeaderBg();
            });
        }

        // 编组框体背景色（独立于边框和标题，单独控制颜色和透明度）
        const bgColorPicker = modal.querySelector('.xzg-set-bgcolor');
        const bgOpacitySlider = modal.querySelector('.xzg-set-bgopacity');
        const bgOpacityVal = modal.querySelector('.xzg-bg-opacity-val');
        let bgAlpha = bgInitAlpha;

        const updateBodyBg = () => {
            const hex = bgColorPicker.value;
            const r = parseInt(hex.slice(1,3),16);
            const g = parseInt(hex.slice(3,5),16);
            const b = parseInt(hex.slice(5,7),16);
            const rgba = `rgba(${r},${g},${b},${bgAlpha})`;
            group.bgColor = rgba;
            // 背景由画布在节点下层绘制（onDrawBackground），触发画布重绘即可实时预览
            XZGGroup._groupGraph()?.setDirtyCanvas?.(true, true);
        };

        bgColorPicker.addEventListener('input', () => {
            // 透明度为0时选色，自动提升到30%让背景效果立即可见
            if (bgAlpha === 0) {
                bgAlpha = 0.3;
                bgOpacitySlider.value = 30;
                bgOpacityVal.textContent = '30%';
            }
            updateBodyBg();
        });
        bgColorPicker.addEventListener('change', updateBodyBg);

        bgOpacitySlider.addEventListener('input', () => {
            bgAlpha = parseInt(bgOpacitySlider.value) / 100;
            bgOpacityVal.textContent = bgOpacitySlider.value + '%';
            updateBodyBg();
        });

        const resetBgBtn = modal.querySelector('.xzg-reset-bg');
        if (resetBgBtn) {
            resetBgBtn.addEventListener('click', () => {
                bgColorPicker.value = '#000000';
                bgAlpha = 0;
                bgOpacitySlider.value = 0;
                bgOpacityVal.textContent = '0%';
                updateBodyBg();
            });
        }

        const pickerColor = (picker, alpha) => {
            const channels = picker.value.slice(1).match(/../g).map(channel => parseInt(channel, 16));
            return `rgba(${channels.join(',')},${alpha})`;
        };
        const readStyle = () => ({
            title: titleInput.value.trim(),
            fontSize: Number(fsR.value),
            colorHue: sel.h, colorSat: sel.s, colorLit: sel.l,
            effect: effectSel.value,
            effectSpeed: Number(spdR.value),
            borderWidth: Number(bwR.value),
            borderOpacity: Number(boR.value) / 100,
            headerBgColor: pickerColor(headerColorPicker, headerAlpha),
            bgColor: pickerColor(bgColorPicker, bgAlpha),
            titleColor: titleColorPicker.value,
            fadeEnabled: fadeToggle.dataset.checked === 'true',
            fadeInDuration: Number(fadeDurR.value),
            headerHidden: headerHiddenToggle?.dataset.checked === 'true',
            runButtonEnabled: runBtnToggle?.dataset.checked === 'true'
        });
        const applySettings = (targetGroup) => {
            Object.assign(targetGroup, readStyle());
            if (targetGroup.fadeOutDuration === undefined) targetGroup.fadeOutDuration = 0;

            // 快捷键自定义
            const sk = modal.querySelector('.xzg-set-shortcut').value.trim().toLowerCase();
            if (sk && sk.length === 1 && /[a-z]/.test(sk)) {
                this.shortcutKey = sk;
                localStorage.setItem('xzg_shortcut', sk);
                this._queueCloudSave();
            }

            // 视觉属性可能变化（标题/颜色/一键隐藏标题栏等），重建 header 使所有变化一次生效
            const el = this.groupEls[targetGroup.id];
            if (el) {
                this.rebuildGroupEl(targetGroup);
            }

            // 标记工作流已修改，触发保存
            this.syncGroupsToExtra();
            XZGGroup._groupGraph()?.setDirtyCanvas?.(true, true);
            XZGGroup._groupGraph()?.change?.();
        };

        const presetSlot = modal.querySelector('.xzg-preset-slot');
        const loadPreset = modal.querySelector('.xzg-preset-load');
        const presetStatus = modal.querySelector('.xzg-preset-status');
        const updatePresetStatus = (message) => {
            const saved = !!this.getGroupPresets()[Number(presetSlot.value)];
            loadPreset.disabled = !saved;
            loadPreset.style.opacity = saved ? '1' : '0.45';
            presetStatus.textContent = message ?? (saved ? '已保存，可载入' : '此配置尚未保存');
        };
        updatePresetStatus();
        presetSlot.addEventListener('change', () => updatePresetStatus());
        modal.querySelector('.xzg-preset-save').addEventListener('click', () => {
            const presets = this.getGroupPresets();
            presets[Number(presetSlot.value)] = readStyle();
            try {
                localStorage.setItem(GROUP_PRESETS_KEY, JSON.stringify(presets));
                updatePresetStatus('已保存当前配置');
            } catch (e) {
                updatePresetStatus('保存失败，浏览器存储不可用');
            }
        });
        loadPreset.addEventListener('click', () => {
            const preset = this.getGroupPresets()[Number(presetSlot.value)];
            if (!preset) return;
            const style = { ...DEFAULT_GROUP_STYLE, ...preset };
            const setValue = (control, value, event = 'input') => {
                control.value = value;
                control.dispatchEvent(new Event(event));
            };
            const setBackground = (picker, slider, color) => {
                const rgba = color.match(/^rgba\((\d+),(\d+),(\d+),([\d.]+)\)$/);
                if (!rgba) return;
                picker.value = '#' + rgba.slice(1, 4).map(channel => Number(channel).toString(16).padStart(2, '0')).join('');
                setValue(slider, Math.round(Number(rgba[4]) * 100));
            };
            titleInput.value = style.title;
            setValue(fsR, style.fontSize);
            setValue(titleColorPicker, style.titleColor);
            syncColorFromHSL(style.colorHue, style.colorSat, style.colorLit);
            setValue(effectSel, style.effect, 'change');
            setValue(spdR, style.effectSpeed);
            setValue(bwR, style.borderWidth);
            setValue(boR, Math.round(style.borderOpacity * 100));
            setValue(fadeDurR, style.fadeInDuration);
            for (const [toggle, enabled] of [
                [headerHiddenToggle, style.headerHidden],
                [runBtnToggle, style.runButtonEnabled],
                [fadeToggle, style.fadeEnabled],
            ]) {
                if (toggle && (toggle.dataset.checked === 'true') !== enabled) toggle.click();
            }
            setBackground(headerColorPicker, headerOpacitySlider, style.headerBgColor);
            setBackground(bgColorPicker, bgOpacitySlider, style.bgColor);
            updatePresetStatus('已载入，点击「应用」确认');
        });

        // 点击外部关闭（定义在按钮处理之前，确保 cleanupModal 捕获最新版本）
        modal.addEventListener('mousedown', e => e.stopPropagation());
        let closeOutFn = null;
        const cleanupModal = () => {
            if (closeOutFn) document.removeEventListener('mousedown', closeOutFn);
            if (hiddenPicker && hiddenPicker.parentNode) hiddenPicker.remove();
            if (titleColorPicker && titleColorPicker.parentNode) titleColorPicker.remove();
            if (modal.parentNode) modal.remove();
        };
        closeOutFn = e => { if (!modal.contains(e.target)) { revertSnapshot(); XZGGroup._groupGraph()?.setDirtyCanvas?.(true, true); cleanupModal(); } };
        setTimeout(() => document.addEventListener('mousedown', closeOutFn), 50);

        modal.querySelector('.xzg-set-cancel').addEventListener('click', () => {
            revertSnapshot();
            XZGGroup._groupGraph()?.setDirtyCanvas?.(true, true);
            cleanupModal();
        });
        modal.querySelector('.xzg-set-apply').addEventListener('click', () => {
            applySettings(group);
            cleanupModal();
        });

        // 应用到全部
        modal.querySelector('.xzg-set-apply-all').addEventListener('click', () => {
            const effect = modal.querySelector('.xzg-set-effect').value;
            const speed = parseInt(modal.querySelector('.xzg-set-speed').value) || 3;
            const fontSize = parseInt(modal.querySelector('.xzg-set-fontsize').value) || 20;
            const bw = parseInt(modal.querySelector('.xzg-set-borderwidth').value) || 2;
            const bo = (parseInt(modal.querySelector('.xzg-set-borderopacity').value) || 100) / 100;
            const fadeEnabled = fadeToggle.dataset.checked === 'true';
            const fadeInDuration = parseInt(fadeDurR.value) || 1000;
            const headerBgColor = (() => {
                const hex = headerColorPicker.value;
                const r = parseInt(hex.slice(1,3),16);
                const g = parseInt(hex.slice(3,5),16);
                const b = parseInt(hex.slice(5,7),16);
                return `rgba(${r},${g},${b},${headerAlpha})`;
            })();
            const bodyBgColor = (() => {
                const hex = bgColorPicker.value;
                const r = parseInt(hex.slice(1,3),16);
                const g = parseInt(hex.slice(3,5),16);
                const b = parseInt(hex.slice(5,7),16);
                return `rgba(${r},${g},${b},${bgAlpha})`;
            })();
            for (const [, g2] of Object.entries(this.groups)) {
                if (g2.id === gid) continue;
                g2.colorHue = sel.h; g2.colorSat = sel.s; g2.colorLit = sel.l;
                g2.effect = effect; g2.effectSpeed = speed; g2.fontSize = fontSize;
                g2.borderWidth = bw; g2.borderOpacity = bo;
                g2.headerBgColor = headerBgColor;
                g2.bgColor = bodyBgColor;
                g2.titleColor = titleColorPicker.value || '#FFD700';
                g2.fadeEnabled = fadeEnabled;
                g2.fadeInDuration = fadeInDuration;
                if (g2.fadeOutDuration === undefined) g2.fadeOutDuration = 0;
                this.updateGroupStyle(g2.id);
                const sc = app?.canvas?.ds?.scale || 1;
                const span = this.groupEls[g2.id]?.querySelector('.xzg-group-title-text');
                if (span) {
                    span.style.fontSize = (fontSize * sc) + 'px';
                    span.style.color = titleColorPicker.value || '#FFD700';
                }
                const header = this.groupEls[g2.id]?.querySelector('.xzg-group-header');
                if (header) header.style.background = headerBgColor;
            }
            // 标记工作流已修改
            XZGGroup._groupGraph()?.setDirtyCanvas?.(true, true);
            XZGGroup._groupGraph()?.change?.();
            this.syncGroupsToExtra();
            cleanupModal();
        });

        // 使用说明
        modal.querySelector('.xzg-set-help').addEventListener('click', (e) => {
            e.stopPropagation();
            const overlay = document.createElement('div');
            overlay.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:100%;z-index:100001;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.5);';
            const box = document.createElement('div');
            box.style.cssText = 'background:#2a2a2a;border:1px solid #555;border-radius:10px;padding:24px 32px;max-width:1000px;box-shadow:0 8px 32px rgba(0,0,0,0.6);color:#ddd;font-size:14px;line-height:2;font-family:Arial,sans-serif;';
            box.innerHTML = `<div style="font-size:16px;font-weight:bold;color:#FFD700;margin-bottom:10px;">小珠光编组功能使用说明</div>
<div style="color:#FFD700;font-weight:bold;">1、基本操作</div>
选中节点 → Ctrl+G：创建编组框，包含所选节点<br>
拖拽编组标题栏：移动编组位置（框体与框内节点一起移动）<br>
Ctrl+拖拽编组标题栏：仅移动框体，框内节点不跟随<br>
拖拽边框右下角：调整编组大小<br>
编组可嵌套：编组框可以包含其他更小的编组框<br>
<div style="color:#FFD700;font-weight:bold;margin-top:6px;">2、同级别反选模式</div>
2.1 点击标题栏左侧 1/5 区域，被点击的编组 开启，同一级别的其他编组全部 绕过<br>
2.2 点击标题栏右侧 1/5 区域，被点击的编组 绕过，同一级别的其他编组全部 开启<br>
2.3 普通点击标题栏：切换当前编组的绕过/开启状态；Ctrl 专用于「仅拖框体」，不触发绕过<br>
<div style="color:#FFD700;font-weight:bold;margin-top:6px;">3、锁定/解锁编组</div>
点击标题栏 🔒 锁图标：锁定/解锁当前编组（锁定后无法拖动和调整大小）<br>
Ctrl+鼠标左键 点击锁图标：一键锁定/解锁所有编组<br>
<div style="color:#FFD700;font-weight:bold;margin-top:6px;">4、执行框内节点</div>
按 F 执行当前编组框内的所有节点。在编组设置中开启「悬浮执行按钮」后，鼠标移入编组时也可点击右上角的按钮执行。新建编组时，悬浮按钮默认关闭。`;
            overlay.appendChild(box);
            document.body.appendChild(overlay);
            overlay.addEventListener('click', () => overlay.remove());
            box.addEventListener('click', (ev) => ev.stopPropagation());
        });


        // （closeOut 监听已在上面 cleanupModal 中统一管理）

        // 聚焦标题输入
        setTimeout(() => modal.querySelector('.xzg-set-title').focus(), 100);
    },

    /* ── 重命名 ── */
    startRename(gid, span) {
        const group = this.groups[gid];
        if (!group) return;
        const input = document.createElement('input');
        input.value = group.title;
        const sc = app?.canvas?.ds?.scale || 1;
        input.style.cssText = `color:${group.titleColor || '#FFD700'};font-size:${(group.fontSize||20)*sc}px;font-weight:400;background:rgba(0,0,0,0.8);border:1px solid rgba(255,215,0,0.5);border-radius:3px;padding:1px 4px;outline:none;width:120px;`;
        span.replaceWith(input);
        input.focus(); input.select();
        const done = () => {
            const newTitle = input.value.trim();
            group.title = newTitle;
            this.syncGroupsToExtra();
            if (!newTitle) {
                input.replaceWith(span);
                this.rebuildGroupEl(group);
                return;
            }
            const ns = document.createElement('span');
            ns.className = 'xzg-group-title-text';
            ns.style.cssText = `color:${group.titleColor || '#FFD700'};font-size:${(group.fontSize||20)*sc}px;font-weight:400;`;
            ns.textContent = group.title;
            input.replaceWith(ns);
        };
        input.addEventListener('blur', done);
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } if (e.key === 'Escape') { input.value = group.title; input.blur(); } });
    },

    /* ── 拖动框体（节点跟随，自动收纳框内节点）；frameOnly=true 时仅移动框体 ── */
    startDrag(gid, downEv, frameOnly = false) {
        const group = this.groups[gid];
        if (!group?.bounds) return;
        if (group.locked) return;
        const canvas = app?.canvas;
        const graph = XZGGroup._groupGraph();
        if (!canvas?.ds || !graph?._nodes) return;

        const scale = canvas.ds.scale || 1;
        const startX = downEv.clientX;
        const startY = downEv.clientY;
        const startBX = group.bounds.x;
        const startBY = group.bounds.y;
        const b = group.bounds;

        // 找到完全位于当前框体内部的子编组（仅限面积更小的编组，大控制小）
        const childGroups = [];
        const groupArea = b.w * b.h;
        for (const [otherGid, otherG] of Object.entries(this.groups)) {
            if (otherGid === gid) continue;
            const ob = otherG.bounds;
            if (!ob) continue;
            const otherArea = ob.w * ob.h;
            if (otherArea >= groupArea) continue; // 小不控制大
            if (this._isFullyContained(b, ob)) {
                childGroups.push(otherG);
            }
        }
        const childGroupIds = new Set(childGroups.map(g => g.id));

        // 收集所有中心点位于当前框体内的节点（多个框体能同时控制同一节点）
        const nodeStarts = [];
        const self = this;
        graph._nodes.forEach(n => {
            if (!n?.pos) return;
            if (self._isNodeCenterInBounds(n, b)) {
                nodeStarts.push({ node: n, x: n.pos[0], y: n.pos[1] });
            }
        });

        // 子编组：收集中心点落在当前框体内的节点（大框体外部的节点不受大框体控制）
        const childGroupData = childGroups.map(cg => ({
            group: cg,
            startX: cg.bounds.x,
            startY: cg.bounds.y,
            nodeStarts: cg.nodeIds.map(nid => {
                const n = graph._nodes.find(x => x.id === nid || x.id == nid);
                if (!n?.pos) return null;
                if (self._isNodeCenterInBounds(n, b)) {
                    return { node: n, x: n.pos[0], y: n.pos[1] };
                }
                return null;
            }).filter(Boolean)
        }));

        // 部分重叠编组（有重叠但未完全位于内部）：不移动编组框，只移动中心点落在当前编组内的节点
        // 只对面积比当前编组小的编组生效（大控制小，小不控制大）
        const partialOverlapNodes = [];
        const childSet = new Set(childGroupIds);
        for (const [otherGid, otherG] of Object.entries(this.groups)) {
            if (childSet.has(otherGid)) continue;
            const ob = otherG.bounds;
            if (!ob) continue;
            const otherArea = ob.w * ob.h;
            if (otherArea >= groupArea) continue;
            if (this._getOverlapRatio(b, ob) > 0 && !this._isFullyContained(b, ob)) {
                otherG.nodeIds.forEach(nid => {
                    const n = graph._nodes.find(x => x.id === nid || x.id == nid);
                    if (!n?.pos) return;
                    if (self._isNodeCenterInBounds(n, b)) {
                        partialOverlapNodes.push({ node: n, x: n.pos[0], y: n.pos[1] });
                    }
                });
            }
        }

        // 捕获编组框内箭头的初始位置快照，拖动时一起移动
        const arrowStarts = window.__xzg_getArrowStartsInBounds?.(b) || [];

        const onMove = e => {
            const dx = (e.clientX - startX) / scale;
            const dy = (e.clientY - startY) / scale;
            group.bounds.x = startBX + dx;
            group.bounds.y = startBY + dy;
            if (frameOnly) {
                // Ctrl+拖动：仅移动编组框，节点/子编组/箭头不跟随
                graph.setDirtyCanvas?.(true, true);
                return;
            }
            nodeStarts.forEach(s => { s.node.pos[0] = s.x + dx; s.node.pos[1] = s.y + dy; });
            // 子编组 bounds 及其所有节点一起跟随移动
            childGroupData.forEach(cg => {
                cg.group.bounds.x = cg.startX + dx;
                cg.group.bounds.y = cg.startY + dy;
                cg.nodeStarts.forEach(s => { s.node.pos[0] = s.x + dx; s.node.pos[1] = s.y + dy; });
            });
            // 部分重叠编组中完全落在大边框内的节点也跟随移动
            partialOverlapNodes.forEach(s => { s.node.pos[0] = s.x + dx; s.node.pos[1] = s.y + dy; });
            // 编组框内的箭头跟随移动
            if (arrowStarts.length > 0) {
                window.__xzg_applyArrowStarts?.(arrowStarts, dx, dy);
            }
            graph.setDirtyCanvas?.(true, true);
        };
        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            self.syncGroupsToExtra();
            graph.change?.();
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    },

    /* ── 调整大小 ── */
    getGroupFitTarget() {
        const hovered = this.getGroupAtMouse();
        const selection = new Set(Object.values(app.canvas?.selected_nodes || {}));
        const selectedNodes = (this._groupGraph()?._nodes || []).filter(node =>
            (selection.has(node) || node.selected) && this._getNodeCenter(node));
        if (selectedNodes.length < 2) return { gid: hovered, selectedNodes: [] };

        let gid = hovered;
        let bestCount = 0;
        let bestArea = Infinity;
        for (const [id, group] of Object.entries(this.groups)) {
            const bounds = group.bounds;
            if (!bounds) continue;
            const count = selectedNodes.filter(node => this._isNodeCenterInBounds(node, bounds)).length;
            const area = bounds.w * bounds.h;
            if (count > 0 && (count > bestCount ||
                (count === bestCount && (id === hovered || (gid !== hovered && area < bestArea))))) {
                gid = id;
                bestCount = count;
                bestArea = area;
            }
        }
        return { gid, selectedNodes };
    },

    fitGroupToNodes(gid, selectedNodes = []) {
        const group = this.groups[gid];
        if (!group?.bounds || group.locked) return;

        const nodes = new Set([...this.getGroupNodes(gid), ...selectedNodes]);
        if (!nodes.size) return;

        let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
        for (const node of nodes) {
            const [x, y, width, height] = node.boundingRect;
            left = Math.min(left, x);
            top = Math.min(top, y);
            right = Math.max(right, x + width);
            bottom = Math.max(bottom, y + height);
        }
        const padding = 20;
        const topPadding = padding + 18; // 标题栏占用 18 个画布单位
        group.bounds = {
            x: left - padding,
            y: top - topPadding,
            w: Math.max(120, right - left + padding * 2),
            h: Math.max(44, bottom - top + topPadding + padding),
        };
        if (selectedNodes.length) this.syncNodeMembership(group, group.bounds);
        const graph = this._groupGraph();
        this.syncGroupsToExtra();
        graph?.setDirtyCanvas?.(true, true);
        graph?.change?.();
    },

    startResize(gid, downEv) {
        const group = this.groups[gid];
        if (!group?.bounds) return;
        if (group.locked) return;

        const canvas = app?.canvas;
        if (!canvas?.ds) return;

        const scale = canvas.ds.scale || 1;
        const startX = downEv.clientX;
        const startY = downEv.clientY;
        const startW = group.bounds.w;
        const startH = group.bounds.h;

        const self = this;
        const onMove = e => {
            const dx = (e.clientX - startX) / scale;
            const dy = (e.clientY - startY) / scale;
            group.bounds.w = Math.max(120, startW + dx);
            group.bounds.h = Math.max(44, startH + dy);
            XZGGroup._groupGraph()?.setDirtyCanvas?.(true, true);
        };
        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            self.syncGroupsToExtra();
            XZGGroup._groupGraph()?.change?.();
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    },

    /* ── 锁定/解锁 ── */
    toggleLock(gid) {
        const g = this.groups[gid];
        if (!g) return;
        g.locked = !g.locked;
        this.updateGroupStyle(gid);
        this.syncGroupsToExtra();
    },

    /* ── 全部锁定/解锁（Ctrl+点击锁图标）── */
    toggleLockAll(gid) {
        const g = this.groups[gid];
        if (!g) return;
        const targetLocked = !g.locked; // 以当前编组状态的反值作为目标
        for (const id of Object.keys(this.groups)) {
            this.groups[id].locked = targetLocked;
            this.updateGroupStyle(id);
        }
        this.syncGroupsToExtra();
    },

    /* ── 样式更新 ── */
    updateGroupStyle(gid) {
        const el = this.groupEls[gid];
        const g = this.groups[gid];
        if (!el || !g) return;
        const scale = app?.canvas?.ds?.scale || 1;
        const hasEffect = g.effect && g.effect !== 'none';
        const refs = this._ensureRefs(el);
        const bw = (g.borderWidth || 2) * scale;
        const bo = g.borderOpacity ?? 1;

        if (g.bypassed) {
            el.style.border = `${bw}px solid hsla(280,60%,55%,${bo})`;
            el.style.boxShadow = 'none';
            el.style.borderImage = 'none';
            el.style.background = 'transparent';
            if (refs.title) refs.title.style.color = 'hsla(280,60%,65%,0.85)';
            if (refs.delBtn) refs.delBtn.style.color = `hsla(280,60%,65%,${bo * 0.8})`;
            if (refs.rpath) refs.rpath.setAttribute('stroke', `hsla(280,60%,55%,${bo})`);
            if (refs.leftFifth) refs.leftFifth.style.borderRightColor = 'hsla(280,60%,65%,0.2)';
            if (refs.leftFifthIcon) refs.leftFifthIcon.style.color = 'hsla(280,60%,65%,0.35)';
            if (refs.rightFifth) refs.rightFifth.style.borderLeftColor = 'hsla(280,60%,65%,0.2)';
            if (refs.rightFifthIcon) refs.rightFifthIcon.style.color = 'hsla(280,60%,65%,0.35)';
            if (refs.lockBtn) refs.lockBtn.style.color = g.locked ? '#f44336' : 'hsla(280,60%,65%,0.35)';
            if (refs.fitBtn) refs.fitBtn.style.color = 'hsla(280,60%,65%,0.8)';
        } else {
            const h = g.colorHue ?? 48;
            const s = g.colorSat ?? 100;
            const l = g.colorLit ?? 55;
            if (!hasEffect) el.style.border = `${bw}px solid hsla(${h},${s}%,${l}%,${bo})`;
            el.style.background = 'transparent';
            if (refs.title) {
                if (!hasEffect) {
                    refs.title.style.color = g.titleColor || '#FFD700';
                }
            }
            if (refs.leftFifth) refs.leftFifth.style.borderRightColor = g.headerHidden ? 'transparent' : `hsla(${h},${s}%,${l}%,0.2)`;
            if (refs.leftFifthIcon) refs.leftFifthIcon.style.color = g.headerHidden ? 'transparent' : `hsla(${h},${s}%,${l}%,0.45)`;
            if (refs.rightFifth) refs.rightFifth.style.borderLeftColor = g.headerHidden ? 'transparent' : `hsla(${h},${s}%,${l}%,0.2)`;
            if (refs.rightFifthIcon) refs.rightFifthIcon.style.color = g.headerHidden ? 'transparent' : `hsla(${h},${s}%,${l}%,0.45)`;
            if (refs.delBtn) refs.delBtn.style.color = `hsla(${h},${s}%,${l}%,${Math.min(bo + 0.1, 1)})`;
            if (refs.rpath) refs.rpath.setAttribute('stroke', `hsla(${h},${s}%,${l}%,${bo})`);
            if (refs.lockBtn) refs.lockBtn.style.color = g.locked ? '#f44336' : `hsla(${h},${s}%,${l}%,0.35)`;
            if (refs.fitBtn) refs.fitBtn.style.color = `hsla(${h},${s}%,${l}%,0.8)`;
        }
        // 锁定状态：更新调整手柄光标
        const rh = el.querySelector('.xzg-resize-handle');
        if (rh) { rh.style.cursor = g.locked ? 'default' : 'nwse-resize'; rh.style.opacity = g.locked ? '0.2' : '0.6'; }
        if (refs.fitBtn) {
            refs.fitBtn.disabled = !!g.locked;
            refs.fitBtn.style.cursor = g.locked ? 'default' : 'pointer';
            refs.fitBtn.style.opacity = g.locked ? '0.35' : '1';
        }
    },

    rebuildAllEls() {
        for (const el of Object.values(this.groupEls)) {
            delete el._xzgRefs;
            el?.parentElement?.removeChild(el);
        }
        this.groupEls = {};
        for (const id of Object.keys(this.groups)) this.renderGroup(id);
    },

    rebuildGroupEl(group) {
        const el = this.groupEls[group.id];
        if (el) {
            delete el._xzgRefs;
            el?.parentElement?.removeChild(el);
            delete this.groupEls[group.id];
        }
        this.renderGroup(group.id);
    },

    /* ── 编组开关面板 ── */
    showTogglePanel() {
        const self = this;
        // 已存在则关闭
        if (this._togglePanel) {
            this._closeTogglePanel();
            return;
        }

        // 如果恢复动画正在运行，立即完成（防止快速重新打开导致保存中途位置）
        if (this._canvasMoveAnim) {
            cancelAnimationFrame(this._canvasMoveAnim);
            this._canvasMoveAnim = null;
            if (this._restoreTarget && canvas?.ds) {
                canvas.ds.offset[0] = this._restoreTarget[0];
                canvas.ds.offset[1] = this._restoreTarget[1];
                canvas.setDirty?.(true, true);
                if (typeof canvas.draw === "function") canvas.draw();
            }
        }

        // 保存打开前的画布位置，用于关闭时恢复
        const canvas = app?.canvas;
        if (canvas?.ds) {
            this._savedCanvasOffset = [canvas.ds.offset[0], canvas.ds.offset[1]];
            this._savedCanvasScale = canvas.ds.scale;
        } else {
            this._savedCanvasOffset = null;
        }

        // 树形排序：父组紧跟其子组（DFS 顺序，父在前子在后）
        const allEntries = Object.entries(this.groups)
            .filter(([_, g]) => g.nodeIds && g.nodeIds.length > 0);
        if (allEntries.length === 0) return;

        // 缓存每个编组的子编组列表
        const childrenMap = {};
        const topLevelGids = [];
        for (const [gid] of allEntries) {
            const pid = this._findParentGroup(gid);
            if (pid) {
                if (!childrenMap[pid]) childrenMap[pid] = [];
                childrenMap[pid].push(gid);
            } else {
                topLevelGids.push(gid);
            }
        }
        // 顶层编组按标题排序
        topLevelGids.sort((a, b) => (this.groups[a].title || '').localeCompare(this.groups[b].title || '', 'zh-CN'));
        // 子编组也按标题排序
        for (const k of Object.keys(childrenMap)) {
            childrenMap[k].sort((a, b) => (this.groups[a].title || '').localeCompare(this.groups[b].title || '', 'zh-CN'));
        }
        // DFS 遍历，父组紧跟其子组
        const orderedGids = [];
        const visited = new Set();
        const walk = (gid) => {
            if (visited.has(gid)) return;
            visited.add(gid);
            orderedGids.push(gid);
            const kids = childrenMap[gid] || [];
            kids.forEach(walk);
        };
        topLevelGids.forEach(walk);
        // 处理孤儿（理论上不会有，兜底）
        for (const [gid] of allEntries) {
            if (!visited.has(gid)) orderedGids.push(gid);
        }
        const groupList = orderedGids.map(gid => [gid, this.groups[gid]]);

        const panel = document.createElement("div");
        panel.id = "xzg-group-toggle-panel";
        // 读取上次拖动位置，无记录则默认屏幕中间
        let savedPos = null;
        try { savedPos = JSON.parse(localStorage.getItem('xzg_toggle_panel_pos') || 'null'); } catch(e) {}
        const PANEL_W = 285; // 面板预估宽度，用于居中计算
        const PANEL_H = 420; // 面板预估高度，用于居中计算
        const posLeft = savedPos?.left ?? Math.round(window.innerWidth / 2 - PANEL_W / 2);
        const posTop = savedPos?.top ?? Math.round(window.innerHeight / 2 - PANEL_H / 2);
        const startPos = xzgClampPanelToCanvas({ offsetWidth: PANEL_W, offsetHeight: PANEL_H }, posLeft, posTop);
        panel.style.cssText = `
            position: fixed; left:${startPos.left}px; top:${startPos.top}px; z-index: 100001;
            background: var(--comfy-menu-bg, #1e1e1e);
            border: 1px solid var(--border-color, #333);
            border-radius: 10px; padding: 10px 12px;
            box-shadow: 0 8px 32px rgba(0,0,0,0.5);
            font-size: 14px; color: var(--input-text, #ddd);
            min-width: 240px; max-width: 375px; max-height: 80vh;
            display: flex; flex-direction: column; gap: 8px;
            user-select: none; -webkit-user-select: none;
            animation: xzgPanelFadeIn 0.2s ease-out;
        `;

        // 标题栏 + 快捷按钮（合并为一行，更紧凑）
        const header = document.createElement("div");
        header.style.cssText = "display:flex;align-items:center;gap:10px;padding:2px 4px;";
        header.innerHTML = `<span style="font-weight:bold;color:#dcc85b;font-size:15px;white-space:nowrap;">📦 ${xzgT('编组开关','Group Toggles')}</span>`;
        // 快捷键显示与设置按钮（点击可自定义快捷键），放在标题栏最右侧
        const shortcutTip = document.createElement("span");
        shortcutTip.style.cssText = "font-size:11px;opacity:0.6;cursor:pointer;text-decoration:underline dotted;margin-left:auto;";
        const updateShortcutTip = () => {
            const ts = self.toggleShortcut || { key: 'b', ctrl: false, alt: false, shift: false, meta: false };
            const parts = [];
            if (ts.ctrl) parts.push('Ctrl');
            if (ts.alt) parts.push('Alt');
            if (ts.shift) parts.push('Shift');
            if (ts.meta) parts.push('Meta');
            parts.push(ts.key.toUpperCase());
            shortcutTip.textContent = xzgT('快捷键','Shortcut') + ': ' + parts.join('+');
        };
        updateShortcutTip();
        shortcutTip.title = xzgT('点击设置快捷键','Click to set shortcut');
        shortcutTip.addEventListener('click', () => self.showToggleShortcutDialog());
        header.appendChild(shortcutTip);

        // 全部开启、全部绕过：金色边框 + 金色文字（无底色）
        const btnStyle = "padding:4px 10px;border:1px solid #dcc85b;border-radius:6px;cursor:pointer;font-size:12px;text-align:center;background:transparent;color:#dcc85b;line-height:1.4;box-sizing:border-box;";
        const allOnBtn = document.createElement("div");
        allOnBtn.textContent = xzgT('全部开启','All Active');
        allOnBtn.style.cssText = btnStyle;
        const allOffBtn = document.createElement("div");
        allOffBtn.textContent = xzgT('全部绕过','All Bypass');
        allOffBtn.style.cssText = btnStyle;

        // ── Tab 切换：「编组列表」（主）|「隐藏组」：无边框，白色文字，无底色 ──
        let currentTab = 'main'; // 'main' 或 'hidden'
        // 基础 tab 样式：无边框、无背景、白色文字
        const tabBtnStyle = "padding:4px 10px;border:none;border-radius:0;cursor:pointer;font-size:13px;text-align:center;line-height:1.4;box-sizing:border-box;white-space:nowrap;background:transparent;color:#ffffff;letter-spacing:0.5px;";
        // 激活态：当前选中 tab 下划线/加粗高亮（无边框无底色前提下的视觉区分）
        const tabActiveStyle = ";font-weight:bold;border-bottom:2px solid #dcc85b;color:#ffffff;padding-bottom:2px;";
        // 未激活态：降半透明，纯文本样式
        const tabInactiveStyle = ";opacity:0.75;";
        const tabMain = document.createElement("div");
        tabMain.textContent = xzgT('编组列表','Groups');
        tabMain.style.cssText = tabBtnStyle + tabActiveStyle;
        const tabHidden = document.createElement("div");
        const countHidden = () => Object.values(self.groups).filter(g => g && g.nodeIds && g.nodeIds.length > 0 && !!g.hidden).length;
        const syncTabLabels = () => {
            const hc = countHidden();
            tabMain.textContent = xzgT('编组列表','Groups');
            tabHidden.textContent = xzgT('隐藏组','Hidden') + (hc > 0 ? ` (${hc})` : '');
            tabMain.style.cssText = tabBtnStyle + (currentTab === 'main' ? tabActiveStyle : tabInactiveStyle);
            tabHidden.style.cssText = tabBtnStyle + (currentTab === 'hidden' ? tabActiveStyle : tabInactiveStyle);
        };
        syncTabLabels();
        tabMain.addEventListener('click', () => { currentTab = 'main'; syncTabLabels(); rebuildList(); });
        tabHidden.addEventListener('click', () => { currentTab = 'hidden'; syncTabLabels(); rebuildList(); });

        // 第 1 行：Tab 切换（编组列表 | 隐藏组）居中显示，独立一行
        const tabRow = document.createElement("div");
        tabRow.style.cssText = "display:flex;align-items:center;justify-content:center;gap:10px;padding:0 4px 2px 4px;";
        tabRow.appendChild(tabMain);
        tabRow.appendChild(tabHidden);

        // 分割线：Tab 行 与 按钮行 之间加横向分割线（全宽 1px，半透明金色）
        const divider = document.createElement("div");
        divider.style.cssText = "height:1px;flex-shrink:0;background:linear-gradient(90deg, transparent, rgba(220,200,91,0.35), transparent);margin:2px 0 4px 0;";

        // 第 2 行：操作按钮（全部开启 | 全部绕过）另起一行，靠左，紧凑
        const btnRow = document.createElement("div");
        btnRow.style.cssText = "display:flex;align-items:center;gap:8px;padding:0 4px;";
        btnRow.appendChild(allOnBtn);
        btnRow.appendChild(allOffBtn);

        panel.appendChild(header);
        panel.appendChild(tabRow);
        panel.appendChild(divider);
        panel.appendChild(btnRow);

        // 编组列表
        const listContainer = document.createElement("div");
        listContainer.style.cssText = "display:flex;flex-direction:column;gap:4px;overflow-y:auto;max-height:50vh;";
        panel.appendChild(listContainer);

        // 辅助：根据当前 tab 筛选 + 重新排序（重走 DFS，保持父子顺序）
        const getFilteredOrderedGids = () => {
            const allEntries = Object.entries(self.groups)
                .filter(([_, g]) => g.nodeIds && g.nodeIds.length > 0);
            const childrenMap = {};
            const topLevelGids = [];
            for (const [gid] of allEntries) {
                const pid = self._findParentGroup(gid);
                if (pid) {
                    if (!childrenMap[pid]) childrenMap[pid] = [];
                    childrenMap[pid].push(gid);
                } else {
                    topLevelGids.push(gid);
                }
            }
            topLevelGids.sort((a, b) => (self.groups[a].title || '').localeCompare(self.groups[b].title || '', 'zh-CN'));
            for (const k of Object.keys(childrenMap)) {
                childrenMap[k].sort((a, b) => (self.groups[a].title || '').localeCompare(self.groups[b].title || '', 'zh-CN'));
            }
            const orderedGids = [];
            const visited = new Set();
            const walk = (gid) => {
                if (visited.has(gid)) return;
                visited.add(gid);
                orderedGids.push(gid);
                const kids = childrenMap[gid] || [];
                kids.forEach(walk);
            };
            topLevelGids.forEach(walk);
            for (const [gid] of allEntries) if (!visited.has(gid)) orderedGids.push(gid);
            // 按 tab 过滤：
            //   main tab：显示所有 hidden===false 的组（父隐藏时，子在主列表也显示？用户要求隐藏后不在列表里显示
            //   —— 按标题要求："该组不在编组列表里显示"，所以严格按单组 g.hidden 判断）
            return orderedGids.filter(gid => currentTab === 'main' ? !self.groups[gid].hidden : !!self.groups[gid].hidden);
        };

        const rebuildList = () => {
            while (listContainer.firstChild) listContainer.removeChild(listContainer.firstChild);
            toggleItems.length = 0;

            const filteredGids = getFilteredOrderedGids();
            if (filteredGids.length === 0) {
                const empty = document.createElement("div");
                empty.style.cssText = "padding:16px;text-align:center;font-size:12px;opacity:0.55;";
                empty.textContent = currentTab === 'main'
                    ? xzgT('暂无编组，或全部已隐藏', 'No groups visible')
                    : xzgT('暂无隐藏编组', 'No hidden groups');
                listContainer.appendChild(empty);
                return;
            }

            for (let idx = 0; idx < filteredGids.length; idx++) {
                const gid = filteredGids[idx];
                const g = self.groups[gid];
                if (!g) continue;
                const depth = self._getGroupDepth(gid);
                const isBypassed = g.bypassed;
                const hhue = g.colorHue ?? 48;
                const ssat = g.colorSat ?? 100;
                const llit = g.colorLit ?? 55;

                const item = document.createElement("div");
                item.style.cssText = `
                    display:flex;align-items:center;gap:8px;padding:8px 10px;
                    border-radius:6px;cursor:pointer;
                    padding-left:${10 + depth * 16}px;
                    transition: background 0.15s;
                `;
                item.addEventListener("mouseenter", () => {
                    item.style.background = 'rgba(255,255,255,0.06)';
                    self._flashGroup(gid, item);
                });
                item.addEventListener("mouseleave", () => { item.style.background = ''; self._stopFlashGroup(); });

                // 竖杠组（层级指示，数量=depth+1）
                const bars = document.createElement("div");
                bars.style.cssText = "display:flex;align-items:center;gap:3px;height:14px;flex-shrink:0;";
                const barCount = depth + 1;
                for (let i = 0; i < barCount; i++) {
                    const bar = document.createElement("div");
                    bar.style.cssText = `width:4px;height:100%;border-radius:1px;background:#dcc85b;`;
                    bars.appendChild(bar);
                }

                // 👁️ 图标（主 tab）：点击把当前组移到隐藏 tab
                //     ↩️ 恢复图标（隐藏 tab）：点击移回主 tab
                const iconBtn = document.createElement("div");
                iconBtn.style.cssText = `
                    width:22px;height:22px;flex-shrink:0;
                    display:flex;align-items:center;justify-content:center;
                    font-size:14px;border-radius:5px;
                    border:1px solid transparent;
                    transition:all 0.15s;cursor:pointer;
                    user-select:none;
                `;
                const syncIcon = () => {
                    if (currentTab === 'main') {
                        iconBtn.textContent = '👁️';
                        iconBtn.title = xzgT('隐藏该编组', 'Hide this group');
                        iconBtn.style.color = '';
                    } else {
                        iconBtn.textContent = '↩️';
                        iconBtn.title = xzgT('恢复编组到主列表', 'Restore group to main list');
                    }
                };
                syncIcon();
                iconBtn.addEventListener("mouseenter", () => {
                    iconBtn.style.background = 'rgba(220,200,91,0.18)';
                    iconBtn.style.borderColor = 'rgba(220,200,91,0.5)';
                });
                iconBtn.addEventListener("mouseleave", () => {
                    iconBtn.style.background = '';
                    iconBtn.style.borderColor = 'transparent';
                });
                iconBtn.addEventListener("click", (ev) => {
                    ev.stopPropagation();
                    // 切换 hidden
                    g.hidden = !g.hidden;
                    self.syncGroupsToExtra();
                    XZGGroup._groupGraph()?.setDirtyCanvas?.(true, true);
                    XZGGroup._groupGraph()?.change?.();
                    // 若主 tab 父被隐藏且 currentTab 仍为 main，子组是否仍隐藏也跟随父？
                    //   —— 用户要求是「该组不在主列表显示」，所以只动当前组的 hidden。
                    syncTabLabels();
                    rebuildList();
                });

                // 标题
                const label = document.createElement("div");
                label.style.cssText = "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;";
                label.textContent = g.title || xzgT('未命名','Untitled');
                label.title = g.title || '';

                // 开关（仅在主 tab 可操作；隐藏 tab 也保留显示，方便预览，但点击不生效，用视觉弱化）
                const toggle = document.createElement("div");
                const updateToggle = (bypassed) => {
                    const on = !bypassed;
                    toggle.style.cssText = `
                        width:36px;height:20px;border-radius:10px;flex-shrink:0;
                        background:#353535;
                        position:relative;transition:background 0.2s;
                    `;
                    toggle.innerHTML = `<div style="
                        position:absolute;top:3px;left:${on ? '19px' : '3px'};
                        width:14px;height:14px;border-radius:50%;background:${bypassed ? '#a855f7' : '#dcc85b'};
                        transition:left 0.2s;
                    "></div>`;
                    bars.querySelectorAll(':scope > div').forEach(b => b.style.background = '#dcc85b');
                    label.style.color = bypassed ? 'hsla(280,60%,65%,0.9)' : '';
                    label.style.textDecoration = bypassed ? 'line-through' : '';
                    label.style.textDecorationColor = bypassed ? '#FF4444' : '';
                    label.style.textDecorationThickness = bypassed ? '1px' : '';
                    if (currentTab === 'hidden') {
                        // 隐藏 tab 下，开关禁用视觉（降透明度），并阻止点击冒泡的 bypass 切换
                        toggle.style.opacity = '0.45';
                        toggle.style.pointerEvents = 'none';
                    }
                };
                updateToggle(isBypassed);

                item.addEventListener("click", (ev) => {
                    if (currentTab === 'hidden') return; // 隐藏 tab 不触发 bypass 切换
                    self.toggleBypass(gid);
                    // 更新所有子编组的开关状态（层级联动）
                    const childIds = self._collectChildGroups(gid).filter(id => id !== gid);
                    const allIds = [gid, ...childIds];
                    toggleItems.forEach(({ gid: tgid, updateToggle: ut }) => {
                        if (allIds.includes(tgid)) {
                            ut(self.groups[tgid]?.bypassed);
                        }
                    });
                });

                // 防止用户直接点 toggle 时又触发外层（保持与之前一致）
                toggle.addEventListener("click", (ev) => {
                    ev.stopPropagation();
                    item.dispatchEvent(new MouseEvent("click", { bubbles: false }));
                });

                item.appendChild(bars);
                item.appendChild(iconBtn);
                item.appendChild(label);
                item.appendChild(toggle);
                listContainer.appendChild(item);
                toggleItems.push({ gid, updateToggle });
            }
        };

        const toggleItems = [];
        rebuildList();

        // 全部开启 / 全部绕过：作用范围 = 当前 tab 里的编组
        allOnBtn.addEventListener("click", () => {
            const filteredGids = getFilteredOrderedGids();
            filteredGids.forEach(gid => {
                const g = self.groups[gid];
                if (g && g.bypassed) self.toggleBypass(gid);
            });
            toggleItems.forEach(({ gid, updateToggle }) => {
                updateToggle(self.groups[gid]?.bypassed);
            });
        });

        allOffBtn.addEventListener("click", () => {
            const filteredGids = getFilteredOrderedGids();
            filteredGids.forEach(gid => {
                const g = self.groups[gid];
                if (g && !g.bypassed) self.toggleBypass(gid);
            });
            toggleItems.forEach(({ gid, updateToggle }) => {
                updateToggle(self.groups[gid]?.bypassed);
            });
        });

        // 面板可拖拽（整个标题栏区域含面板顶部 padding 均可拖动）
        let dragging = false, dragOX = 0, dragOY = 0;
        header.style.cursor = 'move';
        const onMove = (e) => {
            if (!dragging) return;
            let newLeft = e.clientX - dragOX;
            let newTop = e.clientY - dragOY;
            // 限制在画布可视区域：不要盖住左侧的「工作流管理器」侧栏和顶栏
            const clamped = xzgClampPanelToCanvas(panel, newLeft, newTop);
            panel.style.left = `${clamped.left}px`;
            panel.style.top = `${clamped.top}px`;
            panel.style.right = 'auto';
        };
        const onUp = () => {
            if (!dragging) return;
            dragging = false;
            // 保存拖动位置到 localStorage，下次弹出时使用
            try {
                localStorage.setItem('xzg_toggle_panel_pos', JSON.stringify({
                    left: parseInt(panel.style.left),
                    top: parseInt(panel.style.top)
                }));
                this._queueCloudSave();
            } catch(e) {}
            document.removeEventListener("mousemove", onMove);
            document.removeEventListener("mouseup", onUp);
        };
        // 拖动区域：面板本身（排除快捷按钮、Tab、分割线、编组列表区域）
        panel.addEventListener("mousedown", (e) => {
            if (allOnBtn.contains(e.target) || allOffBtn.contains(e.target)
             || tabMain.contains(e.target) || tabHidden.contains(e.target)
             || divider.contains(e.target)
             || listContainer.contains(e.target)
             || shortcutTip.contains(e.target)) return;
            dragging = true;
            dragOX = e.clientX - panel.offsetLeft;
            dragOY = e.clientY - panel.offsetTop;
            e.preventDefault();
            document.addEventListener("mousemove", onMove);
            document.addEventListener("mouseup", onUp);
        });

        // 恢复上次保存的宽度
        const savedWidth = localStorage.getItem('xzg_toggle_panel_width');
        if (savedWidth) {
            panel.style.width = `${savedWidth}px`;
            panel.style.minWidth = 'unset';
            panel.style.maxWidth = 'unset';
        }

        document.body.appendChild(panel);

        // 面板挂载后再按真实尺寸夹一次；侧栏开合/窗口缩放会改变画布大小，
        // 用 ResizeObserver 跟着把面板拉回画布内，避免压在侧栏上。
        requestAnimationFrame(() => {
            if (!panel.isConnected) return;
            const fit = xzgClampPanelToCanvas(panel, parseInt(panel.style.left), parseInt(panel.style.top));
            panel.style.left = `${fit.left}px`;
            panel.style.top = `${fit.top}px`;
            try {
                if (panel._xzgClampObserver) panel._xzgClampObserver.disconnect();
                const target = app.canvas?.canvas;
                if (target && typeof ResizeObserver === 'function') {
                    panel._xzgClampObserver = new ResizeObserver(() => {
                        if (!panel.isConnected) return;
                        const next = xzgClampPanelToCanvas(panel, parseInt(panel.style.left), parseInt(panel.style.top));
                        panel.style.left = `${next.left}px`;
                        panel.style.top = `${next.top}px`;
                    });
                    panel._xzgClampObserver.observe(target);
                }
            } catch (e) {}
        });

        // 添加宽度拖动手柄
        const resizer = document.createElement("div");
        resizer.style.cssText = "width:6px;height:100%;position:absolute;right:0;top:0;cursor:ew-resize;z-index:100002;";
        panel.appendChild(resizer);

        let isResizing = false;
        resizer.addEventListener("pointerdown", (e) => {
            e.preventDefault();
            isResizing = true;
            const startX = e.clientX;
            const startWidth = panel.offsetWidth;
            const onMove = (e) => {
                if (!isResizing) return;
                const delta = e.clientX - startX;
                const newWidth = Math.max(200, startWidth + delta);
                panel.style.width = `${newWidth}px`;
                panel.style.minWidth = "unset";
                panel.style.maxWidth = "unset";
            };
            const onUp = () => {
                isResizing = false;
                document.removeEventListener("pointermove", onMove);
                document.removeEventListener("pointerup", onUp);
                localStorage.setItem('xzg_toggle_panel_width', panel.offsetWidth);
                this._queueCloudSave();
            };
            document.addEventListener("pointermove", onMove);
            document.addEventListener("pointerup", onUp);
        });

        // 鼠标离开面板时恢复画布位置
        panel.addEventListener("mouseleave", () => {
            self._stopFlashGroup();
            self._restoreCanvasPosition();
        });

        this._togglePanel = panel;

        // 点击画布空白关闭面板
        const closeHandler = (e) => {
            if (panel.contains(e.target)) return;
            if (e.target.closest(".comfy-node")) return;
            if (e.target.closest(".xzg-menu")) return;
            // 点击画布空白区域（包括 canvas、litegraph 背景等）关闭
            self._closeTogglePanel();
        };
        this._togglePanelCloseHandler = closeHandler;
        setTimeout(() => {
            document.addEventListener("pointerdown", closeHandler, true);
        }, 100);

        // Escape 关闭
        const escHandler = (e) => {
            if (e.key === 'Escape') {
                self._closeTogglePanel();
            }
        };
        this._togglePanelEscHandler = escHandler;
        document.addEventListener("keydown", escHandler);
    },

    _getGroupDepth(gid) {
        let depth = 0;
        let current = gid;
        const visited = new Set();
        while (current && !visited.has(current)) {
            visited.add(current);
            const parent = this._findParentGroup(current);
            if (!parent) break;
            depth++;
            current = parent;
        }
        return depth;
    },

    _restoreCanvasPosition() {
        if (!this._savedCanvasOffset) return;
        const canvas = app?.canvas;
        if (!canvas?.ds) return;
        const targetOX = this._savedCanvasOffset[0];
        const targetOY = this._savedCanvasOffset[1];
        this._restoreTarget = [targetOX, targetOY];
        const startOX = canvas.ds.offset[0];
        const startOY = canvas.ds.offset[1];
        if (Math.abs(startOX - targetOX) > 0.5 || Math.abs(startOY - targetOY) > 0.5) {
            if (this._canvasMoveAnim) { cancelAnimationFrame(this._canvasMoveAnim); this._canvasMoveAnim = null; }
            const animDuration = 700;
            const animStart = performance.now();
            const animateMove = (now) => {
                const t = Math.min((now - animStart) / animDuration, 1);
                const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
                canvas.ds.offset[0] = startOX + (targetOX - startOX) * ease;
                canvas.ds.offset[1] = startOY + (targetOY - startOY) * ease;
                canvas.setDirty?.(true, true);
                if (typeof canvas.draw === "function") canvas.draw();
                if (t < 1) {
                    this._canvasMoveAnim = requestAnimationFrame(animateMove);
                } else {
                    this._canvasMoveAnim = null;
                }
            };
            this._canvasMoveAnim = requestAnimationFrame(animateMove);
        }
        },

    _closeTogglePanel() {
        if (this._togglePanel) {
            try { this._togglePanel._xzgClampObserver?.disconnect(); } catch (e) {}
            this._togglePanel.remove();
            this._togglePanel = null;
        }
        if (this._togglePanelCloseHandler) {
            document.removeEventListener("pointerdown", this._togglePanelCloseHandler, true);
            this._togglePanelCloseHandler = null;
        }
        if (this._togglePanelEscHandler) {
            document.removeEventListener("keydown", this._togglePanelEscHandler);
            this._togglePanelEscHandler = null;
        }
        this._stopFlashGroup();
        this._restoreCanvasPosition();
        this._savedCanvasOffset = null;
    },

    /* ── 编组开关面板快捷键 ── */
    getToggleShortcut() {
        try {
            const stored = localStorage.getItem('xzg_toggle_shortcut');
            if (stored) {
                const sc = JSON.parse(stored);
                if (sc && sc.key) return sc;
            }
        } catch (e) {}
        return { key: 'b', ctrl: false, alt: false, shift: false, meta: false };
    },

    saveToggleShortcut(shortcut) {
        localStorage.setItem('xzg_toggle_shortcut', JSON.stringify(shortcut));
        this.toggleShortcut = shortcut;
        this._queueCloudSave();
    },

    showToggleShortcutDialog() {
        const self = this;
        let pendingShortcut = null;
        const dialog = document.createElement("div");
        dialog.className = "xzg-dialog-overlay";
        // 无遮罩底色，与编组开关面板风格一致
        dialog.style.cssText = "background:transparent;";
        dialog.innerHTML = `
            <div class="xzg-dialog" style="
                background:var(--comfy-menu-bg,#1e1e1e);
                border:1px solid var(--border-color,#333);
                border-radius:10px;
                box-shadow:0 8px 32px rgba(0,0,0,0.5);
                animation:xzgPanelFadeIn 0.2s ease-out;
                min-width:320px;
            ">
                <div class="xzg-dialog-title" style="
                    background:transparent;
                    border-bottom:1px solid rgba(255,255,255,0.1);
                    color:#FFD700;
                    font-size:15px;
                    font-weight:bold;
                    padding:12px 16px;
                    border-radius:10px 10px 0 0;
                ">${xzgT('设置快捷键','Set Shortcut')}</div>
                <div class="xzg-dialog-body">
                    <p style="margin-bottom: 16px; color: #888; font-size: 12px; text-align: center;">${xzgT('请按下你想要的快捷键','Press the shortcut keys you want')}</p>
                    <div style="text-align: center; margin-bottom: 16px;">
                        <div id="xzg-toggle-listen-display" style="
                            padding: 16px 24px;
                            background: #2a2a2a;
                            border: 2px solid #555;
                            border-radius: 6px;
                            color: #FFD700;
                            font-size: 16px;
                            font-weight: bold;
                            min-width: 180px;
                            display: inline-block;
                        ">${xzgT('请按快捷键...','Press keys...')}</div>
                    </div>
                </div>
                <div class="xzg-dialog-footer">
                    <button class="xzg-btn xzg-btn-cancel" id="xzg-toggle-dialog-cancel" type="button">${xzgT('取消','Cancel')}</button>
                    <button class="xzg-btn xzg-btn-ok" id="xzg-toggle-dialog-ok" type="button" disabled>${xzgT('确定','OK')}</button>
                </div>
            </div>
        `;
        document.body.appendChild(dialog);

        const display = dialog.querySelector("#xzg-toggle-listen-display");
        const okBtn = dialog.querySelector("#xzg-toggle-dialog-ok");
        let isListening = true;
        let keydownHandler = null;

        const cleanup = () => {
            isListening = false;
            document.removeEventListener("keydown", keydownHandler, true);
            dialog.remove();
        };

        const showPreview = (shortcut) => {
            const parts = [];
            if (shortcut.ctrl) parts.push("Ctrl");
            if (shortcut.alt) parts.push("Alt");
            if (shortcut.shift) parts.push("Shift");
            if (shortcut.meta) parts.push("Meta");
            parts.push(shortcut.key.toUpperCase());
            display.textContent = parts.join(" + ");
            display.style.background = "#333";
            display.style.color = "#FFD700";
            display.style.borderColor = "#FFD700";
            okBtn.disabled = false;
        };

        keydownHandler = (e) => {
            if (!isListening) return;
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Escape") return;
            const key = e.key.toLowerCase();
            if (key === "control" || key === "alt" || key === "shift" || key === "meta") return;
            pendingShortcut = {
                key: key,
                ctrl: e.ctrlKey,
                alt: e.altKey,
                shift: e.shiftKey,
                meta: e.metaKey
            };
            showPreview(pendingShortcut);
        };

        document.addEventListener("keydown", keydownHandler, true);

        dialog.querySelector("#xzg-toggle-dialog-cancel").addEventListener("click", () => cleanup());
        okBtn.addEventListener("click", () => {
            if (!pendingShortcut) return;
            self.saveToggleShortcut(pendingShortcut);
            cleanup();
        });
    },

    /* ── 悬停激光连线：从开关项指向画布中的编组 ── */
    _flashGroup(gid, fromEl) {
        this._stopFlashGroup();
        this._flashGroupActive = true;
        const g = this.groups[gid];
        if (!g?.bounds) return;
        const canvas = app?.canvas;
        if (!canvas) return;

        // 检查编组是否在画布可见区域内，不在则平移画布使其居中
        const b = g.bounds;
        const scale = canvas.ds?.scale || 1;
        const canvasEl = canvas.canvas;
        const viewW = canvasEl?.clientWidth || window.innerWidth;
        const viewH = canvasEl?.clientHeight || window.innerHeight;

        // 计算标题栏中心（与 updatePositions 保持一致）
        // 标题栏在编组顶部，中心水平居中
        const fs = (g.fontSize || 20) * scale;
        const headerHeight = Math.max(18 * scale, fs + 4 * scale);
        const extraTop = headerHeight - 18 * scale;
        const cx = b.x + b.w / 2;
        // 标题栏中心Y：b.y + 标题栏可视高度的一半（考虑 extraTop 偏移）
        // 标题栏顶部在屏幕：cRect.top + oy + b.y * scale - extraTop
        // 标题栏中心在屏幕：cRect.top + oy + b.y * scale - extraTop + headerHeight / 2
        // 转为画布坐标：b.y + 18 - headerHeight / (2 * scale)
        const cy = b.y + 18 - headerHeight / (2 * scale);
        // 编组在画布视口中的屏幕位置（用于可见性检测）
        // screenX = (b.x + ds.offset[0]) * scale
        const sx = (b.x + canvas.ds.offset[0]) * scale;
        const sy = (b.y + canvas.ds.offset[1]) * scale;
        const sw = b.w * scale;
        const sh = b.h * scale;
        const margin = 40;
        const outOfView = (sx < margin || sy < margin || sx + sw > viewW - margin || sy + sh > viewH - margin || sw <= 0 || sh <= 0);
        if (outOfView) {
            // 平滑移动画布到目标位置（缓动动画，便于观察位置变化）
            // 居中公式：screenCenter = (cx + ds.offset[0]) * scale = viewW / 2  →  ds.offset[0] = viewW / 2 / scale - cx
            const targetOX = viewW / 2 / scale - cx;
            const targetOY = viewH / 2 / scale - cy;
            const startOX = canvas.ds.offset[0];
            const startOY = canvas.ds.offset[1];
            const animDuration = 700; // ms
            const animStart = performance.now();
            // 取消之前的移动动画
            if (this._canvasMoveAnim) { cancelAnimationFrame(this._canvasMoveAnim); this._canvasMoveAnim = null; }
            const animateMove = (now) => {
                const t = Math.min((now - animStart) / animDuration, 1);
                // ease-in-out cubic
                const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
                canvas.ds.offset[0] = startOX + (targetOX - startOX) * ease;
                canvas.ds.offset[1] = startOY + (targetOY - startOY) * ease;
                canvas.setDirty?.(true, true);
                if (typeof canvas.draw === "function") canvas.draw();
                if (t < 1) {
                    this._canvasMoveAnim = requestAnimationFrame(animateMove);
                } else {
                    this._canvasMoveAnim = null;
                }
            };
            this._canvasMoveAnim = requestAnimationFrame(animateMove);
        }

        // 创建 SVG 覆盖层，绘制激光连线
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.style.cssText = "position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:100000;";
        svg.id = "xzg-laser-guide";

        const drawLine = () => {
            // 计算当前编组颜色（与 updateGroupStyle 保持一致）
            const spd = (g.effectSpeed || 3) * 5 / 9;
            const effect = g.effect || 'none';
            let hue, sat, lit;
            if (effect === 'rainbow' || effect === 'marquee' || effect === 'marqueebreathe') {
                const t = (Date.now() / (effect === 'rainbow' ? 4500 : 2500)) * spd;
                hue = (t * 360) % 360;
                sat = effect === 'rainbow' ? 80 : 100;
                lit = effect === 'rainbow' ? 55 : 65;
            } else {
                hue = g.colorHue ?? 48;
                sat = g.colorSat ?? 100;
                lit = g.colorLit ?? 55;
            }
            const color = `hsl(${hue},${sat}%,${lit}%)`;
            const glowFilter = `drop-shadow(0 0 4px hsla(${hue},${sat}%,${lit}%,0.8)) drop-shadow(0 0 12px hsla(${hue},${sat}%,${lit}%,0.4))`;

            // 判断面板位置：左侧还是右侧
            const panel = document.getElementById("xzg-group-toggle-panel");
            const panelRect = panel?.getBoundingClientRect();
            const isLeftSide = panelRect ? (panelRect.left + panelRect.width / 2 < window.innerWidth / 2) : true;

            // 起点：根据面板位置决定
            // 面板在左侧 → 从开关处（右侧）引出
            // 面板在右侧 → 从竖杠处（左侧）引出
            const fromRect = fromEl.getBoundingClientRect();
            const x1 = isLeftSide ? fromRect.right : fromRect.left;
            const y1 = fromRect.top + fromRect.height / 2;
            // 终点：编组标题栏中心（屏幕坐标）
            // screenX = cRect.left + (cx + ds.offset[0]) * scale
            const cRect = canvasEl.getBoundingClientRect();
            const tx = cRect.left + (cx + canvas.ds.offset[0]) * scale;
            const ty = cRect.top + (cy + canvas.ds.offset[1]) * scale;
            // 清空 svg
            while (svg.firstChild) svg.removeChild(svg.firstChild);
            // 激光主线
            const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
            line.setAttribute("x1", x1);
            line.setAttribute("y1", y1);
            line.setAttribute("x2", tx);
            line.setAttribute("y2", ty);
            line.setAttribute("stroke", color);
            line.setAttribute("stroke-width", "2");
            line.setAttribute("stroke-dasharray", "6 4");
            line.style.filter = glowFilter;
            // 脉冲动画
            const anim = document.createElementNS("http://www.w3.org/2000/svg", "animate");
            anim.setAttribute("attributeName", "stroke-dashoffset");
            anim.setAttribute("from", "0");
            anim.setAttribute("to", "20");
            anim.setAttribute("dur", "0.5s");
            anim.setAttribute("repeatCount", "indefinite");
            line.appendChild(anim);
            svg.appendChild(line);
            // 终点圆环（目标编组指示）
            const ring = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            ring.setAttribute("cx", tx);
            ring.setAttribute("cy", ty);
            ring.setAttribute("r", "8");
            ring.setAttribute("fill", "none");
            ring.setAttribute("stroke", color);
            ring.setAttribute("stroke-width", "2");
            ring.style.filter = glowFilter;
            const ringAnim = document.createElementNS("http://www.w3.org/2000/svg", "animate");
            ringAnim.setAttribute("attributeName", "r");
            ringAnim.setAttribute("values", "6;14;6");
            ringAnim.setAttribute("dur", "1s");
            ringAnim.setAttribute("repeatCount", "indefinite");
            ring.appendChild(ringAnim);
            const ringOpacity = document.createElementNS("http://www.w3.org/2000/svg", "animate");
            ringOpacity.setAttribute("attributeName", "opacity");
            ringOpacity.setAttribute("values", "1;0.3;1");
            ringOpacity.setAttribute("dur", "1s");
            ringOpacity.setAttribute("repeatCount", "indefinite");
            ring.appendChild(ringOpacity);
            svg.appendChild(ring);
            // 只保留终点圆环，无额外小圆点
        };

        drawLine();
        document.body.appendChild(svg);
        // 持续更新（画布可能滚动，连线需跟随）
        this._laserRaf = () => { drawLine(); this._laserTimer = requestAnimationFrame(this._laserRaf); };
        this._laserTimer = requestAnimationFrame(this._laserRaf);
    },

    _stopFlashGroup() {
        this._flashGroupActive = false;
        if (this._laserTimer) {
            cancelAnimationFrame(this._laserTimer);
            this._laserTimer = null;
        }
        // 取消画布移动动画
        if (this._canvasMoveAnim) {
            cancelAnimationFrame(this._canvasMoveAnim);
            this._canvasMoveAnim = null;
        }
        const svg = document.getElementById("xzg-laser-guide");
        if (svg) svg.remove();
    },

    /* ── 旁路 ── */
    toggleBypass(gid) {
        const g = this.groups[gid];
        if (!g) return;
        const graph = XZGGroup._groupGraph();
        if (!graph) return;

        const willBypass = !g.bypassed;
        const mode = willBypass ? MODE_BYPASS : MODE_ALWAYS;
        const b = g.bounds;
        const self = this;

        // 1. 完全子编组（完全位于内部）：切换编组状态，只切换中心点落在当前框体内的节点
        const fullChildGroupIds = this._collectChildGroups(gid);
        fullChildGroupIds.forEach(id => {
            const grp = this.groups[id];
            if (!grp) return;
            grp.bypassed = willBypass;
            grp.nodeIds.forEach(nid => {
                const n = graph._nodes.find(x => x.id === nid || x.id == nid);
                if (!n?.pos) return;
                // 只切换中心点落在大框体内的节点（大框体外部的节点不受大框体控制）
                if (self._isNodeCenterInBounds(n, b)) {
                    n.mode = mode;
                }
            });
            this.updateGroupStyle(id);
        });

        // 2. 部分重叠编组（有重叠但未完全位于内部）：不切换编组状态，只切换中心点落在当前编组内的节点
        // 只对面积比当前编组小的编组生效（大控制小，小不控制大）
        const fullSet = new Set(fullChildGroupIds);
        const groupArea = b.w * b.h;
        for (const [otherGid, otherG] of Object.entries(this.groups)) {
            if (fullSet.has(otherGid)) continue;
            const ob = otherG.bounds;
            if (!ob) continue;
            const otherArea = ob.w * ob.h;
            if (otherArea >= groupArea) continue;
            // 有重叠但未完全位于内部
            if (this._getOverlapRatio(b, ob) > 0 && !this._isFullyContained(b, ob)) {
                otherG.nodeIds.forEach(nid => {
                    const n = graph._nodes.find(x => x.id === nid || x.id == nid);
                    if (!n?.pos) return;
                    if (self._isNodeCenterInBounds(n, b)) {
                        n.mode = mode;
                    }
                });
            }
        }

        // 先保存当前状态到 extra，再触发 graph.change（防止 configure 钩子读取旧数据）
        this.syncGroupsToExtra();
        graph.setDirtyCanvas?.(true, true); graph.change?.();
    },

    /* ── 查找指定编组的直接父编组（面积最小且完全包含它的编组） ── */
    _findParentGroup(gid) {
        const g = this.groups[gid];
        if (!g?.bounds) return null;
        const childArea = g.bounds.w * g.bounds.h;

        let parentId = null;
        let parentArea = Infinity;

        for (const [otherGid, otherG] of Object.entries(this.groups)) {
            if (otherGid === gid || !otherG.bounds) continue;
            const otherArea = otherG.bounds.w * otherG.bounds.h;
            if (otherArea <= childArea) continue; // 只找面积更大的
            if (this._isFullyContained(otherG.bounds, g.bounds)) {
                if (otherArea < parentArea) {
                    parentArea = otherArea;
                    parentId = otherGid;
                }
            }
        }
        return parentId;
    },

    /* ── 聚焦模式：点击编组开启，同级其他全部绕过 ── */
    toggleBypassUnified(gid) {
        const graph = XZGGroup._groupGraph();
        if (!graph || !this.groups[gid]) return;

        // 被点击的决定开启，同级的全部绕过
        const parentId = this._findParentGroup(gid);

        for (const [otherGid] of Object.entries(this.groups)) {
            // 跳过非同级编组（父编组不同就不是同级）
            if (otherGid !== gid) {
                const otherParent = this._findParentGroup(otherGid);
                if (otherParent !== parentId) continue;
            }

            const isSelf = otherGid === gid;
            const willBypass = !isSelf; // 自身开启，其他绕过
            this._applyBypassRecursive(otherGid, willBypass, graph);
        }

        this.syncGroupsToExtra();
        graph.setDirtyCanvas?.(true, true); graph.change?.();
    },

    /* ── 静音模式：点击编组绕过，同级其他全部开启 ── */
    toggleBypassMute(gid) {
        const graph = XZGGroup._groupGraph();
        if (!graph || !this.groups[gid]) return;

        // 被点击的绕过，同级的全部开启
        const parentId = this._findParentGroup(gid);

        for (const [otherGid] of Object.entries(this.groups)) {
            if (otherGid !== gid) {
                const otherParent = this._findParentGroup(otherGid);
                if (otherParent !== parentId) continue;
            }

            const isSelf = otherGid === gid;
            const willBypass = isSelf; // 自身绕过，其他开启
            this._applyBypassRecursive(otherGid, willBypass, graph);
        }

        this.syncGroupsToExtra();
        graph.setDirtyCanvas?.(true, true); graph.change?.();
    },

    /* 递归应用绕过状态到编组及所有子编组 */
    _applyBypassRecursive(gid, willBypass, graph) {
        // _collectChildGroups 返回编组自身 + 所有完全包含的子编组
        const allIds = this._collectChildGroups(gid);
        const mode = willBypass ? MODE_BYPASS : MODE_ALWAYS;
        allIds.forEach(id => {
            const grp = this.groups[id];
            if (!grp) return;
            grp.bypassed = willBypass;
            grp.nodeIds.forEach(nid => {
                const n = graph._nodes.find(x => x.id === nid || x.id == nid);
                if (n) n.mode = mode;
            });
            this.updateGroupStyle(id);
        });
    },

    /* 计算子编组被父编组覆盖的面积比例 (0~1) */
    _getOverlapRatio(parentBounds, childBounds) {
        const x1 = Math.max(parentBounds.x, childBounds.x);
        const y1 = Math.max(parentBounds.y, childBounds.y);
        const x2 = Math.min(parentBounds.x + parentBounds.w, childBounds.x + childBounds.w);
        const y2 = Math.min(parentBounds.y + parentBounds.h, childBounds.y + childBounds.h);
        if (x2 <= x1 || y2 <= y1) return 0;
        const overlap = (x2 - x1) * (y2 - y1);
        const childArea = childBounds.w * childBounds.h;
        return childArea > 0 ? overlap / childArea : 0;
    },

    /* 判断 childBounds 是否完全位于 parentBounds 内部 */
    _isFullyContained(parentBounds, childBounds) {
        return childBounds.x >= parentBounds.x &&
               childBounds.y >= parentBounds.y &&
               childBounds.x + childBounds.w <= parentBounds.x + parentBounds.w &&
               childBounds.y + childBounds.h <= parentBounds.y + parentBounds.h;
    },

    /* 获取节点中心点坐标，直接使用 node.boundingRect 与官方 LiteGraph 逻辑一致 */
    _getNodeCenter(node) {
        if (!node) return null;
        const br = node.boundingRect;
        if (!br || typeof br[0] !== 'number' || typeof br[1] !== 'number' ||
            typeof br[2] !== 'number' || typeof br[3] !== 'number') return null;
        return { x: br[0] + br[2] / 2, y: br[1] + br[3] / 2 };
    },

    _isNodeCenterInBounds(node, bounds) {
        const center = this._getNodeCenter(node);
        if (!center) return false;
        return center.x >= bounds.x && center.x <= bounds.x + bounds.w &&
               center.y >= bounds.y && center.y <= bounds.y + bounds.h;
    },

    /* 计算两个编组框的 IoU（交并比） */
    _getIoU(a, b) {
        const x1 = Math.max(a.x, b.x);
        const y1 = Math.max(a.y, b.y);
        const x2 = Math.min(a.x + a.w, b.x + b.w);
        const y2 = Math.min(a.y + a.h, b.y + b.h);
        if (x2 <= x1 || y2 <= y1) return 0;
        const inter = (x2 - x1) * (y2 - y1);
        const areaA = a.w * a.h;
        const areaB = b.w * b.h;
        const union = areaA + areaB - inter;
        return union > 0 ? inter / union : 0;
    },

    /* ── 辅助：计算编组控制的所有节点（自身节点 + 子编组节点，递归） */
    _collectAllNodeIdsInGroup(gid, visitedGroups = null) {
        if (!this.groups[gid]) return [];
        visitedGroups = visitedGroups || new Set();
        if (visitedGroups.has(gid)) return [];
        visitedGroups.add(gid);

        const nodeIds = [];
        const pushId = (id) => {
            if (id == null) return;
            if (!nodeIds.some(x => this._idEq(x, id))) nodeIds.push(id);
        };
        // 自身 nodeIds
        for (const id of (this.groups[gid].nodeIds || [])) pushId(id);
        // 递归：完全包含在内部的子编组（小不控制大）
        const g = this.groups[gid];
        const gArea = g.bounds ? g.bounds.w * g.bounds.h : 0;
        for (const [childGid, childG] of Object.entries(this.groups)) {
            if (childGid === gid || !childG.bounds) continue;
            const childArea = childG.bounds.w * childG.bounds.h;
            if (gArea > 0 && childArea < gArea && g.bounds && this._isFullyContained(g.bounds, childG.bounds)) {
                for (const id of this._collectAllNodeIdsInGroup(childGid, visitedGroups)) pushId(id);
            }
        }
        return nodeIds;
    },

    /* ── 功能1：所有节点被选中时，编组跟随节点一起移动（增量平移 bounds）
       已禁用：编组不再跟随节点移动。方法保留为空操作以维持调用结构稳定。 */
    _syncSelectedGroupsFollowNodes() {
        // 重置缓存的拖动会话状态，避免残留锁定
        this._nodePosCache = null;
        const s = typeof _XZG_NODE_DRAG_SESSION !== 'undefined' ? _XZG_NODE_DRAG_SESSION : null;
        if (s && s.active) { s.active=false; s.lockedGids.clear(); s.startSelSnapshot=null; s.startTs=0; s.lastMovedTs=0; }
        return;
    },

    _syncSelectedGroupsFollowNodes_DISABLED_ORIGINAL() {
        const c = app?.canvas;
        const graph = XZGGroup._groupGraph();
        if (!c?.selected_nodes || !graph?._nodes) return;
        const selMap = c.selected_nodes;
        if (!selMap || typeof selMap !== 'object') return;
        const selIdSet = new Set();
        for (const n of Object.values(selMap)) {
            if (n && n.id != null) selIdSet.add(String(n.id));
        }
        if (selIdSet.size === 0) {
            // 没有选中节点时，缓存+锁定会话一起重置
            this._nodePosCache = null;
            const s = _XZG_NODE_DRAG_SESSION;
            if (s.active) { s.active=false; s.lockedGids.clear(); s.startSelSnapshot=null; s.startTs=0; s.lastMovedTs=0; }
            return;
        }

        // 构建节点位置缓存（第一次建立时不移动，之后帧检测增量）
        const nowPos = new Map();
        for (const idStr of selIdSet) {
            const n = graph._nodes.find(x => String(x.id) === idStr);
            // 兼容 LiteGraph 类数组 pos 对象（不是标准 Array）
            if (n && n.pos && n.pos.length >= 2) {
                nowPos.set(idStr, [Number(n.pos[0]) || 0, Number(n.pos[1]) || 0]);
            }
        }

        const prev = this._nodePosCache;
        if (!prev) {
            this._nodePosCache = nowPos;
            return;
        }

        // ═══════════════════════════════════════════════════════════════
        //  跟随会话锁定：解决"碰到其他节点编组框立即停止跟随"缺陷
        // ═══════════════════════════════════════════════════════════════
        // 1) 未锁定时，按原逻辑重新计算 fullySelectedGids
        // 2) 一旦某个编组"确实发生了位移移动"，把它锁进 lockedGids
        // 3) 后续帧只要会话 active，直接使用 lockedGids 作为 fullySelectedGids，
        //    不再每帧重新判定（从而不受 syncNodeMembership 自动收纳的影响）
        const session = _XZG_NODE_DRAG_SESSION;
        let fullySelectedGids;
        if (session.active && session.lockedGids.size > 0) {
            // 安全兜底：如果选中集合发生了本质变化（用户中途点了别的），解除锁定
            let selChanged = false;
            if (session.startSelSnapshot) {
                if (session.startSelSnapshot.size !== selIdSet.size) selChanged = true;
                else for (const v of session.startSelSnapshot) { if (!selIdSet.has(v)) { selChanged = true; break; } }
            }
            if (selChanged) {
                session.active = false;
                session.lockedGids.clear();
                session.startSelSnapshot = null;
                session.startTs = 0;
                session.lastMovedTs = 0;
            } else {
                fullySelectedGids = [...session.lockedGids].filter(gid => this.groups[gid]?.bounds);
            }
        }
        if (!fullySelectedGids) {
            fullySelectedGids = [];
            for (const [gid, g] of Object.entries(this.groups)) {
                if (!g.bounds) continue;
                const allNodeIds = this._collectAllNodeIdsInGroup(gid);
                if (allNodeIds.length <= 1) continue;
                // 完整性判定基准：使用锁定瞬间的选中快照（若存在），否则当前选中
                const baseSel = session.startSelSnapshot || selIdSet;
                const allSelected = allNodeIds.every(id => baseSel.has(String(id)));
                if (allSelected) fullySelectedGids.push(gid);
            }
        }
        if (fullySelectedGids.length === 0) {
            this._nodePosCache = nowPos;
            return;
        }

        // 计算每个被选中节点的位移增量（dx, dy），选最大范围的那个作为整体位移
        // 实际上：选中的节点整体移动，位移应该是同一个方向。取位移中位数或者第一个被选中节点的位移即可。
        // 为简单稳定：对于每个选中的且同时「属于某个 fullySelected 编组」的节点，计算其 dx/dy，
        // 并对该编组平移相同的 dx/dy（保证嵌套编组正确叠加也可用）
        //
        // 但如果每个编组的节点位移都一样（整体拖动），那每个编组平移一次足够。
        // 用 Map 避免同一个 gid 被多次平移
        const movedGids = new Set();
        let anyChanged = false;
        const nowTs = Date.now();
        for (const [gid, g] of Object.entries(this.groups)) {
            if (!movedGids.has(gid) && fullySelectedGids.includes(gid) && g.bounds) {
                // 计算该编组节点的平均位移
                const allNodeIds = this._collectAllNodeIdsInGroup(gid);
                let sumDx = 0, sumDy = 0, count = 0;
                for (const id of allNodeIds) {
                    const idStr = String(id);
                    const now = nowPos.get(idStr);
                    const old = prev.get(idStr);
                    if (now && old) {
                        sumDx += now[0] - old[0];
                        sumDy += now[1] - old[1];
                        count++;
                    }
                }
                if (count > 0) {
                    const dx = sumDx / count;
                    const dy = sumDy / count;
                    if (Math.abs(dx) > 0.0001 || Math.abs(dy) > 0.0001) {
                        // 平移 bounds
                        g.bounds.x += dx;
                        g.bounds.y += dy;
                        anyChanged = true;
                        // ── 首次移动 → 锁定会话跟随 ──
                        if (!session.active) {
                            session.active = true;
                            session.startTs = nowTs;
                            session.startSelSnapshot = new Set(selIdSet);
                        }
                        if (!session.lockedGids.has(gid)) session.lockedGids.add(gid);
                        session.lastMovedTs = nowTs;
                    }
                }
                movedGids.add(gid);
            }
        }
        // 兜底：锁定会话后 600ms 没有任何位移更新，视为用户已停止拖动（即使 mouseup 没触发）
        if (session.active && session.lastMovedTs > 0 && nowTs - session.lastMovedTs > 600) {
            session.active = false;
            session.lockedGids.clear();
            session.startSelSnapshot = null;
            session.startTs = 0;
            session.lastMovedTs = 0;
        }
        if (anyChanged) {
            // 强制下一次迭代重新基准，防止浮点累积误差
            this._nodePosCache = null; // 下一帧重新建立
        } else {
            this._nodePosCache = nowPos;
        }
    },

    /* 收集指定编组及其所有完全位于内部的子编组（仅限面积更小的编组，大控制小） */
    _collectChildGroups(gid, visited = new Set()) {
        if (visited.has(gid)) return [];
        visited.add(gid);
        const result = [gid];
        const group = this.groups[gid];
        if (!group?.bounds) return result;
        const groupArea = group.bounds.w * group.bounds.h;

        for (const [otherGid, otherG] of Object.entries(this.groups)) {
            if (otherGid === gid) continue;
            const ob = otherG.bounds;
            if (!ob) continue;
            const otherArea = ob.w * ob.h;
            if (otherArea >= groupArea) continue; // 小不控制大
            if (this._isFullyContained(group.bounds, ob)) {
                result.push(...this._collectChildGroups(otherGid, visited));
            }
        }
        return result;
    },

    /* 收集所有被当前编组包含或有重叠且面积更小的编组（递归传递）
     * 用于绕过/开启的联动控制：大编组切换绕过时，所有有重叠的小编组都跟着切换
     * 注意：小编组切换绕过时不影响大编组（单向控制）
     * 注意：移动编组时仍使用 _collectChildGroups（>50% 覆盖才一起移动）
     */
    _collectLinkedGroups(gid, visited = new Set()) {
        if (visited.has(gid)) return [];
        visited.add(gid);
        const result = [gid];
        const group = this.groups[gid];
        if (!group?.bounds) return result;
        const groupArea = group.bounds.w * group.bounds.h;

        for (const [otherGid, otherG] of Object.entries(this.groups)) {
            if (otherGid === gid) continue;
            const ob = otherG.bounds;
            if (!ob) continue;
            const otherArea = ob.w * ob.h;
            // 只收集面积比当前编组小且有重叠的编组（大控制小，小不控制大）
            if (otherArea < groupArea && this._getOverlapRatio(group.bounds, ob) > 0) {
                result.push(...this._collectLinkedGroups(otherGid, visited));
            }
        }
        return result;
    },

    /* ── 删除 ── */
    removeGroup(gid) {
        const g = this.groups[gid];
        if (!g) return;
        const graph = XZGGroup._groupGraph();
        if (graph && g.bypassed) g.nodeIds.forEach(nid => { const n = graph._nodes.find(x => x.id === nid || x.id == nid); if (n) n.mode = MODE_ALWAYS; });
        // 清除节点上的编组残留数据，防止自动恢复
        g.nodeIds.forEach(nid => {
            const n = graph?._nodes?.find(x => x.id === nid || x.id == nid);
            if (n) this._clearNodeGroupData(n);
        });
        // 从 extra 中移除该编组
        if (graph?.extra?.xzgGroups) delete graph.extra.xzgGroups[gid];
        this.killGroup(gid);
        // 记录已删除的编组 ID 到 localStorage，防止自动保存未触发时刷新恢复
        try {
            const deleted = JSON.parse(localStorage.getItem('xzg_deleted_groups') || '[]');
            if (!deleted.includes(gid)) deleted.push(gid);
            localStorage.setItem('xzg_deleted_groups', JSON.stringify(deleted));
        } catch(e) {}
        graph?.setDirtyCanvas?.(true, true);
        graph?.change?.();
        this.syncGroupsToExtra();
    },

    /* ── 持久化：同步到 app.graph.extra + localStorage ── */
    syncGroupsToExtra() {
        if (this._graphLoading || app.configuringGraph) return;
        this._switchGraph();
        this._saveGraphGroups(this._groupGraph());
    },

    setupSerializationHooks(retryCount = 0) {
        if (window._xzg_srl) return;
        
        const self = this;

        // ── 运行时补丁：确保新增方法存在（兼容 ES module 浏览器缓存导致对象字面量方法未挂载）
        // 如果当前 XZGGroup 对象中缺少 _collectAllNodeIdsInGroup / _syncSelectedGroupsFollowNodes，
        // 直接在此注入实现（与文件中定义的方法逻辑一致）。
        // 这两个方法是实现「编组跟随节点移动」与「复制粘贴严格完整性」的关键。
        if (typeof self._collectAllNodeIdsInGroup !== 'function') {
            self._collectAllNodeIdsInGroup = function(gid, visitedGroups) {
                if (!self.groups[gid]) return [];
                visitedGroups = visitedGroups || new Set();
                if (visitedGroups.has(gid)) return [];
                visitedGroups.add(gid);
                const nodeIds = [];
                const pushId = (id) => {
                    if (id == null) return;
                    if (!nodeIds.some(x => self._idEq(x, id))) nodeIds.push(id);
                };
                for (const id of (self.groups[gid].nodeIds || [])) pushId(id);
                const g = self.groups[gid];
                const gArea = g.bounds ? g.bounds.w * g.bounds.h : 0;
                for (const [childGid, childG] of Object.entries(self.groups)) {
                    if (childGid === gid || !childG.bounds) continue;
                    const childArea = childG.bounds.w * childG.bounds.h;
                    if (gArea > 0 && childArea < gArea && g.bounds && self._isFullyContained(g.bounds, childG.bounds)) {
                        for (const id of self._collectAllNodeIdsInGroup(childGid, visitedGroups)) pushId(id);
                    }
                }
                return nodeIds;
            };
        }
        if (typeof self._syncSelectedGroupsFollowNodes !== 'function') {
            self._syncSelectedGroupsFollowNodes = function() {
                // 已禁用：编组不再跟随节点移动。重置会话状态避免残留。
                self._nodePosCache = null;
                const s = typeof _XZG_NODE_DRAG_SESSION !== 'undefined' ? _XZG_NODE_DRAG_SESSION : null;
                if (s && s.active) { s.active=false; s.lockedGids.clear(); s.startSelSnapshot=null; s.startTs=0; s.lastMovedTs=0; }
                return;
            };
            // 兜底注入已改为空操作，下方为原逻辑（已禁用，保留备查）
            self._syncSelectedGroupsFollowNodes_DISABLED_ORIGINAL_FALLBACK = function() {
                const c = app?.canvas;
                const graph = app?.graph;
                if (!c?.selected_nodes || !graph?._nodes) return;
                const selMap = c.selected_nodes;
                if (!selMap || typeof selMap !== 'object') return;
                const selIdSet = new Set();
                for (const n of Object.values(selMap)) {
                    if (n && n.id != null) selIdSet.add(String(n.id));
                }
                if (selIdSet.size === 0) {
                    self._nodePosCache = null;
                    const s = _XZG_NODE_DRAG_SESSION;
                    if (s.active) { s.active=false; s.lockedGids.clear(); s.startSelSnapshot=null; s.startTs=0; s.lastMovedTs=0; }
                    return;
                }

                const nowPos = new Map();
                for (const idStr of selIdSet) {
                    const n = graph._nodes.find(x => String(x.id) === idStr);
                    if (n && n.pos && n.pos.length >= 2) {
                        nowPos.set(idStr, [Number(n.pos[0]) || 0, Number(n.pos[1]) || 0]);
                    }
                }
                const prev = self._nodePosCache;
                if (!prev) { self._nodePosCache = nowPos; return; }

                // 跟随会话锁定（同主方法实现：首次移动→锁定，后续帧直接复用 lockedGids）
                const session = _XZG_NODE_DRAG_SESSION;
                let fullySelectedGids;
                if (session.active && session.lockedGids.size > 0) {
                    // 选中集合变更时兜底解除锁定
                    let selChanged = false;
                    if (session.startSelSnapshot) {
                        if (session.startSelSnapshot.size !== selIdSet.size) selChanged = true;
                        else for (const v of session.startSelSnapshot) { if (!selIdSet.has(v)) { selChanged = true; break; } }
                    }
                    if (selChanged) {
                        session.active = false; session.lockedGids.clear();
                        session.startSelSnapshot = null; session.startTs = 0; session.lastMovedTs = 0;
                    } else {
                        fullySelectedGids = [...session.lockedGids].filter(gid => self.groups[gid]?.bounds);
                    }
                }
                if (!fullySelectedGids) {
                    fullySelectedGids = [];
                    for (const [gid, g] of Object.entries(self.groups)) {
                        if (!g.bounds) continue;
                        const allNodeIds = self._collectAllNodeIdsInGroup(gid);
                        if (allNodeIds.length <= 1) continue;
                        const baseSel = session.startSelSnapshot || selIdSet;
                        if (allNodeIds.every(id => baseSel.has(String(id)))) fullySelectedGids.push(gid);
                    }
                }
                if (fullySelectedGids.length === 0) { self._nodePosCache = nowPos; return; }

                const movedGids = new Set();
                let anyChanged = false;
                const nowTs = Date.now();
                for (const gid of fullySelectedGids) {
                    const g = self.groups[gid];
                    if (movedGids.has(gid) || !g?.bounds) continue;
                    const allNodeIds = self._collectAllNodeIdsInGroup(gid);
                    let sumDx = 0, sumDy = 0, count = 0;
                    for (const id of allNodeIds) {
                        const idStr = String(id);
                        const now = nowPos.get(idStr);
                        const old = prev.get(idStr);
                        if (now && old) { sumDx += now[0] - old[0]; sumDy += now[1] - old[1]; count++; }
                    }
                    if (count > 0) {
                        const dx = sumDx / count, dy = sumDy / count;
                        if (Math.abs(dx) > 0.0001 || Math.abs(dy) > 0.0001) {
                            g.bounds.x += dx; g.bounds.y += dy; anyChanged = true;
                            if (!session.active) { session.active = true; session.startTs = nowTs; session.startSelSnapshot = new Set(selIdSet); }
                            if (!session.lockedGids.has(gid)) session.lockedGids.add(gid);
                            session.lastMovedTs = nowTs;
                        }
                    }
                    movedGids.add(gid);
                }
                if (session.active && session.lastMovedTs > 0 && nowTs - session.lastMovedTs > 600) {
                    session.active = false; session.lockedGids.clear();
                    session.startSelSnapshot = null; session.startTs = 0; session.lastMovedTs = 0;
                }
                self._nodePosCache = anyChanged ? null : nowPos;
            };
            // 将 updatePositions 包一层：开头调用新同步方法（只包一次）
            if (!self._updatePositionsPatched) {
                const origUpdatePositions = self.updatePositions.bind(self);
                self.updatePositions = function() {
                    self._syncSelectedGroupsFollowNodes();
                    return origUpdatePositions.apply(self, arguments);
                };
                self._updatePositionsPatched = true;
            }
        }

        const LG = window.LiteGraph;
        if (!LG) {
            if (retryCount < 60) {
                setTimeout(() => self.setupSerializationHooks(retryCount + 1), 100);
                return;
            }
            console.warn('[小珠光编组] 序列化 Hook 安装失败：LiteGraph 超时未就绪，将使用 extra 备份');
            // 即使 LiteGraph 不可用，也尝试用 extra 做持久化 + 安装剪贴板钩子
            window._xzg_srl = true;
            this._setupExtraBasedPersistence();
            this.setupClipboardHook();
            return;
        }
        window._xzg_srl = true;

        // 尝试通过 LiteGraph 钩子持久化（兼容旧版）
        if (LG.LGraphNode) {
            try {
                const s = LG.LGraphNode.prototype.serialize;
                if (s) {
                    LG.LGraphNode.prototype.serialize = function() {
                        const d = s.apply(this, arguments);
                        // ── 复制/粘贴期间：禁止把编组标记写进节点序列化数据（避免污染剪贴板导致重复编组） ──
                        if (self._isCopying || self._isPasting) {
                            delete d._xzgGroupId;
                            delete d._xzgGroup;
                            return d;
                        }
                        if (this._xzgGroupId) {
                            d._xzgGroupId = this._xzgGroupId;
                            if (this._xzgGroupData) d._xzgGroup = JSON.parse(JSON.stringify(this._xzgGroupData));
                        } else {
                            // 节点不在任何编组中，清除序列化数据中可能残留的编组字段
                            delete d._xzgGroupId;
                            delete d._xzgGroup;
                        }
                        return d;
                    };
                }
            } catch(e) {}
            try {
                const c = LG.LGraphNode.prototype.configure;
                if (c) {
                    LG.LGraphNode.prototype.configure = function(d) {
                        // ── 粘贴期间：禁止恢复节点上的旧编组标记（避免旧标记被当成「属于哪个编组」的依据，引发重复编组） ──
                        if (self._isPasting || self._isCopying) {
                            c.apply(this, arguments);
                            return;
                        }
                        c.apply(this, arguments);
                        if (d?._xzgGroupId !== undefined) {
                            if (d._xzgGroupId) {
                                this._xzgGroupId = d._xzgGroupId;
                                this._xzgGroupData = d._xzgGroup || null;
                            } else {
                                this._xzgGroupId = null;
                                this._xzgGroupData = null;
                            }
                            self._needRestore = true;
                        }
                    };
                }
            } catch(e) {}
        }
        this._installGroupGraphHooks(LG.LGraph);
    },

    /* ── 复制/粘贴：仅维护 _isCopying/_isPasting 标志，不再复制编组框 ──
     * 粘贴后的节点是"干净的孤儿节点"（_xzgGroupId 已在序列化阶段被擦除）。
     * 编组框需要用户手动 Ctrl+G 重建。
     * 保留标志是为了在 LGraph.serialize / LGraphNode.serialize 中阻止 _xzgGroupId
     * 残留标记污染剪贴板 JSON，避免粘贴后产生死标记。 */
    setupClipboardHook() {
        if (this._clipboardHooked) return;
        const self = this;
        let LGraphCanvas = null;
        if (window.LiteGraph?.LGraphCanvas?.prototype) {
            LGraphCanvas = window.LiteGraph.LGraphCanvas;
        } else {
            LGraphCanvas = app.canvas?.constructor;
            if (!LGraphCanvas?.prototype) {
                console.warn('[小珠光编组] setupClipboardHook: LiteGraph未就绪，延迟安装');
                setTimeout(() => self.setupClipboardHook(), 200);
                return;
            }
        }
        this._clipboardHooked = true;

        const P = LGraphCanvas.prototype;
        const origCopy = P.copyToClipboard;
        if (origCopy) {
            P.copyToClipboard = function() {
                self._isCopying = true;
                try {
                    return origCopy.apply(this, arguments);
                } finally {
                    self._isCopying = false;
                }
            };
        }
        const origPaste = P.pasteFromClipboard;
        if (origPaste) {
            P.pasteFromClipboard = function() {
                self._isPasting = true;
                try {
                    return origPaste.apply(this, arguments);
                } finally {
                    self._isPasting = false;
                }
            };
        }
        console.log('[小珠光编组] 剪贴板钩子已安装（精简版：仅维护标志，不复制编组框）');
    },

    /* ── 基于 extra 的持久化（兼容新版 ComfyUI 前端） ── */
    _setupExtraBasedPersistence() {
        if (this._extraPersistenceReady) return;
        this._extraPersistenceReady = true;
        const self = this;
        if (app.graphToPrompt) {
            const original = app.graphToPrompt;
            app.graphToPrompt = async function(...args) {
                self._switchGraph();
                self.syncGroupsToExtra();
                return original.apply(this, args);
            };
        }
        if (app.loadGraphData) {
            const original = app.loadGraphData;
            app.loadGraphData = async function(...args) {
                self.syncGroupsToExtra();
                self._graphLoading = true;
                try { return await original.apply(this, args); }
                finally {
                    self._graphLoading = false;
                    const graph = app.canvas?.graph || app.graph;
                    self._activateGroupGraph(graph);
                }
            };
        }
        if (!this._extraSyncInterval) this._extraSyncInterval = setInterval(() => self.syncGroupsToExtra(), 5000);
    },

    waitForGraph() {
        let n = 0; const self = this;
        const ck = () => {
            n++;
            if (self._groupGraph()?._nodes?.length && self._needRestore && self._pendingGroups) {
                console.log('[小珠光编组] waitForGraph触发恢复');
                self.restoreGroups();
                return;
            }
            if (n < 60) setTimeout(ck, 250);
        };
        setTimeout(ck, 100);
    },

    restoreGroups() {
        if (this._graphLoading || app.configuringGraph) return;
        this._switchGraph();
        const graph = this._groupGraph();
        if (!graph) return;
        this._needRestore = false;

        // 读取已删除的编组 ID 列表（防止 auto-save 未触发时刷新恢复）
        let _deletedGids = [];
        try { _deletedGids = JSON.parse(localStorage.getItem('xzg_deleted_groups') || '[]'); } catch(e) {}
        // 保存此次恢复中所有数据源里的编组 ID（用于后续清理：auto-save 生效后移除）
        const _allDataGids = new Set([
            ...Object.keys(this._pendingGroups || {}),
            ...Object.keys(graph.extra?.xzgGroups || {})
        ]);

        console.log('[小珠光编组] 恢复编组...', this._pendingGroups ? Object.keys(this._pendingGroups).length + '个编组数据待恢复' : '无待恢复数据', '已删除:', _deletedGids.length);

        // 优先从工作流保存的完整编组数据恢复（包含动画、颜色、标题等）
        // 注意：_pendingGroups 来自工作流 JSON，是用户明确保存的编组数据，优先级最高，
        // 不受 _deletedGids 影响（防止跨工作流删除标记导致编组永久丢失）
        if (this._pendingGroups) {
            for (const [id, g] of Object.entries(this._pendingGroups)) {
                this.groups[id] = { ...g };
            }
            this._pendingGroups = null;
        }

        // 额外：从当前图 extra 恢复（兼容新版 ComfyUI 前端）
        // graph.extra 来自 LiteGraph configure，也是工作流数据，同样不受 _deletedGids 影响
        if (graph.extra?.xzgGroups && Object.keys(graph.extra.xzgGroups).length) {
            for (const [id, g] of Object.entries(graph.extra.xzgGroups)) {
                if (!this.groups[id]) {
                    this.groups[id] = { ...g };
                }
            }
        }

        if (!graph._nodes?.length) {
            this.rebuildAllEls();
            return;
        }

        // 多重冗余恢复：从节点的多个备份位置恢复编组数据
        const groupDataMap = {};
        graph._nodes.forEach(n => {
            // 备份位置1：节点实例上的 _xzgGroupData（最新序列化时写入）
            let pg = n._xzgGroupData;
            // 备份位置2：节点序列化数据直接字段 _xzgGroup（configure时恢复到_xzgGroupData，这里再查一次）
            if (!pg && n._xzgGroup) pg = n._xzgGroup;
            // 备份位置3：节点 properties._xzgGroup
            if (!pg) pg = n.properties?._xzgGroup;
            if (pg && pg.id && this._canRestoreNodeGroup(graph, pg.id)) {
                // 用最新的数据覆盖（同一编组多个节点，取第一个找到的完整数据）
                if (!groupDataMap[pg.id] || (pg.nodeIds && pg.nodeIds.length)) {
                    groupDataMap[pg.id] = pg;
                }
            }
        });

        // 将从节点收集到的编组数据合并到groups
        for (const [gid, gd] of Object.entries(groupDataMap)) {
            if (_deletedGids.includes(gid)) continue;
            if (!this.groups[gid]) {
                this.groups[gid] = { ...gd };
            } else {
                // 如果已有顶层数据，保留顶层数据，只补充缺失字段
                for (const key of Object.keys(gd)) {
                    if (this.groups[gid][key] === undefined) {
                        this.groups[gid][key] = gd[key];
                    }
                }
            }
        }

        // 根据节点上的 groupId 校正/补充 nodeIds（兼容旧工作流或节点恢复场景）
        const map = {};
        graph._nodes.forEach(n => {
            if (n._xzgGroupId && this._canRestoreNodeGroup(graph, n._xzgGroupId))
                (map[n._xzgGroupId] ??= []).push(n.id);
        });
        for (const [gid, nids] of Object.entries(map)) {
            if (_deletedGids.includes(gid)) continue;
            if (!this.groups[gid]) {
                // 优先从 extra 恢复完整数据（含用户自定义颜色等），仅作兜底才用默认值
                const fromExtra = graph.extra?.xzgGroups?.[gid];
                const bounds = this.calcBounds(nids) || { x: 0, y: 0, w: 300, h: 200 };
                this.groups[gid] = fromExtra ? { ...fromExtra } : {
                    id: gid, title: '右键标题栏设置', nodeIds: nids, bypassed: false, locked: false, bounds,
                    fontSize: 20, colorHue: 48, colorSat: 100, colorLit: 55,
                    effect: 'none', effectSpeed: 3,
                    borderWidth: 2, borderOpacity: 1,
                    headerBgColor: 'rgba(0,0,0,0.4)', bgColor: 'rgba(0,0,0,0)', titleColor: '#FFD700',
                    fadeEnabled: true, fadeOutDuration: 0, fadeInDuration: 1000,
                    headerHidden: false
                };
            } else {
                this.groups[gid].nodeIds = nids;
                // 确保bounds存在
                if (!this.groups[gid].bounds) {
                    this.groups[gid].bounds = this.calcBounds(nids) || { x: 0, y: 0, w: 300, h: 200 };
                }
            }
        }
        for (const gid of Object.keys(this.groups)) if (!this.groups[gid].nodeIds || !this.groups[gid].nodeIds.length) delete this.groups[gid];
        // 补全渐隐相关默认值（兼容旧工作流）
        for (const g of Object.values(this.groups)) {
            if (g.fadeEnabled === undefined) g.fadeEnabled = false;
            if (g.fadeOutDuration === undefined) g.fadeOutDuration = 0;
            if (g.fadeInDuration === undefined) g.fadeInDuration = 1000;
            if (g.hidden === undefined) g.hidden = false;
            if (g.bgColor === undefined) g.bgColor = 'rgba(0,0,0,0)';
            if (g.headerHidden === undefined) g.headerHidden = false;
        }
        // 清理已持久化的删除标记：只保留此次恢复中仍然出现在任意数据源里的 ID
        // （如果 auto-save 已生效，group 不再出现于数据中，就可以从列表移除）
        const allDataGids = new Set([..._allDataGids, ...Object.keys(groupDataMap), ...Object.keys(map)]);
        const stillDeleted = _deletedGids.filter(id => allDataGids.has(id));
        try {
            if (stillDeleted.length) {
                localStorage.setItem('xzg_deleted_groups', JSON.stringify(stillDeleted));
            } else {
                localStorage.removeItem('xzg_deleted_groups');
            }
        } catch(e) {}
        this.rebuildAllEls();
        this.applyBypassStates();
        console.log('[小珠光编组] 恢复完成，编组数量:', Object.keys(this.groups).length);
    },

    applyBypassStates() {
        const g = this._groupGraph();
        if (!g?._nodes) return;
        // 不强制覆盖节点 mode：节点 mode 由 LiteGraph 原生序列化保存/恢复，
        // 保留用户对组内节点的手工绕过/开启状态。编组 bypassed 字段仅用于视觉显示。
        g.setDirtyCanvas?.(true, true);
    }
};

app.registerExtension({
    name: 'ComfyUI.xiaozhuguang.group',
    settings: [{
        id: UNPACK_SEPARATION_SETTING,
        name: xzgT('[小珠光] 启用「子工作流解包隔离」', '[Xiaozhuguang] Enable Subgraph Unpack Separation'),
        type: 'boolean',
        defaultValue: true,
    }],
    setup() {
        XZGGroup.init();
        window.XZGGroup = XZGGroup;
    },
});
// 云同步统一入口：供“导入配置”后一键推送编组设置
window.__xzgCloudPush = window.__xzgCloudPush || {};
window.__xzgCloudPush.group = () => { try { window.XZGGroup?._queueCloudSave?.(); } catch (e) {} };
