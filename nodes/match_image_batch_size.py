import torch


class MatchImageBatchSize:
    """
    Pad or trim an image batch so its frame count matches a reference batch
    or an explicit target.

    Solves the Wan-stitch mismatch: Wan's VAE requires frame counts in the
    4n+1 pattern (1, 5, 9, ... 221, 225), so generated output often has a
    different count from the source BG. Drop this node between WanVideoDecode
    and InpaintStitchImproved, with the BG image wired into `reference`, and
    counts always match before the stitch.
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE", {
                    "tooltip": "Batch to resize (e.g. Wan generated frames).",
                }),
            },
            "optional": {
                "reference": ("IMAGE", {
                    "tooltip": "Reference batch — its frame count is the target. "
                               "Takes precedence over target_count when connected.",
                }),
                "target_count": ("INT", {
                    "default": 0, "min": 0, "max": 100000, "step": 1,
                    "tooltip": "Explicit target frame count. "
                               "Ignored when reference is connected. "
                               "0 = pass through unchanged.",
                }),
                "pad_mode": (["last_frame", "first_frame", "black"], {
                    "default": "last_frame",
                    "tooltip": "How to fill new frames when padding up: "
                               "repeat last/first frame, or fill with black.",
                }),
            },
        }

    RETURN_TYPES = ("IMAGE", "INT")
    RETURN_NAMES = ("images", "count")
    FUNCTION = "match"
    CATEGORY = "enigmatic"

    def match(self, images, reference=None, target_count=0, pad_mode="last_frame"):
        if reference is not None:
            target = int(reference.shape[0])
        else:
            target = int(target_count)

        current = int(images.shape[0])

        if target <= 0 or current == target:
            return (images, current)

        if current > target:
            print(f"[MatchImageBatchSize] Trimming {current} -> {target}")
            return (images[:target], target)

        pad_count = target - current
        print(f"[MatchImageBatchSize] Padding {current} -> {target} (+{pad_count} via {pad_mode})")

        if pad_mode == "last_frame":
            pad = images[-1:].repeat(pad_count, 1, 1, 1)
        elif pad_mode == "first_frame":
            pad = images[:1].repeat(pad_count, 1, 1, 1)
        else:  # black
            pad = torch.zeros(pad_count, *images.shape[1:], dtype=images.dtype, device=images.device)

        return (torch.cat([images, pad], dim=0), target)


NODE_CLASS_MAPPINGS = {"MatchImageBatchSize": MatchImageBatchSize}
NODE_DISPLAY_NAME_MAPPINGS = {"MatchImageBatchSize": "Match Image Batch Size"}
