import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { xzgT } from "./xzg_i18n.js";

const viewers = new Set();
const minScreenHeight = 150;
const widgetMargin = 4;
const minContentHeight = 315;
const minWidgetHeight = minContentHeight + 2 * widgetMargin;
const chartPadding = 8;
const historyLimit = 48 * 1024 * 1024;

// Walks the subgraph chain for qualified ids like "12:7:5" (same lookup the execution server uses).
function findNodeByQualifiedId(rootGraph, qualifiedId) {
  if (!rootGraph || qualifiedId == null) return null;
  const parts = String(qualifiedId).split(":");
  let graph = rootGraph;
  for (let i = 0; i < parts.length - 1; i++) {
    const parentId = parseInt(parts[i], 10);
    if (!Number.isFinite(parentId)) return null;
    const parentNode = graph?.getNodeById?.(parentId);
    if (!parentNode?.subgraph) return null;
    graph = parentNode.subgraph;
  }
  const leafId = parseInt(parts[parts.length - 1], 10);
  if (!Number.isFinite(leafId)) return null;
  return graph?.getNodeById?.(leafId) || null;
}

function makePane(label) {
  const pane = document.createElement("div");
  pane.style.cssText = "display:grid;grid-template-rows:auto minmax(0,1fr);gap:4px;min-width:0";
  const title = document.createElement("span");
  title.textContent = label;
  const screen = document.createElement("div");
  screen.style.cssText = `position:relative;min-height:${minScreenHeight}px;background:#111;border-radius:4px;overflow:hidden`;
  pane.append(title, screen);
  return { pane, screen };
}

function mediaElement(tag) {
  const media = document.createElement(tag);
  media.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:contain";
  if (tag === "video") {
    media.muted = true;
    media.playsInline = true;
  }
  return media;
}

function drawCurves(chart, series, total, cursorStep, locked = false) {
  const ctx = chart.getContext("2d");
  if (!ctx) return;
  const width = chart.clientWidth || 320;
  const height = chart.clientHeight || 120;
  const dpr = globalThis.devicePixelRatio || 1;
  const pixelWidth = Math.round(width * dpr);
  const pixelHeight = Math.round(height * dpr);
  if (chart.width !== pixelWidth || chart.height !== pixelHeight) {
    chart.width = pixelWidth;
    chart.height = pixelHeight;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const padY = 5;
  const bottom = height - padY;
  const x = (step) => chartPadding + Math.max(0, width - 2 * chartPadding) * step / Math.max(1, total);
  ctx.clearRect(0, 0, width, height);
  ctx.strokeStyle = "#34363a";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const fraction of [0.25, 0.5, 0.75]) {
    const y = padY + fraction * (bottom - padY);
    ctx.moveTo(x(0), y);
    ctx.lineTo(x(total), y);
  }
  ctx.stroke();

  for (const { points, color, fill, dashed } of series) {
    const valid = points.filter(([, value]) => Number.isFinite(value));
    if (!valid.length) continue;
    const max = valid.reduce((peak, [, value]) => Math.max(peak, value), 0);
    const min = valid.reduce((floor, [, value]) => Math.min(floor, value), 0);
    const y = (value) => bottom - (bottom - padY) * (value - min) / Math.max(max - min, 1e-6);
    if (fill) {
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.moveTo(x(0), bottom);
      ctx.lineTo(x(0), y(valid[0][1]));
      for (const [step, value] of valid) ctx.lineTo(x(step), y(value));
      ctx.lineTo(x(valid.at(-1)[0]), bottom);
      ctx.closePath();
      ctx.fill();
    }
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineWidth = dashed ? 1 : 1.5;
    ctx.setLineDash(dashed ? [3, 3] : []);
    ctx.beginPath();
    for (const [index, [step, value]] of valid.entries()) {
      if (index === 0) ctx.moveTo(x(step), y(value));
      else ctx.lineTo(x(step), y(value));
    }
    ctx.stroke();
    ctx.setLineDash([]);
    const selected = valid.find(([step]) => step === cursorStep);
    if (selected) {
      ctx.beginPath();
      ctx.arc(x(cursorStep), y(selected[1]), 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.strokeStyle = locked ? "#dabc62" : "#7286a1";
  ctx.lineWidth = 1;
  ctx.setLineDash(locked ? [4, 2] : []);
  ctx.beginPath();
  ctx.moveTo(x(cursorStep), padY);
  ctx.lineTo(x(cursorStep), bottom);
  ctx.stroke();
  ctx.setLineDash([]);
}

function makeCurve(label, axisLabel) {
  const { pane, screen } = makePane(label);
  screen.style.minHeight = "0";
  const heading = pane.firstElementChild;
  const chart = document.createElement("canvas");
  chart.width = 320;
  chart.height = 144;
  chart.style.cssText = "display:block;width:100%;height:120px;background:#17181b";
  chart.title = axisLabel;
  screen.append(chart);
  return { pane, heading, chart };
}

function createViewer(node) {
  const root = document.createElement("div");
  root.style.cssText = `display:grid;grid-template-rows:minmax(0,1fr) auto;gap:8px;box-sizing:border-box;height:100%;min-height:${minContentHeight}px;color:#ddd;font:12px sans-serif`;
  const panes = document.createElement("div");
  panes.style.cssText = "display:grid;gap:8px";
  const referencePane = makePane(xzgT("参考画面", "Reference"));
  referencePane.pane.style.display = "none";
  const previewPane = makePane(xzgT("采样预览", "Sampling preview"));
  panes.append(referencePane.pane, previewPane.pane);
  const curves = document.createElement("div");
  curves.style.cssText = "display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px";
  const metrics = makeCurve("σ / Δ", xzgT("悬停查看步骤，点击锁定或解锁。", "Hover to inspect a step. Click to lock or unlock."));
  const timing = makeCurve(xzgT("步耗时（秒）", "Step time (s)"),
    xzgT("点击切换毫秒或秒。", "Click to switch between milliseconds and seconds."));
  metrics.chart.tabIndex = 0;
  metrics.chart.style.cursor = "crosshair";
  timing.pane.style.cursor = "pointer";
  timing.pane.title = timing.chart.title;
  curves.append(metrics.pane, timing.pane);
  root.append(panes, curves);
  root.addEventListener("wheel", (event) => {
    if (globalThis.LiteGraph?.vueNodesMode) return;
    const canvas = app.canvas;
    if (!canvas?.canvas) return;
    event.preventDefault();
    event.stopPropagation();
    if (typeof canvas.processMouseWheel === "function") {
      canvas.processMouseWheel(event);
    } else {
      canvas.canvas.dispatchEvent(new WheelEvent("wheel", event));
    }
  }, { passive: false });
  const widget = node.addDOMWidget("xzg_compare", "xzg_compare", root, {
    margin: widgetMargin,
    serialize: false,
    hideOnZoom: false,
    getMinHeight: () => minWidgetHeight,
    getHeight: () => "100%",
  });
  // ComfyUI subtracts both margins from the DOM host height before laying out the grid.
  widget.computeLayoutSize = () => ({ minHeight: minWidgetHeight, minWidth: 0 });
  const [width, height] = node.computeSize();
  node.setSize([Math.max(540, width, node.size[0]), Math.max(height, node.size[1])]);

  const reference = mediaElement("video");
  reference.preload = "auto";
  referencePane.screen.append(reference);
  const still = mediaElement("canvas");
  const stillContext = still.getContext("2d");
  if (stillContext) {
    reference.style.display = "none";
    referencePane.screen.append(still);
  }
  let info;
  let referenceUrl;
  let preview;
  let frameRequest = 0;
  let sequence;
  let displayedFrame;
  let pending;
  let paintedTime;
  let frameIndex = 0;
  let frameInterval = 0;
  let nextFrameAt = 0;
  let live;
  let latestFrames;
  let latestFrameStep = -1;
  const retiredRuns = new Set();
  let hoverStep;
  let lockedStep;
  let seconds = true;
  let historySize = 0;
  const history = new Map();

  function matchesNodeId(id) {
    const value = String(id ?? "");
    if (value === String(node.id)) return true;
    return value.includes(":") && value.split(":").pop() === String(node.id);
  }

  function selectStep() {
    if (!live) {
      timing.heading.textContent = seconds
        ? xzgT("步耗时（秒）", "Step time (s)")
        : xzgT("步耗时（毫秒）", "Step time (ms)");
      return;
    }
    const step = lockedStep ?? hoverStep ?? live.step;
    const sigmas = (live.sigmas ?? []).map((value, index) => [index, value]);
    const deltas = live.deltas ?? [];
    const timings = live.timings ?? [];
    const valueAt = (points) => points.find(([index]) => index === step)?.[1];
    const format = (value) => Number.isFinite(value) ? value.toFixed(3) : "—";
    const elapsed = valueAt(timings);
    const suffix = ` · ${xzgT("步", "Step")} ${step}/${live.total}`;
    metrics.heading.textContent = `σ ${format(valueAt(sigmas))} / Δ ${format(valueAt(deltas))}${suffix}`;
    timing.heading.textContent = `${xzgT("步耗时", "Step time")} ${format(elapsed / (seconds ? 1000 : 1))} ${seconds ? "s" : "ms"}${suffix}`;
    drawCurves(metrics.chart, [
      { points: sigmas, color: "#c6ccd6", dashed: true },
      { points: deltas, color: "#ff9b55", fill: "rgba(255, 155, 85, .16)" },
    ], live.total, step, lockedStep != null);
    drawCurves(timing.chart, [
      { points: timings, color: "#76c6af", fill: "rgba(118, 198, 175, .16)" },
    ], live.total, step, lockedStep != null);
    const saved = history.get(step);
    const frameStep = saved ? step : latestFrameStep;
    let previewLabel = xzgT("采样预览", "Sampling preview");
    if (live.stage) {
      const high = live.stage === "high" || (frameStep > 0 && frameStep <= live.stage_offset);
      previewLabel += " · " + (high ? xzgT("高噪", "High noise") : xzgT("低噪", "Low noise"));
    }
    previewPane.pane.firstElementChild.textContent = frameStep < 0 ? previewLabel
      : `${previewLabel} · ${xzgT("画面步", "Frame step")} ${frameStep}/${live.total}`;
    if (saved) previewPane.screen.title = "";
    else if (latestFrames) {
      previewPane.screen.title = xzgT("此步骤没有保留预览，正在显示最新画面。", "This step has no retained preview. Showing the latest preview.");
    }
    const frames = saved?.frames ?? latestFrames;
    if (frames !== sequence) {
      sequence = frames;
      frameIndex = Math.min(frameIndex, Math.max(0, (sequence?.length ?? 0) - 1));
    }
  }

  function stepAt(event) {
    const rect = metrics.chart.getBoundingClientRect();
    const width = metrics.chart.clientWidth || 320;
    const x = (event.clientX - rect.left) * width / rect.width;
    const fraction = (x - chartPadding) / Math.max(1, width - 2 * chartPadding);
    return Math.max(0, Math.min(live.step, Math.round(fraction * live.total)));
  }

  metrics.chart.addEventListener("pointermove", (event) => {
    if (!live || lockedStep != null) return;
    const step = stepAt(event);
    if (step === hoverStep) return;
    hoverStep = step;
    selectStep();
  });
  metrics.chart.addEventListener("pointerleave", () => {
    hoverStep = undefined;
    selectStep();
  });
  metrics.chart.addEventListener("click", (event) => {
    if (!live) return;
    lockedStep = lockedStep == null ? stepAt(event) : undefined;
    hoverStep = undefined;
    selectStep();
  });
  metrics.chart.addEventListener("keydown", (event) => {
    if (!live || !["ArrowLeft", "ArrowRight", "Escape"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    lockedStep = event.key === "Escape" ? undefined : Math.max(0, Math.min(live.step,
      (lockedStep ?? hoverStep ?? live.step) + (event.key === "ArrowLeft" ? -1 : 1)));
    hoverStep = undefined;
    selectStep();
  });
  timing.pane.addEventListener("click", () => {
    seconds = !seconds;
    selectStep();
  });
  const resizeCharts = new ResizeObserver(selectStep);
  resizeCharts.observe(curves);

  function showTimedFrame(now) {
    if (!sequence?.length) return;
    if (displayedFrame === sequence[frameIndex] && now >= nextFrameAt) {
      frameIndex = (frameIndex + 1) % sequence.length;
    }
    const frame = sequence[frameIndex];
    if (frame !== displayedFrame) {
      // Keep the previous pair visible until both decoders have the new frame.
      let started = now;
      if (referenceUrl && !reference.error && stillContext) {
        if (pending?.frame !== frame) {
          const image = mediaElement("img");
          image.src = "data:image/jpeg;base64," + frame.image;
          const job = pending = { frame, image, started: now, decoded: !image.decode };
          image.decode?.().then(() => { job.decoded = true; }, () => { job.failed = true; });
        }
        if (pending.failed) {
          if (sequence.length > 1) frameIndex = (frameIndex + 1) % sequence.length;
          return;
        }
        started = pending.started;
        if (reference.seeking || reference.readyState < 2 || !Number.isFinite(reference.duration)) return;
        // Seek inside the frame, away from rounded MP4 timestamp boundaries.
        const half = info.fps > 0 ? 0.5 / info.fps : 0;
        const target = Math.min(frame.time + half, Math.max(0, reference.duration - (half || 0.001)));
        if (Math.abs(reference.currentTime - target) > 0.001 && pending.target !== target) {
          pending.target = target;
          reference.currentTime = target;
          return;
        }
        if (!pending.decoded || !pending.image.complete || !pending.image.naturalWidth) return;
        if (paintedTime !== target) {
          if (still.width !== reference.videoWidth) still.width = reference.videoWidth;
          if (still.height !== reference.videoHeight) still.height = reference.videoHeight;
          stillContext.drawImage(reference, 0, 0);
          paintedTime = target;
        }
        preview.remove();
        preview = pending.image;
        previewPane.screen.append(preview);
      } else {
        preview.src = "data:image/jpeg;base64," + frame.image;
      }
      pending = undefined;
      displayedFrame = frame;
      const next = sequence[frameIndex + 1];
      // No artificial 100ms floor: the sampling density decides the pacing, and the last
      // frame reuses the previous interval so looping does not add a visible hold.
      if (next) frameInterval = Math.max(16, (next.time - frame.time) * 1000);
      // A backward seek can consume the entire first interval before either pane paints.
      nextFrameAt = (frameIndex === 0 ? now : started) + (frameInterval || 200);
    }
  }

  function tick(now) {
    showTimedFrame(now);
    frameRequest = requestAnimationFrame(tick);
  }

  function clearPreview() {
    pending = undefined;
    preview?.remove();
    preview = undefined;
  }

  reference.addEventListener("error", () => {
    stillContext?.clearRect(0, 0, still.width, still.height);
    paintedTime = undefined;
    referencePane.screen.title = xzgT("无法播放参考画面", "Unable to play the reference");
  });

  return {
    configure(value) {
      if (!value) return;
      const url = value.video ? api.apiURL("/view?" + new URLSearchParams(value.video)) : undefined;
      info = value;
      if (!frameRequest) frameRequest = requestAnimationFrame(tick);
      if (url !== referenceUrl) {
        pending = displayedFrame = paintedTime = undefined;
        stillContext?.clearRect(0, 0, still.width, still.height);
        referenceUrl = url;
        referencePane.pane.style.display = url ? "grid" : "none";
        panes.style.gridTemplateColumns = url ? "repeat(2,minmax(0,1fr))" : "minmax(0,1fr)";
        if (url) reference.src = url;
        else reference.removeAttribute("src");
        reference.load();
      }
      referencePane.screen.title = xzgT(value.message, value.message_en) ?? "";
    },
    updateLive(event) {
      if (!event || !matchesNodeId(event.node_id)) return;
      if (retiredRuns.has(event.run_id)) return;
      const newRun = !live || live.run_id !== event.run_id;
      const referenceInfo = event.reference ?? info;
      if (newRun) {
        if (live) {
          retiredRuns.add(live.run_id);
          if (retiredRuns.size > 32) retiredRuns.delete(retiredRuns.values().next().value);
        }
        history.clear();
        historySize = 0;
        hoverStep = lockedStep = undefined;
        frameIndex = 0;
        frameInterval = 0;
        latestFrameStep = -1;
        sequence = displayedFrame = latestFrames = undefined;
        clearPreview();
        previewPane.screen.title = "";
      }
      if (referenceInfo && (newRun || !info)) this.configure(referenceInfo);
      // JPEG encoding can finish after a newer step's curve-only event.
      if (newRun || event.step >= live.step) {
        live = event;
        if (event.message) previewPane.screen.title = xzgT(event.message, event.message_en);
      }
      if (event.frames?.length) {
        if (event.step >= latestFrameStep) {
          latestFrameStep = event.step;
          latestFrames = event.frames;
        }
        if (!preview) {
          preview = mediaElement("img");
          previewPane.screen.append(preview);
        }
        const size = event.frames.reduce((sum, frame) => sum + frame.image.length, 0);
        historySize -= history.get(event.step)?.size ?? 0;
        history.set(event.step, { frames: event.frames, size });
        historySize += size;
        while (historySize > historyLimit && history.size > 1) {
          const oldest = history.keys().next().value;
          historySize -= history.get(oldest).size;
          history.delete(oldest);
        }
      }
      selectStep();
    },
    dispose() {
      resizeCharts.disconnect();
      cancelAnimationFrame(frameRequest);
      clearPreview();
      reference.removeAttribute("src");
      reference.load();
    },
  };
}

function alignWanInputs(node) {
  const labels = { model: "模型（单模型 / 高噪）", model_low: "低噪模型（可选）", reference_images: "参考图像",
    output_fps: "帧率", tiny_vae: "预览解码器" };
  const inputs = node.inputs ?? [];
  const high = inputs.findIndex(slot => slot.name === "model");
  const low = inputs.findIndex(slot => slot.name === "model_low");
  // Old workflows serialized reference_images between the two model sockets.
  if (high >= 0 && low > high + 1) {
    const [slot] = inputs.splice(low, 1);
    inputs.splice(high + 1, 0, slot);
    for (let i = high + 1; i <= low; i++) {
      const id = inputs[i].link;
      if (id == null) continue;
      const link = node.graph?.getLink?.(id) ?? node.graph?.links?.[id];
      if (link && String(link.target_id) === String(node.id)) link.target_slot = i;
    }
  }
  for (const item of [...inputs, ...(node.widgets ?? [])]) {
    if (Object.hasOwn(labels, item.name)) item.label = labels[item.name];
  }
  if (node.outputs?.[0]) node.outputs[0].label = labels.model;
  if (node.outputs?.[1]) node.outputs[1].label = labels.model_low;
}

app.registerExtension({
  name: "xiaozhuguang.video_compare",
  setup() {
    api.addEventListener("xzg_live_video_compare", ({ detail }) => {
      if (!detail) return;
      const target = findNodeByQualifiedId(app.graph, detail.node_id);
      if (target?.xzgVideoCompare) {
        target.xzgVideoCompare.updateLive(detail);
        return;
      }
      for (const viewer of viewers) viewer.updateLive(detail);
    });
  },
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (!["XZGLiveVideoCompare", "XZGWanLiveVideoCompare"].includes(nodeData.name)) return;
    const { onNodeCreated, onExecuted, onRemoved } = nodeType.prototype;
    const wan = nodeData.name === "XZGWanLiveVideoCompare";
    if (wan) {
      const { onConfigure } = nodeType.prototype;
      nodeType.prototype.onConfigure = function (...args) {
        const result = onConfigure?.apply(this, args);
        alignWanInputs(this);
        return result;
      };
    }
    nodeType.prototype.onNodeCreated = function (...args) {
      const result = onNodeCreated?.apply(this, args);
      if (wan) alignWanInputs(this);
      this.xzgVideoCompare = createViewer(this);
      viewers.add(this.xzgVideoCompare);
      return result;
    };
    nodeType.prototype.onExecuted = function (output) {
      const result = onExecuted?.call(this, output);
      this.xzgVideoCompare?.configure(output?.xzg_video_compare?.[0]);
      return result;
    };
    nodeType.prototype.onRemoved = function (...args) {
      viewers.delete(this.xzgVideoCompare);
      this.xzgVideoCompare?.dispose();
      return onRemoved?.apply(this, args);
    };
  },
});
