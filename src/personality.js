'use strict';

const crypto = require('crypto');
const { extractUserFacts } = require('./brain');

/**
 * Personality profiles: turn a document about a person into a saved persona
 * (profile + memories + a system prompt), then chat as them via
 * /wrestling_chat with person_name. Also the learn-from-chat extraction.
 */

const PRIVACY_NOTICE =
  'Profiles are stored on this server under your user_id. Only upload documents ' +
  'about people who have consented, and delete a profile any time with ' +
  'DELETE /personality_profile.';

function parseJsonLoose(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/```(?:json)?/gi, '').trim();
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
  }
  return null;
}

const asArray = (v) => (Array.isArray(v) ? v.map(String).filter(Boolean) : v ? [String(v)] : []);

function normalizeProfile(raw, personName) {
  const p = raw && typeof raw === 'object' ? raw : {};
  return {
    person_name: String(p.person_name || personName || '').trim(),
    summary: String(p.summary || ''),
    traits: asArray(p.traits),
    speaking_style: String(p.speaking_style || ''),
    likes: asArray(p.likes),
    dislikes: asArray(p.dislikes),
    background: String(p.background || ''),
    relationships: asArray(p.relationships),
    catchphrases: asArray(p.catchphrases),
  };
}

function normalizeMemories(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map((m) => {
      const text = typeof m === 'string' ? m : m && m.text ? String(m.text) : '';
      if (!text.trim()) return null;
      return {
        id: (m && m.id) || crypto.randomUUID(),
        text: text.trim().slice(0, 600),
        confidence: ['high', 'medium', 'low'].includes(m && m.confidence) ? m.confidence : 'medium',
      };
    })
    .filter(Boolean)
    .slice(0, 100);
}

function profileSystemPrompt(profile) {
  const lines = [
    `You are ${profile.person_name}. Speak in first person as ${profile.person_name}, ` +
    'never as an AI assistant. Never describe physical actions or stage directions; ' +
    'let emotion come through your wording. Use contractions and talk like a real person.',
  ];
  if (profile.summary) lines.push(`Who you are: ${profile.summary}`);
  if (profile.traits.length) lines.push(`Your traits: ${profile.traits.join(', ')}.`);
  if (profile.speaking_style) lines.push(`How you talk: ${profile.speaking_style}`);
  if (profile.likes.length) lines.push(`You like: ${profile.likes.join(', ')}.`);
  if (profile.dislikes.length) lines.push(`You dislike: ${profile.dislikes.join(', ')}.`);
  if (profile.background) lines.push(`Your background: ${profile.background}`);
  if (profile.relationships.length) lines.push(`People in your life: ${profile.relationships.join('; ')}.`);
  if (profile.catchphrases.length) lines.push(`Things you actually say: ${profile.catchphrases.join(' / ')}`);
  return lines.join('\n');
}

function formatMemoriesForModel(memories, query) {
  const usable = (memories || []).filter((m) => m && m.confidence !== 'low' && m.text);
  if (!usable.length) return '';
  let picked = usable;
  if (query) {
    const q = new Set(String(query).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
    const scored = usable
      .map((m) => ({ m, score: (m.text.toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((w) => q.has(w)).length }))
      .sort((a, b) => b.score - a.score);
    const relevant = scored.filter((s) => s.score > 0).map((s) => s.m);
    picked = [...relevant, ...usable.filter((m) => !relevant.includes(m))].slice(0, 12);
  }
  return 'Things you remember (use naturally, do not recite as a list):\n' +
    picked.map((m) => `- ${m.text}`).join('\n');
}

function mergeMemories(existing, learned) {
  const seen = new Set((existing || []).map((m) => m.text.toLowerCase()));
  const merged = [...(existing || [])];
  for (const memory of normalizeMemories(learned)) {
    if (seen.has(memory.text.toLowerCase())) continue;
    seen.add(memory.text.toLowerCase());
    merged.push(memory);
  }
  return merged.slice(-100);
}

/**
 * Local profile extraction — the brain reads the document itself.
 * Pattern-based: names, traits, likes/dislikes, catchphrases, and the
 * most fact-dense sentences become memories.
 */
const TRAIT_WORDS = ['cocky','loyal','kind','funny','sarcastic','confident','shy','loud','quiet','fierce','gentle','stubborn','charming','reckless','calm','intense','playful','proud','humble','fearless','witty','warm','cold','ruthless','honest','mysterious','energetic','laid-back'];

function analyzeDocument({ text, personName }) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const sentences = (clean.match(/[^.!?]+[.!?]+/g) || [clean.slice(0, 400)])
    .map((x) => x.trim()).filter(Boolean);
  const lower = clean.toLowerCase();

  let name = personName || '';
  if (!name) {
    const m = /\b(?:name is|called|this is) ([A-Z][a-z]+(?: [A-Z][a-z]+)?)/.exec(clean) ||
      /^([A-Z][a-z]+(?: [A-Z][a-z]+)?) is\b/.exec(clean);
    if (m) name = m[1];
  }

  const traits = TRAIT_WORDS.filter((t) => new RegExp(`\\b${t}\\b`).test(lower)).slice(0, 8);
  const grabList = (regex) => {
    const out = [];
    for (const m of clean.matchAll(regex)) {
      for (const part of m[1].split(/,| and /)) {
        const item = part.trim().replace(/[.!]+$/, '');
        if (item && item.length < 60) out.push(item);
      }
    }
    return [...new Set(out)].slice(0, 8);
  };
  const likes = grabList(/\b(?:likes|loves|enjoys) ([^.!?]+)/gi);
  const dislikes = grabList(/\b(?:dislikes|hates|can't stand) ([^.!?]+)/gi);
  const catchphrases = [...clean.matchAll(/"([^"]{3,60})"/g)].map((m) => m[1]).slice(0, 5);
  const styleMatch = /\b(?:speaks|talks) ([^.!?]+)/i.exec(clean);

  // Memories: sentences with concrete facts (numbers, titles, places, events).
  const scored = sentences.map((sentence) => ({
    sentence,
    score: (/\d/.test(sentence) ? 2 : 0) +
      (/\b(won|title|champion|born|trained|moved|started|beat|defeated|signed|joined|first)\b/i.test(sentence) ? 2 : 0) +
      (sentence.length > 40 && sentence.length < 220 ? 1 : 0),
  })).sort((a, b) => b.score - a.score);

  const profile = normalizeProfile({
    person_name: name,
    summary: sentences.slice(0, 3).join(' ').slice(0, 600),
    traits,
    speaking_style: styleMatch ? styleMatch[1].trim().slice(0, 200) : '',
    likes,
    dislikes,
    background: sentences.slice(3, 6).join(' ').slice(0, 600),
    relationships: grabList(/\b(?:rival|friend|partner|brother|sister|trainer|coach)(?: is|:) ([^.!?]+)/gi),
    catchphrases,
  }, name);

  return {
    profile,
    memories: normalizeMemories(
      scored.filter((x) => x.score > 0).slice(0, 20)
        .map((x) => ({ text: x.sentence, confidence: x.score >= 3 ? 'high' : 'medium' })),
    ),
  };
}

/** Learn key_info about the user from one chat message (local extraction). */
function extractChatPersonality(message) {
  return extractUserFacts(message);
}

function formatChatPersonality(keyInfo) {
  const entries = Object.entries(keyInfo || {}).filter(([, v]) => v);
  if (!entries.length) return '';
  return 'What you know about the person you are talking to (use naturally, do not recite):\n' +
    entries.map(([k, v]) => `- ${k}: ${v}`).join('\n');
}

/** Learn new persona memories from a conversation (local extraction). */
function extractConversationMemories({ personName, messages }) {
  const learned = [];
  for (const m of messages || []) {
    if (m.role !== 'user') continue;
    const facts = extractUserFacts(m.content);
    for (const [key, value] of Object.entries(facts)) {
      learned.push({ text: `${personName} — ${key.replace(/_/g, ' ')}: ${value}`, confidence: 'medium' });
    }
    if (/\b(won|beat|defeated|signed|started|moved|trained)\b/i.test(m.content) && m.content.length > 25) {
      learned.push({ text: m.content.trim().slice(0, 300), confidence: 'low' });
    }
  }
  return normalizeMemories(learned);
}

module.exports = {
  PRIVACY_NOTICE,
  analyzeDocument,
  extractChatPersonality,
  extractConversationMemories,
  formatChatPersonality,
  formatMemoriesForModel,
  mergeMemories,
  normalizeMemories,
  normalizeProfile,
  profileSystemPrompt,
};
