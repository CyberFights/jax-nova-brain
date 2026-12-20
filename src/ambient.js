'use strict';
/**
 * Ambient mode: Jax sees every channel message but only speaks when
 * addressed, referenced, or holding relevant knowledge. Pure scoring
 * here; the server supplies knowledge hits and cooldown state.
 */
/* Strong topic words chime in alone. Everyday words (hold, pin, match,
   ring, champion, promo, heel) must NOT: "hold on a sec", "pin this
   message" and "shoes match my shirt" are not wrestling talk, and in a
   busy room they'd have him chiming in every cooldown. Those only count
   inside a wrestling phrase. */
const TOPIC = /\b(wrestl\w*|mcf|male cyber fighters|grappl\w*|suplex|title belt|face turn|heel turn|championship match|title match|main event|steel cage|submission hold|in the ring|ring apron|cut a promo|pin (him|her|them|down))\b/i;
const QUESTION = /(\?\s*$)|^\s*(what|who|where|when|why|how|can|could|do|does|did|is|are|will|would|should|anyone know)\b/i;

/* Discord sends an @mention as a raw token (<@123…> / <@!123…>),
   never the name "Jax" — so a direct @Jax looked like silence.
   Strip mention tokens before scoring, and treat a token matching
   bot_id as a direct address. Mentions of other people are just
   stripped, so "@Marco what is a suplex?" still scores as a question. */
function stripMentions(text) {
  return String(text || '')
    .replace(/<@[!&]?\d+>/g, ' ')
    .replace(/<#\d+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function mentionsBot(text, botId) {
  if (!botId) return false;
  const id = String(botId).replace(/\D/g, '');
  return !!id && new RegExp(`<@!?${id}>`).test(String(text || ''));
}

function scoreAmbient(input = {}) {
  const raw = String(input.message || '').trim();
  const text = stripMentions(raw);
  const sensitivity = Math.max(0, Math.min(1,
    input.sensitivity == null ? 0.5 : Number(input.sensitivity) || 0));
  if (!raw) return { respond: false, reason: 'empty', score: 0 };
  if (input.is_bot) return { respond: false, reason: 'bot author', score: 0 };
  if (input.is_dm || input.mentions_jax || input.replies_to_jax ||
      mentionsBot(raw, input.bot_id) ||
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
module.exports = { scoreAmbient, stripMentions, mentionsBot };
