import unittest

from .cmd_api import lookup


class ApiLookupTests(unittest.TestCase):
    def exact(self, query):
        result = lookup(query)
        self.assertEqual(result["mode"], "exact")
        self.assertTrue(result["matches"], query)
        return result["matches"]

    def test_method_lookup_returns_signature_javadoc_and_source(self):
        match, = self.exact("Physics.addCharacter")
        self.assertIn("addCharacter(options:", match["signature"])
        self.assertIn("world metres", match["doc"])
        self.assertEqual(match["source"], "lib/nova/physics.ts")
        self.assertGreater(match["line"], 0)
        self.assertEqual(match["import"], 'import { Physics } from "nova"')

    def test_object_api_members_are_queryable(self):
        match, = self.exact("input.isDown")
        self.assertIn("key: string", match["signature"])
        self.assertIn("either side", match["doc"])
        self.assertEqual(match["import"], 'import { input } from "nova"')
        nested, = self.exact("input.actions.bind")
        self.assertEqual(nested["import"], 'import { input } from "nova"')

    def test_class_query_is_compact_and_constructor_is_available(self):
        match, = self.exact("Camera")
        self.assertTrue(match["signature"].startswith("export class Camera"))
        self.assertNotIn("{", match["signature"])
        constructor, = self.exact("Physics.constructor")
        self.assertIn("PhysicsOptions", constructor["signature"])

    def test_search_uses_documentation_and_signature(self):
        result = lookup("orbit target radians")
        self.assertEqual(result["mode"], "search")
        self.assertTrue(any(row["name"] == "OrbitControls" for row in result["matches"]))

    def test_type_alias_search_keeps_its_declared_definition(self):
        result = lookup("world metres")
        point, = [row for row in result["matches"] if row["name"] == "Point"]
        self.assertIn("export type Point =", point["signature"])
        self.assertNotIn(": any", point["signature"])

    def test_unknown_query_is_a_clean_no_match(self):
        self.assertEqual(lookup("qzxv_nonexistent_api_934")["matches"], [])


if __name__ == "__main__":
    unittest.main()
