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
const {rows, settings, version, nativeNames, typeEdges} = load(path.join(rootPath, "build/cache/api.idx"),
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
    const relative = source.replace(/^engine\//, "").replace(/\.ts$/, "");
    return relative.split("/")[0];
}
// A type or one of its fields can lead back to a consumer. An operation can
// lead to other stages sharing its declared types. Prefer specific, low-degree edges.
function connections(row) {
    const links = [];
    for (const [type,{inputs,outputs}] of Object.entries(typeEdges)) {
        const owner = row.name.split('.')[0] === type;
        const to = owner || outputs.includes(row.name), from = owner || inputs.includes(row.name);
        if (!to && !from) continue;
        const add = (names,role) => {
            if (!names.length || (!owner && names.length > 12)) return;
            const others = names.filter(name=>name!==row.name && byName.has(name));
            if (others.length) links.push({type,role,entries:others.slice(0,4),total:others.length});
        };
        if (to) add(inputs,'parameter');
        if (from) add(outputs,'return');
    }
    return links.sort((a,b)=>a.total-b.total).slice(0,4);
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
function linkedObserver(doc = "") {
    for (const [, name] of doc.matchAll(/\{@link(?:code|plain)?\s+(ctl\.[\w.]+)(?=[\s|}])/g)) {
        const target = publicRows.get(name);
        if (target?.kind === 'control' && target.readOnly) return name;
    }
}
// Both short discovery cards and full contracts follow the same live declaration edges.
function outgoingLinks(row) {
    const links = new Set();
    for (const [, name] of (row.doc || '').matchAll(/\{@link(?:code|plain)?\s+([\w$.]+)(?=[\s|}])/g)) {
        if (name !== row.name && byName.has(name)) links.add(name);
    }
    return [...links];
}
// A result often has no outgoing links. Recover the operations that explicitly
// cite it, without treating a citation as runtime evidence or a type binding.
let incoming;
function declarationLinks(row) {
    const direct = outgoingLinks(row);
    if (!byName.has(row.name)) return direct;
    if (!incoming) {
        incoming = new Map();
        // The index puts declarations before inherited views of the same site.
        for (const source of rows) {
            if (source.name.endsWith('.constructor') && source.doc === byName.get(ownerOf(source.name))?.doc) continue;
            for (const name of outgoingLinks(source)) {
                if (!incoming.has(name)) incoming.set(name, new Map());
                const sites = incoming.get(name), site = `${source.source}:${source.line}:${source.column}`;
                if (!sites.has(site)) sites.set(site, source.name);
            }
        }
    }
    return [...new Set([...direct, ...(incoming.get(row.name)?.values() || [])])];
}
function detail(row) {
    const related = references(row.signature).filter(n => n !== row.name && (seen.has(n) || (roots.has(n) && /^[A-Z]/.test(n))));
    for (const name of declarationLinks(row)) if (!related.includes(name)) related.push(name);
    const owner = ownerOf(row.name), fields = children.get(row.name) || [];
    const next = {module:["api", "--module", group(row)], source:["api", row.name, "--source"]};
    if (row.name === "InputEvent" || group(row) === "input") next.replay = ["run", "input", "-h", "--json"];
    const observation = linkedObserver(row.doc);
    if (observation) next.observe = publicRows.get(observation).lookup_args;
    const result = {...row, related, next};
    // Inline compact option records at their point of use, retaining the full declarations as authority.
    const inputs = {};
    let budget = 720;
    for (const name of related) {
        if (!typeEdges[name]?.inputs.includes(row.name)) continue;
        const fields = children.get(name);
        if (!fields?.length || byName.get(name)?.kind !== 'InterfaceDeclaration') continue;
        const shape = fields.map(r => r.signature).join(' | ');
        if (shape.length <= budget) {
            inputs[name] = shape;
            budget -= shape.length;
        }
    }
    if (Object.keys(inputs).length) result.parameter_fields = inputs;
    const calls = [...new Set([...(row.static_calls || []).map(site=>site.name), ...(row.test_site?.also_calls || [])])];
    if (calls.length) next.calls = ['api',...calls.slice(0,input.batchLimit)];
    const ports = connections(row);
    if (ports.length) {
        result.signature_links = ports;
        next.connected = ["api", ...new Set(ports.flatMap(p=>p.entries))];
    }
    if (row.type_users?.length) next.type_users = ["api", ...row.type_users.slice(0, input.batchLimit)];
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
        if (row.kind !== "InterfaceDeclaration" || fields.length > 24)
            result.member_names = fields.map(r => r.name.slice(row.name.length + 1)).join(' ');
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
        next[key] = ["api", ...related.slice(start, start+input.batchLimit)];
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
// Command bindings can share a source file and leaf name (e.g. ctl.*.get) without
// sharing a declaration. Only deduplicate inherited TS members by source location.
const locationOf = row => row.lookup_args ? row.name : `${row.source}:${row.line}:${row.name.split('.').at(-1)}`;
const wordBoundaries = new Intl.Segmenter('zh', {granularity:'word'});
function partialHits(q, pool, evidence) {
    // A two-character substring can straddle two unrelated words. Only reject
    // isolated evidence when the fragment splits a word across a boundary.
    const interior = new Set();
    for (const {index, segment} of wordBoundaries.segment(q))
        for (let i=1; i<segment.length; i++) interior.add(index+i);
    const aliases = Object.entries(hints).filter(([key]) => /\p{Script=Han}/u.test(key) && q.includes(key));
    const candidates = [], locations = new Set(), supported = new Set();
    const long = (q.match(/\p{Script=Han}/gu) || []).length >= 10;
    for (const row of [...pool, ...(input.discovery || [])]) {
        if (row.qualified_only || (row.module === "nova-native" && !row.type_users && input.module !== "nova-native")) continue;
        const terms = (row.doc || row.summary || "").match(/\p{Script=Han}{2,}/gu) || [];
        for (const [key, name] of aliases) if (row.name.toLowerCase() === name) terms.push(key);
        if (!terms.length) continue;
        if (row.name.endsWith(".constructor") && byName.get(ownerOf(row.name))?.doc === row.doc) continue;
        const parts = [...new Set(terms.flatMap(t => fragments(q,t)).map(t => t.replace(/^[的个了]|[的了]$/gu, ""))
            .filter(t => [...t].length >= 2))];
        if (!parts.length) continue;
        const location = locationOf(row);
        if (locations.has(location)) continue;
        locations.add(location);
        const matched = parts.filter(t => !parts.some(other => other !== t && other.includes(t)));
        // A continuous phrase beats the same characters in scattered fragments.
        // Give independent evidence a bonus only across gaps in the request.
        const ordered = matched.slice().sort((a,b) => q.indexOf(a) - q.indexOf(b));
        const score = ordered.reduce((n,t,i) => n + t.length ** 2 + Number(terms.includes(t)) +
            (i && q.indexOf(t) > q.indexOf(ordered[i-1]) + ordered[i-1].length ? 9 : 0), 0);
        if (matched.length === 1 && matched[0].length === 2) {
            const pos = q.indexOf(matched[0]);
            if (!interior.has(pos+1) && (interior.has(pos) || interior.has(pos+2)) && pos === q.lastIndexOf(matched[0])) continue;
        }
        const weak = matched.length === 1 && !terms.includes(matched[0]);
        if (long) evidence.set(row, matched);
        if (long && weak && matched[0].length === 2 && !aliases.some(([key]) => key === matched[0])) continue;
        if (!weak) for (const t of matched) supported.add(t);
        candidates.push({row, matched, score, weak});
    }
    // A two-character fragment of a longer term is weak evidence when a whole
    // term already matches. Retain longer and multi-term routes for disambiguation.
    return candidates.filter(({matched, weak}) => !weak || (!supported.has(matched[0]) &&
        (!supported.size || [...matched[0]].length > 2)));
}
const headline = row => (row.doc || row.summary || "").split(/\r?\n|(?<=[.!?])\s/)[0];
const splitName = name => name.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll(".", " ").toLowerCase();

const nameWords = row => splitName(row.name);

// Long requests rarely use exactly the vocabulary of a declaration. Require at least
// two distinct content words, and count each source location once in term frequencies.
const filler = new Set(("already every need see another two want many own should very " +
    "a about after all along an and are as at be been being by can could do does each even for from get has have how i if in " +
    "into is it its just like make most my of on one only or out over so set than that the their them then there these they this through " +
    "to up use using was what when where which while who whose why will with without would you your").split(" "));
const operation = row => row.kind === "FunctionDeclaration" || row.kind === "MethodDeclaration";
const wordsOf = text => (text.toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => w.length > 1 && !filler.has(w));
let englishIndex;
function coversBinding(row, matched) {
    if (!row.lookup_args) return false;
    const terms = wordsOf(headline(row));
    return terms.length >= 2 && terms.every(w => matched.includes(w));
}
function wordHits(q, evidence) {
    // Repeating a singular and its plural supplies only one concept.
    const unique = new Set(wordsOf(q));
    const words = [...unique].filter(w => !(w.endsWith("s") && unique.has(w.slice(0,-1))));
    if (words.length < 2 || words.length > 32) return [];
    if (!englishIndex) {
        englishIndex = new Map();
        const locations = new Set();
        for (const row of [...rows, ...(input.discovery || [])]) {
            if (row.qualified_only || (row.module === 'nova-native' && !row.type_users) || row.name.endsWith('.constructor')) continue;
            const id = locationOf(row);
            if (locations.has(id)) continue;
            locations.add(id);
            const terms = new Map(wordsOf(nameWords(row) + " " + headline(row).slice(0,180)).map(w => [w, null]));
            // Expose the operation accepting/returning a documented type, even when
            // only the type describes the data. Keep this one hop and disclose it.
            if (operation(row)) {
                for (const type of references(row.signature)) {
                    const target = byName.get(type);
                    if (target?.kind !== "InterfaceDeclaration" || target.module !== row.module) continue;
                    for (const w of wordsOf(splitName(type) + " " + headline(target).slice(0,180))) {
                        if (!terms.has(w)) terms.set(w, type);
                    }
                }
            }
            for (const [term, type] of terms) {
                if (!englishIndex.has(term)) englishIndex.set(term, []);
                englishIndex.get(term).push({row, type});
            }
        }
    }
    const hits = new Map();
    for (const word of words) {
        const alternate = word === 'vertices' ? 'vertex' : word.length > 3 && word.endsWith('s') ? word.slice(0,-1) : word + 's';
        const found = new Map();
        for (const term of [word, alternate]) {
            for (const {row,type} of englishIndex.get(term) || []) {
                if (!found.has(row)) found.set(row, {term,type});
            }
        }
        if (!found.size) continue;
        const weight = Math.log1p(rows.length / found.size);
        for (const [row,{type,term}] of found) {
            if (!hits.has(row)) hits.set(row, {row, matched:[], score:0, rare:false});
            const hit = hits.get(row);
            hit.matched.push(word);
            if (term !== word) (hit.matched_forms ??= {})[word] = term;
            if (type) (hit.via_types ??= {})[word] = type;
            hit.rare ||= found.size * 100 < rows.length;
            const factor = type ? 0.6 : nameWords(row).split(' ').includes(term) ? 1.25 : 1;
            hit.score += weight * factor * (word === term ? 1 : 0.8);
        }
    }
    for (const hit of hits.values()) {
        const direct = hit.matched.filter(w => !hit.via_types?.[w] && !hit.matched_forms?.[w]);
        if (direct.length) evidence.set(hit.row, direct);
    }
    // Two-word hits need direct evidence on the operation or symbol. Do not
    // propagate an interface description to every caller of that type.
    return [...hits.values()].filter(({matched, row, rare, via_types}) => {
        if (via_types && Object.keys(via_types).length === matched.length) return false;
        if (matched.length >= 3) return true;
        if (matched.length < 2) return false;
        // Short bindings may be entirely described by two common words. Require
        // both, even when the rest of the question uses a different vocabulary.
        if (coversBinding(row,matched)) return true;
        if (!rare) return false;
        const names = wordsOf(nameWords(row));
        const phrase = matched.join(" ");
        return words.length <= 5 || matched.some(w => names.includes(w)) ||
            (row.kind === 'control' && matched.every(w => w.length >= 3)) ||
            (operation(row) && !via_types && matched.every(w => w.length >= 4)) ||
            (q.includes(phrase) && headline(row).toLowerCase().includes(phrase));
    }).map(hit => {
        if (operation(hit.row) || hit.row.lookup_args) hit.score *= 1.25;
        if (coversBinding(hit.row,hit.matched)) hit.score *= 2;
        return hit;
    });
}

// When the visible declaration already covers the entire query, avoid suggestions
// driven by just one generic word. Keep semantic fallback on partial matches.
function coversQuery(row, tokens, terms) {
    const summary = headline(row).slice(0, 180).toLowerCase();
    const words = (nameWords(row) + " " + summary).match(/[\p{L}\p{N}_$]+/gu) || [];
    return tokens.every(t => terms.has(t) ? summary.includes(t) : words.includes(t) || words.includes(t + "s"));
}
// Match local concepts independently of the full question. Only count a query fragment once,
// even when the same word is repeated in the name, signature and documentation.
function rankOperations(ranked, matches, evidence, text, similarity) {
    const words = new Set(wordsOf(text)), parts = new Set(words), links = new Map(), candidates = [];
    for (const [chars] of text.matchAll(/\p{Script=Han}{2,}/gu)) {
        for (let i=0; i+1<chars.length; i++) parts.add(chars.slice(i,i+2));
    }
    function bestLink(term) {
        if (links.has(term)) return links.get(term);
        let score = 0, part;
        for (const word of parts) {
            const value = similarity(word,term);
            if (value > score) { score = value; part = word; }
        }
        const link = {part,term,score};
        links.set(term,link);
        return link;
    }
    const best = ranked[0]?.score ?? 0;
    for (const {row, score, name} of ranked) {
        if (matches.has(row) || !operation(row)) continue;
        const owner = byName.get(ownerOf(row.name));
        const anchors = owner ? wordsOf(headline(owner)).filter(w => w.length >= 3 && words.has(w)) : [];
        const terms = evidence.get(row) || [];
        const support = [...new Set([...terms,...anchors])];
        if (Math.max(score,name) < 0.3 && !support.length) continue;
        const aligned = new Map();
        const collect = (value,weight) => {
            for (const term of wordsOf(value)) {
                if (term.length < 3) continue;
                const link = bestLink(term), gain = weight * link.score;
                if (gain >= 0.4 && gain > (aligned.get(link.part)?.gain || 0)) aligned.set(link.part,{...link,gain});
            }
        };
        collect(nameWords(row),1);
        collect(headline(row).slice(0,180),0.8);
        collect(splitName(row.signature.slice(0,180)),0.7);
        const pairs = [...aligned.values()].sort((a,b)=>b.gain-a.gain).slice(0,3);
        const [one,two,three] = pairs.map(p=>p.gain);
        // Require independent evidence on this operation. A single approximate word or a
        // high sentence cosine alone can match unrelated requests in a similar domain.
        const literal = terms.some(t=>/\p{Script=Han}/u.test(t)) && score >= Math.max(0.4,best-0.1);
        const mixed = anchors.length && /\p{Script=Han}/u.test(text) && one >= 0.6;
        const local = one >= 0.65 && two >= 0.45 && Math.max(score,name) >= 0.35 && (support.length || three);
        const context = terms.length && anchors.some(w=>!terms.includes(w)) && one >= 0.6 && Math.max(score,name) >= 0.2;
        const bilingual = terms.some(t=>/\p{Script=Han}/u.test(t)) && score >= 0.35 &&
            pairs.some(p => !terms.some(t=>t.includes(p.part)) && p.gain >= 0.42);
        if (!(literal || mixed || local || context || bilingual)) continue;
        const weight = score + name * 0.5 + Math.min(2,support.length)*0.2 + pairs.reduce((s,p)=>s+p.gain,0)*0.4;
        candidates.push({row,score,name,weight,terms,anchors,pairs});
    }
    return candidates.sort((a,b)=>b.weight-a.weight);
}
// Keep vector suggestions separate from literal evidence. A similarity score
// cannot establish that an API exists, satisfies a constraint or was executed.
let vectors, matchEffects;
function semantic(text, scored, base, limit, covered, evidence) {
    try {
        if (!vectors) vectors = require('./api_vectors.cjs').create(rootPath,
            [...rows.filter(r => r.module !== 'nova-native' || r.type_users), ...(input.discovery || []).filter(r => !r.qualified_only && (r.kind !== "option" || r.summary))]);
        const {nearest, similarity, ...info} = vectors;
        base.semantic = info;
        if (!nearest) return;
        const {ranked, symbol} = nearest(text);
        if (text.length > 1024) info.truncated = true;
        const matches = new Map(scored.map(m => [m.row, m]));
        info.suggestions = [];
        for (const {row,score} of ranked) if (matches.has(row)) matches.get(row).similarity = Number(score.toFixed(3));
        const long = new Set(wordsOf(text)).size >= 4 || (text.match(/\p{Script=Han}/gu) || []).length >= 10;
        const best = ranked[0]?.score ?? 0;
        const weak = !scored.length && wordsOf(text).length >= 2;
        const cutoff = Math.max(weak ? 0.58 : long && !scored.length ? 0.53 : 0.45, best - 0.1);
        const suggestions = !covered && (!scored.length || base.partial || /\s/.test(text));
        if (suggestions && long && (!scored.length || base.partial)) {
            // Long requests dilute the operation name. Keep both cosine scores for each candidate
            // until after matching weak fragments and technical identifiers to that same declaration.
            if (scored.length >= 5) return;
            const context = text.slice(0,256);
            if (context.length < text.length) info.alignment_truncated = true;
            const candidates = rankOperations(ranked, matches, evidence, context, similarity);
            for (const {row,score,name,terms,anchors,pairs} of candidates.slice(0,Math.min(3,limit,5-scored.length))) {
                add(row, 'operation', score);
                const item = info.suggestions.at(-1);
                item.symbol_similarity = Number(name.toFixed(3));
                if (terms.length) item.terms = terms;
                if (anchors.length) item.owner_terms = [...new Set(anchors)];
                if (pairs.length) item.alignment = pairs.map(({part,term})=>[part,term]);
            }
            return;
        }
        for (const {row, score, via} of ranked) {
            if (matches.has(row)) continue;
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
                summary:shortSummary(headline(row), 150)});
        }
    } catch (error) {
        base.semantic = {status:'unavailable', reason:error.message.slice(0, 220)};
    }
}
// Resolve vocabulary against this invocation's index, never against a saved list of APIs.
const publicRows = new Map([...byName, ...(input.discovery || input.controls || []).map(row => [row.name, row])]);
const identifiers = new Map([...publicRows].map(([name, row]) => [name.toLowerCase(), row]));
for (const row of input.discovery || []) {
    if (row.kind === 'control') identifiers.set(row.name.slice(4),row);
}
function identifier(name) {
    return publicRows.get(name) || identifiers.get(name.toLowerCase());
}
function shortSummary(text, budget) {
    const plain = text.trim().replace(/\{@link(?:code|plain)?\s+([^\s|}]+)[^}]*}/g, '$1');
    if (plain.startsWith('@')) return '';
    if (plain.length <= budget) return plain;
    // Prefer a complete word or qualified name. Unsegmented prose still gets the full budget.
    const prefix = plain.slice(0, budget-1).replace(/[\uD800-\uDBFF]$/, '');
    const boundary = prefix.replace(/[\w$.]+$/, '').trimEnd();
    return (boundary.length >= budget/2 ? boundary : prefix.trimEnd()) + '…';
}
function card(row, expanded=false) {
    if (row.lookup_args) return {...row, qualified_only:undefined};
    const doc = row.doc || "";
    // Inline links and literal @ in examples are not block tags.
    const sections = doc.split(/(?:^|\r?\n)\s*(?=@[a-zA-Z])/);
    const example = expanded && sections.find(s=>/^@example\s/.test(s))?.slice(8).trim();
    const summary = expanded ? sections[0] : headline(row);
    const links = input.targets ? declarationLinks(row) : [];
    return {
        name:row.name, kind:row.kind, module:row.module, source:row.source, line:row.line,
        observe: input.targets ? linkedObserver(doc) : undefined,
        lookup_args:["api",row.name], type_users:row.type_users?.slice(0,3),
        test_site:input.targets || input.outcomes ? row.test_site : undefined,
        static_calls:input.targets || input.outcomes ? row.static_calls?.slice(0,3) : undefined,
        signature:row.signature.length > 400 ? row.signature.slice(0,397) + "..." : row.signature,
        signature_truncated:row.signature.length > 400,
        summary:shortSummary(summary, expanded ? 320 : 180),
        related:links.length ? links.slice(0,3) : undefined,
        example:example && example.length <= 300 ? example : undefined
    };
}
function applyPlan(phrase, plan, scored, base) {
    // A qualified identifier inside prose is stronger than an inferred intent. A missing
    // qualified key or error code must not degenerate into hits on its individual words.
    const refs = phrase.match(/\b(?:NV-[\w]+-\d+|[a-z_$][\w$-]*(?:\.[a-z_$][\w$-]*)+)\b/gi) || [];
    const named = refs.map(key => identifier(key)).filter(Boolean);
    const complete = identifier(phrase);
    if (complete) named.unshift(complete);
    const routes = [];
    for (const route of plan?.routes || []) {
        const implementation = route.implementation.filter(name => publicRows.has(name));
        const verification = route.verification.filter(name => publicRows.has(name));
        if (implementation[0] === route.implementation[0] && verification.length)
            routes.push({...route, implementation, verification});
    }
    if (routes.length) base.intents = routes;
    if (!named.length && !routes.length && refs.length && (refs[0] === phrase || /^NV-/i.test(refs[0])) &&
        !scored.some(hit => hit.row.name.startsWith(phrase + '.'))) {
        scored.length = 0;
        base.unresolved = refs;
        return;
    }
    if (!named.length && plan?.ambiguous) base.clarify = plan.ambiguous;
    if (routes.length || named.length) {
        const found = new Map();
        const add = (row,matched,via) => {
            if (!found.has(row)) found.set(row,{row,matched,via,score:1000-found.size});
        };
        for (const row of named) {
            const ref = complete === row ? phrase : refs.find(ref => identifier(ref) === row);
            add(row, [ref], 'identifier');
        }
        for (const role of ['implementation','verification']) {
            for (const route of routes) for (const name of route[role]) add(publicRows.get(name),route.matched,role);
        }
        if (!complete) {
            base.partial = true;
            // Don't mix weak fragments ("自动", "角色", etc.) into an explained route.
            scored.length = 0;
        }
        const other = scored.filter(hit => !found.has(hit.row));
        scored.splice(0,scored.length,...found.values(),...other);
    }
}
// A domain noun alone does not establish the requested action. In particular,
// require evidence for conversion/generation instead of returning a volume or layout control.
const actionWord = phrase => phrase.match(/生成|识别|翻译|转成|转换(?:为)?|合成|提取|预测|\b(?:generat(?:e[ds]?|ing|ion)|recogni\w+|identif(?:y|ies|ied|ying)|translat\w+|convert\w*|predict\w*)\b/i)?.[0];
const broad = new Set('自动 角色 背景 场景 声音 相机 文字 界面 音乐 动画 画面 物体 模型 输入 游戏 追踪 渲染 操作 资源'.split(' '));
function unsupported(phrase, scored, base) {
    // Recheck a single inferred route only when broad clues alone support it.
    // A sentence-wide action must not veto stronger clues or separate clauses.
    if (base.intents && (base.intents.length !== 1 || /[，、,]/.test(phrase) ||
        !base.intents[0].matched.every(term => broad.has(term)) || !actionWord(phrase))) return false;
    if (base.clarify || scored.some(hit => hit.via === 'identifier') || (scored.length && !base.partial)) return false;
    const weak = base.partial && !/移动|旋转|缩放|放大|平移|调整/.test(phrase) && scored.every(hit => hit.matched?.every(term => broad.has(term)));
    if (weak) scored.length = 0;
    const action = actionWord(phrase);
    // An action on one type and the requested operands on another do not
    // establish a conversion. Check the live operation signature and prose.
    if (action && /^[a-z]+$/i.test(action) && base.partial && !base.intents && !/[,，、]/.test(phrase)) {
        const verb = action.toLowerCase();
        const actions = scored.filter(hit=>hit.matched?.includes(verb));
        const operands = scored.filter(hit=>!hit.matched?.includes(verb) && hit.matched?.length >= 2);
        if (actions.length && operands.length && actions.every(hit=>{
            const {row} = hit;
            const terms = normalized(splitName([row.name, row.signature, row.doc || row.summary, row.effect].join(' ')));
            return !hit.matched.some(term=>term !== verb && terms.has(canonical(term))) &&
                !operands.some(other=>other.matched.some(term=>terms.has(canonical(term))));
        })) return true;
    }
    // An unrecognised final word is not a veto on evidence elsewhere in the request.
    // Preserve a coherent group of terms even if the request also contains an unsupported verb.
    const strong = scored.some(hit => hit.matched?.length >= 3 || (operation(hit.row) &&
        hit.matched?.length >= 2 && hit.matched.every(term => /^[a-z]+$/i.test(term))));
    if (action && /^(生成|generat)/i.test(action) && !scored.some(hit =>
        (!hit.via && operation(hit.row) && hit.matched?.length >= 2) ||
        /生成|\bgenerat(?:e[ds]?|ing|ion)\b/i.test(nameWords(hit.row) + ' ' + headline(hit.row)))) return true;
    if (action && !(strong && /^(?:生成|generat|convert)/i.test(action)) && !scored.some(hit => hit.matched?.includes(action.toLowerCase()))) return true;
    if (weak && [...phrase].length >= 6) return true;
    if (scored.some(hit => hit.matched?.length >= 3 || hit.via === 'concepts')) return false;
    const target = phrase.match(/\b(?:via|into|using|with|from|to)\s+([a-z]{4,})[?.!]*$/i)?.[1];
    if (!englishIndex || !/^[a-z][a-z0-9\s'?,.\-]*$/i.test(phrase) || phrase.trim().split(/\s+/).length < 3) return false;
    const unknown = word => !englishIndex.has(word) && !englishIndex.has(word.replace(/s$/, ''));
    if (target && unknown(target.toLowerCase())) return true;
    const words = wordsOf(phrase);
    const missing = words.filter(unknown);
    if (words.length >= 5 && scored.length && scored.every(hit =>
        hit.matched?.every(w => contextWords.has(w)))) return true;
    if (words.length < 3 || !missing.length) return false;
    const coherent = scored.some(({row,matched}) => {
        if (!matched?.length) return false;
        const group = matched.join(' ');
        const terms = wordsOf(headline(row));
        return (phrase.toLowerCase().includes(group) && headline(row).toLowerCase().includes(group)) ||
            (operation(row) && matched.every(w => terms.includes(w)));
    });
    return !coherent && (missing.length * 2 >= words.length || missing.length >= 2);
}
// Normalize independent concepts rather than mapping whole requests to specific results.
// Match a name and its description together. A second, distinct concept must corroborate
// the first, and every expansion must occur in a public declaration or tool binding.
const vocabulary = {
    save:'存档 读档 存盘', slot:'栏位 档位 槽位', list:'列出 列表 enumerate listing',
    wave:'水波 波纹 涟漪', radial:'一圈 环形 圆形', obstacle:'障碍 路障', dynamic:'临时 动态',
    profile:'轮廓 剖面', revolve:'旋转体 旋转成型 绕轴 转一周', world:'世界 全局', local:'本地 局部 自身',
    rectangle:'矩形 长方形', point:'两点 点集 采样点', distance:'间距 距离 间隔',
    compute:'calculate recalculate recompute', resume:'continue',
    scene:'场景', tree:'树形 层级 父子 成树 hierarchy', registered:'登记 注册 exposed', object:'物体 对象',
    time:'时间 耗时 毫秒 milliseconds', paused:'暂停 停住', advance:'前进 往前 单步', frame:'帧',
    recent:'最近 近期 latest', error:'错误 报错 异常 出错 写错', runtime:'运行 running',
    configuration:'配置 config', project:'工程 项目', typescript:'脚本类型 类型检查 ts',
    adapter:'显卡 适配器', select:'选择 指定 切换', height:'高度 高程 地形 heightmap', bake:'烘焙',
    audio:'音频 混音 soundtrack', checks:'断言 校验 fail', parameter:'参数 knob',
    package:'打包 发布 release', exclude:'忽略 排除 omit skip', job:'任务 task worker',
    background:'后台 异步', blank:'empty 空白', simulation:'模拟 仿真', hash:'哈希 指纹 fingerprint', state:'状态',
};
const proseVocabulary = {
    version:'版本 版号', migrate:'迁移 migration 迁移到 升级', read:'读取 读入', write:'写入 写回',
    navigation:'导航 寻路', mesh:'网格', tile:'瓦片 地块', affected:'受影响', walk:'walkable walking 行走',
    target:'目标 destination', agent:'代理 智能体', avoidance:'避让 避开 avoid',
    animation:'动画 motion', joint:'关节', override:'覆盖 接管', layer:'图层 分层',
    hold:'held holding 按住', press:'pressed pressing 按下', released:'松开 抬起',
    ribbon:'strip 飘带 丝带', new:'fresh', drag:'dragging 拖动 拖拽', scroll:'scrolling 滚动',
    camera:'摄像机 相机 镜头 lens', orbit:'环绕 环视', rotate:'旋转 turn', mouse:'鼠标',
    reverb:'混响', listener:'听者 听众', zone:'区域 范围', fade:'淡出 淡入 淡掉',
    velocity:'速度 速率', step:'步进 一步', damping:'阻尼 damped', position:'位置 坐标',
    grid:'网格化 分格 格子', cell:'单元格 分区', load:'加载 载入', unload:'卸载 卸掉',
    budget:'预算 限额', instance:'实例 instanced', transform:'变换', matrix:'矩阵 matrices',
    update:'更新 刷新', index:'编号 索引', material:'材质', share:'共用 共享',
    gpu:'图形处理器', memory:'内存', vram:'显存', pass:'阶段 遍次', performance:'性能 perf',
    benchmark:'基准 baseline bench', seed:'种子', parallel:'并行 并发',
    run:'启动 运行起来 launch', script:'脚本', entry:'入口 startup', icon:'图标',
    distribution:'发行版 shipping', application:'应用程序 executable', debug:'调试 开发版 debugging',
    snapshot:'快照', restore:'恢复 还原', capture:'采集 捕获', shot:'截图 截屏 screenshot',
    video:'视频 movie', once:'一次 单次', before:'之前 以前', change:'更改 修改 改动',
};
const aliases = new Map();
for (const [term,forms] of Object.entries(vocabulary)) {
    for (const form of forms.split(' ')) aliases.set(form,term);
}
const proseAliases = new Map(aliases);
for (const [term,forms] of Object.entries(proseVocabulary)) {
    for (const form of forms.split(' ')) proseAliases.set(form,term);
}
function concepts(text, dictionary=aliases) {
    const found = new Map();
    for (const [form,term] of dictionary) if (/\p{Script=Han}/u.test(form) && text.includes(form)) found.set(term,form);
    const omit = text.match(/\b(?:leave|keep|filter) out\b/i);
    if (omit) found.set('exclude',omit[0]);
    for (const word of wordsOf(text)) {
        const term = dictionary.get(word) || dictionary.get(word.replace(/s$/, ''));
        if (term) found.set(term,word);
    }
    return found;
}
// Canonicalize both sides. Keep the actual token for the evidence card and
// count inflections and aliases only once, even across sentence boundaries.
function canonical(word) {
    const singular = word.replace(/ies$/, 'y').replace(/(ss|ch|sh|x|z)es$/, '$1').replace(/([^sui])s$/, '$1');
    return proseAliases.get(word) || proseAliases.get(singular) || singular;
}
function normalized(text) {
    const result = new Map();
    for (const word of wordsOf(text)) {
        if (/^\d+$/.test(word)) continue;
        const key = canonical(word);
        if (!result.has(key) || word === key) result.set(key,word);
    }
    for (const [key,word] of concepts(text, proseAliases)) if (!result.has(key)) result.set(key,word);
    for (const [pattern,key] of [[/\btak(?:e|es|ing) over\b/i,'override'],[/\b(?:turn|rotate|revolve)(?: \w+){0,3} around\b/i,'orbit'],
        [/\b(?:steer|navigate|go) around\b/i,'avoidance'],
        [/\bput (?:\w+ ){0,3}back\b/i,'restore'],[/截(?:取|一张|个)?[^，。！？]{0,12}图/u,'shot']]) {
        const phrase = text.match(pattern)?.[0];
        if (phrase) result.set(key,phrase);
    }
    return result;
}
const contextWords = new Set(('first last next second still new current same keep given used each other ' +
    'change update remove move moving old copy track room open start end before after around back down once time frame game file value data position object scene ' +
    'number result name type true false call return per within different separate part').split(' '));
let conceptIndex;
function indexConcepts() {
    const locations = new Set(), postings = new Map();
    for (const row of publicRows.values()) {
        if (row.qualified_only || row.kind === 'error' || row.name.endsWith('.constructor') ||
            (row.module === 'nova-native' && !row.type_users)) continue;
        const location = locationOf(row);
        if (locations.has(location)) continue;
        locations.add(location);
        const name = normalized(nameWords(row));
        const description = (row.doc || row.summary || '').split('@example')[0].slice(0,480);
        const signature = operation(row) || row.kind === 'option' ? row.signature || '' : '';
        const terms = normalized(splitName((description + ' ' + signature.slice(0,160)).replace(/\b([A-Z]{2,})s\b/g,'$1')));
        for (const [key,word] of name) terms.set(key,word);
        for (const [key,word] of terms) {
            if (!postings.has(key)) postings.set(key,[]);
            postings.get(key).push({row,word,named:name.has(key)});
        }
    }
    return postings;
}
// For prose, combine independent evidence from the whole request on the
// same declaration. Common contextual words may refine an anchored match.
function proseHits(text, scored, routes) {
    const query = normalized(text);
    if (query.size < 2) return;
    conceptIndex ??= indexConcepts();
    const hits = new Map();
    for (const [key,part] of query) {
        const postings = conceptIndex.get(key);
        if (!postings) continue;
        const specific = !contextWords.has(key), rare = postings.length < rows.length / 100;
        for (const {row,word,named} of postings) {
            if (!hits.has(row)) hits.set(row,{row,pairs:[],score:0,anchors:0,names:0,rare:0});
            const hit = hits.get(row);
            hit.pairs.push([part,word]);
            hit.anchors += Number(specific);
            hit.names += Number(specific && named);
            hit.rare += Number(specific && rare);
            hit.score += Math.log1p(rows.length / postings.length) * (named ? 1.6 : 1) * (specific ? 1 : 0.55);
        }
    }
    const routed = new Set((routes || []).flatMap(r=>r.matched.map(t=>t.toLowerCase())));
    const candidates = [];
    for (const hit of hits.values()) {
        const {row,pairs,anchors,names,rare} = hit;
        if (!rare || anchors < 2) continue;
        if (!names && pairs.length < 3 && rare < 2) continue;
        // Raw word coincidences must still pass the ordinary unknown-word guard.
        if (anchors < 3 && !pairs.some(([part,word])=>part !== word && !contextWords.has(canonical(part)))) continue;
        if (routes) {
            // Preserve the planned entries. Spend remaining slots on evidence outside the route.
            if (!row.lookup_args || scored.some(h=>h.row===row && h.via)) continue;
            const extra = pairs.filter(([part])=>!routed.has(part)).length;
            if (!extra) continue;
            hit.score *= extra / pairs.length;
        }
        if (row.lookup_args && /命令|调试|启动|\b(?:cli|command|console|launch|debugging)\b/i.test(text)) hit.score *= 1.4;
        if (operation(row) || row.lookup_args) hit.score *= 1.25;
        candidates.push(hit);
    }
    candidates.sort((a,b)=>b.score-a.score);
    for (const {row,pairs,score} of candidates.slice(0,3)) {
        const hit = scored.find(h=>h.row===row);
        if ((hit?.via && hit.via !== 'concepts') || hit?.score >= score) continue;
        const matched = [...new Set([...(hit?.matched || []), ...pairs.map(([word])=>word)])];
        const matched_forms = Object.fromEntries(pairs.filter(([word,term])=>word!==term));
        if (hit) Object.assign(hit,{score,matched,matched_forms:{...hit.matched_forms,...matched_forms},via:'concepts'});
        else scored.push({row,matched,matched_forms,score,via:'concepts'});
    }
}
let shortIndex;
function conceptHits(text, scored) {
    const extra = concepts(text);
    if (!extra.size) return;
    const inputWords = new Map(wordsOf(text).map(word => [word,word]));
    for (const [term,word] of extra) {
        inputWords.delete(word);
        inputWords.set(term,word);
    }
    if (inputWords.size < 2) return;
    if (!shortIndex) {
        shortIndex = [];
        const locations = new Set();
        for (const row of [...rows,...input.discovery]) {
            if ((!operation(row) && !row.lookup_args) || row.qualified_only || row.kind === 'error') continue;
            const location = locationOf(row);
            if (locations.has(location)) continue;
            locations.add(location);
            const names = new Set(wordsOf(nameWords(row)));
            const terms = new Set(wordsOf(headline(row).slice(0,180) + ' ' +
                (operation(row) ? splitName(row.signature.slice(0,120)) : '')));
            shortIndex.push({row,names,terms});
        }
    }
    const hits = [];
    for (const {row,names,terms} of shortIndex) {
        const pairs = [];
        let strength = 0;
        for (const [term,word] of inputWords) {
            const direct = names.has(term) || names.has(term + 's');
            if (!direct && !terms.has(term) && !terms.has(term + 's')) continue;
            strength += direct ? 2 : 1;
            pairs.push([word,term]);
        }
        if (pairs.length < 2 || !pairs.some(([word,term]) => word !== term)) continue;
        if (strength < 3 && !row.lookup_args && !pairs.every(([word,term]) => word !== term)) continue;
        if (row.lookup_args && (coversBinding(row,pairs.map(([,term])=>term)) || /命令行|\bcli\b/i.test(text))) strength += 2;
        // Direction matters for inverse transforms and conversion pairs.
        const ordered = pairs.slice().sort(([a],[b]) => text.indexOf(a) - text.indexOf(b));
        const name = nameWords(row);
        if (ordered.length === 2 && name.includes(ordered[0][1] + ' to ' + ordered[1][1])) strength++;
        hits.push({row,pairs,strength});
    }
    hits.sort((a,b)=>b.strength-a.strength);
    for (const {row,pairs,strength} of hits.slice(0,3)) {
        const hit = scored.find(hit => hit.row === row);
        const score = strength * 6;
        if (hit && hit.score >= score) continue;
        const matched_forms = Object.fromEntries(pairs.filter(([word,term])=>word!==term));
        const matched = [...new Set([...(hit?.matched || []), ...pairs.map(([word])=>word)])];
        if (hit) Object.assign(hit,{score,matched,matched_forms:{...hit.matched_forms,...matched_forms},via:'concepts'});
        else scored.push({row,matched,matched_forms,score,via:'concepts'});
    }
}
function sameMember(unresolved) {
    // Show real owners of the exact leaf, never substitute a guessed operation.
    const alternatives = new Map();
    for (const name of unresolved) {
        const leaf = name.split('.').at(-1);
        const sources = new Set(), matches = [];
        for (const row of rows) {
            if (!row.name.endsWith('.'+leaf)) continue;
            const id = `${row.source}:${row.line}:${row.column}`;
            if (sources.has(id)) continue;
            sources.add(id);
            matches.push(row.name);
        }
        if (matches.length && matches.length <= 12) alternatives.set(name,matches);
    }
    return alternatives;
}

function query(text, index=0) {
    const raw = text.trim();
    if (!input.search && !input.module && !input.members && (raw === renderPath || raw.startsWith(renderPath + "."))) {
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
    const explicit = input.search === true;
    const phrase = raw;
    const q = phrase.toLowerCase();
    const pool = input.members ? (children.get(input.members) || []) : input.module ? rows.filter(r => group(r) === input.module) : rows;
    let matches = explicit ? [] : pool.filter(r => r.name === phrase);
    if (!explicit && !matches.length) matches = pool.filter(r => r.name.toLowerCase() === q);
    const scope = seen.has(input.members) || matches.some(r => r.module === "nova-native") || input.module === "nova-native" ? "nova-native-types" : "nova-root-exports";
    const base = {query: raw, scope, typescript_version: version};
    if (matches.length) return {...base, mode:"exact", total: matches.length, matches:matches.map(detail)};
    const search = explicit || /\p{Script=Han}/u.test(q);
    if (!search && phrase.includes(".") && /^[\w$]+(?:\.[\w$]+)+$/.test(phrase)) {
        const alternatives = sameMember([phrase]);
        const next = children.has(ownerOf(phrase)) ? {members:["api", "--members", ownerOf(phrase)]} : {overview:["api"]};
        if (alternatives.size) {
            base.same_member = Object.fromEntries(alternatives);
            next.compare = ["api", ...alternatives.get(phrase)];
        }
        return {...base, mode:"search", total:0, matches:[], next};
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
    const scored = [], locations = new Set(), evidence = new Map();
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
        scored.push(...partialHits(q, pool, evidence));
        if (scored.length) base.partial = true;
    }
    if (!scored.length && explicit && !input.module && !input.members && tokens.length >= 3 && /^[a-z][a-z0-9\s'?,.\-]*$/.test(q)) {
        scored.push(...wordHits(q, evidence));
        if (scored.length) base.partial = true;
    }
    const joint = search && !input.module && !input.members && input.discovery;
    if (joint && !direct.length) applyPlan(phrase, input.plans?.[index], scored, base);
    if (joint && !direct.length && !base.unresolved && !base.clarify && (base.partial || !scored.length)) {
        if (!base.intents) conceptHits(phrase,scored);
        const prose = wordsOf(q).length >= 7 || (q.match(/\p{Script=Han}/gu) || []).length >= 18;
        if (prose && !scored.some(h=>h.via === 'identifier'))
            proseHits(phrase,scored,base.intents);
        if (scored.length) base.partial = true;
    }
    if (joint && !direct.length && !base.unresolved && unsupported(phrase,scored,base)) {
        scored.length = 0;
        // Rejected routes would otherwise still be emitted by task discovery.
        delete base.intents;
        base.insufficient_evidence = true;
    }
    if (!scored.length) delete base.partial;
    const offset = input.offset ?? 0, limit = input.limit ?? 20;
    // Preserve exact qualified names. Also recognize a complete spaced spelling ("rigid body").
    // Use a visible phrase as a tie-breaker before similarity, even when vectors are disabled.
    const multi = search && tokens.length > 1 && !base.partial;
    for (const hit of scored) {
        const row = hit.row;
        hit.exact = row.name === phrase ? 3 : row.name.toLowerCase() === q || (row.kind === "control" && row.name.slice(4) === q) ? 2 :
            multi && nameWords(row) === q ? 1 : 0;
        hit.phrase = Number(multi && headline(row).slice(0, 180).toLowerCase().includes(q));
    }
    if (joint && tokens.length && !direct.length && !base.unresolved) {
        const covered = base.insufficient_evidence || base.intents || base.clarify || scored.some(hit => hit.via) ||
            (multi && scored.some(({row}) => coversQuery(row, tokens, terms)));
        semantic(phrase, scored, base, limit, covered, evidence);
    }
    scored.sort((a,b) => b.exact - a.exact || b.score - a.score || b.phrase - a.phrase ||
        (b.similarity || 0) - (a.similarity || 0) || a.row.name.localeCompare(b.row.name));
    // A matching generic switch phrase can outrank the control whose declaration
    // names the subject. Break that tie only with independent semantic evidence.
    if (joint && base.partial && !base.intents && !base.clarify && !scored.some(h=>h.via || h.exact)) {
        const first = scored[0];
        if (first?.matched?.length === 2 && first.similarity < 0.4) {
            const index = scored.findIndex(h=>h.matched?.length >= 2 && h.similarity >= 0.6 && h.row.effect);
            if (index > 0) scored.unshift(...scored.splice(index,1));
        }
    }
    if (joint) {
        base.match_type = scored[0]?.exact >= 2 || direct.length ? 'exact' :
            base.clarify || base.intents?.some(route => route.ambiguous) ? 'ambiguous' :
            scored.length || base.semantic?.suggestions?.length ? 'approximate' : 'no-match';
    }
    matches = scored.slice(offset, offset + limit).map(({row,matched,similarity,via_types,matched_forms,via}) => ({
        ...card(row, !!input.targets || !!via), matched, matched_forms, similarity, via_types, via
    }));
    if (joint && (input.outcomes || input.targets) && !offset && !direct.length && !base.unresolved &&
        !base.clarify && !scored[0]?.exact && (phrase.length >= 8 || /\p{Script=Han}{4,}/u.test(phrase) || /[，,、]/.test(phrase) || (!scored.length && phrase.length >= 5))) {
        matchEffects ??= require('./api_effects.cjs').create(publicRows.values(),text=>wordsOf(text).filter(w=>!contextWords.has(w)),locationOf, row=>outgoingLinks(row).length > 0);
        // Concept matches below the leading card are internal ranking evidence.
        // They still need an independent effect match before they can claim any words.
        const used = new Set(matches.filter(m => m === matches[0] || (m.via && m.via !== 'concepts')).map(m=>m.name));
        // Preserve a class named as separate words, even if a field has more
        // literal hits, and surface alternative owners with equally strong support.
        const alternate = [];
        if (!base.insufficient_evidence && !base.intents && !matches.some(m=>m.via==='identifier')) {
            const words = ' ' + phrase.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim() + ' ';
            for (const row of publicRows.values()) {
                if (alternate.length >= 2) break;
                if (row.kind !== 'ClassDeclaration' || used.has(row.name)) continue;
                const name = nameWords(row);
                if (name.includes(' ') && words.includes(' '+name+' ')) {
                    alternate.push({...card(row),via:'symbol phrase',matched:[name]});
                    used.add(row.name);
                }
            }
            const minimum = Math.max(3, (matches[0]?.matched?.length || 0)-1);
            for (const row of matches.slice(1)) {
                if (alternate.length >= 2) break;
                if (used.has(row.name) || row.via === 'concepts') continue;
                const count = row.matched?.length ?? 0;
                if (count < minimum && !(count >= 2 && row.similarity >= 0.6 && byName.get(row.name)?.effect)) continue;
                alternate.push({...row,via:'corroborated'});
                used.add(row.name);
            }
            if (alternate.length) base.alternatives = alternate;
        }
        // Only the leading ordinary result is shown by task discovery. Hidden lower-ranked
        // matches cannot claim vocabulary and suppress a better supported effect.
        const visible = matches.filter(m => used.has(m.name));
        const leader = !base.intents && !base.insufficient_evidence && !matches.some(m=>m.via) ? matches[0] : null;
        const {results, primary, related, suggestion, joint: combined} = matchEffects(phrase, vectors?.similarity, used, visible.flatMap(m=>m.matched || []), leader?.name);
        const effects = results
            .filter(e=>!base.insufficient_evidence || e.alignment.filter(([x,y])=>x===y).length>=3);
        // Distinct declarations can describe adjacent stages using the same language.
        // Preserve the first result and its coverage. Offer a single additional member
        // only when the existing list is sparse and the request is not an explicit route.
        if (related && effects.length < 2 && !base.alternatives && !base.intents && !matches.some(m=>m.via==='identifier')) {
            const literal = related.alignment.filter(([a,b])=>a===b).length;
            if (!base.insufficient_evidence || (!actionWord(phrase) && literal >= 2 && related.context >= 0.58)) {
                if (effects.length || matches.length)
                    base.alternatives = [{...card(related.row),via:'effect',alignment:related.alignment,effect:related.effect}];
                else effects.push({row:related.row,span:related.span,effect:related.effect,alignment:related.alignment});
            }
        }
        // A weak effect can consume an object term before a distinct operation is considered.
        // Keep one independently verified alternative with a literal anchor, without reordering.
        const sparse = effects.length === 1 && effects[0].alignment.length <= 2 &&
            suggestion?.alignment.some(([word,term])=>word===term);
        if (suggestion && (!effects.length || sparse) && !primary && !base.intents && !base.alternatives && !actionWord(phrase) && !matches.some(m=>m.via==='identifier')) {
            base.alternatives = [{...card(suggestion.row), via:'effect', alignment:suggestion.alignment, effect:suggestion.effect}];
        }
        if (combined && !base.insufficient_evidence && !base.intents && !actionWord(phrase) &&
            !matches.some(m=>m.via==='identifier') && !base.alternatives?.some(a=>a.name===combined.row.name) &&
            !effects.some(e=>e.row.name===combined.row.name) &&
            (base.alternatives?.length || 0) < 3 && effects.length < 3) {
            (base.alternatives ??= []).push({...card(combined.row), via:'effect', alignment:combined.alignment, effect:combined.effect});
        }
        if (base.alternatives && base.match_type === 'no-match') base.match_type = 'approximate';
        // A corroborated leader has its own source evidence even when no other
        // declaration covers an independent part of the request.
        if (primary) base.primary_effect = primary;
        if (effects.length) {
            base.effects = effects.map(({row,...support}) => ({...card(row),...support}));
            if (base.match_type === 'no-match') base.match_type = 'approximate';
        }
        if (phrase.length > 512 || phrase.split(/[，、,。;；!?！？\n]+/).length > 16) base.effect_window_limited = true;
    }
    const next_offset = offset + limit < scored.length ? offset + limit : null;
    const next = {catalog:["api"]};
    if (phrase && !input.module && !input.members) next.source = ["api", phrase, "--source"];
    if (matches.length && matches[0].name === phrase && byName.has(phrase)) {
        const types = references(byName.get(phrase).signature).filter(name => name !== phrase && /^[A-Z]/.test(name) && roots.has(name));
        if (types.length) matches[0].related_types = types.slice(0,3);
        if (input.project) {
            const fields = outgoingLinks(byName.get(phrase)).filter(name => name.startsWith("GraphicsSnapshot."));
            if (fields.length) matches[0].graphics_fields = fields.map(name => name.slice("GraphicsSnapshot.".length));
        }
    }
    if (next_offset !== null) next.page = ["api", ...(input.module ? ["--module", input.module] : []),
        ...(input.members ? ["--members", input.members] : []), ...(raw ? [raw] : []),
        "--offset", String(next_offset), "--limit", String(limit)];
    if (!matches.length && !base.semantic?.suggestions?.length) {
        base.modules = Object.keys(catalog().modules);
    }
    return {...base, mode:input.members ? "members" : "search", total:scored.length, offset, limit, tokens, matches, next_offset, next};
}
// A model can reason over the names without first knowing what to search for.
// Store only one spelling of shared declarations in the wide view. A focused
// view always expands the selected owner, even when its members are inherited.
function outline({names,all}) {
    const modules = new Map(), members = new Map(), aliases = new Map(), owners = new Map();
    const wanted = new Set(names), unresolved = new Set(names);
    const contracts = new Map();
    for (const name of wanted) {
        const row = byName.get(name) || settingByName.get(name);
        if (!row) continue;
        unresolved.delete(name);
        // An exact symbol is a checkpoint, not permission to infer a nearby one.
        const {signature,signature_truncated,source,line} = card(row);
        const description = (row.doc || '').split(/(?:^|\n)\s*@/)[0].trim();
        contracts.set(name,{signature, ...(signature_truncated && {signature_truncated}),
            summary:description.slice(0,320), ...(description.length > 320 && {summary_truncated:true}), source,line});
    }
    function add(map,key,value) {
        if (!map.has(key)) map.set(key,new Set());
        map.get(key).add(value);
    }
    for (const row of rows) {
        const dot = row.name.indexOf('.');
        if (dot === -1) {
            if (!names.length) add(modules,group(row),row.name);
            continue;
        }
        const owner = row.name.slice(0,dot), member = row.name.slice(dot+1);
        if (!all && !wanted.has(owner)) continue;
        const id = `${row.source}:${row.line}:${row.column}:${member}`;
        if (all && owners.has(id) && owners.get(id)!==owner) {
            add(aliases,owner,owners.get(id));
            continue;
        }
        owners.set(id,owner);
        add(members,owner,member);
    }
    const pack = map => Object.fromEntries([...map].map(([name,values])=>[name,[...values].join(' ')]));
    const output = {};
    if (modules.size) output.modules = pack(modules);
    if (members.size) output.members = pack(members);
    if (aliases.size) output.shared_with = pack(aliases);
    if (contracts.size) output.contracts = Object.fromEntries(contracts);
    if (unresolved.size) {
        output.unresolved = [...unresolved];
        const alternatives = sameMember(unresolved);
        if (alternatives.size) output.same_member = Object.fromEntries(alternatives);
    }
    if (!names.length) output.settings = settings.map(r=>r.name);
    return output;
}
let result;
if (input.outline) result = outline(input.outline);
else if (Array.isArray(input.query)) {
    result = {mode:"batch", results:input.query.map(query)};
} else result = input.query || input.module || input.members ? query(input.query || "") : catalog();
if (input.targets) {
    const targets = new Set(input.targets);
    for (const item of result.results || []) {
        for (const hit of [...(item.effects || []), ...(item.matches || []), ...(item.semantic?.suggestions || [])]) {
            if (hit.observe) targets.add(hit.observe);
        }
        for (const route of item.intents || []) {
            for (const name of [...route.implementation,...route.verification]) targets.add(name);
        }
    }
    result.targets = Object.fromEntries([...targets].filter(name => publicRows.has(name))
        .map(name => [name, card(publicRows.get(name),true)]));
}
if (input.project && (input.outline || result.mode === "search" || input.targets)) {
    try {
        const config = path.join(input.project, "tsconfig.json");
        const indexer = require.resolve("./api_references.cjs");
        const uses = load(path.join(input.project, ".nova/cache/api.refs"), indexer, config,
            (build, ts) => build.index(ts, config, rootPath));
        if (input.targets) {
            const attach = require(indexer).bindCandidates(uses, rows);
            for (const item of result.results) {
                for (const hit of [...(item.effects || []), ...(item.matches || []), ...(item.semantic?.suggestions || []), ...(item.alternatives || [])]) attach(hit);
            }
            for (const hit of Object.values(result.targets)) attach(hit);
            result.references = {status:uses.syntaxErrors || !uses.imported ? 'partial' : 'ok', files:uses.files};
        } else {
            result.references = input.outline ? require(indexer).usage(uses, rows, input.outline.names, input.outline.all) :
                require(indexer).select(uses, rows, result, input.query);
        }
    } catch (error) {
        result.references = {status:"unavailable", reason:error.message.slice(0,240)};
    }
}
process.stdout.write(JSON.stringify(result));
