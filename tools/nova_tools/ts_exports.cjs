// Compiler AST inventory. Input contains source paths, output contains declarations and their own JSDoc.
const fs = require("node:fs");
const ts = require(process.argv[2]);
const paths = JSON.parse(fs.readFileSync(0, "utf8"));
const result = {};
for (const file of paths) {
    const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    if (source.parseDiagnostics.length) throw new Error(`Cannot index malformed TypeScript ${file}`);
    const rows = [], functions = new Map();
    for (const node of source.statements) {
        if (!(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export)) continue;
        const doc = (node.jsDoc || []).map(d => d.getText(source).slice(3, -2)).join("\n");
        const add = (kind, name) => {
            if (kind === "function" && functions.has(name)) {
                const old = rows[functions.get(name)];
                if (!old.doc && doc) old.doc = doc;
                return;
            }
            if (kind === "function") functions.set(name, rows.length);
            rows.push({kind, name, doc});
        };
        if (ts.isVariableStatement(node)) {
            const kind = node.declarationList.flags & ts.NodeFlags.Const ? "const" : "variable";
            const binding = name => {
                if (ts.isIdentifier(name)) add(kind, name.text);
                else for (const part of name.elements) if (ts.isBindingElement(part)) binding(part.name);
            };
            for (const d of node.declarationList.declarations) binding(d.name);
        } else if (node.name) {
            const kinds = [[ts.isFunctionDeclaration, "function"], [ts.isClassDeclaration, "class"],
                [ts.isInterfaceDeclaration, "interface"], [ts.isTypeAliasDeclaration, "type"],
                [ts.isEnumDeclaration, "enum"], [ts.isModuleDeclaration, "namespace"]];
            const match = kinds.find(([test]) => test(node));
            if (match) add(match[1], node.name.text);
        }
    }
    result[file] = rows;
}
process.stdout.write(JSON.stringify(result));
