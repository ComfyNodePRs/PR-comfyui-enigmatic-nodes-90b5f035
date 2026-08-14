print("[comfyui-enigmatic-nodes] Loading...")

WEB_DIRECTORY = "web"

from .nodes.mask_remove_small_regions import (
    NODE_CLASS_MAPPINGS as _MASK_CLASSES,
    NODE_DISPLAY_NAME_MAPPINGS as _MASK_NAMES,
)
from .nodes.video_resolution_picker import (
    NODE_CLASS_MAPPINGS as _RES_CLASSES,
    NODE_DISPLAY_NAME_MAPPINGS as _RES_NAMES,
)
from .nodes.mask_hold_until_stable import (
    NODE_CLASS_MAPPINGS as _HOLD_CLASSES,
    NODE_DISPLAY_NAME_MAPPINGS as _HOLD_NAMES,
)
from .nodes.match_image_batch_size import (
    NODE_CLASS_MAPPINGS as _MATCH_CLASSES,
    NODE_DISPLAY_NAME_MAPPINGS as _MATCH_NAMES,
)
from .nodes.pose_anchor_and_fit import (
    NODE_CLASS_MAPPINGS as _ANCHOR_CLASSES,
    NODE_DISPLAY_NAME_MAPPINGS as _ANCHOR_NAMES,
)
from .nodes.audio_trim import (
    NODE_CLASS_MAPPINGS as _AUDIO_CLASSES,
    NODE_DISPLAY_NAME_MAPPINGS as _AUDIO_NAMES,
)
from .nodes.video_loader import (
    NODE_CLASS_MAPPINGS as _VIDEO_CLASSES,
    NODE_DISPLAY_NAME_MAPPINGS as _VIDEO_NAMES,
)

NODE_CLASS_MAPPINGS = {**_MASK_CLASSES, **_RES_CLASSES, **_HOLD_CLASSES, **_MATCH_CLASSES, **_ANCHOR_CLASSES, **_AUDIO_CLASSES, **_VIDEO_CLASSES}
NODE_DISPLAY_NAME_MAPPINGS = {**_MASK_NAMES, **_RES_NAMES, **_HOLD_NAMES, **_MATCH_NAMES, **_ANCHOR_NAMES, **_AUDIO_NAMES, **_VIDEO_NAMES}

print(f"[comfyui-enigmatic-nodes] Registered: {list(NODE_CLASS_MAPPINGS.keys())}")
