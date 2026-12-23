// Find strong source-encoding damage candidates in project-authored text, with parser-backed locations.
const fs = require("node:fs");
const path = require("node:path");
const ts = require(process.argv[2]);
const project = path.resolve(process.argv[3]);
const config = path.join(project, "tsconfig.json");
const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} };
const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, host);
if (!parsed) throw new Error(`cannot parse ${config}`);
const findings = [];
function scanText(file, start, text) {
    const match = /\?{4,}|\uFFFD/u.exec(text);
    if (!match) return;
    const at = start + match.index;
    const lc = file.getLineAndCharacterOfPosition(at);
    findings.push({ file: path.resolve(file.fileName), line: lc.line + 1, column: lc.character + 1,
        severity: "warning", code: "NOVA-TEXT-ENCODING", message: "possible damaged text: four or more literal '?' characters or U+FFFD; verify this text (warning only, may be intentional)" });
}
for (const name of parsed.fileNames) {
    if (!/\.(?:[cm]?tsx?)$/i.test(name) || name.includes(`${path.sep}node_modules${path.sep}`)) continue;
    const file = ts.createSourceFile(name, ts.sys.readFile(name) || "", parsed.options.target || ts.ScriptTarget.Latest, true);
    function visit(node) {
        if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) scanText(file, node.getStart(file) + 1, node.text);
        ts.forEachChild(node, visit);
    }
    visit(file);
}
const jsonPath = path.join(project, "nova.json");
if (ts.sys.fileExists(jsonPath)) {
    const source = ts.createSourceFile(jsonPath, ts.sys.readFile(jsonPath) || "", ts.ScriptTarget.JSON, true);
    function visitJson(node) {
        if (ts.isStringLiteral(node)) scanText(source, node.getStart(source) + 1, node.text);
        ts.forEachChild(node, visitJson);
    }
    visitJson(source);
}
process.stdout.write(JSON.stringify(findings));
