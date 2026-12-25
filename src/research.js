'use strict';

/**
 * Internet research with cross/multi-reference verification.
 *
 * Searches keyless sources (DuckDuckGo, Bing RSS, Wikipedia), fetches the
 * top pages, extracts candidate factual sentences, and cross-checks them
 * across INDEPENDENT domains: a claim only counts as verified when at
 * least two different sites agree on it (shared key terms + numbers).
 * The verified result — and only the verified result — is saved into
 * Jax Nova's brain as learned knowledge, with its sources.
 *
 * No API key, no outside AI. The brain itself stays offline-capable;
 * research is a tool it uses, and everything it saves stays its own.
 */

const STOP = new Set(('the a an and or of to in on for with is are was were be been it its this that ' +
  'as at by from who what when where why how which can could do does did').split(' '));

const words = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ')
  .split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));
const numbersIn = (text) => (String(text).match(/\d[\d,.]*/g) || []).map((n) => n.replace(/,/g, ''));
const domainOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
const stripTags = (html) => String(html || '')
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ').trim();

function isPublicUrl(url) {
  try {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
    if (host === '::1' || host.startsWith('fc') || host.startsWith('fd')) return false;
    return true;
  } catch { return false; }
}

async function fetchText(fetchImpl, url, timeoutMs, maxBytes = 600000) {
  const res = await fetchImpl(url, {
    headers: { 'user-agent': 'JaxNova/1.0 (research; +https://male-cyber-fighters.com)' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  return text.slice(0, maxBytes);
}

/* ---------------- search providers (keyless) ---------------- */
async function searchDuckDuckGo(fetchImpl, query, timeoutMs) {
  const html = await fetchText(fetchImpl,
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, timeoutMs);
  const results = [];
  const linkRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snipRe = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  const snippets = [...html.matchAll(snipRe)].map((m) => stripTags(m[1]));
  let i = 0;
  for (const m of html.matchAll(linkRe)) {
    let url = m[1];
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg) url = decodeURIComponent(uddg[1]);
    if (isPublicUrl(url)) {
      results.push({ title: stripTags(m[2]), url, snippet: snippets[i] || '', via: 'duckduckgo' });
    }
    i += 1;
  }
  return results;
}
async function searchBing(fetchImpl, query, timeoutMs) {
  const xml = await fetchText(fetchImpl,
    `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}`, timeoutMs);
  const results = [];
  for (const item of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const pick = (tag) => {
      const m = new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`).exec(item[1]);
      return m ? stripTags(m[1]) : '';
    };
    const url = pick('link');
    if (isPublicUrl(url)) {
      results.push({ title: pick('title'), url, snippet: pick('description'), via: 'bing' });
    }
  }
  return results;
}
async function searchRapidApiGoogle(fetchImpl, query, timeoutMs, apiKey) {
  const host = 'google-search74.p.rapidapi.com';
  const url = `https://${host}/?query=${encodeURIComponent(query)}&limit=10&related_keywords=true`;
  const res = await fetchImpl(url, {
    headers: { 'x-rapidapi-host': host, 'x-rapidapi-key': apiKey },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const items = json.results || json.items || json.organic || json.data || [];
  return items.map((item) => ({
    title: stripTags(item.title || ''),
    url: item.url || item.link || '',
    snippet: stripTags(item.description || item.snippet || ''),
    via: 'google-rapidapi',
  })).filter((hit) => isPublicUrl(hit.url));
}
async function searchWikipedia(fetchImpl, query, timeoutMs) {
  const json = JSON.parse(await fetchText(fetchImpl,
    `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=5&srsearch=${encodeURIComponent(query)}`,
    timeoutMs));
  return (json.query?.search || []).map((hit) => ({
    title: hit.title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`,
    snippet: stripTags(hit.snippet),
    via: 'wikipedia',
  }));
}

/* ---------------- verification ---------------- */
const TYPO_FIXES = { varient: 'variant', varients: 'variants', recieve: 'receive', occurr: 'occur' };
function candidateSentences(query, sources) {
  const qWords = new Set(words(query).map((w) => TYPO_FIXES[w] || w));
  // Distinctive terms carry the topic (covid, variant, song, 2001);
  // generic framing words (most, recent, popular) do not. A candidate
  // missing every distinctive term is off-topic drift (vaccine page
  // answering a variant question).
  const generic = new Set(['most', 'recent', 'popular', 'latest', 'current', 'best', 'first', 'version']);
  const distinctive = [...qWords].filter((w) => !generic.has(w));
  const candidates = [];
  for (const source of sources) {
    const parts = [
      { text: source.snippet || '', fromSnippet: true },
      { text: source.pageText || '', fromSnippet: false },
    ];
    for (const part of parts) {
    for (const raw of part.text.split(/(?<=[.!?])\s+/)) {
      const sentence = raw.trim();
      if (sentence.length < 40 || sentence.length > 320) continue;
      const sWords = new Set(words(sentence));
      let overlap = 0;
      for (const w of qWords) if (sWords.has(w)) overlap += 1;
      if (overlap < Math.min(2, qWords.size)) continue;
      if (distinctive.length && !distinctive.some((w) => sWords.has(w))) continue;
      candidates.push({
        text: sentence, domain: source.domain, url: source.url, via: source.via,
        overlap, numbers: numbersIn(sentence), wordSet: sWords,
        fromSnippet: part.fromSnippet,
        distinctiveHits: distinctive.filter((w) => sWords.has(w)).length,
      });
    }
    }
  }
  return candidates;
}

function verifyClaims(query, sources) {
  const candidates = candidateSentences(query, sources);
  // A claim is supported by another candidate from a DIFFERENT domain
  // sharing most key terms and, when numbers are present, the same numbers.
  for (const c of candidates) {
    const supporters = new Set([c.domain]);
    for (const other of candidates) {
      if (other.domain === c.domain) continue;
      let shared = 0;
      for (const w of c.wordSet) if (other.wordSet.has(w)) shared += 1;
      const similarity = shared / Math.max(1, Math.min(c.wordSet.size, other.wordSet.size));
      const numbersAgree = !c.numbers.length || !other.numbers.length ||
        c.numbers.some((n) => other.numbers.includes(n));
      if (similarity >= 0.45 && numbersAgree) supporters.add(other.domain);
    }
    c.support = supporters.size;
    c.supporters = [...supporters];
    // Google (RapidAPI) is the primary source when JJ's key is set:
    // its candidates outrank keyless-provider page text (Wikipedia
    // snippets were winning on overlap alone).
    c.score = c.support * 10 + c.overlap * 2 + (c.distinctiveHits || 0) * 4 +
      (c.via === 'google-rapidapi' ? 6 : 0) + (c.fromSnippet ? 3 : 0);
  }
  candidates.sort((a, b) => b.score - a.score);
  const verified = [];
  const usedDomains = new Set();
  for (const c of candidates) {
    if (c.support < 2) break;
    if (verified.some((v) => {
      let shared = 0;
      for (const w of v.wordSet) if (c.wordSet.has(w)) shared += 1;
      return shared / Math.max(1, Math.min(v.wordSet.size, c.wordSet.size)) > 0.7;
    })) continue;
    verified.push(c);
    c.supporters.forEach((d) => usedDomains.add(d));
    if (verified.length >= 3) break;
  }
  const totalDomains = new Set(sources.map((s) => s.domain)).size;
  const confidence = verified.length
    ? Math.min(0.98, 0.45 + 0.18 * Math.max(...verified.map((v) => v.support)) +
        0.1 * Math.min(2, verified.length - 1))
    : candidates.length ? 0.3 : 0;
  return { verified, candidates: candidates.slice(0, 8), confidence, totalDomains };
}

/* ---------------- main entry ---------------- */
async function research(query, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || 12000;
  const maxPages = options.maxPages || 6;
  const rapidApiKey = options.rapidApiKey || process.env.RAPIDAPI_KEY || '';
  const providers = options.providers || [
    ...(rapidApiKey
      ? [['google-rapidapi', (f, q, t) => searchRapidApiGoogle(f, q, t, rapidApiKey)]]
      : []),
    ['duckduckgo', searchDuckDuckGo],
    ['bing', searchBing],
    ['wikipedia', searchWikipedia],
  ];
  const settled = await Promise.allSettled(providers.map(([, fn]) => fn(fetchImpl, query, timeoutMs)));
  const providerErrors = settled
    .map((r, i) => (r.status === 'rejected' ? `${providers[i][0]}: ${r.reason.message}` : null))
    .filter(Boolean);
  const seen = new Set();
  const results = [];
  for (const r of settled) {
    if (r.status !== 'fulfilled') continue;
    for (const hit of r.value) {
      const domain = domainOf(hit.url);
      if (!domain || seen.has(hit.url)) continue;
      seen.add(hit.url);
      results.push({ ...hit, domain });
    }
  }
  // Prefer one result per domain first (independence), then fill up.
  const byDomain = [];
  const rest = [];
  const usedDomains = new Set();
  for (const hit of results) {
    if (!usedDomains.has(hit.domain)) { usedDomains.add(hit.domain); byDomain.push(hit); }
    else rest.push(hit);
  }
  const chosen = [...byDomain, ...rest].slice(0, maxPages + 4);

  // Fetch pages for full text (snippets alone are thin evidence).
  const sources = await Promise.all(chosen.map(async (hit, index) => {
    let pageText = '';
    if (index < maxPages) {
      try {
        pageText = stripTags(await fetchText(fetchImpl, hit.url, timeoutMs)).slice(0, 20000);
      } catch { /* snippet still counts */ }
    }
    return { ...hit, pageText };
  }));

  const { verified, candidates, confidence, totalDomains } = verifyClaims(query, sources);
  const answer = verified.length
    ? verified.map((v) => v.text).join(' ')
    : candidates.length
      ? candidates[0].text
      : '';
  const citedSources = [...new Map(sources.map((s) => [s.domain, s])).values()]
    .map((s) => ({ title: s.title, url: s.url, domain: s.domain, via: s.via }));
  return {
    query,
    answer,
    verified: verified.length > 0,
    confidence: Number(confidence.toFixed(2)),
    supporting_domains: verified.length ? Math.max(...verified.map((v) => v.support)) : 0,
    sources_checked: totalDomains,
    claims: verified.map((v) => ({ text: v.text, support: v.support, supporters: v.supporters })),
    sources: citedSources,
    provider_errors: providerErrors,
  };
}

/** Research, then save ONLY the verified result into the brain. */
async function researchAndLearn(brain, query, options = {}) {
  const result = await research(query, options);
  let saved = false;
  if (result.verified && options.save !== false) {
    const domains = [...new Set(result.claims.flatMap((c) => c.supporters))].join(', ');
    const entry = `Verified research on "${query}": ${result.answer} ` +
      `(cross-checked across ${result.supporting_domains} independent sources: ${domains}; ` +
      `confidence ${result.confidence})`;
    const trained = brain.train(entry, 'research');
    // Honest save state: added > 0, or already known (sentences seen
    // and cap not blocking). A full cap must not report "saved".
    saved = trained.added > 0 ||
      (trained.sentences > 0 && !trained.knowledge_cap_reached);
  }
  return { ...result, saved_to_brain: saved };
}

/**
 * Internet training, Google-first: search (RapidAPI Google when JJ's
 * key is set, keyless providers otherwise), fetch the top pages,
 * extract clean sentences, and train the brain on them in one batch.
 * This mimics the gather -> filter -> train shape of large-model
 * pre-training at the scale his own brain can absorb.
 */
async function trainFromInternet(brain, query, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || 12000;
  const pages = Math.min(Math.max(1, options.pages || 6), 10);
  const rapidApiKey = options.rapidApiKey || process.env.RAPIDAPI_KEY || '';
  let hits = [];
  let via = 'google-rapidapi';
  let googleError = '';
  if (rapidApiKey) {
    try {
      hits = await searchRapidApiGoogle(fetchImpl, query, timeoutMs, rapidApiKey);
    } catch (err) {
      // A rejected/quota'd Google key must fall back to keyless search,
      // not fail the whole training click.
      googleError = String(err && err.message || err);
      hits = [];
    }
  }
  if (!hits.length) {
    via = 'keyless-search';
    const settled = await Promise.allSettled([
      searchDuckDuckGo(fetchImpl, query, timeoutMs),
      searchBing(fetchImpl, query, timeoutMs),
    ]);
    hits = settled.flatMap((s) => (s.status === 'fulfilled' ? s.value : []));
  }
  const seen = new Set();
  const chosen = hits.filter((h) => {
    const d = domainOf(h.url);
    if (!d || seen.has(h.url)) return false;
    seen.add(h.url);
    return true;
  }).slice(0, pages);
  // Keep only on-topic prose: a raw page is mostly nav, cookie and
  // newsletter boilerplate, and six full pages held ~1,700 sentences —
  // three topic clicks would have filled the whole 5,000 learned-
  // knowledge cap and locked out MCF/research saves. Per page, keep
  // the 60 most on-topic sentences; the brain also caps this source
  // like the generic datasets, reserving room for JJ's own data.
  const terms = [...new Set(words(query))];
  const boilerplate = /\b(cookies?|privacy policy|terms of (use|service)|subscribe|newsletter|sign up|log in|copyright|all rights reserved|advertisement|skip to (main )?content|follow us on|share this (article|page|post))\b/i;
  const relevance = (sentence) => {
    if (!terms.length) return 1;
    const ws = words(sentence);
    let score = 0;
    for (const term of terms) {
      const stem = term.slice(0, Math.min(6, term.length));
      if (ws.some((w) => w.startsWith(stem) || term.startsWith(w.slice(0, Math.min(6, w.length))))) score += 1;
    }
    return score;
  };
  const perPageCap = Math.min(Math.max(1, options.perPageCap || 60), 200);
  const sentences = [];
  const sources = [];
  const pageTexts = [];
  for (const hit of chosen) {
    let text = hit.snippet || '';
    try {
      text += `. ${stripTags(await fetchText(fetchImpl, hit.url, timeoutMs)).slice(0, 30000)}`;
    } catch { /* snippet still trains */ }
    const clean = text.split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 40 && s.length <= 320 && /[a-z]{3,}/i.test(s))
      .filter((s) => !boilerplate.test(s))
      .map((s) => ({ s, score: relevance(s) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, perPageCap)
      .map((x) => x.s);
    if (clean.length) {
      sources.push({ title: hit.title, url: hit.url, domain: domainOf(hit.url), sentences: clean.length });
      pageTexts.push({ domain: domainOf(hit.url), title: hit.title || '', sentences: clean });
    }
    sentences.push(...clean);
  }
  const unique = [...new Set(sentences)];
  // Two-stage summary (JJ's spec): summarize each page in own words,
  // then combine the page summaries into one summary in own words.
  // No summarizer (teacher off) falls back to top findings, honestly.
  let pageSummaries = [];
  let summary = '';
  if (typeof options.summarize === 'function' && pageTexts.length) {
    // Page summaries are independent — run them together, not one
    // after another, or a 4-page research step stacks four slow
    // summarizer calls end to end and looks hung. Order is kept
    // for the combine step; a failed page summary is just dropped.
    const settled = await Promise.all(pageTexts.map(async (page) => {
      try {
        const s = await options.summarize(
          `Summarize this page about "${query}" in your own words in 3-5 sentences. ` +
          'Cover the key events, facts, dates and numbers.',
          page.sentences.slice(0, 40).join(' '));
        return s ? { domain: page.domain, summary: s } : null;
      } catch { return null; /* page summary is best-effort */ }
    }));
    pageSummaries = settled.filter(Boolean);
    if (pageSummaries.length) {
      try {
        summary = await options.summarize(
          `Combine these page summaries about "${query}" into one summary ` +
          'in your own words. Merge overlapping points, keep the key events, ' +
          'dates and numbers, and write it as flowing paragraphs.',
          pageSummaries.map((p) => `[${p.domain}] ${p.summary}`).join('\n\n')) || '';
      } catch { summary = ''; }
      if (!summary) summary = pageSummaries.map((p) => p.summary).join('\n\n');
    }
  }
  // JJ's spec is "instead of pulling lines": when the two-stage
  // summary lands, ONLY the own-words summary trains his brain (and
  // voice) — the raw page lines must not ride along underneath it,
  // or he can still quote them back verbatim. Raw lines train only
  // as the honest fallback when no summarizer produced a summary.
  const result = summary
    ? brain.trainMany(
      summary.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter((x) => x.length >= 30),
      'internet-summary')
    : brain.trainMany(unique, 'internet:google');
  return {
    query, via, ...(googleError ? { google_error: googleError } : {}),
    pages_read: sources.length, sentences: unique.length,
    added: result.added, knowledge_cap_reached: result.knowledge_cap_reached,
    findings: summary ? [] : unique.slice(0, 25),
    summary, page_summaries: pageSummaries,
    sources,
  };
}

module.exports = { research, researchAndLearn, verifyClaims, isPublicUrl, trainFromInternet };
