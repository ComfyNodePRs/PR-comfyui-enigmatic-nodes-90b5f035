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
import torchaudio

import folder_paths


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
                # audio_upload:True makes the ComfyUI frontend attach its
                # upload button to this combo, same as the native Load Audio.
                "audio": (_audio_files(), {"audio_upload": True}),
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
        waveform, sample_rate = torchaudio.load(audio_path)  # [channels, samples]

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
