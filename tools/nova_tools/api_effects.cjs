// Late interaction over observable effects. Index only the active declarations and CLI.
// The same words can be close for unrelated reasons, so require local support, then
// spend the remaining slots on new evidence instead of near-duplicates.
const han = /\p{Script=Han}/u;
const segmenter = new Intl.Segmenter('zh', {granularity:'word'});
const singular = term => term.replace(/([^sui])s$/,'$1');
function parts(text, wordsOf) {
    const found = new Set(wordsOf(text).filter(s => s.length >= 3));
    for (const [run] of text.matchAll(/\p{Script=Han}{2,}/gu)) {
        for (const {segment} of segmenter.segment(run)) if (segment.length > 1) found.add(segment);
    }
    return [...found];
}
function create(rows, wordsOf, locationOf, linked) {
    const docs = [], seen = new Set(), frequency = new Map();
    for (const row of rows) {
        const description = row.effect || (['command','option'].includes(row.kind) && !row.qualified_only && row.summary);
        if (!description || row.name.endsWith('.constructor') || seen.has(locationOf(row))) continue;
        seen.add(locationOf(row));
        // Rank the operation as a whole, but retain the actual sentences behind
        // each term. A shared API can expose several independent observations.
        const terms = parts(row.effect || description.replace(/\S+=\S+/g,' '),wordsOf);
        const sentences = description.split(/\n|(?<=。)(?=[a-zA-Z])/);
        for (const [run] of description.matchAll(/\p{Script=Han}{3,}/gu)) {
            for (let k=0;k+3<=run.length;k++) frequency.set(run.slice(k,k+3), (frequency.get(run.slice(k,k+3)) || 0)+1);
        }
        for (const t of terms) frequency.set(t, (frequency.get(t) || 0)+1);
        for (const chinese of [true, false]) {
            const local = terms.filter(t=>han.test(t) === chinese);
            if (!local.length) continue;
            const passages = sentences.filter(x=>han.test(x) === chinese);
            const desc = passages.join(' ') || description;
            docs.push({row, desc, local, chinese, text:description, passages});
        }
    }
    const rarity = t => Math.log((docs.length+1) / frequency.get(t)) / Math.log(docs.length+1);
    return (query, similarity, used, covered, leader) => {
        const results = [], spans = query.slice(0,512).split(/[，、,。;；!?！？\n]+/).map(s=>s.trim()).filter(Boolean).slice(0,16);
        const candidates = [];
        let member;
        const alternatives = [], combinations = [];
        // Alongside each clause, consider the containing sentence. This keeps
        // evidence split across punctuation available for one coherent effect.
        if (spans.length > 1 && spans.length <= 6 && query.length <= 256) spans.push(query);
        for (const span of spans) {
            const tokens = parts(span,wordsOf).slice(0,48);
            if (!tokens.length && span.length < 3) continue;
            const chinese = han.test(span);
            const forms = new Map();
            if (!chinese) for (const token of tokens) forms.set(singular(token), token);
            const bigrams = [...span.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map(hit=>hit[1]);
            const trigrams = [...span.matchAll(/(?=(\p{Script=Han}{3}))/gu)].map(hit=>hit[1]);
            for (const {row,desc,local,chinese:language,text,passages} of docs) {
                if ((used.has(row.name) && row.name !== leader) || chinese !== language) continue;
                const context = similarity?.(span,desc) || 0;
                const pairs = [];
                for (const term of trigrams) {
                    if (desc.includes(term)) pairs.push({word:term,term,weight:1.35*rarity(term)});
                }
                for (const term of local) {
                    const literal = tokens.includes(term) || (chinese && span.includes(term));
                    if (!literal && (context < 0.19 || !similarity)) continue;
                    let best = literal ? 1 : 0.61, word = literal ? term : null;
                    if (!literal) for (const token of tokens) {
                        const score = similarity(token,term);
                        if (score > best) { best = score; word = token; }
                    }
                    if (word) pairs.push({word,term,weight:rarity(term)*best**3});
                }
                // Token boundaries can hide both halves of a comparison. Require two
                // independent spans and a literal anchor before accepting shorter fragments.
                if (pairs.some(p=>p.word===p.term)) {
                    const extra = bigrams.filter(x=>desc.includes(x) && !pairs.some(p=>p.word.includes(x)));
                    if (extra.some(x=>extra.some(y=>Math.abs(span.indexOf(x)-span.indexOf(y))>=2 && Math.abs(desc.indexOf(x)-desc.indexOf(y))>=2))) {
                        for (const term of extra) pairs.push({word:term,term,weight:0.75});
                    }
                }
                const links = [];
                for (const pair of pairs.sort((a,b)=>b.weight-a.weight)) {
                    if (links.some(p=>p.word.includes(pair.word) || pair.word.includes(p.word) || p.term.includes(pair.term) ||
                        (chinese && Math.abs(span.indexOf(p.word)-span.indexOf(pair.word)) < 2))) continue;
                    links.push(pair);
                    if (links.length === 4) break;
                }
                const excerpt = evidence => {
                    if (passages.length < 2) return desc;
                    return passages.filter(line=>evidence.some(l=>line.toLowerCase().includes(l.term))).join(' ') || desc;
                };
                // Several cards matching one word each should not crowd out a
                // single operation supported by the whole request. Keep this
                // separate from the main score and require independent anchors.
                if (row.effect && !used.has(row.name)) {
                    const exact = links.filter(l=>l.word===l.term);
                    if (exact.length >= 2 && !chinese) for (const term of local) {
                        if (exact.length >= 4) break;
                        const word = forms.get(singular(term));
                        if (word && term.length >= 4 && !exact.some(l=>l.word===word || l.term===term))
                            exact.push({word,term,weight:rarity(term)});
                    }
                    if (exact.length >= 3 && exact.some(l=>!covered.includes(l.word) || l.term!==l.word)) {
                        const score = context + exact.reduce((v,l)=>v+l.weight,0);
                        combinations.push({row,span,desc:excerpt(exact),links:exact,score});
                    }
                }
                // Rank declared outcomes independently of name matching. Keep both
                // the language-specific description and its full bilingual context.
                if (row.effect && similarity && spans.length === 1 && (chinese ? span.length >= 8 : tokens.length >= 4)) {
                    const joint = similarity(span,text);
                    alternatives.push({row,span,desc:excerpt(links),text,links,context:(joint + context) * 0.5});
                }
                if (!links.length || (spans.length > 1 && span === query && links.length < 2)) continue;
                // A field may be the actual control, input or output of a broader effect.
                // Keep one independent sentence match before shared nouns are consumed.
                // Never promote it over the lexical evidence or infer a match from cosine alone.
                if (row.effect && ['PropertyDeclaration','PropertySignature','GetAccessor','SetAccessor'].includes(row.kind) &&
                    context >= 0.54 && (chinese ? span.length >= 8 : tokens.length >= 4) && (!member || context > member.context)) {
                    const literal = links.filter(l=>l.word === l.term);
                    if (literal.length >= 2 || (chinese && literal.some(l=>l.weight > 0.6) && linked(row)))
                        member = {row,span,desc:excerpt(links),links,context};
                }
                // A short fragment needs two independent literal anchors. Keep weak noun-only
                // searches on their normal declaration path.
                if (chinese && query.length < 8 && covered.length && links.filter(l=>l.word === l.term).length < 2) continue;
                // Ordinary API summaries need corroboration. A noun or a boilerplate
                // phrase by itself says nothing about the requested change.
                if (!row.effect && links.length < 2 && row.kind !== 'option') continue;
                if (links.length === 1 && !chinese && (context < 0.61 || tokens.length > 2)) continue;
                if (links.length === 1 && /^[一二三四五六七八九十两这那的在有不个]/.test(links[0].word)) continue;
                const strength = links.reduce((s,l)=>s+l.weight,0);
                const score = strength + context*1.35 + (row.kind === 'ClassDeclaration' ? 0.14 : 0);
                const single = links.length === 1 && links[0].word.length < 3;
                if (score < 1.27 || (single && (context < 0.38 || strength < 0.70))) continue;
                candidates.push({row,span,desc:excerpt(links),links,score});
            }
        }
        // The leading declaration already has a card. Compare its observable effect
        // on the same scale before placing an inferred alternative ahead of it.
        candidates.sort((a,b)=>b.score-a.score);
        const first = candidates[0];
        const evidence = c => ({span:c.span, effect:c.desc, alignment:c.links.map(l=>[l.word,l.term])});
        const primary = first && first.row.name === leader && first.links.length >= 2 ? evidence(first) : null;
        // A shared noun cannot distinguish opposite operations. Leave ties
        // to operation lookup instead of inventing a direction.
        const tied = c => c.links.length === 1 && candidates.some(other => other.row !== c.row &&
            other.span === c.span && other.links.length === 1 && other.links[0].word === c.links[0].word &&
            other.row.name.split('.')[0] === c.row.name.split('.')[0] && Math.abs(c.score-other.score)<0.12);
        const taken = new Set(covered);
        for (const c of candidates) if (tied(c)) taken.add(c.links[0].word);
        for (const c of candidates) {
            if (used.has(c.row.name) || c.links.every(l=>taken.has(l.word))) continue;
            const stronger = results.find(r=>r.span === c.span);
            if (stronger && (c.links.filter(l=>l.word===l.term).length < 2 || c.links.some(l=>taken.has(l.word)))) continue;
            results.push({row:c.row, ...evidence(c)});
            used.add(c.row.name);
            for (const l of c.links) taken.add(l.word);
            if (results.length === 3) break;
        }
        const combined = combinations.sort((a,b)=>b.score-a.score).find(c=>!used.has(c.row.name));
        const joint = combined && {row:combined.row,...evidence(combined)};
        const related = member && !used.has(member.row.name) && !tied(member)
            ? {row:member.row, ...evidence(member), context:member.context} : null;
        // Shared nouns can make an unrelated operation look convincing. Mask
        // aligned terms and check whether the remaining intent still agrees.
        alternatives.sort((a,b)=>b.context-a.context);
        let suggestion;
        const leaderTerms = new Set(alternatives[0]?.links.map(l=>l.word));
        for (const c of alternatives.slice(0,2)) {
            // A weaker interpretation must explain something the leader missed.
            if (c.context < alternatives[0].context - 0.04) break;
            if (c !== alternatives[0] && c.links.every(l=>leaderTerms.has(l.word))) continue;
            if (c.context < 0.56 || used.has(c.row.name) || !c.links.length || tied(c)) continue;
            const focus = parts(c.span,wordsOf).filter(t=>!c.links.some(l=>l.word.includes(t)));
            if (focus.length < 2) continue;
            const residual = similarity(focus.join(' '),c.text);
            if (residual < 0.43) continue;
            const score = residual + c.context;
            if (!suggestion || score > suggestion.score) suggestion = {row:c.row,...evidence(c),score};
        }
        return {results, primary, related, suggestion, joint};
    };
}
module.exports = {create};
