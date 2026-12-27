// One checked program for diagnostics, source locations and project text inspection.
const path = require("node:path");
const ts = require(process.argv[2]);
const config = path.resolve(process.argv[3]);
const root = path.resolve(process.argv[4]);
const project = path.dirname(config);
const inspect = process.argv[5] === "project";
const entry = process.argv[6];
const posix = name => path.resolve(name).split(path.sep).join("/");
const errors = [];
const parsed = ts.getParsedCommandLineOfConfigFile(config, { noEmit: true, noCheck: false },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => errors.push(d) });
const program = parsed && ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options,
    projectReferences: parsed.projectReferences, configFileParsingDiagnostics: parsed.errors });
const checker = program?.getTypeChecker();
const shown = new Set();

function location(file, offset) {
    if (!file || offset === undefined) return { file: posix(config), line: 1, column: 1, scope: "compiler" };
    const at = file.getLineAndCharacterOfPosition(offset);
    return { file: posix(file.fileName), line: at.line + 1, column: at.character + 1 };
}
function enclosing(node, pos, matches) {
    if (pos < node.pos || pos >= node.end) return;
    return ts.forEachChild(node, child => enclosing(child, pos, matches)) || (matches(node) ? node : undefined);
}
function novaPath(file) {
    const rel = path.relative(root, file.fileName).split(path.sep).join("/");
    return rel.startsWith("engine/") || rel === "engine/bindings/generated/nova-native.d.ts" ? rel : undefined;
}
function apiHint(d) {
    if (!d.file || d.start === undefined || novaPath(d.file)) return;
    let signature;
    if (d.code === 2551) {
        // Only a compiler-provided suggestion at an actual member of this receiver. Never guess from spelling.
        const ref = d.relatedInformation?.[0];
        if (!ref?.file || ref.start === undefined || !novaPath(ref.file)) return;
        const member = enclosing(d.file, d.start, ts.isPropertyAccessExpression);
        if (!member || member.name.getStart() !== d.start) return;
        const name = ref.file.text.slice(ref.start, ref.start + ref.length);
        const symbol = checker.getPropertyOfType(checker.getTypeAtLocation(member.expression), name);
        const decl = symbol?.declarations?.find(n => n.getSourceFile() === ref.file && n.name?.getStart() === ref.start);
        if (!decl || !(ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl))) return;
        if (checker.getTypeOfSymbolAtLocation(symbol, member).getCallSignatures().length !== 1) return;
        signature = checker.getSignatureFromDeclaration(decl);
    } else if ([2345, 2554, 2555, 2575, 2769].includes(d.code)) {
        const call = enclosing(d.file, d.start, n => {
            if (!ts.isCallExpression(n) && !ts.isNewExpression(n)) return false;
            // An argument can itself be a valid call. Do not attribute the outer mismatch to its callee.
            return d.code !== 2345 || n.arguments?.some(arg => arg.getStart() === d.start);
        });
        if (!call) return;
        const type = checker.getTypeAtLocation(call.expression);
        const signatures = ts.isNewExpression(call) ? type.getConstructSignatures() : type.getCallSignatures();
        // Overload diagnostics already contain the alternatives. Do not present one of them as the answer.
        if (signatures.length !== 1 || type.isUnion()) return;
        signature = signatures[0];
    }
    const decl = signature?.getDeclaration();
    if (!decl) return;
    const file = decl.getSourceFile();
    const relative = novaPath(file);
    if (!relative) return;
    if (!(ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl) || ts.isFunctionDeclaration(decl) ||
          ts.isConstructorDeclaration(decl))) return;
    const owner = decl.parent.name?.getText();
    const name = ts.isConstructorDeclaration(decl) ? `new ${owner}` :
        (owner ? owner + "." : "") + (decl.name?.getText() || "");
    if (!name) return;
    const at = location(file, decl.getStart());
    const symbol = ts.isConstructorDeclaration(decl) ? `${owner}.constructor` : name;
    const hint = { ...at, file: relative, name, lookup_args: ["api", symbol] };
    if (d.code === 2551) hint.candidate = true;
    if (!shown.has(decl)) {
        shown.add(decl);
        hint.signature = checker.signatureToString(checker.getSignatureFromDeclaration(decl), decl);
        const doc = ts.displayPartsToString(signature.getDocumentationComment(checker));
        const params = signature.getJsDocTags().filter(tag => tag.name === "param").map(tag => ts.displayPartsToString(tag.text));
        const note = [doc, ...params].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
        if (note) hint.note = note.length > 200 ? note.slice(0, 199) + "…" : note;
    }
    return hint;
}

// Spelling distance can turn a depth abbreviation into a color format. Only suggest an
// exact expansion present in the expected union from the engine's generated contract.
function gpuFormatHint(d) {
    if (![2820, 2322, 2769].includes(d.code) || !d.file || d.start === undefined || novaPath(d.file)) return;
    const site = enclosing(d.file, d.start, n => ts.isPropertyAssignment(n) || ts.isVariableDeclaration(n) ||
        (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) ||
        (ts.isStringLiteralLike(n) && n.parent.name !== n));
    if (!site) return;
    const value = ts.isBinaryExpression(site) ? site.right : site.initializer ?? site;
    if (!ts.isStringLiteralLike(value) || !/^d\d/.test(value.text)) return;
    let expected = checker.getContextualType(value);
    if (d.code === 2769) {
        // The first createTexture overload can contextualize the value as undefined.
        // Require the engine overload and the compiler's actual expected-property declaration.
        if (!ts.isPropertyAssignment(site) || site.name.getStart() !== d.start || site.name.text !== "format") return;
        const call = site.parent.parent;
        if (!ts.isCallExpression(call) || call.arguments[0] !== site.parent) return;
        const signatures = checker.getTypeAtLocation(call.expression).getCallSignatures();
        if (!signatures.length || !signatures.every(sig => {
            const decl = sig.getDeclaration();
            return decl?.name?.getText() === "createTexture" && novaPath(decl.getSourceFile()) === "engine/gpu.ts";
        })) return;
        const ref = d.relatedInformation?.find(r => r.code === 6500 && r.file &&
            novaPath(r.file) === "engine/bindings/generated/nova-native.d.ts");
        const field = ref && enclosing(ref.file, ref.start, ts.isPropertySignature);
        if (field?.name.getText() !== "format" || field.name.getStart() !== ref.start) return;
        expected = checker.getTypeAtLocation(field);
    }
    const decl = expected && checker.getNonNullableType(expected).aliasSymbol?.declarations?.[0];
    if (!decl || !ts.isTypeAliasDeclaration(decl) || !ts.isUnionTypeNode(decl.type) ||
        !["GpuTextureFormat", "GpuDepthFormat"].includes(decl.name.text) ||
        novaPath(decl.getSourceFile()) !== "engine/bindings/generated/gpu-contract.ts") return;
    const match = decl.type.types.find(t => ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal) &&
        t.literal.text === "depth" + value.text.slice(1));
    if (!match) return;
    const file = decl.getSourceFile();
    return { ...location(file, match.getStart()), file: novaPath(file), name: decl.name.text,
        lookup_args: ["api", decl.name.text], candidate: true, value: match.literal.text };
}

const findings = (program ? ts.getPreEmitDiagnostics(program) : errors).map(d => {
    let message = ts.flattenDiagnosticMessageText(d.messageText, "\n");
    const format = inspect && gpuFormatHint(d);
    if (format) {
        // Preserve the original type mismatch and every overload in the diagnostic chain.
        message = message.replace(/ Did you mean '"[^"\n]+"'\?$/, "");
        message += ` For depth, ${format.name} accepts "${format.value}".`;
    }
    return { ...location(d.file, d.start), severity: ts.DiagnosticCategory[d.category].toLowerCase(),
        code: `TS${d.code}`, message, api: inspect ? format ?? apiHint(d) : undefined };
});

// Resolve optional neighbours from actual engine declarations. No inference from project names or text.
const adjacent = process.argv[7] === "adjacent" && checker && !findings.some(d => d.severity === "error");
const used = new Set(), links = new Map(), shaders = new Map();
function shaderFile(node) {
    const desc = node.arguments?.[0];
    if (!desc || !ts.isObjectLiteralExpression(desc) || desc.properties.some(ts.isSpreadAssignment)) return;
    const file = desc.properties.find(p => ts.isPropertyAssignment(p) && p.name.text === "file")?.initializer;
    if (file && ts.isStringLiteralLike(file) && file.text.startsWith("nova/")) return file.text;
}
function observeCall(node, file) {
    // Implicit constructors have no signature declaration, or inherit the base's constructor.
    if (ts.isNewExpression(node)) {
        const cls = checker.getTypeAtLocation(node).getSymbol()?.valueDeclaration;
        if (cls && ts.isClassDeclaration(cls) && novaPath(cls.getSourceFile())) used.add(cls);
    }
    const decl = checker.getResolvedSignature(node)?.getDeclaration();
    if (!decl || !novaPath(decl.getSourceFile())) return;
    const owner = ts.isArrowFunction(decl) ? decl.parent : ts.isConstructorDeclaration(decl) ? decl.parent : decl;
    const name = owner.name?.getText();
    if (!name) return;
    used.add(owner);
    const site = () => ({ at: `${path.relative(project, file.fileName).split(path.sep).join("/")}:${location(file, node.getStart()).line}`, call: name });
    for (const tag of ts.getJSDocTags(owner)) {
        if (!ts.isJSDocSeeTag(tag) || !tag.name || !tag.comment) continue;
        const symbol = tag.name.getText();
        if (!links.has(symbol)) links.set(symbol, { ...site(), relation: ts.getTextOfJSDocComment(tag.comment) });
    }
    if (novaPath(decl.getSourceFile()) !== "engine/gpu.ts") return;
    const shader = shaderFile(node);
    if (shader && !shaders.has(shader)) shaders.set(shader, site());
}
function neighbours() {
    const index = program.getSourceFile(path.join(root, "engine/index.ts"));
    if (!index || (!links.size && !shaders.size)) return;
    const module = checker.getSymbolAtLocation(index);
    if (!module) return;
    const exports = new Map(checker.getExportsOfModule(module).map(s => [s.name,
        s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s]));
    const items = new Map();
    // Reverse the engine's own shader bindings to public owners. This stays exact across shader renames.
    if (shaders.size) for (const [symbol, api] of exports) {
        const cls = api.valueDeclaration;
        if (!cls || !ts.isClassDeclaration(cls) || used.has(cls) || !novaPath(cls.getSourceFile())) continue;
        if (![...shaders.keys()].some(shader => cls.getSourceFile().text.includes(shader))) continue;
        function scan(node) {
            if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
                const shader = shaderFile(node);
                if (shader && shaders.has(shader)) {
                    const decl = checker.getResolvedSignature(node)?.getDeclaration();
                    if (decl && novaPath(decl.getSourceFile()) === "engine/gpu.ts")
                        items.set(symbol, { ...shaders.get(shader), symbol, relation: `also uses ${shader}` });
                }
            }
            ts.forEachChild(node, scan);
        }
        scan(cls);
    }
    for (const [symbol, site] of links) {
        const api = exports.get(symbol);
        if (api?.valueDeclaration && !api.declarations.some(d => used.has(d)) && !items.has(symbol))
            items.set(symbol, { ...site, symbol });
    }
    if (!items.size) return;
    const candidates = [...items.values()].slice(0, 3);
    return { candidates, omitted: items.size - candidates.length, lookup_args: ["api", "batch", ...candidates.map(c => c.symbol)] };
}

function inspectText(file) {
    const calls = adjacent && !file.isDeclarationFile && !novaPath(file) &&
        !/(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?tsx?$/i.test(path.relative(project, file.fileName).split(path.sep).join("/"));
    function visit(node) {
        if (calls && (ts.isCallExpression(node) || ts.isNewExpression(node))) observeCall(node, file);
        if (ts.isStringLiteralLike(node)) {
            const match = /\?{4,}|\uFFFD/u.exec(node.text);
            if (match) findings.push({ ...location(file, node.getStart(file) + 1 + match.index), severity: "warning",
                code: "NOVA-TEXT-ENCODING", message: "possible damaged text: four or more literal '?' characters or U+FFFD; verify this text (warning only, may be intentional)" });
        }
        ts.forEachChild(node, visit);
    }
    visit(file);
}
if (inspect && program) {
    const entryFile = entry && program.getSourceFile(path.resolve(project, entry));
    if (entry && !entryFile) {
        findings.push({ file: posix(config), line: 1, column: 1, severity: "error", code: "NOVA-ENTRY-UNCHECKED",
            message: `Runtime entry '${entry}' is outside the TypeScript program; check tsconfig files/include or nova.json entry.` });
    }
    for (const name of new Set([...parsed.fileNames, ...(entryFile ? [entryFile.fileName] : [])])) {
        if (!/\.[cm]?tsx?$/i.test(name) || posix(name).includes("/node_modules/")) continue;
        const file = program.getSourceFile(name);
        if (file) inspectText(file);
    }
    const json = path.join(project, "nova.json");
    if (ts.sys.fileExists(json)) inspectText(ts.createSourceFile(json, ts.sys.readFile(json) || "", ts.ScriptTarget.JSON, true));
}
process.stdout.write(JSON.stringify({ findings, related: adjacent ? neighbours() : undefined }));
