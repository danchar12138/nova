"""Small, CPU-only regression checks for image evidence and time-series units."""
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from .cmd_look import UsageError, validate_annotations
from .look_image import features
from .look_report import compare
from .look_scene import flow_spectrum, temporal_changes


class LookTests(unittest.TestCase):
    def test_region_preserves_pixel_location_and_frame_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            frames = []
            for n in (41, 42, 43):
                path = Path(tmp) / f'frame-{n}.png'
                image = Image.new('RGB', (64, 64))
                if n == 42:
                    image.putpixel((17, 23), (255, 255, 255))
                image.save(path)
                frames.append((n, path))
            measured = temporal_changes(frames, [15, 21, 4, 4])
            self.assertEqual(measured['peak_at'], dict(frame=42, x=17, y=23))
            self.assertEqual(measured['pixels_over_20_per_pair'], 1)
            self.assertEqual(temporal_changes(frames, [0,0,15,15])['peak_delta'], 0)
            with self.assertRaises(ValueError):
                temporal_changes(frames, [0,0,65,1])

    def test_constant_and_clipped(self):
        m = features(np.zeros((96, 128, 3), dtype=np.float32))
        self.assertIsNone(m["spectrum"]["slope"])
        self.assertEqual(m["repeat_score"], 0)
        self.assertEqual(m["exposure"]["black_clip"], 1)
        self.assertEqual(m["detail"], [0, 0, 0])
        self.assertIsNone(compare(m, m)["global"]["white_clip"]["ratio"])

    def test_repetition_localized(self):
        rng = np.random.default_rng(13)
        rgb = rng.random((288, 384, 3), dtype=np.float32)
        tile = rng.random((12, 16, 3), dtype=np.float32)
        rgb[192:, 256:] = np.tile(tile, (8, 8, 1))
        m = features(rgb)
        self.assertGreater(m["repeat_score"], .98)
        self.assertTrue(np.allclose(m["repetition"]["box"], [2/3, 2/3, 1, 1]))
        d = compare(m, m)
        self.assertEqual(d["global"]["repeat_score"]["ratio"], 1)
        self.assertEqual(d["palette_delta_e76_to_ref"], 0)

    def test_annotation_rejects_inverted_bbox(self):
        with self.assertRaises(UsageError):
            validate_annotations({"subject": [.3, .4, .2, .8]})

    def test_motion_frequency(self):
        rng = np.random.default_rng(8)
        bg = rng.integers(0, 256, (108, 192), dtype=np.uint8)
        patch = rng.integers(0, 256, (54, 54), dtype=np.uint8)
        with tempfile.TemporaryDirectory(prefix="nova-flow-") as directory:
            files = []
            for frame in range(49):
                im = bg.copy()
                dx = round(3 * np.sin(2 * np.pi * 2 * frame / 24))
                im[27:81, 69+dx:123+dx] = patch
                p = Path(directory) / f"frame-{frame:04d}.png"
                Image.fromarray(im).save(p)
                files.append(p)
            result = flow_spectrum(files, 24)
        self.assertIsNotNone(result)
        mid = next(b["fraction"] for b in result["bands"] if b["hz"] == [1, 4])
        self.assertGreater(mid, .6)
        self.assertAlmostEqual(result["bin_width_hz"], .5)


if __name__ == "__main__":
    unittest.main()
