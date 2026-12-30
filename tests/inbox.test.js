import test from 'node:test';import assert from 'node:assert/strict';import DB from 'better-sqlite3';
import {createInbox} from '../inbox.js';import {eraseRecords,safeFolder} from '../erase-store.js';
import {createLiveChat} from '../live-chat.js';
import {createErasure} from '../erasure.js';
import {installSearchIndex} from '../archive-search.js';
import {installStorage,driveInventory} from '../archive-storage.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function eraseFixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'erase-test-'));
  const file=path.join(dir,'fixture.sqlite');
  let db=new DB(file),worker,halt=false;
  t.after(()=>{halt=true;if(db.open)db.close();fs.rmSync(dir,{recursive:true,force:true});});
  db.exec(`CREATE TABLE chats(chat_id TEXT PRIMARY KEY,is_group DEFAULT 0,display_name,folder_rel_path,phone_number,
    drive_folder_id,last_message_ts DEFAULT 0,last_message_preview,pinned_at DEFAULT 0);
    CREATE TABLE contacts(id PRIMARY KEY,pn_jid,lid_jid);
    CREATE TABLE messages(chat_id TEXT,msg_id TEXT,from_me INTEGER DEFAULT 0,timestamp INTEGER,
      media_status,media_category,year_month DEFAULT '2026-01',file_name,sender_name,sender_jid,
      drive_file_id,media_rel_path,text_content,raw_message,wa_key,msg_type,message_pinned,reply_to_id,
      reply_to_preview,edited_at,revoked_at,revoke_label,PRIMARY KEY(chat_id,msg_id));
    CREATE VIRTUAL TABLE messages_fts USING fts5(chat_id UNINDEXED,msg_id UNINDEXED,text_content);
    CREATE TABLE wa_delivery(chat,id,phase,wire,viewed DEFAULT 0,ui_seen DEFAULT 0,PRIMARY KEY(chat,id));
    CREATE TABLE pending_mutations(chat,id,kind);
    CREATE TABLE archive_rename_jobs(jid PRIMARY KEY,old_folder);
    INSERT INTO contacts VALUES('a@pn','a@pn','b@lid');
    INSERT INTO chats(chat_id,display_name,folder_rel_path,drive_folder_id) VALUES
       ('a@pn','Name','Chats/Name','folder'),('other','Other','Chats/Other','two');`);
  const inbox=createInbox(db,()=>{},()=>false);
  installStorage(db);installSearchIndex(db);
  const inc=inbox.one('a@pn').incarnation;
  db.exec(`INSERT INTO messages(chat_id,msg_id,media_status,media_category,media_rel_path,drive_file_id,text_content)
    VALUES('a@pn','old','saved','Photos','Chats/Name/Media/one','image','previous'),
      ('other','different','saved','Photos','Chats/Other/Media/two','keep','other');
    INSERT INTO messages_fts(chat_id,msg_id,text_content) SELECT chat_id,msg_id,text_content FROM messages;`);
  const roots=[path.join(dir,'text'),path.join(dir,'files')];
  const local=path.join(roots[1],'Chats/Name/Media/one');
  fs.mkdirSync(path.dirname(local),{recursive:true});fs.writeFileSync(local,'fixture');
  const state={scans:0,writes:[],events:[],index:0,fault:null,removed:false,local};
  const folder={Path:'Name',IsDir:true,ID:'folder'};
  const media={Path:'Media/one',ID:'image',IsDir:false,Hashes:{md5:'4cf9d4f0069fc18fb3fcc0a50dceb852'}};
  function tree(){
    if(state.empty)return [];
    if(state.fault==='shortcut')return [{...media,OrigID:'shortcut-id'}];
    if(state.fault==='duplicate')return [media,media];
    if(state.fault==='different')return [{...media,ID:'wrong'}];
    if(state.fault==='unknown')return [media,{Path:'Private.txt',ID:'personal'}];
    return [media];
  }
  function parent(){
    if(state.removed)return [];
    if(state.fault==='replaced')return [{...folder,ID:'replacement'}];
    if(state.fault==='duplicate-root')return [folder,{...folder,ID:'duplicate'}];
    if(state.fault==='renamed')return [{...folder,Path:'Moved'}];
    if(state.fault==='missing')return [];
    return [folder];
  }
  function open(){
    worker=createErasure({db,dir,roots,remote:'fake:Archive',segment:s=>s,serial:fn=>fn(),stopping:()=>halt,
      inventory:async()=>{
        state.scans++;
        if(state.fault==='offline')throw Error('private diagnostic');
        const view=driveInventory([...parent().map(f=>({...f,Path:'Chats/'+f.Path})),...tree().map(f=>({...f,Path:'Chats/Name/'+f.Path})),
          ...(state.fault==='moved-media'?[{Path:'Groups/Other/Media/one',ID:'image'}]:[])]);
        return {view,parents:[{Path:'Chats',ID:'chats',IsDir:true,OrigID:state.fault==='parent'?'shortcut':'chats'}]};
      },
      exec:async(cmd,args)=>{
        const [op,target]=args;
        if(args.includes('--stat')){
          assert.equal(target,'fake:Media/one');
          assert.equal(args[args.indexOf('--drive-root-folder-id')+1],'folder');
          return {stdout:JSON.stringify(tree()[0])};
        }
        if(op==='lsjson')return {stdout:JSON.stringify(target==='fake:Archive/Chats'?parent():tree())};
        state.writes.push(op);
        if(op==='delete'){
          assert.equal(target,'fake:');assert.equal(args[args.indexOf('--drive-root-folder-id')+1],'folder');
          assert.equal(fs.readFileSync(args[args.indexOf('--files-from-raw')+1],'utf8'),'Media/one\n');
          assert(args.includes('--drive-skip-shortcuts'));assert(args.includes('--drive-use-trash=false'));
          state.empty=true;
        }else if(op==='deletefile'){
          assert.equal(target,'fake:Media/one');
          assert.equal(args[args.indexOf('--drive-root-folder-id')+1],'folder');
          assert(args.includes('--drive-use-trash=false')&&args.includes('--drive-skip-shortcuts'));
          state.empty=true;
        }else if(op==='rmdir'){assert.equal(target,'fake:Archive/Chats/Name');assert(state.empty);state.removed=true;}
        else assert.fail('Unexpected write');
      },busy:()=>false,send:e=>state.events.push(e),forget:()=>{},onRelease:()=>{},
      index:async()=>{state.index++;if(state.fault==='index')throw Error('timeout');}
    });
  }
  open();
  return {state,roots,get db(){return db;},get worker(){return worker;},inbox,inc,
    remove:()=>worker.remove('a@pn','Name',inc),
    restart(){db.close();db=new DB(file);open();}};
}
async function until(fn){
  for(let n=0;n<500;n++){if(fn())return;await new Promise(r=>setTimeout(r,10));}
  assert.fail('Fixture timeout');
}
test('durable deletion: crash after commit, offline Drive, manual retry and no replay into new chat',async t=>{
  const f=eraseFixture(t),{state}=f;
  state.fault='offline';
  const result=f.remove();
  assert(result.pending);assert.equal(state.scans,0);
  assert.equal(f.inbox.stats().totalMessages,1);assert.equal(f.inbox.stats().savedMedia,1);
  assert(f.worker.replay('b@lid','old'));
  assert(state.events.some(e=>e.type==='chat_deleted'&&e.incarnation===f.inc));
  f.restart();
  assert(f.worker.reserved('chats/NAME'));assert(f.worker.replay('a@pn','old'));
  f.db.exec(`INSERT INTO chats(chat_id,display_name,folder_rel_path) VALUES('a@pn','Name','Chats/New');
    INSERT INTO messages(chat_id,msg_id,text_content) VALUES('a@pn','new','fresh');
    INSERT INTO messages_fts(chat_id,msg_id,text_content) VALUES('a@pn','new','fresh')`);
  assert.throws(f.remove,/changed/);
  await until(()=>f.worker.status()[0]?.attempts===1);
  assert.equal(state.scans,1);assert.equal(state.writes.length,0);
  assert(f.worker.status()[0].next_try>Date.now());assert(fs.existsSync(state.local));
  assert(!JSON.stringify(f.worker.status()).includes('private diagnostic'));
  f.restart();state.fault=null;f.worker.retry();
  await until(()=>!f.worker.pending());
  assert.equal(state.scans,2);assert.equal(state.index,1);
  assert.deepEqual(state.writes,['delete','rmdir']);assert(!fs.existsSync(state.local));
  assert(!f.worker.reserved('Chats/Name'));
  assert.equal(f.db.prepare('SELECT totalMessages FROM inbox_totals').pluck().get(),2);
  assert.deepEqual(f.db.prepare('SELECT msg_id FROM messages_fts ORDER BY msg_id').pluck().all(),['different','new']);
  assert.deepEqual(f.db.prepare('SELECT msg_id FROM messages ORDER BY msg_id').pluck().all(),['different','new']);
  f.db.exec("INSERT INTO message_substrings(message_substrings,rank) VALUES('integrity-check',1)");
});
test('fresh ownership check on each retry holds duplicate, renamed, changed, shared and shortcut files',async t=>{
  const f=eraseFixture(t),{state,db}=f;
  let attempt=0;
  for(const fault of ['parent','duplicate-root','duplicate','shortcut','replaced','renamed','missing','different','unknown','moved-media','shared','new-owner']){
    state.fault=fault;
    if(fault==='shared')db.exec("UPDATE messages SET drive_file_id='image' WHERE chat_id='other'");
    if(fault==='new-owner')db.exec("UPDATE messages SET drive_file_id='keep' WHERE chat_id='other';UPDATE chats SET folder_rel_path='Chats/Name' WHERE chat_id='other'");
    if(!attempt)f.remove();else f.worker.retry();
    attempt++;await until(()=>f.worker.status()[0]?.attempts===attempt);
    assert.equal(state.scans,attempt);assert(fs.existsSync(state.local));assert.deepEqual(state.writes,[]);
  }
  db.exec("UPDATE chats SET folder_rel_path='Chats/Other' WHERE chat_id='other'");
  state.fault='index';f.worker.retry();
  await until(()=>f.worker.status()[0]?.attempts===attempt+1);
  assert.equal(f.worker.status()[0].stage,'index');
  state.fault=null;f.worker.retry();await until(()=>!f.worker.pending());
  assert.deepEqual(state.writes,['delete','rmdir']);assert.equal(state.index,2);
});
test('message erasure fences just selected IDs across restart and rechecks file ownership on retry',async t=>{
  const f=eraseFixture(t),{state,inc}=f;
  const chat='a@pn',erase=ids=>f.worker.removeMessages(chat,inc,ids);
  f.db.exec(`INSERT INTO messages(chat_id,msg_id,text_content,timestamp) VALUES('a@pn','keep','Keep me',12);
    INSERT INTO messages_fts(chat_id,msg_id,text_content) VALUES('a@pn','keep','Keep me');
    INSERT INTO wa_delivery(chat,id,wire) VALUES('a@pn','old','wire');
    INSERT INTO pending_mutations VALUES('a@pn','old','edit');
    INSERT INTO pending_mutations VALUES('b@lid','old','edit');
    UPDATE messages SET timestamp=13,message_pinned=1 WHERE msg_id='old'`);
  assert.throws(()=>erase(['old','missing']),/no longer/);
  assert.equal(f.inbox.one(chat).msg_count,2);
  assert.equal(f.inbox.one(chat).unread_count,1);
  assert(!f.worker.replay(chat,'old'));
  state.fault='offline';
  assert(erase(['old']).pending);
  assert.equal(f.inbox.one(chat).msg_count,1);
  assert.equal(f.inbox.one(chat).last_message_preview,'Keep me');
  assert.equal(f.inbox.one(chat).last_message_ts,12);
  assert.equal(f.inbox.one(chat).unread_count,0);
  assert.equal(f.inbox.one(chat).incarnation,inc);
  assert(!f.db.prepare('SELECT 1 FROM pending_mutations').get());
  assert.throws(f.remove,/cleanup is pending/);
  f.restart();
  for(const id of [chat,'b@lid']){
    assert(f.worker.replay(id,'old'));
    assert(!f.worker.replay(id,'older',1,true));
    assert.equal(f.worker.folder(id,'Chats/Name'),'Chats/Name');
  }
  assert(!f.worker.replay('other','old'));
  await until(()=>f.worker.status()[0]?.attempts===1);
  let attempts=1;
  for(const fault of ['duplicate','duplicate-root','shortcut','different','moved-media','replaced']){
    state.fault=fault;attempts++;f.worker.retry();
    await until(()=>f.worker.status()[0]?.attempts===attempts);
    assert.deepEqual(state.writes,[]);
    assert(fs.existsSync(state.local));
  }
  state.fault=null;f.worker.retry();
  await until(()=>!f.worker.pending());
  assert.deepEqual(state.writes,['deletefile']);
  assert(!fs.existsSync(state.local));
  assert.deepEqual(f.db.prepare('SELECT msg_id FROM messages_fts ORDER BY msg_id').pluck().all(),['different','keep']);
  f.db.exec("INSERT INTO message_substrings(message_substrings,rank) VALUES('integrity-check',1)");
});
test('shared media survives selective deletion and a failed transaction leaves no replay fence',t=>{
  const f=eraseFixture(t),{db,worker,state,inc}=f;
  db.exec(`INSERT INTO messages(chat_id,msg_id,media_status,media_category,media_rel_path,drive_file_id)
    VALUES('a@pn','keep','saved','Photos','Chats/Name/Media/one','image');
    CREATE TRIGGER fail_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT,'simulated'); END`);
  const erase=()=>worker.removeMessages('a@pn',inc,['old']);
  assert.throws(erase,/simulated/);
  assert(!worker.replay('a@pn','old'));
  assert(!db.prepare('SELECT 1 FROM erased_keys').get());
  assert(db.prepare("SELECT 1 FROM messages_fts WHERE msg_id='old'").get());
  db.exec('DROP TRIGGER fail_delete');
  assert.equal(erase().pending,false);
  assert.equal(worker.pending(),0);
  assert(fs.existsSync(state.local));
  assert.equal(f.inbox.one('a@pn').saved_media_count,1);
});
test('message cleanup protects a replaced local file and a repopulated transcript month',async t=>{
  const f=eraseFixture(t),{db,worker,state,inc}=f;
  const folder=path.join(f.roots[0],'Chats/Name/Transcripts');
  const transcript=path.join(folder,'WhatsApp Chat - Name-2026-01.md');
  fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(transcript,'Previous version');
  assert(worker.removeMessages('a@pn',inc,['old']).pending);
  fs.writeFileSync(state.local,'Different bytes');
  await until(()=>worker.status()[0]?.attempts===1);
  assert.deepEqual(state.writes,[]);
  assert.equal(fs.readFileSync(state.local,'utf8'),'Different bytes');
  // A later arrival now owns the file and the same transcript month.
  db.exec(`INSERT INTO messages(chat_id,msg_id,media_rel_path) VALUES('a@pn','later','Chats/Name/Media/one')`);
  fs.writeFileSync(transcript,'New month contents');
  worker.retry();
  await until(()=>!worker.pending());
  assert.deepEqual(state.writes,[]);
  assert.equal(fs.readFileSync(transcript,'utf8'),'New month contents');
  assert(fs.existsSync(state.local));
});
test('local ambiguity, shared files, linked moves, pending renames and interrupted commits fail closed',t=>{
  const f=eraseFixture(t),{db}=f;
  for(const sql of [
    "UPDATE chats SET folder_rel_path='Chats/name' WHERE chat_id='other'",
    "UPDATE chats SET drive_folder_id='folder' WHERE chat_id='other'",
    "UPDATE messages SET drive_file_id='image' WHERE chat_id='other'",
    "UPDATE messages SET media_rel_path='Chats/Other/Media/one' WHERE chat_id='a@pn'",
    "INSERT INTO archive_rename_jobs VALUES('b@lid','Chats/Old')",
    "INSERT INTO storage_jobs(chat,instance,kind,src,dst,info) VALUES('b@lid','x','folder','Chats/Old','Chats/New','{}')",
    "INSERT INTO contacts VALUES('conflict@pn','conflict@pn','b@lid')",
    "CREATE TRIGGER failed BEFORE DELETE ON chats BEGIN SELECT RAISE(ABORT,'simulated failure'); END"
  ]){
    db.exec('BEGIN');
    try{db.exec(sql);assert.throws(f.remove);}finally{db.exec('ROLLBACK');}
    assert.equal(f.worker.pending(),0);assert.equal(f.inbox.stats().totalMessages,2);
    assert(!f.worker.replay('a@pn','old'));assert(!f.worker.reserved('Chats/Name'));
    assert.equal(f.state.events.length,0);
  }
});

test('counts survive message moves; repeating erasure never deletes the next incarnation',()=>{
 const db=new DB(':memory:');try{db.exec(`CREATE TABLE chats(chat_id PRIMARY KEY,is_group DEFAULT 0,display_name,folder_rel_path,phone_number,drive_folder_id,last_message_ts DEFAULT 0,last_message_preview,pinned_at DEFAULT 0);
 CREATE TABLE contacts(id PRIMARY KEY,pn_jid,lid_jid); CREATE TABLE messages(chat_id,msg_id TEXT,sender_jid,from_me,timestamp,media_status,media_category,PRIMARY KEY(chat_id,msg_id)); CREATE TABLE wa_delivery(chat,id,phase,wire,viewed DEFAULT 0,ui_seen DEFAULT 0,PRIMARY KEY(chat,id));CREATE VIRTUAL TABLE messages_fts USING fts5(chat_id UNINDEXED,msg_id UNINDEXED,text_content);INSERT INTO chats(chat_id) VALUES('first'),('other')`);
 const inbox=createInbox(db,()=>{},()=>false),initial=inbox.one('first').incarnation;
 db.exec(`INSERT INTO messages VALUES('first','a','first',0,1,NULL,NULL),('first','b','first',0,2,'pending','Photos'); UPDATE messages SET media_status='saved' WHERE msg_id='b'; INSERT INTO messages_fts VALUES('first','a','invoice'); INSERT INTO wa_delivery(chat,id,wire) VALUES('first','a','wire')`);
 assert.equal(inbox.one('first').unread_count,1);assert.equal(inbox.one('first').msg_count,2);inbox.archive('first',true);assert.equal(inbox.one('first').unread_count,0);assert.equal(inbox.stats().archivedChats,1);assert.equal(db.prepare("SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH 'invoice'").get().n,1);
 db.exec("INSERT INTO wa_delivery(chat,id,wire) VALUES('other','x','wire'); INSERT INTO chats(chat_id,is_group) VALUES('group',1); INSERT INTO wa_delivery(chat,id,wire) VALUES('group','y','wire')");assert.equal(inbox.stats().directUnread,1);inbox.archive('other',true);assert.equal(inbox.stats().directUnread,0);inbox.archive('other',false);db.exec("INSERT INTO wa_delivery(chat,id,wire) VALUES('other','new','wire'); UPDATE wa_delivery SET viewed=1 WHERE id='new'");assert.equal(inbox.stats().directUnread,0);
 db.exec("UPDATE messages SET chat_id='other' WHERE msg_id='b'");assert.equal(inbox.one('other').saved_media_count,1);assert.equal(inbox.one('first').msg_count,1);
 const job={cut:Date.now(),token:'example',aliases:['first'],instances:[initial]};db.transaction(()=>eraseRecords(db,job))();assert.equal(inbox.one('first'),undefined);assert.equal(inbox.stats().totalMessages,1);assert.equal(db.prepare('SELECT count(*) n FROM messages_fts').get().n,0);
 db.exec("INSERT INTO chats(chat_id) VALUES('first'); INSERT INTO messages VALUES('first','fresh','first',0,3,NULL,NULL)");assert.notEqual(inbox.one('first').incarnation,initial);db.transaction(()=>eraseRecords(db,job))();assert.equal(inbox.one('first').msg_count,1);assert.equal(inbox.stats().totalMessages,2);for(const p of ['Chats','Groups/..','_System_Project','Chats/A/B','Chats/../Groups'])assert.equal(safeFolder(p),false);
 }finally{db.close();}
});

function receiptFixture(){
  const db=new DB(':memory:'),events=[];
  db.exec(`CREATE TABLE chats(chat_id TEXT PRIMARY KEY,is_group DEFAULT 0,display_name,folder_rel_path,phone_number,
    drive_folder_id,last_message_ts DEFAULT 0,last_message_preview,pinned_at DEFAULT 0);
    CREATE TABLE contacts(id PRIMARY KEY);
    CREATE TABLE messages(chat_id TEXT,msg_id TEXT,from_me INTEGER,timestamp INTEGER,media_status,media_category,
      PRIMARY KEY(chat_id,msg_id));
    CREATE INDEX idx_messages_chat_ts ON messages(chat_id,timestamp);
    INSERT INTO chats(chat_id,last_message_ts) VALUES('a',60),('b',40),('c@lid',30),('group@g.us',20),('empty',0);
    UPDATE chats SET is_group=1 WHERE chat_id='group@g.us'`);
  let listening=true;
  const live=createLiveChat({db,canonical:id=>id,self:()=>false,socket:()=>null,
    receiptChanged:(chat,id)=>inbox.receipt(chat,id)});
  const inbox=createInbox(db,e=>events.push(e),()=>listening);
  const insert=db.prepare('INSERT INTO messages(chat_id,msg_id,from_me,timestamp) VALUES(?,?,?,?)');
  const add=(chat,id,from,ts)=>insert.run(chat,id,from,ts).lastInsertRowid;
  const record=(chat,id,phase,times)=>live.record({remoteJid:chat,fromMe:true,id},phase,chat,times);
  const flush=async()=>{await new Promise(r=>setTimeout(r,85));return events.splice(0);};
  let handle;
  inbox.install({get:(p,f)=>{if(p==='/api/chats')handle=f;}});
  const page=query=>{
    let cursor;
    let status=200;
    const rows=handle({query},{set:(k,v)=>{if(k==='X-Next-Cursor')cursor=v;},status(code){status=code;return this;},json:x=>x});
    return {rows,cursor,status};
  };
  return {db,events,live,inbox,add,record,flush,page,listen:v=>{listening=v;},close:()=>{live.close();db.close();}};
}

test('sidebar chooses the latest message before checking direction, across ties, filters and cursor pages',()=>{
  const f=receiptFixture(),{db,add,live,inbox,record,page}=f;
  try{
    f.listen(false);
    const id=add('a','shared',1,60);
    add('a','late-import',0,23);
    add('b','shared',1,40);
    add('c@lid','old',1,30);
    add('group@g.us','group',1,20);
    record('a','shared',4);
    record('b','shared',2);
    live.participant({fromMe:true,id:'group',remoteJid:'group@g.us'},{userJid:'member',receiptTimestamp:1795900090});
    assert.equal(inbox.one('a').last_out,id);
    const first=page({limit:2});
    assert.deepEqual(first.rows.map(r=>r.last_status),[4,2]);
    assert.deepEqual(page({limit:3,before:first.cursor}).rows.map(r=>r.last_status),[null,null]);
    assert.equal(page({filter:'lid'}).rows[0].last_status,null);
    assert.equal(page({filter:'groups'}).rows[0].last_status,3);
    assert.equal(page({filter:'contacts'}).rows[0].last_status,4);
    for(const filter of ['media','unread','archived'])assert.deepEqual(page({filter}).rows,[]);
    assert.equal(page({chat_id:'a'}).rows[0].last_status,4);
    assert.equal(inbox.one('empty').last_out,null);
    assert.equal(inbox.archive('b',true).last_status,2);
    assert.equal(page({filter:'archived'}).rows[0].last_status,2);
    add('a','incoming',0,60);
    // Even a receipt with a matching ID cannot make an incoming message outgoing.
    record('a','incoming',4);
    assert.equal(inbox.one('a').last_out,null);
    assert.equal(inbox.one('a').last_status,null);
    const fresh=add('a','newest',1,60);
    assert.equal(inbox.one('a').last_out,fresh);
    assert.equal(inbox.one('a').last_status,null);
    record('a','newest',3);
    assert.equal(inbox.one('a').last_status,3);
    db.exec("DELETE FROM messages WHERE chat_id='a' AND msg_id='newest'");
    assert.equal(inbox.one('a').last_status,null);
  }finally{f.close();}
});

test('each section filters before keyset pagination, with separate archives, pins, unread and files',()=>{
  const f=receiptFixture(),{db,page,inbox}=f;
  try{
    f.listen(false);
    const insert=db.prepare(`INSERT INTO chats(chat_id,is_group,pinned_at,last_message_ts,archived_at,badge_count,saved_media_count)
      VALUES(?,?,?,?,?,?,?)`);
    for(let i=0;i<422;i++)insert.run('z'+String(i).padStart(3,'0')+(i%2?'@g.us':i%6?'@lid':'@s.whatsapp.net'),
      i%2,i%9?0:7,1000-Math.floor(i/9),i%4<2?0:300+i,i%3?0:1,i%5?0:2);
    for(const section of ['chats','groups']){
      const group=+(section==='groups');
      for(const [filter,predicate] of Object.entries({all:'1',unread:'badge_count>0',media:'saved_media_count>0',archived:'1',
        contacts:"chat_id NOT LIKE '%@lid'",lid:"chat_id LIKE '%@lid'"})){
        if(group&&['contacts','lid'].includes(filter)){assert.equal(page({section,filter}).status,400);continue;}
        const wanted=db.prepare(`SELECT chat_id FROM chats WHERE is_group=? AND (archived_at<>0)=? AND ${predicate}
          ORDER BY pinned_at DESC,last_message_ts DESC,chat_id DESC`).pluck().all(group,+(filter==='archived'));
        for(const limit of [7,50]){
          let before;const found=[];
          do{
            const {rows,cursor,status}=page({section,filter,before,limit});
            assert.equal(status,200);assert.equal(rows.length,Math.min(limit,wanted.length-found.length));
            assert.ok(rows.every(r=>r.is_group===group&&(!r.archived_at||!r.unread_count)));
            found.push(...rows.map(r=>r.chat_id));before=cursor;
            assert.equal(!!cursor,found.length<wanted.length);
          }while(before);
          assert.deepEqual(found,wanted);
        }
      }
    }
    assert.equal(page({section:'other'}).status,400);
    assert.equal(page({section:'groups',filter:'groups'}).status,400);
    assert.equal(page({section:['chats','groups']}).status,400);
    assert.equal(page({section:'groups',filter:'__proto__'}).status,400);
    assert.equal(page({section:'chats',filter:'archived',before:'bad'}).status,400);
    assert.deepEqual(page({}).rows,page({section:'chats'}).rows);
    assert.deepEqual(page({filter:'groups'}).rows,page({section:'groups'}).rows);
    assert.equal(page({chat_id:'group@g.us'}).rows[0].is_group,1);
  }finally{f.close();}
});

test('archive moves and restores affect only the owning section and keep global totals',()=>{
  const f=receiptFixture(),{db,page,inbox,add}=f;
  try{
    f.listen(false);
    const group='group@g.us',ids=(section,filter='all')=>page({section,filter}).rows.map(r=>r.chat_id);
    add('a','d',1,60);add(group,'g',0,20);add(group,'g2',1,21);
    db.exec("UPDATE messages SET media_category='Photos',media_status='saved' WHERE msg_id!='g2'");
    assert.equal(inbox.stats().groupInbox,1);
    assert.equal(inbox.stats().groupMessages,2);
    assert.equal(inbox.stats().groupFiles,1);
    inbox.archive(group,true);
    assert.deepEqual(ids('groups'),[]);assert.deepEqual(ids('groups','archived'),[group]);
    assert.deepEqual(ids('chats','archived'),[]);assert.deepEqual(ids('chats','media'),['a']);
    assert.equal(inbox.stats().groupInbox,0);assert.equal(inbox.stats().archivedGroupFiles,1);
    inbox.archive('a',true);
    assert.deepEqual(ids('chats','archived'),['a']);
    assert.deepEqual(ids('groups','archived'),[group]);
    assert.equal(inbox.stats().archivedMessages,3);assert.equal(inbox.stats().archivedGroupMessages,2);
    assert.equal(inbox.stats().archivedFiles,2);assert.equal(inbox.stats().totalMessages,3);
    inbox.archive(group,false);
    assert.deepEqual(ids('groups','media'),[group]);assert.deepEqual(ids('chats','media'),[]);
    assert.deepEqual(ids('chats','archived'),['a']);assert.equal(inbox.stats().archivedGroupMessages,0);
    assert.equal(inbox.stats().archivedMessages,1);
    inbox.archive('a',false);
    assert.deepEqual(ids('chats','media'),['a']);assert.equal(inbox.stats().archivedChats,0);
    assert.equal(inbox.stats().savedMedia,2);
  }finally{f.close();}
});

test('sidebar receipts coalesce without a foreground view and never replay old heads, alerts or partial writes',async()=>{
  const f=receiptFixture(),{db,add,inbox,record,flush}=f;
  try{
    add('a','old',1,59);
    const key=add('a','m',1,60),incarnation=inbox.one('a').incarnation;
    const patch=last_status=>({type:'inbox_receipt',chat_id:'a',incarnation,last_out:key,last_status});
    record('a','old',4);
    record('a','m',1);record('a','m',2);record('a','m',3);
    assert.deepEqual(await flush(),[patch(3)]);
    record('a','m',2);record('a','m',3,{delivered_at:1795900090});
    record('a','other',5);
    assert.deepEqual(await flush(),[]);
    record('a','m',4);record('a','m',3);
    assert.deepEqual(await flush(),[patch(4)]);
    record('a','m',5);
    add('a','reply',0,60);
    inbox.arrival('a',incarnation,'reply','answer');
    const messages=await flush();
    assert.equal(messages.length,1);
    assert.equal(messages[0].type,'inbox_delta');
    const [item]=messages[0].items;
    assert.equal(item.row.last_status,null);
    assert.deepEqual(item.ids,['reply']);
    assert.equal(item.alert.id,'reply');
    record('b','before',2);
    add('b','before',1,40);
    inbox.touch('b','before');
    record('b','before',3);
    const [normal]=await flush();
    assert.equal(normal.items[0].row.last_status,3);
    record('b','before',4);
    db.exec("DELETE FROM messages WHERE chat_id='b'");
    assert.deepEqual(await flush(),[]);
    f.listen(false);
    add('c@lid','silent',1,30);
    record('c@lid','silent',2);
    f.listen(true);
    assert.deepEqual(await flush(),[]);
    assert.equal(inbox.one('c@lid').last_status,2);
  }finally{f.close();}
});

test('a latest-view acknowledgement is chat-wide, local, and fenced by head, generation and foreground lease',async()=>{
 const db=new DB(':memory:');let sock=null,t=100000,handle,token;
 db.exec(`CREATE TABLE chats(chat_id PRIMARY KEY,incarnation);CREATE TABLE messages(chat_id,msg_id,from_me,timestamp,PRIMARY KEY(chat_id,msg_id));CREATE INDEX timeline ON messages(chat_id,timestamp);INSERT INTO chats VALUES('group@g.us','first'),('other','second')`);
 const group='group@g.us',live=createLiveChat({db,socket:()=>sock,canonical:x=>x,label:x=>x,self:()=>false,now:()=>t});
 const add=(chat,i)=>{const id='m'+i;db.prepare('INSERT INTO messages VALUES(?,?,0,?)').run(chat,id,i);live.capture({key:{id,fromMe:false,remoteJid:chat,participant:'member'}},chat,false);};
 live.install({post:(path,handler)=>{handle=handler;}});const leave=live.connect(e=>{token=e.token;});
 const call=async(action,body)=>{let code;await handle({params:{action},body,get:()=>token},{sendStatus:s=>code=s,json:()=>code=200,status(){return this;}});return code;};
 try{for(let i=1;i<=310;i++)add(group,i);add('other',1);
   const ctx={seq:1,chat_id:group,incarnation:'first'};assert.equal(await call('view',ctx),200);add(group,311);
   assert.equal(await call('seen-latest',{...ctx,last_id:'m310'}),409);assert.equal(await call('seen-latest',{...ctx,incarnation:'old',last_id:'m311'}),409);assert.equal(live.unread(group),311);
   assert.equal(await call('seen-latest',{...ctx,last_id:'m311'}),204);assert.equal(live.unread(group),0);assert.equal(live.unread('other'),1);
   assert.equal(db.prepare('SELECT count(*) n FROM wa_delivery WHERE chat=? AND wire IS NOT NULL AND viewed=0').get(group).n,311);
   const sent=[];sock={readMessages:async keys=>sent.push(...keys),presenceSubscribe:async()=>{}};assert.equal(await call('read',{...ctx,ids:['m311']}),400);
   assert.equal(await call('view',{...ctx,seq:2,read:true}),200);assert.equal(await call('read',{...ctx,seq:2,ids:['m311']}),204);assert.deepEqual(sent.map(k=>k.id),['m311']);
   add(group,312);assert.equal(await call('seen-latest',{...ctx,last_id:'m312'}),409);t+=36000;assert.equal(await call('seen-latest',{...ctx,seq:2,last_id:'m312'}),409);assert.equal(live.unread(group),1);
 }finally{leave();live.close();db.close();}
});
