"""Track an outline using local regions of the original input frames."""
import math

import cv2
import numpy as np


def _project(points, matrix):
    weights = points @ matrix[2, :2] + matrix[2, 2]
    if not np.isfinite(weights).all() or weights.min() <= 0 or weights.min() < weights.max() * .15:
        return None
    projected = (points @ matrix[:2, :2].T + matrix[:2, 2]) / weights[:, None]
    return projected if np.isfinite(projected).all() else None


def _match_patch(image, patch, mask):
    scores = cv2.matchTemplate(image, patch, cv2.TM_CCOEFF_NORMED, mask=mask)
    scores[~np.isfinite(scores)] = -1
    _, best, _, (x, y) = cv2.minMaxLoc(scores)
    if best < .8:
        return None
    # Ignore nearby samples of the same peak when checking for repeated patterns.
    radius = max(3, min(patch.shape) // 5)
    scores[max(0, y - radius):y + radius + 1, max(0, x - radius):x + radius + 1] = -1
    if best - scores.max() < .07:
        return None
    return np.array([x, y])


def _patch_translation(previous, current, outline):
    low = np.maximum(0, np.floor(outline.min(axis=0))).astype(int)
    high = np.minimum(previous.shape[::-1], np.ceil(outline.max(axis=0))).astype(int)
    width, height = high - low
    if min(width, height) < 5 or (width, height) == previous.shape[::-1]:
        return None
    x, y = low
    patch = previous[y:y + height, x:x + width]
    mask = np.zeros_like(patch)
    cv2.fillPoly(mask, [np.rint(outline - low).astype(np.int32)], 255)
    inside = patch[mask != 0]
    if inside.size < 25 or inside.std() < 5:
        return None
    target = _match_patch(current, patch, mask)
    if target is None:
        return None
    tx, ty = target
    matched = current[ty:ty + height, tx:tx + width]
    origin = _match_patch(previous, matched, mask)
    if origin is None or np.linalg.norm(origin - low) > 2:
        return None
    matrix = np.eye(3)
    matrix[:2, 2] = target - low
    return matrix


def _pin_motion(source, target, outline, last):
    """Fit from the seed frame so small per-frame scale errors don't accumulate."""
    if len(source) == 1:
        # Keep the last scale and rotation if only one pin survives.
        matrix = last.copy()
        matrix[:2] += np.outer(target[0] - _project(source, last)[0], last[2])
        return matrix, np.ones(1, bool)
    simple, _ = cv2.estimateAffinePartial2D(source, target, ransacReprojThreshold=3)
    if simple is None or not np.isfinite(simple).all():
        return None, None
    best = np.vstack((simple, [0., 0., 1.]))
    baseline = _project(outline, best)
    # Prefer the simpler model when more parameters only fit subpixel noise.
    candidates = []
    if len(source) >= 3:
        affine, _ = cv2.estimateAffine2D(source, target, ransacReprojThreshold=3)
        if affine is not None:
            candidates.append(np.vstack((affine, [0., 0., 1.])))
    if len(source) >= 4:
        planar, _ = cv2.findHomography(source, target, cv2.RANSAC, 3)
        if planar is not None:
            candidates.append(planar)
    def errors(matrix):
        mapped = _project(source, matrix)
        return np.linalg.norm(mapped - target, axis=1) if mapped is not None else None
    residual = errors(best)
    for candidate in candidates:
        delta = errors(candidate)
        if delta is None or np.minimum(delta, 5).mean() + .65 >= np.minimum(residual, 5).mean():
            continue
        # Reject folds and unstable extrapolation from tightly clustered pins.
        box = _project(outline, candidate)
        if (box is not None and baseline is not None and np.linalg.det(candidate) > 0
                and np.linalg.norm(box - baseline, axis=1).max() < .35 * np.linalg.norm(np.ptp(baseline, axis=0))):
            best, residual = candidate, delta
    return best, residual <= 3


def _pin_match(previous, current, center, seed, lost):
    """Follow a small cluster near a click, falling back to the original template."""
    x, y = np.rint(center).astype(int)
    if not lost:
        mask = np.zeros_like(previous)
        cv2.circle(mask, (x, y), 8, 255, -1)
        corners = cv2.goodFeaturesToTrack(previous, 10, .015, 3, mask=mask)
        if corners is not None:
            opts = dict(winSize=(15, 15), maxLevel=2)
            moved, ok, err = cv2.calcOpticalFlowPyrLK(previous, current, corners, None, **opts)
            if moved is not None and np.isfinite(moved).all():
                back, reverse, _ = cv2.calcOpticalFlowPyrLK(current, previous, moved, None, **opts)
                if back is not None:
                    valid = ((ok & reverse).ravel().astype(bool) & (err.ravel() < 24)
                             & (np.linalg.norm((back - corners)[:, 0], axis=1) < 1.2))
                    if valid.any():
                        shifts = (moved - corners)[valid, 0]
                        shift = np.median(shifts, axis=0)
                        consensus = np.linalg.norm(shifts - shift, axis=1) < 2
                        if consensus.mean() >= .6:
                            # Snap the measurement to the nearest consistent feature,
                            # keeping the user's click offset and smoothing with its neighbors.
                            distances = np.linalg.norm(corners[valid, 0][consensus] - center, axis=1)
                            shift = np.average(shifts[consensus], axis=0, weights=1 / (1 + distances))
                            return center + shift, 2 if consensus.sum() >= 3 else 1
    if seed.std() >= 5:
        match = _match_patch(current, seed, None)
        if match is not None:
            return match + (np.array(seed.shape[::-1]) - 1) / 2, 1
    return center, 0


def _track_pins(image, indices, start, end, outline, pins, progress):
    _, h, w, _ = image.shape
    size = np.array([w, h])
    scale = np.diag([w, h, 1.])
    source = np.asarray(pins, dtype=float) * size
    positions = source.copy()
    def crop(frame, origin, extent):
        x, y = origin
        right, bottom = extent
        rgb = image[indices[frame], y:bottom, x:right, :3].detach().cpu().numpy()
        return cv2.cvtColor(np.clip(rgb * 255, 0, 255).astype(np.uint8), cv2.COLOR_RGB2GRAY)
    seeds = []
    for p in source:
        origin = np.maximum(0, np.floor(p).astype(int) - 16)
        gray = crop(start, origin, np.minimum(size, origin + 33))
        seeds.append(cv2.getRectSubPix(gray, (17, 17), tuple(map(float, p - origin))))
    last = np.eye(3)
    quality = np.full(len(source), 2)
    result = dict(transforms=[], reliable=[], pins=[], reason="complete")
    step = 1 if end > start else -1
    for offset, frame in enumerate(range(start + step, end + step, step), 1):
        measured = positions.copy()
        for i, p in enumerate(positions):
            radius = 96 if quality[i] else 144
            center = np.rint(p).astype(int)
            origin, extent = np.maximum(0, center - radius), np.minimum(size, center + radius)
            current = crop(frame, origin, extent)
            previous = crop(frame - step, origin, extent) if quality[i] else None
            point, quality[i] = _pin_match(previous, current, p - origin, seeds[i], not quality[i])
            measured[i] = point + origin
            if not ((measured[i] >= 0) & (measured[i] < size)).all():
                quality[i] = 0
        valid = np.flatnonzero(quality)
        accepted = False
        if valid.size:
            matrix, inliers = _pin_motion(source[valid], measured[valid], outline, last)
            if matrix is not None and inliers.sum() >= max(1, math.ceil(valid.size * .6)):
                before, after = _project(outline, last), _project(outline, matrix)
                projected = _project(source, matrix)
                if after is not None and projected is not None:
                    ratio = np.linalg.norm(np.ptp(after, axis=0)) / max(1, np.linalg.norm(np.ptp(before, axis=0)))
                    if .65 < ratio < 1.55:
                        quality[valid[~inliers]] = 0
                        positions = np.where(quality[:, None] > 0, measured, np.clip(projected, 0, size - 1))
                        last, accepted = matrix, True
        if not accepted:
            quality[:] = 0
        result["pins"].append(np.column_stack((positions / size, quality)).round(7).tolist())
        result["transforms"].append(np.linalg.solve(scale, last @ scale).tolist())
        result["reliable"].append(accepted)
        if progress:
            progress(offset)
    return result


def track_outline(image, frame_indices, start, end, polygon, progress=None, pins=None, cloud=False):
    if (type(start) is not int or type(end) is not int
            or not 0 <= start < len(frame_indices) or not 0 <= end < len(frame_indices) or start == end):
        raise ValueError("请选择有效的跟踪起点和方向")
    if (not isinstance(polygon, list) or not 3 <= len(polygon) <= 4096
            or any(not isinstance(point, list) or len(point) != 2
                   or any(type(v) not in (int, float) or not -16 <= v <= 16 for v in point)
                   for point in polygon)):
        raise ValueError("遮罩轮廓无效，请重新绘制")

    _, height, width, _ = image.shape
    size = np.array([width, height])
    outline = np.asarray(polygon, dtype=np.float64) * size
    if pins is not None and pins != []:
        if (not isinstance(pins, list) or len(pins) > 32
                or any(not isinstance(p, list) or len(p) != 2
                       or any(type(v) not in (int, float) or not 0 <= v <= 1 for v in p) for p in pins)):
            raise ValueError("跟踪点无效，请重新选择画面内的点（最多 32 个）")
        return _track_pins(image, frame_indices, start, end, outline, pins, progress)
    original = outline.copy()
    normalization = np.diag([width, height, 1.])
    accumulated = np.eye(3)
    transforms = []
    reliable = []
    cloud_frames = [] if cloud else None
    cloud_start = []
    direction = 1 if end > start else -1
    options = dict(winSize=(31, 31), maxLevel=3)

    def gray(index, bounds, dimensions):
        x0, y0, x1, y1 = bounds
        pixels = image[frame_indices[index], y0:y1, x0:x1, :3].detach().cpu().numpy()
        if dimensions != (x1 - x0, y1 - y0):
            pixels = cv2.resize(pixels.astype(np.float32, copy=False), dimensions, interpolation=cv2.INTER_AREA)
        rgb = np.clip(pixels * 255, 0, 255).astype(np.uint8)
        return cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)

    def feature_transform(previous, current, outline, matches):
        mask = np.zeros_like(previous)
        cv2.fillPoly(mask, [np.rint(outline).astype(np.int32)], 255)
        if cloud:
            mask = cv2.erode(mask, np.ones((3, 3), np.uint8))
        points = cv2.goodFeaturesToTrack(previous, 250, .01, 4, mask=mask)
        if cloud and points is not None:
            matches["source"] = points.reshape(-1, 2)
        if points is None or len(points) < 4:
            return None
        moved, status, error = cv2.calcOpticalFlowPyrLK(previous, current, points, None, **options)
        if moved is None or not np.isfinite(moved).all():
            return None
        returned, reverse_status, _ = cv2.calcOpticalFlowPyrLK(current, previous, moved, None, **options)
        if returned is None:
            return None
        p, q = points.reshape(-1, 2), moved.reshape(-1, 2)
        valid = ((status.ravel() == 1) & (reverse_status.ravel() == 1)
                 & (error.ravel() < 30) & (np.linalg.norm(returned.reshape(-1, 2) - p, axis=1) < 1.5)
                 & (q >= 0).all(axis=1) & (q < current.shape[::-1]).all(axis=1))
        if valid.sum() < 4:
            return None
        p, q = p[valid], q[valid]
        if cloud:
            matches["previous"], matches["current"] = p, q
        matrix, inliers = cv2.estimateAffinePartial2D(p, q, method=cv2.RANSAC,
                                                    ransacReprojThreshold=2)
        similarity = (valid.mean() >= .4 and matrix is not None and inliers is not None and inliers.sum() >= 4
                      and inliers.mean() >= .6 and .8 < math.hypot(*matrix[:, 0]) < 1.25)
        # A partially occluded plane can still have enough well-distributed inliers.
        if len(p) >= max(8, len(valid) * .12):
            planar, support = cv2.findHomography(p, q, cv2.RANSAC, 2.0)
            if (planar is not None and support is not None and support.mean() >= .65
                    and support.sum() >= max(8, len(valid) * .12)):
                supported = support.ravel() != 0
                matches = p[supported]
                low, high = outline.min(axis=0), outline.max(axis=0)
                box = np.array([low, [high[0], low[1]], high, [low[0], high[1]]])
                warped = _project(box, planar)
                if (warped is not None
                        and cv2.contourArea(cv2.convexHull(matches)) >= .15 * np.prod(high - low)):
                    lengths = np.linalg.norm(np.roll(warped, -1, axis=0) - warped, axis=1)
                    ratios = lengths / np.maximum(np.tile(high - low, 2), 1.)
                    if (np.all((ratios > .65) & (ratios < 1.55))
                            and cv2.contourArea(warped.astype(np.float32), oriented=True) > 0):
                        if not similarity:
                            return planar
                        predicted = _project(matches, planar)
                        if predicted is not None:
                            residual = np.linalg.norm(predicted - q[supported], axis=1)
                            simpler = np.linalg.norm(matches @ matrix[:, :2].T + matrix[:, 2] - q[supported], axis=1)
                            if np.mean(simpler - residual) > .35:
                                return planar
        return np.vstack((matrix, [0., 0., 1.])) if similarity else None

    previous = start
    cached_reference = None
    reference_key = None
    for offset in range(1, abs(end - start) + 1):
        current = start + offset * direction
        low, high = outline.min(axis=0), outline.max(axis=0)
        padding = np.maximum(96, (high - low) * .5)
        origin = np.maximum(0, np.floor(low - padding)).astype(int)
        extent = np.minimum(size, np.ceil(high + padding)).astype(int)
        crop_size = extent - origin
        matrix = None
        points = []
        if min(crop_size) >= 8:
            factor = min(1, 1024 / max(crop_size))
            dimensions = tuple(np.maximum(1, np.rint(crop_size * factor)).astype(int))
            bounds = (*origin, *extent)
            scale = np.asarray(dimensions) / crop_size
            key = (previous, bounds, dimensions)
            if key != reference_key:
                cached_reference = gray(previous, bounds, dimensions)
                reference_key = key
            current_gray = gray(current, bounds, dimensions)
            local_outline = (outline - origin) * scale
            matches = {}
            matrix = feature_transform(cached_reference, current_gray, local_outline, matches)
            if cloud and offset == 1 and "source" in matches:
                cloud_start = ((matches["source"] / scale + origin) / size).round(5).tolist()
            if cloud and matrix is not None:
                predicted = _project(matches["previous"], matrix)
                if predicted is not None:
                    observed = matches["current"]
                    inliers = np.linalg.norm(predicted - observed, axis=1) <= 2
                    points = ((observed[inliers] / scale + origin) / size).round(5).tolist()
            if matrix is None:
                matrix = _patch_translation(cached_reference, current_gray, local_outline)
            if matrix is not None:
                crop = np.eye(3)
                crop[0, 0], crop[1, 1] = scale
                crop[:2, 2] = -origin * scale
                candidate = np.linalg.solve(crop, matrix @ crop) @ accumulated
                projected = _project(original, candidate)
                if projected is not None:
                    # Keep the homogeneous scale bounded over long sequences.
                    accumulated = candidate / np.max(np.abs(candidate[2]))
                    outline = projected
                    previous = current
                    cached_reference = current_gray
                    reference_key = (current, bounds, dimensions)
                else:
                    matrix = None
        reliable.append(matrix is not None)
        if cloud:
            cloud_frames.append(points if matrix is not None else [])
        # Hold the last reliable transform through gaps, then retry against that same frame.
        normalized = np.linalg.solve(normalization, accumulated @ normalization)
        transforms.append(normalized.tolist())
        if progress is not None:
            progress(offset)
    result = {"transforms": transforms, "reliable": reliable, "reason": "complete"}
    if cloud:
        result.update(cloud_start=cloud_start, cloud_frames=cloud_frames)
    return result
