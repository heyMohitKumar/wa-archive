import {getContentType,jidNormalizedUser,proto} from '@whiskeysockets/baileys';
import {unwrap} from './bot-content.js';

// Keep diagnostics on the bot boundary only. No identifiers, message bodies,
// attributes, ciphertext or keys are retained in the public status report.
export function botRecovery({socket,peer,chat,head,hasReply,now=Date.now}){
  const jobs=new Map(),recent=new Map(),pending=new Map(),originalJobs=new Map(),attempted=new Map(),trace=[];
  const stats={requests:0,failed:0,historyBatches:0,historyRows:0,historyIncoming:0,originalsRequested:0,originalsReturned:0,wireIn:0,wireOut:0,decodedIn:0};
  const note=(stage,shape)=>{trace.push({at:now(),stage,shape});if(trace.length>32)trace.shift();};
  const valid=id=>typeof id==='string' && /@(?:bot|s\.whatsapp\.net|lid)$/.test(id) && peer(id);
  const err=(code,msg)=>Object.assign(new Error(msg),{statusCode:code});
  function trim(map,limit){while(map.size>limit)map.delete(map.keys().next().value);}
  async function request(id,instance,anchor=null){const c=valid(id)&&chat(id),s=socket();if(!s)throw err(503,'WhatsApp is disconnected.');
    if(!c||c.incarnation!==instance)throw err(409,'This bot conversation has changed.');
    const at=now();if(at-(recent.get(instance)??-Infinity)<120000)throw err(429,'A recent history request was already made.');
    recent.set(instance,at);trim(recent,32);stats.requests++;note('phone-request',anchor?'before-quote':'recent');
    try{const payload={chatJid:id,onDemandMsgCount:16,oldestMsgTimestampMs:anchor?anchor.timestamp*1000:at};
      // An unanchored recent-page request uses a time boundary, not a made-up
      // message ID. A quoted follow-up provides a real cursor after the lost reply.
      if(anchor)Object.assign(payload,{oldestMsgId:anchor.id,oldestMsgFromMe:anchor.fromMe!==false});
      const token=await s.sendPeerDataOperationMessage({peerDataOperationRequestType:proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND,historySyncOnDemandRequest:payload});
      if(token){pending.set(token,{id,instance});trim(pending,32);}return true;
    }catch{stats.failed++;note('phone-request','send-failed');throw err(502,'Could not send the request to the phone.');}}
  async function originals(id,instance,keys){const c=valid(id)&&chat(id),s=socket();if(!c||c.incarnation!==instance||!s)throw err(409,'Conversation is no longer available.');
    if(!Array.isArray(keys)||keys.length>8||keys.some(k=>!k||typeof k.fromMe!=='boolean'||typeof k.id!=='string'||!k.id||k.id.length>180))throw err(400,'Invalid original-message request.');
    const at=now(),batch=[];if(at-(recent.get('originals:'+instance)??-Infinity)<120000)return 0;for(const k of keys){const slot=instance+'/'+k.id;if(hasReply(id,k.id)||at-(attempted.get(slot)??-Infinity)<3600000)continue;attempted.set(slot,at);batch.push({messageKey:{remoteJid:id,id:k.id,fromMe:k.fromMe}});}trim(attempted,256);
    if(!batch.length)return 0;
    recent.set('originals:'+instance,at);trim(recent,32);
    // Ask the authenticated primary for WebMessageInfo. Do not cache a reconstructed
    // WebMessageInfo: the returned sender, timestamp and content must come from it.
    try{const token=await s.sendPeerDataOperationMessage({peerDataOperationRequestType:proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND,placeholderMessageResendRequest:batch});
      pending.set(token,{id,instance,ids:new Set(batch.map(b=>b.messageKey.id))});trim(pending,32);stats.originalsRequested+=batch.length;note('phone-request','originals');return batch.length;
    }catch{stats.failed++;throw err(502,'Could not request the originals from the phone.');}}
  function failedEcho(k){const id=k?.remoteJid,c=valid(id)&&chat(id);if(!c||c.archived_at||hasReply(id,k.id))return;
    let j=originalJobs.get(id);if(!j&&originalJobs.size<8){j={instance:c.incarnation,keys:new Map()};j.timer=setTimeout(()=>{originalJobs.delete(id);originals(id,j.instance,[...j.keys.values()]).catch(()=>{});},3000).unref();originalJobs.set(id,j);}if(j&&j.instance===c.incarnation&&j.keys.size<8)j.keys.set(k.id,{id:k.id,fromMe:k.fromMe===true});}
  function returned(token,m){let r=token&&pending.get(token);
    // rc14's event buffer can discard requestId when it consolidates upserts.
    // In that case both the explicit remote address AND the original ID must match.
    if(!token&&m?.message&&valid(m.key?.remoteJid))for(const x of pending.values())if(x.id===jidNormalizedUser(m.key.remoteJid)&&x.ids?.has(m.key.id)){r=x;break;}
    if(!r?.ids)return undefined;
    if(chat(r.id)?.incarnation!==r.instance||!r.ids.has(m?.key?.id)||!Number(m.messageTimestamp)||m.key.remoteJid&&jidNormalizedUser(m.key.remoteJid)!==r.id)return null;
    stats.originalsReturned++;note('original',m.key.fromMe?'out':'in');return m.key.remoteJid?m:{...m,key:{...m.key,remoteJid:r.id}};}
  function cancel(id){const j=jobs.get(id);if(j)clearTimeout(j);jobs.delete(id);const o=originalJobs.get(id);if(o)clearTimeout(o.timer);originalJobs.delete(id);}
  function outgoing(id,instance,msgId,timestamp,quote){if(!valid(id))return;clearTimeout(jobs.get(id));if(jobs.size>=16)cancel(jobs.keys().next().value);
    jobs.set(id,setTimeout(()=>{jobs.delete(id);const c=chat(id);if(!c||c.incarnation!==instance||c.archived_at)return;
      if(quote ? hasReply(id,quote.id) : head(id)?.msg_id!==msgId)return;
      if(quote?.byBot)originals(id,instance,[{id:quote.id,fromMe:false}]).catch(()=>{});
      request(id,instance,quote?{id:msgId,timestamp}:null).catch(()=>{});
    },Math.max(quote?1500:20000,(recent.get(instance)??-Infinity)+120000-now())).unref());}
  function frame(n){if(!n?.attrs)return;const a=n.attrs,children=Array.isArray(n.content)?n.content:[];
    if(![a.from,a.recipient,a.to,children.find(c=>c.tag==='meta')?.attrs?.target_chat_jid].some(valid))return;
    if(n.tag==='message'){const incoming=valid(a.from);stats[incoming?'wireIn':'wireOut']++;const enc=children.find(c=>c.tag==='enc')?.attrs?.type;
      note(incoming?'wire-in':'wire-out',enc?(['msg','pkmsg','msmsg','skmsg'].includes(enc)?enc:'other-encryption'):children.some(c=>c.tag==='plaintext')?'plaintext':children.some(c=>c.tag==='unavailable')?'unavailable':'other');}
    else if(n.tag==='notification'||n.tag==='receipt')note('wire',n.tag);}
  function decoded(stage,m){if(!valid(m?.key?.remoteJid))return;const incoming=!m.key.fromMe;if(incoming)stats.decodedIn++;const t=getContentType(unwrap(m.message)||{});
    note(stage+(incoming?'-in':'-out'),t && (t==='conversation'||Object.prototype.hasOwnProperty.call(proto.Message.prototype,t))?t:m.messageStubType?'stub':'no-content');}
  function history(h){const token=h.peerDataRequestSessionId,req=pending.get(token);const related=(h.chats||[]).some(c=>valid(c.id))||(h.messages||[]).some(m=>valid(m.key?.remoteJid));
    if(h.syncType!==proto.HistorySync.HistorySyncType.ON_DEMAND||(!req&&!related))return null;
    stats.historyBatches++;stats.historyRows+=(h.messages||[]).length;stats.historyIncoming+=(h.messages||[]).filter(m=>valid(m.key?.remoteJid)&&!m.key.fromMe).length;note('phone-history',related?'bot-page':'empty-or-other');return req||null;}
  return {request,originals,returned,failedEcho,outgoing,frame,decoded,history,cancel,valid,status:()=>({...stats,trace:trace.slice()})};
}

// Some chat updates carry a WebMessageInfo inside the conversation rather than
// messages.upsert. Only inherit a missing peer from its actual enclosing chat.
export function containedBotMessage(parent,item,valid){const m=item?.message,k=m?.key;if(!valid(parent)||!k?.id||!m.message||!Number(m.messageTimestamp))return null;
  if(k.remoteJid && jidNormalizedUser(k.remoteJid)!==jidNormalizedUser(parent))return null;
  return k.remoteJid?m:{...m,key:{...k,remoteJid:parent}};}
