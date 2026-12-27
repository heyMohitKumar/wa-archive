import test from 'node:test';import assert from 'node:assert/strict';import {proto} from '@whiskeysockets/baileys';
import {decodeMessageNode,decryptMessageNode} from '../node_modules/@whiskeysockets/baileys/lib/Utils/decode-wa-message.js';
import {botAddress,peerAlternate,editText,richText} from '../bot-content.js';
import {containedBotMessage,botRecovery} from '../bot-recovery.js';
const me='11111111@s.whatsapp.net',ownLid='99999@lid',pn='22222222@s.whatsapp.net',lid='88888@lid',bot='11111111@bot';
const frame=(attrs,content=[])=>({tag:'message',attrs:{id:'test-id',t:'100',...attrs},content});
const decode=f=>decodeMessageNode(f,me,ownLid).fullMessage.key;
test('phone recovery stays in the bot chat, sends a bounded request and rejects stale generations',async()=>{
 const sent=[],c={incarnation:'generation'},r=botRecovery({socket:()=>({sendPeerDataOperationMessage:async p=>{sent.push(p);return 'ticket';}}),now:()=>1000000,peer:botAddress,head:()=>null,chat:()=>c,hasReply:()=>false});
 await assert.rejects(r.request(me,c.incarnation),{statusCode:409});await assert.rejects(r.request(bot,'old'),{statusCode:409});await r.request(bot,c.incarnation);await assert.rejects(r.request(bot,c.incarnation),{statusCode:429});
 assert.deepEqual(sent.map(p=>p.historySyncOnDemandRequest),[{chatJid:bot,onDemandMsgCount:16,oldestMsgTimestampMs:1000000}]);
 const item={message:{key:{id:'answer',fromMe:false},messageTimestamp:999,message:{conversation:'test'}}};assert.equal(containedBotMessage(bot,item,r.valid).key.remoteJid,bot);assert(!item.message.key.remoteJid);assert.equal(containedBotMessage(me,item,r.valid),null);assert.equal(containedBotMessage(bot,{message:{...item.message,key:{...item.message.key,remoteJid:me}}},r.valid),null);
 r.frame({tag:'message',attrs:{from:bot},content:[{tag:'enc',attrs:{type:'msmsg'}}]});r.decoded('history',containedBotMessage(bot,item,r.valid));assert.equal(r.status().wireIn,1);assert.equal(r.status().decodedIn,1);assert(!JSON.stringify(r.status()).includes(bot));
 assert.deepEqual(r.history({syncType:6,peerDataRequestSessionId:'ticket',chats:[{id:bot}],messages:[]}),{id:bot,instance:c.incarnation});
 assert.equal(await r.originals(bot,c.incarnation,[{id:'echo',fromMe:true}]),1);assert.deepEqual(sent[1].placeholderMessageResendRequest,[{messageKey:{remoteJid:bot,id:'echo',fromMe:true}}]);
 const result={key:{id:'echo',remoteJid:bot,fromMe:false},message:{conversation:'original'},messageTimestamp:999};assert.equal(r.returned(undefined,result).key.fromMe,false);assert.equal(r.returned('ticket',{...result,key:{...result.key,remoteJid:me}}),null);c.incarnation='recreated';assert.equal(r.returned('ticket',result),null);
});
test('device echoes use the recipient; sender aliases never become a peer or a Signal PN/LID mapping',()=>{
 const k=decode(frame({from:ownLid,recipient:bot,sender_pn:me}));assert.equal(k.remoteJid,bot);assert.equal(k.fromMe,true);assert.equal(k.remoteJidAlt,undefined);
 const others=decode(frame({from:ownLid,recipient:lid,sender_pn:me,recipient_pn:pn}));assert.equal(others.remoteJid,lid);assert.equal(others.remoteJidAlt,pn);
 const self=x=>x===me||x===ownLid;assert.equal(peerAlternate({...others,remoteJidAlt:me,senderLid:ownLid},self),null);assert.equal(peerAlternate({...others,remoteJidAlt:null,senderPn:pn},self),null);
 assert.equal(peerAlternate(others,self),pn);assert.equal(peerAlternate({remoteJid:lid,senderPn:pn,fromMe:false},self),pn);assert.equal(decode(frame({from:ownLid,sender_pn:me})).remoteJid,ownLid);
 assert.equal(botAddress(lid),false);assert.equal(botAddress(bot),true);
});

test('quoting the bot on the phone requests the missing inbound original, using the later outgoing message as a history cursor',async()=>{
 const calls=[];let done;const both=new Promise(r=>{done=r;});const s={sendPeerDataOperationMessage:async p=>{calls.push(p);if(calls.length===2)done();return 'id'+calls.length;}};
 const r=botRecovery({socket:()=>s,peer:botAddress,chat:()=>({incarnation:'now'}),head:()=>({msg_id:'follow-up'}),hasReply:()=>false});
 const timer=setTimeout(()=>done(),4000);try{r.outgoing(bot,'now','follow-up',111,{id:'original-answer',byBot:true});await both;
 assert.equal(calls.length,2);assert.deepEqual(calls[0].placeholderMessageResendRequest,[{messageKey:{remoteJid:bot,id:'original-answer',fromMe:false}}]);assert.equal(calls[1].historySyncOnDemandRequest.oldestMsgId,'follow-up');assert.equal(calls[1].historySyncOnDemandRequest.oldestMsgTimestampMs,111000);
 }finally{clearTimeout(timer);r.cancel(bot);}
});
test('actual protobuf public bot reply and deviceSentMessage survive rc14 decoding',async()=>{
 const rich={richResponseMessage:{submessages:[{messageText:'Answer'},{codeMetadata:{codeBlocks:[{codeContent:'x = '},{codeContent:'2'}]}},{tableMetadata:{title:'Table',rows:[{items:['a','b']}]}}]}};
 const read=async(attrs,msg)=>{const node=frame(attrs,[{tag:'plaintext',attrs:{},content:proto.Message.encode(proto.Message.fromObject(msg)).finish()}]);const e=decryptMessageNode(node,me,ownLid,{},{});await e.decrypt();return e.fullMessage;};
 const reply=await read({from:bot},rich);assert.equal(reply.key.remoteJid,bot);assert.equal(reply.key.fromMe,false);assert.equal(editText(reply.message),'Answer\n\nx = 2\n\nTable\n\na | b');assert.equal(richText({unifiedResponse:{data:Buffer.from('opaque')}}),'');
 const echo=await read({from:ownLid,sender_pn:me},{deviceSentMessage:{destinationJid:bot,message:{botInvokeMessage:{message:{conversation:'Prompt'}}}}});assert.equal(echo.key.remoteJid,bot);assert.equal(echo.key.remoteJidAlt,undefined);assert.equal(editText(echo.message),'Prompt');
 const notes=await read({from:ownLid},{deviceSentMessage:{destinationJid:me,message:{conversation:'Note'}}});assert.equal(notes.key.remoteJid,ownLid);assert.equal(editText(notes.message),'Note');
 const lidEcho=await read({from:ownLid},{deviceSentMessage:{destinationJid:lid,message:{conversation:'Direct prompt'}}});assert.equal(lidEcho.key.remoteJid,lid);
});
