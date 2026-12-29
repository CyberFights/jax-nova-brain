'use strict';
/** Nightly brain audit + personality drift guard (own code, no model). */
function words(t){return String(t).toLowerCase().replace(/[^a-z0-9 ]/g,' ').split(/\s+/).filter(w=>w.length>2);}
function auditBrain(entries){
  const bySource={}; const seen=new Map(); const duplicates=[]; const weak=[];
  for(const e of entries){
    bySource[e.source||'unknown']=(bySource[e.source||'unknown']||0)+1;
    const key=words(e.text).join(' ');
    if(seen.has(key)) duplicates.push(e.text); else seen.set(key,e.text);
    if(e.text.length<40||!/ /.test(e.text.trim())) weak.push(e.text);
  }
  // Contradictions: same opening subject, different numbers.
  const subjects=new Map(); const contradictions=[];
  for(const e of entries){
    const nums=e.text.match(/\d[\d,.]*/g); if(!nums) continue;
    const subj=words(e.text).slice(0,4).join(' ');
    if(subjects.has(subj)&&subjects.get(subj).nums.join()!==nums.join())
      contradictions.push([subjects.get(subj).text,e.text]);
    else subjects.set(subj,{text:e.text,nums});
  }
  // Drift: markers that fight the baked personality.
  const driftMarkers=[/\*[^*]+\*/,/as an ai\b/i,/verified research on/i,/\(sources:/i,/i cannot|i can't help/i,/stage direction/i];
  const drifted=entries.filter(e=>driftMarkers.some(r=>r.test(e.text))).map(e=>e.text);
  const total=entries.length||1;
  const driftScore=Math.max(0,100-Math.round((drifted.length/total)*100*4));
  return { total:entries.length, by_source:bySource,
    duplicates:duplicates.slice(0,20), duplicate_count:duplicates.length,
    weak:weak.slice(0,20), weak_count:weak.length,
    contradictions:contradictions.slice(0,10), contradiction_count:contradictions.length,
    drift:{ score:driftScore, flagged:drifted.slice(0,20), flagged_count:drifted.length,
      verdict:driftScore>=90?'voice holding':driftScore>=70?'slight drift — review flagged':'drifting — forget flagged entries' } };
}
module.exports={auditBrain};
