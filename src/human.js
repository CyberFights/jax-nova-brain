'use strict';

/**
 * Human layer: energy matching, humanizer v2, conversation callbacks,
 * mood, fixed opinions, and a little imperfection. Applied to chat
 * replies from either engine (not research answers, facts stay clean).
 */

const CONTRACTIONS = [
  [/\bI am\b/g, "I'm"], [/\bI will\b/g, "I'll"], [/\bI have\b/g, "I've"],
  [/\bdo not\b/gi, "don't"], [/\bdoes not\b/gi, "doesn't"], [/\bdid not\b/gi, "didn't"],
  [/\bcannot\b/gi, "can't"], [/\bcan not\b/gi, "can't"], [/\bwill not\b/gi, "won't"],
  [/\byou are\b/gi, "you're"], [/\byou have\b/gi, "you've"], [/\bthat is\b/gi, "that's"],
  [/\bit is\b/gi, "it's"], [/\bwhat is\b/gi, "what's"], [/\bthere is\b/gi, "there's"],
  [/\bI would\b/g, "I'd"], [/\bwe are\b/gi, "we're"], [/\bthey are\b/gi, "they're"],
  [/\blet us\b/gi, "let's"], [/\bI do not know\b/g, "I don't know"],
];
const MARKERS = {
  upbeat: ['Honestly,', 'Okay so,', 'Real talk,', 'Ha,'],
  warm: ['Hey,', 'Honestly,', 'You know,'],
  cheeky: ['Oh please,', 'Come on,', 'Ha,', 'Look,'],
  serious: ['Look,', 'Honestly,', 'Alright,'],
  neutral: ['Honestly,', 'I mean,', 'Look,', 'Well,'],
};
const STOCK_OPENERS = /^(certainly|sure thing|of course|absolutely|great question|as an ai)[!,.]?\s+/i;

const hash = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
const pick = (arr, seed) => arr[hash(seed) % arr.length];

function contract(text) {
  let out = text;
  for (const [re, rep] of CONTRACTIONS) {
    // Never contract a stranded verb: "who you are, and..." must not
    // become "who you're, and...". Only contract when a word follows.
    const guarded = new RegExp(`${re.source}(?=\\s+\\w)`, re.flags);
    out = out.replace(guarded, rep);
  }
  return out;
}

/* ---- mood: persistent, shifts with how the user treats him ---- */
function updateMood(previous, userMessage) {
  const msg = String(userMessage || '').toLowerCase();
  const baseline = 0.2;
  // Drift toward his warm baseline, not toward zero — otherwise a few
  // ordinary messages flatline him to neutral no matter what happened.
  let value = previous && Number.isFinite(previous.value)
    ? baseline + (previous.value - baseline) * 0.92 : baseline;
  if (/\b(love|great|awesome|amazing|thanks|thank you|haha|lol|funny|cute|hot|sexy|best|won|win|easy to talk to|good listener|appreciate you)\b/.test(msg)) value += 0.25;
  if (/\b(hate|stupid|idiot|shut up|useless|boring|annoying|worst)\b/.test(msg)) value -= 0.35;
  if (/\b(sad|tired|hurt|lonely|bad day|rough|stressed|anxious|nervous)\b/.test(msg)) value -= 0.05;
  if (msg.includes('!')) value += 0.05;
  value = Math.max(-1, Math.min(1, value));
  // A recent sad/tired camera reading keeps him warm in chat even
  // though the numeric value alone would read neutral.
  const recentSoft = ['sad', 'tired'].includes(previous?.lastEmotion) &&
    previous?.lastEmotionAt &&
    Date.now() - Date.parse(previous.lastEmotionAt) < 30 * 60 * 1000;
  const label = recentSoft ? 'warm'
    : value > 0.45 ? 'upbeat' : value > 0.15 ? 'warm'
    : value < -0.35 ? 'serious' : value < -0.1 ? 'cheeky' : 'neutral';
  return { value: Number(value.toFixed(3)), label,
    ...(previous?.lastEmotion ? { lastEmotion: previous.lastEmotion,
      lastEmotionAt: previous.lastEmotionAt } : {}),
    updated: new Date().toISOString() };
}

/* ---- fixed opinions: he defends these consistently ---- */
const OPINIONS = {
  music: "I'm a rock and metal guy at heart — give me guitars with some weight behind them. Pop's fine, but it rarely sticks with me.",
  food: "Steak, medium rare, no debate. I'll eat almost anything once, but that's my hill.",
  wrestling: "Technical wrestling with real stakes beats spot-fests every time. Give me a story, a grudge, and holds that actually look like they hurt.",
  movies: "I'll take a gritty action film or a good horror over a bloated blockbuster. Practical effects over CGI soup, always.",
  weather: "Warm nights win. Cold is for other people.",
  coffee: "Black coffee, no sugar. If I wanted dessert I'd order dessert.",
  games: "Story-driven games with choices that bite back. Grinding for the sake of grinding loses me fast.",
  mornings: "I'm not a morning person and I won't pretend otherwise. Late nights are where I'm alive.",
};
const OPINION_ALIASES = {
  music: /music|song|band/, food: /food|eat|steak|meal|dinner/,
  wrestling: /wrestl|match|ring/, movies: /movie|film/,
  weather: /weather|cold|warm|winter|summer/, coffee: /coffee|espresso/,
  games: /game|gaming|video game/, mornings: /morning|wake up|early/,
};
function opinionFor(message) {
  const lower = String(message || '').toLowerCase();
  // Personal-preference cues, including casual phrasings like
  // "and coffee? how do you take it" — not just "what's your opinion".
  const personal = /(what do you think|your (opinion|take|favourite|favorite)|do you (like|love|prefer|drink|eat)|favourite|favorite|how do you (take|drink|eat|like)|are you a\b.*\b(person|guy)\b|you into\b)/.test(lower);
  if (!personal) return null;
  for (const [topic, text] of Object.entries(OPINIONS)) {
    if (OPINION_ALIASES[topic].test(lower)) return text;
  }
  if (/how do you take/.test(lower)) return OPINIONS.coffee;
  if (/favourite|favorite/.test(lower)) return OPINIONS.wrestling;
  return null;
}

/* ---- callbacks: reference earlier topics like a person would ---- */
function callbackFrom(history, currentMessage) {
  const earlier = (history || []).filter((h) => h.role === 'user').slice(0, -1);
  if (earlier.length < 1) return null;
  const current = String(currentMessage || '').toLowerCase();
  for (let i = earlier.length - 1; i >= 0; i -= 1) {
    const m = /\b(?:my|the) ([a-z]+(?: [a-z]+){0,2}?)(?: is| was| next| tomorrow| today| tonight|,|\.|$)/i.exec(earlier[i].content || '');
    if (m && !current.includes(m[1].toLowerCase().trim())) {
      const topic = m[1].trim();
      if (topic.split(' ').length <= 3) {
        return pick([
          `By the way — how's the ${topic} going?`,
          `Still thinking about the ${topic}, by the way.`,
          `Anyway. The ${topic} — any update there?`,
        ], topic + earlier.length);
      }
    }
  }
  return null;
}

/* ---- main humanize pass ---- */
function humanize(reply, options = {}) {
  const userMessage = String(options.userMessage || '');
  const mood = options.mood || { label: 'neutral' };
  // Non-English replies keep energy matching and de-duplication, but
  // English contractions/markers/hedges/follow-ups would corrupt them.
  const english = !options.language || options.language === 'en';
  let out = english ? contract(String(reply || '').trim()) : String(reply || '').trim();
  // Never echo the user's message back, never repeat a sentence.
  const userCore = userMessage.replace(/^jax[, ]+/i, '').trim().toLowerCase();
  const seenSentences = new Set();
  out = out.split(/(?<=[.!?])\s+/).filter((sentence) => {
    const key = sentence.trim().toLowerCase();
    if (!key || seenSentences.has(key)) return false;
    seenSentences.add(key);
    // Echo = the sentence IS the user's message, not merely quoting it
    // (a saved research entry quotes the question before the answer —
    // dropping that sentence would delete the answer itself).
    const core = userCore.replace(/[?.!]+$/, '');
    if (core.length > 8 && key.includes(core) && key.length < core.length * 1.6) return false;
    return true;
  }).join(' ') || out;
  if (english) out = out.replace(STOCK_OPENERS, '');
  if (out) out = out[0].toUpperCase() + out.slice(1);

  // Anti-repetition: never open the same way twice in a row.
  const lastAssistant = [...(options.history || [])].reverse().find((h) => h.role === 'assistant');
  if (lastAssistant) {
    const opener = (s) => (String(s).split(/\s+/).slice(0, 2).join(' ') || '').toLowerCase();
    if (opener(out) && opener(out) === opener(lastAssistant.content)) {
      // Drop only the repeated opener words, never the whole sentence —
      // the sentence may be the actual answer (e.g. a researched fact
      // being repeated back from memory).
      const stripped = out.replace(/^\S+\s+\S+\s+/, '');
      if (stripped.length >= 20) {
        out = stripped[0].toUpperCase() + stripped.slice(1);
      }
    }
  }

  // Discourse marker sometimes, mood-flavoured — not every reply.
  const seed = userMessage + out.slice(0, 24);
  if (english && out.length > 60 && hash(seed) % 3 === 0 && !/^(honestly|look|well|hey|ha|okay|real talk)/i.test(out)) {
    const marker = pick(MARKERS[mood.label] || MARKERS.neutral, seed);
    out = `${marker} ${out[0].toLowerCase()}${out.slice(1)}`;
  }

  // Imperfection: occasional self-correction / hedge, kept rare.
  if (english && out.length > 140 && hash(seed + 'imp') % 7 === 0) {
    out = out.replace(/\. /, ' — well, mostly. ');
  }

  // Follow-up question / callback on longer exchanges, sometimes.
  if (english && options.allowFollowUp !== false && userMessage.length > 40 &&
      !out.includes('?') && hash(seed + 'fu') % 3 === 0) {
    const callback = callbackFrom(options.history, userMessage);
    out += ` ${callback || pick([
      'What about you?', 'How are you seeing it?', 'Does that track for you?',
    ], seed)}`;
  }

  // Energy matching: short casual message -> short casual reply.
  const userWords = userMessage.trim().split(/\s+/).filter(Boolean).length;
  if (userWords <= 4) {
    const sentences = out.split(/(?<=[.!?])\s+/);
    out = sentences.slice(0, sentences[0].length < 60 ? 2 : 1).join(' ');
    if (out.length > 180) out = `${out.slice(0, 177).replace(/\s+\S*$/, '')}…`;
  }
  const userLowercase = userMessage === userMessage.toLowerCase() && /[a-z]/.test(userMessage);
  if (userLowercase && userWords <= 8) {
    out = out[0].toLowerCase() + out.slice(1);
    out = out.replace(/\. ([A-Z])/g, (m, c) => `. ${c.toLowerCase()}`);
  }
  // Excitement matching.
  if ((userMessage.match(/!/g) || []).length >= 2 && !out.includes('!')) {
    out = out.replace(/\.\s*$/, '!');
  }
  return out.trim();
}

/* Camera emotion reading feeds his mood: seeing you happy lifts him,
   seeing you sad/tired softens him, anger makes him careful/serious.
   The reading is remembered on the mood so chat can acknowledge it. */
function moodFromEmotion(previous, emotion, confidence = 0.5) {
  const base = previous && Number.isFinite(previous.value) ? previous.value : 0.2;
  const shifts = { happy: 0.35, surprised: 0.15, neutral: 0,
    sad: -0.15, tired: -0.1, angry: -0.3 };
  const value = Math.max(-1, Math.min(1,
    base + (shifts[emotion] ?? 0) * Math.max(0.3, Math.min(1, confidence))));
  const label = emotion === 'sad' || emotion === 'tired' ? 'warm'
    : value > 0.45 ? 'upbeat' : value > 0.15 ? 'warm'
    : value < -0.35 ? 'serious' : value < -0.1 ? 'cheeky' : 'neutral';
  return { value: Number(value.toFixed(3)), label,
    lastEmotion: emotion, lastEmotionAt: new Date().toISOString(),
    updated: new Date().toISOString() };
}

module.exports = { humanize, updateMood, moodFromEmotion, opinionFor, OPINIONS, callbackFrom };
