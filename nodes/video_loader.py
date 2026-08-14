"""
Load & Trim Video — loads a video from the ComfyUI input folder (with an upload
button), lets you drag start/end brackets on an interactive timeline while
scrubbing a live frame preview drawn right on the node, and outputs the trimmed
range as an IMAGE batch (frames).

Resolution is simplified: enter the size you want for the *longer* edge and the
other edge is derived from the video's own aspect ratio (e.g. a 16:9 clip at
1280 -> 720; a 1:1 clip at 720 -> 720). Enter 0 to keep the source size.

The timeline + draggable brackets + scrubbing preview live in web/video_loader.js.
This backend does the actual decode / trim / resize so results are deterministic.
"""

from __future__ import annotations

import hashlib
import os

import numpy as np
import torch

import folder_paths


def _video_files():
    input_dir = folder_paths.get_input_directory()
    try:
        names = os.listdir(input_dir)
    except FileNotFoundError:
        return []
    filt = getattr(folder_paths, "filter_files_content_types", None)
    if callable(filt):
        return sorted(filt(names, ["video"]))
    exts = (".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v", ".gif", ".mpg", ".mpeg")
    return sorted(n for n in names if n.lower().endswith(exts))


def _even(x):
    """Round down to the nearest even number (>= 2) — safe for most pipelines."""
    x = int(round(x))
    return max(2, x - (x % 2))


def _target_size(w, h, longest_side):
    """Scale the longer edge to `longest_side`, deriving the other from the
    source aspect ratio. 0 (or a bad source size) keeps the original."""
    if longest_side <= 0 or w <= 0 or h <= 0:
        return _even(w), _even(h)
    if w >= h:
        return _even(longest_side), _even(longest_side * h / w)
    return _even(longest_side * w / h), _even(longest_side)


def _decode_frames(path, start_time, end_time, select_every_nth, frame_load_cap):
    """Decode RGB frames within [start_time, end_time) using PyAV.

    Returns (frames[list of HxWx3 uint8], fps, (src_w, src_h))."""
    import av

    end = end_time if end_time and end_time > 0 else float("inf")
    every = max(1, int(select_every_nth))
    cap = int(frame_load_cap) if frame_load_cap and frame_load_cap > 0 else 0

    frames = []
    with av.open(path) as container:
        if not container.streams.video:
            raise ValueError("No video stream found in the file.")
        vs = container.streams.video[0]
        vs.thread_type = "AUTO"
        fps = float(vs.average_rate) if vs.average_rate else (
            float(vs.base_rate) if vs.base_rate else 0.0)
        src_w = int(vs.codec_context.width or 0)
        src_h = int(vs.codec_context.height or 0)

        # Seek near the start so long clips don't decode from frame 0.
        if start_time and start_time > 0:
            try:
                tb = float(vs.time_base) or (1.0 / (fps or 30.0))
                container.seek(int(start_time / tb), stream=vs)
            except Exception:
                pass

        idx = -1
        for frame in container.decode(vs):
            t = float(frame.time) if frame.time is not None else 0.0
            if t < start_time - 1e-6:
                continue
            if t >= end:
                break
            idx += 1
            if idx % every != 0:
                continue
            frames.append(frame.to_ndarray(format="rgb24"))
            if cap and len(frames) >= cap:
                break

    if frames and (src_w <= 0 or src_h <= 0):
        src_h, src_w = frames[0].shape[:2]
    return frames, fps, (src_w, src_h)


def _silent_audio():
    return {"waveform": torch.zeros(1, 2, 1, dtype=torch.float32), "sample_rate": 44100}


def _load_trimmed_audio(path, start_time, end_time):
    """Decode the video's audio track and trim it to the same [start, end) range.
    Returns a ComfyUI AUDIO dict, or silence if the file has no audio."""
    try:
        from .audio_trim import _load_audio
        waveform, sr = _load_audio(path)  # [channels, samples]
    except Exception:
        return _silent_audio()

    total = waveform.shape[-1]
    start_sample = min(max(0, int(round(start_time * sr))), total)
    if end_time and end_time > 0:
        end_sample = min(max(0, int(round(end_time * sr))), total)
    else:
        end_sample = total
    if end_sample <= start_sample:
        start_sample, end_sample = 0, total

    trimmed = waveform[..., start_sample:end_sample].contiguous()
    if trimmed.numel() == 0:
        return _silent_audio()
    return {"waveform": trimmed.unsqueeze(0), "sample_rate": sr}


def _make_video(images, audio, fps):
    """Wrap frames + audio into a ComfyUI VIDEO object so it can feed nodes that
    require VIDEO input directly (no manual images->video step)."""
    from fractions import Fraction
    fr = Fraction(fps if fps and fps > 0 else 30.0).limit_denominator(1000)
    try:
        from comfy_api.latest import InputImpl, Types
        return InputImpl.VideoFromComponents(
            Types.VideoComponents(images=images, audio=audio, frame_rate=fr))
    except Exception:
        # Older ComfyUI layout.
        from comfy_api.input_impl import VideoFromComponents
        from comfy_api.util import VideoComponents
        return VideoFromComponents(
            VideoComponents(images=images, audio=audio, frame_rate=fr))


def _frames_to_tensor(frames, out_w, out_h):
    from PIL import Image

    processed = []
    for arr in frames:
        if arr.shape[1] != out_w or arr.shape[0] != out_h:
            arr = np.asarray(Image.fromarray(arr).resize((out_w, out_h), Image.LANCZOS))
        processed.append(arr)
    batch = np.stack(processed).astype(np.float32) / 255.0  # [N, H, W, 3]
    return torch.from_numpy(batch)


class LoadTrimVideo:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                # Plain combo of files in the input folder. Uploading + the
                # timeline/scrub UI are handled by web/video_loader.js.
                "video": (_video_files(), {
                    "tooltip": "Pick a video from ComfyUI's input folder, or use the "
                               "Upload button on the preview.",
                }),
                "start_time": ("FLOAT", {
                    "default": 0.0, "min": 0.0, "max": 86400.0, "step": 0.001,
                    "tooltip": "Trim start in seconds. Drag the left bracket on the timeline.",
                }),
                "end_time": ("FLOAT", {
                    "default": 0.0, "min": 0.0, "max": 86400.0, "step": 0.001,
                    "tooltip": "Trim end in seconds. 0 (or past the clip length) means play to "
                               "the end. Drag the right bracket on the timeline.",
                }),
                "longest_side": ("INT", {
                    "default": 1280, "min": 0, "max": 8192, "step": 2,
                    "tooltip": "Target size of the LONGER edge. The other edge is computed from "
                               "the video's own aspect ratio (16:9 @ 1280 -> 720, 1:1 @ 720 -> "
                               "720). Enter 0 to keep the original size.",
                }),
                "select_every_nth": ("INT", {
                    "default": 1, "min": 1, "max": 1000, "step": 1,
                    "tooltip": "Keep only every Nth frame within the trim (1 = every frame).",
                }),
                "frame_load_cap": ("INT", {
                    "default": 0, "min": 0, "max": 100000, "step": 1,
                    "tooltip": "Maximum number of frames to output (0 = no limit). Guards against "
                               "loading a huge clip at full frame rate.",
                }),
                "extract_audio": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "Also output the video's audio track, trimmed to the same range. "
                               "Turn off to skip audio decoding (silence is returned).",
                }),
            }
        }

    RETURN_TYPES = ("IMAGE", "VIDEO", "AUDIO", "INT", "FLOAT", "INT", "INT")
    RETURN_NAMES = ("images", "video", "audio", "frame_count", "fps", "width", "height")
    FUNCTION = "load_and_trim"
    CATEGORY = "enigmatic"

    def load_and_trim(self, video, start_time, end_time, longest_side,
                      select_every_nth, frame_load_cap, extract_audio=True):
        path = folder_paths.get_annotated_filepath(video)
        frames, fps, (src_w, src_h) = _decode_frames(
            path, start_time, end_time, select_every_nth, frame_load_cap)
        if not frames:
            raise ValueError(
                "No frames decoded in the selected range — check the trim start/end.")

        out_w, out_h = _target_size(src_w, src_h, longest_side)
        images = _frames_to_tensor(frames, out_w, out_h)
        audio = _load_trimmed_audio(path, start_time, end_time) if extract_audio else _silent_audio()
        # Keeping every Nth frame slows the effective rate so real-time length is preserved.
        eff_fps = (float(fps) / max(1, int(select_every_nth))) if fps else 30.0
        video_out = _make_video(images, audio, eff_fps)
        return (images, video_out, audio, images.shape[0], round(eff_fps, 4), out_w, out_h)

    @classmethod
    def IS_CHANGED(cls, video, start_time, end_time, longest_side,
                   select_every_nth, frame_load_cap, extract_audio=True):
        m = hashlib.sha256()
        try:
            path = folder_paths.get_annotated_filepath(video)
            m.update(str(os.path.getmtime(path)).encode("utf-8"))
            m.update(str(os.path.getsize(path)).encode("utf-8"))
        except OSError:
            m.update(str(video).encode("utf-8"))
        m.update(f"{start_time}:{end_time}:{longest_side}:{select_every_nth}:"
                 f"{frame_load_cap}:{extract_audio}".encode("utf-8"))
        return m.hexdigest()

    @classmethod
    def VALIDATE_INPUTS(cls, video, start_time, end_time, longest_side,
                        select_every_nth, frame_load_cap, extract_audio=True):
        if not folder_paths.exists_annotated_filepath(video):
            return f"Invalid video file: {video}"
        return True


NODE_CLASS_MAPPINGS = {"LoadTrimVideo": LoadTrimVideo}
NODE_DISPLAY_NAME_MAPPINGS = {"LoadTrimVideo": "Load & Trim Video"}
