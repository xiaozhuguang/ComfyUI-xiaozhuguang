import assert from "node:assert/strict";
import {test} from "node:test";
import fs from "node:fs";
import vm from "node:vm";

test("loop progress follows subgraph path, stops and resets", () => {
    const source = fs.readFileSync(new URL("../web/xzg_loop_progress.js", import.meta.url),"utf8");
    const node = (id,type) => ({id,type,size:[250,60],widgets:[],
        addCustomWidget(w){this.widgets.push(w)}, computeSize(){return [250,142]},
        setSize(size){this.size=size}});
    const start = node(165,"XiaozhuguangLoopStart");
    const end = node(170,"XiaozhuguangLoopEnd");
    end.inputs = [{name:"flow"}];
    end.getInputNode = () => start;
    const parent = node(171,"subgraph"), other = node(200,"subgraph");
    parent.subgraph = {_nodes:[start,end]};
    other.subgraph = {_nodes:[]};
    const events = {};
    let ticking = false;
    const app = {graph:{_nodes:[parent,other]}, registerExtension(ext){ext.setup()}};
    vm.runInNewContext(source.replace(/^import .*$/gm,""), {app,
        api:{addEventListener(k,f){events[k]=f}},
        setInterval(){ticking=true;return 1},clearInterval(){ticking=false}});
    const emit = (name,data={}) => events[name]({detail:{prompt_id:"abc",...data}});
    const progress = (done,status="running") => emit("xzg.loop.progress",
        {start:"171:165",total:100,done,status,unit:"张"});
    const render = n => {
        const lines = [];
        const ctx = new Proxy({fillText(s){lines.push(s)}},{get:(o,k)=>o[k]??(()=>{})});
        n.widgets[0].draw(ctx,n,250,60);
        return lines.join(" ");
    };
    emit("execution_start");
    progress(0);
    progress(36);
    assert.equal(ticking,true);
    for(const n of [parent,start,end]){
        assert.equal(n.widgets.length,1);
        assert.match(render(n),/37 \/ 100 张 36% 已完成 36 张 +剩余 64 张/);
    }
    assert.equal(other.widgets.length,0);
    emit("execution_interrupted");
    assert.equal(ticking,false);
    assert.match(render(parent),/已中断/);
    emit("execution_start");
    assert.match(render(parent),/尚未运行/);
    start.widgets.push({name:"mode",value:"循环"},{name:"count",value:1});
    for (const n of [start,end,parent]) assert.match(render(n),/共执行 1 次/);
    start.inputs = [{name:"count",link:0}];
    assert.match(render(parent),/上游输入/);
    emit("xzg.loop.progress",{start:"171:165",total:1,done:0,status:"running",unit:"次"});
    assert.match(render(parent),/第 1 \/ 1 次 0% 已完成 0 次 +剩余 1 次/);
    emit("xzg.loop.progress",{start:"171:165",total:1,done:1,status:"done",unit:"次"});
    assert.match(render(end),/循环完成 100% 已完成 1 次 +剩余 0 次/);
    progress(0);
    emit("execution_error");
    assert.match(render(end),/执行出错/);
    progress(0);
    progress(100,"done");
    assert.equal(ticking,false);
    assert.match(render(start),/循环完成 100%/);
});
