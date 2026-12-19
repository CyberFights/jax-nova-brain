'use strict';

/**
 * Voiceprint matching (server side). The browser extracts an MFCC
 * fingerprint (public/js/voiceprint.js); only the numeric vector ever
 * reaches the server, where it is stored under a name in JJ's own store.
 * Recognition only — never authentication: a recording can replay a voice.
 */

const VECTOR_LENGTH = 28; // 13 MFCC means + 13 stds + log-pitch mean/std
// Cosine threshold for "same person". MFCC-mean vectors from the same
// voice on the same mic sit well above this; different voices below it.
// A match also needs a margin over the runner-up when several are enrolled.
const MATCH_THRESHOLD = 0.82;
const MATCH_MARGIN = 0.03;

function validVector(v) {
  return Array.isArray(v) && v.length === VECTOR_LENGTH &&
    v.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 10);
}

function normalize(v) {
  const norm = Math.sqrt(v.reduce((a, n) => a + n * n, 0));
  return norm > 0 ? v.map((n) => n / norm) : null;
}

function cosine(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot; // both sides L2-normalised
}

/** Average a new enrollment sample into an existing vector. */
function mergeVector(existing, samples, incoming) {
  const n = Math.max(1, samples || 1);
  const merged = existing.map((v, i) => (v * n + incoming[i]) / (n + 1));
  return normalize(merged) || incoming;
}

/**
 * Identify a fingerprint against enrolled { name, vector } records.
 * Returns { matched, name, score, runnerUp } — name is null unless the
 * best score clears the threshold (and margin), so Jax says "I don't
 * recognise that voice" instead of guessing.
 */
function identify(vector, enrolled) {
  const probe = validVector(vector) ? normalize(vector) : null;
  if (!probe) return { matched: false, name: null, score: 0, runnerUp: null, error: 'bad fingerprint' };
  const scored = (enrolled || [])
    .filter((r) => r && validVector(r.vector))
    .map((r) => ({ name: r.name, score: cosine(probe, normalize(r.vector)) }))
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return { matched: false, name: null, score: 0, runnerUp: null };
  const [best, second] = scored;
  const matched = best.score >= MATCH_THRESHOLD &&
    (!second || best.score - second.score >= MATCH_MARGIN || second.score < MATCH_THRESHOLD);
  return {
    matched,
    name: matched ? best.name : null,
    score: Math.round(best.score * 1000) / 1000,
    runnerUp: second ? { name: second.name, score: Math.round(second.score * 1000) / 1000 } : null,
  };
}

module.exports = { VECTOR_LENGTH, MATCH_THRESHOLD, validVector, normalize, mergeVector, identify };
