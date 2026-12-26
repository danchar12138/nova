// Offline embeddings for discovery. No model code or network requests. NVEC1Q8
// contains little-endian dimensions, signed rows, per-row scales, Unigram
// log scores and newline-separated UTF-8 vocabulary. See tools/pack_vectors.py.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const digest = data => crypto.createHash('sha256').update(data).digest('hex');

function encoder(bytes) {
    if (bytes.toString('ascii', 0, 8) !== 'NVEC1Q8\0') throw Error('expected NVEC1Q8');
    const count = bytes.readUInt32LE(8), dim = bytes.readUInt32LE(12);
    const offset = 16 + count * dim;
    if (!dim || dim > 4096 || dim % 4 || !count || offset + 8 * count >= bytes.length) throw Error('invalid embedding dimensions');
    const weights = new Int8Array(bytes.buffer, bytes.byteOffset + 16, count * dim);
    const scales = new Float32Array(bytes.buffer, bytes.byteOffset + offset, count);
    const scores = new Float32Array(bytes.buffer, bytes.byteOffset + offset + 4 * count, count);
    const vocab = bytes.toString('utf8', offset + 8 * count).split('\n');
    if (vocab.length !== count || !scales.every(Number.isFinite) || !scores.every(Number.isFinite)) throw Error('invalid embedding table');
    const ids = new Map(), lengths = new Map(), words = new Map();
    vocab.forEach((token, id) => {
        if (!token || token.length > 256 || ids.has(token)) throw Error('invalid token');
        ids.set(token, id);
        lengths.set(token[0], Math.max(lengths.get(token[0]) || 0, token.length));
    });
    // Highest-probability Unigram segmentation. Unknown characters carry no vector.
    function word(text) {
        if (words.has(text)) return words.get(text);
        const best = new Float64Array(text.length + 1).fill(-Infinity), back = [], tokens = [];
        best[0] = 0;
        for (let i = 0; i < text.length; i++) {
            const end = Math.min(text.length, i + (lengths.get(text[i]) || 1));
            for (let j = i + 1; j <= end; j++) {
                const id = ids.get(text.slice(i, j));
                if (id === undefined && j > i + 1) continue;
                const score = best[i] + (id === undefined ? -100 : scores[id]);
                if (score > best[j]) { best[j] = score; back[j] = i; tokens[j] = id; }
            }
        }
        const vector = new Float32Array(dim);
        for (let j = text.length; j; j = back[j]) {
            const id = tokens[j];
            if (id === undefined) continue;
            for (let k = 0; k < dim; k++) vector[k] += scales[id] * weights[id * dim + k];
        }
        words.set(text, vector);
        return vector;
    }
    function encode(text) {
        const vector = new Float32Array(dim);
        const normalized = text.normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
        for (const part of normalized.match(/[a-z0-9]+|\p{Script=Han}+/gu) || []) {
            const v = word('▁' + part);
            for (let k = 0; k < dim; k++) vector[k] += v[k];
        }
        let norm = 0;
        for (const x of vector) norm += x * x;
        const length = Math.sqrt(norm);
        if (length) for (let i = 0; i < dim; i++) vector[i] /= length;
        return vector;
    }
    return {dim, encode};
}

// Cache derived vectors only. The content fingerprint also invalidates
// replacements at the same file path and edits to the scoring input.
function matrix(file, key, texts, model) {
    const bytes = model.dim * texts.length * 4;
    try {
        const saved = fs.readFileSync(file), payload = saved.subarray(128);
        if (payload.length === bytes && saved.toString('ascii', 0, 64) === key &&
            saved.toString('ascii', 64, 128) === digest(payload))
            return new Float32Array(saved.buffer, saved.byteOffset + 128, bytes / 4);
    } catch {} // missing cache
    const data = new Float32Array(bytes / 4);
    texts.forEach((text, i) => data.set(model.encode(text), i * model.dim));
    const payload = Buffer.from(data.buffer), tmp = file + '.' + process.pid + '.tmp';
    try {
        fs.mkdirSync(path.dirname(file), {recursive:true});
        fs.writeFileSync(tmp, Buffer.concat([Buffer.from(key + digest(payload)), payload]));
        fs.renameSync(tmp, file);
    } catch {} // read-only workspace or concurrent rebuild
    finally { try { fs.unlinkSync(tmp); } catch {} }
    return data;
}

function loadModel(root, override) {
    if (override === 'off') return {status:'disabled'};
    const component = JSON.parse(fs.readFileSync(path.join(root, 'third_party/components.json'), 'utf8'))
        .find(row => row.file === 'third_party/models/potion/zh-en.nvec');
    const file = override || path.join(root, component.file);
    const bytes = fs.readFileSync(file), pin = digest(bytes);
    if (!override && pin !== component.pin) throw Error('model checksum mismatch');
    return {model:encoder(bytes), pin, name:override ? path.basename(file) : component.name};
}

function create(root, rows, override = process.env.NOVA_API_MODEL) {
    const {model, pin, name} = loadModel(root, override);
    if (!model) return {status:'disabled'};
    const dim = model.dim;
    const entries = [], texts = [], unique = new Set();
    for (const row of rows) {
        const summary = (row.doc || row.summary || '').split(/\r?\n|(?<=[.!?])\s/)[0].slice(0, 180);
        const key = row.lookup_args ? row.name : `${row.source}:${row.line}:${row.name.split('.').at(-1)}`;
        if (unique.has(key) || row.name.endsWith('.constructor')) continue;
        unique.add(key);
        entries.push(row);
        // Preserve symbol-only retrieval when a long first sentence dilutes the API name.
        texts.push(row.name, row.name + ' ' + summary);
    }
    const key = digest(JSON.stringify([digest(fs.readFileSync(__filename)), pin, texts]));
    const data = matrix(path.join(root, 'build/cache/api.vectors'), key, texts, model);
    function nearest(text) {
        const q = model.encode(text.slice(0, 1024)), ranked = [];
        let symbol;
        for (let i = 0; i < entries.length; i++) {
            let name = 0, described = 0;
            const start = 2 * i * dim;
            for (let k = 0; k < dim; k++) {
                name += q[k] * data[start + k];
                described += q[k] * data[start + dim + k];
            }
            if (described > 0) ranked.push({row:entries[i], score:described, name, via:'symbol+summary'});
            if (name > 0 && (!symbol || name > symbol.score)) symbol = {row:entries[i],score:name,via:'symbol'};
        }
        // The best bare name is an independent fallback. Similar short names must never
        // crowd out the contextual matches, or raise their acceptance threshold.
        ranked.sort((a,b) => b.score - a.score);
        return {ranked, symbol};
    }
    // Token comparisons reuse the same local model. Cache normalized terms within one invocation.
    const units = new Map();
    function unit(term) {
        if (!units.has(term)) units.set(term,model.encode(term));
        return units.get(term);
    }
    function similarity(a,b) {
        const x = unit(a), y = unit(b);
        let sum = 0;
        for (let k=0;k<dim;k++) sum += x[k]*y[k];
        return sum;
    }
    return {similarity, status:'ready', model:name, pin, dim, nearest};
}
module.exports = {create};

// Source blocks are independent of public symbols. The caller supplies verified local
// text, never executable code. Keep project vectors separate from shared engine data.
if (require.main === module) {
    const {root, query, sets} = JSON.parse(fs.readFileSync(0, 'utf8'));
    const {model, pin} = loadModel(root, process.env.NOVA_API_MODEL);
    const q = model.encode(query.slice(0, 1024)), hits = [];
    const code = digest(fs.readFileSync(__filename));
    for (const [scope, {cache, texts}] of Object.entries(sets)) {
        const key = digest(JSON.stringify([code, pin, texts]));
        const data = matrix(cache, key, texts, model);
        for (let i = 0; i < texts.length; i++) {
            let score = 0;
            for (let k = 0; k < q.length; k++) score += data[i * q.length + k] * q[k];
            if (score >= 0.46) hits.push({scope, i, score:Number(score.toFixed(3))});
        }
    }
    hits.sort((a,b) => b.score - a.score);
    process.stdout.write(JSON.stringify(hits.slice(0, 32)));
}
