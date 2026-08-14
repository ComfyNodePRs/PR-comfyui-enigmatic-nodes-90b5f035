import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";

// ─── Load & Trim Video ─────────────────────────────────────────────────────────
// Draws a live frame preview + a scrub timeline with draggable start/end brackets
// on the LoadTrimVideo node. Uses a hidden <video> element to render frames as you
// scrub. Backend (nodes/video_loader.py) does the real decode/trim/resize.

const NODE = "LoadTrimVideo";
const PREVIEW_H = 200;   // frame preview height (px)
const TL_H = 46;         // timeline strip height (px)
const BAR_H = 26;        // toolbar height (px)
const HANDLE_W = 9;      // grab zone around each bracket (px)

const COL = {
    bg:       "#12151c",
    tl:       "#1b2130",
    sel:      "rgba(89,208,255,0.14)",
    handle:   "#59d0ff",
    playhead: "#ff5a7a",
    text:     "#c7d1e0",
    dim:      "#8b97a8",
    btn:      "#1e2633",
    btnHover: "#2a3547",
};

function viewURL(value) {
    let subfolder = "";
    let filename = value || "";
    const slash = filename.lastIndexOf("/");
    if (slash !== -1) { subfolder = filename.slice(0, slash); filename = filename.slice(slash + 1); }
    const q = new URLSearchParams({ filename, type: "input", subfolder });
    return api.apiURL(`/view?${q.toString()}`);
}

function fmtTime(t) {
    if (!isFinite(t)) return "0:00.0";
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

const even = (x) => { x = Math.round(x); return Math.max(2, x - (x % 2)); };

app.registerExtension({
    name: "enigmatic.videoLoader",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE) return;
        const onCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onCreated ? onCreated.apply(this, arguments) : undefined;
            setupVideo(this);
            return r;
        };
    },
});

function setupVideo(node) {
    const state = {
        duration: 0, srcW: 0, srcH: 0,
        fps: 30, fpsKnown: false,
        loading: false, error: null,
        drag: null, dragOffset: 0,
        scrubT: 0, playing: false, raf: null,
        hovered: false,
    };
    node._videoLoader = state;

    const startW = node.widgets.find((w) => w.name === "start_time");
    const endW   = node.widgets.find((w) => w.name === "end_time");
    const longW  = node.widgets.find((w) => w.name === "longest_side");
    const fileW  = node.widgets.find((w) => w.name === "video");

    const start = () => (startW ? startW.value : 0) || 0;
    const end = () => {
        const e = (endW ? endW.value : 0) || 0;
        return e > 0 && e <= state.duration ? e : state.duration;
    };
    const clampT = (v) => Math.max(0, Math.min(state.duration || 0, Math.round(v * 1000) / 1000));
    const setStart = (v) => { if (startW) { startW.value = clampT(v); startW.callback?.(startW.value); } };
    const setEnd   = (v) => { if (endW)   { endW.value   = clampT(v); endW.callback?.(endW.value); } };

    // ── frame helpers (fps is measured from the video once it loads) ──
    const frameDur    = () => 1 / (state.fps || 30);
    const totalFrames = () => Math.max(1, Math.round(state.duration * state.fps));
    const timeToFrame = (t) => Math.max(0, Math.round(t * state.fps));
    const stepFrame   = (dir) => { stopPlay(); seekTo(state.scrubT + dir * frameDur()); draw(); };
    const setIn  = () => { setStart(state.scrubT); if (end() <= start()) setEnd(state.duration); draw(); };
    const setOut = () => { setEnd(state.scrubT);   if (start() >= end()) setStart(0);            draw(); };

    // ── hidden <video> used to render frames ──
    const video = document.createElement("video");
    video.muted = true; video.playsInline = true; video.preload = "auto";
    video.crossOrigin = "anonymous";
    video.style.cssText = "position:absolute;width:0;height:0;opacity:0;pointer-events:none;";

    // ── DOM ──
    const wrap = document.createElement("div");
    wrap.style.cssText = "position:relative;width:100%;box-sizing:border-box;font-family:system-ui,sans-serif;";

    const canvas = document.createElement("canvas");
    canvas.style.cssText = `display:block;width:100%;height:${PREVIEW_H + TL_H}px;border-radius:6px;cursor:pointer;outline:none;`;
    canvas.title = "Click to focus, then: ← → (or , .) step one frame, Shift = 10 · I / O set in-out · Space play · drag timeline to scrub";
    canvas.tabIndex = 0;   // focusable so keyboard shortcuts work after a click
    wrap.appendChild(canvas);

    const bar = document.createElement("div");
    bar.style.cssText = `display:flex;align-items:center;gap:8px;height:${BAR_H}px;color:${COL.text};font-size:11px;padding-top:4px;`;

    const btnCss = `background:${COL.btn};color:${COL.text};border:none;border-radius:4px;padding:3px 10px;cursor:pointer;font-size:11px;white-space:nowrap;`;
    const hoverify = (b) => { b.onmouseenter = () => (b.style.background = COL.btnHover); b.onmouseleave = () => (b.style.background = COL.btn); };

    const uploadBtn = document.createElement("button");
    uploadBtn.textContent = "⬆ Upload"; uploadBtn.style.cssText = btnCss; hoverify(uploadBtn);
    const playBtn = document.createElement("button");
    playBtn.textContent = "▶ Play"; playBtn.style.cssText = btnCss; hoverify(playBtn);

    const backBtn = document.createElement("button");
    backBtn.textContent = "◁"; backBtn.title = "Step back one frame (←  or ,)"; backBtn.style.cssText = btnCss; hoverify(backBtn);
    const fwdBtn = document.createElement("button");
    fwdBtn.textContent = "▷"; fwdBtn.title = "Step forward one frame (→  or .)"; fwdBtn.style.cssText = btnCss; hoverify(fwdBtn);
    const inBtn = document.createElement("button");
    inBtn.textContent = "[ In"; inBtn.title = "Set trim IN at the playhead (I)"; inBtn.style.cssText = btnCss; hoverify(inBtn);
    const outBtn = document.createElement("button");
    outBtn.textContent = "Out ]"; outBtn.title = "Set trim OUT at the playhead (O)"; outBtn.style.cssText = btnCss; hoverify(outBtn);

    const fileInput = document.createElement("input");
    fileInput.type = "file"; fileInput.accept = "video/*"; fileInput.style.display = "none";

    const readout = document.createElement("span");
    readout.style.cssText = "margin-left:auto;font-variant-numeric:tabular-nums;opacity:0.85;text-align:right;line-height:1.3;";

    backBtn.onclick = (e) => { e.stopPropagation(); stepFrame(-1); };
    fwdBtn.onclick  = (e) => { e.stopPropagation(); stepFrame(1); };
    inBtn.onclick   = (e) => { e.stopPropagation(); setIn(); };
    outBtn.onclick  = (e) => { e.stopPropagation(); setOut(); };

    bar.append(uploadBtn, playBtn, backBtn, fwdBtn, inBtn, outBtn, readout);
    wrap.append(bar, fileInput, video);

    const widget = node.addDOMWidget("video_preview", "preview", wrap, { serialize: false });
    widget.computeSize = function (width) { return [width, PREVIEW_H + TL_H + BAR_H + 6]; };

    const ctx = canvas.getContext("2d");

    // Computed output resolution from longest_side + source AR (mirrors the Python).
    function outRes() {
        if (!state.srcW || !state.srcH) return null;
        const L = longW ? (longW.value || 0) : 0;
        if (L <= 0) return [even(state.srcW), even(state.srcH)];
        if (state.srcW >= state.srcH) return [even(L), even(L * state.srcH / state.srcW)];
        return [even(L * state.srcW / state.srcH), even(L)];
    }

    function draw() {
        const dpr = window.devicePixelRatio || 1;
        const W = Math.max(1, Math.floor(canvas.clientWidth || node.size[0] - 20));
        const H = PREVIEW_H + TL_H;
        if (canvas.width !== W * dpr || canvas.height !== H * dpr) { canvas.width = W * dpr; canvas.height = H * dpr; }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, W, H);

        // ── frame preview area ──
        ctx.fillStyle = COL.bg;
        ctx.fillRect(0, 0, W, PREVIEW_H);

        if (state.loading) { message("Loading video…", W); }
        else if (state.error) { message(state.error, W); }
        else if (!state.duration) { message("Pick or upload a video", W); }
        else if (video.readyState >= 2 && state.srcW) {
            const scale = Math.min(W / state.srcW, PREVIEW_H / state.srcH);
            const dw = state.srcW * scale, dh = state.srcH * scale;
            const dx = (W - dw) / 2, dy = (PREVIEW_H - dh) / 2;
            try { ctx.drawImage(video, dx, dy, dw, dh); } catch (_) {}
        } else {
            message("Seeking…", W);
        }

        // ── timeline strip ──
        const ty = PREVIEW_H, tH = TL_H;
        ctx.fillStyle = COL.tl;
        ctx.fillRect(0, ty, W, tH);

        if (state.duration) {
            const sx = W / state.duration;
            const x0 = start() * sx, x1 = end() * sx;
            // selection
            ctx.fillStyle = COL.sel;
            ctx.fillRect(x0, ty, Math.max(0, x1 - x0), tH);
            // brackets  [   ]
            ctx.fillStyle = COL.handle;
            ctx.fillRect(x0, ty, 2, tH);
            ctx.fillRect(x1 - 2, ty, 2, tH);
            ctx.fillRect(x0, ty, 7, 3); ctx.fillRect(x0, ty + tH - 3, 7, 3);
            ctx.fillRect(x1 - 7, ty, 7, 3); ctx.fillRect(x1 - 7, ty + tH - 3, 7, 3);
            // playhead (scrub position)
            const px = clampT(state.scrubT) * sx;
            ctx.fillStyle = COL.playhead;
            ctx.fillRect(px - 1, ty, 2, tH);
        }

        // ── readout ──
        const or = outRes();
        let line1 = "", line2 = "";
        if (state.duration) {
            const outF = Math.max(0, timeToFrame(end()) - timeToFrame(start()));
            const fpsTag = state.fpsKnown ? "" : "~";
            line1 = `f${timeToFrame(state.scrubT)}/${totalFrames()}  ·  in ${timeToFrame(start())}  out ${timeToFrame(end())}  ·  ${outF}f @ ${fpsTag}${state.fps.toFixed(0)}fps`;
            line2 = `${fmtTime(start())} – ${fmtTime(end())}${or ? `  ·  out ${or[0]}×${or[1]}` : ""}`;
        }
        readout.innerHTML = `${line1}<br><span style="color:${COL.dim}">${line2}</span>`;

        function message(msg, W) {
            ctx.fillStyle = COL.text; ctx.font = "12px system-ui, sans-serif";
            ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.globalAlpha = 0.7;
            ctx.fillText(msg, W / 2, PREVIEW_H / 2); ctx.globalAlpha = 1;
        }
    }
    state.redraw = draw;

    // ── seek helper ──
    function seekTo(t) {
        if (!state.duration) return;
        state.scrubT = clampT(t);
        try { video.currentTime = Math.max(0, Math.min(state.duration - 0.001, state.scrubT)); }
        catch (_) {}
    }

    // Measure the real frame rate from the decoded video (needed for accurate
    // frame stepping). Briefly plays muted to collect requestVideoFrameCallback
    // samples, then restores the playhead. Falls back to 30fps if unavailable.
    function measureFps() {
        state.fpsKnown = false;
        if (!("requestVideoFrameCallback" in HTMLVideoElement.prototype)) { state.fps = 30; return; }
        const samples = [];
        let last = null;
        const wasMuted = video.muted; video.muted = true;
        const t0 = performance.now();
        const finish = () => {
            try { video.pause(); } catch (_) {}
            video.muted = wasMuted;
            if (samples.length) {
                samples.sort((a, b) => a - b);
                const med = samples[Math.floor(samples.length / 2)];
                if (med > 1 && med < 240) { state.fps = Math.round(med * 100) / 100; state.fpsKnown = true; }
            }
            seekTo(start()); draw();
        };
        const cb = (now, meta) => {
            if (last) {
                const df = meta.presentedFrames - last.f, dt = meta.mediaTime - last.t;
                if (df > 0 && dt > 0) samples.push(df / dt);
            }
            last = { f: meta.presentedFrames, t: meta.mediaTime };
            if (samples.length < 6 && performance.now() - t0 < 1200) video.requestVideoFrameCallback(cb);
            else finish();
        };
        video.requestVideoFrameCallback(cb);
        video.play().catch(() => finish());
    }

    // ── timeline interaction ──
    function xToTime(clientX) {
        const rect = canvas.getBoundingClientRect();
        return ((clientX - rect.left) / rect.width) * state.duration;
    }
    function inTimeline(clientY) {
        const rect = canvas.getBoundingClientRect();
        const y = (clientY - rect.top) / rect.height * (PREVIEW_H + TL_H);
        return y >= PREVIEW_H;
    }
    function edgeHit(clientX) {
        const rect = canvas.getBoundingClientRect();
        const sx = rect.width / (state.duration || 1);
        const x = clientX - rect.left;
        if (Math.abs(x - start() * sx) <= HANDLE_W) return "start";
        if (Math.abs(x - end() * sx) <= HANDLE_W) return "end";
        if (x > start() * sx && x < end() * sx) return "region";
        return null;
    }

    canvas.addEventListener("mousedown", (e) => {
        if (!state.duration) return;
        e.stopPropagation();
        canvas.focus();            // focus so I/O + arrow shortcuts work
        stopPlay();
        const overTL = inTimeline(e.clientY);
        const hit = overTL ? edgeHit(e.clientX) : null;
        if (hit === "start" || hit === "end") { state.drag = hit; }
        else if (hit === "region") { state.drag = "region"; state.dragOffset = xToTime(e.clientX) - start(); }
        else { state.drag = "scrub"; seekTo(xToTime(e.clientX)); }
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        draw();
    });
    function onMove(e) {
        if (!state.drag) return;
        const t = xToTime(e.clientX);
        if (state.drag === "start") { setStart(Math.min(t, end() - 0.01)); seekTo(start()); }
        else if (state.drag === "end") { setEnd(Math.max(t, start() + 0.01)); seekTo(end()); }
        else if (state.drag === "region") {
            const len = end() - start();
            let ns = Math.max(0, Math.min(state.duration - len, t - state.dragOffset));
            setStart(ns); setEnd(ns + len); seekTo(ns);
        } else if (state.drag === "scrub") { seekTo(t); }
        node.setDirtyCanvas(true, true);
        draw();
    }
    function onUp() {
        state.drag = null;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
    }
    canvas.addEventListener("dblclick", (e) => { // double-click clears the trim
        e.stopPropagation(); setStart(0); setEnd(state.duration); draw();
    });

    // ── playback preview (loops the trimmed region) ──
    function stopPlay() {
        try { video.pause(); } catch (_) {}
        state.playing = false; playBtn.textContent = "▶ Play";
        if (state.raf) cancelAnimationFrame(state.raf);
        state.raf = null;
    }
    function play() {
        if (!state.duration) return;
        stopPlay();
        try { video.currentTime = start(); } catch (_) {}
        video.play().catch(() => {});
        state.playing = true; playBtn.textContent = "■ Stop";
        const tick = () => {
            if (!state.playing) return;
            if (video.currentTime >= end() - 0.001) { try { video.currentTime = start(); } catch (_) {} }
            state.scrubT = video.currentTime;
            draw();
            state.raf = requestAnimationFrame(tick);
        };
        tick();
    }
    playBtn.onclick = (e) => { e.stopPropagation(); state.playing ? stopPlay() : play(); };

    // ── upload (reuses ComfyUI's generic input uploader; shared by button + drop) ──
    async function uploadFile(file) {
        if (!file) return;
        uploadBtn.textContent = "… uploading";
        try {
            const body = new FormData();
            body.append("image", file, file.name);   // generic input uploader accepts any file
            body.append("type", "input");
            body.append("overwrite", "true");
            const resp = await api.fetchApi("/upload/image", { method: "POST", body });
            if (resp.status !== 200) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            const path = data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
            if (fileW) {
                fileW.options = fileW.options || {};
                fileW.options.values = fileW.options.values || [];
                if (!fileW.options.values.includes(path)) fileW.options.values.push(path);
                fileW.value = path;
                fileW.callback?.(path);
            }
            node.setDirtyCanvas(true, true);
        } catch (err) {
            state.error = "Upload failed: " + err;
            console.warn("[enigmatic.videoLoader] upload failed:", err);
            draw();
        } finally {
            uploadBtn.textContent = "⬆ Upload";
            fileInput.value = "";
        }
    }
    uploadBtn.onclick = (e) => { e.stopPropagation(); fileInput.click(); };
    fileInput.onchange = () => uploadFile(fileInput.files && fileInput.files[0]);

    // ── drag & drop a video straight onto the node ──
    const dropHi = (on) => { wrap.style.outline = on ? "2px dashed #59d0ff" : ""; wrap.style.outlineOffset = "-2px"; };
    wrap.addEventListener("dragover", (e) => { e.preventDefault(); e.stopPropagation(); dropHi(true); }, true);
    wrap.addEventListener("dragleave", (e) => { e.stopPropagation(); dropHi(false); }, true);
    wrap.addEventListener("drop", (e) => {
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (!f) return;
        e.preventDefault(); e.stopPropagation(); dropHi(false);
        uploadFile(f);
    }, true);

    // ── load / metadata ──
    function loadFile(value) {
        stopPlay();
        state.error = null; state.duration = 0; state.srcW = 0; state.srcH = 0;
        if (!value) { draw(); return; }
        state.loading = true; draw();
        video.src = viewURL(value);
        try { video.load(); } catch (_) {}
    }
    video.addEventListener("loadedmetadata", () => {
        state.loading = false;
        state.duration = video.duration || 0;
        state.srcW = video.videoWidth || 0;
        state.srcH = video.videoHeight || 0;
        if (!endW.value || endW.value <= 0 || endW.value > state.duration) setEnd(state.duration);
        if (startW.value > state.duration) setStart(0);
        seekTo(start());
        node.setDirtyCanvas(true, true);
        draw();
        measureFps();
    });
    video.addEventListener("seeked", () => { if (!state.playing) draw(); });
    video.addEventListener("loadeddata", () => draw());
    video.addEventListener("error", () => {
        state.loading = false;
        state.error = "Could not load this video for preview (format may be unsupported in-browser).";
        draw();
    });

    // Reload when the file widget changes.
    if (fileW) {
        const orig = fileW.callback;
        fileW.callback = function () {
            const r = orig ? orig.apply(this, arguments) : undefined;
            loadFile(fileW.value);
            return r;
        };
    }
    // Redraw when numeric widgets are edited directly.
    for (const w of [startW, endW, longW]) {
        if (!w) continue;
        const orig = w.callback;
        w.callback = function () {
            const r = orig ? orig.apply(this, arguments) : undefined;
            draw();
            return r;
        };
    }

    // ── keyboard shortcuts (only while the mouse is over this node's preview) ──
    wrap.addEventListener("mouseenter", () => { state.hovered = true; });
    wrap.addEventListener("mouseleave", () => { state.hovered = false; });
    function onKey(e) {
        if ((!state.hovered && document.activeElement !== canvas) || !state.duration) return;
        const tag = e.target && e.target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" ||
            (e.target && e.target.isContentEditable)) return;
        const big = e.shiftKey ? 10 : 1;
        let handled = true;
        switch (e.key) {
            case "ArrowLeft": case ",": stopPlay(); seekTo(state.scrubT - big * frameDur()); draw(); break;
            case "ArrowRight": case ".": stopPlay(); seekTo(state.scrubT + big * frameDur()); draw(); break;
            case "i": case "I": setIn(); break;
            case "o": case "O": setOut(); break;
            case " ": state.playing ? stopPlay() : play(); break;
            default: handled = false;
        }
        if (handled) { e.preventDefault(); e.stopPropagation(); }
    }
    window.addEventListener("keydown", onKey, true);

    if (node.size[0] < 360) node.size[0] = 380;
    node.setDirtyCanvas(true, true);
    setTimeout(() => { draw(); if (fileW && fileW.value) loadFile(fileW.value); }, 50);

    const onRemoved = node.onRemoved;
    node.onRemoved = function () {
        stopPlay();
        window.removeEventListener("keydown", onKey, true);
        try { video.removeAttribute("src"); video.load(); } catch (_) {}
        return onRemoved ? onRemoved.apply(this, arguments) : undefined;
    };
}
