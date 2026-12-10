import unittest

import numpy as np

from .world_bake import bake, route, thermal


class WorldBakeTests(unittest.TestCase):
    def test_depression_spill_and_conservation(self):
        height = np.array([[5, 5, 5, 5, 5], [5, 4, 4, 4, 5], [5, 4, 0, 3, 2],
                           [5, 4, 4, 4, 5], [5, 5, 5, 5, 5]], dtype=float)
        filled, receiver, area = route(height)
        self.assertEqual(filled[2, 2], 3)
        self.assertEqual(area.ravel()[receiver < 0].sum(), height.size)
        for a in range(height.size):
            for _ in range(height.size):
                b = receiver[a]
                if b < 0:
                    break
                self.assertLessEqual(filled.ravel()[b], filled.ravel()[a])
                a = b
            else:
                self.fail("drainage has a cycle")
        self.assertAlmostEqual(float(thermal(height, 1, .67).sum()), 0)

    def test_ecology_uses_real_masks_and_treeline(self):
        z, x = np.mgrid[0:41, 0:41]
        height = 2400 + x*7 + z*.8
        road = np.zeros_like(height, dtype=float)
        road[:, 4] = 1
        maps = bake(height, 10, steps=0, road=road, treeline=2550)
        self.assertGreater(maps["canopy"].sum(), 0)
        self.assertEqual(maps["canopy"][height > 2600].max(), 0)
        self.assertEqual(maps["canopy"][:, 4].max(), 0)
        self.assertEqual(maps["herbs"][:, 4].max(), 0)
