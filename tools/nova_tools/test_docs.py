import tempfile
import unittest
from pathlib import Path

from .ts_exports import exported_declarations


class ExportDocumentationTests(unittest.TestCase):
    def exports(self, source):
        with tempfile.TemporaryDirectory(prefix="nova-docs-") as directory:
            path = Path(directory) / "api.ts"
            path.write_text(source, encoding="utf-8")
            return [(r["kind"], r["name"], r["doc"].strip()) for r in exported_declarations([path])[path.resolve()]]

    def test_function_overloads_share_one_documented_entry(self):
        source = """/** Registers a value. */
export function value(initial: number): number;
/** Boolean overload. */
export function value(initial: boolean): boolean;
export function value(initial: unknown): unknown { return initial; }
"""
        self.assertEqual(self.exports(source), [("function", "value", "Registers a value.")])

    def test_later_documentation_fills_an_undocumented_overload(self):
        source = """export declare function value(initial: number): number;
/** Registers a value. */
export declare function value(initial: string): string;
"""
        self.assertEqual(self.exports(source), [("function", "value", "Registers a value.")])

    def test_other_declaration_kinds_are_preserved(self):
        source = """export class Same {}
export interface Same {}
export function Same(): void;
export function Same(): void {}
"""
        self.assertEqual([(kind, name) for kind, name, _ in self.exports(source)], [("class", "Same"), ("interface", "Same"), ("function", "Same")])

    def test_grouping_preserves_source_order_and_distinct_functions(self):
        source = """export function first(): void;
export const middle = 1;
export function second(): void {}
export function first(): void {}
"""
        self.assertEqual([(kind, name) for kind, name, _ in self.exports(source)], [("function", "first"), ("const", "middle"), ("function", "second")])

    def test_all_variables_and_binding_names_are_indexed(self):
        rows = self.exports("/** Units in metres. */ export const first = 1, second = 2; export const { x, y: z } = value;")
        self.assertEqual([r[1] for r in rows], ["first", "second", "x", "z"])
        self.assertEqual([r[2] for r in rows[:2]], ["Units in metres."] * 2)

    def test_plain_comment_does_not_inherit_an_earlier_jsdoc(self):
        rows = self.exports("/** Documented. */ export const first = 1;\n/* ordinary */ export const next = 2;")
        self.assertEqual(rows[-1], ("const", "next", ""))

    def test_export_words_in_strings_and_comments_are_not_declarations(self):
        rows = self.exports('const text = "export const Fake = 1"; /* export class Other {} */')
        self.assertEqual(rows, [])
