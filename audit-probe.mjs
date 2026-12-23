const B='http://127.0.0.1:18095'; let fails=[];
async function probe(method,path,body){
  try{
    const r=await fetch(B+path,{method,headers:{'content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body)});
    const t=await r.text();
    if(r.status>=500&&r.status!==501){fails.push(`${method} ${path} ${r.status}`);console.log('FAIL',method,path,r.status,t.slice(0,120));}
    else console.log('ok',method,path,r.status);
    return t;
  }catch(e){fails.push(`${method} ${path} ${e.message}`);console.log('FAIL',method,path,e.message);}
}
for(const p of ['/','/health','/api/capabilities','/personality','/brain','/sources','/train/datasets','/dataset','/characters?user_id=a','/v1/models','/memory?user_id=a','/personality_profiles?user_id=a','/default_personality?user_id=a','/api/voice/list?user_id=a','/api/tts/voices','/nope','/js/../server.js']) await probe('GET',p);
await probe('POST','/chat',{user_id:'a',message:'hello'});
await probe('POST','/chat',{});
await probe('POST','/wrestling_chat',{user_id:'a',message:'hello'});
await probe('POST','/wrestling_bot',{user_id:'a',message:'I throw a punch'});
await probe('POST','/ugcw_rp',{user_id:'a',message:'I throw a punch'});
await probe('POST','/v1/chat/completions',{messages:[{role:'user',content:'hi'}]});
await probe('POST','/v1/chat/completions',{});
await probe('POST','/train',{text:'Audit sentence for testing paths.'});
await probe('POST','/train',{});
await probe('POST','/brain/forget_source',{source:'nope'});
await probe('POST','/research',{});
await probe('POST','/generate_image',{prompt:'wrestler arena',width:256,height:256});
await probe('POST','/generate_image',{prompt:'nude child'});
await probe('POST','/character',{user_id:'a',name:'AuditKing',prompt:'bearded'});
await probe('DELETE','/character',{user_id:'a',name:'AuditKing'});
await probe('POST','/default_personality',{user_id:'a',prompt:'You are Jax.'});
await probe('DELETE','/default_personality',{user_id:'a'});
await probe('POST','/personality_profile',{user_id:'a',name:'Test',text:'Test is brave.'});
await probe('POST','/train/from_database',{});
await probe('POST','/train/dataset',{name:'nope',rows:1});
await probe('POST','/dataset/fetch',{shard:'nope'});
await probe('POST','/dataset/export_lora',{});
await probe('POST','/api/emotion',{user_id:'a',metrics:{mouthCurve:0.9}});
await probe('POST','/ambient',{user_id:'a',channel_id:'c',message:'nice weather'});
await probe('POST','/ambient',{user_id:'a',channel_id:'c',message:'Jax hello'});
await probe('POST','/ambient',{user_id:'a',channel_id:'c',message:'what style for the song',bot_id:'123',replied_to_id:'123'});
await probe('POST','/ambient',{});
console.log('ambient text silent:',JSON.stringify(await probe('GET','/ambient?format=text&user_id=a&channel_id=c&message=nice%20weather')));
console.log('ambient text direct:',(await probe('GET','/ambient?format=text&user_id=a&channel_id=c&bot_id=123&message=%3C%40123%3E%20hello')).slice(0,60));
await probe('GET','/autonomy');
await probe('POST','/autonomy/topic',{topic:'audit topic'});
await probe('POST','/autonomy/topic',{});
await probe('POST','/autonomy/project',{title:'Audit',goal:'test',steps:['step one']});
await probe('POST','/autonomy/project',{});
await probe('GET','/autonomy/projects');
await probe('POST','/autonomy/project/status',{id:'nope',status:'paused'});
await probe('GET','/agent');
await probe('POST','/agent/goal',{goal:'audit goal'});
await probe('POST','/agent/goal',{});
await probe('GET','/agent/jobs');
await probe('POST','/agent/decide',{id:'nope',approve:true});
await probe('DELETE','/memory?user_id=a2');
console.log('FAILS:',fails.length?fails:'none');
