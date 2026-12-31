"""Optional offline integration rehearsal: python3 tests/faults.py (Node 20 and rclone)."""
import os,subprocess,tempfile,pathlib
src=pathlib.Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as t:
    root=pathlib.Path(t)
    for p in [*src.glob('*.js'),src/'node_modules',src/'public',src/'package.json']:
        if p.name!='server.js':(root/p.name).symlink_to(p)
    code=(src/'server.js').read_text().split('const listenHost =')[0]
    if 'const request=downloadMediaMessage(' not in code or 'app.listen(' in code or code.count('makeWASocket(options)')!=1:
        raise RuntimeError("Review the fixture seam before running this rehearsal")
    code=code.replace('const request=downloadMediaMessage(', 'const request=fakeDownload(')
    code=code.replace('makeWASocket(options)','fakeSocket(options)').replace('await resolveWaVersion()', 'null')
    code+=r'''
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {createHook} from 'node:async_hooks';
const periodic=new Set();
const track=createHook({init(id,type,trigger,resource){
  if(type==='Timeout'&&resource._repeat)periodic.add(id);
},destroy(id){periodic.delete(id);}}).enable();
function fakeSocket(){
  const ev=new EventEmitter();
  ev.process=handler=>{ev.dispatch=handler;};
  const ws=new EventEmitter();
  ws.close=async()=>{ws.isClosed=true;};
  return {ev,ws,registerSocketEndHandler(fn){this.end=fn;}};
}
const lost={'connection.update':{connection:'close',lastDisconnect:{error:{output:{statusCode:408},data:{code:'ECONNRESET'}}}}};
for(let i=0;i<8;i++){
  await startWhatsAppSocket();
  const old=activeSocket;
  old.end();
  await old.ev.dispatch(lost);
  const timer=reconnectTimer;
  assert.ok(timer&&lastDisconnectInfo.delayMs<=30000);
  await old.ev.dispatch(lost);
  assert.equal(reconnectTimer,timer);
  assert.equal(consecutiveFailures,i+1);
  cancelReconnect();
}
await new Promise(setImmediate);await new Promise(setImmediate);
track.disable();
assert.equal(periodic.size,0);
socketRecovered();
assert.equal(consecutiveFailures,0);
assert.ok(lastDisconnectInfo.recoveredAt);
reconnectAfter(lost['connection.update'].lastDisconnect.error);
assert.ok(reconnectTimer);
reconnectAfter({output:{statusCode:401}});
assert.equal(reconnectTimer,null);
assert.equal(waConnectionStatus.state,'logged_out');
socketRecovered();
console.log('PASS single reconnect timer, closed cache disposal, recovery reset and logout');
const png=fs.readFileSync('public/icon-192.png');
const digest=crypto.createHash('sha256').update(png).digest();
let corrupt=false,downloads=0,sends=0;
async function fakeDownload(){
  downloads++;
  await new Promise(r=>setTimeout(r,30));
  return Readable.from([corrupt?Buffer.alloc(32):png]);
}
const jid='12025550100@s.whatsapp.net',phone='+12025550100',old='Chats/'+phone;
const sock={user:{id:'12025550120@s.whatsapp.net',name:'Test'},
  sendMessage:async(j,p,o)=>{sends++;return {key:{remoteJid:j,fromMe:true,id:o.messageId},message:{conversation:'Local mock'},messageTimestamp:now};}};
activeSocket=sock;
const now=Math.floor(Date.now()/1000);
const insert=(id,name,folder,group=0)=>db.prepare('INSERT INTO chats(chat_id,display_name,phone_number,folder_rel_path,is_group) VALUES(?,?,?,?,?)').run(id,name,jidToPhone(id),folder,group);
const incoming=(id,j=jid,who='Fixture',content={imageMessage:{mimetype:'image/png',mediaKey:Buffer.alloc(32),fileSha256:digest,fileLength:png.length}})=>({key:{remoteJid:j,id,fromMe:false,...(j.endsWith('@g.us')?{participant:jid}:{})},pushName:who,messageTimestamp:now,message:content});
const row=(id,j=jid)=>stmtGetExistingMsg.get(j,id);
const idle=async()=>{while(activeDownloads||scheduled.size||mediaCopyRunning)await new Promise(r=>setTimeout(r,40));await reconcileChain;};
const check=(m,remote=true)=>{
  assert.equal(m.media_status,'saved');
  assert.ok(m.media_rel_path.startsWith(stmtGetChat.get(m.chat_id).folder_rel_path+'/Media/'));
  for(const root of remote?[MEDIA_OUTBOX_DIR,RCLONE_REMOTE]:[MEDIA_OUTBOX_DIR])assert.ok(fs.readFileSync(path.join(root,m.media_rel_path)).equals(png));
};
insert(jid,phone,old);
await Promise.all(['A123456','B123456','A123456'].map(id=>processIncomingMessage(sock,incoming(id))));
await idle();
assert.equal(downloads,2);
assert.notEqual(stmtGetChat.get(jid).folder_rel_path,old);
check(row('A123456'));check(row('B123456'));
await previewWork;
const cacheKey=photoKey(jid,'A123456');
if(await getPhotoCodec()){
  assert.ok(photoBytes.get(cacheKey)?.preview);
  assert.equal(photoBytes.get(cacheKey).bytes,null);
}
forgetPhotoBytes(jid);
const capture=(size=png.length)=>{
  const s=new EventEmitter();
  capturePhoto(s,size,jid,'A123456',digest.toString('base64'));
  return s;
};
const a=capture(1048576),b=capture(1048576),extra=capture();
assert.equal(photoInFlight,2097152);
extra.complete=true;extra.emit('data',png);extra.emit('end');
assert.ok(!photoBytes.has(cacheKey));
a.emit('close');b.emit('error',Error('interrupted'));
assert.equal(photoInFlight,0);
for(const data of [png.subarray(0,-1),Buffer.alloc(png.length),Buffer.concat([png,png])]){
  const s=capture();s.complete=true;s.emit('data',data);s.emit('end');
  assert.ok(!photoBytes.has(cacheKey));
  assert.equal(photoInFlight,0);
}
const good=capture();good.complete=true;
good.emit('data',png.subarray(0,6));good.emit('data',png.subarray(6));good.emit('end');
assert.ok(photoBytes.get(cacheKey).bytes.equals(png));
assert.equal(photoMemory,png.length);assert.equal(photoInFlight,0);
forgetPhotoBytes(jid);assert.equal(photoMemory,0);
console.log('PASS preview-only arrivals, bounded photo streams, integrity and interrupted stream release');
assert.notEqual(row('A123456').file_name,row('B123456').file_name);
console.log('PASS simultaneous incoming files, duplicate history, phone upgrade, copy verification');
const rename=async name=>{
  db.prepare('INSERT OR REPLACE INTO archive_names VALUES(?,?)').run(jid,name);
  return runReconcileTask(()=>applyChatUpgradeInternal(sock,jid,null,null,true),true);
};
for(const name of ['Beta','ગુજરાતી नाम 😀','Beta','Fixture','fixture','Fixture']){
  const moving=rename(name);
  await processIncomingMessage(sock,incoming('during'+name,jid,'Stale',{conversation:'हिंदी'}));
  await moving;await idle();
  check(row('A123456'));check(row('B123456'));
  assert.ok(row('A123456').file_name.includes(name));
  assert.equal(storage.has(jid),false);
}
console.log('PASS A-B-C-B-A, case change with delayed events, Unicode, local and remote paths');
corrupt=true;
await processIncomingMessage(sock,incoming('failed'));
await idle();assert.equal(row('failed').media_status,'failed');
await retryFailedMediaDownloads(sock);assert.equal(downloads,3);
corrupt=false;
db.prepare("UPDATE messages SET media_status='pending',retry_after=0 WHERE msg_id='failed'").run();
await retryFailedMediaDownloads(sock);await idle();check(row('failed'));
console.log('PASS checksum rejection, backoff, abandoned pending recovery');
const k='f'.repeat(32);
const send=()=>operations.run({key:k},()=>ownSend(sock,jid,{text:'mock'},{},()=>{throw Error('disk');}));
const accepted=await send();
assert.equal(accepted.ok,true);assert.equal(sends,1);
await assert.rejects(send(),/already submitted/);assert.equal(sends,1);
const bad={...sock,sendMessage:async()=>{sends++;throw Error('timeout');}};
const fail=()=>operations.run({key:'b'.repeat(32)},()=>ownSend(bad,jid,{}, {},()=>{}));
await assert.rejects(fail(),/uncertain/);await assert.rejects(fail(),/already submitted/);assert.equal(sends,2);
console.log('PASS accepted archive failure, duplicate token, uncertain send never repeated');
const group='12025550101@g.us';
insert(group,'Team','Groups/Team',1);
await processIncomingMessage(sock,incoming('groupmsg',group));
await idle();check(row('groupmsg',group));
await runReconcileTask(()=>applyChatUpgradeInternal(sock,group,'Team2'),true);
await runReconcileTask(()=>renameGroupSenderMediaFiles(jid,'New Name'),true);
check(row('groupmsg',group));assert.match(row('groupmsg',group).file_name,/New Name in Team2/);
const collision=computeFolderDetails(sock,'22025550101@g.us','Team2');
assert.notEqual(collision.folderRelPath,stmtGetChat.get(group).folder_rel_path);
console.log('PASS group, duplicate group name and group participant rename');
const lid='777888999@lid',other='12025550123@s.whatsapp.net';
insert(lid,'Old','Chats/Old');
insert(other,'Phone','Chats/Phone');
const priorLid=stmtGetChat.get(lid).incarnation;
for(const id of [lid,other])db.prepare('INSERT INTO chat_notes VALUES(?,?,?,?,?)')
  .run(id,stmtGetChat.get(id).incarnation,crypto.randomUUID(),Date.now(),id===lid?'Alias note body':'Phone note body');
await processIncomingMessage(sock,incoming('lid1',lid,'Old',{conversation:'LID text'}));
await processIncomingMessage(sock,incoming('lid2',lid,'Old'));
await idle();
db.prepare('UPDATE messages SET message_pinned=1 WHERE chat_id=?').run(lid);
const lidReference=crypto.randomUUID();
db.prepare("INSERT INTO space_entries(id,space_id,text,created_at) VALUES(?,'inbox','Alias note',?)").run(lidReference,Date.now());
spaceSource.save(lidReference,{chat_id:lid,incarnation:stmtGetChat.get(lid).incarnation,msg_id:'lid1'},ok=>assert(ok));
await mergeLidChatIntoPnChat(sock,lid,other);
assert.equal(db.prepare('SELECT body FROM chat_notes WHERE chat_id=?').pluck().get(other),'Phone note body\n\n——\n\nAlias note body');
assert.equal(db.prepare('SELECT chat_id FROM chat_transitions WHERE previous=?').pluck().get(priorLid),other);
assert.equal(db.prepare('SELECT count(*) FROM chat_notes').pluck().get(),1);
console.log('PASS I verified merge keeps both private notes and redirects only the retired incarnation');
assert.ok(row('lid1',other));assert.equal(stmtGetChat.get(lid),undefined);check(row('lid2',other));
assert.equal(db.prepare('SELECT count(*) FROM messages WHERE chat_id=? AND message_pinned=1').pluck().get(other),2);
const mergedReference={id:lidReference};
spaceSource.detail(mergedReference);
assert.equal(mergedReference.source.text,'LID text');
assert.deepEqual(mergedReference.original,{chat_id:other,incarnation:stmtGetChat.get(other).incarnation,msg_id:'lid1'});
console.log('PASS LID merge including private reference resolution');
await idle();clearTimeout(quickTranscriptTimer);
const mk=fs.mkdirSync;
fs.mkdirSync=()=>{throw Object.assign(Error(),{code:'ENOSPC'});};
dirtyTranscripts.add(`${jid}|||${row('failed').year_month}`);
flushDirtyTranscriptsToDisk(sock);
assert.ok(dirtyTranscripts.size>0);fs.mkdirSync=mk;
await triggerTranscriptCopy(sock);
assert.equal(dirtyTranscripts.size,0);assert.equal(changedTranscriptFiles.size,0);
assert.ok(health('transcripts').ok);
assert.equal(await backupSqliteDatabaseToDrive(),false);
assert.equal(health('backup').database,'verified');assert.equal(health('backup').session,'failed');
const stub={private:Buffer.alloc(32),public:Buffer.alloc(32)};
fs.writeFileSync(path.join(AUTH_DIR,'creds.json'),JSON.stringify({me:{id:'fixture'},registrationId:1,noiseKey:stub,signedIdentityKey:stub,signedPreKey:{keyPair:stub}},BufferJSON.replacer));
assert.equal(await backupSqliteDatabaseToDrive(),true);
assert.equal(health('backup').session,'verified');
console.log('PASS disk error retry, transcript verification, partial vs complete backup');
const server=app.listen(0,'127.0.0.1');await once(server,'listening');
const url='http://127.0.0.1:'+server.address().port;
// Trap both the normal send path (including forwards) and live-chat side effects.
const priorSocket=activeSocket, priorSends=sends, privateCalls=[];
const trap=method=>async()=>{privateCalls.push(method);throw Error('Unexpected WhatsApp operation');};
activeSocket={...sock,...Object.fromEntries(['sendMessage','relayMessage','sendPresenceUpdate','readMessages',
  'sendReceipt','sendReceipts','presenceSubscribe','chatModify','forwardMessage'].map(k=>[k,trap(k)]))};
const privateMarker='OnlyInTheNote';
const originalState=waConnectionStatus.state;
waConnectionStatus.state='open';
const getScope=async()=>(await (await fetch(url+'/api/chat-context')).json()).scope;
privateChats.account(sock.user.id);
const archive=await getScope();
const outgoing={archive,chat_id:group,incarnation:stmtGetChat.get(group).incarnation};
const guardedSend=params=>fetch(url+'/api/send-text',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({...outgoing,text:'Stale fixture',...params})});
assert.equal((await guardedSend({incarnation:'another'})).status,409);
assert.equal((await guardedSend({reply_to_id:'missing'})).status,409);
privateChats.account('9900112233@s.whatsapp.net');
assert.notEqual(await getScope(),archive);
assert.equal((await guardedSend({})).status,409);
const mediaAttempt=await fetch(url+'/api/send-media?'+new URLSearchParams({...outgoing,file_name:'stale.png'}),
  {method:'POST',headers:{'Content-Type':'application/octet-stream','X-File-Mime':'image/png'},body:png});
assert.equal(mediaAttempt.status,409);
privateChats.account(sock.user.id);
assert.equal(await getScope(),archive);
assert.deepEqual(privateCalls,[]);
waConnectionStatus.state=originalState;
console.log('PASS H stale conversation, account and reply guards reject text and staged media before the fake sender');
const privateEvents=[];
const privateListener={write:line=>privateEvents.push(JSON.parse(line.slice(6)))};
sseClients.add(privateListener);
const readNote=async chat_id=>(await (await fetch(url+'/api/chat-note?'+new URLSearchParams({
  chat_id,incarnation:stmtGetChat.get(chat_id).incarnation}))).json()).note;
for(const chat_id of [jid,group]){
  const incarnation=stmtGetChat.get(chat_id).incarnation;
  const r=await fetch(url+'/api/chat-note',{method:'POST',headers:{'Content-Type':'application/json','X-Archive-Action':'chat-note'},
    body:JSON.stringify({chat_id,incarnation,action:'save',version:null,body:privateMarker+'\nविचार'})});
  assert.equal(r.status,200);
  assert.equal((await readNote(chat_id)).body,privateMarker+'\nविचार');
  const meta=await (await fetch(url+'/api/chat-note?'+new URLSearchParams({chat_id,incarnation,meta:1}))).json();
  assert(meta.note.version && !('body' in meta.note));
  assert.deepEqual(privateEvents.find(e=>e.type==='chat_note'&&e.chat_id===chat_id),{type:'chat_note',chat_id,incarnation});
  assert(!JSON.stringify(inbox.one(chat_id)).includes(privateMarker));
  const year_month=row(chat_id===group?'groupmsg':'A123456',chat_id).year_month;
  dirtyTranscripts.add(chat_id+'|||'+year_month);
  for(const path of ['transcript','chat-details','messages','chats','search']){
    const result=await fetch(url+'/api/'+path+'?'+new URLSearchParams({chat_id,year_month,q:path==='search'?privateMarker:''}));
    assert.equal(result.status,200);
    const content=await result.text();
    assert(!content.includes(privateMarker));
    if(path==='search')assert.deepEqual(JSON.parse(content),[]);
  }
}
sseClients.delete(privateListener);
assert(!JSON.stringify(privateEvents).includes(privateMarker));
assert.deepEqual(privateCalls,[]);
console.log('PASS I chat and group notes excluded from previews, search, details, messages, transcripts and WhatsApp calls');
const privateSubmit=async body=>{
  const r=await fetch(url+'/api/spaces',{method:'POST',headers:{'Content-Type':'application/json',
    'X-Archive-Action':'spaces','X-Archive-Operation':crypto.randomBytes(16).toString('hex')},body:JSON.stringify(body)});
  assert.equal(r.status,200);
  return r.json();
};
const privatePost=async body=>(await privateSubmit(body)).id;
const privateEntry=await privatePost({action:'create-entry',space_id:'inbox',text:'Private fixture'});
await privatePost({action:'update-entry',entry_id:privateEntry,version:1,text:'Edited fixture',pinned:true});
const privateList=await privatePost({action:'create-checklist',space_id:'inbox',items:[{text:'One'},{text:'Two'}]});
const privateItems=(await (await fetch(url+'/api/spaces/entries/'+privateList)).json()).entry.items;
await privatePost({action:'check-item',entry_id:privateList,version:1,item_id:privateItems[0].id,checked:true});
await privatePost({action:'update-checklist',entry_id:privateList,version:2,items:
  privateItems.slice().reverse().map(({id,text})=>({id,text}))});
const privateContext=await (await fetch(url+'/api/spaces/entries/'+privateEntry)).json();
assert.equal((await fetch(url+privateContext.entry.link)).status,200);
const directRef=await privatePost({action:'save-message',space_id:'inbox',chat_id:jid,
  incarnation:stmtGetChat.get(jid).incarnation,msg_id:'A123456'});
const retained=await privatePost({action:'save-message',space_id:'inbox',chat_id:group,
  incarnation:stmtGetChat.get(group).incarnation,msg_id:'groupmsg',independent:false});
await privatePost({action:'update-note',entry_id:retained,version:1,note:'Private annotation'});
const privateDest=await privatePost({action:'create-space',name:'Batch'});
const savedBatch=await privateSubmit({action:'batch',operation:'save',destination:privateDest,chat_id:jid,
  incarnation:stmtGetChat.get(jid).incarnation,items:[{id:'A123456'},{id:'B123456'}]});
assert(savedBatch.results.every(r=>r.id));
const copiedBatch=await privateSubmit({action:'batch',operation:'copy',space_id:privateDest,destination:'inbox',
  items:savedBatch.results.map(({id})=>({id,version:1}))});
assert(copiedBatch.results.every(r=>r.id));
const movedBatch=await privateSubmit({action:'batch',operation:'move',space_id:'inbox',destination:privateDest,
  items:copiedBatch.results.map(({id})=>({id,version:1}))});
assert.deepEqual(movedBatch.results,copiedBatch.results);
const uploadDeadline=Date.now()+20000;
while(Date.now()<uploadDeadline&&!db.prepare("SELECT 1 FROM space_assets WHERE stage='ready'").get())
  await new Promise(r=>setTimeout(r,100));
for(const id of [directRef,retained]){
  const read=await fetch(url+'/api/spaces/files/'+id);
  assert.equal(read.status,200);
  assert.ok(Buffer.from(await read.arrayBuffer()).equals(png));
}
await new Promise(setImmediate);
assert.deepEqual(privateCalls,[]);
assert.equal(sends,priorSends);
activeSocket=priorSocket;
console.log('PASS private Save/Copy/Move, reference, group snapshot, file, checklist and link operations produce zero WhatsApp calls');
const stable=url+'/api/media?'+new URLSearchParams({chat:jid,mid:'A123456'});
const moving=rename('Fixture Test');
await new Promise(r=>setImmediate(r));
const opened=await fetch(stable);
assert.equal(opened.status,200);assert.ok(Buffer.from(await opened.arrayBuffer()).equals(png));
await Promise.all([processIncomingMessage(sock,incoming('duringphoto')),moving]);
await idle();check(row('duringphoto'));
assert.ok(Buffer.from(await (await fetch(stable)).arrayBuffer()).equals(png));
console.log('PASS stable preview during and after rename, simultaneous media arrival');
const p=url+'/api/media?'+new URLSearchParams({path:row('A123456').media_rel_path});
const r=await fetch(p,{headers:{range:'bytes=0-5'}});assert.equal(r.status,206);assert.equal((await r.arrayBuffer()).byteLength,6);
assert.equal((await fetch(p,{headers:{Origin:'https://other.invalid'}})).status,403);
assert.equal((await fetch(url+'/api/media?path=Chats/x/Media/../../db')).status,400);
const zip=await fetch(url+'/api/bulk-media-zip?'+new URLSearchParams({chat_id:jid}));
assert.equal(zip.status,200);const bytes=Buffer.from(await zip.arrayBuffer());assert.equal(bytes.readUInt32LE(bytes.length-22),0x06054b50);
assert.equal(db.pragma('integrity_check',{simple:true}),'ok');
const lock=new Database(DB_PATH);
lock.exec('BEGIN IMMEDIATE');db.pragma('busy_timeout=10');
try{assert.throws(()=>dirtyTranscripts.add('locked'),{code:'SQLITE_BUSY'});}
finally{lock.exec('ROLLBACK');lock.close();db.pragma('busy_timeout=5000');}
const c=stmtGetChat.get(jid);
db.transaction(()=>{
  storage.folder(jid,c.folder_rel_path,c.folder_rel_path,c.display_name,c.display_name,null);
  assert.throws(()=>erasure.remove(jid,c.display_name,c.incarnation),/moving/);
})();
assert.ok(row('A123456'));
console.log('PASS lock contention, deletion fence during migration');
console.log('PASS range stream, cross-site denial, traversal denial, ZIP termination, SQLite');
// An outer dual-upload key takes precedence over nearby lookalikes. Use the
// fake downloader and the real Baileys envelope/JSON conversion.
const clip=(role)=>({videoMessage:{contextInfo:{pairedMediaType:role},mimetype:'video/mp4',
  seconds:16,width:720,height:1280,mediaKey:Buffer.alloc(32),fileSha256:digest,fileLength:png.length}});
for(const id of ['base-a','base-b'])await processIncomingMessage(sock,incoming(id,jid,'Fixture Test',proto.Message.fromObject(clip(1))));
const envelope=proto.Message.fromObject({associatedChildMessage:{message:clip(2)},
  messageContextInfo:{messageAssociation:{associationType:5,parentMessageKey:{id:'base-a',remoteJid:jid}}}});
await processIncomingMessage(sock,incoming('hd',jid,'Fixture Test',envelope));
await idle();
const videoParams=new URLSearchParams({chat_id:jid,category:'Videos'});
for(const route of ['messages','search','recent-media','message-delta']){
  const delta=route==='message-delta';
  const response=await fetch(`${url}/api/${route}?${videoParams}`,delta?{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:jid,ids:['hd']})}:{});
  assert.equal(response.status,200);
  const rows=await response.json();
  assert.equal(rows.length,delta?1:3);
  assert.deepEqual(rows.find(m=>m.msg_id==='hd').video_pair,{parent:'base-a',hevc:false,ready:true});
  assert.ok(rows.every(m=>!m.raw_message && !m.sender_jid));
}
console.log('PASS dual-upload envelope, distinct videos, timeline, delta, search and vault');
const pinVideo=(id,pinned)=>fetch(`${url}/api/message-pin`,{method:'POST',
  headers:{'Content-Type':'application/json','X-Archive-Action':'message-pin'},
  body:JSON.stringify({chat_id:jid,incarnation:stmtGetChat.get(jid).incarnation,msg_id:id,hd:'hd',pinned})});
const pinnedVideos=async()=>await (await fetch(`${url}/api/messages?chat_id=${encodeURIComponent(jid)}&category=Pinned`)).json();
assert.equal((await pinVideo('base-b',true)).status,409);
assert.equal((await pinVideo('base-a',true)).status,200);
const saved=await pinnedVideos();
assert.deepEqual(saved.map(m=>m.msg_id),['base-a','hd']);
assert.equal(saved[1].video_pair.parent,'base-a');
assert.equal((await pinVideo('base-a',false)).status,200);
assert.deepEqual(await pinnedVideos(),[]);
const pinOneRow=(msg_id,pinned)=>fetch(url+'/api/message-pin',{method:'POST',
  headers:{'Content-Type':'application/json','X-Archive-Action':'message-pin'},
  body:JSON.stringify({chat_id:jid,incarnation:stmtGetChat.get(jid).incarnation,msg_id,pinned})});
assert.equal((await pinOneRow('hd',true)).status,200);
assert.deepEqual((await pinnedVideos()).map(m=>m.msg_id),['base-a','hd']);
assert.equal((await pinOneRow('base-a',false)).status,200);
assert.deepEqual(await pinnedVideos(),[]);
console.log('PASS message pins survive chat merge and keep validated dual-upload videos together');
// Hold the Drive worker still. A saved name must be immediately visible,
// even when another folder operation for this very chat needs to finish first.
await idle();
const prior=stmtGetChat.get(jid),requested='Fixture archive alias';
const requestRename=(name,incarnation=prior.incarnation)=>fetch(url+'/api/chat-preference',{
  method:'POST',headers:{'Content-Type':'application/json','X-Archive-Action':'chat'},
  body:JSON.stringify({action:'rename',name,chat_id:jid,incarnation}),signal:AbortSignal.timeout(3000)});
assert.equal((await requestRename(requested,'stale')).status,409);
assert.equal((await requestRename('../unsafe')).status,400);
assert.equal(stmtGetChat.get(jid).display_name,prior.display_name);
storage.folder(jid,prior.folder_rel_path,prior.folder_rel_path,prior.display_name,prior.display_name,null);
let resume;
const blocked=new Promise(r=>{resume=r;});
runReconcileTask(()=>blocked);
const savedName=await (await requestRename(requested)).json();
assert.ok(savedName.ok&&savedName.pending);
assert.equal(savedName.row.display_name,requested);
assert.equal(stmtGetChat.get(jid).folder_rel_path,prior.folder_rel_path);
assert.equal(pendingRename.get(jid).old_name,prior.display_name);
assert.equal(db.prepare('SELECT count(*) n FROM messages_fts WHERE chat_id=? AND chat_name IS NOT ?').get(jid,requested).n,0);
assert.equal((await requestRename(requested)).status,200);
assert.equal((await requestRename('Another name')).status,409);
const details=async()=> (await (await fetch(url+'/api/chat-details?chat_id='+encodeURIComponent(jid))).json()).chat;
assert.ok((await details()).rename_pending);
resume();await idle();
assert.ok(!(await details()).rename_pending);
assert.equal(stmtGetChat.get(jid).display_name,requested);
assert.ok(row('A123456').file_name.includes(requested));
check(row('A123456'));
assert.equal(storage.has(jid),false);
assert.equal((await (await requestRename(requested)).json()).pending,false);
assert((await readNote(jid)).body.includes(privateMarker));
console.log('PASS instant archive rename, stale request, queued folder, retry, FTS, attachment and Drive sync');
// Exercise the real archive/unarchive and global query paths on the offline
// fixture. Both rows have a saved file; neither may disappear from search.
const getRows=async route=>{
  const response=await fetch(url+'/api/'+route);
  assert.equal(response.status,200);
  return response.json();
};
async function quiet(chat_id,flag){
  const response=await fetch(url+'/api/chat-lifecycle',{method:'POST',
    headers:{'Content-Type':'application/json','X-Archive-Action':'lifecycle'},
    body:JSON.stringify({chat_id,incarnation:stmtGetChat.get(chat_id).incarnation,action:flag?'archive':'unarchive'})});
  assert.equal(response.status,200);
  assert.equal(!!(await response.json()).chat.archived_at,flag);
}
async function checkSections(directQuiet,groupQuiet){
  for(const [section,id,isGroup,hidden] of [['chats',jid,0,directQuiet],['groups',group,1,groupQuiet]]){
    for(const filter of ['all','media','archived']){
      const rows=await getRows(`chats?section=${section}&filter=${filter}`);
      assert(rows.every(c=>c.is_group===isGroup&&!!c.archived_at===(filter==='archived')));
      assert.equal(rows.some(c=>c.chat_id===id),hidden===(filter==='archived'));
    }
  }
}
await quiet(group,true);
await checkSections(false,true);
await quiet(jid,true);
for(const id of [jid,group])assert((await readNote(id)).body.includes(privateMarker));
await checkSections(true,true);
for(const route of ['search?category=SavedFiles','recent-media?status=saved','chat-options?q=']){
  const rows=await getRows(route);
  assert(rows.some(r=>r.chat_id===jid)&&rows.some(r=>r.chat_id===group));
}
await quiet(group,false);
await checkSections(true,false);
await quiet(jid,false);
await checkSections(false,false);
console.log('PASS independent Chats and Groups archives, shared search, Files Vault and pickers');
// Use an isolated event-stream client without opening a conversation, enabling
// presence or sending a read. Exercise the actual socket -> inbox -> HTTP path.
const outKey={remoteJid:jid,id:'sidebar-sent',fromMe:true};
db.prepare(`INSERT INTO messages(chat_id,msg_id,from_me,timestamp,year_month,text_content)
  VALUES(?,?,1,?,?,'Receipt fixture')`).run(jid,outKey.id,now+60,getISTDateParts(now+60).yearMonth);
db.prepare(`UPDATE chats SET last_message_ts=?,last_message_preview='Receipt fixture' WHERE chat_id=?`).run(now+60,jid);
const sidebarRow=async()=> (await (await fetch(url+'/api/chats?chat_id='+encodeURIComponent(jid))).json())[0];
const firstTick=await sidebarRow();
assert.equal(firstTick.last_status,null);
assert.ok(firstTick.last_out);
const stream=await fetch(url+'/api/events',{signal:AbortSignal.timeout(5000)});
const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader();
let frames='';
async function eventOf(type){
  for(;;){
    while(frames.includes('\n\n')){
      const end=frames.indexOf('\n\n'),event=JSON.parse(frames.slice(6,end));
      frames=frames.slice(end+2);
      if(event.type===type)return event;
    }
    const chunk=await reader.read();assert.ok(!chunk.done);frames+=chunk.value;
  }
}
await eventOf('wa_session');
await startWhatsAppSocket();
await activeSocket.ev.dispatch({'messages.update':[{key:outKey,update:{status:2}}]});
const sentTick=await eventOf('inbox_receipt');
assert.deepEqual(sentTick,{type:'inbox_receipt',chat_id:jid,incarnation:firstTick.incarnation,last_out:firstTick.last_out,last_status:2});
await activeSocket.ev.dispatch({'message-receipt.update':[{key:outKey,receipt:{userJid:jid,receiptTimestamp:now,readTimestamp:now+1}}]});
assert.deepEqual(await eventOf('inbox_receipt'),{...sentTick,last_status:4});
assert.equal((await sidebarRow()).last_status,4);
assert.equal(live.diagnostics().activeViews,0);
await reader.cancel();
activeSocket.end();
console.log('PASS latest outgoing sent/read ticks over SSE without opening a chat');
// This entire server has fake WhatsApp, a private SQLite fixture and a
// temporary local rclone backend. Hold the real reconciliation queue closed.
await idle();
const removedGroup=stmtGetChat.get(group),beforeErase=inbox.stats();
const folder=removedGroup.folder_rel_path;
const photo=db.prepare("SELECT msg_id,media_rel_path FROM messages WHERE chat_id=? AND media_status='saved' AND media_rel_path IS NOT NULL LIMIT 1").get(group);
assert(photo);
const permanent=(change={})=>fetch(url+'/api/chat-lifecycle',{method:'POST',
  headers:{'Content-Type':'application/json','X-Archive-Action':'lifecycle'},
  body:JSON.stringify({action:'delete',chat_id:group,incarnation:removedGroup.incarnation,
    confirm:removedGroup.display_name,...change}),signal:AbortSignal.timeout(3000)});
let unblock;
const heldQueue=new Promise(r=>{unblock=r;});
runReconcileTask(()=>heldQueue);
assert.equal((await permanent({incarnation:'stale'})).status,409);
assert.equal((await permanent({confirm:'mismatch'})).status,409);
outboundRequests++;
try{assert.equal((await permanent()).status,409);}finally{outboundRequests--;}
assert(stmtGetChat.get(group));
const ack=await permanent();
assert.equal(ack.status,202);
const result=await ack.json();
assert(result.cleanup&&result.pending);
const duringDeletion=backupSqliteDatabaseToDrive();
assert.equal(result.stats.totalMessages,beforeErase.totalMessages-removedGroup.msg_count);
assert.equal(result.stats.totalGroups,beforeErase.totalGroups-1);
assert.equal((await permanent()).status,409);
assert.equal(inbox.one(group),undefined);
assert.equal(db.prepare('SELECT 1 FROM chat_notes WHERE chat_id=?').get(group),undefined);
assert.equal(db.prepare('SELECT chat_id FROM chat_transitions WHERE previous=?').pluck().get(removedGroup.incarnation),null);
assert(inbox.one(jid));
assert(!row(photo.msg_id,group));
assert.equal((await fetch(`${url}/api/media?`+new URLSearchParams({path:photo.media_rel_path}))).status,400);
for(const route of ['chats?section=groups','search?category=SavedFiles','recent-media?status=saved','chat-options?q=']){
  const rows=await getRows(route);assert(!rows.some(r=>r.chat_id===group));
}
assert.equal((await getRows('inbox-cleanup')).length,1);
assert(fs.existsSync(path.join(RCLONE_REMOTE,photo.media_rel_path)));
assert(erasure.reserved(folder));
assert(erasure.replay(group,photo.msg_id,now+20,false));
assert(erasure.replay(group,'unseen-history',now-100,true));
const freshFolder=erasure.folder(group,folder);
assert.notEqual(freshFolder,folder);
insert(group,'New group',freshFolder,1);
assert.equal(await readNote(group),null);
console.log('PASS I rename, archive, deletion and fresh generation isolate notes');
db.prepare(`INSERT INTO messages(chat_id,msg_id,year_month,timestamp,text_content)
  VALUES(?,'new-id','2026-12',?,'new-incarnation')`).run(group,now+100);
db.prepare(`INSERT INTO messages_fts(chat_id,msg_id,text_content) VALUES(?,'new-id','new-incarnation')`).run(group);
assert.equal((await permanent()).status,409);
console.log('PASS permanent deletion while reconciliation blocked, visibility, replay, confirmation, busy send and new generation');
assert.equal(await duringDeletion,true);
const restored=new Database(path.join(RCLONE_REMOTE,'_System_Backup','archive.sqlite'),{readonly:true,fileMustExist:true});
try{
  validateSpaces(restored);
  validateChatPrivacy(restored);
  validateUnifiedIndex(restored);
  assert.equal(restored.prepare('SELECT body FROM chat_notes WHERE chat_id=?').pluck().get(jid),privateMarker+'\nविचार');
  assert.equal(restored.prepare('SELECT body FROM chat_notes WHERE chat_id=?').pluck().get(group),undefined);
  assert.equal(restored.prepare("SELECT count(*) FROM sqlite_schema WHERE name LIKE '%draft%'").pluck().get(),0);
  assert.equal(restored.prepare('SELECT a.stage FROM space_assets a JOIN space_sources s ON s.asset=a.id WHERE s.entry_id=?').pluck().get(retained),'ready');
  assert.deepEqual(restored.prepare('SELECT text,checked FROM checklist_items WHERE entry_id=? ORDER BY position').all(privateList),
    [{text:'Two',checked:0},{text:'One',checked:1}]);
  assert.deepEqual(restored.prepare('SELECT space_id,text,pinned FROM space_entries WHERE id=?').get(privateEntry),
    {space_id:'inbox',text:'Edited fixture',pinned:1});
  assert.equal(restored.prepare("SELECT count(*) FROM messages WHERE typeof(chat_id)='blob'").pluck().get(),0);
  assert.equal(restored.prepare("SELECT count(*) FROM messages_fts WHERE chat_id=? AND msg_id=?").pluck().get(group,photo.msg_id),0);
  assert.equal(restored.prepare('SELECT count(*) FROM inbox_deletions').pluck().get(),1);
}finally{restored.close();}
unblock();
const deadline=Date.now()+25000;
while(erasure.pending()&&Date.now()<deadline){
  assert(!erasure.status().some(j=>j.attempts));
  await new Promise(r=>setTimeout(r,50));
}
assert.equal(erasure.pending(),0);
assert(!erasure.reserved(folder));
assert(!fs.existsSync(path.join(RCLONE_REMOTE,folder)));
assert(!fs.existsSync(path.join(MEDIA_OUTBOX_DIR,folder)));
const afterExpiry=await fetch(url+'/api/spaces/files/'+retained);
assert.equal(afterExpiry.status,200);assert.ok(Buffer.from(await afterExpiry.arrayBuffer()).equals(png));
assert(row('new-id',group));
assert.equal(inbox.one(group).msg_count,1);
assert.equal(inbox.stats().totalMessages,db.prepare('SELECT count(*) FROM messages').pluck().get());
assert.equal(db.prepare('SELECT count(*) FROM messages_fts WHERE chat_id=?').pluck().get(group),1);
assert.equal(db.pragma('integrity_check',{simple:true}),'ok');
console.log('PASS local rclone cleanup, index refresh, retained private files, totals and reincarnation');

// G. Drive the real socket event handlers with synthetic self-addressed stanzas.
const account=sock.user.id, alias='12025550999@lid';
async function reconnectNotes(){
  await startWhatsAppSocket();
  activeSocket.user={...sock.user,lid:alias};
  for(const k of ['sendMessage','relayMessage','readMessages','sendPresenceUpdate','sendReceipt','forwardMessage'])
    activeSocket[k]=trap(k);
}
await reconnectNotes();
const notesEvent=(id,text,remoteJid=account)=>({
  key:{remoteJid,id,fromMe:true},messageTimestamp:now,pushName:'You (Notes)',
  message:typeof text==='string'?{conversation:text}:text});
async function arrive(m,{type='notify',frame=true,requestId}={}){
  if(frame)activeSocket.ws.emit('CB:message',{attrs:{id:m.key.id,from:account,recipient:m.key.remoteJid,
    ...(type==='append'?{offline:'1'}:{})},content:[{tag:'enc'}]});
  await activeSocket.ev.dispatch({'messages.upsert':{messages:[m],type,requestId}});
}
const setting=async (space_id,data)=>privatePost({action:'update-space',space_id,
  version:db.prepare('SELECT version FROM spaces WHERE id=?').pluck().get(space_id),...data});
const reading=await privatePost({action:'create-space',name:'Reading'});
const hindi=await privatePost({action:'create-space',name:'विचार'});
await setting(reading,{hashtag:'Read'});
await setting(hindi,{hashtag:'#क़लम_१'});
const routed=(id)=>db.prepare('SELECT e.* FROM space_entries e JOIN space_sources s ON e.id=s.entry_id WHERE s.message=? AND s.hidden_tags IS NOT NULL').all(id);
const detailOf=async id=>(await (await fetch(url+'/api/spaces/entries/'+id)).json()).entry;
const firstNote=notesEvent('self-multiple',' \t#READ #unknown #क़लम_१ #Read\nKeep this #Read',alias);
await arrive(firstNote);
const choices=routed('self-multiple');
assert.deepEqual(new Set(choices.map(c=>c.space_id)),new Set([reading,hindi]));
for(const c of choices){
  const entry=await detailOf(c.id);
  assert.equal(entry.kind,'reference');
  assert.equal(entry.source.text,'#unknown Keep this #Read');
  assert.equal(entry.original.chat_id,account);
}
assert.equal(row('self-multiple',account).text_content,firstNote.message.conversation);
const only=notesEvent('caption',{imageMessage:{...incoming('x').message.imageMessage,caption:'#rEaD'}});
await arrive(only);
const caption=routed('caption');
assert.equal(caption.length,1);
await idle();
const fileRef=await detailOf(caption[0].id);
assert.equal(fileRef.source.text,'');
assert.equal(row('caption',account).text_content,'#rEaD');
assert(Buffer.from(await (await fetch(url+fileRef.source.file.url)).arrayBuffer()).equals(png));
assert.equal((await (await fetch(url+'/api/spaces/'+reading+'/entries?q=%23rEaD')).json()).entries.some(e=>e.id===fileRef.id),false);
await arrive(only);
assert.equal(routed('caption').length,1);
const otherSelf=notesEvent('spoof','#read false peer',jid);
const wrongAlt=notesEvent('wrong-alt','#read other account');
wrongAlt.key.remoteJidAlt=jid;
const inbound=notesEvent('inbound','#read inbound');
inbound.key.fromMe=false;
for(const m of [otherSelf,wrongAlt,inbound,notesEvent('quote',{extendedTextMessage:{text:'Reply',contextInfo:{
  quotedMessage:{conversation:'#read'},stanzaId:'quoted-id'}}}),
  notesEvent('forward',{extendedTextMessage:{text:'#read',contextInfo:{isForwarded:true}}}),
  notesEvent('score',{extendedTextMessage:{text:'#read',contextInfo:{forwardingScore:1}}}),
  ...['#unknown','#reading','#read.','Later #read','https://example.test/#read','untagged'].map((s,i)=>notesEvent('miss'+i,s))]){
  await arrive(m);
  assert.equal(routed(m.key.id).length,0);
}
await setting(reading,{archived:true});
await arrive(notesEvent('paused','#read invisible'));
await setting(reading,{archived:false,name:'Renamed'});
await arrive(notesEvent('paused','#read invisible'));
assert.equal(routed('paused').length,0);
for(const [id,options] of [['import',{type:'append',frame:false}],['recovery',{requestId:'past'}],['buffered',{frame:false}]]){
  await arrive(notesEvent(id,'#read old'),options);
  assert.equal(routed(id).length,0);
}
await activeSocket.ev.dispatch({'messaging-history.set':{messages:[notesEvent('historical','#read archive'),firstNote]}});
await arrive(notesEvent('historical','#read archive'));
assert.equal(routed('historical').length,0);
await setting(reading,{hashtag:'unknown'});
await arrive(notesEvent('miss0','#unknown'));
assert.equal(routed('miss0').length,0);
await arrive(notesEvent('new-mapping','#unknown future'));
assert.equal(routed('new-mapping').length,1);
await setting(reading,{hashtag:''});
await arrive(notesEvent('disabled','#unknown ignored'));
assert.equal(routed('disabled').length,0);
await setting(reading,{hashtag:'read'});
await arrive(notesEvent('caption',{protocolMessage:{key:only.key,editedMessage:{conversation:'#क़लम_१ changed'},timestampMs:(now+1)*1000}}));
assert.equal((await detailOf(fileRef.id)).source.text,'#क़लम_१ changed');
assert.deepEqual(routed('caption').map(e=>e.space_id),[reading]);
await privatePost({action:'delete-entry',entry_id:choices[0].id,version:1,confirm:choices[0].id});
activeSocket.end();
await reconnectNotes();
await arrive({...firstNote,key:{...firstNote.key,remoteJid:account}},{type:'append'});
assert.deepEqual(routed('self-multiple').map(e=>e.id),[choices[1].id]);
await arrive(notesEvent('offline','#read new offline'),{type:'append'});
assert.equal(routed('offline').length,1);
await processIncomingMessage(activeSocket,notesEvent('own-commit','#read local commit'),false,true);
assert.equal(routed('own-commit').length,1);
const manualSave=()=>privatePost({action:'save-message',space_id:reading,chat_id:account,
  incarnation:stmtGetChat.get(account).incarnation,msg_id:'offline'});
const repeated=[await manualSave(),await manualSave()];
assert.equal(new Set([...repeated,routed('offline')[0].id]).size,3);
for(const id of repeated)assert.equal((await detailOf(id)).source.text,'#read new offline');
assert.deepEqual(privateCalls,[]);
console.log('PASS G self-chat identity, aliases, Hindi, multiple tags, caption bytes, archive, edits, offline delivery, replay, history and manual repeats');
// Message deletion uses the real HTTP and archive paths with a fake sender.
const eraseSelection=(chat_id,ids,extra={},header='message-delete')=>fetch(url+'/api/message-delete',{
  method:'POST',headers:{'Content-Type':'application/json','X-Archive-Action':header},
  body:JSON.stringify({chat_id,incarnation:stmtGetChat.get(chat_id).incarnation,ids,confirm:chat_id,...extra})});
const revokeMessage=(chat_id,id)=>fetch(url+'/api/message-action',{
  method:'POST',headers:{'Content-Type':'application/json','X-Archive-Action':'message'},
  body:JSON.stringify({chat_id,id,action:'revoke'})});
const deleteRequests=[];
activeSocket.sendMessage=async(jid,payload)=>{
  deleteRequests.push({jid,payload});
  if(payload.delete.id==='uncertain-delete')throw Error('Unconfirmed');
  return {key:payload.delete};
};
waConnectionStatus.state='open';
const addText=(chat,id,from_me=1,time=now,body=id)=>{
  const c=stmtGetChat.get(chat);
  const key={remoteJid:chat,fromMe:!!from_me,id};
  archiveInsert({msg_id:id,chat_id:chat,year_month:getISTDateParts(time).yearMonth,sender_jid:from_me?account:jid,
    sender_name:'Fixture',from_me,timestamp:time,msg_type:'conversation',text_content:body,media_category:null,
    media_status:null,reply_to_id:null,reply_to_preview:null,media_rel_path:null,file_name:null,mime_type:null,
    raw_message:JSON.stringify({conversation:body})},c.display_name,key);
};
addText(group,'group-remove');
addText(group,'incoming-remove',0);
addText(group,'old-remove',1,now-216010);
addText(group,'uncertain-delete');
addText(group,'group-revoke');
addText(jid,'group-remove');
const owner=stmtGetChat.get(group);
assert.equal((await eraseSelection(group,['group-remove'],{},'message')).status,403);
for(const [change,status] of [[{ids:[]},400],[{ids:Array.from({length:51},(_,i)=>String(i))},400],
    [{ids:['group-remove','group-remove']},400],[{everyone:1},400],[{everyone:true},400],[{everyone:'false'},400],
    [{confirm:jid},400],[{incarnation:'stale'},409],[{ids:['group-remove','missing']},409]]){
  assert.equal((await eraseSelection(group,['group-remove'],change)).status,status);
}
assert.deepEqual(deleteRequests,[]);
assert(!row('group-remove',group).revoked_at);
const removed=await eraseSelection(group,['group-remove']);
assert.equal(removed.status,200);
assert.equal((await removed.json()).submitted,0);
assert.equal((await eraseSelection(group,['group-remove'])).status,409);
assert(!row('group-remove',group));
assert(row('group-remove',jid));
assert.equal(stmtGetChat.get(group).incarnation,owner.incarnation);
assert.deepEqual(deleteRequests,[]);
console.log('PASS permanent deletion of an eligible group message is archive-only; stale combined requests fail safely');

assert.equal((await revokeMessage(group,'incoming-remove')).status,403);
assert.equal((await revokeMessage(group,'old-remove')).status,409);
assert.equal((await revokeMessage(group,'group-remove')).status,404);
assert.deepEqual(deleteRequests,[]);
assert.equal((await revokeMessage(group,'group-revoke')).status,200);
assert.deepEqual(deleteRequests,[{jid:group,payload:{delete:{remoteJid:group,id:'group-revoke',fromMe:true}}}]);
assert(row('group-revoke',group).revoked_at);
assert.equal(row('group-revoke',group).text_content,'group-revoke');
assert.equal((await revokeMessage(group,'group-revoke')).status,409);
assert.equal(deleteRequests.length,1);
assert.equal((await revokeMessage(group,'uncertain-delete')).status,502);
assert(!row('uncertain-delete',group).revoked_at);
assert.equal(deleteRequests.length,2);
assert.equal((await eraseSelection(group,['incoming-remove','old-remove'],{everyone:false})).status,200);
assert.equal(deleteRequests.length,2);
console.log('PASS separate group revoke keeps the archived message, checks eligibility and handles WhatsApp failure');

const noteOwner=stmtGetChat.get(account),beforeCount=noteOwner.msg_count;
const replyFile=await fetch(url+'/api/transcript?'+new URLSearchParams({chat_id:account,year_month:row('offline',account).year_month}));
assert((await replyFile.text()).includes('#read new offline'));
const selected=['offline','own-commit'];
// This fixture also exercises repeated sender and file renames. Inspect the
// selected postings themselves, independent of old terms on unrelated rows.
db.exec('CREATE VIRTUAL TABLE temp.message_terms USING fts5vocab(main,message_substrings,instance)');
const postings=db.prepare('SELECT count(*) FROM message_terms WHERE doc=?').pluck();
const selectedKeys=selected.map(id=>db.prepare('SELECT rowid FROM messages WHERE chat_id=? AND msg_id=?').pluck().get(account,id));
assert(selectedKeys.every(key=>postings.get(key)>0));
waConnectionStatus.state='connecting';
assert.equal((await revokeMessage(account,'offline')).status,503);
const localDelete=await eraseSelection(account,selected);
assert.equal(localDelete.status,200);
assert.equal((await localDelete.json()).submitted,0);
assert(selectedKeys.every(key=>postings.get(key)===0));
assert.equal(stmtGetChat.get(account).msg_count,beforeCount-2);
assert.equal(stmtGetChat.get(account).incarnation,noteOwner.incarnation);
assert.equal(erasure.folder(account,noteOwner.folder_rel_path),noteOwner.folder_rel_path);
assert(!erasure.replay(account,'other-history',now-1000,true));
for(const id of selected){
  assert(erasure.replay(account,id,now,true));
  await processIncomingMessage(activeSocket,notesEvent(id,'#read new offline'),true);
  changes.event({remoteJid:account,id},'edit',now+10,{conversation:'edited'});
  live.record({remoteJid:account,id,fromMe:true},4);
  assert(!row(id,account));
  for(const table of ['pending_mutations','wa_delivery'])
    assert(!db.prepare(`SELECT 1 FROM ${table} WHERE chat=? AND id=?`).get(account,id));
  assert(!db.prepare('SELECT 1 FROM messages_fts WHERE chat_id=? AND msg_id=?').get(account,id));
}
for(const id of repeated)assert.equal((await detailOf(id)).source,null);
const transcriptAfter=await fetch(url+'/api/transcript?'+new URLSearchParams({chat_id:account,year_month:getISTDateParts(now).yearMonth}));
assert.equal(transcriptAfter.status,200);
assert(!(await transcriptAfter.text()).includes('#read new offline'));
assert.equal(deleteRequests.length,2);
assert.deepEqual(privateCalls,[]);
console.log('PASS archive-only batch while disconnected, replay, history, references, transcript, receipts and search removal');
const dual=await eraseSelection(jid,['hd']);
assert.equal(dual.status,200);
assert.deepEqual((await dual.json()).ids,['base-a','hd']);
assert(!row('base-a')&&!row('hd')&&row('base-b'));
assert.equal(deleteRequests.length,2);
waConnectionStatus.state='open';
addText(jid,'another-direct');
const directIds=['group-remove','another-direct'];
assert.equal((await eraseSelection(jid,directIds,{everyone:true})).status,400);
assert(directIds.every(id=>!row(id).revoked_at));
const directRemoval=await eraseSelection(jid,directIds);
assert.equal(directRemoval.status,200);
assert.equal((await directRemoval.json()).submitted,0);
assert(directIds.every(id=>!row(id)));
assert.equal(deleteRequests.length,2);
assert.equal((await readNote(jid)).body,privateMarker+'\nविचार');
await idle();
console.log('PASS paired video and eligible direct batch delete only from archive, preserving private notes');
addText(jid,'direct-revoke');
assert.equal((await revokeMessage(jid,'direct-revoke')).status,200);
assert.deepEqual(deleteRequests.slice(2),[{jid,payload:{delete:{remoteJid:jid,id:'direct-revoke',fromMe:true}}}]);
assert(row('direct-revoke').revoked_at);
assert.equal(row('direct-revoke').text_content,'direct-revoke');
assert(!erasure.replay(jid,'direct-revoke'));
console.log('PASS separate direct revoke requests WhatsApp removal exactly once and retains the archived text');
addText(jid,'no-confirmation');
let releaseDelete,startedDelete;
const inFlight=new Promise(resolve=>{startedDelete=resolve;});
activeSocket.sendMessage=async()=>{
  startedDelete();
  await new Promise(resolve=>{releaseDelete=resolve;});
  // Simulate a socket that resolves without a message key.
};
const unconfirmed=revokeMessage(jid,'no-confirmation');
await inFlight;
try{
  assert.equal((await eraseSelection(jid,['no-confirmation'])).status,409);
  assert.equal((await revokeMessage(jid,'no-confirmation')).status,409);
}finally{releaseDelete();}
const uncertainResponse=await unconfirmed;
assert.equal(uncertainResponse.status,502);
assert.match((await uncertainResponse.json()).error,/did not confirm/);
assert(!row('no-confirmation').revoked_at);
assert(!erasure.replay(jid,'no-confirmation'));
console.log('PASS concurrent delete and revoke blocked, missing WhatsApp acknowledgement keeps the original');
// A transcript read can rewrite the local month while an earlier copy is
// being verified. Drain the retained upload and check the actual remote bytes.
await idle();
await triggerTranscriptCopy(activeSocket);
await idle();
assert(health('transcripts').ok);
const notePath=path.join(noteOwner.folder_rel_path,'Transcripts',
  `WhatsApp Chat - ${sanitizePathSegment(noteOwner.display_name,50)}-${getISTDateParts(now).yearMonth}.md`);
const uploadedMonth=fs.readFileSync(path.join(RCLONE_REMOTE,notePath),'utf8');
assert.equal(uploadedMonth,fs.readFileSync(path.join(TRANSCRIPTS_DIR,notePath),'utf8'));
assert(!uploadedMonth.includes('#read new offline'));
assert(![...changedTranscriptFiles].includes(notePath));
console.log('PASS rebuilt mixed transcript on local rclone excludes deleted messages');
// Link only the chosen missed message. Preserve original captions, manual
// entries and previous decisions, then exercise real delivery and replay.
const freshKey=()=>crypto.randomBytes(16).toString('hex');
const noteRequest=(body,key=freshKey())=>fetch(url+'/api/spaces',{method:'POST',headers:{
  'Content-Type':'application/json','X-Archive-Action':'spaces','X-Archive-Operation':key},body:JSON.stringify(body)});
const notesPage=async()=>await (await fetch(url+'/api/messages?'+new URLSearchParams({chat_id:account,limit:100}))).json();
const tagNote=id=>notesEvent(id,{imageMessage:{...incoming('x').message.imageMessage,caption:'#Unassigned my photo'}});
await arrive(tagNote('unmatched1'));
await arrive(tagNote('unmatched2'));
await idle();
assert.equal((await notesPage()).find(m=>m.msg_id==='unmatched2').unassigned_tag,'#unassigned');
const tagTarget=await privatePost({action:'create-space',name:'Tag target'});
const bodyLink={action:'link-hashtag',chat_id:account,incarnation:noteOwner.incarnation,
  msg_id:'unmatched2',space_id:tagTarget,hashtag:'#unassigned'};
for (const change of [{incarnation:'stale'},{hashtag:'#wrong'},{space_id:reading},{chat_id:jid},{msg_id:'inbound'}])
  assert.equal((await noteRequest({...bodyLink,...change})).status,409);
const linkToken=freshKey(),linkedNote=await (await noteRequest(bodyLink,linkToken)).json();
assert.equal((await (await noteRequest(bodyLink,linkToken)).json()).id,linkedNote.id);
assert.equal((await noteRequest(bodyLink)).status,409);
assert.equal((await detailOf(linkedNote.id)).source.text,'my photo');
assert.equal(row('unmatched2',account).text_content,'#Unassigned my photo');
assert.equal(routed('unmatched1').length,0);
assert(!(await notesPage()).find(m=>m.msg_id==='unmatched1').unassigned_tag);
await arrive(tagNote('unmatched2'));
await arrive(tagNote('next-photo'));
assert.equal(routed('unmatched2').length,1);
assert.equal(routed('next-photo')[0].space_id,tagTarget);
const preset=await privatePost({action:'create-space',name:'Preset',hashtag:'ScAn'});
assert.equal((await noteRequest({action:'create-space',name:'Same',hashtag:'#SCAN'})).status,409);
await arrive(notesEvent('preconfigured','#scan some text'));
assert.equal(routed('preconfigured')[0].space_id,preset);
const manualTarget=await privatePost({action:'create-space',name:'Manual target'});
await arrive(notesEvent('already','#choose keep'));
const savedNote=await privatePost({action:'save-message',chat_id:account,incarnation:noteOwner.incarnation,
  space_id:manualTarget,msg_id:'already',note:'Private annotation'});
assert.equal((await privatePost({...bodyLink,msg_id:'already',space_id:manualTarget,hashtag:'#choose'})),savedNote);
assert.equal(db.prepare('SELECT count(*) FROM space_entries WHERE space_id=?').pluck().get(manualTarget),1);
assert.equal((await detailOf(savedNote)).text,'Private annotation');
const extraTag=await privatePost({action:'create-space',name:'Second tag'});
await arrive(notesEvent('two-tags','#scan #newtag keep both private'));
const added=await privatePost({...bodyLink,msg_id:'two-tags',space_id:extraTag,hashtag:'#newtag'});
assert.equal((await detailOf(added)).source.text,'keep both private');
assert.equal(routed('two-tags').length,2);
assert.deepEqual(privateCalls,[]);
console.log('PASS link a missed hashtag once, skip unrelated history, preserve manual saves and route future Notes captions');

const sentFromSpaces=[];
activeSocket.sendMessage=async(dest,payload,opts)=>{
  const media=payload.image || payload.document;
  const bytes=media && fs.readFileSync(media.url);
  sentFromSpaces.push({dest,payload,bytes});
  return {key:{fromMe:true,id:opts.messageId,remoteJid:dest},messageTimestamp:now,
    message:media?{imageMessage:{caption:payload.caption,contextInfo:payload.contextInfo}}:
      dest===account?{conversation:payload.text}:
      {extendedTextMessage:{text:payload.text,contextInfo:payload.contextInfo}}};
};
const forwardBody=async(space_id,ids,destination=group)=>({space_id,ids,destination,key:freshKey(),
  incarnation:stmtGetChat.get(destination).incarnation,revisions:await Promise.all(ids.map(async id=>(await detailOf(id)).forwardKey))});
const postForward=(data,action='forward-space',route='forward-space')=>fetch(url+'/api/'+route,{method:'POST',
  headers:{'Content-Type':'application/json','X-Archive-Action':action},body:JSON.stringify(data)});
const complete=async data=>{
  const res=await postForward(data);
  assert.equal(res.status,202,await res.text());
  for(let i=0;i<300;i++){
    const check=await (await fetch(url+'/api/forward-batch/'+data.key)).json();
    if(check.state!=='sending')return check;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.fail('Forward job did not finish');
};
const recipients=await (await fetch(url+'/api/forward-targets?scope=chats')).json();
assert(recipients.some(r=>r.id===group && r.is_group && r.incarnation===owner.incarnation));
assert(recipients.some(r=>r.id===jid && !r.is_group && r.incarnation));
assert(recipients.every(r=>!r.newNumber && stmtGetChat.get(r.id)));
const job=await forwardBody('inbox',[privateList,privateEntry]);
waConnectionStatus.state='connecting';
assert.equal((await postForward(job)).status,503);
waConnectionStatus.state='open';
assert.equal((await postForward(job,'forward')).status,403);
assert.equal((await postForward(job,'forward-space','forward-batch')).status,403);
for(const [change,status] of [[{incarnation:'stale'},409],[{destination:'inbox'},409],[{space_id:reading},409],
  [{revisions:['bad']},400],[{ids:[privateList,privateList]},400],[{text:'do not send'},400],
  [{ids:Array(51).fill(privateList)},400],[{revisions:[job.revisions[1],job.revisions[0]]},409]]){
  assert.equal((await postForward({...job,...change})).status,status);
}
const staleJob=await forwardBody(preset,[routed('preconfigured')[0].id]);
await arrive(notesEvent('preconfigured',{protocolMessage:{key:notesEvent('preconfigured','').key,
  editedMessage:{conversation:'#scan different'},timestampMs:(now+2)*1000}}));
assert.equal((await postForward(staleJob)).status,409);
assert.equal(sentFromSpaces.length,0);
const done=await complete(job);
assert.equal(done.state,'complete',done.error);
assert.equal((await (await postForward(job)).json()).done,2);
assert.deepEqual(sentFromSpaces.map(x=>x.payload.text),['Edited fixture','☐ Two']);
assert(sentFromSpaces.every(x=>x.dest===group&&x.payload.contextInfo.isForwarded));
const mediaJob=await forwardBody('inbox',[retained],jid);
const sentCopy=await complete(mediaJob);
assert.equal(sentCopy.state,'complete',sentCopy.error);
assert(sentFromSpaces.at(-1).bytes.equals(png));
assert.equal(sentFromSpaces.at(-1).dest,jid);
assert(!JSON.stringify(sentFromSpaces).includes('Private annotation'));
const sentReference=await complete(await forwardBody(tagTarget,[linkedNote.id],jid));
assert.equal(sentReference.state,'complete',sentReference.error);
assert.equal(sentFromSpaces.at(-1).payload.caption,'my photo');
assert(sentFromSpaces.at(-1).bytes.equals(png));
assert.equal((await detailOf(linkedNote.id)).source.text,'my photo');
const noLoop=await privatePost({action:'create-entry',space_id:tagTarget,text:'#scan forwarded'});
const beforeRoutes=db.prepare('SELECT count(*) FROM space_entries WHERE space_id=?').pluck().get(preset);
assert.equal((await complete(await forwardBody(tagTarget,[noLoop],account))).state,'complete');
assert.equal(db.prepare('SELECT count(*) FROM space_entries WHERE space_id=?').pluck().get(preset),beforeRoutes);
assert.deepEqual(privateCalls,[]);
console.log('PASS explicit Space forwards to chat and group: order, stale selection, replay, annotations, hidden tags, checklist and independent media');

// Forward a file uploaded directly to the Space, including its edited caption.
const uploadNote=await fetch(url+'/api/spaces/upload',{method:'POST',body:png,headers:{
  'Content-Type':'application/octet-stream','X-Archive-Action':'spaces','X-Archive-Operation':freshKey(),
  'X-Space-File':encodeURIComponent(JSON.stringify({space_id:tagTarget,name:'photo.png',mime:'image/png',caption:'Old'}))}});
assert.equal(uploadNote.status,200);
const uploadEntry=(await uploadNote.json()).id;
const oldCaption=await forwardBody(tagTarget,[uploadEntry]);
await privatePost({action:'update-entry',entry_id:uploadEntry,version:1,text:'New caption'});
assert.equal((await postForward(oldCaption)).status,409);
assert.equal((await complete(await forwardBody(tagTarget,[uploadEntry]))).state,'complete');
assert.equal(sentFromSpaces.at(-1).payload.caption,'New caption');
assert(sentFromSpaces.at(-1).bytes.equals(png));

// A corrupt second attachment must stop the job before the following note.
await idle();
const secondPhoto=routed('next-photo')[0].id;
const corruptPath=path.join(MEDIA_OUTBOX_DIR,row('next-photo',account).media_rel_path);
const goodBytes=fs.readFileSync(corruptPath);
const partialJob=await forwardBody(tagTarget,[noLoop,secondPhoto,linkedNote.id],jid);
const sentBefore=sentFromSpaces.length;
fs.writeFileSync(corruptPath,Buffer.alloc(goodBytes.length));
try {
  const stopped=await complete(partialJob);
  assert.equal(stopped.state,'stopped');
  assert.match(stopped.error,/incomplete or changed/);
  assert.deepEqual(stopped.sent,[linkedNote.id]);
  assert.equal((await (await postForward(partialJob)).json()).done,1);
  assert.equal(sentFromSpaces.length,sentBefore+1);
  assert(!fs.readdirSync(MEDIA_TMP_DIR).some(name=>name.startsWith('forward_')));
} finally {fs.writeFileSync(corruptPath,goodBytes);}
console.log('PASS Space uploads, edited captions, corrupt media, partial progress and no duplicate send on retry');

// Real Baileys album wrappers, without any real phone, files or socket.
const pagesSpace=await privatePost({action:'create-space',name:'Pages',hashtag:'#pages'});
const pageIds=Array.from({length:6},(_,i)=>'paper-'+i);
function paper(id,i,{hd=false,album='album-one',parent=pageIds[i],caption='',forward=false,
    peer=account,time=now-400,role=hd?4:3}={}) {
  const imageMessage={...incoming('sample').message.imageMessage,width:hd?1440:960,height:hd?1920:1280,
    jpegThumbnail:Buffer.alloc(96,i+1),caption,contextInfo:{pairedMediaType:role,isForwarded:forward}};
  const key=hd?parent:album;
  const messageContextInfo=key && {messageAssociation:{associationType:hd?10:1,
    messageIndex:i,parentMessageKey:{id:key,fromMe:true,remoteJid:peer}}};
  const envelope=proto.Message.fromObject({associatedChildMessage:{message:{imageMessage}},messageContextInfo});
  return {...notesEvent(id,envelope),messageTimestamp:time};
}
const sdPages=pageIds.map((id,i)=>paper(id,i,{caption:i?'':'#Pages #Read Test pages',time:now-400+Math.floor(i/2)}));
const hdPages=pageIds.map((id,i)=>paper('hq-'+id,i,{hd:true,caption:i?'':'#Pages #Read Test pages',time:now-397+Math.floor(i/2)}));
const deltaNotes=async ids=>(await (await fetch(url+'/api/message-delta',{method:'POST',
  headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:account,ids})})).json());
await arrive(hdPages[0]);
assert.equal(routed('hq-paper-0').length,0);
for(const i of [3,1,4])await arrive(sdPages[i]);
assert.equal(routed('paper-1').length,0);
await arrive(paper('other-send',0,{album:'unrelated',role:0}));
await arrive(paper('forwarded-page',0,{forward:true,role:0}));
await arrive(paper('history-page',0,{role:0}),{frame:false,type:'append'});
await arrive(paper('wrong-parent',0,{peer:jid,role:0}));
await arrive(sdPages[0]);
for(const i of [2,5])await arrive(sdPages[i],{type:'append'});
for(const i of [5,3,1,2,4])await arrive(hdPages[i]);
await idle();
for (const id of ['other-send','forwarded-page','history-page','wrong-parent'])assert.deepEqual(routed(id),[]);
for(const [i,id] of pageIds.entries()){
  const refs=routed(id);
  assert.deepEqual(new Set(refs.map(e=>e.space_id)),new Set([pagesSpace,reading]));
  assert.equal(refs.length,2);
  assert.equal(routed('hq-'+id).length,0);
  assert.equal((await detailOf(refs[0].id)).source.text,i?'':'Test pages');
  assert.equal(spaceSource.file(refs[0].id).row.msg_id,'hq-'+id);
  assert.equal(row(id,account).text_content,i?'':'#Pages #Read Test pages');
}
for(const m of [...sdPages,...hdPages])await arrive(m);
const paperRows=await deltaNotes([...pageIds,...pageIds.map(id=>'hq-'+id)]);
assert.equal(paperRows.length,12);
for(const m of paperRows){
  const base=m.msg_id.replace(/^hq-/,'');
  assert.deepEqual(m.photo_pair,{parent:base,hd:'hq-'+base,ready:true});
  assert.deepEqual(m.album_tags,m.msg_id===base && base!=='paper-0'?['#pages','#read']:undefined);
  assert(!m.raw_message&&!m.note_album&&!m.photo_review);
}
assert.equal(db.prepare('SELECT count(*) FROM space_entries WHERE space_id=?').pluck().get(pagesSpace),6);
const lostPage=routed('paper-2').find(e=>e.space_id===pagesSpace);
await privatePost({action:'delete-entry',entry_id:lostPage.id,version:1,confirm:lostPage.id});
await arrive(sdPages[2]);
await arrive(hdPages[2]);
assert.equal(routed('paper-2').length,1);
console.log('PASS six-photo album, delayed caption, out-of-order HD, original bytes, two tags, separate sends, history, forward, alias and replay');

await arrive(paper('miss-lead',0,{album:'missed',caption:'#albumlink keep',role:0}));
await arrive(paper('miss-part',1,{album:'missed',role:0}));
const linkedSpace=await privatePost({action:'create-space',name:'Link album'});
await privatePost({...bodyLink,msg_id:'miss-lead',hashtag:'#albumlink',space_id:linkedSpace});
await arrive(paper('miss-late',2,{album:'missed',role:0}));
for (const id of ['miss-lead','miss-part','miss-late']) assert.deepEqual(routed(id).map(e=>e.space_id),[linkedSpace]);
await setting(linkedSpace,{hashtag:''});
await privatePost({action:'create-space',name:'Changed tag',hashtag:'#albumlink'});
await arrive(paper('different-owner',3,{album:'missed',role:0}));
assert.deepEqual(routed('different-owner'),[]);
const uploadBatch=async(album,caption='')=>{
  const target={archive:await getScope(),chat_id:account,incarnation:noteOwner.incarnation,file_name:'item.png',caption};
  return fetch(url+'/api/send-media?'+new URLSearchParams(target),{method:'POST',body:png,headers:{
    'Content-Type':'application/octet-stream','X-Archive-Operation':freshKey(),'X-Archive-Album':album,'X-File-Mime':'image/png'}});
};
const composerAlbum=freshKey();
assert.equal((await uploadBatch('invalid')).status,400);
for(const caption of ['#pages caption','']){
  const result=await uploadBatch(composerAlbum,caption);
  assert.equal(result.status,200);
  assert.equal(routed((await result.json()).msg_id)[0].space_id,pagesSpace);
  assert.equal(sentFromSpaces.at(-1).payload.caption,caption || undefined);
}
assert.deepEqual(routed((await (await uploadBatch(freshKey())).json()).msg_id),[]);
console.log('PASS explicit album linking, later tag reassignment and composer sends share one local batch without copying WhatsApp captions');

// Simulate an older archive that retained both automatic references but
// lost the media associations. No old entries change on read or replay.
const oldPages=pageIds.map((_,i)=>'legacy-page-'+i);
for (const hd of [false,true])for(const i of hd?[3,1,0,5,4,2]:[0,1,2,3,4,5]){
  await arrive(paper((hd?'hd-':'')+oldPages[i],i,{hd,album:null,parent:null,
    caption:i?'':'#pages First',time:now-120+(hd?3:0)+Math.floor(i/2)}));
}
await idle();
const extraId=crypto.randomUUID();
db.prepare(`INSERT INTO space_entries(id,space_id,kind,text,created_at) VALUES(?,?,'reference','',?)`).run(extraId,pagesSpace,Date.now());
db.prepare('INSERT INTO space_sources(entry_id,chat,instance,message,hidden_tags) VALUES(?,?,?,?,?)')
  .run(extraId,account,noteOwner.incarnation,'hd-'+oldPages[0],'["#pages"]');
const manualExtra=await privatePost({action:'save-message',chat_id:account,incarnation:noteOwner.incarnation,
  space_id:pagesSpace,msg_id:'hd-'+oldPages[0],note:'Keep me'});
const previewOld=async()=>(await deltaNotes([oldPages[0]]))[0].photo_review;
const oldPlan=await previewOld();
assert.deepEqual(oldPlan.ids,oldPages);
assert.equal(oldPlan.duplicate,true);
const applyPlan={action:'apply-photo-tag',chat_id:account,incarnation:noteOwner.incarnation,
  msg_id:oldPages[0],confirm:oldPlan.confirm};
assert.equal((await noteRequest({...applyPlan,confirm:'0'.repeat(64)})).status,409);
assert.equal((await noteRequest({...applyPlan,incarnation:'stale'})).status,409);
db.prepare('UPDATE space_entries SET pinned=1 WHERE id=?').run(extraId);
assert.equal(await previewOld(),undefined);
assert.equal((await noteRequest(applyPlan)).status,409);
db.prepare('UPDATE space_entries SET pinned=0 WHERE id=?').run(extraId);
assert.equal(routed('hd-'+oldPages[0]).length,1);
assert.equal(routed(oldPages[1]).length,0);
const planKey=freshKey();
assert.equal((await noteRequest(applyPlan,planKey)).status,200);
assert.equal((await noteRequest(applyPlan,planKey)).status,200);
assert.equal((await noteRequest(applyPlan)).status,409);
assert.equal(await previewOld(),undefined);
assert.deepEqual((await deltaNotes([oldPages[1]]))[0].album_tags,['#pages']);
for(const id of oldPages){
  assert.equal(routed(id).length,1);
  assert.equal(routed('hd-'+id).length,0);
  assert(row(id,account)&&row('hd-'+id,account));
}
assert.equal((await detailOf(manualExtra)).text,'Keep me');
assert.equal(db.pragma('integrity_check',{simple:true}),'ok');
assert.deepEqual(db.pragma('foreign_key_check'),[]);
console.log('PASS older six-pair review needs confirmation, refuses changes, preserves manual entries, archived files and retry safety');
const photoParams=new URLSearchParams({chat_id:account,category:'Photos',limit:100});
for (const route of ['search','recent-media','messages']){
  const rows=await (await fetch(url+'/api/'+route+'?'+photoParams)).json();
  const pairRows=rows.filter(m=>m.msg_id?.includes('legacy-page-'));
  assert.equal(pairRows.length,12);
  assert.equal(new Set(pairRows.map(m=>m.photo_pair.parent)).size,6);
}
const pinPhoto=async(pinned)=>fetch(url+'/api/message-pin',{method:'POST',
  headers:{'Content-Type':'application/json','X-Archive-Action':'message-pin'},
  body:JSON.stringify({chat_id:account,incarnation:noteOwner.incarnation,msg_id:'paper-5',pinned})});
assert.equal((await pinPhoto(true)).status,200);
for (const mid of ['paper-5','hq-paper-5'])
  assert.equal(db.prepare('SELECT message_pinned FROM messages WHERE msg_id=?').pluck().get(mid),1);
assert.equal((await pinPhoto(false)).status,200);
assert.equal((await eraseSelection(account,['paper-5'])).status,409);
assert.equal((await eraseSelection(account,['paper-5'],{photo_pairs:[['paper-5','hq-paper-4']]})).status,409);
assert(row('paper-5',account) && row('hq-paper-5',account));
assert.equal((await eraseSelection(account,['paper-5'],{photo_pairs:[['paper-5','hq-paper-5']]})).status,200);
assert(!row('paper-5',account) && !row('hq-paper-5',account));
assert(row('paper-4',account) && row('hq-paper-4',account));
console.log('PASS matching pairs in timeline, Vault, search and pins; archive-only removal requires both confirmed photo IDs');
activeSocket.end();
process.exit(0);
'''
    (root/'server.js').write_text(code)
    env={**os.environ,'WA_SKIP_SOCKET':'1','DATA_DIR':t+'/data','RCLONE_CONFIG':'/dev/null','RCLONE_REMOTE':t+'/drive','RCLONE_SERVE_URL':'http://127.0.0.1:1','PORT':'0'}
    subprocess.run(['node','--max-old-space-size=256','server.js'],cwd=root,env=env,check=True,timeout=180)
