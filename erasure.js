import fs from 'node:fs';import path from 'node:path';import {randomUUID} from 'node:crypto';
import {initFences,eraseRecords,eraseMessages,safeFolder,hash,installRecordCleanup,recordBatch} from './erase-store.js';
import {fileDigest,validMedia} from './archive-storage.js';
export function createErasure({db,spaceHold=()=>false,dir,roots,remote,exec,serial,busy,send,forget,index,segment,onRelease,
  inventory,assertOwner=()=>{},stopping=()=>false}){
 initFences(db);db.exec('CREATE TABLE IF NOT EXISTS inbox_deletions(token TEXT PRIMARY KEY,job TEXT NOT NULL, attempts INTEGER DEFAULT 0,next_try INTEGER DEFAULT 0,problem TEXT)');
 installRecordCleanup(db);
 db.exec(`CREATE TABLE IF NOT EXISTS inbox_erase_files(token TEXT,digest TEXT,file_id TEXT,
   PRIMARY KEY(token,digest)) WITHOUT ROWID`);
 const drive=/^[\w-]+:/.test(remote);
 const pending=()=>db.prepare('SELECT count(*) FROM inbox_deletions').pluck().get();
 const notify=()=>send({type:'cleanup_status',pending:pending()});
 const scope=db.prepare('SELECT cut,epoch FROM erased_scopes WHERE scope=?'),hit=db.prepare('SELECT 1 FROM erased_keys WHERE scope=? AND mid=?');
 const hasFences=()=>db.prepare('SELECT 1 FROM erased_scopes LIMIT 1').get();let any=!!hasFences(),working=false,scheduled=false;
 // Upgrade: discard only the old worker's scratch copies. The old worker persisted
 // 'snapshots' only after a successful folder purge and master-index upload.
 const scratch=path.join(dir,'erase_work');if(fs.existsSync(scratch)&&fs.lstatSync(scratch).isDirectory())for(const f of fs.readdirSync(scratch))if(/^[0-9a-f-]{36}\.(?:json|sqlite(?:-wal|-shm|-journal)?)$/.test(f))fs.rmSync(path.join(scratch,f),{force:true});
 if(fs.existsSync(dir))for(const name of fs.readdirSync(dir))
   if(/^erase-[0-9a-f-]{36}\.lst$/.test(name))fs.rmSync(path.join(dir,name),{force:true});
 db.prepare("DELETE FROM inbox_deletions WHERE json_extract(job,'$.stage')='snapshots'").run();
 const reserved=new Set();const fold=p=>p.normalize('NFC').toLowerCase();
 function refresh(){
   reserved.clear();
   for(const {p} of db.prepare(`SELECT json_extract(f.value,'$.path') p FROM inbox_deletions,
     json_each(job,'$.folders') f`).iterate())reserved.add(fold(p));
 }
 refresh();
 function replay(id,msg,ts,history){if(!any||!id||!msg)return false;const s=hash(id),r=scope.get(s);return !!r && ((history&&ts>0&&ts<r.cut/1000)||!!hit.get(s,hash(msg)));}
 function link(a,b){if(!any)return;const x=hash(a),y=hash(b),l=scope.get(x),r=scope.get(y);if((!l&&!r)||(l?.epoch===r?.epoch))return;
   db.transaction(()=>{const newest=!r||(l&&l.cut>r.cut)?l:r;for(const [to,from] of [[x,y],[y,x]]){db.prepare('INSERT OR REPLACE INTO erased_scopes VALUES(?,?,?)').run(to,newest.cut,newest.epoch);db.prepare('INSERT OR IGNORE INTO erased_keys SELECT ?,mid FROM erased_keys WHERE scope=?').run(to,from);}})();}
 function folder(id,proposed){const r=any&&scope.get(hash(id)),epoch=r?.cut&&r.epoch;return epoch||reserved.has(fold(proposed))?`${proposed} [${(epoch||hash(id)).slice(0,10)}]`:proposed;}
 const persist=j=>db.prepare('UPDATE inbox_deletions SET job=? WHERE token=?').run(JSON.stringify(j),j.token);
 const chat=db.prepare('SELECT * FROM chats WHERE chat_id=?');
 const conflicts=()=>{throw Error('Folder ownership is ambiguous; deletion stopped.');};
 const rootOf=p=>p.split('/').slice(0,2).join('/');
 function checkLocal(f,owners=new Set()){
   if(!safeFolder(f.path))conflicts();
   const key=fold(f.path),match=p=>p&&fold(rootOf(p))===key;
   for(const c of db.prepare('SELECT chat_id,folder_rel_path,drive_folder_id FROM chats').iterate()){
     if(!owners.has(c.chat_id)&&(match(c.folder_rel_path)||f.driveId&&f.driveId===c.drive_folder_id))conflicts();
   }
   for(const m of db.prepare('SELECT chat,src,dst FROM storage_jobs').iterate())
     if(owners.has(m.chat)||match(m.src)||match(m.dst))throw Error('A linked archive is moving. Wait for storage verification.');
   for(const m of db.prepare('SELECT jid,old_folder FROM archive_rename_jobs').iterate())
     if(owners.has(m.jid)||match(m.old_folder))throw Error('A linked archive is being renamed. Wait for storage verification.');
   for(const m of db.prepare("SELECT json_extract(k,'$.p') p FROM archive_work WHERE kind='group-expiry'").iterate())
     if(match(m.p))throw Error('Group cleanup is pending. Wait for storage verification.');
   for(const m of db.prepare(`SELECT DISTINCT chat_id,CASE WHEN instr(media_rel_path,'/Media/')>0
     THEN substr(media_rel_path,1,instr(media_rel_path,'/Media/')-1) ELSE media_rel_path END p
     FROM messages WHERE media_rel_path IS NOT NULL`).iterate())
     if(match(m.p)&&!owners.has(m.chat_id))conflicts();
 }
 function linked(c){
   const id=c.chat_id,aliases=new Set([id]);
   if(!c.is_group){
     const contacts=db.prepare('SELECT id,pn_jid,lid_jid FROM contacts WHERE id=? OR pn_jid=? OR lid_jid=?');
     for(const r of contacts.all(id,id,id))for(const v of Object.values(r))if(v)aliases.add(v);
     for(const a of aliases){
       if(a.endsWith('@g.us')||[...aliases].some(b=>a!==b&&a.split('@')[1]===b.split('@')[1])||
          contacts.all(a,a,a).some(r=>Object.values(r).some(v=>v&&!aliases.has(v))))
         throw Error('Conflicting linked contacts. Verify the contact before deleting.');
     }
   }
   return aliases;
 }
 const pendingFiles=db.prepare(`SELECT 1 FROM inbox_deletions WHERE json_extract(job,'$.owner.chat')=?
   AND json_extract(job,'$.stage')='folders' LIMIT 1`);
 const cleaning=id=>!!pendingFiles.get(id);
 const commit=db.transaction((id,confirm,instance)=>{
   const c=chat.get(id);
   if(!c||!instance||c.incarnation!==instance||confirm!==c.display_name)
     throw Error('Chat changed or confirmation did not match. Reopen Chat Info.');
   const aliases=linked(c);
   const job={token:randomUUID(),cut:Date.now(),aliases:[...aliases],instances:[],folders:[],stage:'records'};
   const removed=[];
   for(const a of aliases){
     const row=chat.get(a);
     if(!row)continue;
     if(cleaning(a))throw Error('Message cleanup is pending. Wait for storage verification.');
     if(spaceHold(row))throw Error('Space copy pending. Retry or remove the pending entry before deleting this chat.');
     const p=row.folder_rel_path,driveId=row.drive_folder_id||null;
     if(!safeFolder(p)||!p.startsWith(c.is_group?'Groups/':'Chats/')||row.is_group!==c.is_group||
        reserved.has(fold(p))||job.folders.some(f=>fold(f.path)===fold(p)||driveId&&driveId===f.driveId))conflicts();
     const f={path:p,driveId};
     checkLocal(f,aliases);
     job.instances.push(row.incarnation);
     job.folders.push(f);
     removed.push({chat_id:a,incarnation:row.incarnation});
   }
   // Save only ownership evidence. Never use a later same-name folder as
   // proof, and never infer a file's owner from its name alone.
   const add=db.prepare('INSERT OR IGNORE INTO inbox_erase_files VALUES(?,?,?)');
   const shared=db.prepare(`SELECT 1 FROM messages WHERE drive_file_id=? AND chat_id NOT IN
     (SELECT value FROM json_each(?)) LIMIT 1`);
   const ids=JSON.stringify(job.aliases);
   if(db.prepare(`SELECT 1 FROM messages WHERE chat_id IN (SELECT value FROM json_each(?))
     AND (msg_id IS NULL OR msg_id='') LIMIT 1`).get(ids))throw Error('Missing message identity. Check the archive before deleting.');
   const files=db.prepare(`SELECT msg_id,media_rel_path p,drive_file_id fid FROM messages
     WHERE chat_id=? AND msg_id>? AND media_rel_path IS NOT NULL ORDER BY msg_id LIMIT 128`);
   for(const alias of aliases){
     const row=chat.get(alias);
     if(row&&segment){
       const prefix=`${row.folder_rel_path}/Transcripts/WhatsApp Chat - ${segment(row.display_name,50)}-`;
       for(const {year_month:ym} of db.prepare('SELECT DISTINCT year_month FROM messages WHERE chat_id=?').all(alias))
         if(/^\d{4}-\d{2}$/.test(ym))add.run(job.token,hash(prefix+ym+'.md'),null);
     }
     let after='';
     for(;;){
       const page=files.all(alias,after);
       for(const m of page){
         if(!validMedia(m.p)||!job.folders.some(f=>f.path===rootOf(m.p)))
           throw Error('Some media is outside the owned chat folder. Resolve its rename first.');
         if(m.fid&&shared.get(m.fid,ids))conflicts();
         add.run(job.token,hash(m.p),m.fid||null);
       }
       if(page.length<128)break;
       after=page.at(-1).msg_id;
     }
   }
   db.prepare('INSERT INTO inbox_deletions(token,job) VALUES(?,?)').run(job.token,JSON.stringify(job));
   eraseRecords(db,job);
   return {job,removed};
 });
 function remove(id,confirm,instance){
   const {job,removed}=commit.immediate(id,confirm,instance);
   any=true;
   for(const f of job.folders)reserved.add(fold(f.path));
   kick();
   for(const a of job.aliases){
     try{forget(a,job);}catch{console.warn('[Inbox cleanup] Cache invalidation incomplete');}
   }
   for(const row of removed)send({type:'chat_deleted',...row,token:job.token});
   notify();
   return {cleanup:job.token,removed,pending:true};
 }
 function localStamp(p){
   const local=path.join(roots[p.split('/')[2]==='Media'?1:0],p);
   const s=fs.lstatSync(local,{throwIfNoEntry:false});
   if(!s)return null;
   if(!s.isFile()||fs.realpathSync(local)!==local)conflicts();
   return [s.dev,s.ino,s.size,s.ctimeMs].join(':');
 }
 // Validate before any optional WhatsApp request and again in the transaction.
 // Only the selected messages are retired. In particular, leave the chat's
 // incarnation, notes, lifecycle and the rest of its history alone.
 function messagePlan(id,instance,ids){
   const c=chat.get(id);
   if(!c||!instance||c.incarnation!==instance)throw Error('Conversation changed. Reopen it and select the messages again.');
   const aliases=linked(c),folder=c.folder_rel_path;
   if(!safeFolder(folder)||!folder.startsWith(c.is_group?'Groups/':'Chats/')||reserved.has(fold(folder)))conflicts();
   checkLocal({path:folder,driveId:c.drive_folder_id},new Set([id]));
   const selected=JSON.stringify(ids);
   const rows=db.prepare(`SELECT msg_id,year_month,media_rel_path,media_status,drive_file_id FROM messages
     WHERE chat_id=? AND msg_id IN (SELECT value FROM json_each(?))`).all(id,selected);
   if(rows.length!==ids.length)throw Error('A selected message is no longer available. Refresh the conversation.');
   for(const alias of aliases)if(alias!==id&&db.prepare(`SELECT 1 FROM messages WHERE chat_id=?
     AND msg_id IN (SELECT value FROM json_each(?)) LIMIT 1`).get(alias,selected))
     throw Error('Linked conversations are still merging. Retry after the merge.');
   const files=new Map(),months=new Set();
   for(const m of rows){
     if(!/^\d{4}-(0[1-9]|1[012])$/.test(m.year_month))conflicts();
     months.add(m.year_month);
     const p=m.media_rel_path;
     if(!p)continue;
     if(!validMedia(p)||!p.startsWith(folder+'/Media/'))conflicts();
     if(spaceHold(c,null,p))throw Error('Space copy pending. Wait for it to finish or remove the pending entry.');
     if(m.media_status!=='saved')continue;
     const fileId=m.drive_file_id||null;
     if(files.has(p)&&files.get(p).fileId!==fileId)conflicts();
     files.set(p,{p,fileId,stamp:localStamp(p)});
   }
   // Check empty-month transcript ownership before requesting any revocation.
   const remains=db.prepare(`SELECT 1 FROM messages WHERE chat_id=? AND year_month=?
     AND msg_id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`);
   const transcripts=[];
   for(const ym of months){
     const k=id+'|||'+ym;
     const p=remains.get(id,ym,selected)?null:`${folder}/Transcripts/WhatsApp Chat - ${segment(c.display_name,50)}-${ym}.md`;
     if(p)files.set(p,{p,fileId:null,stamp:localStamp(p)});
     transcripts.push({k,p});
   }
   return {c,aliases,files,transcripts};
 }
 const referenced=db.prepare('SELECT 1 FROM messages WHERE media_rel_path=? OR drive_file_id=? LIMIT 1');
 const hasMonth=db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND year_month=? LIMIT 1');
 const commitMessages=db.transaction((id,instance,ids)=>{
   const {c,aliases,files,transcripts}=messagePlan(id,instance,ids);
   eraseMessages(db,id,aliases,ids);
   for(const f of files.values())if(referenced.get(f.p,f.fileId))files.delete(f.p);
   for(const {k,p} of transcripts){
     if(p)db.prepare("DELETE FROM archive_work WHERE (kind='dirty' AND k=?) OR (kind='upload' AND k=?)").run(k,p);
     else db.prepare("INSERT OR IGNORE INTO archive_work VALUES('dirty',?)").run(k);
   }
   const token=randomUUID();
   if(files.size){
     const owner={chat:id,instance,folder:c.folder_rel_path,driveId:c.drive_folder_id||null};
     const job={token,owner,folders:[],files:[...files.values()],stage:'folders'};
     db.prepare('INSERT INTO inbox_deletions(token,job) VALUES(?,?)').run(token,JSON.stringify(job));
   }
   return {token,pending:files.size>0};
 });
 function removeMessages(id,instance,ids){
   const result=commitMessages.immediate(id,instance,ids);
   any=true;
   if(result.pending){kick();notify();}
   return result;
 }
 async function localRemove(root,rel){if(!safeFolder(rel))throw Error('Unsafe cleanup path');const parent=path.join(root,path.dirname(rel));try{if(await fs.promises.realpath(parent)!==path.join(await fs.promises.realpath(root),path.dirname(rel)))throw Error('Unexpected local directory link');}catch(e){if(e.code==='ENOENT')return;throw e;}await fs.promises.rm(path.join(root,rel),{recursive:true,force:true});}
 async function listing(target,flags){try{return JSON.parse((await exec('rclone',['lsjson',target,...flags,'--no-mimetype','--no-modtime'],{maxBuffer:16*1024*1024})).stdout);}catch(e){if(e.code===3||e.code===4)return [];throw e;}}
 // A previously UNKNOWN alias can already contain copies when WhatsApp finally links it.
 // Prune only matching erased message keys, never the rest of this newly identified chat.
 function pruneMerge(old,dest,targetFolder){const e=any&&scope.get(hash(dest));if(!e)return false;
   const aliases=[old,dest],digests=new Set(),paths=new Map();for(const id of aliases){const chat=db.prepare('SELECT * FROM chats WHERE chat_id=?').get(id);if(!chat)continue;
     if(spaceHold(chat))throw Error('Space copy pending');
     for(const r of db.prepare('SELECT msg_id,media_rel_path,drive_file_id,year_month FROM messages WHERE chat_id=?').all(id)){if(!replay(id,r.msg_id))continue;digests.add(hash(r.msg_id));
       const add=(rel,fileId)=>{if(!safeFolder(chat.folder_rel_path)||!safeFolder(targetFolder)||!rel.startsWith(chat.folder_rel_path+'/')||rel.split('/').some(s=>!s||s==='.'||s==='..'||s.includes('\\')))throw Error('Ambiguous alias file path');for(const root of [chat.folder_rel_path,targetFolder]){const p=root+rel.slice(chat.folder_rel_path.length);paths.set(p,{p,fileId});}};
       if(r.media_rel_path)add(r.media_rel_path,r.drive_file_id);add(`${chat.folder_rel_path}/Transcripts/WhatsApp Chat - ${segment(chat.display_name,50)}-${r.year_month}.md`,null);
     }}if(!digests.size)return false;const j={token:randomUUID(),epoch:e.epoch,cut:e.cut,selective:true,aliases,digests:[...digests],files:[...paths.values()],folders:[],stage:'folders'};db.transaction(()=>{eraseRecords(db,j);db.prepare('INSERT INTO inbox_deletions(token,job) VALUES(?,?)').run(j.token,JSON.stringify(j));})();kick();return true;}
 const held=()=>{throw Object.assign(Error('Storage identity needs review'),{code:'OWNERSHIP'});};
 async function children(target,flags=[]){
   const result=JSON.parse((await exec('rclone',['lsjson',target,...flags,'--no-mimetype','--no-modtime'],
     {maxBuffer:16*1024*1024})).stdout);
   if(!Array.isArray(result)||result.some(x=>typeof x?.Path!=='string'))throw Error('Incomplete listing');
   return result;
 }
 async function findFolder(f){
   const [top,name]=f.path.split('/');
   const rows=await children(`${remote}/${top}`,['--max-depth','1']);
   const matches=rows.filter(x=>fold(x.Path)===fold(name)||!!f.driveId&&x.ID===f.driveId);
   if(!matches.length)return null;
   const [entry]=matches;
   if(matches.length!==1||!entry.IsDir||entry.Path!==name||drive&&(!entry.ID||
     entry.OrigID&&entry.OrigID!==entry.ID||f.driveId&&f.driveId!==entry.ID))held();
   return entry;
 }
 function localMatches(p,md5){
   if(!md5)return false;
   const local=path.join(roots[p.split('/')[2]==='Media'?1:0],p);
   return fs.existsSync(local)&&fs.realpathSync(local)===local&&fileDigest(local,'md5')===md5;
 }
 function verifyTree(j,f,entries){
   const shared=db.prepare('SELECT 1 FROM messages WHERE drive_file_id=? LIMIT 1');
   const evidence=db.prepare('SELECT file_id FROM inbox_erase_files WHERE token=? AND digest=?');
   let proof=!!f.driveId;
   const seen=new Set(),files=[];
   for(const item of entries){
     const p=`${f.path}/${item.Path}`;
     if(!item.ID||item.OrigID&&item.OrigID!==item.ID||seen.has(fold(p))||/[\x00-\x1f\\]/.test(p)||
       p.split('/').some(s=>!s||s==='.'||s==='..')||shared.get(item.ID))held();
     seen.add(fold(p));
     if(item.IsDir)continue;
     const expected=evidence.get(j.token,hash(p));
     if(expected&&validMedia(p)){
       if(expected.file_id&&expected.file_id!==item.ID)held();
       if(!expected.file_id&&!localMatches(p,item.Hashes?.md5))held();
       proof=true;
     }else if(expected&&/^Transcripts\/WhatsApp Chat - [^/]+-\d{4}-\d{2}\.md$/.test(item.Path)){
       if(!localMatches(p,item.Hashes?.md5))held();
       proof=true;
     }else held();
     files.push(item.Path);
   }
   if(!proof)held();
   return files;
 }
 async function cleanFolder(j,f,view){
   checkLocal(f);
   const parent=await findFolder(f);
   if(drive){
     const expected=view.byPath.get(f.path)||[];
     if(view.treeUnsafe(f.path)||expected.length!==(parent?1:0)||
       parent&&(!expected[0].IsDir||expected[0].ID!==parent.ID))held();
     if(!parent){
       if(f.driveId&&!f.removing)held();
       for(const rows of view.byPath.values())if(rows.some(x=>f.driveId&&x.ID===f.driveId))held();
     }else{
       const root=remote.split(':')[0]+':',flags=['--drive-root-folder-id',parent.ID];
       const tree=await children(root,[...flags,'-R','--hash','--hash-type','MD5']);
       const files=verifyTree(j,f,tree);
       if(!f.driveId){f.driveId=parent.ID;persist(j);}
       if(!(await findFolder(f)))held();
       checkLocal(f);
       // Anchor every file removal to the actual Drive ID. A path-based
       // recursive purge could follow a replacement between two commands.
       const safe=[...flags,'--drive-skip-shortcuts','--drive-use-trash=false','--retries','1'];
       if(files.length){
         const manifest=path.join(dir,`erase-${randomUUID()}.lst`);
         fs.writeFileSync(manifest,files.join('\n')+'\n',{mode:0o600,flag:'wx'});
         try{
           await exec('rclone',['delete',root,...safe,'--files-from-raw',manifest,
             '--max-delete',String(files.length),'--checkers','2','--quiet']);
         }finally{fs.rmSync(manifest,{force:true});}
       }
       if(tree.some(x=>x.IsDir))await exec('rclone',['rmdirs',root,...safe,'--leave-root','--checkers','2']);
       if((await children(root,flags)).length||!(await findFolder(f)))held();
       checkLocal(f);
       f.removing=true;persist(j);
       // rmdir itself refuses a nonempty directory.
       await exec('rclone',['rmdir',`${remote}/${f.path}`,'--drive-skip-shortcuts','--drive-use-trash=false','--retries','1']);
       if(await findFolder(f))held();
     }
   }else if(parent){
     await exec('rclone',['purge',`${remote}/${f.path}`,'--retries','1']);
   }
   checkLocal(f);
   for(const root of roots)await localRemove(root,f.path);
   f.complete=true;persist(j);
 }
 // A selective job cannot claim a replacement folder, local file or Drive ID.
 // A new message can repopulate an empty month while cleanup is queued.
 function checkMessageFile(owner,f,view){
   const c=chat.get(owner.chat),parts=f.p.split('/');
   if(c?.incarnation!==owner.instance||c.folder_rel_path!==owner.folder||rootOf(f.p)!==owner.folder||
     owner.driveId&&c.drive_folder_id!==owner.driveId||
     drive&&c.drive_folder_id&&view.byPath.get(owner.folder)?.[0]?.ID!==c.drive_folder_id)held();
   if(parts[2]==='Transcripts'){
     const ym=parts[3]?.match(/(\d{4}-\d{2})\.md$/)?.[1];
     if(!ym||parts.length!==4||parts[3]!==`WhatsApp Chat - ${segment(c.display_name,50)}-${ym}.md`)held();
     if(hasMonth.get(owner.chat,ym))return false;
   }else if(!validMedia(f.p))held();
   if(referenced.get(f.p,f.fileId))return false;
   const stamp=localStamp(f.p);
   if(stamp&&stamp!==f.stamp)held();
   return true;
 }
 async function cleanFile(owner,f,view){
    const parts=f.p.split('/'),folder=rootOf(f.p);
    if(!safeFolder(folder)||!['Media','Transcripts'].includes(parts[2])||
      parts.some(s=>!s||s==='.'||s==='..'||s.includes('\\')))held();
    if(owner){
      if(!checkMessageFile(owner,f,view))return;
    }else{
      // A late alias merge may have moved the surviving messages.
      if(referenced.get(f.p,f.fileId))return;
      if(parts[2]==='Transcripts'){
        const c=db.prepare('SELECT * FROM chats WHERE folder_rel_path=?').get(folder);
        const ym=parts.at(-1).match(/(\d{4}-\d{2})\.md$/)?.[1];
        if(c&&ym&&parts.at(-1)===`WhatsApp Chat - ${segment(c.display_name,50)}-${ym}.md`&&hasMonth.get(c.chat_id,ym))return;
      }
    }
    assertOwner(f.p);
    let target=`${remote}/${f.p}`,flags=[];
    const entry=drive&&view.byPath.get(f.p)?.[0];
    if(owner&&drive){
      const parent=view.byPath.get(folder)?.[0];
      if(view.unsafe(f.p)||parent&&(!parent.IsDir||!parent.ID)||!parent&&(f.fileId||entry))held();
      if(parent){
        flags=['--drive-root-folder-id',parent.ID];
        target=remote.split(':')[0]+':'+parts.slice(2).join('/');
      }
    }
    const stat=await listing(target,[...flags,'--stat','--hash','--hash-type','MD5']);
    if(owner&&!checkMessageFile(owner,f,view))return;
    if(Array.isArray(stat)){
      if(owner&&entry)held();
    }else{
      const md5=stat.Hashes?.md5;
      if(stat.IsDir||stat.OrigID&&stat.OrigID!==stat.ID||f.fileId&&stat.ID!==f.fileId||
        drive&&(!stat.ID||entry?.ID!==stat.ID||entry.Hashes?.md5&&entry.Hashes.md5!==md5))held();
      // Without an archived Drive ID, require the original local bytes as
      // independent evidence. Never trust a replacement at the same path.
      const verifyBytes=owner ? (!f.fileId||localStamp(f.p)) : drive&&!f.fileId;
      if(verifyBytes&&!localMatches(f.p,md5))held();
      if(referenced.get(f.p,stat.ID||null))return;
      await exec('rclone',['deletefile',target,...flags,'--drive-skip-shortcuts','--drive-use-trash=false','--retries','1']);
      if(owner&&!checkMessageFile(owner,f,view))return;
    }
    const root=roots[parts[2]==='Transcripts'?0:1],local=path.join(root,f.p);
    try{if(fs.realpathSync(local)!==local)held();fs.unlinkSync(local);}catch(e){if(e.code!=='ENOENT')throw e;}
 }
 async function clean(j){if(j.stage==='folders'){
   // Fresh recursive inventory is mandatory on *every* Drive attempt, even
   // after a restart or manual retry. Never substitute the warm sync cache.
   const {view,parents}=drive?await inventory():{};
   if(drive){
     const tops=new Set([...j.folders.map(f=>f.path.split('/')[0]),...(j.files||[]).map(f=>f.p.split('/')[0])]);
     for(const top of tops){
       const matches=parents.filter(x=>x.Path.replace(/\/$/,'')===top);
       const [root]=matches;
       if(!matches.length&&j.owner&&!j.owner.driveId&&!view.byPath.has(j.owner.folder)&&!j.files.some(f=>f.fileId))continue;
       if(matches.length!==1||!root.IsDir||!root.ID||root.OrigID&&root.OrigID!==root.ID)held();
     }
     // A move or shortcut can expose the same file ID outside this folder.
     // Never remove that object through either of the paths.
     if(j.folders.length||j.owner){
       const paths=new Map();
       if(j.owner)for(const f of j.files){
         const id=f.fileId||view.byPath.get(f.p)?.[0]?.ID;
         if(!id)continue;
         if(paths.has(id))held();
         paths.set(id,hash(f.p));
       }
       for(const r of db.prepare('SELECT digest,file_id FROM inbox_erase_files WHERE token=? AND file_id IS NOT NULL').iterate(j.token)){
         if(paths.has(r.file_id))held();
         paths.set(r.file_id,r.digest);
       }
       for(const [p,entries] of view.byPath)for(const item of entries)
         if(paths.has(item.ID)&&hash(p)!==paths.get(item.ID))held();
     }
   }
   if(j.owner)checkLocal({path:j.owner.folder,driveId:j.owner.driveId},new Set([j.owner.chat]));
   for(const f of j.files||[])await cleanFile(j.owner,f,view);
   for(const f of j.folders)if(!f.complete)await cleanFolder(j,f,view);
   j.stage='index';persist(j);notify();}
   if(j.stage!=='index')throw Error('Unrecognized deletion stage');
   await index();
   db.transaction(()=>{
     db.prepare('DELETE FROM inbox_erase_files WHERE token=?').run(j.token);
     db.prepare('DELETE FROM inbox_deletions WHERE token=?').run(j.token);
   })();refresh();notify();
 }
 const next=db.prepare(`SELECT * FROM inbox_deletions WHERE next_try<=?
   AND (json_extract(job,'$.stage')='records')=? ORDER BY rowid LIMIT 1`);
 const recordsPending=()=>!!db.prepare("SELECT 1 FROM inbox_deletions WHERE json_extract(job,'$.stage')='records' LIMIT 1").get();
 // Tiny transactions rewrite the same FTS pages and exhaust the disk's I/O
 // budget on small VMs. Bound both batch size and rate, yielding between commits.
 let batch=64,queued=false;
 function defer(row,e){
   const delay=Math.min(3600,10*2**Math.min(row.attempts,9));
   const reason=e.code==='OWNERSHIP'?'Storage identity needs review':'Cleanup incomplete';
   db.prepare('UPDATE inbox_deletions SET attempts=attempts+1,next_try=?,problem=? WHERE token=?')
     .run(Date.now()+delay*1000,reason,row.token);
   console.warn('[Inbox cleanup deferred]',reason,delay+'s');
   notify();
 }
 function step(){
   queued=false;
   if(stopping()||!db.open)return;
   const row=next.get(Date.now(),1);
   if(row){
     const j=JSON.parse(row.job);
     try{
       const t=performance.now();
       if(!recordBatch(db,j,batch)){
         j.stage='folders';persist(j);notify();
       }
       const ms=performance.now()-t;
       if(ms>100)batch=Math.max(48,batch>>1);
       else if(ms<35)batch=Math.min(192,batch+16);
     }catch(e){defer(row,e);}
     queued=true;setTimeout(step,35);return;
   }
   run().catch(e=>console.warn('[Inbox cleanup]',e.code||'retry'));
 }
 async function run(){
   if(working||scheduled)return;
   const row=next.get(Date.now(),0);if(!row)return;
   scheduled=true;
   try{await serial(async()=>{
     if(stopping())return;
     working=true;
     if(busy())throw Error('Storage worker busy');
     await clean(JSON.parse(row.job));
   },true);}
   catch(e){defer(row,e);}
   finally{working=false;scheduled=false;onRelease();kick();}
 }
 function kick(){if(!queued&&!stopping()){queued=true;setImmediate(step);}}
 setInterval(kick,10000).unref();
 if(pending())kick();
 return {remove,removeMessages,messagePlan,cleaning,replay,link,pruneMerge,folder,chatErased:id=>scope.get(hash(id))?.cut>0,
   reserved:p=>reserved.has(fold(p)),working:()=>working,pending,recordsPending,
   retry:()=>{db.exec('UPDATE inbox_deletions SET next_try=0');kick();},status:()=>db.prepare('SELECT token,attempts,next_try,problem,json_extract(job,\'$.stage\') stage FROM inbox_deletions').all()};
}
