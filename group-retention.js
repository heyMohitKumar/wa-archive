import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileDigest,validMedia,workSet} from './archive-storage.js';
import {safeFolder} from './erase-store.js';
import {sanitizePathSegment} from './archive-utils.js';

// Keep the entire anniversary day, including at month ends and in leap years.
const IST=330*60000;
export function groupCutoff(now=Date.now()){
  const today=new Date(now+IST),year=today.getUTCFullYear(),month=today.getUTCMonth()-2;
  const last=new Date(Date.UTC(year,month+1,0)).getUTCDate();
  return (Date.UTC(year,month,Math.min(today.getUTCDate(),last))-IST)/1000;
}
export function expiredGroupMessage(jid,stamp,cut=groupCutoff()){
  const n=Number(stamp),seconds=n>1e10?Math.floor(n/1000):n;
  return typeof jid==='string'&&jid.endsWith('@g.us')&&seconds>0&&seconds<cut;
}

function transcript(c,ym){
  return `${c.folder_rel_path}/Transcripts/WhatsApp Chat - ${sanitizePathSegment(c.display_name,50)}-${ym}.md`;
}
function localHash(base,rel){
  const file=path.join(base,rel),st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!st)return null;
  if(!st.isFile()||fs.realpathSync(file)!==path.resolve(file))throw Error('Unexpected local link');
  return fileDigest(file,'md5');
}
function owned(view,c){
  const p=c?.folder_rel_path;
  if(!c?.is_group||!c.chat_id.endsWith('@g.us')||!safeFolder(p)||!p.startsWith('Groups/')||
     !c.incarnation||!c.drive_folder_id||view.unsafe(p))return false;
  const f=view.byPath.get(p)?.[0];
  return f?.IsDir&&f.ID===c.drive_folder_id;
}

// Called inside the same serial lane as moves, transcript uploads and manual
// erasure. The transaction commits file identities and message removal together.
export function groupRetention({db,spaceHold=()=>false,transcripts,outbox,tmp,remote,exec,inventory,notify,flush}){
  db.exec('CREATE INDEX IF NOT EXISTS group_file_refs ON messages(drive_file_id) WHERE drive_file_id IS NOT NULL');
  const jobs=workSet(db,'group-expiry'),dirty=workSet(db,'dirty'),upload=workSet(db,'upload');
  const owner=db.prepare('SELECT * FROM chats WHERE chat_id=?');
  const busy=db.prepare(`SELECT 1 FROM storage_jobs WHERE chat=?
    UNION ALL SELECT 1 FROM archive_rename_jobs WHERE jid=? LIMIT 1`);
  const other=db.prepare('SELECT 1 FROM chats WHERE folder_rel_path=? COLLATE NOCASE AND chat_id<>?');
  const safe=(v,c)=>owned(v,c)&&!busy.get(c.chat_id,c.chat_id)&&!other.get(c.folder_rel_path,c.chat_id);
  const due=db.prepare(`SELECT c.* FROM chats c WHERE c.is_group=1 AND c.chat_id GLOB '*@g.us'
    AND EXISTS(SELECT 1 FROM messages m WHERE m.chat_id=c.chat_id AND timestamp>0 AND timestamp<?)`);
  const months=db.prepare(`SELECT DISTINCT year_month FROM messages WHERE chat_id=? AND timestamp>0 AND timestamp<?`);
  const media=db.prepare(`SELECT media_rel_path p,drive_file_id id FROM messages
    WHERE chat_id=? AND timestamp>0 AND timestamp<? AND media_status='saved' AND media_rel_path IS NOT NULL`);
  const remains=db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND year_month=? LIMIT 1');
  const referenced=db.prepare('SELECT 1 FROM messages WHERE media_rel_path=? OR drive_file_id=? LIMIT 1');
  function plan(v,c,cut){
    if(!safe(v,c)||spaceHold(c,cut))throw Error('Unverified group or pending private copy');
    const files=[];
    function add(p,id,ym){
      if(v.unsafe(p)||/[\x00-\x1f\\]/.test(p)||p.split('/').some(s=>!s||s==='.'||s==='..'))
        throw Error('Ambiguous file');
      const f=v.byPath.get(p)?.[0];
      const md5=localHash(ym?transcripts:outbox,p);
      if(!ym&&(!id||!f))throw Error('Upload unverified');
      if(f&&(f.IsDir||!f.ID||!f.Hashes?.md5||!ym&&f.ID!==id||
        (ym||md5)&&f.Hashes.md5!==md5))throw Error('File identity changed');
      files.push({p,id:f?.ID||id,md5:f?.Hashes?.md5||md5,ym});
    }
    for(const {year_month:ym} of months.all(c.chat_id,cut)){
      if(!/^\d{4}-(0[1-9]|1[012])$/.test(ym))throw Error('Invalid month');
      add(transcript(c,ym),null,ym);
    }
    for(const {p,id} of media.all(c.chat_id,cut)){
      if(!validMedia(p)||!p.startsWith(c.folder_rel_path+'/Media/'))throw Error('Media outside group');
      add(p,id,null);
    }
    return files;
  }
  const prune=db.transaction((v,cut)=>{
    const groups=[],result={messages:0,media:0,months:0,rewritten:0,held:0};
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS expiring(chat TEXT,id TEXT,PRIMARY KEY(chat,id)) WITHOUT ROWID;
      DELETE FROM expiring;`);
    const mark=db.prepare(`INSERT INTO expiring SELECT chat_id,msg_id FROM messages WHERE chat_id=? AND timestamp>0 AND timestamp<?`);
    for(const c of due.all(cut)){
      let files;
      try{files=plan(v,c,cut);}catch{result.held++;continue;}
      mark.run(c.chat_id,cut);
      groups.push({c,files});
    }
    if(!groups.length)return {...result,groups:[]};
    // FTS has unindexed chat/message columns. Scan it once, not once per row.
    db.exec(`DELETE FROM messages_fts WHERE (chat_id,msg_id) IN (SELECT chat,id FROM expiring);
      DELETE FROM wa_delivery WHERE (chat,id) IN (SELECT chat,id FROM expiring);
      DELETE FROM pending_mutations WHERE (chat,id) IN (SELECT chat,id FROM expiring);`);
    result.messages=db.prepare('DELETE FROM messages WHERE (chat_id,msg_id) IN (SELECT chat,id FROM expiring)').run().changes;
    if(result.messages!==db.prepare('SELECT count(*) FROM expiring').pluck().get())throw Error('Incomplete group expiry');
    db.exec('DELETE FROM expiring');
    for(const {c,files} of groups){
      const chat=c.chat_id;
      db.prepare(`UPDATE chats SET last_message_ts=0,last_message_preview='' WHERE chat_id=? AND msg_count=0`).run(chat);
      for(const f of files){
        if(f.ym){
          const k=chat+'|||'+f.ym;
          if(remains.get(chat,f.ym)){dirty.add(k);result.rewritten++;continue;}
          dirty.delete(k);upload.delete(f.p);result.months++;
        }else{
          if(referenced.get(f.p,f.id))continue;
          result.media++;
        }
        if(f.md5)jobs.add(JSON.stringify({...f,chat,instance:c.incarnation,folderId:c.drive_folder_id}));
      }
    }
    return {...result,groups:groups.map(x=>x.c.chat_id)};
  });

  // A retry must never remove a replacement, a newly referenced object, a
  // duplicate Drive name, or a file under a different chat generation.
  async function drain(v){
    const remove=new Map();
    for(const key of jobs){
      const j=JSON.parse(key),{p,id,ym,chat,md5}=j,c=owner.get(chat);
      if(!safe(v,c)||c.incarnation!==j.instance||c.drive_folder_id!==j.folderId||v.unsafe(p)||/[\x00-\x1f\\]/.test(p))continue;
      if(ym?(!/^\d{4}-\d{2}$/.test(ym)||p!==transcript(c,ym)||remains.get(chat,ym)):
        (!validMedia(p)||!p.startsWith(c.folder_rel_path+'/Media/')))continue;
      if(referenced.get(p,id))continue;
      const f=v.byPath.get(p)?.[0];
      if(f&&(f.IsDir||!id||id!==f.ID||f.Hashes?.md5!==md5))continue;
      const root=ym?transcripts:outbox;
      const hash=localHash(root,p);
      if(hash&&hash!==md5)continue;
      if(hash)fs.unlinkSync(path.join(root,p));
      if(!f)jobs.delete(key);
      else remove.set(p,key);
    }
    if(!remove.size)return;
    const list=path.join(tmp,`group-expiry-${randomUUID()}.txt`);
    try{
      fs.writeFileSync(list,[...remove.keys()].join('\n')+'\n',{flag:'wx',mode:0o600});
      await exec('rclone',['delete',remote,'--files-from-raw',list,'--drive-skip-shortcuts',
        '--drive-use-trash=true','--max-delete',String(remove.size),'--checkers=2','--retries','1','--quiet']);
      const after=await inventory();
      db.transaction(()=>{for(const [p,k] of remove)if(!after.byPath.has(p))jobs.delete(k);})();
    }finally{fs.rmSync(list,{force:true});}
  }
  async function run(cut=groupCutoff()){
    if(!jobs.size&&!due.get(cut))return {messages:0,held:0};
    const v=await inventory();
    const {groups,...result}=prune(v,cut);
    for(const id of groups)notify(id);
    try{await drain(v);}
    finally{if(groups.length)await flush();}
    if(db.pragma('auto_vacuum',{simple:true})===2)db.pragma('incremental_vacuum(512)');
    return {...result,held:result.held+jobs.size};
  }
  return {run,pending:()=>jobs.size};
}
