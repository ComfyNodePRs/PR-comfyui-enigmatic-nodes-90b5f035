"""
Load & Trim Audio — loads an audio file from the ComfyUI input folder (with an
upload button), lets you scrub a start/end region on an interactive waveform
drawn right on the node, and outputs the trimmed AUDIO plus its duration.

The waveform + draggable trim handles live in web/audio_trim.js. This backend
just does the actual sample-accurate trim so results are deterministic.
"""

from __future__ import annotations

import hashlib
import os

import torch

import folder_paths


def _load_audio(path):
    """Decode an audio/video file to (waveform[channels, samples], sample_rate).

    Prefers ComfyUI core's PyAV-based loader. torchaudio.load is deliberately
    avoided: on torchaudio 2.9+ it routes through the optional `torchcodec`
    backend, which isn't installed in many portable builds and raises ImportError.
    """
    try:
        from comfy_extras.nodes_audio import load as _core_load
        return _core_load(path)
    except Exception:
        pass

    # Fallback: decode with PyAV directly (same approach core uses).
    import av
    with av.open(path) as af:
        if not af.streams.audio:
            raise ValueError("No audio stream found in the file.")
        stream = af.streams.audio[0]
        sr = stream.codec_context.sample_rate
        n_channels = stream.channels
        frames = []
        for frame in af.decode(streams=stream.index):
            buf = torch.from_numpy(frame.to_ndarray())
            if buf.shape[0] != n_channels:
                buf = buf.view(-1, n_channels).t()
            frames.append(buf)
        if not frames:
            raise ValueError("No audio frames decoded.")
        wav = torch.cat(frames, dim=1)
        if not wav.is_floating_point():
            wav = wav.to(torch.float32) / float(torch.iinfo(wav.dtype).max)
        return wav, sr


def _audio_files():
    input_dir = folder_paths.get_input_directory()
    try:
        names = os.listdir(input_dir)
    except FileNotFoundError:
        return []
    # Reuse ComfyUI's content-type filter when available; fall back to extensions.
    filt = getattr(folder_paths, "filter_files_content_types", None)
    if callable(filt):
        return sorted(filt(names, ["audio", "video"]))
    exts = (".wav", ".mp3", ".flac", ".ogg", ".m4a", ".aac", ".opus")
    return sorted(n for n in names if n.lower().endswith(exts))


class LoadTrimAudio:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                # Plain combo of files in the input folder. Uploading is handled
                # by our own button in web/audio_trim.js — the native audio_upload
                # widget crashes on custom node names (it expects a whitelisted
                # companion preview widget that only core audio nodes get).
                "audio": (_audio_files(), {
                    "tooltip": "Pick an audio/video file from ComfyUI's input folder, "
                               "or use the Upload button on the waveform.",
                }),
                "start_time": ("FLOAT", {
                    "default": 0.0, "min": 0.0, "max": 86400.0, "step": 0.001,
                    "tooltip": "Trim start in seconds. Drag the left handle on the waveform to set this.",
                }),
                "end_time": ("FLOAT", {
                    "default": 0.0, "min": 0.0, "max": 86400.0, "step": 0.001,
                    "tooltip": "Trim end in seconds. 0 (or past the clip length) means play to the end. "
                               "Drag the right handle on the waveform to set this.",
                }),
            }
        }

    RETURN_TYPES = ("AUDIO", "FLOAT")
    RETURN_NAMES = ("audio", "duration")
    FUNCTION = "load_and_trim"
    CATEGORY = "enigmatic"

    def load_and_trim(self, audio, start_time, end_time):
        audio_path = folder_paths.get_annotated_filepath(audio)
        waveform, sample_rate = _load_audio(audio_path)  # [channels, samples]

        total_samples = waveform.shape[-1]

        start_sample = max(0, int(round(start_time * sample_rate)))
        start_sample = min(start_sample, total_samples)

        if end_time <= 0.0:
            end_sample = total_samples
        else:
            end_sample = int(round(end_time * sample_rate))
        end_sample = min(max(end_sample, 0), total_samples)

        # Guard against an inverted or empty region — fall back to full clip.
        if end_sample <= start_sample:
            start_sample, end_sample = 0, total_samples

        trimmed = waveform[..., start_sample:end_sample].contiguous()
        duration = (end_sample - start_sample) / float(sample_rate)

        # ComfyUI AUDIO is a batched tensor: [batch, channels, samples].
        out = {"waveform": trimmed.unsqueeze(0), "sample_rate": sample_rate}
        return (out, round(duration, 6))

    @classmethod
    def IS_CHANGED(cls, audio, start_time, end_time):
        m = hashlib.sha256()
        try:
            path = folder_paths.get_annotated_filepath(audio)
            with open(path, "rb") as f:
                m.update(f.read())
        except OSError:
            m.update(str(audio).encode("utf-8"))
        m.update(f"{start_time}:{end_time}".encode("utf-8"))
        return m.hexdigest()

    @classmethod
    def VALIDATE_INPUTS(cls, audio, start_time, end_time):
        if not folder_paths.exists_annotated_filepath(audio):
            return f"Invalid audio file: {audio}"
        return True


NODE_CLASS_MAPPINGS = {"LoadTrimAudio": LoadTrimAudio}
NODE_DISPLAY_NAME_MAPPINGS = {"LoadTrimAudio": "Load & Trim Audio"}
