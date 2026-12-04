import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const source = fs.readFileSync(new URL("../web/xzg_video_compare.js", import.meta.url), "utf8")
  .replace(/^import .*;\r?\n/gm, "");

test("late preview frames preserve the current step across single and comparison layouts", () => {
  const animations = [];
  const element = (tag) => ({
    tag,
    style: {},
    children: [],
    append(...children) { this.children.push(...children); },
    get firstElementChild() { return this.children[0]; },
    addEventListener() {},
    getContext() { return null; },
    remove() { this.removed = true; },
    load() {},
    removeAttribute(name) { delete this[name]; },
  });
  const context = vm.createContext({
    app: { registerExtension() {} },
    api: { apiURL: (path) => path },
    xzgT: (zh, en) => en ?? zh,
    document: { createElement: element },
    ResizeObserver: class { observe() {} },
    requestAnimationFrame(fn) { return animations.push(fn); },
    URLSearchParams,
    node: {
      id: 7, size: [540, 315],
      computeSize: () => [540, 315],
      setSize() {},
      addDOMWidget(name, type, root) { this.root = root; return {}; },
    },
  });
  const viewer = vm.runInContext(source + "\ncreateViewer(node)", context);
  const [panes, curves] = context.node.root.children;
  const referencePane = panes.children[0];
  const screen = panes.children[1].children[1];
  const previewHeading = panes.children[1].children[0];
  const heading = curves.children[0].children[0];
  const reference = { source: "7", video: { filename: "reference.mp4" } };
  const send = (step, image, run_id = "a") => viewer.updateLive({
    node_id: "7", run_id, reference, step, total: 4,
    frames: image && [{ time: 0, image }],
  });
  const tick = () => animations.shift()(0);

  assert.equal(referencePane.style.display, "none");
  send(2);
  assert.equal(referencePane.style.display, "grid");
  assert.equal(panes.style.gridTemplateColumns, "repeat(2,minmax(0,1fr))");
  send(1, "first");
  tick();
  assert.match(heading.textContent, /Step 2\/4$/);
  assert.match(screen.children.at(-1).src, /,first$/);
  send(4);
  assert.match(heading.textContent, /Step 4\/4$/);
  assert.match(previewHeading.textContent, /Frame step 1\/4$/);
  send(4, "latest");
  send(3, "older");
  viewer.configure({ source: "7", video: { filename: "updated.mp4" } });
  tick();
  assert.match(screen.children.at(-1).src, /,latest$/);
  assert.match(previewHeading.textContent, /Frame step 4\/4$/);

  send(0, undefined, "b");
  assert.equal(screen.children.at(-1).removed, true);
  send(4, "retired");
  assert.match(heading.textContent, /Step 0\/4$/);
  send(1, "new-run", "b");
  tick();
  assert.match(screen.children.at(-1).src, /,new-run$/);

  viewer.updateLive({ node_id: "7", run_id: "c", reference: { source: "7" }, step: 1, total: 4,
    frames: [{ time: 0, image: "solo" }] });
  tick();
  assert.equal(referencePane.style.display, "none");
  assert.equal(panes.style.gridTemplateColumns, "minmax(0,1fr)");
  assert.equal(referencePane.children[1].children[0].src, undefined);
  assert.match(screen.children.at(-1).src, /,solo$/);
});
