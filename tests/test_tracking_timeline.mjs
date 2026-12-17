import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import vm from "node:vm";

test("automatic tracking protects keys and dashed intervals in either direction", () => {
    const source = readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
    const part = (a,b) => source.slice(source.indexOf("const "+a+" ="),source.indexOf("const "+b+" ="));
    const keys = {2:[{}],5:[{}],6:[{}]};
    const regions = {3:{tracking_reliable:false}};
    const state = {trackId:1,frames:Array(9),manualKeyframes:{1:keys},fillEdges:true,
        srcKey:"v",autoTracking:{video_id:"v",tracks:{1:regions}}};
    const spans = vm.runInNewContext(part("inEmptyRange","editFrame") +
        part("isNaturalTransitionFrame","drawActiveOverlay") + part("trackingSpans","runMaskTracking") +
        "\ntrackingSpans", {state});
    const ends = (direction,start) => Array.from(spans(direction,start,keys), span => span.end);
    assert.deepEqual(ends(0,2),[0]);
    assert.deepEqual(ends(0,3),[]);
    assert.deepEqual(ends(-1,5),[]);
    assert.deepEqual(ends(0,6),[8]);
    state.hiddenTransitions = {1:[[2,5]]};
    assert.deepEqual(ends(1,2),[5]);
    assert.deepEqual(ends(-1,5),[2]);
    assert.deepEqual(ends(1,5),[]);
    state.hiddenTransitions = {};
    regions[4] = {tracking_reliable:true};
    assert.deepEqual(ends(1,2),[5]);
});

test("convert selected tracking once, preserve manual keys and interpolate failed samples", () => {
    const source = readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
    const box = x => ({x1:x, x2:x+.1, y1:0, y2:.1});
    const tracks = {1:{0:box(.9),2:box(.2),4:{...box(.2),tracking_reliable:false},6:box(.6)},2:{0:box(.1)}};
    const state = {trackId:1, frames:Array(4), sampleIdx:[0,2,4,6], fillEdges:true,
        manualKeyframes:{1:{0:[box(0)]}}, autoTracking:{tracks}, trackingPins:{1:{}},
        trackingAreas:{1:{}}, hiddenTransitions:{1:[[1,3]]}, emptyRanges:{}};
    let writes = 0;
    const helpers = source.slice(source.indexOf("const interpolateRectangle ="), source.indexOf("const drawRegionBox =", source.indexOf("const convertTrackingToKeys =")));
    const api = vm.runInNewContext(helpers + "\n({convertTrackingToKeys,visibleTrackRegions})", {
        state, structuredClone, extraSelectedTracks:new Set(), activeAutoTracks:()=>tracks,
        stopPlay(){}, hidePinHint(){}, clearGlobalEditPreview(){}, writeData(){writes++}, refreshTrackBtns(){}, redraw(){}, trackingNotice(){}
    });
    api.convertTrackingToKeys();
    assert.equal(writes,1);
    assert.deepEqual(Object.keys(state.manualKeyframes[1]),["0","1","3"]);
    assert.equal(state.manualKeyframes[1][0][0].x1,0);
    assert.ok(api.visibleTrackRegions(1,2)[0].x1 > .2 && api.visibleTrackRegions(1,2)[0].x1 < .6);
    assert.deepEqual(Object.keys(tracks),["2"]);
    assert.equal(state.trackingPins[1],undefined);
});

test("selecting sparse track 3 keeps only frame 77 bright", () => {
    const source = readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
    const draw = source.indexOf("const drawKfBar =");
    const lanes = source.slice(source.indexOf("const tracks = activeAutoTracks();", draw),
        source.indexOf("kfBar.innerHTML", source.indexOf("const drawTrackingSegments", draw)));
    for (const trackId of [3, 1]) for (const external of [true, false]) for (const fillEdges of [true, false]) {
        const bars = [];
        vm.runInNewContext(lanes, {
            state: {trackId, fillEdges, emptyRanges: fillEdges ? {3: [[2,5]]} : {}}, nf: 200, win: {start: 0, end: 199},
            activeAutoTracks: () => ({3: {77: {}}}), kfsAll: {}, tids: [3],
            isImportedCurveTrack: () => external,
            TRACK_COLORS: ["#e6534a", "#43b860", "#dfb92b"],
            playbackRowHeight: 20, laneHeight: 14, posX: frame => frame * 10,
            document: {createElement: () => ({style: {}})},
            frag: {appendChild: el => bars.push(el.style.cssText)},
        });
        assert.equal(bars.length, 2);
        assert.match(bars[0], external && !fillEdges ? /background:#000000;/ : /background:#dfb92b55;/);
        assert.match(bars[1], /left:769px;.*width:2px;.*background:#dfb92b;/);
    }
    const bars = [];
    vm.runInNewContext(lanes, {
        state: {trackId: 1, emptyRanges: {}, sampleIdx: [0, 10, 20, 30, 40, 50, 60]},
        nf: 7, win: {start: 0, end: 6}, isImportedCurveTrack: () => true,
        activeAutoTracks: () => ({1: {10: {}, 20: {}, 40: {tracking_reliable:false}, 50: {}, 60: {}}}),
        kfsAll: {}, tids: [1], TRACK_COLORS: ["#e6534a"],
        playbackRowHeight: 20, laneHeight: 14, posX: frame => frame * 10,
        document: {createElement: () => ({style: {}})},
        frag: {appendChild: el => bars.push(el.style.cssText)},
    });
    assert.equal(bars.length, 4);
    assert.match(bars[0], /left:0px;.*width:60px;.*background:#000000;/);
    assert.match(bars[1], /left:10px;.*width:10px;.*background:#e6534a;/);
    assert.match(bars[2], /left:39px;.*width:2px;.*background:#e6534a55;/);
    assert.match(bars[3], /left:50px;.*width:10px;.*background:#e6534a;/);
});

test("manual keys keep tracking connected at either end and inside a run", () => {
    const source = readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
    const start = source.indexOf("const drawTrackingSegments =");
    const draw = source.slice(start, source.indexOf("tids.forEach", start));
    for (const [key, frames] of [[4, [2,3,4]], [4, [2,3]], [2, [3,4]], [3, [2,4]]]) {
        const bars = [];
        vm.runInNewContext(source.slice(source.indexOf("const hasTrackedFrameBetween ="), source.indexOf("const clearIntervalTracking =")) + draw + '\ndrawTrackingSegments(1, 8, "red", false);', {
            state: {}, nf: 8, win: {start: 1, end: 6},
            tracks: {1: Object.fromEntries(frames.map(f => [f, {}]))},
            kfsAll: {1: {[key]: [{}]}}, posX: frame => (frame - 1) * 70,
            document: {createElement: () => ({style: {}})},
            frag: {appendChild: el => bars.push(el.style.cssText)},
        });
        assert.equal(bars.length, 1);
        assert.match(bars[0], /left:70px;.*width:140px;/);
    }
});

test("natural transitions can be removed for retracking and restored in both modes", () => {
    const source = readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
    const menu = source.slice(source.indexOf("const hasTrackedFrameBetween ="), source.indexOf("const editFrame ="));
    const start = source.indexOf("const drawTrackingSegments =");
    const draw = source.slice(start, source.indexOf("tids.forEach", start));
    for (const fillEdges of [true, false]) {
        const keys = {1: {0: [{}], 5: [{}]}};
        const state = {frames: Array(6), srcKey: "video", manualKeyframes: keys, hiddenTransitions: {}, emptyRanges: {}, fillEdges};
        const bars = [];
        const context = {
            inEmptyRange: () => false, state, kfsAll: keys, trackingRequest: null, tracks: {}, nf: 6, win: {start: 0, end: 5},
            activeAutoTracks: () => ({}), posX: f => f * 10,
            writeData() {}, redraw() {}, refreshTrackBtns() {},
            setEmptyRanges(tid, ranges) { state.emptyRanges[tid] = ranges; },
            document: {createElement: () => ({style: {}, appendChild() {}, addEventListener() {}})},
            frag: {appendChild: el => bars.push(el)},
        };
        const api = vm.runInNewContext(menu + draw + "\n({menu: dashedSegmentMenuItems, draw: drawTrackingSegments, visible: visibleTrackRegions})", context);
        const items = api.menu(1, 0, 5);
        assert.equal(items.length, fillEdges ? 1 : 2);
        assert.equal(items.some(item => item.label === "删除区间遮罩"), !fillEdges);
        assert.equal(items[0].label, "删除自然过渡");
        items[0].fn();
        assert.equal(api.visible(1, 4), keys[1][0]);
        assert.equal(api.visible(1, 5), keys[1][5]);
        api.draw(1, 8, "red", false);
        assert.equal(bars.length, 0);
        assert.deepEqual(state.emptyRanges, {});
        assert.deepEqual(Object.keys(keys[1]), ["0", "5"]);
        const restore = api.menu(1, 0, 5)[0];
        assert.equal(restore.label, "增加自然过渡");
        restore.fn();
        api.draw(1, 8, "red", false);
        assert.equal(bars.length, 1);
        if (!fillEdges) {
            state.trackingPins = {1: {2: {manual:true}, 3: {}}};
            context.tracks[1] = {1: {}, 4: {tracking_reliable:false}};
            context.activeAutoTracks = () => context.tracks;
            api.menu(1, 0, 5)[1].fn();
            assert.equal(context.tracks[1], undefined);
            assert.deepEqual(state.trackingPins[1], {});
            bars.length = 0;
            api.draw(1, 8, "red", false);
            assert.equal(bars.length, 0);
            assert.equal(JSON.stringify(state.emptyRanges[1]), "[[1,4]]");
            state.emptyRanges = {};
            api.draw(1, 8, "red", false);
            assert.equal(bars.length, 0);

        }
    }
});

test("required masks fill imported gaps and protect the last manual box", () => {
    const source = readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
    const helpers = source.slice(source.indexOf("const inEmptyRange ="), source.indexOf("const editFrame ="));
    const tracks = {1: {2: {x1: 0.2}, 6: {x1: 0.6}}};
    const state = {frames: Array(9), srcKey: "v", fillEdges: true, manualKeyframes: {},
        autoTracking: {video_id: "v", tracks, external_tracks: {1: true}}, emptyRanges: {1: [[0,8]]}};
    const api = vm.runInNewContext(helpers + "\n({visible: visibleTrackRegions, remove: removeManualKeyframe})",
        {state, activeAutoTracks: () => tracks});
    for (let f = 0; f < 9; f++) assert.equal(api.visible(1, f)[0], tracks[1][f <= 4 ? 2 : 6]);
    delete tracks[1];
    state.manualKeyframes[1] = {4: [{x1: 0.4}]};
    assert.equal(api.remove(1, 4), false);
    for (let f = 0; f < 9; f++) assert.equal(api.visible(1, f)[0].x1, 0.4);
});

test("deleting tracking restores interpolation and the track-colored dashed line", () => {
    const source = readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
    const helpers = source.slice(source.indexOf("const interpolateRectangle ="), source.indexOf("const editFrame ="));
    const start = source.indexOf("const drawTrackingSegments =");
    const draw = source.slice(start, source.indexOf("tids.forEach", start));
    const tracks = {1: {}};
    const keys = {1: {1: [{x1: 0.2,x2:0.3,y1:0,y2:0.1}]}};
    const state = {frames: Array(7), sampleIdx: [0,2,4,6,8,10,12], manualKeyframes: keys,
        fillEdges: true, hiddenTransitions: {}, trackingPins: {1: {1: {manual:true}, 2: {}, 3: {}, 6: {}}},
        srcKey: "v", autoTracking: {video_id:"v", tracks}};
    const bars = [];
    const api = vm.runInNewContext(helpers + draw + "\n({draw:drawTrackingSegments, find:findTransitionInterval, menu:dashedSegmentMenuItems, visible:visibleTrackRegions})", {
        state, kfsAll:keys, tracks, activeAutoTracks:()=>tracks, trackingRequest:null,
        nf:7, win:{start:0,end:6}, posX:f=>f*10, writeData(){}, redraw(){},
        document:{createElement:()=>({style:{},appendChild(child){this.child=child},addEventListener(){}})},
        frag:{appendChild:el=>bars.push(el)},
    });
    api.draw(1, 8, "red", false);
    assert.equal(bars.length, 0);
    assert.equal(api.find(1, 3), null);
    keys[1][5] = [{x1:0.8,x2:0.9,y1:0,y2:0.1}];
    Object.assign(tracks[1], {0:{},4:{},6:{tracking_reliable:false},12:{}});
    api.draw(1, 8, "red", false);
    assert.equal(bars.filter(bar => bar.style.pointerEvents === "auto").length, 0);
    assert.equal(api.visible(1,4), keys[1][1]);
    for (const frame of [2,3,4]) assert.deepEqual([...api.find(1,frame)], [1,5]);
    api.menu(1,1,5)[0].fn();
    assert.deepEqual(Object.keys(tracks[1]), ["0","12"]);
    assert.deepEqual(Object.keys(state.trackingPins[1]), ["1","6"]);
    assert.ok(Math.abs(api.visible(1,3)[0].x1 - 0.5) < 1e-8);
    for (const color of ["#abcdef", "#123456"]) {
        bars.length = 0;
        api.draw(1, 8, color, false);
        assert.ok(bars.find(bar => bar.child).child.style.cssText.includes(color + " 0 4px"));
    }
    assert.equal(api.visible(1,5),keys[1][5]);
});

test("allow-empty mode interpolates across a removed middle key until explicit interval deletion", () => {
    const source = readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
    const helpers = source.slice(source.indexOf("const interpolateRectangle ="), source.indexOf("const editFrame ="));
    const box = x => [{x1:x, x2:x+0.1, y1:0.1, y2:0.3}];
    const keys = {1: box(0.1), 3: box(0.8), 5: box(0.5)};
    const state = {frames:Array(7), fillEdges:false, manualKeyframes:{1:keys}, emptyRanges:{}, hiddenTransitions:{}};
    const api = vm.runInNewContext(helpers + "\n({remove:removeManualKeyframe, visible:visibleTrackRegions, clear:deleteIntervalMasks})",
        {state, activeAutoTracks:()=>({})});
    assert.equal(api.remove(1,3), true);
    assert.deepEqual(Object.keys(keys), ["1","5"]);
    assert.deepEqual(state.emptyRanges, {});
    assert.ok(Math.abs(api.visible(1,3)[0].x1 - 0.3) < 1e-8);
    api.clear(1,1,5);
    assert.equal(api.visible(1,3).length, 0);
});
test("pin hint disappears after four seconds without a fullscreen redraw", () => {
    const source = readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
    const setup = source.slice(source.indexOf("let activePinHint ="), source.indexOf("const drawActiveOverlay ="));
    const start = source.indexOf("if (showPins && !state.drawing");
    const render = source.slice(start, source.indexOf("if (hasRect)", start));
    let expire, count = 0;
    const bounds = {left:0, top:0, width:1920, height:1080};
    const draw = vm.runInNewContext("let trackingPinHintShown = false;" + setup + "(() => {" + render + "})", {
        state:{}, showPins:true, trackHasPins:()=>false, rect:{x2:.5,y1:.5}, cr:bounds, or:bounds,
        brushOverlay:{clientWidth:1920,clientHeight:1080},
        document:{createElement:()=>({style:{},offsetWidth:150,offsetHeight:20,remove(){count--}})},
        canvasWrapper:{appendChild(){count++}},
        setTimeout(fn,ms){assert.equal(ms,4000); expire=fn}
    });
    draw();
    assert.equal(count,1);
    expire();
    assert.equal(count,0);
    draw();
    assert.equal(count,0);
});

test("pin hints follow the entire active track across frames", () => {
    const source = readFileSync(new URL("../web/xzg_points_editor.js", import.meta.url), "utf8");
    const helpers = source.slice(source.indexOf("const currentPins ="), source.indexOf("const isNaturalTransitionFrame ="));
    const state = {trackId:1, frameIdx:5, trackingPins:{1:{0:{manual:true,points:[[.2,.3]]}},2:{3:{points:[]}}}};
    const hasPins = vm.runInNewContext(helpers + "\ntrackHasPins", {state});
    assert.equal(hasPins(), true);
    state.trackId = 2;
    assert.equal(hasPins(), false);
    state.trackingPins[2][8] = {points:[[.2,.3,0]]};
    assert.equal(hasPins(), true);
    delete state.trackingPins[2];
    assert.equal(hasPins(), false);
});
