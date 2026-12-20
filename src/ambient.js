'use strict';
/**
 * Ambient mode: Jax sees every channel message but only speaks when
 * addressed, referenced, or holding relevant knowledge. Pure scoring
 * here; the server supplies knowledge hits and cooldown state.
 */
const TOPIC = /\b(wrestl\w*|mcf|male cyber fighters|federation|match|ring|pin|submission|hold|grappl\w*|champion\w*|title belt|promo|heel|face turn)\b/i;
const QUESTION = /(\?\s*$)|^\s*(what|who|where|when|why|how|can|could|do|does|did|is|are|will|would|should|anyone know)\b/i;

function scoreAmbient(input = {}) {
  const text = String(input.message || '').trim();
  const lower = text.toLowerCase();
  const sensitivity = Math.max(0, Math.min(1,
    input.sensitivity == null ? 0.5 : Number(input.sensitivity) || 0));
  if (!text) return { respond: false, reason: 'empty', score: 0 };
  if (input.is_bot) return { respond: false, reason: 'bot author', score: 0 };
  if (input.is_dm || input.mentions_jax || input.replies_to_jax ||
      /^\s*(hey\s+)?jax(\s+nova)?\b/i.test(text)) {
    return { respond: true, reason: 'addressed directly', score: 1 };
  }
  if (/\bjax(\s+nova)?\b/i.test(text) || /shadowsnemesis/i.test(text)) {
    return { respond: true, reason: 'referenced by name', score: 0.9 };
  }
  if (input.recently_spoke && /\b(he|him|his)\b/i.test(text) &&
      /\b(said|say|think|know|right|wrong)\b/i.test(text)) {
    return { respond: true, reason: 'referenced after speaking', score: 0.75 };
  }
  const hits = Array.isArray(input.knowledge_hits) ? input.knowledge_hits : [];
  const best = hits[0];
  const knowledgeLine = 1.1 - sensitivity * 0.7; // 0.4..1.1
  if (QUESTION.test(text) && best && best.score >= knowledgeLine &&
      best.source !== 'memory') {
    return { respond: true, reason: 'relevant knowledge', score: 0.8,
      knowledge: best.text };
  }
  if (TOPIC.test(text) && sensitivity >= 0.35) {
    // Topic chime-ins are gated by cooldown in the server.
    return { respond: true, reason: 'his topic', score: 0.45 + sensitivity * 0.3,
      unprompted: true };
  }
  return { respond: false,
    reason: QUESTION.test(text) ? 'no relevant knowledge' : 'not addressed',
    score: 0.1 };
}
module.exports = { scoreAmbient };
