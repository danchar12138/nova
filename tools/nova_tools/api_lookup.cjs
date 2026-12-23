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
    if (declaration && (ts.isGetAccessor(declaration) || ts.isSetAccessor(declaration))) return declarationHeader(declaration);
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

const queryText = String(input.query || "").trim();
const query = queryText.toLowerCase();
const tokens = query.split(/[^a-z0-9_$]+/i).filter(Boolean);
const exact = rows.filter(row => row.name === queryText);
const folded = exact.length ? exact : rows.filter(row => row.name.toLowerCase() === query);
let matches;
let mode;
if (folded.length) {
    mode = "exact";
    matches = folded;
} else {
    mode = "search";
    const scored = rows.map(row => {
        const haystack = `${row.name} ${row.doc} ${row.signature}`.toLowerCase();
        const score = tokens.reduce((sum, token) => sum + (haystack.includes(token) ? 1 : 0), 0);
        return { row, score };
    }).filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || a.row.name.localeCompare(b.row.name));
    matches = scored.slice(0, 20).map(({ row }) => ({
        name: row.name,
        kind: row.kind,
        module: row.module,
        source: row.source,
        line: row.line,
        signature: row.signature.length > 400 ? row.signature.slice(0, 397) + "..." : row.signature,
        signature_truncated: row.signature.length > 400,
        summary: row.doc.split(/\r?\n|(?<=[.!?])\s/)[0]
    }));
}
const importAliases = Object.fromEntries(Object.entries(parsed.options.paths || {})
    .filter(([name]) => name === "three" || name.startsWith("three/"))
    .map(([name, targets]) => [name, targets.map(target =>
        path.relative(rootPath, path.resolve(path.dirname(configPath), target)).replace(/\\/g, "/"))]));
process.stdout.write(JSON.stringify({ query: queryText, mode, matches,
    scope: "nova-root-exports", typescript_version: ts.version, import_aliases: importAliases,
    import_alias_note: "Aliases select local Nova implementations. External-library compatibility is not implied." }));
