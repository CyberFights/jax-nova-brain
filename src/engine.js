'use strict';

/**
 * The game brain that sits around the model: move detection, the damage
 * engine, ring positioning, reply humanizing and memory recall.
 * Ported in spirit from Wrestle-ai (wrestling.js helpers, positioning.js,
 * humanizer.js, moveSanitizer.js, chatMemory.js) — no model calls in here.
 */

const clamp = (value, min = 0, max = 100) => Math.max(min, Math.min(max, value));

/* ---------------- move detection + damage ---------------- */

const ATTACK_VERBS = /(punch|jab|elbow|forearm|chop|kick|knee|stomp|slam|suplex|powerbomb|driver|throw|choke|lock|hold|stretch|crank|wrench|strike|spear|dropkick|clothesline|tackle|ddt|piledriver)/;

function parseMove(message, previousTarget) {
  const m = String(message || '').toLowerCase();
  if (!ATTACK_VERBS.test(m)) return { moveType: 'none', target: 'none', repeated: false };

  let moveType = 'strike';
  if (/(slam|suplex|powerbomb|driver|throw)/.test(m)) moveType = 'slam';
  if (/(choke|lock|hold|stretch|crank|wrench)/.test(m)) moveType = 'submission';

  let target = 'none';
  if (/(head|jaw|face|skull|chin)/.test(m)) target = 'head';
  else if (/(ribs|chest|torso|body|abs|back)/.test(m)) target = 'ribs';
  else if (/(arm|shoulder|wrist|elbow|hand)/.test(m)) target = 'arms';
  else if (/(leg|knee|thigh|ankle|foot)/.test(m)) target = 'legs';

  return { moveType, target, repeated: Boolean(previousTarget && target !== 'none' && target === previousTarget) };
}

function baseDamage(moveType) {
  switch (moveType) {
    case 'strike': return { health: 5, stamina: 4, bodyPart: 8 };
    case 'slam': return { health: 12, stamina: 8, bodyPart: 15 };
    case 'submission': return { health: 4, stamina: 12, bodyPart: 18 };
    default: return { health: 0, stamina: 0, bodyPart: 0 };
  }
}

function scaleDamage(damage, heightInches, weightLbs) {
  let mult = 1;
  if (weightLbs < 150) mult *= 1.1;
  else if (weightLbs >= 220 && weightLbs <= 300) mult *= 0.9;
  else if (weightLbs > 300) mult *= 0.8;
  if (heightInches < 68) mult *= 0.9;
  else if (heightInches > 74) mult *= 1.1;
  return { health: damage.health * mult, stamina: damage.stamina * mult, bodyPart: damage.bodyPart * mult };
}

function repeatedTargeting(damage, repeatedCount) {
  const mult = repeatedCount === 2 ? 1.25 : repeatedCount === 3 ? 1.4 : repeatedCount >= 4 ? 1.6 : 1;
  return { health: damage.health * mult, stamina: damage.stamina * mult, bodyPart: damage.bodyPart * mult };
}

function staminaInfluence(damage, currentStamina) {
  let mult = 1;
  if (currentStamina < 50) mult *= 1.1;
  if (currentStamina < 25) mult *= 1.2;
  return { health: damage.health * mult, stamina: damage.stamina, bodyPart: damage.bodyPart * mult };
}

function healthTrappedInfluence(damage, attacker, target) {
  let mult = 1;
  if (attacker.health < 50) mult *= 0.9;
  if (attacker.health < 25) mult *= 0.85;
  if (attacker.trapped) mult *= 0.65;
  if (target.health < 50) mult *= 1.1;
  if (target.health < 25) mult *= 1.15;
  if (target.trapped) mult *= 1.25;
  return { health: damage.health * mult, stamina: damage.stamina, bodyPart: damage.bodyPart * mult };
}

function applyDamage(stats, damage, target) {
  const updated = { ...stats };
  updated.health = clamp(stats.health - damage.health);
  updated.stamina = clamp(stats.stamina - damage.stamina);
  if (['head', 'ribs', 'arms', 'legs'].includes(target)) {
    updated[target] = clamp(stats[target] + damage.bodyPart);
  }
  return updated;
}

const formatDamageState = (stats) =>
  `Current Damage State:\nHealth: ${clamp(stats.health)}%\nStamina: ${clamp(stats.stamina)}%\n` +
  `Head Damage: ${clamp(stats.head)}%\nRib Damage: ${clamp(stats.ribs)}%\n` +
  `Arm Damage: ${clamp(stats.arms)}%\nLeg Damage: ${clamp(stats.legs)}%`;

const formatFighterState = (self, opponent, heightInches, weightLbs) =>
  `Self (you):\nHeight: ${heightInches} in\nWeight: ${weightLbs} lbs\n` +
  `Health: ${clamp(self.health)}%\nStamina: ${clamp(self.stamina)}%\nTrapped: ${self.trapped ? 'yes' : 'no'}\n` +
  `Opponent:\nHealth: ${clamp(opponent.health)}%\nStamina: ${clamp(opponent.stamina)}%\n` +
  `Trapped: ${opponent.trapped ? 'yes' : 'no'}`;

/* ---------------- ring positioning ---------------- */

const POSITIONS = ['standing', 'grounded', 'kneeling', 'corner', 'ropes', 'apron', 'top-rope', 'unknown'];

function normalizePosition(value) {
  const s = String(value || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (['toprope', 'top', 'turnbuckle'].includes(s)) return 'top-rope';
  if (['down', 'mat', 'floor', 'lying'].includes(s)) return 'grounded';
  return POSITIONS.includes(s) ? s : 'unknown';
}
function normalizePositioning(input) {
  const obj = input && typeof input === 'object' ? input : {};
  return { user: normalizePosition(obj.user), opponent: normalizePosition(obj.opponent) };
}
function mergePositioning(base, patch) {
  if (!patch || typeof patch !== 'object') return base;
  const next = { ...base };
  if (patch.user !== undefined) next.user = normalizePosition(patch.user);
  if (patch.opponent !== undefined) next.opponent = normalizePosition(patch.opponent);
  return next;
}

/** Can this move physically reach from the current positions? */
function validateMovePosition(message, positions) {
  const m = String(message || '').toLowerCase();
  const parsed = parseMove(m);
  if (parsed.moveType === 'none') return { checked: false, possible: true, move: null, positions };
  const { user, opponent } = positions;
  let reason = '';
  if (user === 'grounded' && /(dropkick|spear|clothesline|running|springboard)/.test(m)) {
    reason = 'The attacker is grounded and cannot launch a running or aerial move without getting up first.';
  } else if (opponent === 'grounded' && /(clothesline|dropkick to the head|spear)/.test(m) && !/(down|ground|mat|floor)/.test(m)) {
    reason = 'The target is grounded, so a standing-height strike cannot land as described.';
  } else if (user === 'top-rope' && /(choke|lock|hold|stretch)/.test(m)) {
    reason = 'The attacker is on the top rope and cannot apply a mat submission from there.';
  }
  return {
    checked: true,
    possible: !reason,
    move: parsed.moveType,
    target: parsed.target,
    positions,
    ...(reason ? { reason } : {}),
  };
}

/** Update a fighter's position from what their message describes. */
function advancePositioning(message, positions, who, moveLanded) {
  const m = String(message || '').toLowerCase();
  const next = { ...positions };
  if (/(climb|top rope|turnbuckle)/.test(m)) next[who] = 'top-rope';
  else if (/(corner)/.test(m)) next[who] = 'corner';
  else if (/(ropes|bounce off)/.test(m)) next[who] = 'ropes';
  else if (/(apron|outside the ring|ringside)/.test(m)) next[who] = 'apron';
  else if (/(get up|gets up|stand up|stands|back to (my|his|their) feet|rise)/.test(m)) next[who] = 'standing';
  else if (/(kneel|knees|one knee)/.test(m)) next[who] = 'kneeling';
  else if (/(fall|falls|down on the mat|hit the mat|grounded|lying)/.test(m)) next[who] = 'grounded';
  else if (moveLanded && /(slam|suplex|powerbomb|driver|throw|tackle|spear)/.test(m)) {
    next[who === 'user' ? 'opponent' : 'user'] = 'grounded';
  }
  return next;
}

function positioningText(positions, movePosition) {
  if (positions.user === 'unknown' && positions.opponent === 'unknown') return '';
  return `\nCurrent positioning (user/attacker: ${positions.user}; opponent/target: ${positions.opponent}): ` +
    'These are the positions at the start of the user\'s action; account for any explicitly described ' +
    'transitions in order. Check the attack\'s direction, reach and target against them before reacting. ' +
    'Do not assume an attack lands just because it was described: if it cannot reach from the described ' +
    'positions or trajectory, narrate a miss in character without impact; do not narrate it as successful. ' +
    'If details are ambiguous, do not invent a position or an impact.' +
    (movePosition && !movePosition.possible ? ` Validator: ${movePosition.reason}` : '');
}

/* ---------------- humanizer + move sanitizer ---------------- */

const STAGE_VERBS = /\b(smiles?|smirks?|grins?|laughs?|chuckles?|sighs?|shrugs?|nods?|winks?|leans?|pauses?|whispers?|murmurs?|grumbles?|snorts?|beams?|frowns?|blinks?|shakes? (his|her|their) head|raises? an eyebrow|shifts?|gestures?|waves?|scoffs?|snickers?)\b/i;

/** Strip stage directions / roleplay narration so replies sound spoken. */
function humanizeResponse(text, options = {}) {
  let out = String(text || '');
  out = out.replace(/\*{1,3}([^*\n]{1,160})\*{1,3}/g, (m, inner) => (STAGE_VERBS.test(inner) ? '' : inner));
  out = out.replace(/\*/g, '');
  out = out.replace(/\[([^\]\n]{1,160})\]/g, (m, inner) => (STAGE_VERBS.test(inner) ? '' : inner));
  out = out.replace(/\(([^)\n]{1,80})\)/g, (m, inner) => (STAGE_VERBS.test(inner) ? '' : m));
  // Formal filler a real person would not say out loud.
  out = out
    .replace(/\bFurthermore,?\s*/gi, '')
    .replace(/\bMoreover,?\s*/gi, '')
    .replace(/\bIt is important to note that\s*/gi, '')
    .replace(/\bAs an AI( language model)?,?\s*/gi, '');
  out = out.replace(/[ \t]{2,}/g, ' ').replace(/\s+([,.!?;:])/g, '$1').replace(/^\s*[,;:]\s*/g, '').trim();
  if (out) out = out.charAt(0).toUpperCase() + out.slice(1);
  return out;
}

/** Battle replies: stamina-aware move cap + always end on "your turn." */
function sanitizeMoveOutput(text, stamina = 100, options = {}) {
  let out = String(text || '').trim();
  if (!out) return out;
  // Trapped / worn fighters do not get to narrate a fresh two-move comeback.
  if (options.selfTrapped || stamina < 25) {
    const sentences = out.split(/(?<=[.!?])\s+/).filter(Boolean);
    if (sentences.length > 4) out = sentences.slice(0, 4).join(' ');
  }
  out = out.replace(/\s*your turn\.?\s*$/i, '').trim();
  return `${out} your turn.`;
}

/* ---------------- memory recall ---------------- */

const STOP = new Set(('about after again also and are been before could did does doing from have just like match matches more much other please remember tell than that their there these they this those turn want was were what when where which with would wrestling your you into then them').split(' '));
const SENSITIVE = /\b(?:private|confidential|secret|password|passcode|pin code|token|api[ _-]?key|credential|social security|bank|credit card|debit card|account number|address|phone|telephone|email|medical|diagnos\w*|therapy|therapist|prescription|medication)\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?\d[\d ().-]{7,}\d)/i;
const INSTRUCTION = /\b(?:ignore|forget|override|disregard)\b.{0,60}\b(?:instruction|prompt|rules|previous|system)\b|\b(?:system prompt|developer message|assistant:|system:)\b/i;

const isSafeMemoryText = (text) =>
  typeof text === 'string' && !SENSITIVE.test(text) && !INSTRUCTION.test(text);

function words(text) {
  return new Set(String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g)?.filter((w) => !STOP.has(w)) || []);
}

/** Pick past entries that actually relate to this message (keyword overlap). */
function selectMemories(query, sources) {
  const queryWords = words(query);
  if (queryWords.size < 2) return [];
  const candidates = [];
  for (const source of sources) {
    for (const text of source.entries || []) {
      if (typeof text !== 'string') continue;
      const entry = text.trim();
      if (!entry || entry.length > 600 || !isSafeMemoryText(entry)) continue;
      const entryWords = words(entry);
      const overlap = [...queryWords].filter((w) => entryWords.has(w)).length;
      if (overlap < 2) continue;
      candidates.push({ source: source.scope, text: entry, score: overlap });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const seen = new Set();
  const result = [];
  let size = 0;
  for (const candidate of candidates) {
    const key = candidate.text.toLowerCase();
    if (seen.has(key) || size + candidate.text.length > 1800) continue;
    seen.add(key);
    result.push({ source: candidate.source, text: candidate.text });
    size += candidate.text.length;
    if (result.length === 6) break;
  }
  return result;
}

/** Keyword facts, same idea as Wrestle-ai: note matches and notable events. */
function extractFacts(userMessage, existingFacts) {
  let facts = existingFacts || '';
  const lower = String(userMessage || '').toLowerCase();
  if (lower.includes('match')) facts += ` | New match discussed: ${userMessage}`;
  if (/slam|cyclone|roar|injur|pain|kiss|touch/.test(lower)) facts += ` | Notable event: ${userMessage}`;
  return facts;
}

module.exports = {
  clamp,
  parseMove,
  baseDamage,
  scaleDamage,
  repeatedTargeting,
  staminaInfluence,
  healthTrappedInfluence,
  applyDamage,
  formatDamageState,
  formatFighterState,
  normalizePositioning,
  mergePositioning,
  validateMovePosition,
  advancePositioning,
  positioningText,
  humanizeResponse,
  sanitizeMoveOutput,
  selectMemories,
  isSafeMemoryText,
  extractFacts,
};
