import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const source=fs.readFileSync(new URL("../web/xzg_points_editor.js",import.meta.url),"utf8");
function harness(manual,frame=5) {
    const state={manualKeyframes:manual,frames:Array(11),fillEdges:true,frameIdx:frame,trackId:1,image:{},mode:'manual',shapeSelected:true,tool:'rect'};
    const handlers={}; let writes=0;
    const wrapper={addEventListener:(key,fn)=>handlers[key]=fn,setPointerCapture(){}};
    const ctx=vm.createContext({state,suppressPreviewContextMenuUntil:0,canvasWrapper:wrapper,canvas:{getBoundingClientRect:()=>({width:1000,height:1000})},
        previewScrub:null,curveHoverPointer:null,curveAltDown:false,_solo:false,CONTROL_HIT_RADIUS:15,CURVE_CONTROL_HIT_RADIUS:10,controlScreenScale:()=>1,
        calcLayout:()=>({imgW:100,imgH:100}),toImg:e=>({x:e.x*100,y:e.y*100}),
        stopPlay(){},refreshTrackBtns(){},refreshToolBtn(){},updateCurveCursor(){},redraw(){},drawActiveOverlay(){},clearBrushOverlay(){},
        writeData(){writes++},curvePoly:curve=>curve.map(q=>[q.x,q.y]),
        insideCurve:()=>true,hitCurveSegment:()=>null,smoothCurve(){},hitEditableRegion:(r,p)=>r.curve ? p.x < .8 : (p.x>=r.x1&&p.x<=r.x2&&p.y>=r.y1&&p.y<=r.y2)
    });
    const helpers=source.slice(source.indexOf('        const polySignedArea ='),source.indexOf('        const drawRegionBox ='));
    const target=source.slice(source.indexOf('        const rectDragTarget ='),source.indexOf('        const updateCurveCursor ='));
    const start=source.indexOf("        canvasWrapper.addEventListener('pointerdown'",source.indexOf('// ---- 框选交互 ----'));
    const events=source.slice(start,source.indexOf("        canvasWrapper.addEventListener('contextmenu'",start));
    const controls=source.slice(source.indexOf('        const curveCornerGuide ='),source.indexOf('        const drawActiveOverlay ='));
    const cubic=source.slice(source.indexOf('        const isCurveCorner ='),source.indexOf('        // 命中范围'));
    const saveCurve=source.slice(source.indexOf('        const importedAnchorTangent ='),source.indexOf('        const cancelCurve ='));
    vm.runInContext(helpers+cubic+controls+target+saveCurve+events+"\nglobalThis.visible = visibleTrackRegions;globalThis.controls = curveControls;globalThis.upgrade = upgradeImportedCurve;",ctx);
    const event=(x,y)=>({x,y,button:0,pointerId:1,altKey:false});
    return {state,handlers,event,visible:ctx.visible,controls:ctx.controls,upgrade:ctx.upgrade,writes:()=>writes};
}

test('tracking pins can be added outside the box, corrected, and deleted per frame', () => {
    const rect = {x1:.2,y1:.2,x2:.6,y2:.6};
    const h = harness({1:{5:[rect]}});
    const click = (x,y,button=0) => ({...h.event(x,y),shiftKey:true,button,preventDefault(){},stopPropagation(){}});
    h.handlers.pointerdown(click(.8,.3));
    h.handlers.pointerup(click(.8,.3));
    const frames = h.state.trackingPins[1];
    assert.equal(frames[5].points[0][0], .8);
    h.state.frameIdx = 6;
    frames[6] = {points:[[.7,.3,0]]};
    h.handlers.pointerdown({...click(.7,.3),shiftKey:false});
    h.handlers.pointermove(h.event(.65,.35));
    h.handlers.pointerup(h.event(.65,.35));
    assert.deepEqual(frames[6].points[0], [.7,.3,0]);
    h.handlers.pointerdown(click(.7,.3));
    h.handlers.pointermove(click(.65,.35));
    h.handlers.pointerup(click(.65,.35));
    assert.deepEqual(Array.from(frames[6].points[0]), [.65,.35,2]);
    assert.equal(frames[6].manual, true);
    h.handlers.pointerdown(click(.65,.35,2));
    assert.equal(frames[6], undefined);
    assert.equal(frames[5].points.length, 1);
    assert.equal(h.writes(), 3);
    assert.equal(h.state.manualKeyframes[1][6], undefined);
});

test('blank clicks do not start a draft over a tracked or interpolated curve', () => {
    const curve = [[.2,.2],[.5,.2],[.35,.5]].map(([x,y]) => ({x,y,in:{x,y},out:{x,y}}));
    const region = {curve,poly:curve.map(({x,y}) => [x,y])};
    const h = harness({1:{0:[region],10:[region]}});
    h.state.tool = 'brush';
    h.handlers.pointerdown(h.event(.9,.9));
    assert.ok(!h.state.curveDraft);
    assert.equal(h.state.manualKeyframes[1][5], undefined);
    h.state.srcKey = 'video';
    h.state.autoTracking = {video_id:'video', tracks:{1:{5:region}}};
    h.handlers.pointerdown(h.event(.9,.9));
    assert.ok(!h.state.curveDraft);
    assert.equal(h.writes(), 0);
});

test('edge fill follows the first and last authored masks and can be switched off', () => {
    const first = {x1:.1,y1:.1,x2:.4,y2:.4};
    const last = {x1:.3,y1:.3,x2:.6,y2:.6};
    const h = harness({1:{3:[first]}});
    assert.equal(h.visible(1, 0)[0], first);
    assert.equal(h.visible(1, 10)[0], first);
    h.state.manualKeyframes[1][7] = [last];
    assert.equal(h.visible(1, 0)[0], first);
    assert.equal(h.visible(1, 10)[0], last);
    assert.deepEqual(Object.keys(h.state.manualKeyframes[1]), ["3", "7"]);
    h.state.fillEdges = false;
    assert.equal(h.visible(1, 0).length, 0);
    assert.equal(h.visible(1, 10).length, 0);
    assert.equal(h.visible(1, 5).length, 1);
});

test('curve anchor hit area wins near the point and the outline margin blocks whole dragging', () => {
    const curve = [[.2,.2],[.6,.2],[.6,.6],[.2,.6]].map(([x,y]) => ({
        x, y, in:{x,y}, out:{x,y}, roundness:0, auto:false,
    }));
    const h = harness({1:{5:[{curve,poly:curve.map(q => [q.x,q.y])}]}});
    h.handlers.pointerdown(h.event(.208,.2));
    assert.equal(h.state.curveDrag.kind, 'anchor');
    h.handlers.pointerup(h.event(.208,.2));
    h.handlers.pointerdown(h.event(.4,.204));
    assert.equal(h.state.curveDrag, null);
    h.handlers.pointerdown(h.event(.4,.4));
    assert.equal(h.state.curveDrag.kind, 'whole');
});

test('imported curve handles use outward screen-space normals with either winding', () => {
    const outline = [[.12,.13],[.35,.21],[.718,.338],[.75,.64],[.16,.65]];
    const bounds = {width:1400,height:720};
    const h = harness({1:{}});
    const makeCurve = points => points.map(([x,y],i) => {
        const [px,py] = points[(i + points.length - 1) % points.length];
        const [nx,ny] = points[(i + 1) % points.length];
        return {x,y,in:{x:(2*x+px)/3,y:(2*y+py)/3},out:{x:(2*x+nx)/3,y:(2*y+ny)/3}};
    });
    const curve = makeCurve(outline);
    const reverse = makeCurve(outline.slice().reverse());
    const {handles, anchors} = h.controls(curve,bounds,1);
    const reversed = h.controls(reverse,bounds,1).handles;
    const [tx,ty] = [(.718-.35)*bounds.width,(.338-.21)*bounds.height];
    const drawn = [(handles[1].x-anchors[1].x)*bounds.width,(handles[1].y-anchors[1].y)*bounds.height];
    assert.ok(Math.abs(drawn[0]*tx+drawn[1]*ty)<1e-8);
    assert.ok(handles[1].uy<0);
    assert.ok(Math.abs(handles[1].ux-reversed[3].ux)<1e-9);
    assert.ok(Math.abs(handles[1].uy-reversed[3].uy)<1e-9);
});

test('imported curves show their true Bézier anchor instead of the corner guide intersection', () => {
    const curve = [
        {x:0,y:0,in:{x:0,y:0},out:{x:.55,y:0}},
        {x:1,y:1,in:{x:1,y:.45},out:{x:1,y:1.55}},
        {x:0,y:2,in:{x:.55,y:2},out:{x:0,y:2}},
    ];
    const h = harness({1:{}});
    const bounds = {width:800,height:600};
    const legacy = h.controls(curve,bounds,1);
    assert.ok(legacy.anchors[1].x > curve[1].x);
    h.state.autoTracking = {external_tracks:{1:true}};
    const imported = h.controls(curve,bounds,1);
    assert.equal(imported.guides[1],null);
    assert.equal(imported.anchors[1],curve[1]);
    assert.equal(imported.handles[1].y,curve[1].y);
});

test('moving a curve anchor preserves both Bézier and visible handle directions', () => {
    const curve = [[.2,.2],[.6,.2],[.6,.6],[.2,.6]].map(([x,y]) => ({
        x, y, in:{x:x-.03,y}, out:{x:x+.04,y}, roundness:.25, auto:true,
    }));
    const h = harness({1:{5:[{curve,poly:curve.map(({x,y})=>[x,y])}]}});
    const bounds = {width:1000,height:1000};
    const directions = () => h.controls(curve,bounds,1).handles.map(({ux,uy})=>[ux,uy]);
    const before = directions();
    h.handlers.pointerdown(h.event(.2,.2));
    assert.equal(h.state.curveDrag.kind,'anchor');
    h.handlers.pointermove(h.event(.28,.35));
    h.handlers.pointerup(h.event(.28,.35));
    assert.ok(Math.abs(curve[0].x-.264)<1e-9 && Math.abs(curve[0].y-.32)<1e-9);
    assert.ok(Math.abs(curve[0].in.x-curve[0].x+.03)<1e-9);
    assert.ok(Math.abs(curve[0].out.x-curve[0].x-.04)<1e-9);
    assert.equal(curve[0].in.y,curve[0].y);
    assert.equal(curve[0].out.y,curve[0].y);
    directions().forEach(([x,y],i)=>{
        assert.ok(Math.abs(x-before[i][0])<1e-9 && Math.abs(y-before[i][1])<1e-9);
    });
});

test('upgrading an imported curve uses the same local tangent as handle dragging', () => {
    const curve = [[.1,.2],[.2,.2],[.8,.5],[.1,.7]].map(([x,y])=>({x,y,in:{x,y},out:{x,y}}));
    const node = curve[1];
    const angle = Math.atan2(.3,.6) / 2;
    const ux = Math.cos(angle), uy = Math.sin(angle);
    node.in = {x:node.x-ux*.1/3,y:node.y-uy*.1/3};
    node.out = {x:node.x+ux*.1/3,y:node.y+uy*.1/3};
    const region = {curve};
    const h = harness({1:{}});
    assert.equal(h.upgrade(region),true);
    assert.ok(Math.abs(Math.hypot(node.in.x-node.x,node.in.y-node.y)-.1/3)<1e-9);
    assert.ok(Math.abs(Math.hypot(node.out.x-node.x,node.out.y-node.y)-Math.hypot(.6,.3)/3)<1e-9);
    assert.ok(Math.abs((node.out.x-node.x)*.3-(node.out.y-node.y)*.7)<1e-9);
    assert.equal(h.upgrade(region),false);
    assert.deepEqual(curve[0].in,{x:.1,y:.2});
});

test('import limits oversized handles before drawing and refreshes the output polygon', () => {
    const h = harness({});
    const curve = [[.2,.2],[.3,.2],[.3,.8],[.2,.8]].map(([x,y]) => ({
        x, y, in:{x,y}, out:{x,y}, auto:false,
    }));
    curve[0].out = {x:.45,y:.24};
    curve[1].in = {x:.05,y:.16};
    const region = {curve, poly:[]};
    assert.equal(h.upgrade(region, {width:1920,height:1080}), true);
    assert.ok(curve[0].out.x <= .2 + .1/3 + 1e-9);
    assert.ok(curve[1].in.x >= .3 - .1/3 - 1e-9);
    assert.equal(region.poly.length, 4);
    assert.equal(curve[0].x, .2);
    assert.equal(curve[1].x, .3);
});

test('curve tool can draw and close a new outline over a rectangle', () => {
    const rect = {x1:.1,y1:.1,x2:.8,y2:.8};
    const h = harness({1:{5:[rect]}});
    h.state.tool = 'brush';
    for (const [x,y] of [[.2,.2],[.5,.25],[.35,.6]]) {
        h.handlers.pointerdown(h.event(x,y));
        h.handlers.pointerup(h.event(x,y));
    }
    assert.equal(h.state.curveDraft.length, 3);
    assert.equal(h.state.manualKeyframes[1][5][0], rect);
    h.handlers.pointerdown(h.event(.2,.2));
    h.handlers.pointerup(h.event(.2,.2));
    assert.equal(h.state.curveDraft, null);
    assert.equal(h.state.manualKeyframes[1][5][0].curve.length, 3);
});

test('curve bounds midpoints resize one axis and corners resize both axes', () => {
    const makeCurve = () => [[.2,.2],[.6,.2],[.6,.6],[.2,.6]].map(([x,y]) => ({
        x, y, in:{x,y}, out:{x,y}, auto:false,
    }));
    for (const corner of [false,true]) {
        const curve = makeCurve();
        const h = harness({1:{5:[{curve, poly:curve.map(({x,y}) => [x,y])}]}});
        const y = corner ? .188 : .4;
        h.handlers.pointerdown(h.event(.188,y));
        h.handlers.pointermove(h.event(.138,y-.07));
        h.handlers.pointerup(h.event(.138,y-.07));
        if (corner) {
            assert.ok(curve[0].x < .2 && curve[0].y < .2);
            assert.ok(Math.abs(curve[2].x - .6) < .002);
            assert.ok(Math.abs(curve[2].y - .6) < .003);
        } else {
            assert.ok(curve[0].x < .2);
            assert.ok(Math.abs(curve[2].x - .6) < .002);
            assert.equal(curve[0].y, .2);
            assert.equal(curve[2].y, .6);
        }
    }
});

test('dragging the four curve bounds edges between controls leaves the curve in place', () => {
    for (const frame of [0, 5]) {
        for (const [x,y] of [[.188,.3],[.612,.3],[.3,.188],[.3,.612]]) {
            const curve = [[.2,.2],[.6,.2],[.6,.6],[.2,.6]].map(([x,y]) => ({
                x,y,in:{x,y},out:{x,y},auto:false,
            }));
            const region = {curve,poly:curve.map(({x,y})=>[x,y])};
            const h = harness({1:{0:[region]}}, frame);
            const before = JSON.stringify(h.state.manualKeyframes);
            h.handlers.pointerdown(h.event(x,y));
            assert.ok(!h.state.curveDrag);
            h.handlers.pointermove(h.event(x+.05,y-.04));
            h.handlers.pointerup(h.event(x+.05,y-.04));
            assert.equal(JSON.stringify(h.state.manualKeyframes), before);
            assert.equal(h.writes(), 0);
        }
    }
});

test('dragging an interpolated rectangle creates this frame without changing source keys',()=>{
    const a={x1:.1,y1:.1,x2:.4,y2:.4}, b={x1:.3,y1:.3,x2:.6,y2:.6};
    const h=harness({1:{0:[a],10:[b]}});
    h.handlers.pointerdown(h.event(.35,.35));
    h.handlers.pointermove(h.event(.45,.4));
    h.handlers.pointerup(h.event(.45,.4));
    const r=h.state.manualKeyframes[1][5][0];
    assert.ok(Math.abs(r.x1-.3)<1e-9); assert.ok(Math.abs(r.y1-.25)<1e-9);
    assert.equal(a.x1,.1);assert.equal(b.x1,.3);assert.equal(h.writes(),1);
});

test('dragging after the last keyframe copies the held rectangle',()=>{
    const a={x1:.1,y1:.1,x2:.4,y2:.4};
    const h=harness({1:{0:[a]}});
    h.handlers.pointerdown(h.event(.25,.25));
    h.handlers.pointermove(h.event(.35,.35));
    h.handlers.pointerup(h.event(.35,.35));
    assert.ok(Math.abs(h.state.manualKeyframes[1][5][0].x1-.2)<1e-9);
    assert.equal(a.x1,.1);
});

test('dragging a dashed curve preserves editable handles and the original keyframe',()=>{
    const curve=[[.1,.1],[.5,.1],[.3,.5]].map(([x,y])=>({x,y,in:{x:x-.02,y},out:{x:x+.02,y},auto:false}));
    const snapshot=JSON.stringify(curve);
    const h=harness({1:{0:[{curve,poly:curve.map(q=>[q.x,q.y])}]}});
    h.handlers.pointerdown(h.event(.3,.2));
    h.handlers.pointermove(h.event(.4,.3));
    h.handlers.pointerup(h.event(.4,.3));
    const result=h.state.manualKeyframes[1][5][0];
    assert.ok(Math.abs(result.curve[0].x-.2)<1e-9);
    assert.ok(Math.abs(result.curve[0].in.x-.18)<1e-9);
    assert.equal(JSON.stringify(curve),snapshot);assert.equal(h.writes(),1);
});

test('moving a whole curve keeps the intervening frames in pure translation', () => {
    const curve = [[.1,.1],[.38,.13],[.29,.37],[.14,.31]].map(([x,y]) => ({
        x, y, in:{x:x-.02,y}, out:{x:x+.02,y}, auto:false,
    }));
    const copy = structuredClone(curve);
    const region = anchors => ({curve:anchors,poly:anchors.map(({x,y})=>[x,y])});
    const h = harness({1:{0:[region(curve)],10:[region(copy)]}},10);
    h.handlers.pointerdown(h.event(.24,.21));
    assert.equal(h.state.curveDrag.kind,'whole');
    h.handlers.pointermove(h.event(.69,.54));
    h.handlers.pointerup(h.event(.69,.54));
    const middle = h.visible(1,5)[0].curve;
    for (let i=0; i<curve.length; i++) {
        for (const [base, moved] of [[curve[i],middle[i]],[curve[i].in,middle[i].in],[curve[i].out,middle[i].out]]) {
            assert.ok(Math.abs(moved.x-base.x-.225)<1e-9);
            assert.ok(Math.abs(moved.y-base.y-.165)<1e-9);
        }
    }
});

test('clicking away from a dashed outline does not promote it',()=>{
    const h=harness({1:{0:[{x1:.1,y1:.1,x2:.4,y2:.4}]}});
    h.handlers.pointerdown(h.event(.9,.9));
    assert.equal(h.state.manualKeyframes[1][5],undefined);
});

test('clicking a tracked rectangle without dragging saves a manual keyframe', () => {
    const rect = {x1:.2,y1:.2,x2:.4,y2:.4};
    const h = harness({1:{0:[{x1:.1,y1:.1,x2:.3,y2:.3}]}});
    h.state.srcKey = 'video';
    h.state.autoTracking = {video_id:'video', tracks:{1:{5:rect}}};
    h.handlers.pointerdown(h.event(.3,.3));
    h.handlers.pointerup(h.event(.3,.3));
    assert.deepEqual({...h.state.manualKeyframes[1][5][0]}, rect);
    assert.equal(h.writes(), 1);
});


test('an interpolated curve can become a draggable keyframe without losing its handles',()=>{
    const make=dx=>[[.1,.1],[.5,.1],[.3,.5]].map(([x,y])=>({x:x+dx,y,in:{x:x+dx-.02,y},out:{x:x+dx+.02,y},auto:false}));
    const a=make(0),b=make(.2);
    const h=harness({1:{0:[{curve:a,poly:a.map(q=>[q.x,q.y])}],10:[{curve:b,poly:b.map(q=>[q.x,q.y])}]}});
    h.handlers.pointerdown(h.event(.3,.2));h.handlers.pointermove(h.event(.4,.3));h.handlers.pointerup(h.event(.4,.3));
    const c=h.state.manualKeyframes[1][5][0].curve;
    assert.ok(Math.abs(c[0].x-.3)<1e-9);assert.ok(Math.abs(c[0].in.x-.28)<1e-9);
    assert.equal(a[0].x,.1);assert.ok(Math.abs(b[0].x-.3)<1e-9);
});

test('a rectangle keeps its full width while moving partially and fully off screen', () => {
    const box = {x1:.6,y1:.2,x2:.9,y2:.6};
    const h = harness({1:{5:[box]}});
    h.handlers.pointerdown(h.event(.75,.4));
    h.handlers.pointermove(h.event(.95,.4));
    assert.ok(Math.abs(box.x2 - 1.1) < 1e-9);
    h.handlers.pointermove(h.event(1.3,.4));
    h.handlers.pointerup(h.event(1.3,.4));
    assert.ok(box.x1 > 1);
    assert.ok(Math.abs(box.x2 - box.x1 - .3) < 1e-9);
});

test('a dashed rectangle corner can resize directly into a keyframe',()=>{
    const a={x1:.1,y1:.1,x2:.4,y2:.4};const h=harness({1:{0:[a]}});
    h.handlers.pointerdown(h.event(.4,.4));h.handlers.pointermove(h.event(.6,.55));h.handlers.pointerup(h.event(.6,.55));
    const r=h.state.manualKeyframes[1][5][0];
    assert.ok(Math.abs(r.x2-.6)<1e-9);assert.ok(Math.abs(r.y2-.55)<1e-9);assert.equal(r.x1,.1);assert.equal(a.x2,.4);
});

test('clicking a tiny rectangle with slight pointer jitter preserves its geometry', () => {
    const rect = {x1:.1,y1:.1,x2:.104,y2:.104};
    const original = {...rect};
    const h = harness({1:{5:[rect]}});
    h.handlers.pointerdown(h.event(.1,.1));
    h.handlers.pointermove(h.event(.102,.102));
    h.handlers.pointerup(h.event(.102,.102));
    assert.deepEqual(rect, original);
});

test('dragging the center of a tiny rectangle moves it without changing size', () => {
    const rect = {x1:.1,y1:.1,x2:.104,y2:.104};
    const h = harness({1:{5:[rect]}});
    h.handlers.pointerdown(h.event(.102,.102));
    h.handlers.pointermove(h.event(.112,.122));
    h.handlers.pointerup(h.event(.112,.122));
    assert.ok(Math.abs(rect.x1-.11) < 1e-9);
    assert.ok(Math.abs(rect.y1-.12) < 1e-9);
    assert.ok(Math.abs(rect.x2-rect.x1-.004) < 1e-9);
    assert.ok(Math.abs(rect.y2-rect.y1-.004) < 1e-9);
});

test('dragging a rectangle blends both sides without removing automatic results or manual anchors', () => {
    const box = x => ({x1:x, y1:.2, x2:x+.2, y2:.5});
    const h = harness({1:{2:[box(0)], 5:[box(.1)], 9:[box(.6)]}});
    const frames = {1:box(0), 3:box(0), 4:{...box(0), tracking_reliable:false},
        5:box(.1), 6:{...box(.1), tracking_reliable:false}, 7:box(.1), 8:box(.5), 10:box(.6)};
    h.state.srcKey = 'video';
    h.state.autoTracking = {video_id:'video', tracks:{1:frames}};
    h.handlers.pointerdown(h.event(.2,.35));
    h.handlers.pointermove(h.event(.3,.35));
    h.handlers.pointerup(h.event(.3,.35));
    assert.ok(Math.abs(h.visible(1, 4)[0].x1 - .2 * 2 / 3) < 1e-9);
    assert.ok(Math.abs(h.visible(1, 7)[0].x1 - .15) < 1e-9);
    assert.ok(Math.abs(h.visible(1, 8)[0].x1 - .525) < 1e-9);
    assert.equal(h.visible(1, 2)[0].x1, 0);
    assert.equal(h.visible(1, 9)[0].x1, .6);
    assert.equal(frames[10].manual_transition, undefined);
    assert.equal(frames[4].manual_transition, true);
});

for (const shape of ['curve', 'rectangle']) {
    test(`a tracked ${shape} correction reaches the other manual keyframe across a long interval`, () => {
        const makeRegion = () => {
            if (shape === 'rectangle') return {x1:.2, y1:.2, x2:.6, y2:.6};
            const poly = [[.2,.2], [.6,.2], [.4,.6]];
            const curve = poly.map(([x,y]) => ({x,y,in:{x,y},out:{x,y}}));
            return {curve, poly};
        };
        const h = harness({1:{0:[makeRegion()], 24:[makeRegion()]}}, 24);
        h.state.frames = Array(25);
        h.state.srcKey = 'video';
        const frames = Object.fromEntries(Array.from({length:25}, (_, frame) => [frame, makeRegion()]));
        h.state.autoTracking = {video_id:'video', tracks:{1:frames}};
        const [x, y] = shape === 'curve' ? [.2,.2] : [.4,.4];
        if (shape === 'curve') h.state.tool = 'brush';
        h.handlers.pointerdown(h.event(x,y));
        h.handlers.pointermove(h.event(x+.12,y));
        h.handlers.pointerup(h.event(x+.12,y));
        const left = frame => {
            const region = h.visible(1, frame)[0];
            return shape === 'curve' ? region.poly[0][0] : region.x1;
        };
        for (const frame of [0, 6, 12, 18, 24]) {
            assert.ok(Math.abs(left(frame) - (.2 + .12 * frame / 24)) < 1e-9, `frame ${frame}`);
        }
        if (shape === 'curve') assert.equal(frames[12].poly[1][0], .6);
    });
}

test('global rectangle resize changes all sizes without adding a keyframe', () => {
    const first = {x1:.1,y1:.1,x2:.4,y2:.4};
    const current = {x1:.5,y1:.5,x2:.8,y2:.8};
    const track = {0:[first],8:[current]};
    const other = {x1:.2,y1:.2,x2:.4,y2:.4};
    const h = harness({1:track,2:{5:[other]}});
    h.state.globalEdit = true;
    h.state.srcKey = 'video';
    const tracked = {x1:.2,y1:.2,x2:.5,y2:.5};
    h.state.autoTracking = {video_id:'video', tracks:{1:{5:tracked}}};
    h.handlers.pointerdown(h.event(.5,.5));
    h.handlers.pointermove(h.event(.65,.65));
    h.handlers.pointerup(h.event(.65,.65));
    assert.ok(Math.abs(first.x2-.55) < 1e-9);
    assert.equal(current.x1, .5);
    assert.ok(Math.abs(current.x2-.95) < 1e-9);
    assert.ok(Math.abs(tracked.x2-.65) < 1e-9);
    assert.equal(other.x2, .4);
    assert.deepEqual(Object.keys(track), ['0', '8']);
    assert.equal(h.writes(), 1);

    h.state.globalEdit = false;
    h.handlers.pointerdown(h.event(.4,.4));
    h.handlers.pointermove(h.event(.45,.45));
    h.handlers.pointerup(h.event(.45,.45));
    assert.ok(track[5]?.length);
    assert.equal(first.x1, .1);
});

test('global curve anchor drag changes corresponding anchors without adding a keyframe', () => {
    const curve = [[.2,.2],[.6,.2],[.6,.6],[.2,.6]].map(([x,y]) => ({
        x,y,in:{x,y},out:{x,y},roundness:0,auto:false,
    }));
    const region = {curve, poly:curve.map(({x,y}) => [x,y])};
    const later = structuredClone(region);
    const track = {0:[region],10:[later]};
    const h = harness({1:track});
    h.state.globalEdit = true;
    h.handlers.pointerdown(h.event(.2,.2));
    h.handlers.pointermove(h.event(.3,.3));
    h.handlers.pointerup(h.event(.3,.3));
    assert.ok(Math.abs(track[0][0].poly[0][0]-.28) < 1e-9);
    assert.ok(Math.abs(later.poly[0][0]-.28) < 1e-9);
    assert.equal(later.poly[1][0], .6);
    assert.deepEqual(Object.keys(track), ['0','10']);
    assert.equal(h.writes(), 1);
});
