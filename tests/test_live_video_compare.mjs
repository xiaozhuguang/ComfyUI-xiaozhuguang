import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const source = fs.readFileSync(new URL("../web/xzg_video_compare.js", import.meta.url), "utf8")
  .replace(/^import .*;\r?\n/gm, "");

function setup(canvas = null, decode) {
  const animations = [];
  const element = (tag) => ({
    tag, complete: true, naturalWidth: 100, decode,
    style: {},
    children: [],
    append(...children) { this.children.push(...children); },
    get firstElementChild() { return this.children[0]; },
    addEventListener() {},
    getContext() { return this.style.cssText?.includes("object-fit") ? canvas : null; },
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
      addDOMWidget(name, type, root, options) { this.root = root; return this.widget = { options }; },
    },
  });
  const viewer = vm.runInContext(source + "\ncreateViewer(node)", context);
  return { viewer, context, animations };
}

test("Wan model labels align and legacy reference and low links follow their sockets", () => {
  const { context } = setup();
  const links = { 5: { target_id: 7, target_slot: 1 }, 6: { target_id: 7, target_slot: 2 } };
  const node = { id: 7, graph: { links }, outputs: [{}, {}],
    inputs: [{ name: "model" }, { name: "reference_images", link: 5 }, { name: "model_low", link: 6 }],
    widgets: [{ name: "output_fps" }, { name: "tiny_vae" }] };
  context.alignWanInputs(node);
  context.alignWanInputs(node);
  assert.deepEqual(node.inputs.map(x => x.label), ["模型（单模型 / 高噪）", "低噪模型（可选）", "参考图像"]);
  assert.deepEqual(node.outputs.map(x => x.label), ["模型（单模型 / 高噪）", "低噪模型（可选）"]);
  assert.deepEqual(node.widgets.map(x => x.label), ["帧率", "预览解码器"]);
  assert.equal(links[5].target_slot, 2);
  assert.equal(links[6].target_slot, 1);
});

test("preview reserves a single narrow margin at minimum and expanded heights", () => {
  const { root, widget } = setup().context.node;
  const { margin } = widget.options;
  const { minHeight } = widget.computeLayoutSize();
  assert.equal(margin, 4);
  assert.match(root.style.cssText, new RegExp(`min-height:${minHeight - 2 * margin}px`));
  assert.match(root.style.cssText, /height:100%/);
  assert.doesNotMatch(root.style.cssText, /padding-bottom/);
});

test("Wan stage labels follow the displayed frame through the handoff", () => {
  const { viewer, context } = setup();
  const title = context.node.root.children[0].children[1].children[0];
  const send = (stage, step, image) => viewer.updateLive({
    node_id: "7", run_id: "dual", stage, step, total: 4, stage_offset: stage === "low" ? 2 : 0,
    frames: image && [{ time: 0, image }],
  });
  send("high", 2, "first");
  assert.match(title.textContent, /High noise/);
  send("low", 3);
  assert.match(title.textContent, /High noise/);
  send("low", 3, "second");
  send("high", 2, "late");
  assert.match(title.textContent, /Low noise.*3\/4/);
});

test("late preview frames preserve the current step across single and comparison layouts", () => {
  const { viewer, context, animations } = setup();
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

test("slow reference seeks and JPEG decoding hold both panes and loop at frame centers", async () => {
  const draws = [];
  let finish;
  const { viewer, context, animations } = setup({
    clearRect() {}, drawImage(video) { draws.push(video.currentTime); },
  }, () => new Promise(resolve => { finish = resolve; }));
  const [left, right] = context.node.root.children[0].children;
  const video = left.children[1].children[0];
  const current = () => right.children[1].children.at(-1).src;
  const tick = now => animations.shift()(now);
  viewer.updateLive({ node_id: "7", run_id: "a", step: 1, total: 2,
    reference: { source: "7", fps: 20, video: { filename: "ref.mp4" } },
    frames: [{ time: 0, image: "A" }, { time: 0.1, image: "B" }] });
  Object.assign(video, { currentTime: 0, readyState: 2, duration: 1, videoWidth: 100, videoHeight: 100 });
  tick(0);
  finish();
  await Promise.resolve();
  tick(16);
  assert.match(current(), /,A$/);
  tick(116);
  video.seeking = true;
  tick(350);
  assert.match(current(), /,A$/);
  assert.deepEqual(draws, [0.025]);
  video.seeking = false;
  tick(360);
  assert.deepEqual(draws, [0.025]);
  finish();
  await Promise.resolve();
  tick(370);
  assert.match(current(), /,B$/);
  tick(390);
  video.seeking = true;
  tick(580);
  assert.match(current(), /,B$/);
  video.seeking = false;
  finish();
  await Promise.resolve();
  tick(600);
  assert.match(current(), /,A$/);
  tick(616);
  tick(699);
  assert.equal(video.currentTime, 0.025);
  tick(700);
  assert.equal(video.currentTime, 0.125);
  assert.deepEqual(draws, [0.025, 0.125, 0.025]);
});
