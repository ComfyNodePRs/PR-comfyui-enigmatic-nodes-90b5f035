import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";

// ─── Load & Trim Audio ─────────────────────────────────────────────────────────
// Draws an interactive waveform on the LoadTrimAudio node. Drag the shaded region
// edges to set start_time / end_time, and hit Play to preview just the trim.

const NODE = "LoadTrimAudio";
const WAVE_H = 150;              // waveform strip height (px)
const BAR_H = 26;                // toolbar height (px)
const HANDLE_W = 8;              // grab zone around each edge (px)

const COL = {
    bg:        "#12151c",
    wave:      "#3a4356",
    waveSel:   "#59d0ff",
    sel:       "rgba(89,208,255,0.14)",
    handle:    "#59d0ff",
    playhead:  "#ff5a7a",
    text:      "#c7d1e0",
    btn:       "#1e2633",
    btnHover:  "#2a3547",
};

function viewURL(value) {
    // Combo value is usually a bare filename in the input root, occasionally
    // "subfolder/name". Split the last segment off as the filename.
    let subfolder = "";
    let filename = value || "";
    const slash = filename.lastIndexOf("/");
    if (slash !== -1) {
        subfolder = filename.slice(0, slash);
        filename = filename.slice(slash + 1);
    }
    const q = new URLSearchParams({ filename, type: "input", subfolder });
    return api.apiURL(`/view?${q.toString()}`);
}

// Reduce a decoded buffer to per-column min/max peaks for fast redraws.
function buildPeaks(audioBuffer, columns) {
    const ch = audioBuffer.getChannelData(0);
    const n = ch.length;
    const step = n / columns;
    const peaks = new Float32Array(columns * 2);
    for (let c = 0; c < columns; c++) {
        const from = Math.floor(c * step);
        const to = Math.min(n, Math.floor((c + 1) * step));
        let min = 1.0, max = -1.0;
        for (let i = from; i < to; i++) {
            const v = ch[i];
            if (v < min) min = v;
            if (v > max) max = v;
        }
        if (to <= from) { min = 0; max = 0; }
        peaks[c * 2] = min;
        peaks[c * 2 + 1] = max;
    }
    return peaks;
}

function fmtTime(t) {
    if (!isFinite(t)) return "0:00.0";
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

app.registerExtension({
    name: "enigmatic.audioTrim",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE) return;

        const onCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onCreated ? onCreated.apply(this, arguments) : undefined;
            setupWaveform(this);
            return r;
        };
    },
});

function setupWaveform(node) {
    const state = {
        peaks: null,
        duration: 0,
        buffer: null,     // decoded AudioBuffer (for playback)
        loading: false,
        error: null,
        drag: null,       // "start" | "end" | "region" | null
        dragOffset: 0,
        audioCtx: null,
        source: null,
        playStart: 0,     // audioCtx.currentTime when playback began
        playFrom: 0,      // seconds into the clip where playback began
        playing: false,
        raf: null,
    };
    node._audioTrim = state;

    const startW = node.widgets.find((w) => w.name === "start_time");
    const endW = node.widgets.find((w) => w.name === "end_time");
    const fileW = node.widgets.find((w) => w.name === "audio");

    const start = () => (startW ? startW.value : 0) || 0;
    const end = () => {
        const e = (endW ? endW.value : 0) || 0;
        return e > 0 && e <= state.duration ? e : state.duration;
    };
    const setStart = (v) => { if (startW) { startW.value = clampT(v); startW.callback?.(startW.value); } };
    const setEnd = (v) => { if (endW) { endW.value = clampT(v); endW.callback?.(endW.value); } };
    const clampT = (v) => Math.max(0, Math.min(state.duration || 0, Math.round(v * 1000) / 1000));

    // ── DOM ──────────────────────────────────────────────────────────────────
    const wrap = document.createElement("div");
    wrap.style.cssText =
        "position:relative;width:100%;box-sizing:border-box;font-family:system-ui,sans-serif;";

    const canvas = document.createElement("canvas");
    canvas.style.cssText = `display:block;width:100%;height:${WAVE_H}px;border-radius:6px;cursor:pointer;`;
    wrap.appendChild(canvas);

    const bar = document.createElement("div");
    bar.style.cssText =
        `display:flex;align-items:center;gap:8px;height:${BAR_H}px;color:${COL.text};font-size:11px;padding-top:4px;`;

    const btnCss =
        `background:${COL.btn};color:${COL.text};border:none;border-radius:4px;padding:3px 10px;cursor:pointer;font-size:11px;white-space:nowrap;`;
    const hoverify = (b) => {
        b.onmouseenter = () => (b.style.background = COL.btnHover);
        b.onmouseleave = () => (b.style.background = COL.btn);
    };

    const uploadBtn = document.createElement("button");
    uploadBtn.textContent = "⬆ Upload";
    uploadBtn.style.cssText = btnCss;
    hoverify(uploadBtn);

    const playBtn = document.createElement("button");
    playBtn.textContent = "▶ Play";
    playBtn.style.cssText = btnCss;
    hoverify(playBtn);

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "audio/*";
    fileInput.style.display = "none";

    const readout = document.createElement("span");
    readout.style.cssText = "margin-left:auto;font-variant-numeric:tabular-nums;opacity:0.85;";
    bar.appendChild(uploadBtn);
    bar.appendChild(playBtn);
    bar.appendChild(readout);
    wrap.appendChild(bar);
    wrap.appendChild(fileInput);

    const widget = node.addDOMWidget("audio_waveform", "waveform", wrap, { serialize: false });
    widget.computeSize = function (width) { return [width, WAVE_H + BAR_H + 6]; };

    const ctx = canvas.getContext("2d");

    function draw() {
        const dpr = window.devicePixelRatio || 1;
        const cssW = canvas.clientWidth || node.size[0] - 20;
        const W = Math.max(1, Math.floor(cssW));
        const H = WAVE_H;
        if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
            canvas.width = W * dpr;
            canvas.height = H * dpr;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, W, H);

        // background
        ctx.fillStyle = COL.bg;
        ctx.fillRect(0, 0, W, H);

        const mid = H / 2;

        if (state.loading) return message("Decoding waveform…");
        if (state.error) return message(state.error);
        if (!state.peaks || !state.duration) return message("Pick or upload an audio file");

        const cols = state.peaks.length / 2;
        const sx = state.duration ? W / state.duration : 0;
        const selX0 = start() * sx;
        const selX1 = end() * sx;

        // waveform bars (brighter inside the selection)
        for (let c = 0; c < cols; c++) {
            const x = (c / cols) * W;
            const min = state.peaks[c * 2];
            const max = state.peaks[c * 2 + 1];
            const y0 = mid - max * (H * 0.46);
            const y1 = mid - min * (H * 0.46);
            ctx.fillStyle = x >= selX0 && x <= selX1 ? COL.waveSel : COL.wave;
            ctx.fillRect(x, y0, Math.max(1, W / cols), Math.max(1, y1 - y0));
        }

        // selection shade + edges
        ctx.fillStyle = COL.sel;
        ctx.fillRect(selX0, 0, Math.max(0, selX1 - selX0), H);
        ctx.fillStyle = COL.handle;
        ctx.fillRect(selX0 - 1, 0, 2, H);
        ctx.fillRect(selX1 - 1, 0, 2, H);
        // grab knobs
        ctx.fillRect(selX0 - 3, mid - 12, 6, 24);
        ctx.fillRect(selX1 - 3, mid - 12, 6, 24);

        // playhead
        if (state.playing) {
            const t = state.playFrom + (state.audioCtx.currentTime - state.playStart);
            const px = t * sx;
            ctx.fillStyle = COL.playhead;
            ctx.fillRect(px - 1, 0, 2, H);
        }

        readout.textContent = `${fmtTime(start())} – ${fmtTime(end())}  (${fmtTime(end() - start())})`;

        function message(msg) {
            ctx.fillStyle = COL.text;
            ctx.font = "12px system-ui, sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.globalAlpha = 0.7;
            ctx.fillText(msg, W / 2, mid);
            ctx.globalAlpha = 1;
        }
    }
    state.redraw = draw;

    // ── Mouse interaction ──────────────────────────────────────────────────────
    function xToTime(clientX) {
        const rect = canvas.getBoundingClientRect();
        const x = clientX - rect.left;
        return (x / rect.width) * state.duration;
    }
    function edgeHit(clientX) {
        const rect = canvas.getBoundingClientRect();
        const sx = rect.width / (state.duration || 1);
        const x = clientX - rect.left;
        const sX = start() * sx;
        const eX = end() * sx;
        if (Math.abs(x - sX) <= HANDLE_W) return "start";
        if (Math.abs(x - eX) <= HANDLE_W) return "end";
        if (x > sX && x < eX) return "region";
        return null;
    }

    canvas.addEventListener("mousedown", (e) => {
        if (!state.duration) return;
        e.stopPropagation();
        const hit = edgeHit(e.clientX);
        state.drag = hit || "start";
        if (hit === "region") state.dragOffset = xToTime(e.clientX) - start();
        else if (!hit) setStart(xToTime(e.clientX));
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        draw();
    });
    function onMove(e) {
        if (!state.drag) return;
        const t = xToTime(e.clientX);
        if (state.drag === "start") setStart(Math.min(t, end() - 0.01));
        else if (state.drag === "end") setEnd(Math.max(t, start() + 0.01));
        else if (state.drag === "region") {
            const len = end() - start();
            let ns = t - state.dragOffset;
            ns = Math.max(0, Math.min(state.duration - len, ns));
            setStart(ns); setEnd(ns + len);
        }
        node.setDirtyCanvas(true, true);
        draw();
    }
    function onUp() {
        state.drag = null;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
    }
    canvas.addEventListener("dblclick", (e) => {  // double-click clears the trim
        e.stopPropagation();
        setStart(0); setEnd(state.duration); draw();
    });

    // ── Playback preview ────────────────────────────────────────────────────────
    function stopPlay() {
        if (state.source) { try { state.source.stop(); } catch (_) {} state.source = null; }
        state.playing = false;
        playBtn.textContent = "▶ Play";
        if (state.raf) cancelAnimationFrame(state.raf);
        state.raf = null;
        draw();
    }
    function play() {
        if (!state.buffer) return;
        stopPlay();
        const ac = state.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
        state.audioCtx = ac;
        if (ac.state === "suspended") ac.resume();
        const src = ac.createBufferSource();
        src.buffer = state.buffer;
        src.connect(ac.destination);
        const from = start();
        const dur = Math.max(0.01, end() - from);
        src.start(0, from, dur);
        state.source = src;
        state.playFrom = from;
        state.playStart = ac.currentTime;
        state.playing = true;
        playBtn.textContent = "■ Stop";
        src.onended = () => stopPlay();
        const tick = () => {
            if (!state.playing) return;
            draw();
            state.raf = requestAnimationFrame(tick);
        };
        tick();
    }
    playBtn.onclick = (e) => { e.stopPropagation(); state.playing ? stopPlay() : play(); };

    // ── Upload (our own — avoids the crashy native audio uploader) ──────────────
    uploadBtn.onclick = (e) => { e.stopPropagation(); fileInput.click(); };
    fileInput.onchange = async () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        uploadBtn.textContent = "… uploading";
        try {
            const body = new FormData();
            body.append("image", file, file.name);   // ComfyUI's generic input uploader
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
                fileW.callback?.(path);   // triggers loadFile via our wrapper
            }
            node.setDirtyCanvas(true, true);
        } catch (err) {
            state.error = "Upload failed: " + err;
            console.warn("[enigmatic.audioTrim] upload failed:", err);
            draw();
        } finally {
            uploadBtn.textContent = "⬆ Upload";
            fileInput.value = "";
        }
    };

    // ── Load / decode ────────────────────────────────────────────────────────────
    async function loadFile(value) {
        stopPlay();
        if (!value) { state.peaks = null; state.duration = 0; draw(); return; }
        state.loading = true; state.error = null; state.peaks = null; draw();
        try {
            const res = await fetch(viewURL(value));
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const arr = await res.arrayBuffer();
            const ac = state.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
            state.audioCtx = ac;
            const buf = await ac.decodeAudioData(arr.slice(0));
            state.buffer = buf;
            state.duration = buf.duration;
            state.peaks = buildPeaks(buf, 900);
            state.loading = false;
            // Default the end handle to the full clip on first load.
            if (!endW.value || endW.value <= 0 || endW.value > state.duration) setEnd(state.duration);
            if (startW.value > state.duration) setStart(0);
            draw();
        } catch (err) {
            state.loading = false;
            state.error = "Could not decode this file in-browser (format may be unsupported for preview).";
            console.warn("[enigmatic.audioTrim] decode failed:", err);
            draw();
        }
    }

    // Reload whenever the file widget changes.
    if (fileW) {
        const orig = fileW.callback;
        fileW.callback = function () {
            const r = orig ? orig.apply(this, arguments) : undefined;
            loadFile(fileW.value);
            return r;
        };
    }
    // Redraw when the numeric widgets are edited directly.
    for (const w of [startW, endW]) {
        if (!w) continue;
        const orig = w.callback;
        w.callback = function () {
            const r = orig ? orig.apply(this, arguments) : undefined;
            draw();
            return r;
        };
    }

    // Give the node a sensible starting size, then load the current file.
    if (node.size[0] < 340) node.size[0] = 360;
    node.setDirtyCanvas(true, true);
    setTimeout(() => { draw(); if (fileW && fileW.value) loadFile(fileW.value); }, 50);

    // Clean up audio context if the node is removed.
    const onRemoved = node.onRemoved;
    node.onRemoved = function () {
        stopPlay();
        try { state.audioCtx?.close(); } catch (_) {}
        return onRemoved ? onRemoved.apply(this, arguments) : undefined;
    };
}
