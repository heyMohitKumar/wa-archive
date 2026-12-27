import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import DB from 'better-sqlite3';
import {mediaName} from '../archive-utils.js';
import {driveInventory,driveFolders,mergeDirectoryRecursive,publish,installStorage,workSet,storageJobs,validMedia} from '../archive-storage.js';

test('Drive directory identity comes from the exact parent entry, never the synthetic --stat root',async()=>{
  const roots=['Chats/A [01]','Chats/Foo (+123)'];
  const source={Path:'A [01]',IsDir:true,ID:'original'};
  const dst={Path:'Foo (+123)',IsDir:true,ID:'new'};
  const lookup=(entries,expected='original')=>driveFolders(async(cmd,args)=>{
    assert.equal(cmd,'rclone');
    assert.deepEqual(args.slice(0,2),['lsjson','drive:Archive/Chats']);
    assert.ok(!args.includes('--stat'));
    return {stdout:JSON.stringify(entries)};
  },'drive:Archive',roots,expected);
  assert.deepEqual(await lookup([source,{...source,Path:'A 0'}]),['original',null]);
  assert.deepEqual(await lookup([dst]),[null,'new']);
  assert.deepEqual(await lookup([dst,source]),['original','new']);
  await assert.rejects(lookup([]),{code:'FOLDER_ID_MISMATCH'});
  await assert.rejects(lookup([source],'other'),{code:'FOLDER_ID_MISMATCH'});
  for(const extra of [source,{...source,ID:'other'},{...dst,IsDir:false},{...dst,OrigID:'shortcut'},{...dst,ID:null}])
    await assert.rejects(lookup([source,extra]),{code:'AMBIGUOUS_FOLDER'});
  await assert.rejects(driveFolders(async()=>{throw Error('offline');},'drive:Archive',roots),/offline/);
});

test('Drive duplicate roots, conflicting versions and shortcuts cannot win by listing order',()=>{
  const entries=[
    {Path:'Chats/D',ID:'1',IsDir:true},{Path:'Chats/D',ID:'2',IsDir:true},
    {Path:'Chats/E/Transcripts/a.md',Hashes:{md5:'one'}},
    {Path:'Chats/E/Transcripts/a.md',Hashes:{md5:'two'}},
    {Path:'Groups/F/Media',ID:'3',OrigID:'4',IsDir:true}
  ];
  for(const list of [entries,[...entries].reverse()]){
    const inventory=driveInventory(list);
    assert.deepEqual(inventory.counts,{duplicateFolders:1,duplicateFiles:1,divergent:1});
    assert.ok(inventory.unsafe('Chats/D/Media/Photos/a.jpg'));
    assert.ok(inventory.anchored('Chats/D','1'));
    assert.ok(!inventory.anchored('Chats/D','unrelated'));
    assert.ok(inventory.treeUnsafe('Chats/E'));
    assert.ok(!inventory.unsafe('Chats/E/Transcripts/b.md'));
    assert.ok(inventory.unsafe('Groups/F/Media/Photos/2026-12/test.jpg'));
    assert.ok(!inventory.unsafe('Chats/Different/Media/test.jpg'));
  }
});

function temp(t){
  const p=fs.mkdtempSync(path.join(os.tmpdir(),'wa-test-'));
  t.after(()=>fs.rmSync(p,{force:true,recursive:true}));
  return p;
}
test('same suffix, different chat or message, long Indic clusters and extension injection',()=>{
  const label='2026-12-12 1000 from '+'ગુજરાતી हिंदी 👨‍👩‍👧‍👦 '.repeat(30);
  const a=mediaName(label,'one','aaa123456','xlsx');
  assert.notEqual(a,mediaName(label,'one','bbb123456','xlsx'));
  assert.notEqual(a,mediaName(label,'two','aaa123456','xlsx'));
  assert.ok(Buffer.byteLength(a)<=240&&a.endsWith('.xlsx'));
  assert.ok(!mediaName(label,'one','abc','/../../file').includes('/'));
  assert.ok(validMedia('Chats/Foo/Media/Photos/2026-12/a..b.jpg'));
  assert.ok(!validMedia('Chats/Foo/Media/../../db/archive.sqlite'));
});
test('failed merge leaves both copies; repeated identical merge safely deduplicates',t=>{
  const base=temp(t),src=base+'/old',dst=base+'/new';
  for(const p of [src,dst])fs.mkdirSync(p+'/sub',{recursive:true});
  const a=src+'/sub/file',b=dst+'/sub/file';
  fs.writeFileSync(a,'first');fs.writeFileSync(b,'other');
  assert.throws(()=>mergeDirectoryRecursive(src,dst),/retained/);
  assert.equal(fs.readFileSync(a,'utf8'),'first');
  assert.equal(fs.readFileSync(b,'utf8'),'other');
  fs.writeFileSync(b,'first');
  mergeDirectoryRecursive(src,dst);mergeDirectoryRecursive(src,dst);
  assert.ok(!fs.existsSync(src));assert.equal(fs.readFileSync(b,'utf8'),'first');
});
test('cross-device copy failure, symlink and write failure preserve original',t=>{
  const root=temp(t),a=root+'/a',b=root+'/b';
  fs.writeFileSync(a,'content');fs.symlinkSync(a,b);
  assert.throws(()=>publish(a,b));fs.unlinkSync(b);
  t.mock.method(fs,'linkSync',()=>{throw Object.assign(Error(),{code:'EXDEV'});});
  t.mock.method(fs,'copyFileSync',()=>{throw Object.assign(Error(),{code:'ENOSPC'});});
  assert.throws(()=>publish(a,b),{code:'ENOSPC'});
  assert.equal(fs.readFileSync(a,'utf8'),'content');assert.ok(!fs.existsSync(b));
});
function fixture(t){
  const root=temp(t),file=root+'/db';
  let db=new DB(file);
  db.exec(`CREATE TABLE chats(chat_id PRIMARY KEY,incarnation,folder_rel_path);
    CREATE TABLE messages(chat_id,msg_id,year_month,file_name,media_rel_path,media_status,drive_file_id,sender_jid,sender_name,from_me);
    CREATE TABLE messages_fts(chat_id,msg_id,file_name);
    INSERT INTO chats VALUES('a','one','Chats/New')`);
  installStorage(db);
  db.exec(`INSERT INTO messages(chat_id,msg_id,year_month,file_name,media_rel_path,media_status,drive_file_id)
    VALUES('a','m','2026-12','a.jpg','Chats/New/Media/Photos/a.jpg','saved','id')`);
  t.after(()=>db.close());
  return {root,get db(){return db;},restart(){db.close();db=new DB(file);installStorage(db);}};
}
test('dirty work, upload work and rollback survive database reopen',t=>{
  const f=fixture(t);
  const work=k=>workSet(f.db,k);
  work('upload').add('sample');
  assert.throws(()=>f.db.transaction(()=>{work('dirty').delete('a|||2026-12');throw Error('rollback');})());
  f.restart();
  assert.deepEqual([...work('dirty')],['a|||2026-12']);
  assert.deepEqual([...work('upload')],['sample']);
});
for(const failure of ['offline','before move','after move','different destination','missing both','changed ID']){
  test(`interrupted remote file rename: ${failure}`,async t=>{
    const f=fixture(t);
    const row=()=>f.db.prepare('SELECT * FROM messages').get();
    const before=row().media_rel_path,after=before.replace('a.jpg','b.jpg');
    let fault=failure;
    const files=new Map([['drive/'+before,'original']]);
    if(fault==='different destination')files.set('drive/'+after,'another');
    if(fault==='missing both')files.clear();
    async function remote(cmd,[verb,p,dst]){
      if(fault==='offline')throw Error('offline');
      if(verb==='moveto'){
        if(fault==='before move')throw Error('timeout');
        files.set(dst,files.get(p));files.delete(p);
        if(fault==='after move')throw Error('crash');
        return;
      }
      if(!files.has(p))throw Object.assign(Error('absent'),{code:4});
      return {stdout:JSON.stringify({ID:fault==='changed ID'?'unrelated':'id',Size:10,Hashes:{md5:files.get(p)}})};
    }
    const jobs=()=>storageJobs({db:f.db,outbox:f.root,exec:remote,remote:'drive',notify(){}});
    jobs().file(row(),'b.jpg');
    await assert.rejects(jobs().drain('a'));
    assert.equal(row().media_rel_path,before);assert.ok(jobs().has('a'));
    if(failure==='different destination')assert.equal(files.get('drive/'+after),'another');
    f.restart();fault=null;
    if(failure==='different destination')files.delete('drive/'+after);
    if(!files.size)files.set('drive/'+before,'original');
    await jobs().drain('a');await jobs().drain('a');
    assert.equal(row().media_rel_path,after);assert.equal(files.get('drive/'+after),'original');
    assert.ok(!jobs().has('a'));
  });
}
test('folder local commit, offline, process restart, then stale incarnation fence',async t=>{
  const f=fixture(t),src='Chats/Old',dst='Chats/New';
  const jobs=()=>storageJobs({db:f.db,outbox:f.root+'/box',transcripts:f.root+'/md',
    dirty:workSet(f.db,'dirty'),changed:workSet(f.db,'upload')});
  fs.mkdirSync(f.root+'/box/'+src,{recursive:true});
  fs.writeFileSync(f.root+'/box/'+src+'/x','hello');
  jobs().folder('a',src,dst,'Old','New');
  await assert.rejects(jobs().drain('a',()=>{throw Error('offline');}));
  f.restart();
  assert.equal(fs.readFileSync(f.root+'/box/'+dst+'/x','utf8'),'hello');
  f.db.exec("UPDATE chats SET incarnation='two'");
  await assert.rejects(jobs().drain('a'),/generation/);
  assert.ok(jobs().has('a'));
});
