// Bind project uses to the same declaration coordinates as api_index. Never execute project code.
const path = require('node:path');
const relative = (root, file) => path.relative(root, file.fileName).split(path.sep).join('/');
const key = (file, line, column) => `${file}:${line}:${column}`;

function index(ts, config, root) {
    const project = path.dirname(config);
    const errors = [];
    const parsed = ts.getParsedCommandLineOfConfigFile(config, {noEmit:true},
        {...ts.sys, onUnRecoverableConfigFileDiagnostic: d => errors.push(d)});
    const error = errors[0] || parsed?.errors[0];
    if (error) throw Error(ts.flattenDiagnosticMessageText(error.messageText, ' '));
    const program = ts.createProgram({rootNames:parsed.fileNames, options:parsed.options, projectReferences:parsed.projectReferences});
    const checker = program.getTypeChecker();
    const uses = {};
    let files = 0;
    let imported = false, syntaxErrors = 0;
    for (const file of program.getSourceFiles()) {
        const source = relative(root, file);
        if (source === 'engine/index.ts') imported = true;
        if (file.isDeclarationFile || source.startsWith('engine/')) continue;
        const name = relative(project, file);
        if (name.startsWith('../') || path.isAbsolute(name) || /(^|\/)(node_modules|\.nova)\//.test(name)) continue;
        files++;
        syntaxErrors += program.getSyntacticDiagnostics(file).length;
        const lines = file.text.split(/\r\n?|\n|\u2028|\u2029/);
        function add(node, declaration, role) {
            const src = declaration.getSourceFile(), origin = relative(root, src);
            if (!origin.startsWith('engine/') && origin !== 'engine/bindings/generated/nova-native.d.ts') return;
            const at = src.getLineAndCharacterOfPosition(declaration.getStart(src));
            const id = key(origin, at.line + 1, at.character + 1);
            const {line,character} = file.getLineAndCharacterOfPosition(node.getStart(file));
            const text = lines[line], start = Math.max(0, character - 72);
            const bucket = uses[id] ??= {total:0, examples:[]};
            bucket.total++;
            // Keep runtime expressions ahead of imports and type-only uses, even in large projects.
            const rank = role === 'import' || role === 'type' ? 1 : 0;
            if (bucket.examples.length >= 3 && rank >= bucket.examples[2].rank) return;
            if (bucket.examples.some(item => item.path === name && item.line === line+1 && item.rank <= rank)) return;
            bucket.examples.push({path:name, line:line+1, column:character+1, role, rank,
                text:text.slice(start, start+220).trim(), truncated:start>0 || text.length>220});
            bucket.examples.sort((a,b) => a.rank-b.rank);
            bucket.examples.length = Math.min(3,bucket.examples.length);
        }
        function visit(node) {
            const p = node.parent;
            if (ts.isIdentifier(node) || (ts.isStringLiteral(node) && ts.isElementAccessExpression(p) && p.argumentExpression === node)) {
                if (ts.isImportSpecifier(p) && p.propertyName === node) return;
                let symbol = checker.getSymbolAtLocation(node);
                if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
                // A union of unrelated properties cannot establish a unique origin.
                const declarations = symbol?.declarations;
                if (declarations?.length && declarations.every(d => d.parent === declarations[0].parent)) {
                    const expr = (ts.isPropertyAccessExpression(p) && p.name === node) ||
                        (ts.isElementAccessExpression(p) && p.argumentExpression === node) ? p : node;
                    const owner = expr.parent;
                    const construct = ts.isNewExpression(owner) && owner.expression === expr;
                    const role = ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) ? 'import' :
                        construct ? 'new' : ts.isCallExpression(owner) && owner.expression === expr ? 'call' :
                        ts.isTypeNode(owner) ? 'type' : 'reference';
                    add(node, declarations[0], role);
                    if (construct) {
                        const ctor = checker.getResolvedSignature(owner)?.getDeclaration();
                        if (ctor && ts.isConstructorDeclaration(ctor)) add(node, ctor, 'new');
                    }
                }
            }
            ts.forEachChild(node, visit);
        }
        visit(file);
    }
    return {uses, files, imported, syntaxErrors};
}

function select(index, rows, result, phrase) {
    const exact = rows.filter(row => row.name === phrase);
    const selected = exact.length ? exact : [...result.matches, ...(result.semantic?.suggestions || [])].slice(0,5);
    const seen = new Set(), hits = [];
    for (const item of selected) {
        const row = exact.length ? item : rows.find(r => r.name === item.name && r.source === item.source && r.line === item.line);
        if (!row) continue;
        const id = key(row.source,row.line,row.column), bucket = index.uses[id];
        if (!bucket || seen.has(id)) continue;
        seen.add(id);
        hits.push({declaration:{name:row.name,path:row.source,line:row.line,column:row.column}, total:bucket.total,
            examples:bucket.examples.map(({rank,...use}) => use)});
    }
    return {status:index.syntaxErrors ? 'partial' : hits.length ? 'resolved' : 'no-reference',
        scope:'Static declaration identity in project tsconfig. No type validation or execution implied.',
        files:index.files, uses_engine_entry:index.imported, syntax_errors:index.syntaxErrors, hits};
}
// At handoff, recover actual use sites by compiler identity, even after renamed imports.
// Imports, type annotations and text matches alone never count as uses.
function usage(index, rows, names, all) {
    const sites = [], seen = new Set(), focus = new Set(names);
    for (const row of rows) {
        if (names.length && !focus.has(row.name) && !focus.has(row.name.split('.')[0])) continue;
        const id = key(row.source,row.line,row.column);
        if (seen.has(id)) continue;
        const entry = index.uses[id]?.examples.find(item => item.rank === 0);
        if (!entry || (entry.role === 'new' && row.name.endsWith('.constructor') && !focus.has(row.name))) continue;
        seen.add(id);
        sites.push({name:row.name, path:entry.path, line:entry.line, role:entry.role});
    }
    sites.sort((a,b) => a.path.localeCompare(b.path) || a.line-b.line || a.name.localeCompare(b.name));
    // Elide receiver-only references (input, input.actions) if the same line already shows the member.
    const receivers = new Set();
    for (const {name,path,line} of sites) {
        for (let dot = name.lastIndexOf('.'); dot >= 0; dot = name.lastIndexOf('.',dot-1))
            receivers.add(`${path}:${line}:${name.slice(0,dot)}`);
    }
    const active = sites.filter(s => s.role !== 'reference' || !receivers.has(`${s.path}:${s.line}:${s.name}`));
    const selected = all ? active : active.slice(0,24);
    return {status:index.syntaxErrors || !index.imported ? 'partial' : 'ok', files:index.files,
        uses_engine_entry:index.imported, syntax_errors:index.syntaxErrors, total:active.length,
        sites:selected, omitted:active.length-selected.length};
}
// Match inherited declarations by compiler coordinates. A constructor is a useful
// inspection site for an implicit default, never evidence that the member was set.
function bindCandidates(index, rows) {
    const byName = new Map(), constructors = new Map();
    const identity = r => key(r.source,r.line,r.column);
    const site = (row, role) => row && index.uses[identity(row)]?.examples.find(e => !e.rank && (!role || e.role === role));
    for (const row of rows) {
        byName.set(row.name,row);
        if (row.kind !== 'ClassDeclaration') continue;
        const use = site(row,'new');
        if (use) constructors.set(row.name,use);
    }
    const owners = new Map();
    for (const row of rows) {
        const owner = row.name.split('.')[0];
        if (constructors.has(owner) && row.kind === 'PropertyDeclaration' && !owners.has(identity(row))) owners.set(identity(row),owner);
    }
    return hit => {
        const row = byName.get(hit.name);
        if (!row || row.source !== hit.source) return;
        const owner = owners.get(identity(row));
        const direct = site(row);
        const use = direct || constructors.get(owner);
        if (!use) return;
        hit.project_site = {path:use.path, line:use.line, role:use.role};
        if (!direct) hit.project_site.owner_only = owner;
    };
}
module.exports = {index,select,usage,bindCandidates};
