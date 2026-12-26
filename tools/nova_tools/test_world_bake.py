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

    def test_bake_has_no_authored_biome_or_implicit_placement(self):
        height = np.arange(25).reshape(5, 5)
        road = np.eye(5)
        maps = bake(height, 2, steps=0, road=road)
        self.assertEqual(tuple(maps), ("height", "slope", "aspect", "curvature", "area", "water_depth",
                                       "road", "building", "sediment", "flow_x", "flow_z"))
        np.testing.assert_array_equal(maps["height"], height)
        np.testing.assert_array_equal(maps["road"], road)
        self.assertFalse(maps["building"].any())
        with self.assertRaises(ValueError):
            bake(height, 2, building=np.ones((3, 3)))
