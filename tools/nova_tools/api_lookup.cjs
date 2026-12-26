// Resolve compact API cards from Nova's checked public TypeScript module.
const fs = require("node:fs");
const path = require("node:path");
// The index is disposable, local to this engine copy and never a second source of API declarations.
const crypto = require("node:crypto");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const rootPath = path.resolve(input.repoRoot);
const references = text => [...new Set(text.match(/[A-Za-z_$][\w$]*/g) || [])];
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const compiler = path.resolve(process.argv[2]);
function fingerprint(file) {
    try { return hash(fs.readFileSync(file)); } catch { return null; }
}
function kind(file) {
    const stat = fs.statSync(file, {throwIfNoEntry:false});
    return stat?.isDirectory() ? "dir" : stat?.isFile() ? "file" : "missing";
}
function load(cache, indexer, config, build) {
    function current(manifest) {
        return manifest.root === rootPath && manifest.entry === input.entry && manifest.tsconfig === config &&
            manifest.compiler === compiler && manifest.node === process.version && manifest.indexer === indexer &&
            manifest.files.every(([file, digest]) => fingerprint(file) === digest) &&
            manifest.probes.every(([file, type]) => kind(file) === type) &&
            manifest.scans.every(([args, names]) => JSON.stringify(require(compiler).sys.readDirectory(
                ...args.map(a => a === null ? undefined : a))) === names);
    }
    try {
        const text = fs.readFileSync(cache, "utf8"), body = text.slice(65);
        if (hash(body) === text.slice(0,64)) {
            const {manifest, index} = JSON.parse(body);
            if (current(manifest)) return index;
        }
    } catch { /* absent, partial or unreadable cache: compile directly */ }
    const files = new Map([__filename, indexer, compiler].map(file => [file,fingerprint(file)]));
    const probes = new Map();
    const ts = require(compiler), originals = {}, scans = [];
    for (const key of ["readFile", "fileExists", "directoryExists", "readDirectory"]) {
        const original = originals[key] = ts.sys[key];
        ts.sys[key] = (name, ...args) => {
            if (key === "readDirectory") {
                const names = original(name, ...args);
                scans.push([[name, ...args], JSON.stringify(names)]);
                return names;
            }
            const file = path.resolve(name);
            if (key === "readFile") {
                if (!files.has(file)) files.set(file, fingerprint(file));
            } else if (!probes.has(file)) probes.set(file, kind(file));
            return original(name, ...args);
        };
    }
    let index;
    try { index = build(require(indexer), ts); }
    finally { Object.assign(ts.sys, originals); }
    const temp = `${cache}.${process.pid}.tmp`;
    try {
        const manifest = {root:rootPath, entry:input.entry, tsconfig:config, compiler, indexer, scans,
            node:process.version, files:[...files], probes:[...probes]};
        if (current(manifest)) {
            fs.mkdirSync(path.dirname(cache), {recursive:true});
            const body = JSON.stringify({manifest, index});
            fs.writeFileSync(temp, hash(body) + "\n" + body);
            fs.renameSync(temp, cache);
        }
    } catch { /* read-only runtime or competing writer */ }
    finally { try { fs.unlinkSync(temp); } catch {} }
    return index;
}
const {rows, settings, version, nativeNames} = load(path.join(rootPath, "build/cache/api.idx"),
    require.resolve("./api_index.cjs"), input.tsconfig, (build, ts) => build(ts, input, rootPath, references));
const renderPath = "nova.json.render";
const settingByName = new Map(settings.map(row => [row.name, row]));
if (input.discovery) {
    const existing = new Set(input.discovery.map(row => row.name));
    for (const {doc, ...row} of settings) {
        if (!existing.has(row.name)) input.discovery.push({...row, summary:doc.split(/\r?\n/)[0].slice(0,180)});
    }
}
const seen = new Set(nativeNames), roots = new Set(rows.filter(r => !r.name.includes(".") && !seen.has(r.name)).map(r => r.name));
function group(row) {
    if (row.module === "nova-native") return row.module;
    const source = row.source.endsWith(".d.ts") ? byName.get(row.name.split(".")[0]).source : row.source;
    const relative = source.replace(/^lib\/nova\//, "").replace(/\.ts$/, "");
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
        scope: "nova-root-exports", typescript_version: version};
}
const byName = new Map(rows.map(r => [r.name, r]));
const ownerOf = name => name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : "";
const children = new Map();
for (const row of rows) {
    const name = ownerOf(row.name);
    if (!children.has(name)) children.set(name, []);
    children.get(name).push(row);
}
function detail(row) {
    const related = references(row.signature).filter(n => n !== row.name && (seen.has(n) || (roots.has(n) && /^[A-Z]/.test(n))));
    // Follow declaration-local JSDoc links only when the target is actually queryable.
    for (const [, name] of row.doc.matchAll(/\{@link(?:code|plain)?\s+([\w$.]+)(?=[\s|}])/g)) {
        if (name !== row.name && byName.has(name) && !related.includes(name)) related.push(name);
    }
    const owner = ownerOf(row.name), fields = children.get(row.name) || [];
    const next = {module:["api", "--module", group(row)], source:["api", "search", row.name, "--source"]};
    if (row.name === "InputEvent" || group(row) === "input") next.replay = ["run", "input", "-h", "--json"];
    const result = {...row, related, next};
    if (row.type_users?.length) next.type_users = ["api", "batch", ...row.type_users.slice(0, input.batchLimit)];
    if (row.settings) next.config = ["api", row.settings[0]];
    if (row.kind === "InterfaceDeclaration" && fields.length <= 12) {
        const types = new Map();
        for (const item of [row, ...fields]) {
            for (const type of item.local_types || []) types.set(`${type.source}:${type.line}:${type.name}`,type);
            if (item.local_types_truncated || types.size > 8) result.local_types_truncated = true;
        }
        if (types.size) result.local_types = [...types.values()].slice(0,8);
    }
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
    for (let start = 0; start < related.length; start += input.batchLimit) {
        const key = start ? `related_${1 + start/input.batchLimit}` : "related";
        next[key] = ["api", "batch", ...related.slice(start, start+input.batchLimit)];
    }
    if (row.kind === "InterfaceDeclaration") {
        if (fields.length <= 24) result.members = fields.map(r => r.name.slice(row.name.length + 1));
        if (fields.length <= 12) result.fields = fields.map(r => ({signature:r.signature, doc:r.doc}));
    }
    return result;
}
const hints = {"碰撞":"collision", "水波":"ocean", "灯光":"light", "光照":"light", "动画":"animation",
    "物理":"physics", "输入":"input", "声音":"audio", "材质":"material", "渲染":"render", "相机":"camera", lighting:"light"};
// A declaration can contain a compound word split by other words in the request, or vice versa.
// Return literal evidence only. Never join across punctuation or match a single Han character.
function fragments(q, term) {
    if (q.includes(term)) return [term];
    const chars = [...term], parts = [];
    for (let i = 0; i + 1 < chars.length; i++) {
        let piece = chars[i] + chars[i+1];
        if (!q.includes(piece)) continue;
        let end = i + 2;
        while (end < chars.length && q.includes(piece + chars[end])) piece += chars[end++];
        parts.push(piece);
        i = end - 2;
    }
    return parts;
}
function partialHits(q, pool) {
    const aliases = Object.entries(hints).filter(([key]) => /\p{Script=Han}/u.test(key) && q.includes(key));
    const candidates = [], locations = new Set(), supported = new Set();
    for (const row of [...pool, ...(input.discovery || [])]) {
        if (row.qualified_only || (row.module === "nova-native" && !row.type_users && input.module !== "nova-native")) continue;
        const terms = (row.doc || row.summary || "").match(/\p{Script=Han}{2,}/gu) || [];
        for (const [key, name] of aliases) if (row.name.toLowerCase() === name) terms.push(key);
        if (!terms.length) continue;
        if (row.name.endsWith(".constructor") && byName.get(ownerOf(row.name))?.doc === row.doc) continue;
        const parts = [...new Set(terms.flatMap(t => fragments(q,t)))];
        if (!parts.length) continue;
        const location = `${row.source}:${row.line}:${row.name.split(".").at(-1)}`;
        if (locations.has(location)) continue;
        locations.add(location);
        const matched = parts.filter(t => !parts.some(other => other !== t && other.includes(t)));
        const score = matched.reduce((n,t) => n + t.length ** 2 + Number(terms.includes(t)), 0);
        const weak = matched.length === 1 && !terms.includes(matched[0]);
        if (!weak) for (const t of matched) supported.add(t);
        candidates.push({row, matched, score, weak});
    }
    // A two-character fragment of a longer term is weak evidence when a whole
    // term already matches. Retain longer and multi-term routes for disambiguation.
    return candidates.filter(({matched, weak}) => !weak || (!supported.has(matched[0]) &&
        (!supported.size || [...matched[0]].length > 2)));
}
const headline = row => (row.doc || row.summary || "").split(/\r?\n|(?<=[.!?])\s/)[0];
const nameWords = row => row.name.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll(".", " ").toLowerCase();

// When the visible declaration already covers the entire query, avoid suggestions
// driven by just one generic word. Keep semantic fallback on partial matches.
function coversQuery(row, tokens, terms) {
    const summary = headline(row).slice(0, 180).toLowerCase();
    const words = (nameWords(row) + " " + summary).match(/[\p{L}\p{N}_$]+/gu) || [];
    return tokens.every(t => terms.has(t) ? summary.includes(t) : words.includes(t) || words.includes(t + "s"));
}
// Keep vector suggestions separate from literal evidence. A similarity score
// cannot establish that an API exists, satisfies a constraint or was executed.
let vectors;
function semantic(text, scored, base, limit, covered) {
    try {
        if (!vectors) vectors = require('./api_vectors.cjs').create(rootPath,
            [...rows.filter(r => r.module !== 'nova-native' || r.type_users), ...(input.discovery || []).filter(r => !r.qualified_only && (r.kind !== "option" || r.summary))]);
        const {nearest, ...info} = vectors;
        base.semantic = info;
        if (!nearest) return;
        const {ranked, symbol} = nearest(text);
        if (text.length > 1024) info.truncated = true;
        const matches = new Map(scored.map(m => [m.row, m]));
        info.suggestions = [];
        const cutoff = Math.max(0.45, (ranked[0]?.score ?? 0) - 0.1);
        const suggestions = !covered && (!scored.length || base.partial || /\s/.test(text));
        for (const {row, score, via} of ranked) {
            const match = matches.get(row);
            if (match) {
                match.similarity = Number(score.toFixed(3));
                continue;
            }
            // Weak associations stay out of the output. Limit alternatives
            // to a small neighborhood of the strongest candidate.
            if (score < cutoff || info.suggestions.length >= Math.min(3, limit)) continue;
            if (!suggestions) continue;
            add(row, via, score);
        }
        if (symbol && symbol.score >= cutoff && !matches.has(symbol.row) && info.suggestions.length < limit &&
            suggestions && !info.suggestions.some(s => s.name === symbol.row.name)) {
            add(symbol.row, symbol.via, symbol.score);
        }
        function add(row, via, score) {
            info.suggestions.push({name:row.name, via, similarity:Number(score.toFixed(3)),
                lookup_args:row.lookup_args || ['api', row.name], source:row.source, line:row.line,
                summary:headline(row).slice(0, 150)});
        }
    } catch (error) {
        base.semantic = {status:'unavailable', reason:error.message.slice(0, 220)};
    }
}
function query(text) {
    const raw = text.trim();
    if (!input.module && !input.members && (raw === renderPath || raw.startsWith(renderPath + "."))) {
        const field = settingByName.get(raw);
        const base = {query:raw, scope:"render-script", mode:"project-config"};
        if (field) {
            const next = {section:["api", ownerOf(raw)]};
            if (field.member) next.declaration = ["api", field.member];
            return {...base, total:1, field:raw.slice("nova.json.".length), binding:field, next};
        }
        const fields = [...new Set(settings.filter(r => r.name.startsWith(raw + "."))
            .map(r => r.name.slice(raw.length+1).split(".")[0]))].sort();
        const parent = ownerOf(raw);
        const section = fields.length || settings.some(r => ownerOf(r.name) === parent) ? parent : renderPath;
        return {...base, total:fields.length, script_fields:fields, next:{section:["api", section]}};
    }
    const explicit = /^search(?:\s|$)/i.test(raw);
    const phrase = raw.replace(/^search(?:\s+|$)/i, "");
    const q = phrase.toLowerCase();
    const pool = input.members ? (children.get(input.members) || []) : input.module ? rows.filter(r => group(r) === input.module) : rows;
    let matches = explicit ? [] : pool.filter(r => r.name === phrase);
    if (!explicit && !matches.length) matches = pool.filter(r => r.name.toLowerCase() === q);
    const scope = seen.has(input.members) || matches.some(r => r.module === "nova-native") || input.module === "nova-native" ? "nova-native-types" : "nova-root-exports";
    const base = {query: raw, scope, typescript_version: version};
    if (matches.length) return {...base, mode:"exact", total: matches.length, matches:matches.map(detail)};
    const search = explicit || /\p{Script=Han}/u.test(q);
    if (!search && phrase.includes(".") && children.has(ownerOf(phrase))) {
        return {...base, mode:"search", total:0, matches:[], next:{members:["api", "--members", ownerOf(phrase)]}};
    }
    // Pasted assignments, command-qualified keys and hyphenated option names
    // are unambiguous syntax. Do not scatter their parts across unrelated APIs.
    const syntax = search && input.discovery && q.match(/^(?:([\w-]+)[.\s]+)?(?:--)?([\w-]+)(=.*)?$/u);
    const direct = syntax && (syntax[1] || syntax[2].includes('-') || syntax[3] || q.startsWith('--')) ?
        input.discovery.filter(r => r.kind === 'option' && (syntax[1] ? r.name === `${syntax[1]}.${syntax[2]}` :
            !r.qualified_only && r.name.endsWith(`.${syntax[2]}`))) : [];
    const tokens = direct.length ? [syntax[2]] : (q.match(/[\p{L}\p{N}_$]+/gu) || []).map(t => Object.hasOwn(hints,t) ? hints[t] : t);
    // A standalone Han term in a contract is more specific than the same
    // characters inside a longer compound. Use the same weight on both surfaces.
    const terms = new Map(tokens.filter(t => /^\p{Script=Han}+$/u.test(t))
        .map(t => [t, new RegExp(`(?:^|[^\\p{Script=Han}])${t}(?!\\p{Script=Han})`, 'u')]));
    const docScore = (doc, t, weight) => !doc.includes(t) ? 0 : terms.get(t)?.test(doc) ? 7 : weight;
    const scored = [], locations = new Set();
    for (const row of direct.length ? [] : pool) {
        if (row.module === "nova-native" && input.module !== "nova-native" && !input.members &&
            (!search || (!row.type_users && row.name.toLowerCase() !== q))) continue;
        if (!input.members && !tokens.length && (phrase || !input.module || row.name.includes("."))) continue;
        const name = row.name.toLowerCase(), leaf = name.split(".").at(-1);
        const signature = row.signature.toLowerCase(), doc = row.doc.toLowerCase();
        const scores = tokens.map(t => leaf === t ? 32 : leaf.startsWith(t) ? 14 : leaf.includes(t) ? 10 :
            name.includes(t) ? 7 : signature.includes(t) ? 4 : docScore(doc, t, 1));
        if (scores.includes(0)) continue;
        const location = `${row.source}:${row.line}:${leaf}`;
        if (search && locations.has(location)) continue;
        locations.add(location);
        const rootMatch = !row.name.includes(".") && tokens.some(t => leaf.includes(t));
        const concrete = row.kind === "ClassDeclaration" || row.kind === "FunctionDeclaration";
        scored.push({row, score:scores.reduce((a,b) => a+b,0) + (rootMatch && concrete ? 9 : 0)});
    }
    if (search && tokens.length && input.discovery) {
        base.scope = "nova-public";
        for (const row of direct.length ? direct : input.discovery) {
            if (direct.length) { scored.push({row, score:1}); continue; }
            const name = row.name.toLowerCase(), doc = row.summary.toLowerCase(), signature = (row.signature || "").toLowerCase();
            if (row.kind === 'option') {
                if (row.qualified_only) continue;
                const score = name.endsWith('.' + q) ? 30 : docScore(doc, q, 5);
                if (score) scored.push({row, score});
                continue;
            }
            const scores = tokens.map(t => name === t ? 36 : name.split(".").includes(t) ? 15 : name.includes(t) ? 8 :
                docScore(doc, t, 6) || (signature.includes(t) ? 4 : 0));
            if (!scores.includes(0)) scored.push({row, score:scores.reduce((a,b) => a+b,0)});
        }
    }
    if (!scored.length && !input.members && /\p{Script=Han}/u.test(q)) {
        scored.push(...partialHits(q, pool));
        if (scored.length) base.partial = true;
    }
    const offset = input.offset ?? 0, limit = input.limit ?? 20;
    // Preserve exact qualified names. Also recognize a complete spaced spelling ("rigid body").
    // Use a visible phrase as a tie-breaker before similarity, even when vectors are disabled.
    const multi = search && tokens.length > 1 && !base.partial;
    for (const hit of scored) {
        const row = hit.row;
        hit.exact = row.name.toLowerCase() === q || (row.kind === "control" && row.name.slice(4) === q) ? 2 :
            multi && nameWords(row) === q ? 1 : 0;
        hit.phrase = Number(multi && headline(row).slice(0, 180).toLowerCase().includes(q));
    }
    if (search && tokens.length && !direct.length && !input.module && !input.members) {
        const covered = multi && scored.some(({row}) => coversQuery(row, tokens, terms));
        semantic(phrase, scored, base, limit, covered);
    }
    scored.sort((a,b) => b.exact - a.exact || b.score - a.score || b.phrase - a.phrase ||
        (b.similarity || 0) - (a.similarity || 0) || a.row.name.localeCompare(b.row.name));
    matches = scored.slice(offset, offset + limit).map(({row,matched,similarity}) => row.lookup_args ? {...row,qualified_only:undefined,matched,similarity} : ({
        matched, similarity, type_users:row.type_users?.slice(0,3),
        lookup_args: ["api", row.name], name: row.name, kind: row.kind, module: row.module, source: row.source, line: row.line,
        signature: row.signature.length > 400 ? row.signature.slice(0,397) + "..." : row.signature,
        signature_truncated: row.signature.length > 400,
        summary: headline(row).slice(0,180)
    }));
    const next_offset = offset + limit < scored.length ? offset + limit : null;
    const next = {catalog:["api"]};
    if (phrase && !input.module && !input.members) next.source = ["api", "search", phrase, "--source"];
    if (matches.length && matches[0].name === phrase && byName.has(phrase)) {
        const types = references(byName.get(phrase).signature).filter(name => name !== phrase && /^[A-Z]/.test(name) && roots.has(name));
        if (types.length) matches[0].related_types = types.slice(0,3);
    }
    if (next_offset !== null) next.page = ["api", ...(input.module ? ["--module", input.module] : []),
        ...(input.members ? ["--members", input.members] : []), ...(raw ? raw.split(/\s+/) : []),
        "--offset", String(next_offset), "--limit", String(limit)];
    if (!matches.length && !base.semantic?.suggestions?.length) {
        base.modules = Object.keys(catalog().modules);
    }
    return {...base, mode:input.members ? "members" : "search", total:scored.length, offset, limit, tokens, matches, next_offset, next};
}
let result;
if (Array.isArray(input.query)) {
    result = {mode:"batch", results:input.query.map(query)};
} else result = input.query || input.module || input.members ? query(input.query || "") : catalog();
if (input.project && result.mode === "search") {
    try {
        const config = path.join(input.project, "tsconfig.json");
        const indexer = require.resolve("./api_references.cjs");
        const uses = load(path.join(input.project, ".nova/cache/api.refs"), indexer, config,
            (build, ts) => build.index(ts, config, rootPath));
        result.references = require(indexer).select(uses, rows, result, input.query.slice(7));
    } catch (error) {
        result.references = {status:"unavailable", reason:error.message.slice(0,240)};
    }
}
process.stdout.write(JSON.stringify(result));
