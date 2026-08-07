import copy
import numpy as np

ANKLE_R = 10
ANKLE_L = 13
TOE_L = 18
TOE_R = 19


def _kp_triplet(kp):
    if kp is None:
        return None
    try:
        return float(kp[0]), float(kp[1]), float(kp[2])
    except (TypeError, IndexError, ValueError):
        return None


def _feet_norm(orig_meta_dict, indices, confidence_threshold, mode):
    kps = orig_meta_dict.get("keypoints_body", [])
    values = []
    for idx in indices:
        if idx >= len(kps):
            continue
        entry = _kp_triplet(kps[idx])
        if entry is None:
            continue
        x, y, score = entry
        if score < confidence_threshold:
            continue
        values.append((x, y))
    if not values:
        return None
    if mode == "max_y":
        return max(v[1] for v in values)
    return sum(v[0] for v in values) / len(values)


class PoseAnchorAndFit:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "pose_data": ("POSEDATA",),
                "canvas_margin": ("INT", {
                    "default": 20, "min": 0, "max": 500, "step": 1,
                    "tooltip": "Pixels of margin between the skeleton bounding box and the canvas edge.",
                }),
                "max_scale": ("FLOAT", {
                    "default": 1.0, "min": 0.1, "max": 3.0, "step": 0.05,
                    "tooltip": "Upper limit on the scale factor. 1.0 = shrink-only (never enlarge). Raise to allow enlargement.",
                }),
                "anchor_x": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "Anchor feet X to the source performer's feet X, per frame.",
                }),
                "anchor_y": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "Anchor feet Y to the source performer's feet Y, per frame.",
                }),
                "confidence_threshold": ("FLOAT", {
                    "default": 0.3, "min": 0.0, "max": 1.0, "step": 0.05,
                    "tooltip": "Keypoints below this confidence are ignored when computing bboxes and anchors.",
                }),
                "fallback_to_first_valid_frame": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "If a frame's source feet aren't detected, reuse the first valid frame's anchor position.",
                }),
            }
        }

    RETURN_TYPES = ("POSEDATA",)
    RETURN_NAMES = ("pose_data",)
    FUNCTION = "process"
    CATEGORY = "enigmatic"
    DESCRIPTION = "Post-processes retargeted pose data to fit inside the canvas and anchor the feet to the source performer's foot position. Insert between PoseAndFaceDetection and DrawViTPose."

    def process(
        self,
        pose_data,
        canvas_margin,
        max_scale,
        anchor_x,
        anchor_y,
        confidence_threshold,
        fallback_to_first_valid_frame,
    ):
        ret_metas = pose_data.get("pose_metas")
        orig_metas = pose_data.get("pose_metas_original")

        if ret_metas is None:
            print("[PoseAnchorAndFit] pose_data has no pose_metas; passing through.")
            return (pose_data,)
        if orig_metas is None:
            print("[PoseAnchorAndFit] pose_data has no pose_metas_original (retarget_image probably not wired); passing through.")
            return (pose_data,)
        if len(ret_metas) != len(orig_metas):
            print(f"[PoseAnchorAndFit] Length mismatch (retargeted={len(ret_metas)}, original={len(orig_metas)}); passing through.")
            return (pose_data,)

        fallback_x_norm = None
        fallback_y_norm = None
        if fallback_to_first_valid_frame:
            for m in orig_metas:
                if fallback_y_norm is None:
                    fallback_y_norm = _feet_norm(m, (ANKLE_R, ANKLE_L, TOE_L, TOE_R), confidence_threshold, "max_y")
                if fallback_x_norm is None:
                    fallback_x_norm = _feet_norm(m, (ANKLE_R, ANKLE_L), confidence_threshold, "mean_x")
                if fallback_x_norm is not None and fallback_y_norm is not None:
                    break

        new_metas = [
            self._process_frame(
                ret_meta, orig_meta,
                canvas_margin, max_scale,
                anchor_x, anchor_y, confidence_threshold,
                fallback_x_norm, fallback_y_norm,
            )
            for ret_meta, orig_meta in zip(ret_metas, orig_metas)
        ]

        new_pose_data = dict(pose_data)
        new_pose_data["pose_metas"] = new_metas
        return (new_pose_data,)

    @staticmethod
    def _process_frame(
        ret_meta, orig_meta,
        canvas_margin, max_scale,
        anchor_x, anchor_y, confidence_threshold,
        fallback_x_norm, fallback_y_norm,
    ):
        new_meta = copy.deepcopy(ret_meta)
        W = new_meta.width
        H = new_meta.height

        kps = new_meta.kps_body
        kps_p = new_meta.kps_body_p
        if kps is None or kps_p is None:
            return new_meta

        valid_mask = np.asarray(kps_p) > confidence_threshold
        if not valid_mask.any():
            return new_meta

        valid_kps = np.asarray(kps)[valid_mask]
        min_x, min_y = float(valid_kps[:, 0].min()), float(valid_kps[:, 1].min())
        max_x, max_y = float(valid_kps[:, 0].max()), float(valid_kps[:, 1].max())
        skel_w = max_x - min_x
        skel_h = max_y - min_y

        target_w = max(1, W - 2 * canvas_margin)
        target_h = max(1, H - 2 * canvas_margin)

        scale = float(max_scale)
        if skel_w > 0:
            scale = min(scale, target_w / skel_w)
        if skel_h > 0:
            scale = min(scale, target_h / skel_h)

        foot_indices = [
            i for i in (ANKLE_R, ANKLE_L, TOE_L, TOE_R)
            if i < len(kps_p) and kps_p[i] > confidence_threshold
        ]
        if foot_indices:
            foot_kps = np.asarray(kps)[foot_indices]
            pivot_x = float(foot_kps[:, 0].mean())
            pivot_y = float(foot_kps[:, 1].max())
        else:
            pivot_x = (min_x + max_x) / 2
            pivot_y = max_y

        src_feet_y_norm = _feet_norm(orig_meta, (ANKLE_R, ANKLE_L, TOE_L, TOE_R), confidence_threshold, "max_y")
        src_feet_x_norm = _feet_norm(orig_meta, (ANKLE_R, ANKLE_L), confidence_threshold, "mean_x")
        if src_feet_y_norm is None:
            src_feet_y_norm = fallback_y_norm
        if src_feet_x_norm is None:
            src_feet_x_norm = fallback_x_norm

        dx = 0.0
        dy = 0.0
        if anchor_x and src_feet_x_norm is not None:
            dx = src_feet_x_norm * W - pivot_x
        if anchor_y and src_feet_y_norm is not None:
            dy = src_feet_y_norm * H - pivot_y

        def transform(k):
            if k is None:
                return k
            k2 = np.asarray(k, dtype=np.float64).copy()
            k2[:, 0] = (k2[:, 0] - pivot_x) * scale + pivot_x + dx
            k2[:, 1] = (k2[:, 1] - pivot_y) * scale + pivot_y + dy
            return k2

        new_meta.kps_body = transform(new_meta.kps_body)
        new_meta.kps_lhand = transform(new_meta.kps_lhand)
        new_meta.kps_rhand = transform(new_meta.kps_rhand)
        new_meta.kps_face = transform(new_meta.kps_face)

        return new_meta


NODE_CLASS_MAPPINGS = {
    "PoseAnchorAndFit": PoseAnchorAndFit,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "PoseAnchorAndFit": "Pose Anchor & Fit (Enigmatic)",
}
