// Resolve compact API cards from Nova's checked public TypeScript module.
const fs = require("node:fs");
const path = require("node:path");
const ts = require(process.argv[2]);
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const configPath = path.resolve(input.tsconfig);
const config = ts.readConfigFile(configPath, ts.sys.readFile);
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(configPath), undefined, configPath);
const program = ts.createProgram({ rootNames: [path.resolve(input.entry)], options: parsed.options });
const syntaxErrors = program.getSyntacticDiagnostics();
if (syntaxErrors.length) {
    const error = syntaxErrors[0];
    throw new Error(`Cannot query malformed TypeScript ${error.file ? error.file.fileName : ""}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
}
const checker = program.getTypeChecker();
const rootPath = path.resolve(input.repoRoot);
const entry = program.getSourceFile(path.resolve(input.entry));
if (!entry) throw new Error(`Cannot load API entry ${input.entry}`);
const rootSymbol = checker.getSymbolAtLocation(entry);
if (!rootSymbol) throw new Error(`Cannot resolve API exports from ${input.entry}`);
const rows = [];
const signatures = new WeakMap();
const typeFlags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope;

function cleanDoc(node) {
    return (node.jsDoc || []).map(doc => {
        const raw = doc.getText(node.getSourceFile()).replace(/^\/\*\*/, "").replace(/\*\/$/, "");
        return raw.split(/\r?\n/).map(line => line.replace(/^\s*\* ?/, "").trimEnd()).join("\n").trim();
    }).filter(Boolean).join("\n\n");
}
function declarationDocs(symbol, declaration, useSymbolFallback = true) {
    const declarations = useSymbolFallback
        ? ((symbol && symbol.declarations) || (declaration ? [declaration] : []))
        : (declaration ? [declaration] : []);
    const nodes = [];
    for (const item of declarations) {
        nodes.push(item);
        if (ts.isVariableDeclaration(item) && item.parent && item.parent.parent) nodes.push(item.parent.parent);
    }
    const docs = nodes.filter(node => !isHidden(node)).map(cleanDoc).filter(Boolean);
    if (!docs.length && useSymbolFallback && symbol && symbol.getDocumentationComment) {
        const text = ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim();
        if (text) docs.push(text);
    }
    return [...new Set(docs)].join("\n\n");
}
function isHidden(node) {
    const flags = ts.getCombinedModifierFlags(node);
    if (flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) return true;
    if (node.name && ts.isPrivateIdentifier(node.name)) return true;
    const docs = [cleanDoc(node)];
    if (ts.isVariableDeclaration(node) && node.parent && node.parent.parent) docs.push(cleanDoc(node.parent.parent));
    return /(?:^|\s)@internal(?:\s|$)/.test(docs.join("\n"));
}
function short(text) {
    return text.trim();
}
function declarationHeader(node) {
    const source = node.getSourceFile();
    const start = node.getStart(source);
    if ((ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.members) {
        return short(source.text.slice(start, node.members.pos).replace(/\s*\{\s*$/, ""));
    }
    let end = node.end;
    if (node.body) end = node.body.getStart(source);
    else if (node.initializer) end = node.initializer.getStart(source);
    let text = source.text.slice(start, end).trim();
    if (node.initializer) text = text.replace(/\s*=\s*$/, ";");
    return short(text);
}
function symbolType(symbol, declaration) {
    return checker.getTypeOfSymbolAtLocation(symbol, declaration || entry);
}
function signatureText(signature, location) {
    return checker.signatureToString(signature, location, typeFlags);
}
function signatureFor(symbol, declaration, displayName, role) {
    if (role !== "constructor" && declaration && (ts.isClassDeclaration(declaration) || ts.isInterfaceDeclaration(declaration) ||
        ts.isTypeAliasDeclaration(declaration) || ts.isEnumDeclaration(declaration))) return declarationHeader(declaration);
    if (role === "constructor") {
        const type = checker.getTypeOfSymbolAtLocation(symbol, declaration || entry);
        const signatures = type.getConstructSignatures();
        return signatures.length ? signatures.map(sig => short(`constructor${signatureText(sig, declaration || entry)}`)).join("\n") : "constructor()";
    }
    if (declaration && (ts.isGetAccessor(declaration) || ts.isSetAccessor(declaration))) {
        return declarationsOf(symbol).filter(d => !isHidden(d) && (ts.isGetAccessor(d) || ts.isSetAccessor(d)))
            .map(declarationHeader).join("\n");
    }
    if (role !== "root" && declaration) {
        const readonly = ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Readonly;
        displayName = (readonly ? "readonly " : "") + displayName + (declaration.questionToken ? "?" : "");
    }
    const type = symbolType(symbol, declaration);
    const calls = type.getCallSignatures();
    if (calls.length) {
        return calls.map(call => {
            const prefix = role === "static-member" ? `static ${displayName}` : displayName;
            return short(`${prefix}${signatureText(call, declaration || entry)}`);
        }).join("\n");
    }
    if (role === "root") {
        const prefix = declaration && ts.isVariableDeclaration(declaration) ? "const" : "type";
        return short(`${prefix} ${displayName}: ${checker.typeToString(type, declaration || entry, typeFlags)}`);
    }
    const prefix = role === "static-member" ? "static " : "";
    return short(`${prefix}${displayName}: ${checker.typeToString(type, declaration || entry, typeFlags)}`);
}
function importFor(name, parent, declaration, symbol) {
    const root = parent || name;
    const typeOnly = parent
        ? ts.isInterfaceDeclaration(declaration.parent) || ts.isTypeAliasDeclaration(declaration.parent)
        : (symbol.flags & ts.SymbolFlags.Value) === 0;
    const imported = parent ? parent.split(".")[0] : root;
    return `import ${typeOnly ? "type " : ""}{ ${imported} } from "nova"`;
}
function addRecord(name, symbol, declaration, parent = "", role = "root") {
    if (!declaration || isHidden(declaration)) return;
    const source = declaration.getSourceFile();
    const start = source.getLineAndCharacterOfPosition(declaration.getStart(source));
    const qualified = parent ? `${parent}.${name}` : name;
    const record = {
        name: qualified,
        kind: ts.SyntaxKind[declaration.kind] || "Symbol",
        module: "nova",
        source: path.relative(rootPath, source.fileName).replace(/\\/g, "/"),
        line: start.line + 1,
        signature: signatureFor(symbol, declaration, name, role),
        doc: declarationDocs(symbol, declaration, role !== "constructor"),
        import: importFor(name, parent, declaration, symbol)
    };
    if (source.isDeclarationFile && record.source === "types/nova-native.d.ts") {
        record.module = "nova-native";
        record.import = `import type { ${qualified.split(".")[0]} } from "nova-native"`;
    }
    signatures.set(record, role === "constructor"
        ? checker.getTypeOfSymbolAtLocation(symbol, declaration).getConstructSignatures().map(s => s.getDeclaration()).filter(Boolean)
        : declarationsOf(symbol));
    rows.push(record);
    return record;
}
function declarationsOf(symbol) {
    return symbol.declarations || (symbol.valueDeclaration ? [symbol.valueDeclaration] : []);
}
function primaryDeclaration(symbol) {
    const declarations = declarationsOf(symbol);
    return declarations.find(decl => !isHidden(decl)) || declarations[0];
}
function addMembers(name, type, role, expandObjects = false) {
    if (!type) return;
    for (const member of checker.getPropertiesOfType(type)) {
        const declaration = primaryDeclaration(member);
        if (!declaration || isHidden(declaration) || member.name === "prototype") continue;
        const memberName = member.getName();
        addRecord(memberName, member, declaration, name, role);
        if (expandObjects && ts.isPropertyAssignment(declaration) && ts.isObjectLiteralExpression(declaration.initializer)) {
            addMembers(`${name}.${memberName}`, symbolType(member, declaration), "member", true);
        }
    }
}
function resolveExport(symbol) {
    return (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
}
for (const exported of checker.getExportsOfModule(rootSymbol)) {
    const symbol = resolveExport(exported);
    const declaration = primaryDeclaration(symbol);
    if (!declaration || declaration.getSourceFile().isDeclarationFile || isHidden(declaration)) continue;
    const name = exported.getName();
    addRecord(name, symbol, declaration);
    const isClass = (symbol.flags & ts.SymbolFlags.Class) !== 0 || ts.isClassDeclaration(declaration);
    const isInterface = (symbol.flags & ts.SymbolFlags.Interface) !== 0 || ts.isInterfaceDeclaration(declaration);
    const isModule = (symbol.flags & ts.SymbolFlags.ValueModule) !== 0 || ts.isSourceFile(declaration);
    const objectValue = ts.isVariableDeclaration(declaration) && ts.isObjectLiteralExpression(declaration.initializer);
    if (isClass || isInterface) {
        addMembers(name, checker.getDeclaredTypeOfSymbol(symbol), "member");
        if (isClass) addMembers(name, checker.getTypeOfSymbolAtLocation(symbol, declaration), "static-member");
    } else if (isModule || objectValue) {
        addMembers(name, symbolType(symbol, declaration), "member", true);
    }
    if (isClass) {
        const valueType = checker.getTypeOfSymbolAtLocation(symbol, declaration);
        const constructors = valueType.getConstructSignatures();
        const explicit = declaration.members && declaration.members.filter(ts.isConstructorDeclaration);
        if (explicit && explicit.some(isHidden)) continue;
        const constructor = constructors.length && (constructors[0].getDeclaration() || declaration);
        if (constructor) addRecord("constructor", symbol, constructor, name, "constructor");
    }
}

// Native parameter/result types are part of the reachable contract, not root value exports.
const roots = new Set(rows.filter(r => !r.name.includes(".")).map(r => r.name));
const nativeFile = program.getSourceFile(path.join(rootPath, "types/nova-native.d.ts"));
const native = nativeFile && checker.getSymbolAtLocation(nativeFile);
const dependencies = new Map();
if (native) for (const symbol of checker.getExportsOfModule(native)) {
    const decl = primaryDeclaration(symbol);
    if (decl && (ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl)) && !isHidden(decl))
        dependencies.set(symbol.getName(), symbol);
}
const references = text => [...new Set(text.match(/[A-Za-z_$][\w$]*/g) || [])];
const seen = new Set();
for (const row of rows) {
    for (const name of references(row.signature)) {
        if (!dependencies.has(name) || roots.has(name) || seen.has(name)) continue;
        seen.add(name);
        const symbol = dependencies.get(name), decl = primaryDeclaration(symbol);
        addRecord(name, symbol, decl);
        if (ts.isInterfaceDeclaration(decl)) addMembers(name, checker.getDeclaredTypeOfSymbol(symbol), "member");
    }
}
function group(row) {
    if (row.module === "nova-native") return row.module;
    const relative = row.source.replace(/^lib\/nova\//, "").replace(/\.ts$/, "");
    return relative.split("/")[0];
}
function catalog() {
    const modules = {};
    for (const row of rows) {
        if (row.name.includes(".")) continue;
        const key = group(row);
        modules[key] = (modules[key] || 0) + 1;
    }
    return {mode: "catalog", modules, symbols: roots.size, native_types: seen.size,
        scope: "nova-root-exports", typescript_version: ts.version};
}
const byName = new Map(rows.map(r => [r.name, r]));
const ownerOf = name => name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : "";
const children = new Map();
for (const row of rows) {
    const name = ownerOf(row.name);
    if (!children.has(name)) children.set(name, []);
    children.get(name).push(row);
}
// Explain local aliases in the selected signature only. Follow actual type symbols across imports,
// never index function bodies or suggest that a non-exported alias can be imported from nova.
function localTypes(row, fields) {
    const result = [], visited = new Set();
    let truncated = false;
    function visit(node) {
        if (!node || truncated) return;
        if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
            const name = node.typeName.text;
            const ref = checker.getSymbolAtLocation(node.typeName);
            const decl = ref && primaryDeclaration(resolveExport(ref));
            if (decl && ts.isTypeAliasDeclaration(decl) && !isHidden(decl) && !visited.has(decl) &&
                !roots.has(name) && !seen.has(name)) {
                const source = decl.getSourceFile();
                const file = path.relative(rootPath, source.fileName).replace(/\\/g, "/");
                if (file.startsWith("lib/nova/")) {
                    if (result.length === 8) { truncated = true; return; }
                    visited.add(decl);
                    const line = source.getLineAndCharacterOfPosition(decl.getStart(source)).line + 1;
                    const text = declarationHeader(decl).replace(/^export /, "");
                    result.push({name, source:file, line, ...(text.length <= 400 ? {signature:text} : {truncated:true})});
                    visit(decl.type);
                }
            }
        }
        ts.forEachChild(node, visit);
    }
    for (const item of [row, ...fields]) for (const decl of signatures.get(item) || []) {
        if (isHidden(decl) || (decl.body && ts.isFunctionLike(decl) && checker.isImplementationOfOverload(decl))) continue;
        for (const t of decl.typeParameters || []) visit(t);
        for (const p of decl.parameters || []) visit(p.type);
        visit(decl.type);
    }
    return {types:result, truncated};
}
function detail(row) {
    const related = references(row.signature).filter(n => n !== row.name && (seen.has(n) || (roots.has(n) && /^[A-Z]/.test(n))));
    // Follow declaration-local JSDoc links only when the target is actually queryable.
    for (const [, name] of row.doc.matchAll(/\{@link(?:code|plain)?\s+([\w$.]+)(?=[\s|}])/g)) {
        if (name !== row.name && byName.has(name) && !related.includes(name)) related.push(name);
    }
    const owner = ownerOf(row.name), fields = children.get(row.name) || [];
    const next = {module:["api", "--module", group(row)]};
    if (row.name === "InputEvent" || group(row) === "input") next.replay = ["run", "input", "-h", "--json"];
    const result = {...row, related, next};
    const {types, truncated} = localTypes(row, row.kind === "InterfaceDeclaration" && fields.length <= 12 ? fields : []);
    if (types.length) result.local_types = types;
    if (truncated) result.local_types_truncated = true;
    if (fields.length) {
        result.member_count = fields.length;
        next.members = ["api", "--members", row.name];
        if (byName.has(row.name + ".constructor")) next.constructor = ["api", row.name + ".constructor"];
    }
    if (owner) {
        next.owner = ["api", owner];
        const context = byName.get(owner)?.doc;
        if (!row.doc && context) result.owner_summary = context.split("@example")[0].trim().slice(0, 360);
    }
    if (related.length) next.related = ["api", "batch", ...related.slice(0, 8)];
    if (row.kind === "InterfaceDeclaration") {
        if (fields.length <= 24) result.members = fields.map(r => r.name.slice(row.name.length + 1));
        if (fields.length <= 12) result.fields = fields.map(r => ({signature:r.signature, doc:r.doc}));
    }
    return result;
}
const hints = {"碰撞":"collision", "水波":"ocean", "灯光":"light", "光照":"light", "动画":"animation",
    "物理":"physics", "输入":"input", "声音":"audio", "材质":"material", "渲染":"render", "相机":"camera", lighting:"light"};
function query(text) {
    const raw = text.trim();
    const search = /^search(?:\s|$)/i.test(raw);
    const phrase = raw.replace(/^search(?:\s+|$)/i, "");
    const q = phrase.toLowerCase();
    const pool = input.members ? (children.get(input.members) || []) : input.module ? rows.filter(r => group(r) === input.module) : rows;
    let matches = search ? [] : pool.filter(r => r.name === phrase);
    if (!search && !matches.length) matches = pool.filter(r => r.name.toLowerCase() === q);
    const scope = seen.has(input.members) || matches.some(r => r.module === "nova-native") || input.module === "nova-native" ? "nova-native-types" : "nova-root-exports";
    const base = {query: raw, scope, typescript_version: ts.version};
    if (matches.length) return {...base, mode:"exact", total: matches.length, matches:matches.map(detail)};
    if (!search && phrase.includes(".") && children.has(ownerOf(phrase))) {
        return {...base, mode:"search", total:0, matches:[], next:{members:["api", "--members", ownerOf(phrase)]}};
    }
    const tokens = (q.match(/[\p{L}\p{N}_$]+/gu) || []).map(t => Object.hasOwn(hints,t) ? hints[t] : t);
    const scored = [], locations = new Set();
    for (const row of pool) {
        if (row.module === "nova-native" && input.module !== "nova-native" && !input.members) continue;
        if (!input.members && !tokens.length && (phrase || !input.module || row.name.includes("."))) continue;
        const name = row.name.toLowerCase(), leaf = name.split(".").at(-1);
        const signature = row.signature.toLowerCase(), doc = row.doc.toLowerCase();
        const scores = tokens.map(t => leaf === t ? 32 : leaf.startsWith(t) ? 14 : leaf.includes(t) ? 10 :
            name.includes(t) ? 7 : signature.includes(t) ? 4 : doc.includes(t) ? 1 : 0);
        if (scores.includes(0)) continue;
        const location = `${row.source}:${row.line}:${leaf}`;
        if (search && locations.has(location)) continue;
        locations.add(location);
        const rootMatch = !row.name.includes(".") && tokens.some(t => leaf.includes(t));
        const concrete = row.kind === "ClassDeclaration" || row.kind === "FunctionDeclaration";
        scored.push({row, score:scores.reduce((a,b) => a+b,0) + (rootMatch && concrete ? 9 : 0)});
    }
    scored.sort((a,b) => b.score - a.score || a.row.name.localeCompare(b.row.name));
    const offset = input.offset ?? 0, limit = input.limit ?? 20;
    matches = scored.slice(offset, offset + limit).map(({row}) => ({
        lookup_args: ["api", row.name], name: row.name, kind: row.kind, module: row.module, source: row.source, line: row.line,
        signature: row.signature.length > 400 ? row.signature.slice(0,397) + "..." : row.signature,
        signature_truncated: row.signature.length > 400,
        summary: row.doc.split(/\r?\n|(?<=[.!?])\s/)[0].slice(0,180)
    }));
    const next_offset = offset + limit < scored.length ? offset + limit : null;
    const next = {catalog:["api"]};
    if (next_offset !== null) next.page = ["api", ...(input.module ? ["--module", input.module] : []),
        ...(input.members ? ["--members", input.members] : []), ...(raw ? raw.split(/\s+/) : []),
        "--offset", String(next_offset), "--limit", String(limit)];
    if (!matches.length) {
        base.modules = Object.keys(catalog().modules);
    }
    return {...base, mode:input.members ? "members" : "search", total:scored.length, offset, limit, tokens, matches, next_offset, next};
}
let result;
if (Array.isArray(input.query)) {
    const results = input.query.map(query);
    const unresolved = results.filter(r => r.mode !== "exact").map(r => r.query);
    result = {mode:"batch", results, unresolved, status:!unresolved.length ? "ok" : results.every(r => !r.total) ? "no-match" : "partial"};
} else result = input.query || input.module || input.members ? query(input.query || "") : catalog();
process.stdout.write(JSON.stringify(result));
