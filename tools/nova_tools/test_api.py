import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from pathlib import Path
from unittest.mock import patch

from . import cmd_api
from .cmd_api import lookup, main


class ApiLookupTests(unittest.TestCase):
    def exact(self, query):
        result = lookup(query)
        self.assertEqual(result["mode"], "exact")
        self.assertTrue(result["matches"], query)
        return result["matches"]

    def test_method_lookup_returns_signature_javadoc_and_source(self):
        match, = self.exact("Physics.addCharacter")
        self.assertIn("addCharacter(options?:", match["signature"])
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
        self.assertEqual(constructor["doc"], "")

    def test_static_class_members_are_resolved_from_the_constructor_type(self):
        build, = self.exact("NavMesh.build")
        self.assertTrue(build["signature"].startswith("static build("))
        self.assertIn("walkable area", build["doc"])
        self.assertEqual(build["import"], 'import { NavMesh } from "nova"')

    def test_variable_statement_documentation_is_preserved(self):
        clock, = self.exact("time")
        self.assertIn("Updated by the engine", clock["doc"])

    def test_overloads_and_type_only_imports_are_reported(self):
        param, = self.exact("param")
        self.assertEqual(len(param["signature"].splitlines()), 4)
        self.assertIn("initial: boolean", param["signature"])
        self.assertIn("T extends number | boolean | string", param["signature"])
        point, = self.exact("Point")
        self.assertEqual(point["import"], 'import type { Point } from "nova"')
        option, = self.exact("BodyOptions.shape")
        self.assertEqual(option["import"], 'import type { BodyOptions } from "nova"')

    def test_constructor_uses_the_class_construct_signature(self):
        constructor, = self.exact("Physics.constructor")
        self.assertIn("options?: PhysicsOptions", constructor["signature"])

    def test_namespace_import_matches_the_root_public_export(self):
        read_text, = self.exact("fs.readText")
        self.assertEqual(read_text["import"], 'import { fs } from "nova"')

    def test_search_uses_documentation_and_signature(self):
        result = lookup("orbit target radians")
        self.assertEqual(result["mode"], "search")
        self.assertTrue(any(row["name"] == "OrbitControls" for row in result["matches"]))

    def test_type_alias_search_keeps_its_declared_definition(self):
        result = lookup("world metres")
        point, = [row for row in result["matches"] if row["name"] == "Point"]
        self.assertIn("export type Point =", point["signature"])
        self.assertNotIn(": any", point["signature"])

    def test_controls_show_the_actual_input_contract(self):
        result = lookup("OrbitControls.constructor")
        self.assertEqual(result["scope"], "nova-root-exports")
        self.assertNotIn("import_aliases", result)
        self.assertIn("input", result["matches"][0]["doc"])
        self.assertNotIn("domElement", result["matches"][0]["signature"])

    def test_missing_query_reports_usage(self):
        output = io.StringIO()
        with redirect_stdout(output):
            code = main(SimpleNamespace(rest=[]))
        self.assertEqual(code, 5)
        self.assertIn("usage: nova api", output.getvalue())

    def test_unknown_query_is_a_clean_no_match(self):
        self.assertEqual(lookup("qzxv_nonexistent_api_934")["matches"], [])


class ApiDeclarationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="nova-api-declarations-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        library = self.root / "lib/nova"
        library.mkdir(parents=True)
        (self.root / "lib/tsconfig.base.json").write_text(json.dumps({"compilerOptions": {
            "strict": True, "target": "ES2023", "module": "ESNext", "moduleResolution": "Bundler"
        }}), encoding="utf-8")
        (library / "index.ts").write_text("""/** Units in metres. @example const amount = 2; */
export const amount = 2;
/** @internal Hidden variable. */
export const hiddenValue = 3;
export class Sample {
    private secret = 1;
    protected reserved = 2;
    #privateField = 3;
    /** @internal Hidden method. */
    hidden(): void {}
    /** Input in metres. */
    static make(value: number): Sample { return new Sample(value); }
    constructor(value: number);
    constructor(value: string);
    constructor(value: unknown) {}
    /** Numeric overload. */
    use(value: number): number;
    /** String overload. */
    use(value: string): string;
    use(value: unknown): unknown { return value; }
}
export class Closed { private constructor() {} }
export class Implicit {}
export function choose(value: number): number;
export function choose(value: string): string;
export function choose(value: unknown): unknown { return value; }
""", encoding="utf-8")
        patcher = patch.object(cmd_api, "REPO", self.root)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_method_overloads_exclude_the_implementation_signature(self):
        result = lookup("Sample.use")
        match, = result["matches"]
        self.assertEqual(len(match["signature"].splitlines()), 2)
        self.assertNotIn("unknown", match["signature"])
        self.assertIn("Numeric overload", match["doc"])
        self.assertIn("String overload", match["doc"])

    def test_constructor_overloads_share_one_record(self):
        match, = lookup("Sample.constructor")["matches"]
        self.assertEqual(len(match["signature"].splitlines()), 2)
        self.assertNotIn("unknown", match["signature"])

    def test_function_overloads_exclude_the_implementation_signature(self):
        match, = lookup("choose")["matches"]
        self.assertEqual(len(match["signature"].splitlines()), 2)
        self.assertNotIn("unknown", match["signature"])

    def test_implementation_details_do_not_leak_through_search(self):
        result = lookup("Sample")
        match, = result["matches"]
        self.assertNotIn("{", match["signature"])
        for query in ("Sample.secret", "Sample.reserved", "Sample.#privateField", "Sample.hidden", "Closed.constructor", "hiddenValue"):
            result = lookup(query)
            self.assertNotEqual(result["mode"], "exact", query)

    def test_implicit_constructor_is_available(self):
        match, = lookup("Implicit.constructor")["matches"]
        self.assertIn("constructor()", match["signature"])

    def test_malformed_source_reports_an_error(self):
        (self.root / "lib/nova/index.ts").write_text("export class Broken {", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "malformed TypeScript"):
            lookup("Broken")

    def test_variable_doc_keeps_tags_and_source_line(self):
        match, = lookup("amount")["matches"]
        self.assertEqual(match["line"], 2)
        self.assertIn("@example", match["doc"])
        self.assertIn("metres", match["doc"])


if __name__ == "__main__":
    unittest.main()
