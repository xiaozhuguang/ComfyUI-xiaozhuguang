import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../web/xzg_image_loader.js", import.meta.url), "utf8");
const clip = vm.runInNewContext(source.slice(source.indexOf("function imageLoaderClip("),
    source.indexOf("function attachImageLoaderDOMWidget(")) + "imageLoaderClip");
const host = {offsetWidth:200, offsetHeight:100,
    getBoundingClientRect: () => ({left:120, top:80, width:400, height:200})};
const loader = {};
function render(nodes) {
    return clip(loader, host, {graph:{_nodes:nodes}, ds:{scale:2, offset:[10,5]},
        canvas:{getBoundingClientRect: () => ({left:20, top:10})}}, "corner");
}

test("only nodes above the loader cut through its preview at zoom", () => {
    const top = {boundingRect:[145, 0, 120, 80]};
    assert.equal(render([loader, top]), 'path("M0 0H100V100L100 100H0ZM100 50H200V82L182 100H100Z")');
    assert.equal(render([top, loader]), "corner");
    top.boundingRect[0] = 500;
    assert.equal(render([loader, top]), "corner");
});

test("overlapping nodes can jointly cover the entire preview", () => {
    const left = {boundingRect:[0,0,160,200]};
    const right = {boundingRect:[130,0,150,200]};
    assert.equal(render([loader, left, right]), "inset(100%)");
    assert.equal(render([loader, right, left]), "inset(100%)");
});
