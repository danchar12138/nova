// Run only on an index miss. Track actual reads and resolution probes, including missing candidates.
const path = require("node:path");
module.exports = function compile(ts, input, rootPath, references) {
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
        const typeOnly = typeRoots.has(root.split(".")[0]) || (!parent && (symbol.flags & ts.SymbolFlags.Value) === 0);
        const imported = parent ? parent.split(".")[0] : root;
        return `import ${typeOnly ? "type " : ""}{ ${imported} } from "nova"`;
    }
    // The public owner determines the import. An inherited field may physically live
    // in nova-native.d.ts while its containing options type is exported from nova.
    const roots = new Set();
    const inherited = new Set();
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
            line: start.line + 1, column: start.character + 1,
            signature: signatureFor(symbol, declaration, name, role),
            doc: declarationDocs(symbol, declaration, role !== "constructor"),
            import: importFor(name, parent, declaration, symbol)
        };
        // Keep observable outcomes distinct from signature and literal documentation matches.
        const effects = [...record.doc.matchAll(/^@effect[ \t]+(.+)$/gm)];
        if (effects.length) {
            record.effect = effects.map(m => m[1].trim()).join("\n");
            record.doc = record.doc.replace(/^@effect[ \t]+.+\n?/gm, "").trim();
        }
        if (source.isDeclarationFile && record.source === "engine/bindings/generated/nova-native.d.ts" && !roots.has(qualified.split(".")[0])) {
            record.module = "nova-native";
            record.import = `import type { ${qualified.split(".")[0]} } from "nova-native"`;
        }
        signatures.set(record, role === "constructor"
            ? checker.getTypeOfSymbolAtLocation(symbol, declaration).getConstructSignatures().map(s => s.getDeclaration()).filter(Boolean)
            : declarationsOf(symbol));
        const owner = declaration.parent;
        if (parent && owner && (ts.isClassDeclaration(owner) || ts.isInterfaceDeclaration(owner)) &&
            owner.name && owner.name.text !== parent) inherited.add(record);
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
            if (expandObjects && (ts.isPropertyAssignment(declaration) || ts.isPropertyDeclaration(declaration)) &&
                declaration.initializer && ts.isObjectLiteralExpression(declaration.initializer)) {
                addMembers(`${name}.${memberName}`, symbolType(member, declaration), "member", true);
            }
        }
    }
    function resolveExport(symbol) {
        return (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
    }
    const publicTypes = new Map();
    const typeRoots = new Set();
    for (const exported of checker.getExportsOfModule(rootSymbol)) {
        const symbol = resolveExport(exported);
        const declaration = primaryDeclaration(symbol);
        if (!declaration || declaration.getSourceFile().isDeclarationFile || isHidden(declaration)) continue;
        const name = exported.getName();
        roots.add(name);
        if (symbol.flags & ts.SymbolFlags.Type) publicTypes.set(symbol, name);
        // Resolving the alias loses `export type { Class }`: its instance is public, its constructor is not.
        if (!(symbol.flags & ts.SymbolFlags.Value) || declarationsOf(exported).some(node =>
            ts.isExportSpecifier(node) && (node.isTypeOnly || node.parent.parent.isTypeOnly))) typeRoots.add(name);
        addRecord(name, symbol, declaration);
        const isClass = (symbol.flags & ts.SymbolFlags.Class) !== 0 || ts.isClassDeclaration(declaration);
        const isInterface = (symbol.flags & ts.SymbolFlags.Interface) !== 0 || ts.isInterfaceDeclaration(declaration);
        const isModule = (symbol.flags & ts.SymbolFlags.ValueModule) !== 0 || ts.isSourceFile(declaration);
        const objectValue = ts.isVariableDeclaration(declaration) && ts.isObjectLiteralExpression(declaration.initializer);
        if (isClass || isInterface) {
            addMembers(name, checker.getDeclaredTypeOfSymbol(symbol), "member", isClass);
            if (isClass && !typeRoots.has(name)) addMembers(name, checker.getTypeOfSymbolAtLocation(symbol, declaration), "static-member");
        } else if (isModule || objectValue) {
            addMembers(name, symbolType(symbol, declaration), "member", true);
        }
        if (isClass && !typeRoots.has(name)) {
            const valueType = checker.getTypeOfSymbolAtLocation(symbol, declaration);
            const constructors = valueType.getConstructSignatures();
            const explicit = declaration.members && declaration.members.filter(ts.isConstructorDeclaration);
            if (explicit && explicit.some(isHidden)) continue;
            const constructor = constructors.length && (constructors[0].getDeclaration() || declaration);
            if (constructor) addRecord("constructor", symbol, constructor, name, "constructor");
        }
    }

    // Native parameter/result types are part of the reachable contract, not root value exports.
    const nativeFile = program.getSourceFile(path.join(rootPath, "engine/bindings/generated/nova-native.d.ts"));
    const native = nativeFile && checker.getSymbolAtLocation(nativeFile);
    const dependencies = new Map();
    if (native) for (const symbol of checker.getExportsOfModule(native)) {
        const decl = primaryDeclaration(symbol);
        if (decl && (ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl)) && !isHidden(decl))
            dependencies.set(symbol.getName(), symbol);
    }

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
    // Edges describe declared type references only. They never imply a call,
    // runtime compatibility, or interchangeability of resources with different units.
    const ports = new Map();
    for (const row of rows) {
        if (inherited.has(row) || row.module !== "nova") continue;
        for (const decl of signatures.get(row) || []) {
            if (!ts.isFunctionLike(decl) || isHidden(decl) || checker.isImplementationOfOverload(decl)) continue;
            function collect(node, role) {
                if (!node) return;
                if (ts.isTypeReferenceNode(node)) {
                    const symbol = checker.getSymbolAtLocation(node.typeName);
                    const type = symbol && publicTypes.get(resolveExport(symbol));
                    if (type) {
                        if (!ports.has(type)) ports.set(type, {inputs:new Set(), outputs:new Set()});
                        ports.get(type)[role].add(row.name);
                    }
                }
                ts.forEachChild(node, child => collect(child,role));
            }
            for (const param of decl.parameters) collect(param.type,'inputs');
            collect(decl.type,'outputs');
        }
    }
    const typeEdges = Object.fromEntries([...ports].map(([name, {inputs,outputs}]) =>
        [name, {inputs:[...inputs], outputs:[...outputs]}]));
    const typeUsers = new Map();
    // Explain local aliases in the selected signature only. Follow actual type symbols across imports,
    // never index function bodies or suggest that a non-exported alias can be imported from nova.
    function localTypes(row) {
        const result = [], visited = new Set();
        let truncated = false;
        function visit(node) {
            if (!node || truncated) return;
            if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
                const name = node.typeName.text;
                const ref = checker.getSymbolAtLocation(node.typeName);
                const target = ref && resolveExport(ref);
                const decl = target && primaryDeclaration(target);
                // A type reference identifies a public signature, not a read of any particular field.
                if (row.module === "nova" && target && dependencies.get(target.name) === target && seen.has(target.name)) {
                    if (!typeUsers.has(target.name)) typeUsers.set(target.name, new Set());
                    typeUsers.get(target.name).add(row.name);
                }
                if (decl && (ts.isTypeAliasDeclaration(decl) || ts.isInterfaceDeclaration(decl)) && !isHidden(decl) && !visited.has(decl) &&
                    !roots.has(name) && !seen.has(name)) {
                    const source = decl.getSourceFile();
                    const file = path.relative(rootPath, source.fileName).replace(/\\/g, "/");
                    if (file.startsWith("engine/")) {
                        if (result.length === 8) { truncated = true; return; }
                        visited.add(decl);
                        const line = source.getLineAndCharacterOfPosition(decl.getStart(source)).line + 1;
                        const text = (ts.isInterfaceDeclaration(decl) ? decl.getText(source) : declarationHeader(decl)).replace(/^export /, "");
                        result.push({name, source:file, line, ...(text.length <= 400 ? {signature:text} : {truncated:true})});
                        if (ts.isInterfaceDeclaration(decl)) ts.forEachChild(decl,visit);
                        else visit(decl.type);
                    }
                }
            }
            ts.forEachChild(node, visit);
        }
        for (const decl of signatures.get(row) || []) {
            if (isHidden(decl) || (decl.body && ts.isFunctionLike(decl) && checker.isImplementationOfOverload(decl))) continue;
            for (const t of decl.typeParameters || []) visit(t);
            for (const p of decl.parameters || []) visit(p.type);
            visit(decl.type);
        }
        if (result.length) row.local_types = result;
        if (truncated) row.local_types_truncated = true;
    }
    for (const row of rows) localTypes(row);
    for (const row of rows) if (row.module === "nova-native") {
        const used = typeUsers.get(row.name.split(".")[0]);
        if (used) row.type_users = [...used];
    }
    // Tie script-owned JSON paths to the members actually written. Never infer a setting
    // merely from a public field: counters, methods and intermediate buffers are not inputs.
    const settings = [], publicMembers = new Map();
    for (const row of rows) for (const declaration of signatures.get(row) || []) publicMembers.set(declaration, row);
    function bind(key, symbol) {
        const decl = primaryDeclaration(symbol);
        if (!decl || isHidden(decl)) return;
        const source = decl.getSourceFile(), name = `nova.json.render.${key}`;
        const row = publicMembers.get(decl);
        if (row) (row.settings ??= []).push(name);
        settings.push({name, kind:"setting", lookup_args:["api", name], member:row?.name,
            source:path.relative(rootPath, source.fileName).split(path.sep).join("/"),
            line:source.getLineAndCharacterOfPosition(decl.getStart(source)).line + 1,
            signature:row?.signature ?? signatureFor(symbol, decl, symbol.name, "member"),
            doc:row?.doc ?? declarationDocs(symbol, decl)});
    }
    const render = path.join(rootPath, "engine/render");
    const rulesFile = program.getSourceFile(path.join(render, "setting-rules.ts"));
    const ruleObjects = new Map();
    if (rulesFile) for (const statement of rulesFile.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
            const initializer = unwrap(declaration.initializer);
            if (ts.isIdentifier(declaration.name) && initializer && ts.isObjectLiteralExpression(initializer))
                ruleObjects.set(declaration.name.text, initializer);
        }
    }
    function unwrap(expression) {
        while (expression && (ts.isAsExpression(expression) || ts.isTypeAssertionExpression(expression) || ts.isParenthesizedExpression(expression))) expression = expression.expression;
        return expression;
    }
    function objectFields(object) {
        object = unwrap(object);
        const fields = [];
        for (const property of object.properties) {
            if (ts.isSpreadAssignment(property) && ts.isIdentifier(property.expression)) {
                const nested = ruleObjects.get(property.expression.text);
                if (nested) fields.push(...objectFields(nested));
            } else if (ts.isPropertyAssignment(property) || ts.isMethodDeclaration(property) || ts.isGetAccessorDeclaration(property) || ts.isSetAccessorDeclaration(property)) {
                const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : null;
                if (name) fields.push(name);
            }
        }
        return [...new Set(fields)];
    }
    const groups = new Map();
    const rules = rulesFile?.statements.find(n => ts.isVariableStatement(n) && n.declarationList.declarations.some(d => ts.isIdentifier(d.name) && d.name.text === "renderGroups"));
    const groupsObject = unwrap(rules?.declarationList.declarations.find(d => ts.isIdentifier(d.name) && d.name.text === "renderGroups")?.initializer);
    if (groupsObject && ts.isObjectLiteralExpression(groupsObject)) for (const property of groupsObject.properties) {
        const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : null;
        const value = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : null;
        if (name && value && ts.isObjectLiteralExpression(value)) groups.set(name, objectFields(value));
    }
    const extra = rows.find(r => r.name === "renderConfig.extra");
    function visitBinding(node) {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "applyRenderSettings") {
            const [group, target, ...keys] = node.arguments;
            const type = checker.getTypeAtLocation(target);
            if (!ts.isStringLiteral(group)) throw Error(`Invalid binding ${node.getText()}`);
            const names = keys.length ? keys.map(key => {
                if (!ts.isStringLiteral(key)) throw Error(`Invalid binding ${node.getText()}`);
                return key.text;
            }) : groups.get(group.text) || [];
            for (const name of names) {
                const member = type.getProperty(name);
                if (!member) throw Error(`Invalid binding ${node.getText()}: ${name}`);
                bind(group.text ? `${group.text}.${name}` : name, member);
            }
        }
        if (extra && ts.isPropertyDeclaration(node) && node.initializer && !isHidden(node)) {
            // Follow the actual renderConfig.extra symbol. Ignore comments, strings and unrelated objects.
            const keys = new Set();
            function read(expr) {
                if (ts.isPropertyAccessExpression(expr) && ts.isPropertyAccessExpression(expr.expression) &&
                    expr.expression.name.text === "extra" && signatures.get(extra).includes(checker.getSymbolAtLocation(expr.expression.name)?.valueDeclaration)) {
                    keys.add(expr.name.text);
                }
                ts.forEachChild(expr, read);
            }
            read(node.initializer);
            if (keys.size === 1) bind([...keys][0], checker.getSymbolAtLocation(node.name));
        }
        ts.forEachChild(node, visitBinding);
    }
    for (const file of program.getSourceFiles()) {
        if (path.resolve(file.fileName).startsWith(render + path.sep)) visitBinding(file);
    }
    // Deduplication by source location should prefer the public declaring type over
    // whichever subclass happened to be exported first. Keep all qualified lookups.
    rows.sort((a,b) => Number(inherited.has(a)) - Number(inherited.has(b)));
    // Only expose public call sites resolved by the checker. This is static evidence,
    // not execution order. In particular, don't flatten callback bodies into their callers.
    const declared = new Map();
    const identity = decl => `${path.resolve(decl.getSourceFile().fileName)}:${decl.getStart()}`;
    for (const row of rows) for (const decl of signatures.get(row) || []) {
        if (!inherited.has(row) && !isHidden(decl) && row.module === 'nova' && !declared.has(identity(decl)))
            declared.set(identity(decl),row);
    }
    function calls(body, resolver) {
        const found = new Map();
        function visit(node) {
            if (ts.isFunctionLike(node)) return;
            ts.forEachChild(node,visit);
            if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
            // An implicit constructor may resolve to its base class (or no signature).
            // Bind `new` to the written class, including a renamed import.
            let decl;
            if (ts.isNewExpression(node)) {
                let symbol = resolver.getSymbolAtLocation(node.expression);
                if (symbol?.flags & ts.SymbolFlags.Alias) symbol = resolver.getAliasedSymbol(symbol);
                decl = symbol?.valueDeclaration;
                if (!decl || !ts.isClassDeclaration(decl)) return;
            } else decl = resolver.getResolvedSignature(node)?.getDeclaration();
            if (!decl || !decl.getSourceFile()) return;
            const row = declared.get(identity(decl));
            if (row && !found.has(row)) found.set(row,node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line+1);
        }
        visit(body);
        return found;
    }
    for (const row of rows) {
        if (inherited.has(row) || row.module !== 'nova') continue;
        for (const decl of signatures.get(row) || []) {
            if (!ts.isFunctionLike(decl) || !decl.body || isHidden(decl)) continue;
            const sites = [...calls(decl.body,checker)].filter(([other])=>other!==row);
            if (!sites.length) continue;
            row.static_calls = sites.slice(0,6).map(([other,line])=>({name:other.name,line}));
            if (sites.length>6) row.more_calls = sites.length-6;
        }
    }
    // Keep test globals and diagnostics out of the public program. Group by one
    // literal-titled callback, never by file, and never execute a test during lookup.
    const testFiles = ts.sys.readDirectory(path.join(rootPath,'tests/projects'),['.ts'],['**/.nova/**','**/node_modules/**'],['*/tests/**/*.test.ts']);
    if (testFiles.length) {
        const tests = ts.createProgram({rootNames:testFiles,options:parsed.options});
        const resolver = tests.getTypeChecker(), groups = new Map();
        for (const name of testFiles) {
            const file = tests.getSourceFile(name);
            if (!file || tests.getSyntacticDiagnostics(file).length) continue;
            function visit(node) {
                if (ts.isCallExpression(node) && node.arguments.length>=2 && ts.isStringLiteral(node.arguments[0])) {
                    const callback = node.arguments[1];
                    if (ts.isFunctionLike(callback) && callback.body) {
                        const sites = calls(callback.body,resolver);
                        for (const [row,line] of sites) {
                            if (!groups.has(row)) groups.set(row,[]);
                            groups.get(row).push({sites,line,source:path.relative(rootPath,name).split(path.sep).join('/')});
                        }
                    }
                }
                ts.forEachChild(node,visit);
            }
            visit(file);
        }
        // Index nearby operations once. Each test is ranked by overlap with real
        // calls and with producer/consumer pairs from the public type graph.
        const neighbors = new Map();
        function link(key,others) {
            if (!neighbors.has(key)) neighbors.set(key,new Set());
            for (const name of others) if (name!==key) neighbors.get(key).add(name);
        }
        for (const member of rows) if (member.static_calls) {
            const names = member.static_calls.map(c=>c.name);
            link(member.name,names);
            link(member.name.split('.')[0],names);
            for (const name of names) link(name,names);
        }
        for (const {inputs,outputs} of Object.values(typeEdges)) {
            if (inputs.length+outputs.length>12) continue;
            for (const consumer of inputs) link(consumer,outputs);
            for (const producer of outputs) link(producer,inputs);
        }
        for (const [row,examples] of groups) {
            const owner = row.name.split('.')[0], related = neighbors.get(row.name);
            function weight(peer) {
                if (peer===row) return 0;
                return (related?.has(peer.name) ? 6 : 0) + (peer.name.startsWith(owner+'.') ? 2 : 0) +
                    (peer.effect ? 1 : 0) + 1/groups.get(peer).length;
            }
            const score = ({sites}) => [...sites.keys()].reduce((n,r)=>n+weight(r),0) / Math.sqrt(sites.size);
            const best = examples.sort((a,b)=>score(b)-score(a) || a.sites.size-b.sites.size)[0];
            const peers = [...best.sites.keys()].filter(r=>r!==row);
            peers.sort((a,b)=>weight(b)-weight(a));
            row.test_site = {source:best.source,line:best.line,also_calls:peers.slice(0,4).map(r=>r.name)};
        }
    }
    return {rows, settings, typeEdges, version:ts.version, nativeNames:[...seen]};
};
