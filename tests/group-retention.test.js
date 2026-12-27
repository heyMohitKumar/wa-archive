import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import DB from 'better-sqlite3';
import {driveInventory,workSet,fileDigest} from '../archive-storage.js';
import {groupCutoff,expiredGroupMessage,groupRetention} from '../group-retention.js';

const chat='123@g.us',cut=Date.parse('2026-10-14T00:00:00+05:30')/1000;
const media='Groups/Team/Media/Photos/old.jpg',month='Groups/Team/Transcripts/WhatsApp Chat - Team-2026-09.md';
test('two calendar months in India, including leap year and exact boundary',()=>{
  for(const [now,day] of [['2024-04-30','2024-02-29'],['2026-04-30','2026-02-28'],
    ['2026-01-31','2025-11-30'],['2026-12-14','2026-10-14']]){
    const midnight=Date.parse(now+'T00:00:00+05:30');
    assert.equal(groupCutoff(midnight),Date.parse(day+'T00:00:00+05:30')/1000);
    assert.equal(groupCutoff(midnight+86399999),groupCutoff(midnight));
  }
  assert.ok(expiredGroupMessage(chat,cut-1,cut));
  assert.ok(expiredGroupMessage(chat,(cut-1)*1000,cut));
  for(const stamp of [0,null,undefined,cut,cut+1])assert.equal(expiredGroupMessage(chat,stamp,cut),false);
  assert.equal(expiredGroupMessage('123@s.whatsapp.net',cut-1,cut),false);
});

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'group-retention-'));
  const db=new DB(path.join(root,'fixture.sqlite'));
  t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
  db.exec(`CREATE TABLE chats(chat_id PRIMARY KEY,is_group,incarnation,folder_rel_path,drive_folder_id,display_name,msg_count,last_message_ts,last_message_preview);
    CREATE TABLE messages(chat_id,msg_id,timestamp,year_month,media_rel_path,drive_file_id,media_status,PRIMARY KEY(chat_id,msg_id));
    CREATE VIRTUAL TABLE messages_fts USING fts5(chat_id UNINDEXED,msg_id UNINDEXED,text_content);
    CREATE TABLE wa_delivery(chat,id); CREATE TABLE pending_mutations(chat,id);
    CREATE TABLE storage_jobs(chat); CREATE TABLE archive_rename_jobs(jid);
    CREATE TABLE archive_work(kind,k,PRIMARY KEY(kind,k));
    INSERT INTO chats VALUES('${chat}',1,'first','Groups/Team','folder','Team',3,${cut},'fresh'),
      ('private',0,'other','Chats/Other','other','Other',1,1,'private');
    INSERT INTO messages VALUES('${chat}','photo',${cut-2000000},'2026-09','${media}','image','saved'),
      ('${chat}','text',${cut-1},'2026-10',NULL,NULL,'saved'),
      ('${chat}','keep',${cut},'2026-10',NULL,NULL,'saved'),
      ('private','photo',1,'1970-01',NULL,NULL,'saved');
    INSERT INTO messages_fts SELECT chat_id,msg_id,msg_id FROM messages;
    INSERT INTO wa_delivery SELECT chat_id,msg_id FROM messages;
    INSERT INTO pending_mutations SELECT * FROM wa_delivery;`);
  const files=[{Path:'Groups/Team',ID:'folder',IsDir:true}];
  for(const [p,id] of [[media,'image'],[month,'transcript']]){
    const f=path.join(root,p);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,id);
    files.push({Path:p,ID:id,Hashes:{md5:fileDigest(f,'md5')}});
  }
  const calls=[];
  const opts={db,transcripts:root,outbox:root,tmp:root,remote:'fake:root',inventory:async()=>driveInventory(files),
    notify:id=>assert.equal(id,chat),flush:async()=>{},exec:async(cmd,args)=>{
      assert.equal(cmd,'rclone');assert.deepEqual(args.slice(0,3),['delete','fake:root','--files-from-raw']);
      const paths=fs.readFileSync(args[3],'utf8').trimEnd().split('\n');calls.push(paths);
      for(const p of paths){
        assert.ok([media,month].includes(p));
        const i=files.findIndex(x=>x.Path===p);assert.ok(i>0);files.splice(i,1);
      }
    }};
  return {db,files,opts,calls,root};
}
test('only expired group rows, receipts, FTS and fully expired month leave; mixed month is rebuilt',async t=>{
  const {db,opts,calls,root}=fixture(t),worker=groupRetention(opts);
  assert.deepEqual(await worker.run(cut),{messages:2,media:1,months:1,rewritten:1,held:0});
  assert.deepEqual(calls.flat().sort(),[media,month].sort());
  for(const p of [media,month])assert.equal(fs.existsSync(path.join(root,p)),false);
  for(const table of ['messages','messages_fts','wa_delivery','pending_mutations']){
    const ids=table.startsWith('messages')?'chat_id,msg_id':'chat,id';
    assert.deepEqual(db.prepare(`SELECT ${ids} FROM ${table} ORDER BY 1`).raw().all(),[[chat,'keep'],['private','photo']]);
  }
  assert.deepEqual([...workSet(db,'dirty')],[chat+'|||2026-10']);
  assert.equal((await worker.run(cut)).messages,0);assert.equal(calls.length,1);
});
test('restart after failed Drive delete rechecks replacement, chat generation and hash',async t=>{
  const {opts,files,calls,db}=fixture(t);
  await assert.rejects(groupRetention({...opts,exec:async()=>{throw Error('offline');}}).run(cut),/offline/);
  const retry=groupRetention(opts);assert.equal(retry.pending(),2);
  db.exec("UPDATE chats SET incarnation='second'");
  assert.equal((await retry.run(cut)).held,2);assert.equal(calls.length,0);
  db.exec("UPDATE chats SET incarnation='first'");
  files[1].ID='replacement';const hash=files[2].Hashes.md5;files[2].Hashes.md5='changed';
  assert.equal((await retry.run(cut)).held,2);assert.equal(calls.length,0);
  files[1].ID='image';files[2].Hashes.md5=hash;
  assert.equal((await retry.run(cut)).held,0);assert.equal(calls.length,1);
});
test('a retained reference by path or ID protects the underlying file',async t=>{
  for(const column of ['media_rel_path','drive_file_id']){
    const {db,opts,calls}=fixture(t);
    db.exec(`UPDATE messages SET ${column}=(SELECT ${column} FROM messages WHERE chat_id='${chat}' AND msg_id='photo') WHERE chat_id='private'`);
    assert.equal((await groupRetention(opts).run(cut)).media,0);
    assert.deepEqual(calls,[[month]]);
  }
});
test('conflicts and pending moves defer removal without losing records',async t=>{
  const {opts,files,calls,db}=fixture(t),worker=groupRetention(opts);
  files.push({...files[1],ID:'duplicate'});
  assert.equal((await worker.run(cut)).held,1);files.pop();
  db.exec(`INSERT INTO storage_jobs VALUES('${chat}')`);
  assert.equal((await worker.run(cut)).held,1);
  db.exec(`DELETE FROM storage_jobs;UPDATE messages SET media_rel_path='Chats/Other/Media/a' WHERE drive_file_id='image'`);
  assert.equal((await worker.run(cut)).held,1);
  assert.equal(db.prepare('SELECT count(*) FROM messages').pluck().get(),4);
  assert.equal(calls.length,0);
});
