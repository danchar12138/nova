import tempfile
import unittest
from pathlib import Path

from .cmd_docs import module_exports


class ExportDocumentationTests(unittest.TestCase):
    def exports(self, source):
        with tempfile.TemporaryDirectory(prefix="nova-docs-") as directory:
            path = Path(directory) / "api.ts"
            path.write_text(source, encoding="utf-8")
            return module_exports(path)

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
