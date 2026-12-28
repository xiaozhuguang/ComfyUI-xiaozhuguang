import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../web/xzg_group.js', import.meta.url), 'utf8');
function harness() {
    const root = { extra: {}, _nodes: [] };
    const app = { graph: root, canvas: { graph: root }, registerExtension() {} };
    const frames = [];
    const storage = new Map();
    const context = vm.createContext({ app, window: {}, xzgT: text => text, performance: { now: () => 0 }, console: { log() {} },
        requestAnimationFrame(callback) { frames.push(callback); },
        localStorage: {
            getItem(key) { return storage.get(key) ?? null; },
            setItem(key, value) { storage.set(key, value); },
            removeItem(key) { storage.delete(key); }
        } });
    vm.runInContext(source.replace(/^import .*;\r?\n/gm, '') + '\nglobalThis.group = XZGGroup;', context);
    const group = context.group;
    group.rebuildAllEls = () => {};
    group.applyBypassStates = () => {};
    group.calcBounds = () => ({ x: 0, y: 0, w: 300, h: 200 });
    group._installGroupGraphHooks = () => {};
    return { root, app, group, frames, storage, clock: context.performance };
}
const backup = () => ({ id: 'parent', title: 'Main group', nodeIds: [1], bounds: { x: 10, y: 20, w: 600, h: 400 } });

test('new groups use the fixed style even with legacy settings and stored presets', () => {
    const { app, group, root, storage } = harness();
    const node = { id: 1, pos: [60, 70], size: [200, 100] };
    root._nodes = [node];
    app.canvas.selected_nodes = { 1: node };
    group._activateGroupGraph(root);
    group.renderGroup = () => {};
    storage.set('xzg_last_title_config', JSON.stringify({ fontSize: 12, borderWidth: 9 }));
    storage.set('xzg_group_presets', JSON.stringify([null, null, null, null, { fontSize: 42, runButtonEnabled: true }]));

    group.createGroupFromSelection();

    const created = root.extra.xzgGroups[node._xzgGroupId];
    assert.equal(created.title, '右键标题栏设置');
    assert.equal(created.fontSize, 25);
    assert.equal(created.titleColor, '#ffffff');
    assert.equal(created.headerBgColor, 'rgba(0,0,0,1)');
    assert.equal(created.bgColor, 'rgba(0,0,0,0.71)');
    assert.equal(created.borderWidth, 2);
    assert.equal(created.borderOpacity, 1);
    assert.equal(created.effect, 'none');
    assert.equal(created.fadeEnabled, false);
    assert.equal(created.headerHidden, false);
    assert.equal(created.runButtonEnabled, false);
    assert.equal(group.getGroupPresets()[4].fontSize, 42);
});

test('fit uses the current nodes in the active graph and persists their padded bounds', () => {
    const { app, group, root } = harness();
    const wide = { id: 1, boundingRect: [70, 55, 340, 150] };
    const collapsed = { id: 2, boundingRect: [50, 380, 80, 30], size: [200, 400], flags: { collapsed: true } };
    const outside = { id: 3, boundingRect: [570, 100, 100, 100] };
    let redrawn = false, changed = false;
    const child = {
        extra: {},
        _nodes: [wide, collapsed, outside],
        setDirtyCanvas(foreground, background) { redrawn = foreground && background; },
        change() { changed = true; },
    };
    app.canvas.graph = child;
    group._activateGroupGraph(child);
    const parent = group.groups.parent = { ...backup(), nodeIds: [1, 3] };

    group.fitGroupToNodes('parent');

    const expected = { x: 30, y: 17, w: 400, h: 413 };
    assert.deepEqual({ ...parent.bounds }, expected);
    assert.deepEqual({ ...child.extra.xzgGroups.parent.bounds }, expected);
    assert.deepEqual(root.extra, {});
    assert.deepEqual(collapsed.boundingRect, [50, 380, 80, 30]);
    assert.equal(redrawn, true);
    assert.equal(changed, true);
});

test('fit leaves locked and empty groups unchanged', () => {
    const { group, root } = harness();
    group._activateGroupGraph(root);
    const parent = group.groups.parent = { ...backup(), locked: true };
    const original = parent.bounds;
    root._nodes = [{ id: 1, boundingRect: [40, 60, 90, 120] }];
    group.fitGroupToNodes('parent');
    assert.equal(parent.bounds, original);

    parent.locked = false;
    root._nodes = [];
    group.fitGroupToNodes('parent');
    assert.equal(parent.bounds, original);
    assert.deepEqual(root.extra, {});
});

test('selection fit finds the related group and includes selected nodes outside its frame', () => {
    const { app, group, root } = harness();
    group._activateGroupGraph(root);
    const parent = group.groups.parent = { ...backup(), nodeIds: [1, 2] };
    const outside = { id: 3, boundingRect: [650, 170, 120, 80] };
    const inside = { id: 1, boundingRect: [60, 60, 140, 80] };
    const unselected = { id: 2, boundingRect: [240, 300, 100, 90] };
    root._nodes = [inside, unselected, outside];
    app.canvas.selected_nodes = { 1: inside, 3: outside };

    const target = group.getGroupFitTarget();
    assert.equal(target.gid, 'parent');
    group.fitGroupToNodes(target.gid, target.selectedNodes);

    assert.deepEqual({ ...parent.bounds }, { x: 40, y: 22, w: 750, h: 388 });
    assert.deepEqual([...root.extra.xzgGroups.parent.nodeIds], [1, 2, 3]);
    assert.deepEqual(outside.boundingRect, [650, 170, 120, 80]);
});

test('single selection expands the hovered group to include the selected node', () => {
    const { app, group, root } = harness();
    group._activateGroupGraph(root);
    const parent = group.groups.parent = { ...backup(), nodeIds: [1] };
    const outside = { id: 3, boundingRect: [650, 170, 120, 80] };
    root._nodes = [{ id: 1, boundingRect: [60, 60, 140, 80] }, outside];
    app.canvas.selected_nodes = { 3: outside };
    group.getGroupAtMouse = () => null;
    assert.equal(group.getGroupFitTarget().gid, null);
    group.getGroupAtMouse = () => 'parent';
    const target = group.getGroupFitTarget();
    group.fitGroupToNodes(target.gid, target.selectedNodes);
    assert.deepEqual({ ...parent.bounds }, { x: 40, y: 22, w: 750, h: 248 });
    assert.deepEqual([...root.extra.xzgGroups.parent.nodeIds], [1, 3]);
});

test('selection fit can use the hovered group when all selected nodes are outside', () => {
    const { app, group, root } = harness();
    group._activateGroupGraph(root);
    group.groups.parent = backup();
    root._nodes = [
        { id: 1, boundingRect: [720, 80, 80, 100] },
        { id: 2, boundingRect: [860, 180, 80, 100] },
    ];
    app.canvas.selected_nodes = { 1: root._nodes[0], 2: root._nodes[1] };
    assert.equal(group.getGroupFitTarget().gid, null);

    group.getGroupAtMouse = () => 'parent';
    const target = group.getGroupFitTarget();
    assert.equal(target.gid, 'parent');
    assert.deepEqual([...target.selectedNodes], root._nodes);
});

test('group overlay clips nodes once even where they overlap and follows the canvas', () => {
    const {root, app, group} = harness();
    group.overlay = {style: {}};
    group.groupEls = {g: {}};
    app.canvas.ds = {scale: 2, offset: [-10, 5]};
    root._nodes = [{boundingRect: [20, 10, 50, 50]}, {boundingRect: [50, 30, 50, 50]}];
    group._clipOverlayToNodes(300, 200);
    const holes = [...group.overlay.style.clipPath.matchAll(/M(\d+) (\d+)H(\d+)V(\d+)H\d+Z/g)]
        .slice(1).map(m => m.slice(1).map(Number));
    const count = (x, y) => holes.filter(([l,t,r,b]) => x >= l && x < r && y >= t && y < b).length;
    assert.equal(count(20, 31), 1);
    assert.equal(count(100, 100), 1);
    assert.equal(count(180, 160), 1);
    assert.equal(count(180, 40), 0);
    root._nodes[0].boundingRect[0] = 500;
    root._nodes.pop();
    group._clipOverlayToNodes(300, 200);
    assert.equal(group.overlay.style.clipPath, 'inset(0)');
});

test('group forwards nested output IDs and reports a rejected submission', async () => {
    const { app, group, root } = harness();
    const child = {_nodes: []};
    root._nodes.push({id: 35, subgraph: child});
    group._activeGraph = child;
    group.getGroupNodes = () => [{id: 8, constructor: {nodeData: {output_node: true}}}];
    let targets;
    app.queuePrompt = async (_, count, ids) => { targets = ids; return false; };
    assert.equal(await group.queueGroupOutputNodes('g'), false);
    assert.deepEqual([...targets], ['35:8']);
});

test('canvas redraw commits group geometry and opacity together during zoom', () => {
    const { app, group, frames, clock } = harness();
    const canvas = app.canvas;
    const ds = canvas.ds = { scale: 1, offset: [0, 0] };
    canvas.canvas = {
        addEventListener() {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1600, height: 900 })
    };
    let dirty = false;
    canvas.setDirty = () => { dirty = true; };
    const fills = [];
    canvas.ctx = {
        globalAlpha: 1,
        save() {},
        beginPath() {},
        roundRect(x, y, width, height) { this.rect = [x, y, width, height]; },
        fill() { fills.push({ opacity: this.globalAlpha, rect: this.rect }); },
        restore() { this.globalAlpha = 1; }
    };
    group._switchGraph = () => {};
    group._setupImmediateSync = () => {};
    group.syncNodeMembership = () => {};
    group.updateGroupStyle = () => {};
    const style = {};
    const parent = { ...backup(), fadeEnabled: true, bgColor: 'rgba(20, 30, 40, 0.5)' };
    group.overlay = {};
    group.syncOverlayPosition = () => {};
    group.groups = { parent };
    group.groupEls = { parent: { style, _xzgRefs: {}, querySelector: () => null } };
    group.setupCanvasBgDraw();
    group.startSyncLoop();
    const draw = () => {
        dirty = false;
        canvas.onDrawBackground(canvas.ctx);
    };
    draw();
    assert.equal(style.width, '600px');
    assert.equal(style.opacity, '1');

    ds.scale = 0.5;
    frames.shift()();
    assert.equal(dirty, true);
    assert.equal(style.width, '600px');
    draw();
    assert.equal(style.width, '300px');
    assert.equal(style.opacity, '0');
    assert.equal(fills.length, 1);

    frames.shift()();
    assert.equal(dirty, true);
    draw();
    clock.now = () => 500;
    draw();
    assert.equal(style.opacity, '0.5');
    assert.deepEqual(fills.at(-1), { opacity: 0.5, rect: [10, 38, 600, 382] });

    parent.fadeEnabled = false;
    draw();
    assert.equal(style.opacity, '1');
    assert.equal(fills.at(-1).opacity, 1);
});

test('plain group keeps its screen bounds in sync when the canvas background skips a frame', () => {
    const { app, group, frames } = harness();
    const ds = app.canvas.ds = { scale: 0.56, offset: [200, -80] };
    app.canvas.canvas = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1600, height: 900 }) };
    group._switchGraph = () => {};
    group._setupImmediateSync = () => {};
    group.syncNodeMembership = () => {};
    group.updateGroupStyle = () => {};
    const style = {};
    group.groups = { parent: backup() };
    group.groupEls = { parent: { style, _xzgRefs: {}, querySelector: () => null } };
    group.updatePositions();
    assert.equal(style.width, 600 * 0.56 + 'px');

    group.startSyncLoop();
    ds.scale = 0.83;
    ds.offset[0] = 100;
    frames.shift()();
    assert.equal(style.width, 600 * 0.83 + 'px');
    assert.equal(style.left, 110 * 0.83 + 'px');
    assert.deepEqual(group.groups.parent.bounds, backup().bounds);
});

test('entering a subgraph does not restore parent groups from any node backup', () => {
    for (const field of ['_xzgGroupData', '_xzgGroup', 'properties']) {
        const { root, app, group } = harness();
        const node = { id: 1, _xzgGroupId: 'parent' };
        node[field] = field === 'properties' ? { _xzgGroup: backup() } : backup();
        root.extra.xzgGroups = { parent: backup() };
        group._activateGroupGraph(root);
        const sub = { id: 'sub', extra: {}, _nodes: [node] };
        app.canvas.graph = sub;
        group.restoreGroups();
        assert.equal(Object.keys(group.groups).length, 0);
        assert.equal(root.extra.xzgGroups.parent.title, 'Main group');
        group._saveGraphGroups(sub);
        assert.equal(Object.keys(sub.extra.xzgGroups).length, 0);
        app.canvas.graph = root;
        group._switchGraph();
        assert.equal(group.groups.parent.title, 'Main group');
    }
});

test('root workflows retain legacy node backup recovery', () => {
    const { root, group } = harness();
    root._nodes = [{ id: 1, _xzgGroupId: 'parent', _xzgGroupData: backup() }];
    group.restoreGroups();
    assert.equal(group.groups.parent.title, 'Main group');
});

test('subgraph-owned groups remain recoverable and isolated across nested navigation', () => {
    const { root, app, group } = harness();
    const sub = { id: 'sub', extra: { xzgGroups: { parent: backup() } },
        _nodes: [{ id: 1, _xzgGroupId: 'parent', _xzgGroupData: backup() }] };
    app.canvas.graph = sub;
    group.restoreGroups();
    assert.equal(group.groups.parent.title, 'Main group');
    app.canvas.graph = { id: 'nested', extra: {}, _nodes: [] };
    group._switchGraph();
    assert.equal(Object.keys(group.groups).length, 0);
    app.canvas.graph = sub;
    group._switchGraph();
    assert.equal(group.groups.parent.title, 'Main group');
    assert.equal(root.extra.xzgGroups, undefined);
});

test('partial subgraph conversion clears every parent backup field', () => {
    const { root, group } = harness();
    group._activateGroupGraph(root);
    group.groups = { parent: { ...backup(), nodeIds: [1, 2] } };
    const node = { id: 1, _xzgGroupId: 'parent', _xzgGroupData: backup(),
        _xzgGroup: backup(), properties: { _xzgGroup: backup(), _xzgGroupId: 'parent' } };
    const sub = { extra: {}, _nodes: [node] };
    group._onSubgraphConverted({ id: 3, graph: root, subgraph: sub });
    assert.equal(node._xzgGroupId, null);
    assert.equal(node._xzgGroupData, null);
    assert.equal(node.properties._xzgGroup, undefined);
    assert.deepEqual(Array.from(group.groups.parent.nodeIds), [2, 3]);
    assert.equal(Object.keys(sub.extra.xzgGroups).length, 0);
});
