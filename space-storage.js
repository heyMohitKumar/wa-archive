// The asset row is also the durable job. All storage mutations run in the
// archive's existing serial lane. No path or storage ID comes from the client.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {pipeline} from 'node:stream/promises';
import {validMedia,publish} from './archive-storage.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function requireSafe(ok) {
  if (!ok) throw Error('Space file verification failed');
}
export function validAssetPath(a) {
  return typeof a.id === 'string' && uuid.test(a.id) && typeof a.remote_path === 'string' &&
    /^Spaces\/Attachments\/\d{4}\/(0[1-9]|1[0-2])\/[a-f0-9-]+$/.test(a.remote_path) &&
    path.posix.basename(a.remote_path) === a.id;
}
function relative(a) {
  requireSafe(validAssetPath(a));
  return a.remote_path;
}
function regular(file) {
  const st = fs.lstatSync(file,{throwIfNoEntry:false});
  if (!st) return null;
  requireSafe(st.isFile() && st.size > 0 && fs.realpathSync(file) === path.resolve(file));
  return st;
}
const stamp = st => [st.dev,st.ino,st.ctimeMs,st.size].join(':');
function localFile(dir,a) {
  return path.resolve(dir,'space_outbox',path.posix.basename(relative(a)));
}
// A database backup alone cannot attest to the presence of a local file.
// Revalidate restored bytes before making a new inode available to readers.
export function stagedFile(dir,a) {
  try {
    const st = regular(localFile(dir,a));
    return !!st && stamp(st) === a.local_stamp;
  } catch { return false; }
}
function sync(file) {
  const fd = fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export async function inspectBytes(file) {
  const before = regular(file);
  requireSafe(before);
  const sha = createHash('sha256'), md5 = createHash('md5');
  for await (const chunk of fs.createReadStream(file,{flags:fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW})) {
    sha.update(chunk); md5.update(chunk);
  }
  const after = regular(file);
  requireSafe(before.ino === after?.ino && before.ctimeMs === after.ctimeMs && before.size === after.size);
  return {sha256:sha.digest('base64'),md5:md5.digest('hex'),size:before.size};
}
function matches(expected,actual) {
  requireSafe(actual && (!expected.sha256 || expected.sha256 === actual.sha256) &&
    (!expected.md5 || expected.md5 === actual.md5) && (!expected.size || expected.size === actual.size));
}
const folded = s => s.normalize('NFC').toLowerCase();

// Walk exact parent listings instead of trusting --stat on Drive. A different
// owner, duplicate, shortcut or failed listing must never look like absence.
export function spaceRemote(remote,exec) {
  const drive = /^[\w-]+:/.test(remote);
  async function inspect(rel,create=false) {
    const parts = rel.split('/');
    let parent = remote, flags = [], parentId;
    if (!drive) {
      parent = path.resolve(remote);
      if (create) fs.mkdirSync(parent,{recursive:true});
      if (!fs.existsSync(parent)) return null;
      requireSafe(fs.realpathSync(parent) === parent);
    }
    for (const [index,name] of parts.entries()) {
      const last = index === parts.length-1;
      if (!drive) {
        const target = path.join(parent,name);
        const st = fs.lstatSync(target,{throwIfNoEntry:false});
        if (!st && !last && create) fs.mkdirSync(target,{mode:0o700});
        if (!st && !last && !create) return null;
        if (last) {
          if (!st) return {target,flags,parentId};
          const bytes = await inspectBytes(target);
          return {target,flags,parentId,id:st.dev+':'+st.ino,...bytes};
        }
        const dir = fs.lstatSync(target);
        requireSafe(dir.isDirectory());
        parentId = dir.dev+':'+dir.ino;
        parent = target;
        continue;
      }
      const target = parent+(parent.endsWith(':')?'':'/')+name;
      async function lookup() {
        const args = ['lsjson',parent,...flags,'--no-modtime','--no-mimetype',
          ...(last ? ['--hash','--hash-type','MD5'] : [])];
        const rows = JSON.parse((await exec('rclone',args,{maxBuffer:16*1024*1024})).stdout);
        requireSafe(Array.isArray(rows));
        const found = rows.filter(x=>folded(x.Path) === folded(name));
        requireSafe(found.length <= 1);
        const f = found[0];
        if (f) requireSafe(f.Path === name && f.ID && (!f.OrigID || f.OrigID === f.ID) && f.IsDir === !last);
        return f;
      }
      let f = await lookup();
      if (!last && !f && create) {
        await exec('rclone',['mkdir',target,...flags,'--drive-skip-shortcuts']);
        f = await lookup();
        requireSafe(f);
      }
      if (last) {
        const safe = [...flags,'--drive-skip-shortcuts'];
        if (!f) return {target,flags:safe,parentId};
        requireSafe(f.Size > 0 && f.Hashes?.md5);
        return {target,flags:safe,parentId,id:f.ID,md5:f.Hashes.md5,size:f.Size};
      }
      if (!f) return null;
      parentId = f.ID;
      parent = remote.split(':')[0]+':';
      flags = ['--drive-root-folder-id',parentId];
    }
  }
  async function verify(a,allowMissing=false) {
    const r = await inspect(relative(a));
    requireSafe(r && (!a.parent_id || r.parentId === a.parent_id));
    if (!r.id && allowMissing) return r;
    requireSafe(r.id && (!a.remote_id || r.id === a.remote_id) && r.md5 === a.md5 && r.size === a.size);
    if (r.sha256) matches(a,r);
    return r;
  }
  return {drive,inspect,verify};
}

export function spaceStorage({db,dir,tmp,outbox,remote,exec,alternatives,serial,stopping,notify}) {
  const root = path.resolve(dir,'space_outbox');
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  requireSafe(fs.realpathSync(root) === root);
  const local = a => localFile(dir,a);
  const staged = a => stagedFile(dir,a);
  const store = spaceRemote(remote,exec);
  const get = db.prepare('SELECT * FROM space_assets WHERE id=?');
  const due = db.prepare("SELECT * FROM space_assets WHERE stage!='ready' AND next_try<=? ORDER BY next_try,rowid LIMIT 1");
  const owners = db.prepare('SELECT 1 FROM space_sources WHERE asset=? LIMIT 1');
  const inArchive = db.prepare('SELECT 1 FROM messages WHERE drive_file_id=? LIMIT 1');
  let sources, running = false, timer;

  function markStaged(a) {
    const st = regular(local(a));
    requireSafe(st && st.size === a.size);
    sync(root);
    db.prepare(`UPDATE space_assets SET stage='upload',local_stamp=?,attempts=0,next_try=0
      WHERE id=? AND stage=?`).run(stamp(st),a.id,a.stage);
  }
  function allocate(key,sha256,size,md5=null) {
    const id = randomUUID();
    const month = new Date(Date.now()+330*60000).toISOString().slice(0,7).replace('-','/');
    const rel = 'Spaces/Attachments/'+month+'/'+id;
    db.prepare(`INSERT INTO space_assets(id,source_key,remote_path,stage,sha256,size,md5)
      VALUES(?,?,?,?,?,?,?)`).run(id,key,rel,md5?'cleanup':'capture',sha256,size,md5);
    return id;
  }
  // Journal an unowned upload before publishing its inode. A crash or failed
  // entry transaction leaves a verified cleanup job, never an untracked file.
  // No await between reservation and adoption by the operation transaction.
  function reserve(upload) {
    sync(upload.path);
    const id = allocate(null,upload.sha256,upload.size,upload.md5);
    try {
      publish(upload.path,local(get.get(id)));
      return id;
    } finally { kick(); }
  }
  function adopt(id) {
    const a = get.get(id);
    requireSafe(a?.stage==='cleanup' && !a.attempted && !owners.get(id));
    markStaged(a);
  }

  async function source(row) {
    requireSafe(row && row.media_status === 'saved' && validMedia(row.media_rel_path) &&
      row.media_rel_path.startsWith(row.folder_rel_path+'/Media/'));
    const candidates = [row.media_rel_path,...alternatives(row.media_rel_path)];
    for (const rel of candidates) {
      requireSafe(validMedia(rel));
      const file = path.resolve(outbox,rel);
      const st = regular(file);
      if (st) return {file,size:st.size};
    }
    for (const rel of candidates) {
      const r = await store.inspect(rel);
      if (!r?.id) continue;
      if (store.drive) requireSafe(row.drive_file_id && r.id === row.drive_file_id);
      return {file:store.drive?null:r.target,remote:r,size:r.size};
    }
    throw Error('Source attachment unavailable');
  }

  async function capture(a) {
    const row = sources.capture(a.id);
    const src = await source(row);
    const temp = path.join(tmp,randomUUID()+'.part');
    try {
      if (src.file) {
        await pipeline(fs.createReadStream(src.file,{flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW}),
          fs.createWriteStream(temp,{flags:'wx',mode:0o600}));
      } else {
        await exec('rclone',['copyto',src.remote.target,temp,...src.remote.flags,'--quiet']);
      }
      const bytes = await inspectBytes(temp);
      matches(a,bytes);
      if (src.remote) matches(src.remote,bytes);
      else matches(await inspectBytes(src.file),bytes);
      sync(temp);
      // Commit the expected digest before publication so restart can verify a
      // published inode even when interrupted between publication and release.
      if (!owners.get(a.id)) return;
      db.prepare("UPDATE space_assets SET sha256=?,md5=?,size=? WHERE id=?").run(bytes.sha256,bytes.md5,bytes.size,a.id);
      publish(temp,local(a));
      markStaged(get.get(a.id));
    } finally { fs.rmSync(temp,{force:true}); }
  }

  async function upload(a) {
    const file = local(a);
    if (regular(file)) {
      matches(a,await inspectBytes(file));
      if (!staged(a)) {
        markStaged(a);
        a = get.get(a.id);
      }
    }
    if (!owners.get(a.id)) return;
    const r = await store.inspect(relative(a),true);
    if (!owners.get(a.id)) return;
    // A restored pending upload can lack the local outbox. If neither copy
    // exists, recapture the exact source against the original digests.
    if (!r?.id && !a.remote_id && a.source_key && !regular(file) && sources.capture(a.id)) {
      db.prepare("UPDATE space_assets SET stage='capture',local_stamp=NULL,next_try=0 WHERE id=?").run(a.id);
      return;
    }
    requireSafe(r && (!a.parent_id || a.parent_id === r.parentId));
    if (!r.id) {
      requireSafe(!a.remote_id && staged(a));
      db.prepare('UPDATE space_assets SET attempted=1,parent_id=? WHERE id=?').run(r.parentId,a.id);
      await exec('rclone',['copyto',file,r.target,...r.flags,'--immutable','--checksum','--quiet']);
    } else requireSafe(a.attempted);
    const confirmed = await store.verify(get.get(a.id));
    requireSafe((!r.id || r.id === confirmed.id) && !inArchive.get(confirmed.id));
    db.prepare('UPDATE space_assets SET remote_id=?,parent_id=? WHERE id=?').run(confirmed.id,confirmed.parentId,a.id);
    if (regular(file)) {
      matches(a,await inspectBytes(file));
      requireSafe(staged(a));
      fs.unlinkSync(file);
      sync(root);
    }
    db.prepare("UPDATE space_assets SET stage='ready',attempts=0 WHERE id=? AND stage='upload'").run(a.id);
  }

  async function cleanup(a) {
    const file = local(a);
    if (regular(file)) {
      requireSafe(a.sha256 && a.size && (!a.local_stamp || staged(a)));
      matches(a,await inspectBytes(file));
    }
    if (a.attempted) {
      const r = await store.verify(a,!a.remote_id || a.removing);
      if (r.id) {
        // Never adopt an unrecorded Drive ID for a destructive operation.
        requireSafe(a.remote_id && r.id === a.remote_id && !owners.get(a.id));
        requireSafe(!inArchive.get(r.id));
        db.prepare("UPDATE space_assets SET removing=1 WHERE id=? AND stage='cleanup'").run(a.id);
        await exec('rclone',['deletefile',r.target,...r.flags,'--drive-use-trash=true','--retries','1']);
        requireSafe(!(await store.verify(a,true)).id);
      }
    }
    requireSafe(!owners.get(a.id));
    if (regular(file)) {
      matches(a,await inspectBytes(file));
      requireSafe(!owners.get(a.id) && (!a.local_stamp || staged(a)));
      fs.unlinkSync(file);
      sync(root);
    }
    db.prepare("DELETE FROM space_assets WHERE id=? AND stage='cleanup'").run(a.id);
  }

  async function step() {
    if (stopping()) return;
    const a = due.get(Date.now());
    if (!a) return;
    try {
      if (a.stage === 'cleanup') await cleanup(a);
      else if (a.stage === 'upload') await upload(a);
      else if (a.md5 && regular(local(a))) {
        matches(a,await inspectBytes(local(a)));
        markStaged(a);
      } else await capture(a);
    } catch {
      // Persist only scheduling metadata. Never log names, paths or content.
      const delay = Math.min(3600000,5000*2**Math.min(10,a.attempts));
      db.prepare('UPDATE space_assets SET attempts=attempts+1,next_try=? WHERE id=? AND stage=?')
        .run(Date.now()+delay,a.id,a.stage);
    }
    notify({type:'spaces_changed'});
  }
  function kick() {
    if (running || stopping() || !sources) return;
    clearTimeout(timer);
    running = true;
    serial(step).finally(()=>{
      running = false;
      if (stopping()) return;
      const next = db.prepare("SELECT min(next_try) FROM space_assets WHERE stage!='ready'").pluck().get();
      if (next !== null) timer = setTimeout(kick,Math.max(0,next-Date.now())).unref();
    });
  }
  function start(service) { sources = service; kick(); }

  // The caller rechecks the entry after I/O. Never return a client-selected
  // path or rely on an HTTP directory listing cached before a rename.
  async function locate({asset:a,row}) {
    if (!a) return source(row);
    const file = local(a);
    if (a.stage === 'upload' && staged(a)) {
      // Pin this verified inode across the asynchronous handoff to the reader.
      // Publication may remove the staging name as soon as Drive is verified.
      return {file,fd:fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW),size:a.size};
    }
    requireSafe(a.remote_id);
    const r = await store.verify(a);
    return {file:store.drive?null:r.target,remote:r,size:r.size};
  }
  return {start,kick,allocate,reserve,adopt,locate,staged};
}

// One reader per response (also reused by the streaming ZIP writer). Bound
// concurrent Drive processes, propagate truncated transfers and cancel on close.
export function spaceReader(files,sources) {
  let readers = 0;
  async function open(id,range) {
    const item = sources.file(id);
    if (!item) return null;
    if (readers >= 4) throw Error('Attachment readers busy');
    readers++;
    let released = false, fd;
    const release = ()=>{
      if (!released) {
        readers--; released=true;
        if (fd !== undefined) fs.closeSync(fd);
      }
    };
    try {
      const location = await files.locate(item);
      fd = location.fd;
      const current = sources.file(id);
      requireSafe(current && current.asset?.id === item.asset?.id &&
        current.row?.incarnation === item.row?.incarnation && current.row?.msg_id === item.row?.msg_id &&
        current.row?.chat_id === item.row?.chat_id && current.row?.media_rel_path === item.row?.media_rel_path);
      const {size,file,remote} = location;
      const slice = range?.(size);
      if (slice === -1) { release(); return {invalid:true,size}; }
      const start = slice?.start ?? 0, end = slice?.end ?? (size-1);
      let stream, child;
      if (file) {
        stream = fs.createReadStream(file,{fd,start,end,flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW});
        fd = undefined; // createReadStream owns it now
      }
      else {
        child = spawn('rclone',['cat',remote.target,...remote.flags,'--offset',String(start),
          '--count',String(end-start+1),'--timeout=90s','--contimeout=15s','--retries=1','--quiet'],
          {stdio:['ignore','pipe','ignore']});
        stream = child.stdout;
        child.once('error',()=>stream.destroy(Error('Attachment unavailable')));
      }
      function destroy() { stream.destroy(); child?.kill(); release(); }
      stream.once('close',()=>{child?.kill();release();});
      // Opening can race an aborted request before the pipeline is attached.
      stream.on('error',release);
      return {stream,destroy,start,end,size,partial:!!slice,info:item.info};
    } catch (err) { release(); throw err; }
  }
  return open;
}
