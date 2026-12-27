import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {installSearchIndex, substringFilter, chatMatches} from '../archive-search.js';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';

test('substring index backfills old rows and follows edits, chat moves and erasure', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE chats(chat_id PRIMARY KEY,display_name,phone_number);
      CREATE TABLE messages(chat_id,timestamp,media_category,media_status,text_content,file_name,sender_name);
      INSERT INTO chats VALUES('a','लेखा 📁','001234'),('b','Other',NULL);
      INSERT INTO messages VALUES('a',1,'Documents','saved','April tax & invoice','A_100%.pdf','राजेश 🙏');`);
    installSearchIndex(db);
    installSearchIndex(db);
    const matches = q => {
      const params={};
      const where=substringFilter(q,params,{chatNames:true,phone:true});
      return db.prepare(`SELECT m.chat_id FROM messages m JOIN chats c USING(chat_id) WHERE 1=1 ${where}`).all(params).map(r=>r.chat_id);
    };
    for (const q of ['invoice April','_100%','राजेश 🙏','234 pdf','लेखा April','ax']) {
      assert.deepEqual(matches(q),['a'],q);
    }
    assert.deepEqual(matches('A_101%'),[]);
    db.exec("UPDATE messages SET text_content='Revised',chat_id='b'");
    assert.deepEqual(matches('invoice'),[]);
    assert.deepEqual(matches('vised'),['b']);
    db.exec('DELETE FROM messages');
    assert.deepEqual(matches('vised'),[]);
    db.exec("INSERT INTO message_substrings(message_substrings,rank) VALUES('integrity-check',1)");
  } finally {db.close();}
});

test('conversation key pages have exact totals and reach the oldest match past the memory bound',()=>{
  const db=new Database(':memory:');
  try {
    db.exec(`CREATE TABLE messages(chat_id,timestamp,text_content,file_name,sender_name);
      CREATE INDEX idx_chat_find ON messages(chat_id,timestamp,text_content,file_name,sender_name);
      WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<16387)
      INSERT INTO messages SELECT 'large',1234,'a',null,null FROM seq`);
    const first=chatMatches(db,'large','a');
    assert.equal(first.total,16387);
    assert.equal(first.keys[0],16387);
    assert.equal(first.keys.length,first.limit);
    const end=chatMatches(db,'large','a',first.limit);
    assert.equal(end.total,first.total);
    assert.deepEqual(end.keys,[3,2,1]);
  } finally {db.close();}
});

test('HTTP search merges ordered pages; identical timestamps retain every Vault file', {timeout:45000}, async t => {
  const dir=await mkdtemp(path.join(tmpdir(),'archive-search-'));
  const child=spawn(process.execPath,['server.js'],{
    cwd:new URL('..',import.meta.url),stdio:['ignore','pipe','inherit'],
    env:{...process.env,PORT:'0',WA_SKIP_SOCKET:'1',DATA_DIR:dir,RCLONE_CONFIG:'/dev/null',
      RCLONE_REMOTE:path.join(dir,'drive'),RCLONE_SERVE_URL:'http://127.0.0.1:1'}
  });
  const exited=once(child,'exit');
  try {
    let url;
    for await(const line of createInterface({input:child.stdout})) {
      url=line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if(url) break;
    }
    assert.ok(url,'isolated server started');
    const db=new Database(path.join(dir,'db','archive.sqlite'));
    const chat='files@g.us',stamp=1793500000;
    try {
      db.transaction(()=>{
        db.prepare("INSERT INTO chats(chat_id,display_name,is_group,folder_rel_path) VALUES(?,?,1,'Groups/Test')").run(chat,'लेखा 📁');
        const insert=db.prepare(`INSERT INTO messages(chat_id,msg_id,timestamp,year_month,
          text_content,sender_name,file_name,media_category) VALUES(?,?,?, '2026-11',?,'राजेश 🙏','report.pdf','Documents')`);
        const index=db.prepare('INSERT INTO messages_fts(chat_id,msg_id,text_content) VALUES(?,?,?)');
        for (let i=1;i<=181;i++) {
          const text=i%2?'midledger posted April':'ledger for April', id='m'+i;
          insert.run(chat,id,stamp,text);
          index.run(chat,id,text);
        }
        const raw={documentWithCaptionMessage:{message:{documentMessage:{fileName:'gst.pdf',caption:'midledger posted April'}}}};
        db.prepare(`UPDATE messages SET file_name=?,raw_message=? WHERE chat_id=? AND msg_id='m181'`)
          .run('2026-11-01 1214 to Team - midledger posted April - gst [123abc].pdf',JSON.stringify(raw),chat);
      })();
    } finally {db.close();}
    const get=async(route,params)=>{
      const r=await fetch(`${url}/api/${route}?`+new URLSearchParams(params));
      assert.equal(r.status,200);
      return {rows:await r.json(),more:r.headers.get('X-Has-More')==='1'};
    };
    const expected=Array.from({length:181},(_,i)=>i+1);
    const incarnation=(await get('chats',{chat_id:chat})).rows[0].incarnation;
    const scope={chat_id:chat,incarnation};
    const matches=(await get('chat-matches',{...scope,q:'April ledger'})).rows;
    assert.deepEqual(matches.keys,expected.toReversed());
    assert.equal(matches.total,181);
    assert.equal(matches.pages.length,2);
    assert.equal(matches.pages[0].rows.at(-1).msg_id,'m181');
    assert.equal(matches.pages[0].newer,false);
    assert.equal(matches.pages[1].rows[0].msg_id,'m1');
    assert.equal(matches.pages[1].older,false);
    assert.ok(matches.pages.flatMap(p=>p.rows).every(m=>!('raw_message' in m)));
    const middle=(await get('chat-matches',{...scope,anchors:'90,91,93'})).rows.pages;
    assert.equal(middle.length,1);
    assert.ok(middle[0].older && middle[0].newer);
    assert.deepEqual(middle[0].rows.map(m=>m._rowid),expected.slice(77,102));
    assert.equal((await get('chat-matches',{...scope,q:'missing'})).rows.total,0);
    assert.equal((await get('chat-matches',{...scope,q:'राजेश gst'})).rows.total,1);
    const pin=(msg_id,pinned,extra={})=>fetch(`${url}/api/message-pin`,{
      method:'POST',headers:{'Content-Type':'application/json','X-Archive-Action':'message-pin'},
      body:JSON.stringify({...scope,msg_id,pinned,...extra})
    });
    assert.equal((await pin('m2',true,{incarnation:'stale'})).status,409);
    assert.equal((await pin('absent',true)).status,404);
    assert.equal((await pin('m2','true')).status,400);
    for(const id of ['m2','m181','m181']) assert.equal((await pin(id,true)).status,200);
    const pins=async params=>(await get('messages',{chat_id:chat,category:'Pinned',...params})).rows;
    assert.deepEqual((await pins()).map(m=>m.msg_id),['m2','m181']);
    assert.deepEqual((await pins({before_ts:stamp,before_rowid:181})).map(m=>m.msg_id),['m2']);
    assert.equal((await pin('m2',false)).status,200);
    assert.deepEqual((await pins()).map(m=>m.msg_id),['m181']);
    const other=new Database(path.join(dir,'db','archive.sqlite'));
    try {
      assert.equal(other.prepare(`SELECT count(*) FROM messages WHERE message_pinned=1`).pluck().get(),1);
      other.exec(`INSERT INTO chats(chat_id,display_name,folder_rel_path) VALUES('other','Other','Chats/Other');
        INSERT INTO messages(chat_id,msg_id,timestamp,year_month,text_content) VALUES('other','m181',1234,'1970-01','private')`);
      const scope2={chat_id:'other',incarnation:(await get('chats',{chat_id:'other'})).rows[0].incarnation};
      assert.equal((await get('chat-matches',{...scope2,anchors:'181'})).rows.pages.length,0);
      assert.equal((await pins({chat_id:'other'})).length,0);
      other.exec(`DELETE FROM messages WHERE chat_id='other'`);
    } finally {other.close();}
    for(const sort of ['oldest','newest']) {
      const ids=[], params={q:'ledger April',sort};
      for(let i=0;i<4;i++) {
        const {rows,more}=await get('search',params);
        ids.push(...rows.map(r=>r._rowid));
        if(!more) break;
        params.cursor_ts=rows.at(-1).timestamp;
        params.cursor_id=rows.at(-1)._rowid;
      }
      assert.deepEqual(ids,sort==='oldest'?expected:expected.toReversed());
    }
    const {rows}=await get('messages',{chat_id:chat,q:'April ledger',limit:1});
    assert.equal(rows[0].msg_id,'m181');
    const first=await get('recent-media',{chat_id:chat,type:'pdf',q:'राजेश 🙏',limit:120});
    const delta=await fetch(`${url}/api/message-delta`,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({chat_id:chat,ids:['m181']})});
    const search=await get('search',{q:'midledger'});
    for(const item of [rows[0],first.rows[0],search.rows[0],(await delta.json())[0]]){
      assert.equal(item.document_name,'gst.pdf');
      assert.equal(item.text_content,'midledger posted April');
      assert.ok(item.file_name.includes('midledger posted April - gst'));
      assert.ok(!('raw_message' in item));
    }
    assert.equal(rows[0].message_pinned,1);
    const second=await get('recent-media',{chat_id:chat,type:'pdf',q:'राजेश 🙏',limit:120,before_ts:stamp,before_rowid:first.rows.at(-1)._rowid});
    assert.deepEqual([...first.rows,...second.rows].map(r=>r._rowid),expected.toReversed());
    await t.test('chat calendar: leap day, IST midnight, missing days, generation and pagination',()=>
      testChatCalendar(url,dir,get,scope));
  } finally {
    child.kill('SIGTERM');
    await exited;
    await rm(dir,{recursive:true,force:true});
  }
});

async function testChatCalendar(url,dir,get,unrelated) {
  const db=new Database(path.join(dir,'db','archive.sqlite'));
  try {
    const id='calendar@s.whatsapp.net';
    db.prepare("INSERT INTO chats(chat_id,display_name,folder_rel_path) VALUES(?, 'Calendar','Chats/Calendar')").run(id);
    const scope={chat_id:id,incarnation:(await get('chats',{chat_id:id})).rows[0].incarnation};
    const days=async params=>(await get('chat-days',{...scope,...params})).rows;
    const status=async params=>(await fetch(url+'/api/chat-days?'+new URLSearchParams(params))).status;
    assert.deepEqual(await days(),{days:[]});
    const date='2024-02-29',start=Date.parse(date+'T00:00:00+05:30')/1000;
    const add=db.prepare('INSERT INTO messages(chat_id,msg_id,timestamp,year_month,text_content) VALUES(?,?,?,?,?)');
    db.transaction(()=>{
      // Insert out of chronology, including a gap of several months.
      add.run(id,'last',start+86400*125,'2024-07','end');
      add.run(id,'march',start+86400,'2024-03','new month');
      add.run(id,'late',start+86399,'2024-02','late');
      for(let i=0;i<270;i++)add.run(id,'tie'+i,start,'2024-02','same second');
      for(let i=1;i<=64;i++)add.run(id,'prev'+i,start-i,'2024-02','earlier');
    })();
    const calendar=(await days()).days;
    assert.deepEqual(calendar.map(d=>[d.date,d.n]),[['2024-02-28',64],[date,271],['2024-03-01',1],['2024-07-03',1]]);
    const page=await days({date});
    assert.equal(page.rows.length,250);
    assert.ok(page.older&&page.newer);
    assert.equal(page.target,'tie0');
    assert.equal(page.rows[50]._rowid,calendar[1].first);
    assert.equal(page.rows[50].msg_id,page.target);
    assert.equal(page.rows[49].msg_id,'prev1');
    assert.ok(page.rows.every(m=>m.chat_id===id&&!('raw_message' in m)));
    const first=page.rows[0],last=page.rows.at(-1);
    const before=(await get('messages',{chat_id:id,before_ts:first.timestamp,before_rowid:first._rowid})).rows;
    const after=(await get('messages',{chat_id:id,after_ts:last.timestamp,after_rowid:last._rowid})).rows;
    const all=[...before,...page.rows,...after];
    assert.deepEqual(all.map(m=>m.msg_id),db.prepare('select msg_id from messages where chat_id=? order by timestamp,rowid').pluck().all(id));
    assert.equal((await days({date:'2024-02-28'})).older,false);
    assert.equal((await days({date:'2024-07-03'})).newer,false);
    assert.equal(await status({chat_id:id}),400);
    assert.equal(await status({...scope,incarnation:'stale'}),409);
    assert.equal(await status({...scope,incarnation:unrelated.incarnation,date}),409);
    assert.equal(await status({...unrelated,date}),404);
    for(const d of ['2023-02-29','2024-02-30','2024-03','2024-09-31','garbage',''])
      assert.equal(await status({...scope,date:d}),400);
    assert.equal(await status({...scope,date:'2024-05-01'}),404);
    db.prepare('DELETE FROM messages WHERE chat_id=? AND msg_id=?').run(id,'march');
    assert.equal(await status({...scope,date:'2024-03-01'}),404);
    assert.equal((await days()).days.length,3);
  } finally {db.close();}
}
