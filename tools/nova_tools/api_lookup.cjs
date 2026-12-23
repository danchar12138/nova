// Resolve compact API cards from the TypeScript program's public root module.
const fs = require("node:fs");
const path = require("node:path");
const ts = require(process.argv[2]);
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const configPath = path.resolve(input.tsconfig);
const config = ts.readConfigFile(configPath, ts.sys.readFile);
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(configPath), undefined, configPath);
const program = ts.createProgram({ rootNames: [path.resolve(input.entry)], options: parsed.options });
const checker = program.getTypeChecker();
const rootPath = path.resolve(input.repoRoot);
const entry = program.getSourceFile(path.resolve(input.entry));
if (!entry) throw new Error(`Cannot load API entry ${input.entry}`);
const rootSymbol = checker.getSymbolAtLocation(entry);
if (!rootSymbol) throw new Error(`Cannot resolve API exports from ${input.entry}`);
const rows = [];
const maxSignature = 1600;
const typeFlags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope;

function cleanDoc(node) {
    return (node.jsDoc || []).map(doc => {
        const raw = doc.getText(node.getSourceFile()).replace(/^\/\*\*/, "").replace(/\*\/$/, "");
        return raw.split(/\r?\n/).map(line => line.replace(/^\s*\* ?/, "").trimEnd()).join("\n").trim();
    }).filter(Boolean).join("\n\n");
}
function internal(node) {
    return cleanDoc(node).split(/\r?\n/).some(line => /^@internal(?:\s|$)/.test(line.trim()));
}
function nameOf(node) {
    if (!node || !node.name) return "";
    const name = node.name;
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
    return name.getText(node.getSourceFile());
}
function modifiers(node) {
    return ts.getCombinedModifierFlags(node);
}
function isHidden(node) {
    const flags = modifiers(node);
    return (flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0 || internal(node);
}
function short(text) {
    const clean = text.replace(/\s+/g, " ").trim();
    return clean.length > maxSignature ? clean.slice(0, maxSignature - 1) + "?" : clean;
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
function typeText(type, location) {
    return checker.typeToString(type, location, typeFlags);
}
function signatureText(signature, location) {
    return checker.signatureToString(signature, location, typeFlags);
}
function signatureFor(symbol, declaration, displayName, role) {
    if (declaration && (ts.isClassDeclaration(declaration) || ts.isInterfaceDeclaration(declaration) ||
        ts.isTypeAliasDeclaration(declaration) || ts.isEnumDeclaration(declaration))) {
        return declarationHeader(declaration);
    }
    if (declaration && (ts.isMethodDeclaration(declaration) || ts.isMethodSignature(declaration) ||
        ts.isFunctionDeclaration(declaration) || ts.isConstructorDeclaration(declaration) || ts.isGetAccessor(declaration) ||
        ts.isSetAccessor(declaration))) return declarationHeader(declaration);
    if (role === "constructor") return declaration ? declarationHeader(declaration) : `constructor${displayName}`;
    const type = symbolType(symbol, declaration);
    const calls = type.getCallSignatures();
    if (calls.length) {
        if (role === "member" && declaration && (ts.isMethodDeclaration(declaration) || ts.isMethodSignature(declaration))) {
            return short(`${displayName}${signatureText(calls[0], declaration)}`);
        }
        return calls.map(call => short(`${displayName}${signatureText(call, declaration || entry)}`)).join("\n");
    }
    if (role === "root") {
        const prefix = declaration && ts.isVariableDeclaration(declaration) ? "const" : "type";
        return short(`${prefix} ${displayName}: ${typeText(type, declaration || entry)}`);
    }
    return short(`${displayName}: ${typeText(type, declaration || entry)}`);
}
function addRecord(name, symbol, declaration, parent = "", role = "root") {
    if (!declaration || isHidden(declaration)) return;
    const source = declaration.getSourceFile();
    const start = source.getLineAndCharacterOfPosition(declaration.getStart(source));
    const qualified = parent ? `${parent}.${name}` : name;
    const type = symbolType(symbol, declaration);
    const kind = ts.SyntaxKind[declaration.kind] || "Symbol";
    const record = {
        name: qualified,
        kind,
        module: "nova",
        source: path.relative(rootPath, source.fileName).replace(/\\/g, "/"),
        line: start.line + 1,
        signature: signatureFor(symbol, declaration, name, role),
        doc: cleanDoc(declaration),
        import: `import { ${(parent || name).split(".")[0]} } from "nova"`
    };
    rows.push(record);
    return type;
}
function primaryDeclaration(symbol) {
    const decls = symbol.declarations || (symbol.valueDeclaration ? [symbol.valueDeclaration] : []);
    return decls.find(decl => !isHidden(decl)) || decls[0];
}
function addMembers(name, symbol, declaration, type, expandObjects = false) {
    if (!type) return;
    for (const member of checker.getPropertiesOfType(type)) {
        const memberDecl = primaryDeclaration(member);
        if (!memberDecl || isHidden(memberDecl) || member.name === "prototype") continue;
        const memberName = member.getName();
        addRecord(memberName, member, memberDecl, name, "member");
        if (expandObjects && ts.isPropertyAssignment(memberDecl) && ts.isObjectLiteralExpression(memberDecl.initializer)) {
            addMembers(`${name}.${memberName}`, member, memberDecl, symbolType(member, memberDecl), true);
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
    const type = addRecord(name, symbol, declaration, "", "root");
    const isClass = (symbol.flags & ts.SymbolFlags.Class) !== 0 || ts.isClassDeclaration(declaration);
    const isInterface = (symbol.flags & ts.SymbolFlags.Interface) !== 0 || ts.isInterfaceDeclaration(declaration);
    const isModule = (symbol.flags & ts.SymbolFlags.ValueModule) !== 0 || ts.isSourceFile(declaration);
    const objectValue = ts.isVariableDeclaration(declaration) && ts.isObjectLiteralExpression(declaration.initializer);
    if (isClass || isInterface || isModule || objectValue) addMembers(name, symbol, declaration, isClass || isInterface ? checker.getDeclaredTypeOfSymbol(symbol) : type, objectValue || isModule);
    if (isClass) {
        const constructType = checker.getTypeOfSymbolAtLocation(symbol, declaration);
        for (const construct of constructType.getConstructSignatures()) {
            const constructDecl = construct.getDeclaration();
            if (constructDecl && !isHidden(constructDecl)) {
                addRecord("constructor", { declarations: [constructDecl], valueDeclaration: constructDecl }, constructDecl, name, "constructor");
            }
        }
    }
}

const queryText = String(input.query || "").trim();
const query = queryText.toLowerCase();
const tokens = query.split(/[^a-z0-9_$]+/i).filter(Boolean);
const exact = rows.filter(row => row.name.toLowerCase() === query);
let matches;
let mode;
if (exact.length) {
    mode = "exact";
    matches = exact;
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
        signature: row.signature,
        summary: row.doc.split(/\r?\n|(?<=[.!?])\s/)[0]
    }));
}
process.stdout.write(JSON.stringify({ query: queryText, mode, matches }));
