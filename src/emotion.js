'use strict';
/**
 * Own emotion reading from facial metrics computed in the browser.
 * The camera frame never leaves the device; only these numbers do:
 *   mouthCurve  -1 (corners down) .. 1 (corners up / smile)
 *   mouthOpen   0..1
 *   browLower   0..1 (brows lowered / furrowed)
 *   browRaise   0..1
 *   eyeOpen     0..1
 * Scoring is deliberately conservative: weak signals read neutral,
 * and every line says "look" — it is a reading, not a fact.
 */
function clamp01(v) { return Math.max(0, Math.min(1, Number(v) || 0)); }
function readEmotion(m = {}) {
  const mouthCurve = Math.max(-1, Math.min(1, Number(m.mouthCurve) || 0));
  const mouthOpen = clamp01(m.mouthOpen);
  const browLower = clamp01(m.browLower);
  const browRaise = clamp01(m.browRaise);
  const eyeOpen = clamp01(m.eyeOpen ?? 0.6);
  const scores = {
    happy: Math.max(0, mouthCurve) * 0.75 + (eyeOpen > 0.35 && eyeOpen < 0.85 ? 0.1 : 0),
    sad: Math.max(0, -mouthCurve) * 0.65 + (eyeOpen < 0.4 ? 0.15 : 0),
    angry: browLower * 0.7 + Math.max(0, -mouthCurve) * 0.2,
    surprised: browRaise * 0.45 + mouthOpen * 0.35 + (eyeOpen > 0.85 ? 0.2 : 0),
    tired: (eyeOpen < 0.3 ? 0.55 : 0) + (mouthOpen > 0.45 && browRaise < 0.3 ? 0.25 : 0),
  };
  let best = 'neutral'; let bestScore = 0.32; // below this: neutral
  for (const [label, score] of Object.entries(scores)) {
    if (score > bestScore) { best = label; bestScore = score; }
  }
  const confidence = best === 'neutral'
    ? 0.5 : Math.min(0.95, 0.45 + bestScore * 0.55);
  const lines = {
    happy: 'You look happy. Good — that energy suits you.',
    sad: 'You look a bit down. I am here, whatever it is.',
    angry: 'You look tense, like something has your back up. Want to talk it out?',
    surprised: 'You look surprised. What caught you off guard?',
    tired: 'You look tired. Long day? Take a breath, I have got this.',
    neutral: 'You look calm and neutral to me.',
  };
  return { emotion: best, confidence: Number(confidence.toFixed(2)),
    scores: Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, Number(v.toFixed(2))])),
    line: lines[best] };
}
module.exports = { readEmotion };
