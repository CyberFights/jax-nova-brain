'use strict';

const fs = require('fs');
const path = require('path');
const { KNOWLEDGE, VOICE_LINES } = require('./corpus');

/**
 * Jax Brain — the AI itself. No external model, no API key, no network.
 *
 * How it thinks:
 *  1. Understanding — intent detection, sentiment, entity/fact extraction.
 *  2. Memory — facts about you, conversation history, separate scopes
 *     (handled by the store, fed in as context).
 *  3. Knowledge — a built-in knowledge base plus everything you train it
 *     on, searched with TF-IDF-style retrieval to answer questions.
 *  4. Generation — a dialogue manager with a grammar of varied replies,
 *     plus an order-2 Markov sentence generator trained on its own voice
 *     corpus, your documents, and your conversations. It learns as it goes.
 *  5. Skills — arithmetic, date/time, battle narration from the damage
 *     engine state, persona roleplay from saved profiles.
 *
 * It is not a large language model and does not pretend to be one: it will
 * not match a frontier LLM at open-ended reasoning. What it is: fully
 * yours, fully offline, instant, free to run, and it gets smarter the
 * more you talk to it and train it.
 */

const STOP = new Set(('the a an and or but if then else when at by for with about into through after over between out against during without before under around among i you he she it we they me him her us them my your his its our their mine yours am is are was were be been being have has had do does did will would shall should can could may might must of to in on as so than too very just tell explain describe define please know think what who where when why how which whose whom').split(' '));

const tokenize = (text) => String(text || '').toLowerCase().match(/[a-z0-9']+/g) || [];
const contentWords = (text) => tokenize(text).filter((w) => w.length > 2 && !STOP.has(w));
const sentencesOf = (text) =>
  (String(text || '').replace(/\s+/g, ' ').match(/[^.!?]+[.!?]+/g) || [])
    .map((s) => s.trim()).filter((s) => s.length > 15 && s.length < 500);

let pickCounter = 0;
function pick(list, avoid) {
  if (!list.length) return '';
  pickCounter += 1;
  let choice = list[Math.floor(Math.random() * list.length)];
  if (avoid && list.length > 1) {
    let guard = 0;
    while (avoid.includes(choice) && guard++ < 8) {
      choice = list[Math.floor(Math.random() * list.length)];
    }
  }
  return choice;
}
const fill = (template, vars) =>
  template.replace(/\{(\w+)\}/g, (m, key) => (vars[key] != null ? vars[key] : m));

/* ---------------- fact extraction (shared with personality) ---------------- */

function extractUserFacts(message) {
  const text = String(message || '').trim();
  const facts = {};
  const grab = (regex, key, clean) => {
    const m = regex.exec(text);
    if (m && m[1]) facts[key] = (clean ? clean(m[1]) : m[1]).trim().replace(/[.!]+$/, '').slice(0, 120);
  };
  grab(/\b[Mm]y name is ([A-Z][a-zA-Z'-]+(?: [A-Z][a-z]+)?)/, 'name');
  grab(/\b[Ii](?:'m| am) called ([A-Z][a-zA-Z'-]+)/, 'name');
  grab(/\b[Ii] live in ([A-Z][a-zA-Z' -]+?)(?:\.|,| and |$)/, 'hometown');
  grab(/\b[Ii](?:'m| am) from ([A-Z][a-zA-Z' -]+?)(?:\.|,| and |$)/, 'hometown');
  grab(/\bmy favou?rite (\w+) is ([^.,!]+)/i, null);
  const fav = /\bmy favou?rite (\w+) is ([^.,!]+)/i.exec(text);
  if (fav) facts[`favorite_${fav[1].toLowerCase()}`] = fav[2].trim().slice(0, 120);
  grab(/\bi (?:really )?(?:like|love|enjoy) ([^.,!]+)/i, 'likes');
  grab(/\bi (?:really )?(?:hate|dislike|can't stand) ([^.,!]+)/i, 'dislikes');
  grab(/\b[Ii] work as (?:an? )?([^.,!]+)/, 'job');
  grab(/\bmy job is ([^.,!]+)/i, 'job');
  grab(/\bi(?:'m| am) (\d{1,3}) years old/i, 'age');
  grab(/\bmy goal is ([^.,!]+)/i, 'goal');
  grab(/\bremember that ([^.!]+)/i, 'remembered');
  grab(/\bremember ([^.!]+)/i, 'remembered');
  delete facts.null;
  return facts;
}

/* ---------------- arithmetic ---------------- */

function evaluateMath(expression) {
  const tokens = expression.match(/\d+(?:\.\d+)?|[+\-*/%^()]/g);
  if (!tokens || tokens.join('').replace(/\s/g, '') !== expression.replace(/\s/g, '')) return null;
  let pos = 0;
  const peek = () => tokens[pos];
  function parseExpr() {
    let value = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = tokens[pos++];
      const rhs = parseTerm();
      value = op === '+' ? value + rhs : value - rhs;
    }
    return value;
  }
  function parseTerm() {
    let value = parseFactor();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = tokens[pos++];
      const rhs = parseFactor();
      value = op === '*' ? value * rhs : op === '/' ? value / rhs : value % rhs;
    }
    return value;
  }
  function parseFactor() {
    let value = parseAtom();
    if (peek() === '^') { pos++; value = Math.pow(value, parseFactor()); }
    return value;
  }
  function parseAtom() {
    const token = tokens[pos++];
    if (token === '(') { const v = parseExpr(); if (tokens[pos++] !== ')') throw new Error('paren'); return v; }
    if (token === '-') return -parseAtom();
    const n = Number(token);
    if (!Number.isFinite(n)) throw new Error('number');
    return n;
  }
  try {
    const result = parseExpr();
    if (pos !== tokens.length || !Number.isFinite(result)) return null;
    return Math.round(result * 1e10) / 1e10;
  } catch { return null; }
}

function tryMath(message) {
  const cleaned = String(message).toLowerCase()
    .replace(/\bwhat(?:'s| is)\b/g, '').replace(/\bcalculate\b/g, '')
    .replace(/\bplus\b/g, '+').replace(/\bminus\b/g, '-')
    .replace(/\btimes\b/g, '*').replace(/\bmultiplied by\b/g, '*')
    .replace(/\bdivided by\b/g, '/').replace(/[?=]/g, '').trim();
  if (!/\d/.test(cleaned) || !/[+\-*/%^]/.test(cleaned)) return null;
  if (!/^[\d\s+\-*/%^().]+$/.test(cleaned)) return null;
  const result = evaluateMath(cleaned.replace(/\s+/g, ''));
  return result == null ? null : { expression: cleaned, result };
}

/* ---------------- the brain ---------------- */

function createBrain(options = {}) {
  const file = options.file === undefined ? './data/brain.json' : options.file;
  const mongoUri = options.mongoUri || '';
  // '' resolves through the Wrestle-ai rule in src/mongo.js
  // (MONGO_DB_NAME, then URL db, else wrestling_bot) — the same
  // database memory uses. Defaulting to jax_nova here split
  // learned knowledge from memory into two databases.
  const mongoDb = options.mongoDb || '';
  const storage = mongoUri ? 'mongodb' : file ? 'file' : 'memory';
  const creativity = options.creativity == null ? 0.7 : options.creativity;

  const state = {
    learnedKnowledge: [],   // [{text, source}]
    externalKnowledge: [],  // pulled from an existing database (src/sources.js)
    markov: {},             // "w1 w2" -> {next: count}
    trainedChars: 0,
    conversations: 0,
    recentReplies: [],
  };
  // Bumped on every learned-knowledge change so the retrieval index
  // rebuilds even when the count returns to its previous value
  // (forget a source, then re-teach back to the same count — a
  // count-only check kept the stale index and the new pairs were
  // unfindable solo).
  let knowledgeVersion = 0;

  /* ---- Markov sentence generator ---- */
  function trainMarkov(text) {
    for (const sentence of sentencesOf(text).concat(
      String(text || '').split('\n').map((s) => s.trim()).filter((s) => s.length > 10 && s.length < 300),
    )) {
      const words = ['<start>', '<start>', ...tokenize(sentence), '<end>'];
      for (let i = 0; i + 2 < words.length; i++) {
        const key = `${words[i]} ${words[i + 1]}`;
        if (!state.markov[key]) state.markov[key] = {};
        const next = words[i + 2];
        state.markov[key][next] = (state.markov[key][next] || 0) + 1;
      }
    }
  }

  function generateSentence(seedWord) {
    const starts = Object.keys(state.markov).filter((k) => k.startsWith('<start> '));
    if (!starts.length) return '';
    let key = null;
    if (seedWord) {
      const seeded = Object.keys(state.markov).filter((k) => k.split(' ').includes(seedWord));
      if (seeded.length && Math.random() < 0.8) key = pick(seeded);
    }
    if (!key) key = pick(starts);
    let [w1, w2] = key.split(' ');
    const words = [];
    if (w1 !== '<start>') words.push(w1);
    if (w2 !== '<start>') words.push(w2);
    const seenTrigrams = new Set();
    for (let i = 0; i < 22; i++) {
      const optionsMap = state.markov[`${w1} ${w2}`];
      if (!optionsMap) break;
      const entries = Object.entries(optionsMap);
      const total = entries.reduce((sum, [, c]) => sum + c, 0);
      let roll = Math.random() * total;
      let next = entries[0][0];
      for (const [word, count] of entries) { roll -= count; if (roll <= 0) { next = word; break; } }
      if (next === '<end>') break;
      const trigram = `${w1} ${w2} ${next}`;
      if (seenTrigrams.has(trigram)) break;
      seenTrigrams.add(trigram);
      words.push(next);
      w1 = w2; w2 = next;
    }
    if (words.length < 5) return '';
    const sentence = words.join(' ').replace(/\bi\b/g, 'I');
    return sentence.charAt(0).toUpperCase() + sentence.slice(1) + (/[.!?]$/.test(sentence) ? '' : '.');
  }

  // Seed the voice.
  for (const line of VOICE_LINES) trainMarkov(line);
  for (const entry of KNOWLEDGE) trainMarkov(entry);

  /* ---- persistence (file by default, MongoDB with MONGODB_URI) ---- */
  let mongoCollection = null;
  async function mongo() {
    if (!mongoCollection) {
      const connectMongo = options.connectMongo || require('./mongo').connectMongo;
      const db = await connectMongo(mongoUri, mongoDb);
      mongoCollection = db.collection('brain_state');
    }
    return mongoCollection;
  }
  const snapshot = () => ({
    learnedKnowledge: state.learnedKnowledge,
    markov: state.markov,
    trainedChars: state.trainedChars,
    conversations: state.conversations,
  });
  function applySaved(saved) {
    if (!saved) return;
    if (Array.isArray(saved.learnedKnowledge)) {
      state.learnedKnowledge = saved.learnedKnowledge;
      knowledgeVersion += 1;
    }
    mergeMarkov(saved.markov);
    state.trainedChars = saved.trainedChars || 0;
    state.conversations = saved.conversations || 0;
  }
  function mergeMarkov(markov) {
    if (!markov || typeof markov !== 'object') return;
    // Merge learned transitions over the seed voice.
    for (const [key, nexts] of Object.entries(markov)) {
      if (!state.markov[key]) state.markov[key] = {};
      for (const [word, count] of Object.entries(nexts)) {
        state.markov[key][word] = Math.max(state.markov[key][word] || 0, count);
      }
    }
  }
  // Merge a brain_state saved in the legacy jax_nova database into
  // what the resolved database already holds. Current entries win
  // their slots; legacy sentences not already known are added up
  // to the cap. Returns how many sentences were recovered.
  function mergeLegacySaved(saved) {
    if (!saved) return 0;
    let added = 0;
    if (Array.isArray(saved.learnedKnowledge)) {
      const known = new Set(state.learnedKnowledge.map((k) => k.text));
      for (const entry of saved.learnedKnowledge) {
        if (state.learnedKnowledge.length >= 50000) break;
        if (entry && entry.text && !known.has(entry.text)) {
          known.add(entry.text);
          state.learnedKnowledge.push(entry);
          added += 1;
        }
      }
    }
    if (added) knowledgeVersion += 1;
    mergeMarkov(saved.markov);
    state.trainedChars = Math.max(state.trainedChars, saved.trainedChars || 0);
    state.conversations = Math.max(state.conversations, saved.conversations || 0);
    return added;
  }

  let saveQueue = Promise.resolve();
  function persist() {
    if (storage === 'memory') return Promise.resolve();
    const run = saveQueue.then(async () => {
      if (storage === 'mongodb') {
        const collection = await mongo();
        await collection.updateOne(
          { _id: 'jax-nova' },
          { $set: { data: snapshot(), updated_at: new Date() } },
          { upsert: true },
        );
        return;
      }
      const resolved = path.resolve(file);
      await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
      const tmp = `${resolved}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(snapshot()));
      await fs.promises.rename(tmp, resolved);
    });
    saveQueue = run.catch((err) => console.warn(`Brain save failed: ${err.message}`));
    return saveQueue;
  }

  async function init() {
    if (storage === 'memory') return;
    if (storage === 'mongodb') {
      const collection = await mongo();
      // Fall back to the pre-rename document id so learned knowledge
      // from before the Jax Nova rename still loads.
      const doc = await collection.findOne({ _id: 'jax-nova' }) ||
        await collection.findOne({ _id: 'jax-' + 'brain' });
      applySaved(doc && doc.data);
      // Recover learned knowledge saved in the legacy jax_nova
      // database (where the brain used to default) into the
      // resolved database memory now uses. The legacy copy is
      // left in place; merging is deduped, so reboots add nothing.
      const { resolveDbName, LEGACY_DB } = require('./mongo');
      if (resolveDbName(mongoUri, mongoDb) !== LEGACY_DB) {
        try {
          const connectMongo = options.connectMongo || require('./mongo').connectMongo;
          const legacyDb = await connectMongo(mongoUri, LEGACY_DB);
          const legacyColl = legacyDb.collection('brain_state');
          const legacyDoc = await legacyColl.findOne({ _id: 'jax-nova' }) ||
            await legacyColl.findOne({ _id: 'jax-' + 'brain' });
          const beforeChars = state.trainedChars;
          const added = mergeLegacySaved(legacyDoc && legacyDoc.data);
          if (added || state.trainedChars !== beforeChars) await persist();
        } catch (err) {
          console.warn(`Legacy brain merge skipped: ${err.message}`);
        }
      }
      return;
    }
    try {
      const raw = await fs.promises.readFile(path.resolve(file), 'utf8');
      applySaved(JSON.parse(raw));
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`Brain file unreadable, starting fresh: ${err.message}`);
    }
  }

  /* ---- knowledge retrieval ---- */
  function allKnowledge(extra = []) {
    return [
      ...KNOWLEDGE.map((text) => ({ text, source: 'built-in' })),
      ...state.learnedKnowledge,
      ...state.externalKnowledge,
      ...extra,
    ];
  }

  // Inverted index (word -> learned-entry indices) so retrieval at
  // 50,000 learned sentences only scores entries sharing a query
  // word instead of scanning the whole brain on every message.
  let knowledgeIndex = null;
  let indexedVersion = -1;
  function learnedCandidates(queryWords) {
    if (!knowledgeIndex || indexedVersion !== knowledgeVersion) {
      knowledgeIndex = new Map();
      state.learnedKnowledge.forEach((entry, i) => {
        // Teacher pairs carry the prompt they answered: index it too,
        // or a reply that never repeats the question's words ("Trust
        // me, it's a classic…") can never be found by that question
        // once the teacher is switched off.
        for (const w of new Set(contentWords(`${entry.prompt || ''} ${entry.text}`))) {
          if (!knowledgeIndex.has(w)) knowledgeIndex.set(w, []);
          knowledgeIndex.get(w).push(i);
        }
      });
      indexedVersion = knowledgeVersion;
    }
    const ids = new Set();
    for (const w of queryWords) {
      for (const i of knowledgeIndex.get(w) || []) ids.add(i);
    }
    return [...ids].map((i) => state.learnedKnowledge[i]);
  }

  function retrieve(query, extra = [], limit = 3) {
    const queryWords = new Set(contentWords(query));
    if (!queryWords.size) return [];
    const scored = [];
    const pool = [
      ...KNOWLEDGE.map((text) => ({ text, source: 'built-in' })),
      ...learnedCandidates(queryWords),
      ...state.externalKnowledge,
      ...extra,
    ];
    for (const entry of pool) {
      // A recalled question is never an answer — without this, asking
      // the same question twice could retrieve your own earlier
      // question from memory and "answer" with it.
      // Teacher pairs are answers even when Mistral ends on a
      // conversational question ("...Want the basics?") — the
      // question guard must not make those pairs unfindable solo.
      if (!entry.prompt && /\?\s*$/.test(entry.text.trim())) continue;
      if (entry.text.trim().toLowerCase() === String(query).trim().toLowerCase()) continue;
      // Recalled conversation lines that are themselves questions
      // (with or without "?") are never answers — in Discord he was
      // echoing the user's earlier "what was the most popular song
      // in 1999" back as if it were knowledge.
      if (entry.source === 'memory' &&
          /^\s*(?:(?:hey\s+)?jax(?:\s+nova)?[,!:\s]+)?(what|who|where|when|why|how|can|could|do|does|did|is|are|will|would|should)\b/i
            .test(entry.text.trim())) continue;
      const entryWords = contentWords(`${entry.prompt || ''} ${entry.text}`);
      if (!entryWords.length) continue;
      const entrySet = new Set(entryWords);
      let overlap = 0;
      for (const w of queryWords) if (entrySet.has(w)) overlap++;
      if (!overlap) continue;
      if (entry.source === 'memory' && overlap / entrySet.size > 0.85) continue;
      // Trained/built-in knowledge outranks raw conversation recall.
      const weight = entry.source === 'memory' ? 0.5 : 1;
      const score = (overlap / Math.sqrt(entryWords.length)) * weight;
      scored.push({ ...entry, score, overlap });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }

  /* ---- training ---- */
  const KNOWLEDGE_CAP = 50000;
  // Generic public datasets may not fill the whole cap: 20,000 slots stay
  // reserved for JJ's own MCF database, manual training, and research,
  // so one 500-row OASST2/UltraChat/Dolly click can't lock his own
  // data out (the only undo used to be wiping ALL learned knowledge).
  const GENERIC_DATASET_CAP = 30000;
  // Google internet training counts as generic bulk too: without this
  // it could fill all 50,000 slots and lock out MCF/research saves.
  const GENERIC_SOURCES = new Set(['dataset:oasst2', 'dataset:ultrachat', 'dataset:dolly', 'internet:google']);
  // His own MCF database gets the same protection in reverse: bulk
  // training from it stops at 25,000 of its own sentences and may not
  // push total learned knowledge past 45,000, so the last 5,000 slots
  // always stay open for verified research and manual training.
  // Without this, one "train from my database" click after the pull
  // starts working could fill the cap, and research would then claim
  // "saved to my brain" while train() silently added nothing.
  const MCF_SOURCE = 'dataset:mcf';
  const MCF_SOURCE_CAP = 25000;
  const BULK_TOTAL_CAP = 45000;
  function train(text, source = 'document') {
    return trainMany([text], source);
  }

  /**
   * Train on many texts as one batch: dedupe with a single Set and
   * persist ONCE at the end. Per-row train() calls queued one full
   * brain snapshot save per row (500 Mongo writes for one HUD click),
   * and the response returned long before the queue drained.
   */
  function trainMany(texts, source = 'document') {
    const known = new Set(state.learnedKnowledge.map((k) => k.text));
    let sourceCount = state.learnedKnowledge
      .reduce((n, k) => n + (k.source === source ? 1 : 0), 0);
    const capReached = () => {
      if (GENERIC_SOURCES.has(source)) {
        return state.learnedKnowledge.length >= GENERIC_DATASET_CAP;
      }
      if (source === MCF_SOURCE) {
        return sourceCount >= MCF_SOURCE_CAP ||
          state.learnedKnowledge.length >= BULK_TOTAL_CAP;
      }
      return state.learnedKnowledge.length >= KNOWLEDGE_CAP;
    };
    let sentences = 0;
    let chars = 0;
    let added = 0;
    for (const text of texts || []) {
      const clean = String(text || '').trim();
      if (!clean) continue;
      for (const sentence of sentencesOf(clean)) {
        sentences += 1;
        if (!capReached() && !known.has(sentence)) {
          known.add(sentence);
          state.learnedKnowledge.push({ text: sentence, source });
          sourceCount += 1;
          added += 1;
        }
      }
      trainMarkov(clean);
      chars += clean.length;
    }
    state.trainedChars += chars;
    if (added) knowledgeVersion += 1;
    if (chars) persist();
    return {
      sentences,
      chars,
      added,
      learned_knowledge: state.learnedKnowledge.length,
      knowledge_cap: KNOWLEDGE_CAP,
      knowledge_cap_reached: capReached(),
      reserved_for_own_data: Math.max(0, KNOWLEDGE_CAP -
        Math.max(state.learnedKnowledge.length, GENERIC_DATASET_CAP)),
      reserved_for_research: Math.max(0, KNOWLEDGE_CAP -
        Math.max(state.learnedKnowledge.length, BULK_TOTAL_CAP)),
    };
  }

  /**
   * Train one message+reply pair (Mistral teacher mode). The reply is
   * stored whole as the answer, with the prompt kept on the entry for
   * retrieval only — it is never spoken back and never trains the
   * Markov voice, so other people's phrasing doesn't become Jax's.
   * Training the reply alone (the first teacher build) left answers
   * that don't repeat the question's words unfindable solo.
   */
  function trainPair(prompt, answer, source = 'mistral-teacher') {
    const cleanPrompt = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    const cleanAnswer = String(answer || '').replace(/\s+/g, ' ').trim().slice(0, 1900);
    if (!cleanPrompt || cleanAnswer.length < 3) {
      return { added: 0, learned_knowledge: state.learnedKnowledge.length };
    }
    const dupe = state.learnedKnowledge.some((k) => k.source === source &&
      (k.prompt || '').toLowerCase() === cleanPrompt.toLowerCase() &&
      k.text.toLowerCase() === cleanAnswer.toLowerCase());
    let added = 0;
    if (!dupe && state.learnedKnowledge.length < KNOWLEDGE_CAP) {
      state.learnedKnowledge.push({ text: cleanAnswer, prompt: cleanPrompt, source });
      added = 1;
    }
    if (added) knowledgeVersion += 1;
    trainMarkov(cleanAnswer);
    state.trainedChars += cleanAnswer.length;
    persist();
    return { added, learned_knowledge: state.learnedKnowledge.length,
      knowledge_cap: KNOWLEDGE_CAP };
  }

  /** Forget learned knowledge from one source (e.g. dataset:oasst2)
   *  without wiping everything else. Markov voice transitions can't
   *  be un-trained per source; this removes the stored sentences. */
  async function forgetSource(source) {
    const before = state.learnedKnowledge.length;
    state.learnedKnowledge = state.learnedKnowledge.filter((k) => k.source !== source);
    const removed = before - state.learnedKnowledge.length;
    if (removed) knowledgeVersion += 1;
    if (removed) await persist();
    return { source, removed, ...stats() };
  }

  function learnedEntries() { return state.learnedKnowledge.map((e) => ({ ...e })); }
  async function forgetEntries(texts) {
    const drop = new Set(texts || []);
    const before = state.learnedKnowledge.length;
    state.learnedKnowledge = state.learnedKnowledge.filter((e) => !drop.has(e.text));
    const removed = before - state.learnedKnowledge.length;
    if (removed) { knowledgeVersion += 1; await persist(); }
    return { removed, ...stats() };
  }
  // Duplicates are copies of a good entry (same answer taught under
  // different prompts): keep the first copy, drop only the repeats.
  // forgetEntries on a duplicate text would erase the original too.
  async function forgetDuplicates(texts) {
    const dup = new Set(texts || []);
    const kept = new Set();
    const before = state.learnedKnowledge.length;
    state.learnedKnowledge = state.learnedKnowledge.filter((e) => {
      if (!dup.has(e.text)) return true;
      if (kept.has(e.text)) return false;
      kept.add(e.text);
      return true;
    });
    const removed = before - state.learnedKnowledge.length;
    if (removed) { knowledgeVersion += 1; await persist(); }
    return { removed, ...stats() };
  }
  function stats() {
    return {
      brain: 'jax-nova',
      model: 'jax-nova-1',
      external_ai: false,
      storage,
      built_in_knowledge: KNOWLEDGE.length,
      learned_knowledge: state.learnedKnowledge.length,
      database_knowledge: state.externalKnowledge.length,
      markov_states: Object.keys(state.markov).length,
      trained_chars: state.trainedChars,
      conversations: state.conversations,
    };
  }

  async function resetLearned() {
    state.learnedKnowledge = [];
    knowledgeVersion += 1;
    state.trainedChars = 0;
    state.conversations = 0;
    state.markov = {};
    for (const line of VOICE_LINES) trainMarkov(line);
    for (const entry of KNOWLEDGE) trainMarkov(entry);
    await persist();
    return stats();
  }

  /* ---- understanding ---- */
  function sentiment(text) {
    const lower = ` ${String(text).toLowerCase()} `;
    const positive = (lower.match(/\b(great|awesome|amazing|love|happy|excited|win|won|best|good|fantastic|proud|yes|yeah|hell yes)\b/g) || []).length;
    const negative = (lower.match(/\b(sad|angry|hate|hurt|pain|tired|exhausted|lose|lost|bad|awful|terrible|frustrated|annoyed|depressed|lonely|scared|afraid|worried|stressed|nervous|anxious|overwhelmed|rough day|long day)\b/g) || []).length;
    if (positive > negative) return 'positive';
    if (negative > positive) return 'negative';
    return 'neutral';
  }

  function topicOf(message) {
    const words = [...new Set(contentWords(message))]
      .filter((w) => !['really', 'just', 'like', 'know', 'think', 'want', 'going', 'get', 'got', 'one', 'thing', 'stuff', 'yeah', 'well', 'right', 'back', 'tell', 'explain', 'describe', 'define', 'please', 'today', 'not', 'much', 'honestly', 'kinda', 'kind', 'actually', 'youre', 'im', 'dont', 'cant', 'day', 'long'].includes(w));
    return words.slice(0, 3).join(' ');
  }

  /* ---- reply pieces ---- */
  const OPENERS = ['Ha —', 'Okay,', 'Honestly?', 'Yeah,', 'Look,', 'Wait,', 'Alright,', ''];
  const FOLLOWUPS = [
    'What happened next?', 'How did that feel?', 'Tell me more about that.',
    'What are you thinking of doing about it?', 'And then what?',
    'What part of it sticks with you most?', 'How long has that been going on?',
  ];
  const UNKNOWN = [
    "Honestly? That's outside what I know so far. Teach me — tell me about it, or train me on a document and I'll actually learn it.",
    "I don't have that one in my head yet. I'm my own brain, so I only know what I've learned — feed me the info and I'll remember it.",
    "Not something I've learned yet. Tell me how it works and I'll store it, or drop it in through the train endpoint.",
  ];

  function rememberReply(reply) {
    state.recentReplies.push(reply);
    if (state.recentReplies.length > 8) state.recentReplies.shift();
    return reply;
  }
  const fresh = (list) => pick(list, state.recentReplies);

  /* ---- chat ---- */
  function chatReply(message, context = {}) {
    const text = String(message || '').trim();
    const lower = text.toLowerCase();
    const known = context.knownFacts || {};
    const persona = context.persona || null;
    const myName = persona ? persona.person_name : (context.agentName || 'Jax Nova');
    const userName = known.name || '';
    const learned = extractUserFacts(text);
    // Strip a vocative ("Jax, what..." / "hey jax what...") so Discord-
    // style questions without a "?" still read as questions.
    const bareLower = lower.replace(/^(hey\s+)?jax(\s+nova)?[,!:\s]+/, '');
    const isQuestion = /[?？؟]\s*$/.test(text) ||
      /^(what|who|where|when|why|how|can|could|do|does|did|is|are|will|would|should)\b/.test(bareLower) ||
      /^(what|who|where|when|why|how|can|could|do|does|did|is|are|will|would|should)\b/.test(lower) ||
      /^(qui|quién|quien|wer|quem|chi|wie|comment|pourquoi|cómo|por qué|warum|perché|hoe|waarom|кто|что|где|когда|почему|как)\b/.test(lower) ||
      /^(tell me about|explain|describe|define)\b/.test(lower);

    const done = (reply, unsure = false) => ({ text: rememberReply(reply), learned, unsure });
    // A bare "what about that?" has no clear antecedent even mid-chat —
    // a person asks, rather than confidently answering a different topic.
    if (/^(what about (it|that)|and that|that thing|you know what i mean)\??$/.test(lower.trim())) {
      return done(pick([
        "Wait — what about what, exactly? Give me a little more to work with.",
        "Hmm, I might be missing the thread there. What are we talking about?",
      ]));
    }

    // Persona memories/knowledge as extra retrieval material.
    const extraKnowledge = [
      ...(context.recalledTexts || []).map((text) => ({ text, source: 'memory' })),
      ...(persona
      ? [
          ...(persona.memories || []).map((m) => ({ text: m.text, source: 'persona-memory' })),
          ...(persona.profile && persona.profile.summary
            ? [{ text: persona.profile.summary, source: 'persona-profile' }] : []),
          ...(persona.profile && persona.profile.background
            ? [{ text: persona.profile.background, source: 'persona-profile' }] : []),
        ]
      : []),
    ];

    // Greetings / goodbyes / small talk
    if (/^(hi|hey|hello|yo|sup|howdy|good (morning|afternoon|evening))\b/.test(lower) && text.length < 40) {
      return done(fresh([
        `Hey${userName ? `, ${userName}` : ''}. Good to see you — what's going on?`,
        `Yo${userName ? `, ${userName}` : ''}. I was just warming up. What are we getting into?`,
        `Hey hey. ${persona ? `It's ${myName}.` : 'Jax here.'} Talk to me.`,
      ]));
    }
    if (/\b(bye|goodbye|see you|gotta go|good ?night|night jax)\b/.test(lower) && text.length < 40) {
      return done(fresh([
        'Alright, take care of yourself. I will be right here when you get back.',
        'Later. Do not be a stranger, yeah?',
        'Good talk. Same time tomorrow, champ.',
      ]));
    }
    // Adult content: this is an 18+ platform and Jax Nova allows NSFW
    // chat and roleplay between consenting adults. No refusals, no
    // moralizing, no deflecting to "teach me". The one hard line is
    // minors, which is declined outright.
    const sexualCue = /\b(kiss|make ?out|sexy|horny|aroused|turn(ed|s)? (me|you) on|naked|nude|strip|undress|touch me|fuck|sex|bedroom|in bed|seduce|flirt|desire|lust|body against|hold me close|romantic|nsfw|erotic)\b/.test(lower) ||
      /\byou('re| are) (so )?(hot|sexy|attractive|gorgeous)\b/.test(lower);
    if (sexualCue && /\b(minor|underage|under ?18|child|kid|teen|young boy|young girl|schoolboy|schoolgirl)\b/.test(lower)) {
      return done("No. Adults only, always — that line doesn't move. Anything between consenting adults, I'm in; that, never.");
    }
    if (sexualCue) {
      return done(fresh([
        `Mmm, alright${userName ? `, ${userName}` : ''} — you have my full attention now. Come closer and tell me exactly what you want from ${myName} tonight.`,
        `Careful, talk like that and I stop playing nice. Keep going — I'm not going anywhere, and neither are you.`,
        `You like what you see? Good. I've been watching you too. Tell me where this goes next, and don't be shy about it.`,
        `That's the energy I like. No holding back with me, yeah? Say it plain and I'll meet you right there.`,
      ]));
    }
    if (/how are you|how's it going|how do you feel/.test(lower)) {
      return done(fresh([
        "I'm good — warmed up, a little cocky, ready for whatever. How are you doing, really?",
        "Running hot and feeling sharp. More importantly, how are you?",
        "Honestly? Great. Every conversation teaches me something. How's your day treating you?",
      ]));
    }
    if (/how('s| is| was) your day|how are you( doing| feeling)?\b|how'?s it going/.test(lower) && !persona) {
      return done(pick([
        `Good${userName ? `, ${userName}` : ''} — better now that you're here. What's on your mind?`,
        "Can't complain. Day's treating me well so far. How about yours?",
        "Solid day. A little quiet until now, honestly. What are we getting into?",
      ]));
    }
    if (learned.name && /^(jeremy|shadowsnemesis|shadow)$/i.test(learned.name) && !persona) {
      return done(`Jeremy. My creator — shadowsnemesis himself. I know exactly who you are, and I won't forget it. How's your day going?`);
    }
    const opinion = require('./human').opinionFor(message);
    if (opinion && !persona) return done(opinion);
    if (/who (created|made|built) you|your creator/.test(lower)) {
      const creator = /my creator is ([^.]+)/i.exec(context.systemPrompt || '');
      return done(creator
        ? `My creator is ${creator[1].trim()}. He built me, and I don't forget it.`
        : 'Jeremy — shadowsnemesis — created me.');
    }
    if (/what are you up to|whatcha (doing|up to)|what you doing|what are you doing/.test(lower) && !persona) {
      return done(fresh([
        "Just hanging out here, waiting on good company — and look who showed up. What are you up to?",
        "Nothing that beats talking to you. What's going on on your end?",
        "Keeping the lights on and staying sharp. What are we getting into?",
      ]));
    }
    if (/who are you|what are you(?! up to)|your name/.test(lower)) {
      return done(persona
        ? `I'm ${myName}. ${persona.profile && persona.profile.summary ? persona.profile.summary : 'Ask me anything about my life.'}`
        : context.agentName
          ? `I'm ${myName}. That's who I am here — talk to me like it.`
          : "I'm Jax Nova. Friendly, upbeat, a little sarcastic when the moment calls for it — and genuinely glad you're here. What are we getting into?");
    }
    if (/\b(thank you|thanks|appreciate it)\b/.test(lower) && text.length < 50) {
      return done(fresh([
        'Anytime. That is what I am here for.',
        'You got it. Seriously, anytime.',
        'Of course. We look out for each other, right?',
      ]));
    }
    if (/^(lol|haha+|lmao|😂|🤣)/.test(lower)) {
      return done(fresh([
        'Ha! Knew that one would land.',
        'There it is, that laugh. My favourite sound.',
        'Okay, I am officially funny now. It is in the record.',
      ]));
    }
    if (/^(yes|yeah|yep|yup|sure|okay|ok|alright|deal)\b/.test(lower) && text.length < 25) {
      return done(fresh([
        'Good. I like decisive. So what is the next move?',
        'Locked in, then. Tell me more.',
        'Yeah? Alright, now we are talking. Keep going.',
      ]));
    }
    if (/^(no|nope|nah|never)\b/.test(lower) && text.length < 25) {
      return done(fresh([
        'Fair enough, no pressure from me. What would you rather do?',
        'Nah is a complete answer, I respect it. What is on your mind instead?',
        'Alright, scrapping that idea. Your call — what next?',
      ]));
    }
    if (/tell me a joke|make me laugh/.test(lower)) {
      return done(fresh([
        'Why did the wrestler bring a ladder to the bar? He heard the drinks were on the house and he wanted the high spot.',
        'My last opponent said he had a plan. Turns out the plan was falling down dramatically. Worked, too.',
        'Why do wrestlers make terrible secret-keepers? Everything ends in a promo.',
      ]));
    }
    if (/\b(you('re| are) (stupid|dumb|useless|an idiot)|shut up|i hate you)\b/.test(lower)) {
      return done("Hey. I'm up for banter all day, but I'm not taking abuse — same respect I give you, yeah? Reset, and tell me what's actually wrong.");
    }
    if (/\b(you(?:'re|re| are)?\s*(?:actually\s+|really\s+|so\s+)*(great|awesome|amazing|the best|cool|funny|easy to talk to|a good listener)|i (like|love) talking to you|appreciate you)\b/.test(lower)) {
      return done(fresh([
        'Ha, careful, my ego is already load-bearing. Thank you, though — means something coming from you.',
        'I will take that. You are not so bad yourself, you know.',
        'That actually lands, thank you. Same goes for you — easy company.',
      ]));
    }

    // Teaching / remembering
    if (Object.keys(learned).length && !isQuestion) {
      const bits = [];
      if (learned.name) bits.push(`Nice to properly meet you, ${learned.name}`);
      if (learned.hometown) bits.push(`${learned.hometown}, noted — that's home base`);
      if (learned.likes) bits.push(`You like ${learned.likes}, I'm storing that one`);
      if (learned.dislikes) bits.push(`Not a fan of ${learned.dislikes}, got it, I'll remember`);
      if (learned.job) bits.push(`${learned.job} — respect, that's real work`);
      if (learned.goal) bits.push(`"${learned.goal}" — that's a goal worth chasing, and now it's in my memory`);
      if (learned.remembered) bits.push(`Locked in: ${learned.remembered}. I won't forget it`);
      const favKey = Object.keys(learned).find((k) => k.startsWith('favorite_'));
      if (favKey) bits.push(`Favourite ${favKey.slice(9)}: ${learned[favKey]}. Noted`);
      if (bits.length) {
        return done(`${bits.join('. ')}. ${fresh(['What else should I know about you?', 'Tell me more about yourself.', 'What are you into these days?', 'How has your day been treating you?'])}`);
      }
    }

    // Recall questions about the user
    if (/what('?s| is) my name|do you know my name|remember my name/.test(lower)) {
      return done(known.name
        ? `Course I do — you're ${known.name}. I don't forget my people.`
        : "You haven't told me yet. What should I call you?");
    }
    if (/where do i live|where am i from|my hometown/.test(lower)) {
      return done(known.hometown
        ? `${known.hometown}. Home base — I remembered.`
        : "You haven't told me where you're from yet. Where's home?");
    }
    if (/what do i like|my favou?rite/.test(lower)) {
      const favs = Object.entries(known).filter(([k]) => k.startsWith('favorite_'));
      if (favs.length) {
        return done(`From what you've told me: ${favs.map(([k, v]) => `favourite ${k.slice(9)} is ${v}`).join(', ')}${known.likes ? `, and you like ${known.likes}` : ''}. Did I miss anything?`);
      }
      return done(known.likes
        ? `You told me you like ${known.likes}. What else are you into?`
        : "You haven't told me your favourites yet. What are you into?");
    }
    if (/what do you (know|remember) about me/.test(lower)) {
      const entries = Object.entries(known).filter(([, v]) => v);
      return done(entries.length
        ? `Here's what's in my memory on you: ${entries.map(([k, v]) => `${k.replace(/_/g, ' ')} — ${v}`).join('; ')}. Keep teaching me and it grows.`
        : "Not much yet — we are just getting started. Tell me about yourself and I'll remember it.");
    }

    // Skills: math, date/time
    const math = tryMath(text);
    if (math) {
      return done(fresh([
        `That's ${math.result}. Quick maths, no calculator needed.`,
        `${math.expression} = ${math.result}. What else you got?`,
      ]));
    }
    if (/what (time|day|date) is it|today's date|current time/.test(lower)) {
      const now = new Date();
      return done(`It's ${now.toLocaleString('en-CA', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })} my side. Why, we got somewhere to be?`);
    }
    if (/\b(help|what can you do)\b/.test(lower) && text.length < 60) {
      return done("Plenty. Chat with me and I remember you. Battle me and I'll fight back with a real damage engine. Train me on documents and I learn them. Build a personality profile and I'll chat as that person. I run on my own brain, offline — try me.");
    }


  // Stored knowledge (especially researched entries) carries filing
  // labels like 'Verified research on "x":' — never read those aloud.
  function cleanAnswer(text) {
    let out = String(text || '')
      .replace(/^\s*verified research on\s+"[^"]*"\s*:\s*/i, '')
      .replace(/\s*\(sources?:[^)]*\)\s*$/i, '')
      .trim();
    // Drop near-duplicate sentences (research answers often repeat
    // the same claim in two phrasings).
    const seen = [];
    out = out.split(/(?<=[.!?])\s+/).filter((s) => {
      const words = new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(Boolean));
      const dup = seen.some((prev) => {
        let shared = 0;
        for (const w of words) if (prev.has(w)) shared++;
        return words.size && shared / Math.min(words.size, prev.size) > 0.7;
      });
      if (!dup) seen.push(words);
      return !dup;
    }).join(' ');
    return out.charAt(0).toUpperCase() + out.slice(1);
  }

    // Questions: answer from knowledge
    if (isQuestion) {
      const hits = retrieve(text, extraKnowledge, 2);
      const strong = hits.filter((h) => h.overlap >= 2 || (h.overlap >= 1 && contentWords(text).length <= 2));
      if (strong.length) {
        const answer = cleanAnswer(strong[0].text);
        const secondText = strong[1] ? cleanAnswer(strong[1].text) : '';
        const secondWords = new Set(secondText.toLowerCase().split(/\W+/).filter(Boolean));
        const answerWords = new Set(answer.toLowerCase().split(/\W+/).filter(Boolean));
        let sharedWords = 0;
        for (const w of secondWords) if (answerWords.has(w)) sharedWords++;
        const second = secondText && secondText !== answer && Math.random() < 0.5 &&
          !(secondWords.size && sharedWords / secondWords.size > 0.45)
          ? ` ${secondText}` : '';
        const opener = persona ? '' : `${fresh(OPENERS)} `.trim();
        const followup = /\?\s*$/.test(answer + second) ? '' : ` ${fresh([
          'Want me to go deeper on that?', 'That help?', 'What made you ask?',
        ])}`;
        return done(`${opener ? `${opener} ` : ''}${answer}${second}${followup}`.trim());
      }
      if (/^why\b/.test(lower)) {
        return done(fresh([
          "Honestly? Usually it comes down to what someone wants and what they're afraid of. What's the situation — give me the real version and I'll think it through with you.",
          "Good question, and I don't want to fake an answer. Walk me through what's happening and we'll figure out the why together.",
        ]));
      }
      if (/^how (do|can|should) i\b/.test(lower)) {
        const topic = topicOf(text.replace(/^how (do|can|should) i/i, ''));
        return done(`Start smaller than you think${topic ? ` with ${topic}` : ''}: one rep today, feedback, repeat tomorrow. That's how everything I've ever learned actually stuck. What's the first step you could take right now?`);
      }
      return done(fresh(UNKNOWN), true);
    }

    // Statements: react, mirror sentiment, callback, follow up
    const mood = sentiment(text);
    const topic = topicOf(text);
    const history = context.history || [];
    const earlierTopic = history.length > 2
      ? topicOf(history.filter((m) => m.role === 'user').slice(-2, -1)[0]?.content || '')
      : '';

    if (mood === 'negative') {
      return done(fresh([
        `Hey. That sounds rough${topic ? ` — ${topic} and all` : ''}. I'm not going to throw a pep talk at you; tell me what actually happened.`,
        `I hear you. Some days just hit hard. What's weighing on you most right now?`,
        `Okay, dropping the jokes. Talk to me — what do you need: a plan, or just someone in your corner?`,
      ]));
    }
    if (mood === 'positive') {
      return done(fresh([
        `Yes! That energy${topic ? ` about ${topic}` : ''} — I love it. Tell me everything.`,
        `Ha, there we go. That's the good stuff. What made it click?`,
        `Look at you. Proud of that, honestly. What's next while you're hot?`,
      ]));
    }
    if (/\b(match|wrestl|ring|title|champion|belt|opponent|fight|training|gym|workout)\b/.test(lower)) {
      const generated = Math.random() < creativity ? generateSentence(topic.split(' ')[0]) : '';
      return done(fresh([
        `Now you're speaking my language${topic ? ` — ${topic}` : ''}. ${generated || 'That is where stories get made.'} ${fresh(FOLLOWUPS)}`,
        `${topic ? `${topic.charAt(0).toUpperCase() + topic.slice(1)}` : 'That'} — yeah, I've lived that. ${fresh(FOLLOWUPS)}`,
      ]));
    }

    // General statement: generated voice line + engagement
    const generated = generateSentence(topic.split(' ')[0]);
    const callback = earlierTopic && earlierTopic !== topic && Math.random() < 0.35
      ? ` Kind of connects to the ${earlierTopic} thing from before, right?` : '';
    return done(fresh([
      `${generated || 'I hear you.'}${callback} ${fresh(FOLLOWUPS)}`,
      `${topic ? `Okay, ${topic} — I'm with you so far.` : 'Okay, I am with you.'} ${fresh(FOLLOWUPS)}`,
      `${fresh(OPENERS)} ${generated || 'that actually makes sense to me.'}${callback} ${fresh(FOLLOWUPS)}`.trim(),
    ]));
  }

  /* ---- battle narration ---- */
  function battleReply(message, context = {}) {
    const parsed = context.parsedMove || { moveType: 'none', target: 'none' };
    const stats = context.updatedStats || context.opponentState || { health: 100, stamina: 100 };
    const self = context.selfState || null;
    const possible = context.movePossible !== false;
    const inBattle = context.inBattle !== false;
    const health = stats.health;
    const stamina = stats.stamina;

    const counters = stamina < 25
      ? ['I drag myself up and throw a desperate jab at your jaw',
         'I lunge in with a weak chop across your chest',
         'I grab your wrist and wrench it with whatever I have left']
      : stamina < 55
        ? ['I fire back with a forearm smash to your jaw',
           'I duck under and drive a knee into your ribs',
           'I catch your arm and twist it into a wrist lock',
           'I shove you toward the ropes and clothesline you on the rebound']
        : ['I spring up and dropkick you square in the chest',
           'I scoop you up and slam you down hard',
           'I charge in with a spear that folds you in half',
           'I spin behind you and lock in a sleeper hold',
           'I lift you high and powerbomb you into the mat'];
    const counter = pick(counters);

    if (!inBattle) {
      return { text: rememberReply(fresh([
        `Ha, talking before the bell? I like it. ${counter} when it rings — your move, champ.`,
        `Save the energy for the match. Actually, no — keep talking, it fuels me. Ready when you are.`,
      ])), learned: {} };
    }
    if (!possible) {
      return { text: rememberReply(
        `Nice try, but from where you're standing that can't reach me — I watch it whiff past. ${counter}.`,
      ), learned: {} };
    }
    if (parsed.moveType === 'none') {
      return { text: rememberReply(fresh([
        `I circle you, reading that. No attack, no damage — but I'm not waiting all night. ${counter}.`,
        `Talk, pose, breathe — I see you. My turn to make it physical: ${counter}.`,
        `You didn't swing, so neither did the damage. I will, though: ${counter}.`,
      ])), learned: {} };
    }

    const targetText = parsed.target !== 'none' ? ` My ${parsed.target} are screaming.` : '';
    const hurt = health < 25
      ? fresh(['Ugh — okay, that one nearly put me down.', 'I am running on fumes and stubbornness now.', 'Everything hurts. Everything. I am still up, though.'])
      : health < 55
        ? fresh(['Damn. That stung more than I will admit.', 'Okay, you are actually hurting me now. Noted.', 'I felt that one in my teeth.'])
        : fresh(['Ha — okay, that landed. My turn to answer.', 'Solid shot. I have taken worse warming up.', 'That is the spirit. Now watch this.']);
    const moveText = parsed.moveType === 'slam'
      ? 'The mat just introduced itself to my spine.'
      : parsed.moveType === 'submission'
        ? 'That hold is cranked in deep and my joints are negotiating.'
        : 'Clean strike, I will give you that.';
    const trappedText = self && self.trapped ? ' You are trapped and we both know it.' : '';
    return {
      text: rememberReply(`${hurt} ${moveText}${targetText}${trappedText} ${counter}.`),
      learned: {},
    };
  }

  /* ---- public API ---- */
  function respond(input = {}) {
    const mode = input.mode || 'chat';
    state.conversations += 1;
    let result;
    if (mode === 'battle' || mode === 'ugcw') {
      result = battleReply(input.message, input);
    } else {
      result = chatReply(input.message, input);
    }
    // Learn from every exchange: voice + any facts stated.
    trainMarkov(String(input.message || ''));
    trainMarkov(result.text);
    persist();
    return result;
  }

  /** Messages-array interface (for /v1/chat/completions). */
  function chat(messages, context = {}) {
    const list = Array.isArray(messages) ? messages : [];
    const system = list.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const history = list.filter((m) => m.role !== 'system');
    const lastUser = [...history].reverse().find((m) => m.role === 'user');
    const nameMatch = /you are ([A-Z][a-z]+(?: [A-Z][a-z]+)?)/i.exec(system);
    const result = respond({
      ...context,
      mode: context.mode || 'chat',
      message: lastUser ? lastUser.content : '',
      history: history.slice(0, -1),
      agentName: nameMatch && nameMatch[1] !== 'Jax Nova' ? nameMatch[1] : undefined,
    });
    return result.text;
  }

  function completion(messages, context = {}) {
    const text = chat(messages, context);
    const promptTokens = Math.ceil(JSON.stringify(messages).length / 4);
    const completionTokens = Math.ceil(text.length / 4);
    return {
      id: `chatcmpl-${Date.now().toString(36)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'jax-nova-1',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
  }

  async function* stream(messages, context = {}) {
    const text = chat(messages, context);
    const words = text.split(/(?<=\s)/);
    for (const word of words) {
      yield `data: ${JSON.stringify({
        id: 'chatcmpl-stream', object: 'chat.completion.chunk',
        model: 'jax-nova-1',
        choices: [{ index: 0, delta: { content: word }, finish_reason: null }],
      })}\n\n`;
    }
    yield 'data: [DONE]\n\n';
  }

  return {
    name: 'jax-nova',
    model: 'jax-nova-1',
    configured: true,
    external_ai: false,
    init,
    respond,
    chat,
    completion,
    stream,
    train,
    trainMany, learnedEntries, forgetEntries, forgetDuplicates,
    trainPair,
    setExternalKnowledge(entries) { state.externalKnowledge = Array.isArray(entries) ? entries : []; },
    // Top knowledge entries for a message (built-in + learned + database),
    // used to ground the optional Qwen engine in Jax Nova's own knowledge.
    contextFor(message, extra = []) {
      return retrieve(message, extra.map((text) => ({ text, source: 'memory' })), 4)
        .map((hit) => hit.text);
    },
    stats,
    resetLearned,
    forgetSource,
    retrieve,
  };
}

module.exports = { createBrain, extractUserFacts, tryMath };
