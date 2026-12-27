import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {safeFolder} from './erase-store.js';
import {mediaName} from './archive-utils.js';

// This path is entirely synchronous. Reuse one read buffer across the sweep
// instead of allocating another 128 KiB for every transcript and attachment.
const digestBuffer=Buffer.allocUnsafe(128*1024);
export function fileDigest(file, algorithm='sha256', encoding='hex'){
  const hash=createHash(algorithm), buf=digestBuffer;
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try {
    let n;
    while((n=fs.readSync(fd,buf))>0)hash.update(buf.subarray(0,n));
    return hash.digest(encoding);
  } finally { fs.closeSync(fd); }
}

function stat(file){ return fs.lstatSync(file,{throwIfNoEntry:false}); }
export function publish(source,target){
  if(source===target)return;
  const before=stat(source);
  if(!before?.isFile())throw Error('Expected a regular source file');
  fs.mkdirSync(path.dirname(target),{recursive:true});
  // Publish a complete inode without any overwrite window, even across devices.
  try { fs.linkSync(source,target); }
  catch(e){
    if(e.code==='EXDEV'){
      const tmp=path.join(path.dirname(target),`.transfer-${randomUUID()}`);
      try{
        fs.copyFileSync(source,tmp,fs.constants.COPYFILE_EXCL);
        if(fileDigest(tmp)!==fileDigest(source))throw Error('Copy verification failed');
        fs.linkSync(tmp,target);
      } finally {fs.rmSync(tmp,{force:true});}
    } else if(e.code!=='EEXIST')throw e;
  }
  const after=stat(target);
  if(!after?.isFile()||after.size!==before.size||
    ((before.dev!==after.dev||before.ino!==after.ino)&&fileDigest(source)!==fileDigest(target)))
    throw Error('Different files share a destination; both retained');
  fs.unlinkSync(source);
}

export function mergeDirectoryRecursive(src,dst){
  if(!src||!dst||path.resolve(src)===path.resolve(dst)||!stat(src))return;
  if(!stat(src).isDirectory()||path.resolve(dst).startsWith(path.resolve(src)+path.sep))
    throw Error('Unsafe source directory');
  fs.mkdirSync(dst,{recursive:true});
  if(!stat(dst).isDirectory()||fs.realpathSync(dst)!==path.resolve(dst))throw Error('Unsafe destination directory');
  for(const entry of fs.readdirSync(src,{withFileTypes:true})){
    const a=path.join(src,entry.name),b=path.join(dst,entry.name);
    if(entry.isDirectory())mergeDirectoryRecursive(a,b);
    else publish(a,b);
  }
  fs.rmdirSync(src); // never recursive: concurrent additions must survive
}

export function validMedia(p){
  return typeof p==='string'&&/^(Chats|Groups)\/[^/]+\/Media\//.test(p)&&
    !/[\x00-\x1f\\]/.test(p)&&p.split('/').every(x=>x&&x!=='.'&&x!=='..');
}

// On Google Drive, lsjson --stat on a directory can return a synthetic root
// with no ID. The parent's children have real IDs, including duplicate names.
export async function driveFolders(exec,remote,paths,expectedId){
  const parent=path.posix.dirname(paths[0]);
  if(!paths.every(p=>safeFolder(p)&&path.posix.dirname(p)===parent))
    throw Error('Invalid archive folder lookup');
  let entries;
  try{
    const {stdout}=await exec('rclone',['lsjson',`${remote}/${parent}`,'--no-modtime','--no-mimetype'],
      {maxBuffer:8*1024*1024});
    entries=JSON.parse(stdout);
  }catch(e){
    if(expectedId||![3,4].includes(e.code))throw e;
    entries=[]; // A new archive may not have a Chats or Groups directory yet.
  }
  const ids=paths.map(p=>{
    const matches=entries.filter(f=>f.Path===path.posix.basename(p));
    if(!matches.length)return null;
    const [f]=matches;
    if(matches.length!==1||!f.IsDir||!f.ID||(f.OrigID&&f.OrigID!==f.ID))
      throw Object.assign(Error('Unverified Drive folder'),{code:'AMBIGUOUS_FOLDER'});
    return f.ID;
  });
  // After an interrupted move the source may have gone. The caller must
  // still verify the saved file IDs at the destination before completing.
  if(expectedId&&(ids[0]?ids[0]!==expectedId:!ids[1]))
    throw Object.assign(Error('Drive folder identity changed'),{code:'FOLDER_ID_MISMATCH'});
  return ids;
}

// Drive permits equal names under the same parent. Do not collapse these
// entries with a last-writer-wins Map or let an ordinary copy pick a winner.
export function driveInventory(entries){
  const byPath=new Map(),blocked=new Set(),duplicateRoots=new Set();
  let duplicateFiles=0,divergent=0;
  for(const f of entries){
    const p=f.Path?.replace(/\/$/,'');
    if(!p||!/^(Chats|Groups)\//.test(p))continue;
    if(f.OrigID&&f.OrigID!==f.ID)blocked.add(p);
    if(!byPath.has(p))byPath.set(p,[f]);
    else byPath.get(p).push(f);
  }
  for(const [p,all] of byPath){
    if(all.length<2)continue;
    blocked.add(p);
    if(all.every(f=>f.IsDir)&&p.split('/').length===2)duplicateRoots.add(p);
    if(all.some(f=>!f.IsDir)){
      duplicateFiles++;
      if(new Set(all.map(f=>f.Hashes?.md5)).size>1)divergent++;
    }
  }
  const unsafe=p=>{
    for(let s=p;s!=='.'&&s!=='/';s=path.posix.dirname(s))if(blocked.has(s))return true;
    return false;
  };
  const treeUnsafe=p=>unsafe(p)||[...blocked].some(k=>k.startsWith(p+'/'));
  function anchored(root,id){
    if(!id||!duplicateRoots.has(root))return false;
    return byPath.get(root).filter(x=>x.ID===id&&(!x.OrigID||x.OrigID===id)).length===1;
  }
  return {byPath,unsafe,treeUnsafe,anchored,counts:{duplicateFolders:duplicateRoots.size,duplicateFiles,divergent}};
}

export function installStorage(db){
  db.transaction(()=>{
    const columns=db.pragma('table_info(messages)').map(c=>c.name);
    for(const col of ['download_attempts','retry_after'])if(!columns.includes(col))
      db.exec(`ALTER TABLE messages ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS storage_jobs(
        seq INTEGER PRIMARY KEY,chat TEXT NOT NULL,instance TEXT NOT NULL,
        kind TEXT NOT NULL,src TEXT NOT NULL,dst TEXT NOT NULL,info TEXT NOT NULL,
        attempts INTEGER DEFAULT 0,due INTEGER DEFAULT 0,problem TEXT, UNIQUE(kind,src));
      CREATE INDEX IF NOT EXISTS storage_owner ON storage_jobs(chat);
      CREATE TABLE IF NOT EXISTS archive_work(kind TEXT,k TEXT,PRIMARY KEY(kind,k)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS archive_health(name TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE IF NOT EXISTS send_operations(token TEXT PRIMARY KEY,mid TEXT,phase TEXT,created INTEGER);
      CREATE INDEX IF NOT EXISTS operation_message ON send_operations(mid);
      CREATE TABLE IF NOT EXISTS participant_work(sender TEXT PRIMARY KEY);
      CREATE TRIGGER IF NOT EXISTS work_sender AFTER UPDATE OF sender_name,sender_jid ON messages
        WHEN new.file_name IS NOT NULL AND new.from_me=0 AND new.chat_id LIKE '%@g.us'
        AND (old.sender_name IS NOT new.sender_name OR old.sender_jid IS NOT new.sender_jid) BEGIN
        INSERT INTO participant_work VALUES(new.sender_jid) ON CONFLICT DO NOTHING;
      END;
      CREATE INDEX IF NOT EXISTS retry_download ON messages(retry_after)
        WHERE media_status IN ('failed','pending');
      CREATE TRIGGER IF NOT EXISTS work_insert AFTER INSERT ON messages BEGIN
        INSERT INTO archive_work VALUES('dirty',new.chat_id||'|||'||new.year_month) ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER IF NOT EXISTS work_update AFTER UPDATE OF chat_id,media_status,file_name,media_rel_path,
        drive_file_id,text_content,sender_name,edited_at,revoked_at ON messages BEGIN
        INSERT INTO archive_work VALUES('dirty',new.chat_id||'|||'||new.year_month) ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER IF NOT EXISTS work_chat AFTER DELETE ON chats BEGIN
        DELETE FROM archive_work WHERE kind='dirty' AND substr(k,1,length(old.chat_id)+3)=old.chat_id||'|||';
      END;
    `);
  })();
}

// SQLite is the set: rolled-back transactions cannot leave phantom work in RAM.
export function workSet(db,kind){
  const put=db.prepare('INSERT OR IGNORE INTO archive_work VALUES(?,?)');
  const del=db.prepare('DELETE FROM archive_work WHERE kind=? AND k=?');
  const count=db.prepare('SELECT count(*) n FROM archive_work WHERE kind=?');
  const list=db.prepare('SELECT k FROM archive_work WHERE kind=?');
  return {add:k=>put.run(kind,k),delete:k=>del.run(kind,k),
    get size(){return count.get(kind).n;},
    [Symbol.iterator](){return list.all(kind).map(x=>x.k).values();}};
}

export function storageJobs({db,outbox,transcripts,remote,exec,dirty,changed,notify,guard=()=>{}}){
  const owner=db.prepare('SELECT * FROM chats WHERE chat_id=?');
  const pending=db.prepare('SELECT * FROM storage_jobs WHERE chat=? ORDER BY seq');
  const remove=db.prepare('DELETE FROM storage_jobs WHERE seq=?');
  const update=db.prepare('UPDATE storage_jobs SET info=? WHERE seq=?');
  const bySource=db.prepare('SELECT * FROM storage_jobs WHERE kind=? AND src=?');
  const message=db.prepare('SELECT * FROM messages WHERE chat_id=? AND msg_id=?');
  const statRemote=async p=>{
    try{
      const item=JSON.parse((await exec('rclone',['lsjson',`${remote}/${p}`,'--stat','--hash','--hash-type','MD5'])).stdout);
      if(item.IsDir||!item.Size||!item.Hashes?.md5||item.OrigID&&item.OrigID!==item.ID)throw Error('Unverified attachment');
      return {hash:item.Hashes.md5,id:item.ID};
    }catch(e){if([3,4].includes(e.code))return null;throw e;}
  };
  function enqueue(chat,kind,src,dst,info){
    const instance=owner.get(chat)?.incarnation;
    if(!instance)throw Error('Missing owner');
    const old=bySource.get(kind,src);
    if(old){
      if(old.chat!==chat||old.instance!==instance||old.dst!==dst||JSON.parse(old.info).mid!==info.mid)
        throw Error('Conflicting operation');
      return;
    }
    db.prepare('INSERT INTO storage_jobs(chat,instance,kind,src,dst,info) VALUES(?,?,?,?,?,?)')
      .run(chat,instance,kind,src,dst,JSON.stringify(info));
  }
  function folder(chat,src,dst,oldName,newName,folderId){
    if(!safeFolder(src)||!safeFolder(dst))throw Error('Invalid archive directory');
    enqueue(chat,'folder',src,dst,{oldName,newName,folderId});
    for(const m of db.prepare('SELECT DISTINCT year_month FROM messages WHERE chat_id=?').all(chat))
      dirty.add(`${chat}|||${m.year_month}`);
  }
  function file(row,name){
    if(!row.media_rel_path||name===row.file_name)return;
    if(!validMedia(row.media_rel_path))throw Error('Unsafe source path');
    if(Buffer.byteLength(name)>240)name=mediaName(name.replace(/ \[[^\]]+\]\.[^.]+$/,''),row.chat_id,row.msg_id,path.extname(name).slice(1));
    if(name===row.file_name)return;
    const dst=path.posix.join(path.posix.dirname(row.media_rel_path),name);
    if(!validMedia(dst)||path.posix.basename(dst)!==name)throw Error('Unsafe filename');
    enqueue(row.chat_id,'file',row.media_rel_path,dst,{mid:row.msg_id});
  }
  async function moveFile(j,info){
    const m=message.get(j.chat,info.mid);
    if(!m||m.media_rel_path!==j.src||db.prepare('SELECT 1 FROM messages WHERE media_rel_path=?').get(j.dst))
      throw Error('Attachment ownership changed');
    const src=path.join(outbox,j.src),dst=path.join(outbox,j.dst);
    let id=null;
    if(m.media_status==='saved'){
      const a=await statRemote(j.src),b=await statRemote(j.dst);
      if(a&&m.drive_file_id&&m.drive_file_id!==a.id)throw Error('Drive identity mismatch');
      const local=stat(src)?src:stat(dst)?dst:null;
      const digest=local?fileDigest(local,'md5'):null;
      const expected=info.hash||a?.hash||digest;
      if(!expected||[digest,a?.hash,b?.hash].some(h=>h&&h!==expected))
        throw Error('Missing or conflicting saved file');
      if(!a&&!b&&!local)throw Error('Saved file unavailable');
      if(!info.hash){info.hash=expected;update.run(JSON.stringify(info),j.seq);}
      if(a&&!b)await exec('rclone',['moveto',`${remote}/${j.src}`,`${remote}/${j.dst}`,'--immutable','--checksum']);
      if(a||b||m.drive_file_id){
        const verified=b||await statRemote(j.dst);
        if(verified?.hash!==expected)throw Error('Drive rename incomplete');
        id=verified.id||null;
      }
    }
    // Pending downloads commit synchronously; refresh local existence after awaits.
    if(stat(src))publish(src,dst);
    db.transaction(()=>{
      const name=path.posix.basename(j.dst);
      if(!db.prepare('UPDATE messages SET file_name=?,media_rel_path=?,drive_file_id=? WHERE chat_id=? AND msg_id=? AND media_rel_path=?')
        .run(name,j.dst,id,j.chat,info.mid,j.src).changes)throw Error('Media row changed');
      db.prepare('UPDATE messages_fts SET file_name=? WHERE chat_id=? AND msg_id=?').run(name,j.chat,info.mid);
      remove.run(j.seq);
    })();
    notify(j.chat);
  }
  async function finish(j,moveFolder,plan){
    const c=owner.get(j.chat),info=JSON.parse(j.info);
    if(!c||c.incarnation!==j.instance)throw Error('Stale chat generation');
    guard(j.src,j.dst,j.kind);
    if(j.kind==='file')return moveFile(j,info);
    if(c.folder_rel_path!==j.dst||db.prepare('SELECT 1 FROM chats WHERE chat_id<>? AND folder_rel_path=?').get(j.chat,j.src))
      throw Error('Folder ownership changed');
    if(j.src!==j.dst){
      for(const root of [outbox,transcripts])mergeDirectoryRecursive(path.join(root,j.src),path.join(root,j.dst));
      for(const k of changed)if(k.startsWith(j.src+'/'))changed.delete(k);
      await moveFolder(j.src,j.dst,info.folderId);
    }
    db.transaction(()=>{
      plan(c,info.oldName,info.newName);
      remove.run(j.seq);
    })();
  }
  async function drain(chat,moveFolder,plan){
    for(;;){
      const jobs=pending.all(chat);
      if(!jobs.length)return;
      for(const j of jobs){
        try {await finish(j,moveFolder,plan);}
        catch(e){
          db.prepare('UPDATE storage_jobs SET attempts=attempts+1,due=?,problem=? WHERE seq=?')
            .run(Date.now()+Math.min(3600000,30000*2**Math.min(7,j.attempts)),String(e.code||'verification').slice(0,32),j.seq);
          throw e;
        }
      }
    }
  }
  function alternatives(p){
    if(!validMedia(p))return [];
    const root=p.split('/').slice(0,2).join('/');
    const jobs=db.prepare('SELECT * FROM storage_jobs WHERE (kind=? AND dst=?) OR (kind=? AND src=?)').all('folder',root,'file',p);
    return jobs.flatMap(j=>{
      const info=JSON.parse(j.info);
      if(j.kind==='file')return info.hash&&!j.problem?[j.dst]:[];
      if(j.src===j.dst)return [];
      const row=db.prepare('SELECT drive_file_id FROM messages WHERE media_rel_path=? AND chat_id=?').get(p,j.chat);
      return row?.drive_file_id?[j.src+p.slice(root.length)]:[];
    });
  }
  return {folder,file,drain,alternatives,has:chat=>!!pending.get(chat)};
}
