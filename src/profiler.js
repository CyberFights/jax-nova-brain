'use strict';
/** Deep psychological profiling from journals/diaries/letters/conversations.
 * Evidence-backed: every claim carries a quote, confidence, source type.
 * Teacher extracts per chunk when on; local patterns otherwise. */
const SOURCE_WEIGHT = { diary: 1.0, journal: 1.0, letter: 0.8, conversation: 0.7, document: 0.6 };

function voiceFingerprint(text) {
  const sentences = (text.match(/[^.!?]+[.!?]+/g) || []).map(s => s.trim()).filter(Boolean);
  const words = text.toLowerCase().match(/[a-z']+/g) || [];
  const avgLen = sentences.length ? Math.round(words.length / sentences.length) : 0;
  const vocab = new Set(words).size;
  const contractions = (text.match(/\b\w+'(t|s|re|ve|ll|d|m)\b/gi) || []).length;
  const questions = (text.match(/\?/g) || []).length;
  const exclaims = (text.match(/!/g) || []).length;
  const firstPerson = (text.match(/\b(I|I'm|I've|my|me)\b/g) || []).length;
  const slang = [...new Set((text.toLowerCase().match(/\b(yeah|nah|gonna|wanna|kinda|sorta|damn|hell|ain't|y'all|bro|mate)\b/g) || []))];
  const freq = {};
  for (const w of words) if (w.length > 4) freq[w] = (freq[w] || 0) + 1;
  const signature = Object.entries(freq).sort((a,b)=>b[1]-a[1]).slice(0,8).map(([w])=>w);
  return { avg_sentence_words: avgLen, vocabulary: vocab,
    contraction_rate: words.length ? +(contractions/words.length).toFixed(3) : 0,
    question_rate: sentences.length ? +(questions/sentences.length).toFixed(2) : 0,
    exclaim_rate: sentences.length ? +(exclaims/sentences.length).toFixed(2) : 0,
    first_person_rate: words.length ? +(firstPerson/words.length).toFixed(3) : 0,
    slang, signature_words: signature,
    style: `${avgLen<=10?'short, punchy sentences':avgLen>=22?'long, flowing sentences':'medium sentences'}; ` +
      `${contractions/Math.max(words.length,1)>0.02?'heavy contractions, casual':'few contractions, more formal'}; ` +
      `${questions>exclaims?'asks a lot of questions':'declares more than asks'}` };
}

function eras(text) {
  const years = [...text.matchAll(/\b(19|20)\d{2}\b/g)].map(m=>+m[0]);
  if (!years.length) return [];
  const min=Math.min(...years), max=Math.max(...years);
  if (max-min<2) return [{ era:`${min}-${max}`, note:'single period in documents' }];
  const mid=Math.round((min+max)/2);
  return [{era:`${min}-${mid}`,note:'earlier period'},{era:`${mid}-${max}`,note:'later period — check belief shifts'}];
}

function relationshipMap(text, personName) {
  const map={};
  const re=/\b(mother|mom|father|dad|sister|brother|wife|husband|partner|rival|friend|coach|trainer|boss|son|daughter)\b([^.!?]{0,120})/gi;
  for(const m of text.matchAll(re)){
    const role=m[1].toLowerCase();
    if(!map[role]) map[role]=[];
    if(map[role].length<3) map[role].push((m[1]+m[2]).trim().slice(0,160));
  }
  return Object.entries(map).map(([role,evidence])=>({role,evidence}));
}

function localEvidence(text, sourceType) {
  const w=SOURCE_WEIGHT[sourceType]??0.6; const out=[];
  const patterns=[
    ['belief',/\bI (?:believe|think|know) ([^.!?]+)/gi],
    ['value',/\b(?:what matters|important to me|I value) ([^.!?]+)/gi],
    ['fear',/\bI (?:fear|am afraid of|'m afraid of|worry about) ([^.!?]+)/gi],
    ['goal',/\bI (?:want|hope|dream|plan) to ([^.!?]+)/gi],
    ['like',/\bI (?:love|like|enjoy) ([^.!?]+)/gi],
    ['dislike',/\bI (?:hate|dislike|can't stand) ([^.!?]+)/gi],
    ['trait',/\bI(?:'m| am) (?:a |an )?([a-z-]+(?: [a-z-]+)?) (?:person|man|woman|guy)\b/gi],
  ];
  for(const [kind,re] of patterns) for(const m of text.matchAll(re))
    out.push({kind, claim:m[1].trim().slice(0,140), quote:m[0].trim().slice(0,200),
      confidence:+(0.6*w).toFixed(2), source:sourceType});
  return out.slice(0,60);
}

async function teacherEvidence(teacher, text, personName, sourceType) {
  if(!teacher||!teacher.summarize) return null;
  const chunks=[]; for(let i=0;i<text.length&&chunks.length<6;i+=9000) chunks.push(text.slice(i,i+9000));
  const all=[];
  for(const chunk of chunks){
    const reply=await teacher.summarize(
      `Extract psychological profile evidence about ${personName} from this ${sourceType}. `+
      'Reply ONLY a JSON array of {"kind":"trait|belief|value|like|dislike|fear|goal|relationship|trigger",' +
      '"claim":"short claim","quote":"exact short quote","confidence":0.0-1.0}. No claim without a quote.', chunk);
    if(!reply) continue;
    try{ const arr=JSON.parse(reply.slice(reply.indexOf('['),reply.lastIndexOf(']')+1));
      for(const e of arr) if(e&&e.claim&&e.quote) all.push({kind:e.kind||'trait',
        claim:String(e.claim).slice(0,160),quote:String(e.quote).slice(0,220),
        confidence:Math.min(1,Math.max(0,Number(e.confidence)||0.6))*(SOURCE_WEIGHT[sourceType]??0.6),
        source:sourceType});
    }catch{/* chunk dropped */}
  }
  return all.length?all:null;
}

function contradictions(evidence){
  const out=[]; const likes=new Set(),dislikes=new Set();
  for(const e of evidence){ if(e.kind==='like')likes.add(e.claim.toLowerCase());
    if(e.kind==='dislike')dislikes.add(e.claim.toLowerCase()); }
  for(const x of likes) if(dislikes.has(x)) out.push(`both likes and dislikes: ${x}`);
  return out;
}

function compilePrompt({profile, evidence, voice, erasList, relationships, examples}) {
  const by=k=>evidence.filter(e=>e.kind===k).sort((a,b)=>b.confidence-a.confidence).slice(0,8);
  const lines=[`You are ${profile.person_name}. Speak in first person as ${profile.person_name}, never as an AI assistant. `+
    'No stage directions or physical-action narration; emotion through wording, pacing, tone.'];
  if(profile.summary)lines.push(`Who you are: ${profile.summary}`);
  const traits=[...new Set([...(profile.traits||[]),...by('trait').map(e=>e.claim)])];
  if(traits.length)lines.push(`Core traits: ${traits.join(', ')}.`);
  for(const [k,label] of [['belief','Core beliefs'],['value','What you value'],['like','You like'],
    ['dislike','You dislike'],['fear','You fear'],['goal','You want'],['trigger','What sets you off']]){
    const items=by(k); if(items.length)lines.push(`${label}: ${items.map(e=>e.claim).join('; ')}.`);
  }
  if(voice)lines.push(`How you talk: ${voice.style}. Signature words: ${voice.signature_words.join(', ')}.`+
    (voice.slang.length?` Slang you use: ${voice.slang.join(', ')}.`:''));
  if(profile.catchphrases?.length)lines.push(`Things you actually say: ${profile.catchphrases.join(' / ')}`);
  if(relationships?.length)lines.push('People in your life (shift tone by who you are talking to): '+
    relationships.map(r=>r.role).join(', ')+'.');
  if(erasList?.length)lines.push(`Your documented eras: ${erasList.map(e=>e.era).join(', ')}. `+
    'Answer as the era asked about; otherwise your latest self. Do not claim knowledge from after your documents.');
  if(examples?.length){lines.push('Example of your actual voice (match this register, do not recite):');
    for(const ex of examples.slice(0,5))lines.push(`"${ex}"`);}
  if(profile.big_five) lines.push('Temperament (0-100): '+Object.entries(profile.big_five)
    .map(([k,v])=>`${k} ${v.score}`).join(', ')+'.');
  if(profile.decision_style) lines.push(`Decisions: risk ${profile.decision_style.risk_tolerance}, ${profile.decision_style.loyalty_vs_ambition}.`);
  if(profile.blind_spots?.unmentioned_topics?.length) lines.push(
    `Blind spots — no evidence about ${profile.blind_spots.unmentioned_topics.join(', ')}: say you do not know, never invent.`);
  if(profile.corrections?.length) lines.push('Corrections from JJ (obey these): '+profile.corrections.join('; '));
  lines.push('Knowledge boundary: you only know what your documents and life contain. '+
    'If asked beyond that, react as yourself would — guess in character or admit you do not know. Never break character.');
  return lines.join('\n');
}

async function deepProfile({text, personName, sourceType='document', base, teacher}) {
  const voice=voiceFingerprint(text);
  const erasList=eras(text);
  const relationships=relationshipMap(text,personName);
  const evidence=(await teacherEvidence(teacher,text,personName,sourceType))||localEvidence(text,sourceType);
  const examples=[...text.matchAll(/"([^"]{15,160})"/g)].map(m=>m[1]).slice(0,8);
  const enriched={...base.profile,big_five:bigFive(text,evidence),
    decision_style:decisionStyle(text),blind_spots:blindSpots(text,evidence,relationships)};
  const system_prompt=compilePrompt({profile:enriched,evidence,voice,erasList,relationships,examples});
  return { evidence, voice, eras:erasList, relationships, examples,
    big_five: bigFive(text, evidence), emotional: emotionalPatterns(text, evidence),
    decision_style: decisionStyle(text), blind_spots: blindSpots(text, evidence, relationships),
    contradictions:contradictions(evidence), system_prompt,
    extraction: evidence.length&&evidence[0].source&&teacher&&teacher.summarize?'teacher+evidence':'local-patterns' };
}

/** Validation: quiz persona answers vs held-out evidence claims. */
function validatePersona(evidence, answers){
  // answers: [{question, answer, expected_claim}]
  let hits=0; const misses=[];
  for(const a of answers||[]){
    const exp=String(a.expected_claim||'').toLowerCase().split(/\W+/).filter(w=>w.length>3);
    const ans=String(a.answer||'').toLowerCase();
    const hit=exp.length&&exp.filter(w=>ans.includes(w)).length>=Math.ceil(exp.length/2);
    if(hit)hits++; else misses.push(a.question);
  }
  return { score:(answers||[]).length?Math.round(hits/answers.length*100):null, hits,
    total:(answers||[]).length, misses };
}
module.exports={deepProfile,voiceFingerprint,compilePrompt,validatePersona,SOURCE_WEIGHT};

/* ---- refinements: Big Five, emotion, decisions, blind spots, merge ---- */
const BIG5 = {
  openness: ['curious','creative','imagine','dream','art','music','new','explore','wonder'],
  conscientiousness: ['discipline','routine','plan','hard work','train','duty','careful','organized'],
  extraversion: ['crowd','party','friends','loud','talk','people','social','energy'],
  agreeableness: ['kind','loyal','help','care','gentle','forgive','trust','love'],
  neuroticism: ['fear','worry','angry','anxious','hurt','shame','regret','alone'],
};
function bigFive(text, evidence) {
  const lower = text.toLowerCase(); const out = {};
  for (const [trait, words] of Object.entries(BIG5)) {
    const hits = words.filter(w => lower.includes(w));
    const ev = (evidence||[]).filter(e => words.some(w => e.claim.toLowerCase().includes(w)));
    out[trait] = { score: Math.min(100, hits.length * 18 + ev.length * 10),
      signals: hits, evidence: ev.slice(0,3).map(e=>e.quote) };
  }
  return out;
}
function emotionalPatterns(text, evidence) {
  const grab = (re) => [...text.matchAll(re)].map(m=>m[0].trim().slice(0,160)).slice(0,4);
  return {
    anger_triggers: grab(/\b(?:makes me angry|I hate it when|furious|rage)[^.!?]*/gi),
    joy: grab(/\b(?:makes me happy|I love it when|proud|joy)[^.!?]*/gi),
    shame: grab(/\b(?:ashamed|regret|guilt|embarrassed)[^.!?]*/gi),
    recovery: grab(/\b(?:calm down|walk away|breathe|sleep on it|pray|train it out)[^.!?]*/gi),
    triggers: (evidence||[]).filter(e=>e.kind==='trigger').map(e=>e.claim),
  };
}
function decisionStyle(text) {
  const lower=text.toLowerCase();
  const risk=(lower.match(/\b(risk|chance|gamble|all in|bet)\b/g)||[]).length;
  const caution=(lower.match(/\b(careful|wait|think|plan|safe)\b/g)||[]).length;
  const loyalty=(lower.match(/\b(loyal|family|brother|promise|word)\b/g)||[]).length;
  const ambition=(lower.match(/\b(title|champion|win|gold|best|legacy)\b/g)||[]).length;
  return { risk_tolerance: risk>caution?'high':caution>risk?'low':'balanced',
    loyalty_vs_ambition: loyalty>ambition?'loyalty first':ambition>loyalty?'ambition first':'torn between both',
    signals:{risk,caution,loyalty,ambition} };
}
function blindSpots(text, evidence, relationships) {
  const topics=['family','money','health','faith','love','death','work','childhood'];
  const lower=text.toLowerCase();
  const missing=topics.filter(t=>!lower.includes(t));
  return { unmentioned_topics: missing,
    note: missing.length?`No evidence about: ${missing.join(', ')}. Persona must say unknown, not invent.`:'Broad coverage.',
    thin_evidence: (evidence||[]).length<5 };
}
function mergeEvidence(oldEv, newEv) {
  const map=new Map();
  for(const e of [...(oldEv||[]),...(newEv||[])]){
    const key=e.kind+':'+e.claim.toLowerCase();
    if(map.has(key)){ const prev=map.get(key);
      prev.confidence=Math.min(1,+(prev.confidence+0.15).toFixed(2)); prev.mentions=(prev.mentions||1)+1; }
    else map.set(key,{...e,mentions:1});
  }
  return [...map.values()];
}
function crossCheck(profileA, profileB) {
  const claims=p=>new Set(((p.profile&&p.profile.evidence)||[]).map(e=>e.claim.toLowerCase()));
  const a=claims(profileA), b=claims(profileB);
  const shared=[...a].filter(x=>b.has(x));
  const contra=[];
  const likesA=new Set([...a]), dislikesB=new Set(((profileB.profile&&profileB.profile.evidence)||[])
    .filter(e=>e.kind==='dislike').map(e=>e.claim.toLowerCase()));
  for(const x of likesA) if(dislikesB.has(x)) contra.push(x);
  return { shared_claims:shared, contradictions:contra,
    note: shared.length?'Accounts agree on shared claims.':'No overlapping claims to compare.' };
}
module.exports.bigFive=bigFive; module.exports.emotionalPatterns=emotionalPatterns;
module.exports.decisionStyle=decisionStyle; module.exports.blindSpots=blindSpots;
module.exports.mergeEvidence=mergeEvidence; module.exports.crossCheck=crossCheck;
