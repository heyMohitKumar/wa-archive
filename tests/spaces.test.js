import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {randomBytes} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {mkdtemp, rm, mkdir, copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {migrateSpaces, validateSpaces} from '../spaces.js';

const root = new URL('..',import.meta.url);
const token = () => randomBytes(16).toString('hex');
const filename = dir => path.join(dir,'db','archive.sqlite');
async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(),'archive-spaces-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
}
async function start(dir) {
  const child = spawn(process.execPath,['server.js'],{cwd:root,stdio:['ignore','pipe','inherit'],
    env:{...process.env,PORT:'0',WA_SKIP_SOCKET:'1',DATA_DIR:dir,RCLONE_CONFIG:'/dev/null',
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
    if (status === 200) return (await r.json()).id;
  }
  return {url,get,post,stop:async () => {child.kill(); assert.equal((await exited)[0],0);}};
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
    db.exec(`DROP TABLE checklist_items; DROP TABLE space_entries; DROP TABLE spaces; DROP TABLE space_operations;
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
    db.exec("DROP TABLE checklist_items; DROP INDEX spaces_hashtag; ALTER TABLE spaces DROP COLUMN hashtag; INSERT INTO space_entries(id,space_id,text,created_at) VALUES('old','inbox','Legacy',1)");
    validateSpaces(db,true);
    migrateSpaces(db);
    migrateSpaces(db);
    validateSpaces(db);
    assert.deepEqual(db.prepare('SELECT id,text,kind FROM space_entries').get(),{id:'old',text:'Legacy',kind:'text'});
  } finally { db.close(); }
});
