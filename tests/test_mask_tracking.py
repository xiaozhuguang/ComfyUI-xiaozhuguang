import runpy
import unittest
from pathlib import Path

import cv2
import numpy as np


tracking = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "_xzg_manual_mask_tracking/mask_tracking.py")
)
track_outline = tracking["track_outline"]


class Frames(np.ndarray):
    def detach(self):
        return self

    def cpu(self):
        return self

    def numpy(self):
        return np.asarray(self)


class MaskTrackingTest(unittest.TestCase):
    def setUp(self):
        self.reference = np.full((180, 320), 38, np.uint8)
        self.blank = np.full_like(self.reference, 80)
        self.target = np.full_like(self.reference, 118)
        patch = np.random.default_rng(123).integers(30, 190, (26, 32), dtype=np.uint8)
        self.reference[75:101, 70:102] = patch
        self.target[59:85, 141:173] = patch + 50
        self.outline = np.array([[70, 75], [102, 75], [102, 101], [70, 101]])

    def track(self, images, pins=None, reverse=False, cloud=False):
        size = np.array(self.reference.shape[::-1])
        rgb = np.repeat(np.stack(images)[..., None], 3, axis=-1)
        frames = (rgb.astype(np.float32) / 255).view(Frames)
        start, end = (len(images) - 1, 0) if reverse else (0, len(images) - 1)
        return track_outline(frames, list(range(len(images))), start, end,
                             (self.outline / size).tolist(), pins=pins, cloud=cloud)

    def test_cloud_samples_inside_concave_outline_and_tracks_motion(self):
        texture = np.random.default_rng(7).integers(30, 200, self.reference.shape, dtype=np.uint8)
        self.outline = np.array([[40, 35], [145, 35], [145, 70], [85, 70], [85, 130], [40, 130]])
        dx, dy = 5, 3
        moved = cv2.warpAffine(texture, np.float32([[1, 0, dx], [0, 1, dy]]), texture.shape[::-1])
        result = self.track([texture, moved], cloud=True)
        self.assertEqual(result["reliable"], [True])
        self.assertGreater(len(result["cloud_start"]), 30)
        self.assertGreater(len(result["cloud_frames"][0]), 30)
        for x, y in result["cloud_start"]:
            self.assertGreater(cv2.pointPolygonTest(self.outline.astype(np.int32), (x * 320, y * 180), False), 0)
        np.testing.assert_allclose(np.array(result["transforms"][0])[:2, 2] * [320, 180], [dx, dy], atol=.5)

    def test_pin_reacquires_outside_mask_after_gap_in_both_directions(self):
        self.outline += 50
        for reverse in (False, True):
            images = [self.reference, self.blank, self.target]
            result = self.track(images[::-1] if reverse else images, [[86/320, 88/180]], reverse)
            self.assertEqual(result["reliable"], [False, True])
            self.assertEqual(result["pins"][0][0][2], 0)
            self.assertEqual(result["pins"][1][0][2], 1)
            np.testing.assert_allclose(np.array(result["transforms"][1])[:2, 2] * [320, 180], [71, -16])

    def test_pins_follow_moving_subject_despite_static_background(self):
        background = np.random.default_rng(2).integers(0, 255, self.reference.shape, dtype=np.uint8)
        self.outline = np.array([[20, 10], [210, 10], [210, 160], [20, 160]])
        images = []
        for dx in range(0, 31, 5):
            frame = background.copy()
            frame[75:101, 70+dx:102+dx] = self.reference[75:101, 70:102]
            images.append(frame)
        pins = [[80/320, 87/180], [92/320, 87/180]]
        result = self.track(images, pins)
        self.assertTrue(all(result["reliable"]))
        actual = np.array(result["pins"][-1])[:, :2]
        np.testing.assert_allclose((actual - pins) * [320, 180], [[30, 0], [30, 0]], atol=1)

    def test_invalid_pins_and_legacy_fallback(self):
        for pins in ([[1.5, 0]], [[0, float("nan")]], [[0, 0]] * 33):
            with self.assertRaises(ValueError):
                self.track([self.reference, self.target], pins)
        self.assertNotIn("pins", self.track([self.reference, self.target], []))

    def test_pin_motion_models_and_outlier(self):
        fit, project = tracking["_pin_motion"], tracking["_project"]
        points = np.float64([[0, 0], [100, 0], [100, 100], [0, 100], [50, 50]])
        for count, warp in (
            (2, [[1, -.1, 5], [.1, 1, 8], [0, 0, 1]]),
            (3, [[1, .1, 5], [0, 1, 8], [0, 0, 1]]),
            (4, [[1, 0, 5], [0, 1, 8], [.001, -.001, 1]]),
        ):
            target = project(points, np.array(warp))
            matrix, valid = fit(points[:count], target[:count], points[:4], np.eye(3))
            self.assertTrue(valid.all())
            np.testing.assert_allclose(project(points, matrix), target, atol=.01)
        target = points + [6, -4]
        target[-1] += 50
        _, valid = fit(points, target, points[:4], np.eye(3))
        self.assertEqual(valid.tolist(), [True, True, True, True, False])

    def test_patch_recovers_after_gap_and_brightness_change(self):
        result = self.track([self.reference, self.blank, self.target])
        self.assertEqual(result["reliable"], [False, True])
        matrix = np.asarray(result["transforms"][-1])
        np.testing.assert_allclose(matrix[:2, 2] * [320, 180], [71, -16])

    def test_repeated_patch_does_not_pick_an_arbitrary_copy(self):
        ambiguous = self.target.copy()
        ambiguous[59:85, 34:66] = self.target[59:85, 141:173]
        self.assertEqual(self.track([self.reference, ambiguous])["reliable"], [False])

    def test_perspective_still_moves_all_four_corners(self):
        reference = cv2.GaussianBlur(
            np.random.default_rng(21).integers(0, 256, self.reference.shape, dtype=np.uint8),
            (5, 5), 0)
        self.outline = np.float32([[54, 30], [265, 30], [265, 150], [54, 150]])
        expected = np.float32([[57, 27], [263, 36], [253, 148], [62, 145]])
        warp = cv2.getPerspectiveTransform(self.outline, expected)
        result = self.track([reference, cv2.warpPerspective(reference, warp, (320, 180))])
        self.assertEqual(result["reliable"], [True])
        size = np.array([320, 180])
        projected = cv2.perspectiveTransform(
            np.float32([self.outline / size]), np.asarray(result["transforms"][0]))[0] * size
        self.assertLess(np.linalg.norm(projected - expected, axis=1).max(), 1)


if __name__ == "__main__":
    unittest.main()
