import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {randomBytes,createHash} from 'node:crypto';
import fs from 'node:fs';
import {setTimeout as pause} from 'node:timers/promises';
import {groupRetention} from '../group-retention.js';
import {driveInventory} from '../archive-storage.js';
import {spaceSources} from '../space-sources.js';
import {spaceRemote,spaceStorage,stagedFile} from '../space-storage.js';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {mkdtemp, rm, mkdir, copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {migrateSpaces, validateSpaces} from '../spaces.js';
import {validateUnifiedIndex} from '../search-index.js';
import {albumKey,noteRouter,normalizeTag,routedText} from '../space-routing.js';

const beforeRouting = `DROP TABLE space_routes; DROP INDEX spaces_recent;
  ALTER TABLE spaces DROP COLUMN last_used; ALTER TABLE space_sources DROP COLUMN hidden_tags;
  ALTER TABLE space_operations DROP COLUMN batch;`;
const beforeUnified = ['entry_words','item_words','snapshot_words','original_names'].map(name=>
  `DROP TRIGGER ${name}_insert; DROP TRIGGER ${name}_delete; DROP TRIGGER ${name}_update; DROP TABLE ${name};`
).join('\n')+`
  DROP INDEX space_global_time; DROP INDEX space_global_pins; DROP INDEX message_global_pins;
  DROP TRIGGER chat_retired; DROP TABLE chat_notes; DROP TABLE chat_transitions;
  DELETE FROM archive_health WHERE name IN ('archive_id','archive_owner','first_account');`;

const root = new URL('..',import.meta.url);
const token = () => randomBytes(16).toString('hex');
const filename = dir => path.join(dir,'db','archive.sqlite');
async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(),'archive-spaces-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
}
async function start(dir, extras={}) {
  const child = spawn(process.execPath,['server.js'],{cwd:root,stdio:['ignore','pipe','inherit'],
    env:{...process.env,...extras,PORT:'0',WA_SKIP_SOCKET:'1',DATA_DIR:dir,RCLONE_CONFIG:'/dev/null',
      RCLONE_REMOTE:path.join(dir,'drive'),RCLONE_SERVE_URL:'http://127.0.0.1:1'}});
  const exited = once(child,'exit');
  let url;
  for await (const line of createInterface({input:child.stdout})) {
    url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (url) break;
  }
  assert.ok(url,'loopback server ready');
  const api = '/api/spaces';
  async function get(route='') {
    const r = await fetch(url+api+route);
    assert.equal(r.status,200);
    return r.json();
  }
  async function post(body,status=200,key=token(),headers={}) {
    const r = await fetch(url+api,{method:'POST',headers:{'Content-Type':'application/json',
      'X-Archive-Action':'spaces','X-Archive-Operation':key,...headers},body:JSON.stringify(body)});
    assert.equal(r.status,status,body.action);
    if (status === 200) {
      const value = await r.json();
      return body.action === 'batch' ? value : value.id;
    }
  }
  return {url,get,post,crash:async()=>{child.kill('SIGKILL'); await exited;},stop:async () => {child.kill(); assert.equal((await exited)[0],0);}};
}
function validator(file,valid=true) {
  const result = spawnSync(process.execPath,['install/validate-db.cjs',file],{cwd:root});
  if (valid) assert.equal(result.status,0,result.stderr.toString());
  else assert.equal(result.status,1);
}

test('A: additive upgrade, protected Inbox, legacy restore, restart and verified snapshot',async t => {
  const dir = await fixture(t);
  const fresh = await start(dir);
  try {
    assert.deepEqual((await fresh.get()).spaces.map(s=>s.name),['Inbox']);
  } finally { await fresh.stop(); }
  const file = filename(dir);
  const db = new Database(file);
  try {
    // Recreate the pre-Spaces shape of the archive with both search indexes.
    db.exec(beforeUnified+`
      DROP TABLE space_routes; DROP TABLE space_sources; DROP TABLE space_assets; DROP TABLE checklist_items; DROP TABLE space_entries; DROP TABLE spaces; DROP TABLE space_operations;
      INSERT INTO chats(chat_id,display_name,is_group,folder_rel_path) VALUES('fixture@g.us','Team',1,'Groups/Team');
      INSERT INTO messages(chat_id,msg_id,year_month,timestamp,text_content)
        VALUES('fixture@g.us','one','2026-12',1797000000,'legacy invoice');
      INSERT INTO messages_fts(chat_id,msg_id,text_content) VALUES('fixture@g.us','one','legacy invoice');`);
    validator(file);
    migrateSpaces(db);
    migrateSpaces(db);
    validateSpaces(db);
    assert.equal(db.pragma('journal_mode',{simple:true}),'wal');
    for (const sql of ["DELETE FROM spaces","UPDATE spaces SET id='new',name='New'",
      "UPDATE spaces SET name='New'","UPDATE spaces SET archived=1",
      "INSERT INTO spaces(id,name,created_at,activity) VALUES('fake','INBOX',1,1)"])
      assert.throws(()=>db.exec(sql),/constraint|Protected|Immutable/);
  } finally { db.close(); }
  const app = await start(dir);
  const action = {action:'create-entry',space_id:'inbox',text:'Private fixture'};
  const key = token();
  let id;
  try {
    const {post} = app;
    const update = {action:'update-space',space_id:'inbox',version:1};
    await post({...update,name:'Other'},403);
    await post({...update,archived:true},403);
    await post({...update,action:'delete-space',confirm:'inbox'},403);
    await post({action:'create-space',name:' iNBox '},409);
    await post({...update,icon:'📌',pinned:true,hashtag:'#लेखा_1'});
    await post({...update,version:2,hashtag:'#bad tag'},400);
    id = await post(action,200,key);
    const reader = new Database(file);
    try { await reader.backup(path.join(dir,'snapshot.sqlite')); } finally { reader.close(); }
  } finally { await app.stop(); }
  const restored = await fixture(t);
  await mkdir(path.join(restored,'db'));
  await copyFile(path.join(dir,'snapshot.sqlite'),filename(restored));
  validator(filename(restored));
  const next = await start(restored);
  try {
    assert.equal(await next.post(action,200,key),id);
    const {space,entries} = await next.get('/inbox/entries');
    assert.equal(space.icon,'📌');
    assert.equal(space.pinned,1);
    assert.equal(space.hashtag,'#लेखा_1');
    assert.equal(entries.length,1);
    assert.equal(entries[0].id,id);
    assert.equal((await fetch(next.url+entries[0].link)).status,200);
    assert.equal((await next.get()).spaces.length,1);
  } finally { await next.stop(); }
  const check = new Database(filename(restored));
  try {
    assert.equal(check.prepare('SELECT text_content FROM messages').pluck().get(),'legacy invoice');
    assert.equal(check.prepare("SELECT msg_id FROM messages_fts WHERE messages_fts MATCH 'invoice'").pluck().get(),'one');
    assert.equal(check.prepare("SELECT count(*) FROM message_substrings WHERE message_substrings MATCH 'voi'").pluck().get(),1);
    assert.equal(check.prepare('SELECT count(*) FROM chats').pluck().get(),1);
    check.pragma('foreign_keys=OFF');
    check.exec("UPDATE space_entries SET space_id='missing'");
    validator(filename(restored),false);
    check.exec("UPDATE space_entries SET space_id='inbox'; DROP TRIGGER spaces_keep_inbox; DELETE FROM spaces");
    validator(filename(restored),false);
  } finally { check.close(); }
});

test('E: durable links, independent copies, safe retries, version checks and permanent deletion',async t => {
  const dir = await fixture(t);
  const app = await start(dir);
  const {get,post,url} = app;
  try {
    const destination = await post({action:'create-space',name:'Private'});
    const create = {action:'create-entry',space_id:'inbox',text:'Line one\n<script>alert(1)</script>'};
    const key = token();
    const [id,retry] = await Promise.all([post(create,200,key),post(create,200,key)]);
    assert.equal(id,retry);
    await post({...create,text:'Different'},409,key);
    assert.notEqual(await post(create),id);
    const read = async id => (await get('/entries/'+id)).entry;
    const original = await read(id);
    const update = {action:'update-entry',entry_id:id,version:1,pinned:true};
    await post(update);
    await post({...update,text:'stale'},409);
    await post({action:'move-entry',entry_id:id,version:2,destination});
    await post({action:'update-space',space_id:destination,version:2,name:'New <name>',archived:true,hashtag:'#Travel'});
    const inbox = (await get('/inbox/entries')).space;
    await post({action:'update-space',space_id:'inbox',version:inbox.version,hashtag:'travel'},409);
    assert.equal((await get('?archived=1')).spaces[0].id,destination);
    const moved = await read(id);
    assert.equal(moved.created_at,original.created_at);
    assert.equal(moved.link,original.link);
    assert.equal(moved.pinned,1);
    assert.equal(moved.space_id,destination);
    const opened = await fetch(url+original.link);
    assert.match(opened.headers.get('cache-control'),/no-store/);
    const html = await opened.text();
    assert.match(html,/New &lt;name&gt;/);
    assert.match(html,/id="entry".*Line one/);
    assert.doesNotMatch(html,/<script>/);
    assert.equal((await fetch(url+original.link,{headers:{Origin:'https://other.invalid'}})).status,403);
    const copy = await post({action:'copy-entry',entry_id:id,version:3,destination:'inbox'});
    assert.notEqual((await read(copy)).link,moved.link);
    await post({action:'update-entry',entry_id:copy,version:1,text:'Edited'});
    assert.ok((await read(copy)).edited_at);
    assert.equal((await read(id)).text,create.text);
    const remove = {action:'delete-entry',entry_id:id,version:3};
    await post(remove,400);
    await post({...remove,confirm:id});
    assert.equal(await post(create,200,key),id);
    const gone = await fetch(url+original.link);
    assert.equal(gone.status,404);
    assert.match(await gone.text(),/Entry unavailable/);
    assert.equal((await read(copy)).text,'Edited');
    await post({action:'move-entry',entry_id:copy,version:2,destination});
    const del = {action:'delete-space',space_id:destination,confirm:destination};
    await post({...del,version:3},409);
    await post({...del,version:(await get('/'+destination+'/entries')).space.version});
    assert.equal((await fetch(url+'/api/spaces/entries/'+copy)).status,404);
  } finally { await app.stop(); }
});

test('L/E: disconnected private history, ties, same-space replies and resource boundaries',async t => {
  const dir = await fixture(t);
  const app = await start(dir);
  const {get,post} = app;
  try {
    const create = {action:'create-entry',space_id:'inbox',text:'Private text'};
    await post(create,403,token(),{'X-Archive-Action':''});
    await post(create,400,'');
    const headers = {'Content-Type':'application/json','X-Archive-Action':'spaces','X-Archive-Operation':token()};
    const invalid = await fetch(app.url+'/api/spaces',{method:'POST',headers,body:'{"text":fixture'});
    assert.equal(invalid.status,400);
    assert.doesNotMatch(await invalid.text(),/fixture/);
    const misdirected = await fetch(app.url+'/api/send-text',{method:'POST',headers,body:JSON.stringify(create)});
    assert.equal(misdirected.status,403);
    assert.equal((await fetch(app.url+'/API/spaces',{headers:{Origin:'https://other.invalid'}})).status,403);
    await post(create,403,token(),{Origin:'https://other.invalid'});
    await post({...create,chat_id:'fixture@g.us'},400);
    await post({...create,media_rel_path:'../file'},400);
    await post({...create,text:'  '},400);
    await post({...create,space_id:'fixture@g.us'},404);
    const id = await post(create);
    const destination = await post({action:'create-space',name:'Second'});
    await post({...create,space_id:destination,reply_to:id},400);
    const reply = await post({...create,reply_to:id});
    assert.equal((await get('/entries/'+reply)).entry.reply_target,id);
    await post({action:'move-entry',entry_id:id,version:1,destination:'inbox'},400);
    await post({action:'move-entry',entry_id:id,version:1,destination});
    assert.equal((await get('/entries/'+reply)).entry.reply_target,null);
    await post({action:'delete-entry',entry_id:id,version:2,confirm:id});
    const db = new Database(filename(dir));
    try {
      for (const table of ['messages','chats','messages_fts','contacts'])
        assert.equal(db.prepare('SELECT count(*) FROM '+table).pluck().get(),0);
      db.exec(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<200)
        INSERT INTO space_entries(id,space_id,text,created_at) SELECT printf('e%03d',i),'inbox','example',100 FROM seq`);
    } finally { db.close(); }
    const recent = (await get('/inbox/entries')).entries;
    assert.equal(recent.length,100);
    assert.equal(recent.at(-1).id,reply);
    assert.equal(recent.at(-1).reply_target,null);
    const older = (await get('/inbox/entries?before='+recent[0].id)).entries;
    assert.equal(new Set([...older,...recent].map(e=>e.id)).size,200);
    assert.deepEqual((await get('/inbox/entries?after='+older.at(-1).id)).entries,recent);
    const around = await get('/entries/e100');
    assert.equal(around.before.length,25);
    assert.equal(around.after.length,25);
    assert.equal(around.before.at(-1).id,'e099');
    assert.equal(around.after[0].id,'e101');
  } finally { await app.stop(); }
});

test('F: checklist ordering, hidden search, completion, recovery and independent copies',async t => {
  const dir = await fixture(t);
  const app = await start(dir);
  const {get,post,url} = app;
  const create = {action:'create-checklist',space_id:'inbox',items:[{text:'Milk'},{text:'Rice'},{text:'दूध'}]};
  let id, saved;
  try {
    const controller = new AbortController();
    const stream = await fetch(url+'/api/events',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])});
    const events = (async () => {
      let data = '';
      for await (const chunk of stream.body) {
        data += Buffer.from(chunk).toString();
        const change = data.split('\n').find(line=>line.startsWith('data: ') && line.includes('spaces_changed'));
        if (change) return JSON.parse(change.slice(6));
      }
    })();
    try {
      await post({...create,items:[]},400);
      await post({...create,items:[{text:' '}]},400);
      await post({...create,items:[{text:'x',checked:true}]},400);
      const key = token();
      id = await post(create,200,key);
      assert.deepEqual(await events,{type:'spaces_changed'});
      assert.equal(await post(create,200,key),id);
      await post({...create,items:[{text:'other'}]},409,key);
    } finally { controller.abort(); }
    const read = async (target=id) => (await get('/entries/'+target)).entry;
    const [a,b,c] = (await read()).items;
    const tick = {action:'check-item',entry_id:id,version:1,item_id:b.id,checked:true};
    await post(tick);
    await post({...tick,item_id:c.id},409);
    const update = {action:'update-checklist',entry_id:id,version:2,text:'Groceries'};
    const edit = ({id,text})=>({id,text});
    await post({...update,items:[edit(a),edit(a)]},400);
    await post({...update,items:[{id:'unknown',text:'x'}]},400);
    assert.deepEqual((await read()).items.map(x=>x.checked),[0,1,0]);
    await post({...update,items:[edit(c),{id:b.id,text:'Brown rice'},edit(a)]});
    await post({...tick,version:3,item_id:c.id});
    await post({...tick,version:4,item_id:a.id});
    const done = await read();
    assert.ok(done.items.every(item=>item.checked));
    assert.equal(done.forwardKey,undefined,'a completed checklist has nothing to forward');
    assert.deepEqual(done.items.map(item=>item.id),[c.id,b.id,a.id]);
    const html = await (await fetch(url+done.link)).text();
    assert.match(html,/Completed ✓/);
    assert.match(html,/Show completed \(3\)/);
    for (const q of ['दूध','RICE','oceries']) {
      const page = await get('/inbox/entries?category=checklists&q='+encodeURIComponent(q));
      assert.equal(page.count,1);
      assert.equal(page.entries[0].id,id);
    }
    assert.deepEqual((await get('/inbox/entries?q=absent')).entries,[]);
    await post({action:'update-entry',entry_id:id,version:5,text:'cannot overwrite'},400);
    const copy = await post({action:'copy-entry',entry_id:id,version:5,destination:'inbox'});
    const items = (await read(copy)).items;
    assert.ok(items.every(item=>item.checked && !done.items.some(original=>original.id===item.id)));
    await post({...tick,version:5,item_id:items[0].id},400);
    await post({...tick,version:5,checked:false});
    assert.match((await read()).forwardKey,/^[a-f0-9]{64}$/);
    assert.ok((await read(copy)).items.every(item=>item.checked));
    await post({action:'delete-entry',entry_id:copy,version:1,confirm:copy});
    await post({action:'update-entry',entry_id:id,version:6,pinned:true});
    saved = await read();
    assert.deepEqual(saved.items.map(i=>i.checked),[1,0,1]);
    assert.equal((await get('/inbox/entries?category=pinned')).entries[0].id,id);
  } finally { await app.stop(); }
  validator(filename(dir));
  const restart = await start(dir);
  try { assert.deepEqual((await restart.get('/entries/'+id)).entry,saved); }
  finally { await restart.stop(); }
  const db = new Database(filename(dir));
  try {
    assert.equal(db.prepare('SELECT count(*) FROM checklist_items').pluck().get(),3);
    db.exec('DELETE FROM checklist_items');
    validator(filename(dir),false);
  } finally { db.close(); }
});

test('F: a milestone 1 database upgrades twice without changing text entries',async () => {
  const db = new Database(':memory:');
  try {
    migrateSpaces(db);
    db.exec(beforeRouting+"DROP TABLE space_sources; DROP TABLE space_assets; DROP TABLE checklist_items; DROP INDEX spaces_hashtag; ALTER TABLE spaces DROP COLUMN hashtag; INSERT INTO space_entries(id,space_id,text,created_at) VALUES('old','inbox','Legacy',1)");
    validateSpaces(db,true);
    migrateSpaces(db);
    migrateSpaces(db);
    validateSpaces(db);
    assert.deepEqual(db.prepare('SELECT id,text,kind FROM space_entries').get(),{id:'old',text:'Legacy',kind:'text'});
  } finally { db.close(); }
});

test('A: a milestone 2 backup upgrades twice with its checklist, ID and hashtag intact',()=>{
  const db = new Database(':memory:');
  try {
    migrateSpaces(db);
    db.exec(beforeRouting+`DROP TABLE space_sources; DROP TABLE space_assets;
      UPDATE spaces SET hashtag='#ideas' WHERE id='inbox';
      INSERT INTO space_entries(id,space_id,kind,text,created_at) VALUES('saved','inbox','checklist','Legacy',1);
      INSERT INTO checklist_items VALUES('one','saved',0,'Keep',1)`);
    validateSpaces(db,true);
    migrateSpaces(db);
    migrateSpaces(db);
    validateSpaces(db);
    const row = db.prepare(`SELECT s.hashtag,e.id,i.text,i.checked FROM spaces s JOIN space_entries e ON e.space_id=s.id
      JOIN checklist_items i ON i.entry_id=e.id`).get();
    assert.deepEqual(row,{hashtag:'#ideas',id:'saved',text:'Keep',checked:1});
    assert.equal(db.prepare('SELECT count(*) FROM space_assets').pluck().get(),0);
  } finally {db.close();}
});

test('G: normalized whole tokens and the original routing decision survive deletion, restart and backup',async t=>{
  const dir = await fixture(t), file = path.join(dir,'routing.sqlite');
  const chat = {chat_id:'fixture@s.whatsapp.net',incarnation:'first'};
  const event = {msg_id:'event',text_content:'  #READ #अज्ञात\t#क़लम_१ #read\nKeep  this #READ'};
  const db = new Database(file);
  try {
    migrateSpaces(db);
    db.exec(beforeRouting);
    db.exec(`UPDATE spaces SET hashtag='#Read' WHERE id='inbox';
      INSERT INTO spaces(id,name,created_at,activity,hashtag) VALUES('other','Other',1,1,'#क़लम_१');
      INSERT INTO space_entries(id,space_id,kind,text,created_at) VALUES('ref','inbox','reference','legacy',1);
      INSERT INTO space_sources(entry_id,chat,instance,message) VALUES('ref','account','first','123')`);
    validateSpaces(db,true);
    migrateSpaces(db);
    migrateSpaces(db);
    validateSpaces(db);
    assert.equal(db.prepare('SELECT message FROM space_sources').pluck().get(),'123');
    const route = db.transaction(noteRouter(db));
    assert.equal(route(chat,event,true),true);
    const rows = db.prepare('SELECT * FROM space_sources WHERE hidden_tags IS NOT NULL').all();
    assert.equal(rows.length,2);
    for (const r of rows) {
      assert.equal(routedText(event.text_content,r.hidden_tags),'#अज्ञात\tKeep  this #READ');
      assert.equal(routedText('#read #idea Edited',r.hidden_tags),'#idea Edited');
      assert.equal(routedText('Edited #read',r.hidden_tags),'Edited #read');
    }
    assert.equal(normalizeTag('RÉAD'),normalizeTag('#re\u0301ad'));
    assert.equal(normalizeTag('क़लम_१'),normalizeTag('#क़लम_१'));
    for (const tag of ['#','##two','#।','#́','#not-valid','x/y']) assert.equal(normalizeTag(tag),null);
    for (const text of ['#read.','#read-later','#reading','#READ/','https://example.test/#read','Words #read',' #unknown']) {
      assert.equal(route(chat,{msg_id:text,text_content:text},true),false);
    }
    assert.equal(route(chat,{...event,msg_id:'historical'},false),false);
    db.exec("DELETE FROM space_entries; UPDATE spaces SET hashtag='#unknown' WHERE id='inbox'");
    await db.backup(path.join(dir,'copy.sqlite'));
  } finally { db.close(); }
  const restored = new Database(path.join(dir,'copy.sqlite'));
  try {
    validateSpaces(restored);
    const route = restored.transaction(noteRouter(restored));
    for (const msg_id of ['event','historical',' #unknown'])
      assert.equal(route({...chat,incarnation:'again'},{msg_id,text_content:'#unknown'},true),false);
    assert.equal(restored.prepare('SELECT count(*) FROM space_entries').pluck().get(),0);
    assert.equal(route(chat,{msg_id:'fresh',text_content:'#unknown'},true),true);
    restored.exec('DROP TABLE space_routes');
    assert.throws(()=>validateSpaces(restored,true),/Incomplete/);
  } finally {restored.close();}
});

test('Notes album membership survives restart and isolates other sends, paused routes and retained saves',async t=>{
  const dir=await fixture(t), file=path.join(dir,'album.sqlite');
  const chat={chat_id:'self',incarnation:'one'};
  const album=albumKey(chat,'whatsapp','a');
  function arrive(db,id,kind,text='',key=album,fresh=true) {
    db.prepare(`INSERT OR IGNORE INTO messages(chat_id,msg_id,media_category,text_content)
      VALUES('self',?,?,?)`).run(id,kind,text);
    return db.transaction(noteRouter(db))(chat,{msg_id:id,text_content:text},fresh,key);
  }
  let db=new Database(file);
  try {
    migrateSpaces(db);
    db.exec(`CREATE TABLE messages(chat_id,msg_id,media_category,text_content,note_album,
      timestamp INTEGER DEFAULT 10,from_me INTEGER DEFAULT 1,edited_at,revoked_at,PRIMARY KEY(chat_id,msg_id));
      INSERT INTO spaces(id,name,created_at,activity,hashtag) VALUES('read','Read',1,1,'#read');
      INSERT INTO space_entries(id,space_id,kind,text,created_at) VALUES('kept','read','reference','My annotation',1);
      INSERT INTO space_sources(entry_id,chat,instance,message) VALUES('kept','self','one','manual')`);
    for(const id of ['manual','before','revoked']) assert.equal(arrive(db,id,'Photos'),false);
    db.exec(`UPDATE messages SET revoked_at=7 WHERE msg_id='revoked'`);
    assert.equal(arrive(db,'historical','Videos','',album,false),false);
    assert.equal(arrive(db,'standalone','Photos','',null),false);
    assert.equal(arrive(db,'other','Photos','',albumKey(chat,'composer','a')),false);
    assert.equal(arrive(db,'recreated','Photos','',albumKey({...chat,incarnation:'two'},'whatsapp','a')),false);
    db.close();
    db=new Database(file);
    assert.equal(arrive(db,'caption','Videos','#read Chapter'),true);
    assert.equal(arrive(db,'after','Documents','Page three'),true);
    db.exec(`UPDATE spaces SET archived=1 WHERE id='read'`);
    assert.equal(arrive(db,'paused','Photos'),false);
    db.exec(`UPDATE spaces SET archived=0 WHERE id='read'`);
    assert.equal(arrive(db,'paused','Photos'),false);
    assert.deepEqual(db.prepare('SELECT message FROM space_sources ORDER BY message').pluck().all(),
      ['after','before','caption','manual']);
    assert.equal(db.prepare("SELECT text FROM space_entries WHERE id='kept'").pluck().get(),'My annotation');
    assert.equal(arrive(db,'caption','Videos','#read Chapter'),false);
    db.exec("UPDATE messages SET text_content='#read changed',edited_at=11 WHERE msg_id='caption'");
    assert.equal(arrive(db,'late','Photos'),false);
    validateSpaces(db);
  } finally {if(db.open)db.close();}
});

// All bytes are generated here. The tag at the end catches truncated transfers.
const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'),randomBytes(128*1024),Buffer.from('\n%%EOF')]);
const hash = (bytes,algorithm='md5',encoding='hex')=>createHash(algorithm).update(bytes).digest(encoding);
const stamp = Math.floor(Date.parse('2026-08-15T00:00:00Z')/1000);
async function until(fn,label) {
  const end = Date.now()+30000;
  while (Date.now()<end) {
    if (await fn()) return;
    await pause(60);
  }
  assert.fail('Timed out waiting for '+label);
}
function seed(db,dir,group=true) {
  const chat_id = group?'fixture@g.us':'fixture@s.whatsapp.net';
  const folder = group?'Groups/Fixture':'Chats/Fixture';
  const rel = folder+'/Media/Documents/archived.pdf';
  const remote = path.join(dir,'drive',rel);
  fs.mkdirSync(path.dirname(remote),{recursive:true});
  fs.writeFileSync(remote,pdf);
  db.prepare('INSERT INTO chats(chat_id,is_group,display_name,folder_rel_path,drive_folder_id) VALUES(?,?,?,?,?)')
    .run(chat_id,Number(group),'Fixture',folder,'folder');
  const {incarnation} = db.prepare('SELECT incarnation FROM chats WHERE chat_id=?').get(chat_id);
  const raw = {documentMessage:{fileName:'Original receipt.pdf',fileLength:pdf.length,
    fileSha256:{type:'Buffer',data:hash(pdf,'sha256','base64')}}};
  db.prepare(`INSERT INTO messages(chat_id,msg_id,year_month,timestamp,text_content,sender_name,media_category,
    media_status,media_rel_path,file_name,mime_type,raw_message,drive_file_id)
    VALUES(?,'pdf','2026-08',?,'Original caption','Sender','Documents','saved',?,'archived.pdf','application/pdf',?,'source')`)
    .run(chat_id,stamp,rel,JSON.stringify(raw));
  db.prepare("INSERT INTO messages_fts(chat_id,msg_id,text_content) VALUES(?,'pdf','Original caption')").run(chat_id);
  const body = {action:'save-message',space_id:'inbox',chat_id,incarnation,msg_id:'pdf',note:'Private annotation'};
  async function erase(app,status=202) {
    const r = await fetch(app.url+'/api/chat-lifecycle',{method:'POST',headers:{'Content-Type':'application/json',
      'X-Archive-Action':'lifecycle'},body:JSON.stringify({action:'delete',chat_id,incarnation,confirm:'Fixture'})});
    assert.equal(r.status,status);
    if (status===409) assert.match((await r.json()).error,/Space copy pending/);
  }
  async function expire(cut=stamp+1) {
    const source = spaceSources(db,{staged:a=>stagedFile(dir,a)});
    const inventory = async()=>driveInventory([{Path:folder,ID:'folder',IsDir:true},
      ...(fs.existsSync(remote)?[{Path:rel,ID:'source',Hashes:{md5:hash(fs.readFileSync(remote))}}]:[])]);
    const worker = groupRetention({db,spaceHold:source.holds,outbox:path.join(dir,'media_outbox'),
      transcripts:path.join(dir,'transcripts'),tmp:path.join(dir,'media_tmp'),remote:path.join(dir,'drive'),
      inventory,notify:()=>{},flush:async()=>{},exec:async(cmd,args)=>{
        assert.equal(cmd,'rclone');
        assert.deepEqual(args.slice(0,3),['delete',path.join(dir,'drive'),'--files-from-raw']);
        assert.equal(fs.readFileSync(args[3],'utf8'),rel+'\n');
        fs.unlinkSync(remote);
      }});
    return worker.run(cut);
  }
  return {body,remote,erase,expire};
}
const readEntry = async (app,id)=>(await app.get('/entries/'+id)).entry;
test('Spaces sidebar filters names, hashtags and matching entries across pages with Inbox first',async t=>{
  const dir=await fixture(t),app=await start(dir),db=new Database(filename(dir));
  try {
    const {get,post}=app;
    const make=name=>post({action:'create-space',name});
    const travel=await make('Travel plans'),old=await make('Archived plans');
    await post({action:'update-space',space_id:old,version:1,archived:true});
    await post({action:'update-space',space_id:travel,version:1,pinned:true,hashtag:'#summer'});
    const rows=async q=>(await get('?q='+encodeURIComponent(q))).spaces.map(s=>[s.id,s.matched]);
    assert.deepEqual(await rows(' PLans '),[[travel,'name']]);
    assert.deepEqual(await rows('#SuM'),[[travel,'hashtag']]);
    assert.deepEqual((await get('?archived=1&q=plans')).spaces.map(s=>s.id),[old]);
    const {body}=seed(db,dir,false);
    db.prepare("UPDATE messages SET text_content='Unrelated WhatsApp content'").run();
    assert.deepEqual(await rows('unrelated'),[]);
    await post({...body,space_id:travel});
    assert.deepEqual(await rows('unrelated'),[[travel,'entry']]);
    db.exec('DELETE FROM messages');
    assert.deepEqual(await rows('unrelated'),[]);
    await post({action:'create-entry',space_id:'inbox',text:'Weekend itinerary'});
    for (let i=0;i<2;i++) await post({action:'create-entry',space_id:travel,text:'Weekend itinerary'});
    assert.deepEqual(await rows('itin week'),[['inbox','entry'],[travel,'entry']]);
    const add=db.prepare('INSERT INTO spaces(id,name,created_at,activity) VALUES(?,?,1,1)');
    db.transaction(()=>{for(let n=0;n<105;n++) add.run('id'+n,'Folder '+n);})();
    const first=await get(), second=await get('?before='+first.spaces.at(-1).id);
    assert.deepEqual(first.spaces.slice(0,2).map(s=>s.id),['inbox',travel]);
    assert.equal(second.inbox.id,'inbox');
    assert(first.more && !second.more);
    assert.equal(new Set([...first.spaces,...second.spaces].map(s=>s.id)).size,107);
    const a=await get('?q=folder'),b=await get('?q=folder&before='+a.spaces.at(-1).id);
    assert(a.more && !b.more && !b.inbox);
    assert.equal(a.spaces.length,100);
    assert.equal(b.spaces.length,5);
    assert.deepEqual(await rows(b.spaces.at(-1).name),[[b.spaces.at(-1).id,'name']]);
    for (const q of ['a '.repeat(33),'z'.repeat(1025),'\0'])
      assert.equal((await fetch(app.url+'/api/spaces?q='+encodeURIComponent(q))).status,400);
  } finally { db.close(); await app.stop(); }
});

test('K: picker order, pinned and recent exclusions, archive, search and hashtag collisions',async t=>{
  const dir = await fixture(t);
  const app = await start(dir);
  const {get,post} = app;
  try {
    const make = name=>post({action:'create-space',name});
    const rows = async (q='')=>(await get('/destinations'+q)).spaces;
    const alpha = await make('alpha'), last = await make('Zulu'), beta = await make('Beta');
    const archived = await make('Old'), pinned = await make('Pinned'), extra = await make('Delta');
    const edit = async (space_id,changes,status)=>post({action:'update-space',space_id,
      version:(await get('/'+space_id+'/entries')).space.version,...changes},status);
    await edit(archived,{archived:true,hashtag:'#क़लम_१'});
    await edit(alpha,{hashtag:'#क़लम_१'},409);
    await edit(pinned,{pinned:true,hashtag:'Travel'});
    await edit(alpha,{hashtag:'#TRAvel'},409);
    await edit(alpha,{hashtag:'#two #tags'},400);
    await post({action:'create-space',name:'Taken',hashtag:'#travel'},409);
    await post({action:'create-space',name:'Invalid',hashtag:'two words'},400);
    assert.deepEqual((await rows('?unassigned=1&archived=1')).map(s=>s.name),['alpha','Beta','Delta','Inbox','Zulu']);
    assert.deepEqual((await rows()).map(s=>s.name),['Pinned','alpha','Beta','Delta','Inbox','Zulu']);
    const id = await post({action:'create-entry',space_id:'inbox',text:'Test'});
    for (const destination of [alpha,beta,last,extra,pinned])
      await post({action:'copy-entry',entry_id:id,version:1,destination});
    await post({action:'create-entry',space_id:alpha,text:'Later activity'});
    const names = (await rows()).map(s=>s.name);
    assert.deepEqual(names,['Pinned','Delta','Zulu','Beta','alpha','Inbox']);
    assert.deepEqual((await rows('?exclude='+last)).map(s=>s.name),['Pinned','Delta','Beta','alpha','Inbox']);
    assert.deepEqual((await rows('?archived=1&q=OL')).map(s=>[s.name,s.archived]),[['Old',1]]);
    assert.equal((await rows('?q=old')).length,0);
    for (let n=0;n<102;n++) await make('Number '+n);
    const a = await get('/destinations'), b = await get('/destinations?offset=100');
    assert(a.more && !b.more);
    assert.equal(new Set([...a.spaces,...b.spaces].map(s=>s.id)).size,108);
  } finally {await app.stop();}
});

test('K: ordered group batch fills a failed attachment slot across restart, repeats intentionally, moves and deletes once',async t=>{
  const dir = await fixture(t);
  let app = await start(dir);
  const db = new Database(filename(dir));
  try {
    const {body:{chat_id,incarnation}} = seed(db,dir);
    db.exec("UPDATE messages SET media_status='pending' WHERE msg_id='pdf'");
    const add = db.prepare("INSERT INTO messages(chat_id,msg_id,year_month,timestamp,text_content) VALUES(?,?,'2026-08',?,?)");
    add.run(chat_id,'last',stamp,'Third');
    add.run(chat_id,'first',stamp-1,'First');
    const request = {action:'batch',operation:'save',chat_id,incarnation,destination:'inbox',
      items:[{id:'last'},{id:'pdf'},{id:'first'}],note:'Shared note',independent:false};
    const key = token();
    for (const items of [[],[{id:'last'},{id:'last'}],Array.from({length:51},(_,n)=>({id:String(n)})),
      [{id:'last',version:1}],[{id:'pdf',path:'other'}]]) await app.post({...request,items},400);
    await app.post({...request,destination:['inbox']},400);
    const first = await app.post(request,200,key);
    assert(first.results[0].id && first.results[2].id);
    assert.match(first.results[1].error,/Attachment unavailable/);
    const entries = async ()=>(await app.get('/inbox/entries')).entries;
    assert.deepEqual((await entries()).map(e=>e.source.text),['First','Third']);
    await app.post({...request,note:'Changed'},409,key);
    await app.stop();
    db.exec("UPDATE messages SET media_status='saved' WHERE msg_id='pdf'");
    app = await start(dir);
    const again = await app.post(request,200,key);
    assert.equal(again.id,first.id);
    assert.equal(again.results[0].id,first.results[0].id);
    assert.equal(again.results[2].id,first.results[2].id);
    assert(again.results[1].id);
    assert.deepEqual((await entries()).map(e=>e.source.text),['First','Original caption','Third']);
    assert((await entries()).every(e=>e.kind==='snapshot' && e.text==='Shared note'));
    assert.equal(new Set([...again.results,...(await app.post(request)).results].map(r=>r.id)).size,6);
    const dest = await app.post({action:'create-space',name:'Destination'});
    const copy = {action:'batch',operation:'copy',space_id:'inbox',destination:dest,
      items:again.results.map(({id})=>({id,version:1}))};
    const copied = (await app.post(copy)).results;
    assert.deepEqual((await app.get('/'+dest+'/entries')).entries.map(e=>e.source.text),['First','Original caption','Third']);
    const move = {...copy,operation:'move'};
    await app.post({...move,destination:'inbox'},400);
    const before = await readEntry(app,copy.items[0].id);
    const moveKey = token();
    for (let i=0;i<2;i++) assert.deepEqual((await app.post(move,200,moveKey)).results.map(e=>e.id),copy.items.map(e=>e.id));
    const after = await readEntry(app,before.id);
    assert.equal(after.space_id,dest);
    assert.equal(after.link,before.link);
    assert.equal(after.created_at,before.created_at);
    assert((await app.post(copy)).results.every(r=>r.error));
    const del = {action:'batch',operation:'delete',space_id:dest,items:copied.map(({id})=>({id,version:1}))};
    await app.post(del,400);
    const delKey = token();
    for (let i=0;i<2;i++) assert((await app.post({...del,confirm:dest},200,delKey)).results.every(r=>r.id));
    assert.equal((await app.get('/'+dest+'/entries')).count,3);
    assert.equal((await entries()).length,3);
    await app.post(request,200,key);
    assert.equal((await entries()).length,3);
    assert.equal(db.prepare('SELECT count(*) FROM space_assets').pluck().get(),1);
    validateSpaces(db);
    const snapshot = path.join(dir,'batch.sqlite');
    await db.backup(snapshot);
    validator(snapshot);
    const damaged = new Database(snapshot);
    try {
      damaged.prepare("UPDATE space_operations SET batch='{}' WHERE token=?").run(key);
      assert.throws(()=>validateSpaces(damaged,true),/batch receipt/);
      validator(snapshot,false);
    } finally {damaged.close();}
  } finally {db.close();await app.stop();}
});
const fileUrl = (app,id)=>app.url+'/api/spaces/files/'+id;
async function download(app,id,name='Original receipt.pdf') {
  const response = await fetch(fileUrl(app,id));
  assert.equal(response.status,200);
  assert.equal(decodeURIComponent(response.headers.get('content-disposition').split("filename*=UTF-8''")[1]),name);
  assert.equal(response.headers.get('content-type'),'application/pdf');
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(pdf),'all PDF bytes preserved');
}
async function removeEntry(app,id) {
  const {version} = await readEntry(app,id);
  await app.post({action:'delete-entry',entry_id:id,version,confirm:id});
}


async function find(app,params={}) {
  const response=await fetch(app.url+'/api/search?'+new URLSearchParams(params));
  assert.equal(response.status,200);
  const cursor=response.headers.get('X-Next-Cursor');
  assert.equal(response.headers.get('X-Has-More'),cursor?'1':'0');
  const rows=await response.json();
  assert.ok(rows.every(row=>row.result_type && !('raw_message' in row)));
  return {rows,cursor};
}


test('H/I/J: upgrade a milestone 4 backup, validate ownership, note conflicts and rebuilt search across restart',async t=>{
  const dir=await fixture(t), file=filename(dir);
  const old=await start(dir);
  await old.stop();
  const before=new Database(file);
  const chat_id='legacy@s.whatsapp.net', msg_id='document';
  let incarnation;
  try {
    before.exec(beforeUnified);
    before.prepare("INSERT INTO chats(chat_id,display_name,folder_rel_path) VALUES(?,'Reader','Chats/Reader')").run(chat_id);
    incarnation=before.prepare('SELECT incarnation FROM chats WHERE chat_id=?').pluck().get(chat_id);
    before.prepare(`INSERT INTO messages(chat_id,msg_id,year_month,timestamp,media_category,file_name,raw_message,message_pinned)
      VALUES(?,?,'2026-08',?,'Documents','short.pdf',?,1)`).run(chat_id,msg_id,stamp,
        JSON.stringify({documentMessage:{fileName:'Q'.repeat(212)+'OldTail.pdf'}}));
    before.exec(`INSERT INTO space_entries(id,space_id,kind,text,created_at,pinned) VALUES
      ('cl','inbox','checklist','OldTitle',1,1),('copy','inbox','snapshot','OldNote',2,0);
      INSERT INTO checklist_items VALUES('line','cl',0,'OldCompleted',1);
      INSERT INTO space_sources(entry_id,snapshot) VALUES('copy','{"text":"OldSnapshot","timestamp":1}');`);
    validator(file);
  } finally {before.close();}
  const scope={chat_id,incarnation};
  const upgraded=await start(dir);
  let archive;
  const body='NeverInSearch\\nजाँच <b>literal</b>';
  try {
    archive=(await (await fetch(upgraded.url+'/api/chat-context')).json()).scope;
    const send=(data,header='chat-note',route='chat-note')=>fetch(upgraded.url+'/api/'+route,{
      method:'POST',headers:{'Content-Type':'application/json','X-Archive-Action':header},
      body:typeof data==='string'?data:JSON.stringify({...scope,action:'save',body,version:null,...data})});
    const invalid=await send('{"body":"NeverInSearch"');
    assert.equal(invalid.status,400);
    assert.doesNotMatch(await invalid.text(),/NeverInSearch/);
    assert.equal((await send({},'spaces')).status,403);
    assert.equal((await send({},'chat-note','send-text')).status,403);
    assert.equal((await send({space_id:'inbox'})).status,400);
    assert.equal((await send({body:'  '})).status,400);
    assert.equal((await send({incarnation:'expired'})).status,409);
    const saved=await send({});
    assert.equal(saved.status,200);
    const {note}=await saved.json();
    assert.equal(note.body,body);
    assert.equal((await send({body:'stale'})).status,409);
    assert.equal((await send({action:'delete',version:note.version,confirm:'other',body:undefined})).status,400);
    assert.equal((await send({action:'delete',version:'stale',confirm:chat_id,body:undefined})).status,409);
    for (const q of ['OldTitle','OldCompleted','OldTail','OldNote','OldSnapshot'])
      assert.equal((await find(upgraded,{q})).rows.length,1,q);
    assert.equal((await find(upgraded,{q:'NeverInSearch'})).rows.length,0);
    assert.equal((await find(upgraded,{pins:1})).rows.length,2);
  } finally {await upgraded.stop();}
  validator(file);
  const app=await start(dir);
  try {
    const context=await (await fetch(app.url+'/api/chat-context')).json();
    assert.equal(context.scope,archive);
    const result=await fetch(app.url+'/api/chat-note?'+new URLSearchParams(scope));
    assert.equal((await result.json()).note.body,body);
    const [hit]=(await find(app,{q:'OldCompleted'})).rows;
    assert.equal(hit.items[0].checked,1);
    assert.equal((await fetch(app.url+hit.link)).status,200);
  } finally {await app.stop();}
  const check=new Database(file);
  try {
    check.exec("UPDATE chat_notes SET incarnation='orphaned'");
    validator(file,false);
    check.prepare('UPDATE chat_notes SET incarnation=?').run(incarnation);
    check.exec('DROP TRIGGER item_words_insert');
    validator(file,false);
  } finally {check.close();}
});

test('J: typed search seeks both ways across ties, edits, moves and a deleted cursor', async t=>{
  const dir=await fixture(t), app=await start(dir), db=new Database(filename(dir));
  try {
    const other=await app.post({action:'create-space',name:'Other space'});
    const keys=[];
    const ms=stamp*1000;
    db.transaction(()=>{
      const chat=db.prepare('INSERT INTO chats(chat_id,display_name,is_group,folder_rel_path) VALUES(?,?,?,?)');
      chat.run('direct','Direct',0,'Chats/Direct');
      chat.run('team','Group',1,'Groups/Group');
      const message=db.prepare(`INSERT INTO messages(chat_id,msg_id,year_month,timestamp,text_content,from_me,message_pinned)
        VALUES (?,?,'2026-08',?,'ties सपना',?,1)`);
      const word=db.prepare("INSERT INTO messages_fts(chat_id,msg_id,text_content) VALUES(?,?,'ties सपना')");
      const insert=db.prepare("INSERT INTO space_entries(id,space_id,text,created_at,pinned) VALUES(?,'inbox','ties सपना',?,1)");
      for (let i=0;i<93;i++) {
        const id='k'+(100+i);
        const chat=i%2?'team':'direct';
        message.run(chat,id,stamp,i%2);
        word.run(chat,id);
        keys.push('message:'+id);
      }
      for (let i=0;i<103;i++) {
        const id='k'+(100+i);
        insert.run(id,i===0?ms-1:i>100?ms+999:ms);
        keys.splice(i===0?0:keys.length,0,'space:'+id);
      }
    })();
    const collect=async(params,callback)=>{
      const rows=[];
      let cursor;
      do {
        const page=await find(app,{...params,...(cursor?{cursor}:{})});
        if (!cursor && callback) await callback(page.rows);
        rows.push(...page.rows);
        cursor=page.cursor;
        assert.ok(!cursor || page.rows.length===75 && rows.length<500);
      } while (cursor);
      assert.equal(rows.length,new Set(rows.map(r=>r.result_key)).size);
      return rows;
    };
    const labels=rows=>rows.map(r=>r.result_type+':'+(r.msg_id || r.id));
    assert.deepEqual(labels(await collect({scope:'All',q:'ties सप',sort:'oldest'})),keys);
    assert.deepEqual(labels(await collect({pins:1})),keys.toReversed());
    assert.equal((await collect({scope:'groups',pins:1})).length,46);
    assert.equal((await collect({scope:'chats',q:'पना'})).length,47);
    assert.equal((await collect({scope:'spaces',q:'inbox सपना'})).length,103);
    assert.equal((await collect({q:'ties',direction:'out'})).length,46);
    assert.equal((await collect({q:'ties',space_id:'inbox',from_date:'2026-08-15',to_date:'2026-08-15'})).length,103);
    assert.deepEqual(await collect({pins:1,to_date:'2026-08-14'}),[]);
    assert.deepEqual(await collect({pins:1,scope:'groups',chat_id:'direct'}),[]);
    for (const scope of ['chats','groups','spaces','all']) {
      const options=await (await fetch(app.url+'/api/search-options?scope='+scope)).json();
      assert.equal(options.length,({chats:1,groups:1,spaces:2,all:4})[scope]);
      assert.ok(options.every(c=>scope==='all'||scope===(c.space_id?'spaces':c.is_group?'groups':'chats')));
    }
    const changed=await collect({pins:1},async page=>{
      const entry=page.at(-1);
      assert.equal(entry.result_type,'space');
      await removeEntry(app,entry.id);
      await app.post({action:'move-entry',entry_id:'k102',destination:other,version:1});
      await app.post({action:'update-entry',entry_id:'k101',text:'Corrected',version:1});
    });
    assert.deepEqual(labels(changed),keys.toReversed());
    assert.equal(changed.find(r=>r.id==='k102').space_id,other);
    assert.equal(changed.find(r=>r.id==='k101').text,'Corrected');
    assert.equal((await collect({scope:'spaces',q:'ties'})).length,101);
    const ascending=await collect({q:'ties',sort:'oldest'},async page=>{
      const last=page.at(-1);
      assert.equal(last.result_type,'message');
      db.prepare('DELETE FROM messages WHERE rowid=?').run(last._rowid);
    });
    assert.equal(ascending.length,194);
    for (const qs of ['scope=bad','q=x&cursor=bad','q=x&cursor='+Buffer.from('[2,2,4]').toString('base64url'),
      'pins=1&chat_id=x&space_id=inbox','scope=spaces&q='+encodeURIComponent('a '.repeat(33))])
      assert.equal((await fetch(app.url+'/api/search?'+qs)).status,400);
  } finally { db.close(); await app.stop(); }
});

test('J: long originals, hidden completed items, Hindi, links, references, snapshots and annotations',async t=>{
  const dir=await fixture(t),app=await start(dir),db=new Database(filename(dir));
  try {
    const {body}=seed(db,dir,false);
    const name='लेखा-'+('report-'.repeat(28))+'TailMarker.pdf';
    const raw=JSON.parse(db.prepare('SELECT raw_message FROM messages').pluck().get());
    raw.documentMessage.fileName=name;
    raw.documentMessage.contextInfo={quotedMessage:{documentMessage:{fileName:'quoted-never.pdf'}}};
    db.prepare(`UPDATE messages SET raw_message=?,text_content=?`)
      .run(JSON.stringify({ephemeralMessage:{message:{documentWithCaptionMessage:{message:raw}}}}),'भीतर https://test.invalid/report');
    const ref=await app.post(body);
    const copy=await app.post({...body,independent:true});
    const id=await app.post({action:'create-checklist',space_id:'inbox',text:'September',items:[{text:'आवश्यक https://list.invalid'}]});
    const [item]=(await readEntry(app,id)).items;
    await app.post({action:'check-item',entry_id:id,version:1,item_id:item.id,checked:true});
    const lookup=async params=>(await find(app,params)).rows;
    const suffix='ailmark';
    const all=await lookup({q:suffix});
    assert.equal(all.length,3);
    assert.equal(all.find(r=>r.msg_id).document_name,name);
    assert.ok(all.filter(r=>r.id).every(r=>r.source.file.name===name));
    assert.equal((await lookup({category:'Documents',q:'लेखा tail'})).length,3);
    // The snapshot is searchable as soon as it exists. SavedFiles excludes
    // it while the worker is still capturing the independent bytes.
    await until(()=>db.prepare("SELECT 1 FROM space_assets WHERE stage='ready'").get(),'search attachment');
    const saved=await lookup({category:'SavedFiles',q:suffix});
    assert.deepEqual(saved.map(r=>r.msg_id||r.id).sort(),[body.msg_id,ref,copy].sort());
    assert.equal((await lookup({category:'Links'})).length,4);
    assert.equal((await lookup({scope:'spaces',q:'भीतर annotation'})).length,2);
    assert.equal((await lookup({q:'quoted-never'})).length,0);
    const [check]=await lookup({category:'Checklists',q:'वश्य'});
    assert.equal(check.id,id); assert.equal(check.items[0].checked,1);
    const here=async params=>(await app.get('/inbox/entries?'+new URLSearchParams(params))).entries;
    assert.equal((await here({category:'links'})).length,3);
    assert.equal((await here({q:suffix})).length,2);
    assert.equal((await here({q:'आवश्यक'})).length,1);
    for (const q of ['आवश्यक',suffix,'annotation']) {
      const matches=await app.get('?q='+encodeURIComponent(q));
      assert.deepEqual(matches.spaces.map(s=>[s.id,s.matched]),[['inbox','entry']]);
    }
    const scope={chat_id:body.chat_id,incarnation:body.incarnation};
    for (const route of ['messages','chat-matches','recent-media']) {
      const res=await fetch(app.url+'/api/'+route+'?'+new URLSearchParams({...scope,q:suffix}));
      assert.equal(res.status,200);
      const data=await res.json();
      assert.equal(data.total ?? data.length,1);
    }
    db.prepare('UPDATE messages SET raw_message=?,text_content=?').run('{"documentMessage":{"fileName":"renamed.pdf"}}','New caption');
    assert.deepEqual((await lookup({q:suffix})).map(e=>e.id),[copy]);
    assert.deepEqual((await lookup({q:'renamed',scope:'spaces'})).map(e=>e.id),[ref]);
    assert.equal((await lookup({category:'Links'})).length,2);
    await app.post({action:'update-checklist',entry_id:id,version:2,items:[{id:item.id,text:'new value'}]});
    assert.deepEqual(await lookup({q:'आवश्यक'}),[]);
    db.exec('DELETE FROM messages');
    assert.deepEqual(await lookup({q:'renamed'}),[]);
    assert.equal((await lookup({q:'annotation'})).length,2);
    assert.equal((await lookup({q:suffix}))[0].source.file.name,name);
    await download(app,copy,name);
  } finally { db.close(); await app.stop(); }
});

function deleteMessages(app,{chat_id,incarnation,msg_id},ids=[msg_id]){
  return fetch(app.url+'/api/message-delete',{method:'POST',headers:{'Content-Type':'application/json',
    'X-Archive-Action':'message-delete'},body:JSON.stringify({chat_id,incarnation,ids,confirm:chat_id})});
}
for (const removal of ['expire','delete','message deletion']) {
  test('B/E: three intentional group saves share one PDF through source '+removal+' and last-owner cleanup',async t=>{
    const dir = await fixture(t), app = await start(dir), db = new Database(filename(dir));
    try {
      const {body,remote,expire,erase} = seed(db,dir);
      const dest = await app.post({action:'create-space',name:'Receipts'});
      const key = token();
      const a = await app.post({...body,independent:false},200,key);
      assert.equal(await app.post({...body,independent:false},200,key),a);
      const b = await app.post(body), c = await app.post({...body,space_id:dest});
      assert.equal(new Set([a,b,c]).size,3);
      const asset = ()=>db.prepare('SELECT * FROM space_assets').get();
      await until(()=>asset()?.stage==='ready','verified upload');
      assert.equal(db.prepare('SELECT count(*) FROM space_assets').pluck().get(),1);
      const stored = path.join(dir,'drive',asset().remote_path);
      assert.match(asset().remote_path,/^Spaces\/Attachments\/\d{4}\/\d{2}\//);
      assert.ok(fs.readFileSync(stored).equals(pdf));
      assert.equal(fs.existsSync(path.join(dir,'space_outbox',asset().id)),false);
      const link = (await readEntry(app,a)).link;
      assert.equal((await app.get('/inbox/entries')).count,2);
      assert.equal((await app.get('/'+dest+'/entries')).count,1);
      const {chat_id,incarnation,msg_id}=body;
      const pinned=await fetch(app.url+'/api/message-pin',{method:'POST',headers:{'Content-Type':'application/json',
        'X-Archive-Action':'message-pin'},body:JSON.stringify({chat_id,incarnation,msg_id,pinned:true})});
      assert.equal(pinned.status,200);
      await app.post({action:'update-entry',entry_id:c,version:1,pinned:true});
      const pins=async()=>(await find(app,{pins:1,category:'Documents'})).rows;
      assert.deepEqual((await pins()).map(r=>r.result_type),['space','message']);
      if (removal === 'expire') assert.equal((await expire()).messages,1);
      else if(removal==='message deletion'){
        // Local rclone targets have no Drive IDs. Include the last transcript,
        // a local outbox copy and an unrelated file under the same folder.
        db.exec('UPDATE messages SET drive_file_id=NULL');
        const local=remote.replace(path.join(dir,'drive'),path.join(dir,'media_outbox'));
        fs.mkdirSync(path.dirname(local),{recursive:true});
        fs.copyFileSync(remote,local);
        const transcript='Groups/Fixture/Transcripts/WhatsApp Chat - Fixture-2026-08.md';
        const read=()=>fetch(app.url+'/api/transcript?'+new URLSearchParams({chat_id,year_month:'2026-08'}));
        assert.match(await (await read()).text(),/Original caption/);
        const md=path.join(dir,'transcripts',transcript),copy=path.join(dir,'drive',transcript);
        fs.mkdirSync(path.dirname(copy),{recursive:true});
        fs.copyFileSync(md,copy);
        fs.writeFileSync(remote+'.keep','unrelated');
        assert.equal((await deleteMessages(app,body)).status,200);
        assert.equal((await read()).status,404);
        assert.deepEqual(db.prepare('SELECT incarnation,msg_count,saved_media_count,last_message_ts,last_message_preview FROM chats').get(),
          {incarnation,msg_count:0,saved_media_count:0,last_message_ts:0,last_message_preview:''});
        await until(()=>!db.prepare('SELECT 1 FROM inbox_deletions').get(),'message cleanup');
        for(const file of [md,copy,remote,local])assert(!fs.existsSync(file));
        assert.equal(fs.readFileSync(remote+'.keep','utf8'),'unrelated');
        db.exec(`INSERT INTO message_substrings(message_substrings,rank) VALUES('integrity-check',1);
          INSERT INTO messages_fts(messages_fts,rank) VALUES('integrity-check',1)`);
        validateUnifiedIndex(db);
      }
      else await erase(app);
      await until(()=>!fs.existsSync(remote),'actual source removal');
      assert.deepEqual((await pins()).map(r=>r.id),[c]);
      const retained=await fetch(app.url+(await pins())[0].source.file.url);
      assert.equal(retained.status,200);
      assert.ok(Buffer.from(await retained.arrayBuffer()).equals(pdf));
      for (const id of [a,b,c]) {
        const e = await readEntry(app,id);
        assert.equal(e.kind,'snapshot');
        assert.equal(e.original,null);
        assert.equal(e.source.conversation,'Fixture');
        assert.equal(e.source.sender,'Sender');
        assert.equal(e.source.timestamp,stamp);
        assert.equal(e.source.text,'Original caption');
        assert.equal(e.text,body.note);
        await download(app,id);
      }
      await app.post({action:'move-entry',entry_id:a,destination:dest,version:1});
      const version = (await app.get('/'+dest+'/entries')).space.version;
      await app.post({action:'update-space',space_id:dest,version,name:'Renamed'});
      await download(app,a);
      const page = await (await fetch(app.url+link)).text();
      assert.match(page,/Renamed/);
      assert.match(page,/Original receipt.pdf/);
      const d = await app.post({action:'copy-entry',entry_id:a,version:2,destination:'inbox'});
      assert.notEqual((await readEntry(app,d)).link,link);
      await app.post({action:'update-note',entry_id:d,version:1,note:'Different'});
      assert.equal((await readEntry(app,a)).text,body.note);
      assert.equal((await readEntry(app,d)).text,'Different');
      const zip = await fetch(app.url+'/api/spaces/files.zip?ids='+[b,c,d].join(','));
      const bytes = Buffer.from(await zip.arrayBuffer());
      assert.equal(bytes.readUInt32LE(bytes.length-22),0x06054b50);
      assert.equal(bytes.readUInt16LE(bytes.length-12),3);
      let offset = 0;
      for (let i=0;i<3;i++) {
        assert.equal(bytes.readUInt32LE(offset),0x04034b50);
        offset += 30+bytes.readUInt16LE(offset+26)+bytes.readUInt16LE(offset+28);
        assert.ok(bytes.subarray(offset,offset+pdf.length).equals(pdf));
        offset += pdf.length+16;
      }
      await removeEntry(app,a);
      assert.equal((await fetch(app.url+link)).status,404);
      await removeEntry(app,b);
      await download(app,c); await download(app,d);
      const current = (await app.get('/'+dest+'/entries')).space.version;
      await app.post({action:'delete-space',space_id:dest,version:current,confirm:dest});
      assert.equal((await fetch(fileUrl(app,c))).status,404);
      await download(app,d);
      await removeEntry(app,d);
      await until(()=>!asset(),'last owner cleanup');
      assert.equal(fs.existsSync(stored),false);
      assert.equal(await app.post({...body,independent:false},200,key),a);
      assert.equal((await fetch(app.url+link)).status,404);
      validateSpaces(db);
    } finally { db.close(); await app.stop(); }
  });
}

test('D: a direct reference follows edits but cannot bind to a recreated source',async t=>{
  const dir = await fixture(t), app = await start(dir), db = new Database(filename(dir));
  try {
    const {body,erase,remote} = seed(db,dir,false);
    const reference = await app.post(body);
    const independent = await app.post({...body,independent:true});
    assert.equal((await readEntry(app,reference)).kind,'reference');
    await download(app,reference);
    const other = await app.post({action:'copy-entry',entry_id:reference,version:1,destination:'inbox'});
    await removeEntry(app,other);
    await download(app,reference);
    db.exec("UPDATE messages SET text_content='Revised content'");
    assert.equal((await readEntry(app,reference)).source.text,'Revised content');
    assert.equal((await readEntry(app,independent)).source.text,'Original caption');
    assert.equal((await app.get('/inbox/entries?q=revised')).entries.length,1);
    await until(()=>db.prepare("SELECT 1 FROM space_assets WHERE stage='ready'").get(),'snapshot');
    await erase(app);
    assert.equal(db.prepare('SELECT count(*) FROM space_sources WHERE chat IS NOT NULL').pluck().get(),0);
    db.transaction(()=>{
      db.prepare("INSERT INTO chats(chat_id,display_name,folder_rel_path) VALUES(?,'Another','Chats/Another')").run(body.chat_id);
      db.prepare("INSERT INTO messages(chat_id,msg_id,text_content,timestamp,year_month) VALUES(?,'pdf','Replacement',?,'2026-08')").run(body.chat_id,stamp+500);
    }).immediate();
    await app.post(body,404);
    const stale = new URLSearchParams({chat_id:body.chat_id,incarnation:body.incarnation,around_msg_id:body.msg_id});
    assert.equal((await fetch(app.url+'/api/messages?'+stale)).status,409);
    const e = await readEntry(app,reference);
    assert.equal(e.source,null); assert.equal(e.original,null); assert.equal(e.text,body.note);
    assert.equal(e.forwardKey,undefined,'a private annotation alone cannot be forwarded');
    assert.ok((await readEntry(app,independent)).forwardKey);
    const html = await (await fetch(app.url+e.link)).text();
    assert.match(html,/Original unavailable/);assert.doesNotMatch(html,/Revised content|Replacement/);
    assert.equal((await fetch(fileUrl(app,reference))).status,404);
    assert.equal((await app.get('/inbox/entries?q=revised')).entries.length,0);
    assert.equal((await app.get('/inbox/entries?q=receipt')).entries.length,1);
    assert.equal((await app.get('/inbox/entries?q=annotation')).entries.length,2);
    await until(async()=>{
      const job=db.prepare('SELECT attempts,next_try FROM inbox_deletions').get();
      if (job?.attempts && job.next_try>Date.now()) {
        await fetch(app.url+'/api/inbox-cleanup',{method:'POST',headers:{'X-Archive-Action':'retry'}});
      }
      return !fs.existsSync(remote) && !job;
    },'direct cleanup');
    await download(app,independent);
  } finally { db.close(); await app.stop(); }
});

test('C: capture hold, restart, interrupted upload, verified retry and identity-safe cleanup',async t=>{
  const dir = await fixture(t);
  let app = await start(dir);
  const db = new Database(filename(dir));
  try {
    const {body,remote,expire,erase} = seed(db,dir);
    const asset = ()=>db.prepare('SELECT * FROM space_assets').get();
    const key = token();
    db.exec("UPDATE messages SET media_status='pending'");
    await app.post(body,409,key);
    assert.equal(asset(),undefined);
    db.exec("UPDATE messages SET media_status='saved'");
    const bad = Buffer.from(pdf);
    bad[60] ^= 1;
    fs.writeFileSync(remote,bad);
    const id = await app.post(body,200,key);
    const retry = {action:'retry-copy',entry_id:id,version:1};
    await until(()=>asset()?.attempts>0,'failed source verification');
    assert.equal(asset().stage,'capture');
    const pendingEntry = await readEntry(app,id);
    assert.equal(pendingEntry.forwardKey,undefined,'a pending copy cannot forward just the caption');
    const waiting = pendingEntry.source.file;
    assert.equal(waiting.stage,'capture'); assert.equal(waiting.retrying,true); assert.equal(waiting.url,null);
    const savedFiles=async()=>(await find(app,{scope:'spaces',category:'SavedFiles'})).rows.map(r=>r.id);
    assert.deepEqual(await savedFiles(),[],'a pending capture is not a saved file');
    assert.equal((await fetch(fileUrl(app,id))).status,404);
    await erase(app,409);
    const blocked=await deleteMessages(app,body);
    assert.equal(blocked.status,409);
    assert.match((await blocked.json()).error,/Space copy pending/);
    const deferred = await expire();
    assert.equal(deferred.held,1); assert.equal(deferred.messages,0);
    assert.ok(fs.existsSync(remote));
    const backup = path.join(dir,'capture.sqlite');
    await db.backup(backup);
    validator(backup);
    await app.crash(); app = null;
    fs.writeFileSync(remote,pdf);

    // Hold the upload in a synthetic rclone process until its parent is killed.
    // No external configuration or provider is needed.
    const bin = path.join(dir,'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin,'rclone'),`#!/bin/sh
if [ "$1" = copyto ]; then
  touch "$DATA_DIR/transferring"
  while kill -0 "$PPID" 2>/dev/null && [ -e "$DATA_DIR/transferring" ]; do sleep .05; done
fi
exit 1
`,{mode:0o700});
    app = await start(dir,{PATH:bin+':'+process.env.PATH});
    assert.equal(await app.post(body,200,key),id);
    if (asset().stage==='capture') await app.post(retry);
    await until(()=>fs.existsSync(path.join(dir,'transferring')),'interrupted remote copy');
    const local = path.join(dir,'space_outbox',asset().id);
    assert.ok(fs.readFileSync(local).equals(pdf));
    assert.equal(asset().stage,'upload');
    assert.equal(asset().remote_id,null);
    assert.deepEqual(await savedFiles(),[id],'verified staged bytes are searchable before upload');
    assert.equal((await app.get('/inbox/entries')).entries.length,1);
    await download(app,id);
    const range = await fetch(fileUrl(app,id),{headers:{Range:'bytes=3-29'}});
    assert.equal(range.status,206);
    assert.equal(range.headers.get('content-range'),'bytes 3-29/'+pdf.length);
    assert.ok(Buffer.from(await range.arrayBuffer()).equals(pdf.subarray(3,30)));
    assert.equal((await expire()).messages,1);
    assert.ok(!fs.existsSync(remote));
    await app.crash(); app=null;
    fs.unlinkSync(path.join(dir,'transferring'));
    app = await start(dir,{PATH:bin+':'+process.env.PATH});
    await until(()=>fs.existsSync(path.join(dir,'transferring')),'automatic resumption after crash');
    fs.unlinkSync(path.join(dir,'transferring'));
    await until(()=>asset()?.attempts>0,'durable upload retry');
    await download(app,id);
    assert.ok(fs.readFileSync(local).equals(pdf));
    await app.stop(); app=null;
    // A database-only restore cannot promise an upload if its staging file
    // is missing. A same-size replacement must fail verification too.
    const pending = path.join(dir,'pending.sqlite');
    await db.backup(pending);
    validator(pending);
    const restored = await fixture(t);
    await mkdir(path.dirname(filename(restored)),{recursive:true});
    await copyFile(pending,filename(restored));
    const partial = await start(restored);
    try {
      const missing = (await readEntry(partial,id)).source.file;
      assert.equal(missing.stage,'unavailable');assert.equal(missing.url,null);
      assert.equal((await fetch(fileUrl(partial,id))).status,404);
      const replacement = path.join(restored,'space_outbox',asset().id);
      fs.writeFileSync(replacement,bad);
      await partial.post(retry);
      const db2 = new Database(filename(restored));
      try {
        await until(()=>db2.prepare('SELECT attempts FROM space_assets').pluck().get()>asset().attempts,'corrupt restored bytes held');
        assert.equal((await readEntry(partial,id)).source.file.url,null);
        assert.ok(fs.readFileSync(replacement).equals(bad));
      } finally {db2.close();}
    } finally {await partial.stop();}
    app = await start(dir);
    assert.equal(await app.post(body,200,key),id);
    if (asset().stage==='upload') await app.post(retry);
    await until(()=>asset()?.stage==='ready','completed retry');
    await download(app,id);
    assert.equal(fs.existsSync(local),false);
    const stored = path.join(dir,'drive',asset().remote_path);
    fs.renameSync(stored,stored+'.held');
    assert.equal((await fetch(fileUrl(app,id))).status,503);
    await removeEntry(app,id);
    await until(()=>asset()?.attempts>0,'missing remote identity held');
    assert.equal(asset().stage,'cleanup');
    assert.equal(asset().removing,0);
    fs.writeFileSync(stored,pdf); // same bytes and name, different physical identity
    const retryCleanup = async()=>{
      db.exec('UPDATE space_assets SET next_try=0');
      await app.post({action:'create-entry',space_id:'inbox',text:'Wake worker'});
    };
    await retryCleanup();
    await until(()=>asset()?.attempts>1,'conflicting remote identity held');
    assert.ok(fs.readFileSync(stored).equals(pdf));
    assert.ok(fs.readFileSync(stored+'.held').equals(pdf));
    fs.renameSync(stored,stored+'.other');
    fs.renameSync(stored+'.held',stored);
    await retryCleanup();
    await until(()=>!asset(),'verified last-owner cleanup');
    assert.equal(fs.existsSync(stored),false);
    assert.ok(fs.readFileSync(stored+'.other').equals(pdf));
    validateSpaces(db);
  } finally {
    fs.rmSync(path.join(dir,'transferring'),{force:true});
    db.close(); await app?.stop();
  }
});

test('C: Drive listings must resolve one exact parent chain and the recorded file ID and digest',async()=>{
  const id = '12345678-1234-1234-1234-123456789abc';
  const asset = {id,remote_path:'Spaces/Attachments/2026/12/'+id,parent_id:'month',remote_id:'saved',md5:hash(pdf),size:pdf.length};
  const listings = {root:[{Path:'Spaces',IsDir:true,ID:'spaces'}],spaces:[{Path:'Attachments',IsDir:true,ID:'assets'}],
    assets:[{Path:'2026',IsDir:true,ID:'year'}],year:[{Path:'12',IsDir:true,ID:'month'}],
    month:[{Path:id,ID:'saved',IsDir:false,Size:pdf.length,Hashes:{md5:asset.md5}}]};
  const remote = spaceRemote('fixture:Root',async(cmd,args)=>{
    assert.equal(cmd,'rclone'); assert.equal(args[0],'lsjson');
    const parent = args[1]==='fixture:Root'?'root':args[args.indexOf('--drive-root-folder-id')+1];
    return {stdout:JSON.stringify(listings[parent])};
  });
  const valid = await remote.verify(asset);
  assert.equal(valid.target,'fixture:'+id);
  assert.deepEqual(valid.flags,['--drive-root-folder-id','month','--drive-skip-shortcuts']);
  const original = listings.month[0];
  for (const files of [[],[original,original],[{...original,OrigID:'shortcut'}],[{...original,ID:'changed'}],
    [{...original,ID:null}],[{...original,Size:1}],[{...original,Hashes:{md5:'bad'}}],[{...original,Hashes:{}}]]) {
    listings.month = files;
    await assert.rejects(remote.verify(asset),/verification/);
  }
  listings.month = [original];
  listings.root.push({Path:'SPACES',ID:'other',IsDir:true});
  await assert.rejects(remote.verify(asset),/verification/);
  listings.root.pop();
  listings.year = [];
  await assert.rejects(remote.verify(asset,true),/verification/);
});

test('C/E: standalone upload, replay, MIME, byte ranges, owner validation and backup restoration',async t=>{
  const dir = await fixture(t);
  const app = await start(dir);
  const db = new Database(filename(dir));
  try {
    const meta = {space_id:'inbox',name:'Synthetic रिपोर्ट.pdf',mime:'application/pdf',caption:'File annotation'};
    const key = token();
    function upload(changes={},data=pdf,headers={}) {
      return fetch(app.url+'/api/spaces/upload',{method:'POST',body:data,headers:{
        'X-Archive-Operation':key,'X-Archive-Action':'spaces','Content-Type':'application/octet-stream',
        'X-Space-File':encodeURIComponent(JSON.stringify({...meta,...changes})),...headers}});
    }
    assert.equal((await upload({},pdf,{'X-Archive-Action':'send'})).status,403);
    assert.equal((await upload({},pdf,{Origin:'https://external.invalid'})).status,403);
    assert.equal((await upload({name:'../escape'})).status,400);
    assert.equal((await upload({name:'..'})).status,400);
    assert.equal((await upload({path:'Chats/other'})).status,400);
    assert.equal((await upload({name:'unsafe\rname'})).status,400);
    assert.equal((await upload({mime:'unsafe'})).status,400);
    assert.equal((await upload({space_id:'missing'})).status,404);
    assert.equal((await upload({},Buffer.alloc(0))).status,400);
    await app.post({action:'upload-file',space_id:'inbox',path:'/etc/hosts'},400);
    assert.equal((await upload({reply_to:'missing'})).status,404);
    await until(()=>!db.prepare('SELECT 1 FROM space_assets').get(),'rolled back upload cleanup');
    assert.deepEqual(fs.readdirSync(path.join(dir,'space_outbox')),[]);
    assert.equal((await app.get('/inbox/entries')).entries.length,0);
    const first = await upload();
    assert.equal(first.status,200);
    const {id,stage} = await first.json();
    assert.equal(stage,'upload');
    assert.equal((await (await upload()).json()).id,id);
    assert.equal((await upload({},Buffer.from('changed'))).status,409);
    assert.equal((await app.get('/inbox/entries')).entries.length,1);
    const e = await readEntry(app,id);
    assert.equal(e.kind,'attachment');
    assert.equal(e.source.file.name,meta.name);
    assert.equal(e.text,meta.caption);
    assert.equal((await app.get('/inbox/entries?category=documents&q='+encodeURIComponent('रिपोर्ट'))).entries[0].id,id);
    assert.equal((await app.get('/inbox/entries?category=media')).entries.length,0);
    await app.post({action:'update-entry',entry_id:id,version:1,text:'Changed caption'});
    const asset = ()=>db.prepare('SELECT * FROM space_assets').get();
    await until(()=>asset()?.stage==='ready','independent file upload');
    const head = await fetch(fileUrl(app,id),{method:'HEAD'});
    assert.equal(head.status,200);
    assert.equal(head.headers.get('content-length'),String(pdf.length));
    const part = await fetch(fileUrl(app,id)+'?inline=1',{headers:{Range:'bytes=-14'}});
    assert.equal(part.status,206);
    assert.match(part.headers.get('content-disposition'),/^inline/);
    assert.ok(Buffer.from(await part.arrayBuffer()).equals(pdf.subarray(-14)));
    assert.equal((await fetch(fileUrl(app,id),{headers:{Range:'bytes=300000-'}})).status,416);
    assert.equal((await fetch(app.url+'/api/spaces/files.zip?ids=inbox')).status,404);
    const backup = path.join(dir,'backup.sqlite');
    await db.backup(backup);
    validator(backup);
    const restored = await fixture(t);
    await mkdir(path.dirname(filename(restored)),{recursive:true});
    await copyFile(backup,filename(restored));
    // Preserve the same fixture remote to verify its original recorded file identity.
    fs.renameSync(path.join(dir,'drive'),path.join(restored,'drive'));
    const restarted = await start(restored);
    try {
      assert.equal((await readEntry(restarted,id)).text,'Changed caption');
      assert.equal((await restarted.get('/inbox/entries?q=caption')).entries[0].id,id);
      assert.equal((await fetch(restarted.url+e.link)).status,200);
      const result = await fetch(fileUrl(restarted,id));
      assert.equal(result.status,200);assert.ok(Buffer.from(await result.arrayBuffer()).equals(pdf));
    } finally {await restarted.stop();}
    const damaged = new Database(backup);
    try {
      // These corruptions all preserve SQLite integrity and foreign keys. A
      // different asset path or a job that can never run must fail preflight.
      for (const change of [
        "remote_path='Spaces/Attachments/2026/12/12345678-1234-1234-1234-123456789abc'",
        "remote_id=''", "parent_id=''", "md5=''",
        "stage='upload',next_try='unscheduled'",
        "stage='capture',remote_id=NULL,parent_id=NULL,attempted=0,local_stamp=NULL",
        "stage='cleanup'"
      ]) {
        damaged.exec("BEGIN; UPDATE space_assets SET "+change);
        assert.throws(()=>validateSpaces(damaged,true),/Invalid Space asset/,change);
        damaged.exec('ROLLBACK');
      }
      damaged.exec("UPDATE space_assets SET remote_id=''");
      validator(backup,false);
    } finally {damaged.close();}
  } finally { db.close(); await app.stop(); }
});

test('D: You (Notes) defaults to references, source removal preserves only the personal note',async t=>{
  const dir = await fixture(t),app = await start(dir),db = new Database(filename(dir));
  try {
    const {body,remote} = seed(db,dir,false);
    db.exec("UPDATE chats SET display_name='You (Notes)'; UPDATE messages SET from_me=1");
    const ref = await app.post(body);
    const copy = await app.post({...body,independent:true});
    const saved = await readEntry(app,ref);
    assert.equal(saved.kind,'reference'); assert.equal(saved.source.sender,'You');
    assert.equal(saved.source.conversation,'You (Notes)');
    await until(()=>db.prepare("SELECT 1 FROM space_assets WHERE stage='ready'").get(),'self-chat upload');
    assert.equal((await app.get('/inbox/entries?category=documents')).entries.length,2);
    db.exec('UPDATE messages SET revoked_at=1');
    assert.equal((await readEntry(app,ref)).source,null);
    assert.equal((await app.get('/inbox/entries?category=documents')).entries.length,1);
    await app.post({...body,independent:true},404);
    await app.post({action:'update-note',entry_id:ref,version:1,note:'Retained'});
    assert.equal((await readEntry(app,ref)).text,'Retained');
    assert.equal((await readEntry(app,copy)).original,null);
    await download(app,copy);
    await removeEntry(app,ref); await removeEntry(app,copy);
    await until(()=>!db.prepare('SELECT 1 FROM space_assets').get(),'last independent file removed');
    assert.ok(fs.readFileSync(remote).equals(pdf));
  } finally {db.close(); await app.stop();}
});

test('C: Drive accepts an upload or removal just before a lost acknowledgement and restart',async t=>{
  const dir = await fixture(t);
  const journal = path.join(dir,'jobs.sqlite');
  const remote = 'fixture:Root';
  const tree = new Map([[remote,[]]]);
  let transfers = 0, removals = 0, file, db, worker;
  const exec = async(cmd,args)=>{
    assert.equal(cmd,'rclone');
    const parent = args.includes('--drive-root-folder-id') ? args[args.indexOf('--drive-root-folder-id')+1] : remote;
    const children = tree.get(parent);
    const base = parent===remote ? remote+'/' : 'fixture:';
    switch (args[0]) {
      case 'lsjson':
        assert.equal(args[1],parent===remote ? remote : 'fixture:');
        return {stdout:JSON.stringify(children)};
      case 'mkdir': {
        const name = args[1].slice(base.length);
        const id = 'folder-'+tree.size;
        children.push({IsDir:true,Path:name,ID:id});
        tree.set(id,[]);
        return {};
      }
      case 'copyto':
        assert.ok(args.includes('--immutable') && args.includes('--checksum') && args.includes('--drive-skip-shortcuts'));
        assert.ok(fs.readFileSync(args[1]).equals(pdf));
        assert.equal(args[2],base+path.basename(args[1]));
        assert.equal(children.length,0);
        transfers++;
        file = {IsDir:false,Path:path.basename(args[1]),ID:'saved',Size:pdf.length,Hashes:{md5:hash(pdf)}};
        children.push(file);
        throw Error('Upload response lost');
      case 'deletefile':
        assert.equal(args[1],base+file.Path);
        assert.ok(args.includes('--drive-skip-shortcuts'));
        assert.equal(children.length,1);
        assert.equal(file.ID,'saved');
        removals++;
        children.pop();
        throw Error('Removal response lost');
      default: throw Error('Unexpected storage action');
    }
  };
  function restart() {
    db?.close();
    const connection = db = new Database(journal);
    db.pragma('journal_mode=WAL');
    db.exec('CREATE TABLE IF NOT EXISTS messages(drive_file_id TEXT)');
    migrateSpaces(db);
    db.exec('UPDATE space_assets SET next_try=0');
    worker = spaceStorage({db,dir,remote,exec,serial:async fn=>fn(),stopping:()=>!connection.open,notify:()=>{}});
    worker.start({});
  }
  const asset = ()=>db.prepare('SELECT * FROM space_assets').get();
  const wake = ()=>{db.exec('UPDATE space_assets SET next_try=0'); worker.kick();};
  try {
    restart();
    const input = path.join(dir,'selected');
    fs.writeFileSync(input,pdf);
    const id = worker.reserve({path:input,sha256:hash(pdf,'sha256','base64'),md5:hash(pdf),size:pdf.length});
    db.transaction(()=>{
      worker.adopt(id);
      db.exec("INSERT INTO space_entries(id,space_id,kind,text,created_at) VALUES('owner','inbox','attachment','',1)");
      db.prepare('INSERT INTO space_sources(entry_id,snapshot,asset) VALUES(?,?,?)')
        .run('owner',JSON.stringify({file:{name:'Receipt.pdf',category:'Documents',mime:'application/pdf'}}),id);
    })();
    await until(()=>asset()?.attempts===1,'lost acknowledgement persisted');
    const staged = path.join(dir,'space_outbox',id);
    assert.ok(fs.readFileSync(staged).equals(pdf));
    assert.equal(asset().stage,'upload');
    assert.equal(asset().remote_id,null);
    assert.equal(transfers,1);
    file.Hashes.md5='wrong';
    restart();
    await until(()=>asset()?.attempts===2,'bad remote digest rejected');
    assert.ok(fs.readFileSync(staged).equals(pdf));
    file.Hashes.md5=hash(pdf);
    wake();
    await until(()=>asset()?.stage==='ready','verified existing upload');
    assert.equal(transfers,1);
    assert.equal(asset().remote_id,'saved');
    assert.equal(fs.existsSync(staged),false);
    validateSpaces(db);
    db.exec("DELETE FROM space_entries WHERE id='owner'");
    file.ID='different';
    wake();
    await until(()=>asset()?.attempts===1,'remote replacement retained');
    assert.equal(removals,0);
    file.ID='saved';
    wake();
    await until(()=>asset()?.attempts===2,'lost removal acknowledgement persisted');
    assert.equal(asset().removing,1);
    restart();
    await until(()=>!asset(),'confirmed missing after issued removal');
    assert.equal(removals,1);
    validateSpaces(db);
  } finally {db?.close();}
});

test('C: missing staged bytes renew the source hold and recover from the verified original',async t=>{
  const dir = await fixture(t);
  const bin = path.join(dir,'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync('/bin/false',path.join(bin,'rclone'));
  let app = await start(dir,{PATH:bin+':'+process.env.PATH});
  const db = new Database(filename(dir));
  try {
    const {body,expire,erase,remote} = seed(db,dir);
    const asset = ()=>db.prepare('SELECT * FROM space_assets').get();
    const id = await app.post(body);
    await until(()=>asset()?.stage==='upload' && asset().attempts>0,'verified local copy with failed upload');
    await app.crash(); app=null;
    const saved = asset();
    fs.unlinkSync(path.join(dir,'space_outbox',saved.id));
    db.prepare('UPDATE space_assets SET next_try=?').run(Date.now()+60000);
    db.prepare("INSERT INTO messages(chat_id,msg_id,year_month,timestamp,text_content) VALUES(?,'older','2026-08',?,'Expired')").run(body.chat_id,stamp-1);
    app = await start(dir);
    assert.equal((await readEntry(app,id)).source.file.stage,'unavailable');
    assert.equal((await expire(stamp)).messages,1,'an older unrelated message still expires');
    assert.equal((await expire()).held,1);
    await erase(app,409);
    assert.ok(fs.readFileSync(remote).equals(pdf));
    await app.post({action:'retry-copy',entry_id:id,version:1});
    await until(()=>asset()?.stage==='ready','recovered verified bytes');
    assert.equal(asset().id,saved.id);
    assert.equal((await expire()).messages,1);
    assert.ok(!fs.existsSync(remote));
    await download(app,id);
  } finally {db.close(); await app?.stop();}
});
