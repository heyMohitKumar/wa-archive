// Fast cross-release check. Uses real Git exports, migrations, workers and
// offline updater, with the checkout's dependencies. See docs/RELEASE.md for
// the separate installer rehearsal with pinned runtimes and systemd.
const assert = require('node:assert/strict');
const {execFileSync,spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createInterface} = require('node:readline');
const {createHash,randomBytes} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const Database = require('better-sqlite3');

assert.deepEqual(Object.keys(os.networkInterfaces()),['lo'],'Use the isolated shell in docs/BASELINE.md');
const december = '5a4ab925d235ce4ad16b48ddfc72e31cdc1398c5';
const fallback = '6b27cf482cea5e0e0c096299d459f8c9882e0ad2';
const src = path.resolve(__dirname,'..');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'archive-upgrade-'));
const app = path.join(root,'app'), data = path.join(root,'data');
const drive = path.join(root,'storage');
const env = {PATH:process.env.PATH,HOME:root,TMPDIR:root,LANG:'C.UTF-8',TZ:'Asia/Kolkata',
  DATA_DIR:data,PORT:'0',WA_SKIP_SOCKET:'1',RCLONE_REMOTE:drive,RCLONE_CONFIG:'/dev/null',
  RCLONE_SERVE_URL:'http://127.0.0.1:1'};
const run = (cmd,...args)=>execFileSync(cmd,args,{cwd:src,env,encoding:'utf8'}).trim();
const validate = db=>run(process.execPath,path.join(app,'install/validate-db.cjs'),db);
const sha256 = bytes=>createHash('sha256').update(bytes).digest('base64');
function kit(name,sha) {
  const dir=path.join(root,name);
  console.log(run('python3','-B','tools/release_kit.py',sha,dir));
  return dir;
}
function update(action,...args) {
  return run('python3','-B','tools/code_update.py',action,'--app',app,...args);
}
function apply(before,candidate) {
  const kits=['--before',before,'--candidate',candidate];
  const plan=update('preview',...kits), id=plan.split('\n')[0];
  assert.equal(update('apply',...kits,'--version',id),plan);
  return id;
}
async function serve(work,dir=data) {
  const child=spawn(process.execPath,['server.js'],{cwd:app,env:{...env,DATA_DIR:dir},stdio:['ignore','pipe','inherit']});
  const exited=once(child,'exit');
  try {
    let url;
    for await (const line of createInterface({input:child.stdout})) {
      url=line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (url) break;
    }
    assert(url,'packaged server did not start');
    const db=new Database(path.join(dir,'db','archive.sqlite'),{fileMustExist:true});
    try {await work(db,url,dir);} finally {db.close();}
  } finally {
    child.kill();
    assert.equal((await exited)[0],0);
  }
}

async function restore(snapshot,work) {
  const dir=fs.mkdtempSync(path.join(root,'restore-'));
  fs.mkdirSync(path.join(dir,'db'));
  fs.copyFileSync(snapshot,path.join(dir,'db','archive.sqlite'));
  await serve(work,dir);
}

async function until(check) {
  for (let n=0;n<300;n++) {
    if (check()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for attachment worker');
}

const headers=()=>({'Content-Type':'application/json','X-Archive-Action':'spaces',
  'X-Archive-Operation':randomBytes(16).toString('hex')});

async function test() {
  const old=kit('december',december), m5=kit('m5',fallback);
  const rc=kit('candidate',run('git','rev-parse','HEAD'));
  // Copy only the baseline installer's 44 paths. No service control or access
  // to any existing installation, session or archive is needed.
  fs.mkdirSync(app,{mode:0o700});
  const paths=run('python3','-B','-c',
    'import sys;sys.path.insert(0,"tools");from code_update import LEGACY;print(*sorted(LEGACY),sep="\\n")').split('\n');
  assert.equal(paths.length,44);
  for (const name of paths) {
    const dest=path.join(app,name);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(path.join(old,name),dest);
    fs.chmodSync(dest,0o600);
  }
  fs.symlinkSync(path.join(src,'node_modules'),path.join(app,'node_modules'));
  const group='synthetic@g.us',rel='Groups/Fixture/Media/Documents/held.pdf';
  const media=path.join(data,'media_outbox',rel);
  const pdf=Buffer.concat([Buffer.from('%PDF-1.7\n'),randomBytes(16384),Buffer.from('\n%%EOF')]);
  const legacy=path.join(root,'legacy.sqlite');
  let incarnation,job,entry,asset,link,pending,staged;
  const upload=randomBytes(65536);
  await serve(async db=>{
    assert(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='spaces'").get());
    fs.mkdirSync(path.dirname(media),{recursive:true});
    fs.writeFileSync(media,pdf);
    db.prepare("INSERT INTO chats(chat_id,display_name,is_group,folder_rel_path,pinned_at) VALUES(?,'Fixture',1,'Groups/Fixture',1)").run(group);
    incarnation=db.prepare('SELECT incarnation FROM chats').pluck().get();
    const month=new Date(Date.now()+330*60000).toISOString().slice(0,7);
    db.prepare("INSERT INTO messages(chat_id,msg_id,year_month,timestamp,text_content,media_category,media_rel_path,file_name,mime_type,raw_message,message_pinned) "+
      "VALUES(?,'item',?,?,'legacy receipt','Documents',?,'held.pdf','application/pdf',?,1)")
      .run(group,month,Math.floor(Date.now()/1000),rel,JSON.stringify({documentMessage:{fileName:'legacy-original.pdf',
        fileLength:pdf.length,fileSha256:{type:'Buffer',data:sha256(pdf)}}}));
    db.prepare("INSERT INTO messages_fts(chat_id,msg_id,text_content) VALUES(?,'item','legacy receipt')").run(group);
    db.prepare("INSERT INTO storage_jobs(chat,instance,kind,src,dst,info,due) VALUES(?,?,'file',?,?,?,?)")
      .run(group,incarnation,rel,rel.replace('held','new'),JSON.stringify({mid:'item'}),Date.now()+3600000);
    job=db.prepare('SELECT * FROM storage_jobs').get();
    await db.backup(legacy);
  });
  validate(legacy);
  // The December file rollback is safe here only because the candidate
  // has never opened this data. Later, use the compatible fallback instead.
  const originalDb=path.join(data,'db','archive.sqlite');
  const before=sha256(fs.readFileSync(originalDb));
  const upgrade=apply(old,rc);
  update('rollback','--version',upgrade);
  assert.equal(sha256(fs.readFileSync(originalDb)),before);
  assert.ok(fs.readFileSync(media).equals(pdf));
  validate(originalDb);
  assert.equal(apply(old,rc),upgrade);
  console.log('PASS December code rollback before migration and reapplication of the reviewed plan');
  validate(legacy);
  const snapshot=path.join(root,'snapshot.sqlite');
  const verifyLegacy=async(db,url)=>{
    assert.equal(db.pragma('integrity_check',{simple:true}),'ok');
    assert.deepEqual(db.pragma('foreign_key_check'),[]);
    assert.deepEqual(db.prepare('SELECT * FROM storage_jobs').all(),[job]);
    assert.equal(db.prepare('SELECT incarnation FROM chats').pluck().get(),incarnation);
    assert.equal(db.prepare('SELECT pinned_at FROM chats').pluck().get(),1);
    const get=async route=>{
      const r=await fetch(url+route);
      assert.equal(r.status,200,route);
      return r.json();
    };
    assert.deepEqual((await get('/api/spaces')).spaces.map(s=>s.id),['inbox']);
    assert.throws(()=>db.exec("DELETE FROM spaces WHERE id='inbox'"),/Protected/);
    assert.deepEqual((await get('/api/search?pins=1&scope=groups&q=original.pdf')).map(r=>r.msg_id),['item']);
    return get;
  };
  async function recoverOriginal(db,url,dir) {
    const file=path.join(dir,'media_outbox',rel);
    assert(!fs.existsSync(file));
    const original=db.prepare(`SELECT m.raw_message FROM messages m JOIN chats c USING(chat_id)
      JOIN storage_jobs j ON j.chat=c.chat_id AND j.instance=c.incarnation AND j.src=m.media_rel_path
      WHERE c.chat_id=? AND j.kind='file' AND m.msg_id=json_extract(j.info,'$.mid') AND j.src=?`).get(group,rel);
    assert.ok(original,'the queued move must still belong to this message and conversation incarnation');
    const metadata=JSON.parse(original.raw_message).documentMessage;
    const held=fs.readFileSync(media);
    assert.equal(held.length,metadata.fileLength);
    assert.equal(sha256(held),metadata.fileSha256.data);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,held,{flag:'wx'});
    const response=await fetch(url+'/api/media?'+new URLSearchParams({chat:group,mid:'item',download:'1'}));
    assert.equal(response.status,200);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(pdf));
    assert.deepEqual(db.prepare('SELECT * FROM storage_jobs').all(),[job]);
  }
  const verify=async(db,url,dir)=>{
    const get=await verifyLegacy(db,url);
    const owner=db.prepare('SELECT a.* FROM space_assets a JOIN space_sources s ON s.asset=a.id WHERE s.entry_id=?');
    if (!entry) {
      const r=await fetch(url+'/api/spaces',{method:'POST',headers:headers(),
        body:JSON.stringify({action:'save-message',chat_id:group,incarnation,msg_id:'item',space_id:'inbox'})});
      assert.equal(r.status,200);
      entry=(await r.json()).id;
      link=(await get('/api/spaces/entries/'+entry)).entry.link;
      await until(()=>owner.get(entry).stage==='ready');
      asset=owner.get(entry);
      // Block the local remote temporarily. Preserve a real staged upload
      // and a future retry across the switch, independently of the PDF.
      const folder=path.join(drive,'Spaces'), aside=path.join(root,'aside');
      fs.renameSync(folder,aside);
      fs.writeFileSync(folder,'offline');
      try {
        const meta={space_id:'inbox',name:'queued.bin'};
        const response=await fetch(url+'/api/spaces/upload',{method:'POST',body:upload,headers:{
          ...headers(),'Content-Type':'application/octet-stream','X-Space-File':encodeURIComponent(JSON.stringify(meta))}});
        assert.equal(response.status,200);
        pending=(await response.json()).id;
        await until(()=>owner.get(pending).attempts>0);
        db.prepare('UPDATE space_assets SET next_try=? WHERE id=?').run(Date.now()+3600000,owner.get(pending).id);
        staged=owner.get(pending);
        assert.equal(staged.stage,'upload');
      } finally {
        fs.unlinkSync(folder);
        fs.renameSync(aside,folder);
      }
      await db.backup(snapshot);
    }
    assert.deepEqual(owner.get(entry),asset);
    assert.deepEqual(owner.get(pending),staged);
    assert.equal((await get('/api/spaces/entries/'+entry)).entry.link,link);
    assert.equal((await fetch(url+link)).status,200);
    const bytes=await fetch(url+'/api/spaces/files/'+entry);
    assert.equal(bytes.status,200);
    assert.ok(Buffer.from(await bytes.arrayBuffer()).equals(pdf));
    const local=path.join(dir,'space_outbox',staged.id);
    if (dir===data) {
      assert.ok(fs.readFileSync(media).equals(pdf));
      assert.ok(fs.readFileSync(local).equals(upload));
      return;
    }
    await recoverOriginal(db,url,dir);
    assert(!fs.existsSync(local));
    const remote=path.join(drive,asset.remote_path);
    fs.renameSync(remote,remote+'.held');
    try {assert.equal((await fetch(url+'/api/spaces/files/'+entry)).status,503);}
    finally {fs.renameSync(remote+'.held',remote);}
    assert.equal((await fetch(url+'/api/spaces/files/'+pending)).status,404);
    fs.copyFileSync(path.join(data,'space_outbox',staged.id),local);
    const body={action:'retry-copy',entry_id:pending,version:1};
    assert.equal((await fetch(url+'/api/spaces',{method:'POST',headers:headers(),body:JSON.stringify(body)})).status,200);
    await until(()=>owner.get(pending).stage==='ready');
    const restored=await fetch(url+'/api/spaces/files/'+pending);
    assert.equal(restored.status,200);
    assert.ok(Buffer.from(await restored.arrayBuffer()).equals(upload));
    assert(!fs.existsSync(local));
  };
  await serve(verify);
  await serve(verify);
  validate(snapshot);
  console.log('PASS December upgrade, repeated startup, Inbox, pins, ownership, queues, search, validator and download');
  const version=apply(rc,m5);
  await serve(verify);
  update('rollback','--version',version);
  await serve(verify);
  console.log('PASS compatible rollback and return to candidate with the migrated data and files');
  await restore(legacy,async(db,url,dir)=>{
    await verifyLegacy(db,url);
    await recoverOriginal(db,url,dir);
    assert.equal(db.prepare('SELECT count(*) FROM space_entries').pluck().get(),0);
    assert.equal((await fetch(url+link)).status,404);
  });
  await restore(snapshot,verify);
  console.log('PASS both database formats, missing backing files, job ownership and byte recovery from both outboxes');
}
test().catch(err=>{console.error(err);process.exitCode=1;}).finally(()=>{
  fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
});
