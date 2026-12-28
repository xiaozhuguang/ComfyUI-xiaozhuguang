import { app } from "../../scripts/app.js";
import { xzgCopyMediaGroups } from "./xzg_codex_upload.js";
import { xzgT } from "./xzg_i18n.js";
import { orbAppearanceCss } from "./lib/xzg_orb_appearance.mjs";
import { videoOutputCache } from "./lib/xzg_video_output_cache.mjs?v=3";

const NODE_TYPE = "XiaozhuguangWorkflowMediaClipboard";
const loaders = {
    image: new Map([
        ["LoadImage", "image"], ["LoadImageOutput", "image"],
        ["XiaozhuguangImageLoader", "image_list"],
    ]),
    video: new Map([
        ["LoadVideo", "file"], ["VHS_LoadVideo", "video"], ["VHS_LoadVideoFFmpeg", "video"],
        ["XiaozhuguangVideoLoader", "视频"], ["XiaozhuguangVideoLoaderLM", "视频"],
        ["XiaozhuguangVideoLoaderDaVinci", "视频"],
    ]),
    audio: new Map([
        ["LoadAudio", "audio"], ["XiaozhuguangAudioLoader", "音频"],
        ["XiaozhuguangAudioLoaderDaVinci", "音频"],
    ]),
};

function loaderFiles(node, widgetName) {
    if (node.inputs?.some(input => input.name === widgetName && input.link != null)) return [];
    if (node.type === "XiaozhuguangImageLoader") return node._xzgClipboardImageNames?.(true) || [];
    const value = node.widgets?.find(widget => widget.name === widgetName)?.value;
    if (typeof value !== "string" || !value.trim() || value === "None") return [];
    const suffix = node.type === "LoadImageOutput" ? " [output]" : " [input]";
    return [/ \[(input|output|temp)\]$/.test(value) ? value : value + suffix];
}

const nativeSavers = new Map([
    ["SaveImage", ["image", "images"]], ["SaveVideo", ["video", "images"]],
    ["SaveWEBM", ["video", "images"]], ["VHS_VideoCombine", ["video", "gifs"]],
    ...["SaveAudio", "SaveAudioMP3", "SaveAudioOpus", "SaveAudioAdvanced"].map(type => [type, ["audio", "audio"]]),
]);
const executedFiles = new WeakMap();

function savedMedia(node, kind) {
    if (kind === "image" && ["XiaozhuguangImageSave", "XiaozhuguangImageSaveCustom"].includes(node.type)) {
        return (node.canvasWidget?.value?.images || []).map(image => ({
            filename: image.saved_filename, subfolder: image.saved_subfolder, type: image.saved_type,
        }));
    }
    if (kind === "video" && ["XiaozhuguangVideoCombine", "XiaozhuguangVideoSaveDaVinci"].includes(node.type)) {
        return [videoOutputCache.get(node.graph, node.id) || node._xzgVideoOutput || node.properties?._xzgVideoOutput];
    }
    if (kind === "audio" && node._xzgClipboardAudioOutput) return [node._xzgClipboardAudioOutput()];
    const saver = nativeSavers.get(node.type);
    return saver?.[0] === kind ? executedFiles.get(node) || [] : [];
}

const EXTRA_KEY = "xzg_workflow_media_clipboard";
const SETTING = "xiaozhuguang.Toggle.EnableWorkflowMediaClipboard";
const TOOLBAR_GOLD = "#CDA56D";
const TOOLBAR_INACTIVE = "#8b8f9a";
const COPY_BUTTON_SIZE = 46;
const MIN_COPY_SIZE = 36;
const MAX_COPY_SIZE = 100;
const ORB_EFFECTS = [
    ["off", "关闭", "Off"], ["rainbow", "幻彩光环", "Rainbow ring"],
    ["pulse", "脉冲呼吸", "Breathing pulse"], ["scan", "扫描光", "Scan"],
    ["ripple", "能量波纹", "Ripple"], ["blackhole", "黑洞吸积盘", "Black hole"],
];
const TITLE = () => xzgT("工作流媒体复制", "Copy workflow media");
const defaultMediaOrder = ["image", "video", "audio"];
const kindName = kind => kind === "image" ? xzgT("图片", "Image") : kind === "audio" ? xzgT("音频", "Audio") : xzgT("视频", "Video");
let enabled = true;
let toolbarButton;
let canvasCopyButton;
let copyButtonDrag;
let observedCanvas;
let canvasResizeObserver;
let refreshOrbFields;
let panel;
let rowsElement;
let rowsTimer;
let renderedGraph;
let renderedMedia;
let mediaDrag;

function workflowMedia(graph) {
    const items = [];
    for (const kind of defaultMediaOrder) {
        for (const node of graph?._nodes || []) {
            const widgetName = loaders[kind].get(node.type);
            const files = widgetName ? loaderFiles(node, widgetName).map(filename => ({ filename }))
                : savedMedia(node, kind);
            for (const [index, file] of files.entries()) {
                if (!file?.filename || (file.type && file.type !== "output")) continue;
                let filename = file.filename;
                if (/ \[temp\]$/.test(filename)) continue;
                if (!widgetName && !filename.endsWith(" [output]")) {
                    filename = (file.subfolder ? file.subfolder + "/" : "") + filename + " [output]";
                }
                const output = !widgetName || filename.endsWith(" [output]");
                items.push({
                    key: `${kind}:${node.id}:${index}`,
                    source: output ? "saved" : `node:${node.id}`,
                    output, absToken: file.davinci_abs_token || file.abs_token,
                    kind, node, filename, index,
                });
            }
        }
    }
    const order = state(graph).mediaOrder;
    const ranks = new Map(Array.isArray(order) ? order.map((key, index) => [key, index]) : []);
    return items.sort((a, b) => a.output - b.output ||
        (ranks.get(a.key) ?? ranks.size) - (ranks.get(b.key) ?? ranks.size));
}

function moveMedia(graph, from, to, after) {
    if (from === to) return;
    const media = workflowMedia(graph);
    if (media.find(item => item.key === from)?.output !== media.find(item => item.key === to)?.output) return;
    const keys = media.map(item => item.key);
    if (!keys.includes(from) || !keys.includes(to)) return;
    const order = keys.filter(key => key !== from);
    order.splice(order.indexOf(to) + Number(after), 0, from);
    if (keys.every((key, index) => key === order[index])) return;
    const missing = (state(graph).mediaOrder || []).filter(key => !keys.includes(key));
    save(graph, { mediaOrder: [...order, ...missing] });
}

function mediaIncluded(graph, item) {
    const { included, rows } = state(graph);
    if (Object.hasOwn(included || {}, item.key)) return included[item.key];
    return !rows || rows.some(row => row.kind === item.kind && row.included !== false
        && (row.source === "all" || row.source === item.source));
}

function mediaGroup(item) {
    return { kind: item.kind, filenames: [item.filename], ...(item.absToken && { abs_token: item.absToken }) };
}

function state(graph = app.graph) {
    return graph?.extra?.[EXTRA_KEY] || {};
}

function save(graph, patch, { trackEdit = true } = {}) {
    if (!graph || graph !== app.graph) return;
    if (trackEdit) graph.beforeChange();
    (graph.extra ||= {})[EXTRA_KEY] = { ...state(graph), ...patch };
    if (trackEdit) graph.afterChange();
}

function button(label, action) {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = label;
    el.style.cssText = "cursor:pointer;padding:4px 8px;border-radius:5px;color:var(--input-text);background:var(--comfy-input-bg);border:1px solid var(--border-color)";
    el.addEventListener("click", action);
    return el;
}

function filmCopyIcon() {
    const icon = document.createElement("span");
    icon.setAttribute("aria-hidden", "true");
    icon.style.cssText = "position:relative;display:block;width:24px;height:22px;pointer-events:none";
    icon.innerHTML = `
        <span style="position:absolute;box-sizing:border-box;left:2px;top:2px;width:16px;height:14px;border:1.6px solid currentColor;border-radius:3px;clip-path:polygon(0 0,100% 0,100% 4px,2px 4px,2px 100%,0 100%)"></span>
        <span style="position:absolute;box-sizing:border-box;left:4px;top:6px;width:17px;height:14px;border:1.6px solid currentColor;border-radius:3px"></span>
        <span style="position:absolute;left:6px;top:8px;width:1.6px;height:1.6px;background:currentColor;box-shadow:0 4px currentColor,0 8px currentColor,12px 0 currentColor,12px 4px currentColor,12px 8px currentColor"></span>
        <span style="position:absolute;left:10px;top:10px;width:6px;height:7px;background:currentColor;clip-path:polygon(0 0,100% 50%,0 100%)"></span>
    `;
    return icon;
}

let copyNotice, noticeTimer;

function hideCopyNotice() {
    clearTimeout(noticeTimer);
    copyNotice?.remove();
    copyNotice = null;
}

function positionCopyNotice() {
    if (!copyNotice) return;
    const rect = canvasCopyButton.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = copyNotice;
    let x = rect.right + 10;
    let y = (rect.top + rect.bottom - height) / 2;
    if (x + width > innerWidth - 8) {
        x = rect.left - width - 10;
        if (x < 8) {
            x = (rect.left + rect.right - width) / 2;
            y = rect.top >= height + 18 ? rect.top - height - 10 : rect.bottom + 10;
        }
    }
    copyNotice.style.left = Math.max(8, Math.min(x, innerWidth - width - 8)) + "px";
    copyNotice.style.top = Math.max(8, Math.min(y, innerHeight - height - 8)) + "px";
}

function showCopyNotice(message) {
    hideCopyNotice();
    if (!canvasCopyButton?.isConnected) return app.extensionManager?.toast?.add(message);
    const { severity, summary, detail, life } = message;
    const color = severity === "error" ? "#ff968e" : severity === "warn" ? TOOLBAR_GOLD : "#84e5b5";
    copyNotice = document.createElement("div");
    copyNotice.setAttribute("role", severity === "error" ? "alert" : "status");
    copyNotice.style.cssText = `position:fixed;z-index:1504;pointer-events:none;box-sizing:border-box;max-width:min(320px,calc(100vw - 16px));padding:8px 12px;border-radius:9px;border:1px solid ${color}66;background:#202328f5;color:${color};box-shadow:0 4px 16px #0005;font:13px/1.5 system-ui;overflow-wrap:anywhere;white-space:pre-line`;
    copyNotice.textContent = severity === "info" ? xzgT("✓ 已复制到剪贴板", "✓ Copied to clipboard")
        : [summary, detail].filter(Boolean).join("\n");
    document.body.append(copyNotice);
    positionCopyNotice();
    noticeTimer = setTimeout(hideCopyNotice, life);
}

function copyCheckedRows(event) {
    const graph = app.graph;
    const groups = workflowMedia(graph).filter(item => mediaIncluded(graph, item)).map(mediaGroup);
    xzgCopyMediaGroups(groups, event.currentTarget, showCopyNotice);
}

function copyCanvasBounds(canvas) {
    const rect = canvas?.getBoundingClientRect();
    if (!rect) return null;
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(innerWidth, rect.right);
    const bottom = Math.min(innerHeight, rect.bottom);
    if (right - left < MIN_COPY_SIZE || bottom - top < MIN_COPY_SIZE) return null;
    return { left, top, right, bottom };
}

function copyOrbStyle(graph) {
    const { size, effect, color } = state(graph).copyButtonStyle || {};
    return {
        size: Math.max(MIN_COPY_SIZE, Math.min(MAX_COPY_SIZE, Number(size) || COPY_BUTTON_SIZE)),
        effect: ORB_EFFECTS.some(([value]) => value === effect) ? effect : "rainbow",
        color: /^#[0-9a-f]{6}$/i.test(color) ? color : TOOLBAR_GOLD,
    };
}

function copyOrbSize(bounds) {
    return Math.min(copyOrbStyle().size, bounds.right - bounds.left, bounds.bottom - bounds.top);
}

function clampCopyPosition(bounds, left, top, size = COPY_BUTTON_SIZE) {
    return [
        Math.max(bounds.left, Math.min(left, bounds.right - size)),
        Math.max(bounds.top, Math.min(top, bounds.bottom - size)),
    ];
}

function positionCopyButton(bounds, left, top) {
    const size = copyOrbSize(bounds);
    const [x, y] = clampCopyPosition(bounds, left, top, size);
    canvasCopyButton.style.left = `${x}px`;
    canvasCopyButton.style.top = `${y}px`;
    positionCopyNotice();
    canvasCopyButton.style.clipPath = `inset(${bounds.top - y}px ${x + size - bounds.right}px ${y + size - bounds.bottom}px ${bounds.left - x}px)`;
    return [x - bounds.left, y - bounds.top];
}

function installCopyOrbEffects() {
    const styles = document.createElement("style");
    styles.textContent = orbAppearanceCss("#xzg-workflow-media-copy") + `
        :is(#xzg-workflow-media-panel, #xzg-media-single-copy) :is(button, input, select):is(:focus, :active),
        :is(#xzg-workflow-media-copy, #xzg-workflow-media-btn):is(:focus, :active) {
            outline: none !important;
            box-shadow: none !important;
            border-color: transparent !important;
        }
    `;
    document.head.append(styles);
}

function createCopyOrbSettings() {
    const settings = document.createElement("section");
    settings.setAttribute("aria-label", xzgT("悬浮球样式", "Copy button appearance"));
    settings.style.cssText = "display:grid;gap:7px;margin-top:10px;padding-top:9px;border-top:1px solid var(--border-color)";
    const title = document.createElement("strong");
    title.textContent = xzgT("悬浮球样式", "Copy button appearance");
    settings.append(title);
    const effect = document.createElement("select");
    effect.style.cssText = "width:100%;max-width:128px;min-width:0;height:21px;color:var(--input-text);background:var(--comfy-input-bg);border:1px solid transparent;outline:none;box-shadow:none";
    for (const [value, zh, en] of ORB_EFFECTS) effect.add(new Option(xzgT(zh, en), value));
    const size = document.createElement("input");
    size.type = "range";
    size.min = MIN_COPY_SIZE;
    size.max = MAX_COPY_SIZE;
    size.step = "2";
    size.style.cssText = "width:100%;min-width:0;margin:0";
    const sizeValue = document.createElement("span");
    sizeValue.style.cssText = "text-align:right;font-variant-numeric:tabular-nums;opacity:.85";
    function updateSizeLabel() {
        sizeValue.textContent = size.title = `${size.value}px`;
    }
    const color = document.createElement("input");
    color.type = "color";
    const fields = [
        ["effect", xzgT("光效", "Effect"), effect, "change"],
        ["size", xzgT("大小", "Size"), size, "input"],
        ["color", xzgT("图标颜色", "Icon color"), color, "input"],
    ];
    function apply(patch) {
        const graph = app.graph;
        save(graph, { copyButtonStyle: { ...copyOrbStyle(graph), ...patch } }, { trackEdit: false });
        syncCanvasCopyButton();
    }
    for (const [key, label, input, eventName] of fields) {
        const field = document.createElement("label");
        field.style.cssText = "display:grid;grid-template-columns:5em minmax(0,1fr);gap:6px;align-items:center;max-width:290px";
        const caption = document.createElement("span");
        caption.textContent = label;
        input.addEventListener(eventName, () => {
            if (key === "size") updateSizeLabel();
            apply({ [key]: key === "size" ? Number(input.value) : input.value });
        });
        field.append(caption, input);
        if (key === "size") {
            field.style.gridTemplateColumns = "5em minmax(0,1fr) 3.5em";
            field.append(sizeValue);
        }
        settings.append(field);
    }
    refreshOrbFields = () => {
        const styles = copyOrbStyle();
        for (const [key, , input] of fields) input.value = styles[key];
        updateSizeLabel();
    };
    return settings;
}

function mediaFilename(item) {
    return item.filename.replace(/ \[(input|output|temp)\]$/, "").split(/[\\/]/).pop();
}

let closeSingleMenu;

function* sectionRows(container, items) {
    for (const output of [false, true]) {
        const group = items.filter(item => item.output === output);
        const heading = document.createElement("div");
        const color = output ? "#8ccaf5" : TOOLBAR_GOLD;
        heading.style.cssText = `padding:6px 9px;margin:3px 0;font-weight:600;border-radius:5px;color:${color};background:${color}16`;
        const title = output ? xzgT("输出", "Output") : xzgT("输入", "Input");
        heading.textContent = title + " · " + group.length;
        container.append(heading);
        yield* group;
    }
}

function openSingleMenu(event) {
    event.preventDefault();
    event.stopPropagation();
    closeSingleMenu?.();
    const graph = app.graph;
    const menu = document.createElement("div");
    menu.id = "xzg-media-single-copy";
    menu.style.cssText = "position:fixed;z-index:1503;width:min(340px,calc(100vw - 16px));max-height:min(55vh,440px);overflow:auto;overscroll-behavior:contain;box-sizing:border-box;padding:6px;border:1px solid var(--border-color,#555);border-radius:10px;background:var(--comfy-menu-bg,#252525);color:var(--input-text,#eee);box-shadow:0 8px 24px #0007;font-size:13px";
    const listeners = new AbortController();
    const close = closeSingleMenu = () => {
        listeners.abort();
        menu.remove();
        stopMediaGuide?.();
        closeSingleMenu = null;
    };
    const items = workflowMedia(graph).filter(item => mediaIncluded(graph, item));
    menu.setAttribute("aria-label", xzgT("点击复制单项", "Click to copy one file"));
    if (!items.length) {
        const empty = document.createElement("div");
        empty.style.padding = "8px 9px";
        empty.textContent = xzgT("请先在设置中勾选素材", "Select media in settings first");
        menu.append(empty);
    }
    for (const item of items) {
        const row = button("", () => {
            close();
            if (app.graph === graph) xzgCopyMediaGroups([mediaGroup(item)], canvasCopyButton, showCopyNotice);
        });
        row.style.cssText = "display:flex;gap:10px;align-items:center;width:100%;padding:8px 9px;border:0;border-radius:5px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer";
        const type = document.createElement("span");
        type.style.cssText = "flex:none;opacity:.72;font-size:12px";
        if (item.kind === "image") type.style.color = "#efc878";
        if (item.kind === "video") type.style.color = "#8ccaf5";
        type.textContent = kindName(item.kind);
        const name = document.createElement("span");
        name.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
        name.textContent = mediaFilename(item);
        row.title = name.textContent + "\n#" + item.node.id + " · " + (item.node.title || item.node.type);
        row.append(type, name);
        bindMediaGuide(row, item, menu);
        menu.append(row);
    }
    document.body.append(menu);
    menu.style.left = Math.max(8, Math.min(event.clientX, innerWidth - menu.offsetWidth - 8)) + "px";
    menu.style.top = Math.max(8, Math.min(event.clientY, innerHeight - menu.offsetHeight - 8)) + "px";
    const options = { capture: true, signal: listeners.signal };
    document.addEventListener("pointerdown", e => {
        if (!menu.contains(e.target)) close();
    }, options);
    document.addEventListener("keydown", e => {
        if (e.key === "Escape") {
            e.stopPropagation();
            close();
        }
    }, options);
    window.addEventListener("resize", close, options);
    window.addEventListener("blur", close, options);
}

function createCanvasCopyButton() {
    let suppressClick = false;
    const el = button("", event => {
        if (!suppressClick || event.detail === 0) copyCheckedRows(event);
        suppressClick = false;
    });
    el.append(filmCopyIcon());
    el.id = "xzg-workflow-media-copy";
    el.title = xzgT("左键复制勾选项，右键复制单项，拖动移动", "Left-click to copy checked files. Right-click to copy one file. Drag to move.");
    el.setAttribute("aria-label", xzgT("复制勾选的媒体", "Copy checked media"));
    el.style.cssText = "position:fixed;z-index:1501;display:grid;place-items:center;padding:0;box-sizing:border-box;border-radius:50%;cursor:pointer;touch-action:none;user-select:none;font-size:24px;line-height:1";
    el.addEventListener("contextmenu", openSingleMenu);
    el.addEventListener("pointerdown", event => {
        event.stopPropagation();
        if (event.button !== 0 || !event.isPrimary) return;
        suppressClick = false;
        const rect = el.getBoundingClientRect();
        copyButtonDrag = {
            pointerId: event.pointerId, graph: app.graph,
            startX: event.clientX, startY: event.clientY,
            offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top,
        };
        el.setPointerCapture(event.pointerId);
    });
    function move(event) {
        const drag = copyButtonDrag;
        if (!drag || drag.pointerId !== event.pointerId || drag.graph !== app.graph) return;
        if (!drag.position && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;
        const bounds = copyCanvasBounds(observedCanvas);
        if (!bounds) return;
        suppressClick = true;
        el.style.cursor = "grabbing";
        drag.position = positionCopyButton(bounds, event.clientX - drag.offsetX, event.clientY - drag.offsetY);
    }
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", event => {
        if (copyButtonDrag?.pointerId !== event.pointerId) return;
        move(event);
        const { graph, position } = copyButtonDrag;
        copyButtonDrag = null;
        el.style.cursor = "pointer";
        if (position) save(graph, { copyButtonPosition: position }, { trackEdit: false });
        syncCanvasCopyButton();
    });
    el.addEventListener("lostpointercapture", event => {
        if (copyButtonDrag?.pointerId !== event.pointerId) return;
        copyButtonDrag = null;
        el.style.cursor = "pointer";
        syncCanvasCopyButton();
    });
    return el;
}

function syncCanvasCopyButton() {
    const visible = enabled && !!state().copyButtonVisible;
    if (toolbarButton) {
        toolbarButton.setAttribute("aria-pressed", String(visible));
        toolbarButton.style.color = visible ? TOOLBAR_GOLD : TOOLBAR_INACTIVE;
    }
    const canvas = visible ? app.canvas?.canvas : undefined;
    if (canvas !== observedCanvas) {
        observedCanvas = canvas;
        canvasResizeObserver?.disconnect();
        if (canvas) {
            canvasResizeObserver ??= new ResizeObserver(syncCanvasCopyButton);
            canvasResizeObserver.observe(canvas);
        }
    }
    const bounds = copyCanvasBounds(canvas);
    if (!visible || !bounds) {
        closeSingleMenu?.();
        hideCopyNotice();
        canvasCopyButton?.remove();
        return;
    }
    canvasCopyButton ??= createCanvasCopyButton();
    const orbStyle = copyOrbStyle();
    const size = copyOrbSize(bounds);
    canvasCopyButton.style.width = canvasCopyButton.style.height = `${size}px`;
    canvasCopyButton.style.color = orbStyle.color;
    canvasCopyButton.className = `xzg-anim-${orbStyle.effect}`;
    canvasCopyButton.firstElementChild.style.transform = `scale(${size / COPY_BUTTON_SIZE})`;
    if (!canvasCopyButton.isConnected) document.body.append(canvasCopyButton);
    const savedPosition = (copyButtonDrag?.graph === app.graph && copyButtonDrag?.position)
        || state().copyButtonPosition;
    if (savedPosition) {
        positionCopyButton(bounds, bounds.left + savedPosition[0], bounds.top + savedPosition[1]);
        return;
    }
    const anchor = toolbarButton?.getBoundingClientRect();
    const left = anchor ? anchor.left + (anchor.width - size) / 2 : bounds.right - size - 20;
    let top = anchor ? anchor.bottom + 8 : bounds.top + 8;
    if (panel && !panel.hidden) {
        const panelRect = panel.getBoundingClientRect();
        if (left < panelRect.right && left + size > panelRect.left
            && top < panelRect.bottom && top + size > panelRect.top) {
            top = panelRect.bottom + 8;
        }
    }
    positionCopyButton(bounds, left, top);
}

let stopMediaGuide;

function bindMediaGuide(row, item, container) {
    function showGuide() {
        if (mediaDrag) return;
        row.style.background = "var(--comfy-input-bg,#444)";
        showMediaGuide(row, item, container);
    }
    function hideGuide() {
        row.style.background = container === panel ? "" : "transparent";
        stopMediaGuide?.();
    }
    row.addEventListener("pointerenter", showGuide);
    row.addEventListener("pointerleave", hideGuide);
    row.addEventListener("focusin", showGuide);
    row.addEventListener("focusout", event => {
        if (!row.contains(event.relatedTarget)) hideGuide();
    });
}

function mediaGuideTarget({ node, kind, index }, viewRect, transform) {
    const preview = kind === "image" ? node._xzgClipboardImagePreview?.(index)
        : kind === "video" ? node._xzgVideoPlayer?._canvas ?? node._xzgVideoPreviewContainer : null;
    const rect = preview?.getBoundingClientRect();
    if (rect?.width > 0 && rect.height > 0 && !node.flags?.collapsed) {
        return [
            (rect.left + rect.width / 2 - viewRect.left) / transform.scale - transform.offset[0],
            (rect.top + rect.height / 2 - viewRect.top) / transform.scale - transform.offset[1],
        ];
    }
    const center = kind !== "audio" && !node.flags?.collapsed;
    return [node.pos[0] + node.size[0] / 2, node.pos[1] + (center ? node.size[1] / 2 : 0)];
}

function showMediaGuide(row, item, container) {
    const { node } = item;
    stopMediaGuide?.();
    const canvas = app.canvas;
    const view = canvas?.canvas;
    const transform = canvas?.ds;
    if (!view || !transform || !node.pos || (node.graph && canvas.graph !== node.graph)) return;

    const overlay = document.createElement("canvas");
    overlay.style.cssText = "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:1499";
    overlay.setAttribute("aria-hidden", "true");
    overlay.id = "xzg-workflow-media-guide";
    const ctx = overlay.getContext("2d");
    if (!ctx) return;
    document.body.append(overlay);
    let frame;
    const start = performance.now();
    let pan;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    stopMediaGuide = () => {
        cancelAnimationFrame(frame);
        overlay.remove();
        stopMediaGuide = null;
    };
    function draw(now) {
        if (!row.isConnected || container.hidden || canvas !== app.canvas || (node.graph && canvas.graph !== node.graph)) {
            stopMediaGuide?.();
            return;
        }
        const viewRect = view.getBoundingClientRect();
        const scale = transform.scale;
        const [nodeX, nodeY] = mediaGuideTarget(item, viewRect, transform);
        let tx = viewRect.left + (nodeX + transform.offset[0]) * scale;
        let ty = viewRect.top + (nodeY + transform.offset[1]) * scale;
        const outside = tx < viewRect.left + 24 || tx > viewRect.right - 24
            || ty < viewRect.top + 24 || ty > viewRect.bottom - 24;
        if (!pan && outside && now - start > 180 && viewRect.width && viewRect.height) {
            pan = {
                start: now,
                from: [...transform.offset],
                to: [viewRect.width / (2 * scale) - nodeX, viewRect.height / (2 * scale) - nodeY],
            };
        }
        if (pan && !pan.done) {
            const progress = reducedMotion ? 1 : Math.min((now - pan.start) / 550, 1);
            const eased = 1 - (1 - progress) ** 3;
            transform.offset[0] = pan.from[0] + (pan.to[0] - pan.from[0]) * eased;
            transform.offset[1] = pan.from[1] + (pan.to[1] - pan.from[1]) * eased;
            canvas.setDirty?.(true, true);
            pan.done = progress === 1;
            tx = viewRect.left + (nodeX + transform.offset[0]) * scale;
            ty = viewRect.top + (nodeY + transform.offset[1]) * scale;
        }
        const bounds = row.getBoundingClientRect();
        const startX = tx < bounds.left + bounds.width / 2 ? bounds.left : bounds.right;
        const startY = bounds.top + bounds.height / 2;
        const ratio = window.devicePixelRatio || 1;
        const width = Math.round(innerWidth * ratio);
        const height = Math.round(innerHeight * ratio);
        if (overlay.width !== width) overlay.width = width;
        if (overlay.height !== height) overlay.height = height;
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        ctx.clearRect(0, 0, innerWidth, innerHeight);
        ctx.strokeStyle = TOOLBAR_GOLD;
        ctx.shadowColor = TOOLBAR_GOLD;
        ctx.shadowBlur = 6;
        ctx.lineWidth = 1.75;
        ctx.setLineDash([6, 5]);
        ctx.lineDashOffset = reducedMotion ? 0 : -(now / 30) % 11;
        ctx.beginPath();
        ctx.moveTo(startX, startY);
        ctx.lineTo(tx, ty);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(tx, ty, reducedMotion ? 7 : 7 + 3 * Math.sin(now / 180), 0, Math.PI * 2);
        ctx.stroke();
        frame = requestAnimationFrame(draw);
    }
    frame = requestAnimationFrame(draw);
}

function renderRows(graph) {
    if (mediaDrag && mediaDrag.graph === graph) return;
    const media = workflowMedia(graph);
    const signature = JSON.stringify(media.map(item => [item.key, item.filename, item.output, item.node.title]));
    if (graph === renderedGraph && signature === renderedMedia) {
        rowsElement.querySelectorAll("input").forEach((input, index) => {
            input.checked = mediaIncluded(graph, media[index]);
        });
        return;
    }
    renderedGraph = graph;
    renderedMedia = signature;
    stopMediaGuide?.();
    rowsElement.replaceChildren();
    for (const item of sectionRows(rowsElement, media)) {
        const { node, kind, key } = item;
        const filename = mediaFilename(item);
        const row = document.createElement("div");
        row.dataset.xzgMediaKey = key;
        row.style.cssText = "display:grid;grid-template-columns:auto auto 3em minmax(0,1fr);align-items:center;gap:6px;padding:2px 4px;border-radius:5px";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = mediaIncluded(graph, item);
        checkbox.setAttribute("aria-label", `${xzgT("勾选", "Include")} ${filename}`);
        checkbox.addEventListener("change", () => {
            save(graph, { included: { ...state(graph).included, [key]: checkbox.checked } });
        });
        const label = document.createElement("span");
        label.textContent = kindName(kind);
        const name = document.createElement("span");
        name.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
        name.textContent = filename;
        const source = `#${node.id} · ${node.title || node.type}`;
        name.title = `${filename}\n${source}`;
        const handle = document.createElement("button");
        handle.type = "button";
        handle.textContent = "⠿";
        handle.draggable = true;
        handle.setAttribute("aria-label", `${xzgT("调整顺序", "Reorder")} ${filename}`);
        handle.title = xzgT("拖动调整复制顺序，也可使用上下方向键", "Drag or use the Up and Down keys to reorder");
        handle.style.cssText = "padding:0 4px;border:0;background:transparent;color:var(--input-text);opacity:.7;cursor:grab;font-size:16px;line-height:1";
        function clearDropMarker() {
            row.style.boxShadow = "";
        }
        handle.addEventListener("dragstart", event => {
            mediaDrag = { graph, key, output: item.output };
            stopMediaGuide?.();
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("text/plain", key);
        });
        handle.addEventListener("dragend", () => {
            mediaDrag = null;
            for (const child of rowsElement.children) child.style.boxShadow = "";
            renderRows(app.graph);
        });
        handle.addEventListener("keydown", event => {
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            event.stopPropagation();
            const after = event.key === "ArrowDown";
            const target = after ? row.nextElementSibling : row.previousElementSibling;
            if (!target?.dataset.xzgMediaKey) return;
            moveMedia(graph, key, target.dataset.xzgMediaKey, after);
            renderRows(graph);
            const moved = [...rowsElement.children].find(child => child.dataset.xzgMediaKey === key);
            moved?.firstElementChild.focus();
        });
        const dropAfter = event => {
            const bounds = row.getBoundingClientRect();
            return event.clientY >= bounds.top + bounds.height / 2;
        };
        row.addEventListener("dragover", event => {
            if (!mediaDrag || mediaDrag.graph !== graph || mediaDrag.key === key || mediaDrag.output !== item.output) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            row.style.boxShadow = `inset 0 ${dropAfter(event) ? "-2px" : "2px"} ${TOOLBAR_GOLD}`;
        });
        row.addEventListener("dragleave", event => {
            if (!row.contains(event.relatedTarget)) clearDropMarker();
        });
        row.addEventListener("drop", event => {
            if (!mediaDrag || mediaDrag.graph !== graph) return;
            event.preventDefault();
            const dragged = mediaDrag.key;
            mediaDrag = null;
            clearDropMarker();
            moveMedia(graph, dragged, key, dropAfter(event));
            renderRows(graph);
        });
        bindMediaGuide(row, item, panel);
        row.append(handle, checkbox, label, name);
        rowsElement.append(row);
    }
}

function positionPanel(left, top) {
    left = Math.max(8, Math.min(left, innerWidth - panel.offsetWidth - 8));
    top = Math.max(8, Math.min(top, innerHeight - panel.offsetHeight - 8));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    return [left, top];
}

function refreshPanel() {
    const graph = app.graph;
    const open = enabled && !!state(graph).open;
    if (!open) {
        if (panel) {
            panel.hidden = true;
            panel.style.display = "none";
        }
        clearInterval(rowsTimer);
        rowsTimer = null;
        stopMediaGuide?.();
        syncCanvasCopyButton();
        return;
    }
    if (!panel) createPanel();
    panel.hidden = false;
    panel.style.display = "flex";
    const panelSize = state(graph).panelSize;
    panel.style.width = Number.isFinite(panelSize?.[0]) ? `${panelSize[0]}px` : "340px";
    panel.style.height = Number.isFinite(panelSize?.[1]) ? `${panelSize[1]}px` : "auto";
    rowsElement.style.maxHeight = panelSize ? "none" : "50vh";
    refreshOrbFields();
    renderRows(graph);
    rowsTimer ??= setInterval(() => renderRows(app.graph), 300);
    const anchor = toolbarButton?.getBoundingClientRect();
    const position = state(graph).position;
    positionPanel(position?.[0] ?? (anchor ? anchor.right - panel.offsetWidth : innerWidth - panel.offsetWidth - 16),
        position?.[1] ?? (anchor ? anchor.bottom + 8 : 76));
    syncCanvasCopyButton();
}

function createPanel() {
    panel = document.createElement("section");
    panel.id = "xzg-workflow-media-panel";
    panel.setAttribute("aria-label", TITLE());
    panel.style.cssText = "position:fixed;z-index:1500;width:min(340px,calc(100vw - 16px));box-sizing:border-box;padding:10px;border:1px solid var(--border-color);border-radius:9px;background:var(--comfy-menu-bg,#252525);color:var(--input-text,#eee);box-shadow:0 8px 24px #0007;font-size:13px";
    panel.style.cssText += ";flex-direction:column;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;padding-bottom:16px";
    const header = document.createElement("header");
    header.style.cssText = "display:flex;align-items:center;justify-content:space-between;cursor:move;touch-action:none";
    const title = document.createElement("strong");
    title.textContent = TITLE();
    const close = button("×", () => { save(app.graph, { open: false }, { trackEdit: false }); refreshPanel(); });
    close.setAttribute("aria-label", xzgT("关闭媒体复制", "Close media copy"));
    header.append(title, close);
    let drag;
    header.addEventListener("pointerdown", event => {
        if (event.button !== 0 || event.target.closest("button")) return;
        const { left, top } = panel.getBoundingClientRect();
        drag = { graph: app.graph, x: event.clientX - left, y: event.clientY - top, left, top };
        header.setPointerCapture(event.pointerId);
    });
    header.addEventListener("pointermove", event => {
        if (drag && drag.graph === app.graph) {
            positionPanel(event.clientX - drag.x, event.clientY - drag.y);
            syncCanvasCopyButton();
        }
    });
    header.addEventListener("pointerup", event => {
        if (drag && drag.graph === app.graph) {
            const position = positionPanel(event.clientX - drag.x, event.clientY - drag.y);
            if (position[0] !== drag.left || position[1] !== drag.top) {
                save(drag.graph, { position }, { trackEdit: false });
            }
        }
        drag = null;
    });
    header.addEventListener("pointercancel", () => { drag = null; refreshPanel(); });

    rowsElement = document.createElement("div");
    rowsElement.style.cssText = "display:grid;align-content:start;flex:1 1 auto;min-height:0;grid-template-columns:minmax(0,1fr);gap:6px;margin-top:8px;overflow:auto";
    const resize = document.createElement("div");
    resize.title = xzgT("拖动调整面板大小", "Drag to resize panel");
    resize.style.cssText = "position:absolute;right:0;bottom:0;width:16px;height:16px;cursor:nwse-resize;touch-action:none;background:linear-gradient(135deg,transparent 55%,#888 57%,transparent 63%,transparent 72%,#888 74%,transparent 80%)";
    let resizing;
    resize.addEventListener("pointerdown", event => {
        if (event.button !== 0) return;
        event.preventDefault();
        const rect = panel.getBoundingClientRect();
        resizing = { graph: app.graph, id: event.pointerId, rect, x: event.clientX, y: event.clientY };
        resize.setPointerCapture(event.pointerId);
    });
    resize.addEventListener("pointermove", event => {
        if (resizing?.id !== event.pointerId || resizing.graph !== app.graph) return;
        const { rect, x, y } = resizing;
        if (!resizing.size && event.clientX === x && event.clientY === y) return;
        const width = Math.min(innerWidth - 16, Math.max(240, rect.width + event.clientX - x));
        const height = Math.min(innerHeight - 16, Math.max(230, rect.height + event.clientY - y));
        resizing.size = [Math.round(width), Math.round(height)];
        panel.style.width = `${width}px`;
        panel.style.height = `${height}px`;
        rowsElement.style.maxHeight = "none";
        positionPanel(rect.left, rect.top);
    });
    resize.addEventListener("lostpointercapture", () => {
        if (resizing?.size && resizing.graph === app.graph) {
            save(resizing.graph, { panelSize: resizing.size });
            syncCanvasCopyButton();
        }
        resizing = null;
    });
    const settings = createCopyOrbSettings();
    settings.style.flexShrink = "0";
    header.style.flexShrink = "0";
    panel.append(header, rowsElement, settings, resize);
    document.body.append(panel);
}

function syncToolbar() {
    const anchor = document.getElementById("xzg-theme-menu-btn");
    if (!enabled || !anchor) {
        toolbarButton?.remove();
        return;
    }
    if (!toolbarButton) {
        toolbarButton = button("", () => {
            const visible = !state().copyButtonVisible;
            save(app.graph, { copyButtonVisible: visible }, { trackEdit: false });
            syncCanvasCopyButton();
            if (visible) canvasCopyButton?.focus({ preventScroll: true });
        });
        toolbarButton.addEventListener("contextmenu", event => {
            event.preventDefault();
            event.stopPropagation();
            if (!state().open) save(app.graph, { open: true }, { trackEdit: false });
            refreshPanel();
        });
        toolbarButton.id = "xzg-workflow-media-btn";
        toolbarButton.title = xzgT("左键显示或关闭复制按钮，右键打开媒体设置", "Left-click to show or hide the copy button. Right-click for media settings.");
        toolbarButton.setAttribute("aria-label", TITLE());
        toolbarButton.style.cssText = `display:grid;place-items:center;width:35px;height:35px;flex:none;align-self:center;padding:0;border:0;border-radius:6px;background:transparent;color:${TOOLBAR_INACTIVE};cursor:pointer;font-size:22px;line-height:1`;
        toolbarButton.append(filmCopyIcon());
    }
    if (toolbarButton.nextElementSibling !== anchor) anchor.before(toolbarButton);
}

function migrateLegacyNode(workflow) {
    const legacy = workflow?.nodes?.find(node => node.type === NODE_TYPE);
    if (!legacy) return;
    const extra = (workflow.extra ||= {});
    extra[EXTRA_KEY] ??= {
        open: true,
        rows: ["image", "video"].flatMap(kind => {
            const source = legacy.properties?.[kind + "Source"] ?? "all";
            if (source === "none") return [];
            return [{ kind, source }];
        }),
    };
    workflow.nodes = workflow.nodes.filter(node => node.type !== NODE_TYPE);
}

app.registerExtension({
    name: "Xiaozhuguang.WorkflowMediaClipboard",
    settings: [{
        id: SETTING,
        name: "[小珠光] 启用「工作流媒体复制」",
        type: "boolean",
        defaultValue: true,
        onChange(value) {
            enabled = value !== false;
            syncToolbar();
            syncCanvasCopyButton();
            refreshPanel();
        },
    }],
    setup() {
        installCopyOrbEffects();
        enabled = app.ui.settings.getSettingValue(SETTING) !== false;
        const observer = new MutationObserver(() => {
            syncToolbar();
            syncCanvasCopyButton();
        });
        observer.observe(document.body, { subtree: true, childList: true });
        window.addEventListener("resize", refreshPanel);
        syncToolbar();
        syncCanvasCopyButton();
        refreshPanel();
    },
    beforeConfigureGraph(workflow) { migrateLegacyNode(workflow); },
    beforeRegisterNodeDef(nodeType, nodeData) {
        const saver = nativeSavers.get(nodeData.name);
        if (!saver) return;
        const previous = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message, ...args) {
            const files = (message?.ui ?? message)?.[saver[1]];
            executedFiles.set(this, Array.isArray(files) ? files.filter(file => file?.type === "output") : []);
            return previous?.call(this, message, ...args);
        };
    },
    afterConfigureGraph() {
        closeSingleMenu?.();
        syncCanvasCopyButton();
        refreshPanel();
    },
});
