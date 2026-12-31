// A reference stores only an identity. A snapshot owns its metadata and, if
// applicable, a share in an asset outside the chat's folder.
import {createHash} from 'node:crypto';
import {validMedia} from './archive-storage.js';
import {validAssetPath} from './space-storage.js';
import {resolveDownloadFileName} from './archive-utils.js';
import {routedText} from './space-routing.js';
import mime from 'mime-types';

export function migrateSources(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS space_assets (
      id TEXT PRIMARY KEY NOT NULL,
      source_key TEXT,
      remote_path TEXT NOT NULL UNIQUE,
      stage TEXT NOT NULL CHECK(stage IN ('capture','upload','ready','cleanup')),
      sha256 TEXT, md5 TEXT, size INTEGER,
      remote_id TEXT UNIQUE, parent_id TEXT, local_stamp TEXT,
      attempted INTEGER NOT NULL DEFAULT 0,
      removing INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_try INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS space_shared ON space_assets(source_key) WHERE stage!='cleanup';
    CREATE INDEX IF NOT EXISTS space_work ON space_assets(next_try) WHERE stage!='ready';
    CREATE TABLE IF NOT EXISTS space_sources (
      entry_id TEXT PRIMARY KEY NOT NULL REFERENCES space_entries(id) ON DELETE CASCADE,
      chat TEXT, instance TEXT, message TEXT,
      snapshot TEXT CHECK(snapshot IS NULL OR json_valid(snapshot)),
      asset TEXT REFERENCES space_assets(id)
    );
    CREATE INDEX IF NOT EXISTS space_origins ON space_sources(chat,instance,message);
    CREATE INDEX IF NOT EXISTS space_owners ON space_sources(asset);
    CREATE TRIGGER IF NOT EXISTS space_last_owner AFTER DELETE ON space_sources
    WHEN OLD.asset IS NOT NULL AND NOT EXISTS(SELECT 1 FROM space_sources WHERE asset=OLD.asset)
    BEGIN
      UPDATE space_assets SET stage='cleanup',attempts=0,next_try=0 WHERE id=OLD.asset;
    END;
  `);
}

export function validateSources(db, allowLegacy) {
  const n = db.prepare("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('space_sources','space_assets')").pluck().get();
  if (!n && allowLegacy && !db.prepare("SELECT 1 FROM space_entries WHERE kind IN ('reference','snapshot','attachment')").get()) return;
  if (n !== 2 || db.prepare('PRAGMA foreign_key_check(space_sources)').get() ||
      db.prepare(`SELECT 1 FROM space_entries e LEFT JOIN space_sources s ON s.entry_id=e.id
        WHERE (e.kind IN ('reference','snapshot','attachment')) != (s.entry_id IS NOT NULL)
          OR (e.kind='reference' AND (snapshot IS NOT NULL OR asset IS NOT NULL))
          OR (e.kind IN ('snapshot','attachment') AND
            (snapshot IS NULL OR (json_extract(snapshot,'$.file') IS NOT NULL) != (asset IS NOT NULL))) LIMIT 1`).get() ||
      db.prepare(`SELECT 1 FROM space_assets a WHERE
        (stage='cleanup') = EXISTS(SELECT 1 FROM space_sources s WHERE s.asset=a.id) LIMIT 1`).get())
    throw Error('Invalid Space asset ownership');
  // Stream the journal, using the worker's exact path rules. Check only
  // persisted evidence here. A valid snapshot cannot prove that bytes exist.
  const rows = db.prepare(`SELECT id,source_key,remote_path,stage,sha256,md5,size,remote_id,parent_id,
    local_stamp,attempted,removing,attempts,next_try FROM space_assets`);
  for (const a of rows.iterate()) {
    if (!validAssetPath(a) || !Number.isSafeInteger(a.next_try) || a.next_try<0 ||
        !Number.isSafeInteger(a.attempts) || a.attempts<0 ||
        ![0,1].includes(a.attempted) || ![0,1].includes(a.removing) ||
        (a.attempted && !a.parent_id) || (a.remote_id!==null && (!a.remote_id || !a.attempted)) ||
        (a.removing && (a.stage!=='cleanup' || !a.remote_id)) ||
        (a.stage==='capture' && (!a.source_key || a.remote_id)) ||
        (a.stage==='ready' && !a.remote_id) || (a.stage==='upload' && !a.local_stamp) ||
        (['ready','upload'].includes(a.stage) && (!Number.isSafeInteger(a.size) || a.size<=0 ||
          !/^[a-f0-9]{32}$/.test(a.md5) || !/^[A-Za-z0-9+/]{43}=$/.test(a.sha256))))
      throw Error('Invalid Space asset or pending job');
  }
}

function describe(row) {
  const file = row.media_category ? {
    name:resolveDownloadFileName({row,relPath:row.media_rel_path,extFromMime:mime.extension(row.mime_type || ''),full:true}),
    mime:row.mime_type || mime.lookup(row.file_name || '') || 'application/octet-stream',
    category:row.media_category
  } : null;
  return {text:row.text_content || '',sender:row.from_me ? 'You' : row.sender_name || row.sender_jid || row.display_name,
    conversation:row.display_name,timestamp:row.timestamp,file};
}

export function spaceSources(db, files, expected, photoPairs) {
  db.function('routed_text',{deterministic:true},routedText);
  // A physical message removal also retires the pointer within the same chat.
  db.exec(`CREATE TRIGGER IF NOT EXISTS space_message_removed AFTER DELETE ON messages
    WHEN typeof(OLD.chat_id)='text'
    BEGIN
      UPDATE space_sources SET chat=NULL,instance=NULL,message=NULL
      WHERE chat=OLD.chat_id AND message=OLD.msg_id AND instance=(SELECT incarnation FROM chats WHERE chat_id=OLD.chat_id);
    END;`);
  const match = `FROM chats c JOIN messages m USING(chat_id)
    WHERE c.chat_id=? AND c.incarnation=? AND m.msg_id=?`;
  const read = db.prepare(`SELECT m.*,c.display_name,c.is_group,c.incarnation,c.folder_rel_path ${match}`);
  const present = db.prepare(`SELECT 1 ${match} AND m.revoked_at IS NULL`);
  const origin = db.prepare('SELECT * FROM space_sources WHERE entry_id=?');
  const owned = db.prepare(`SELECT a.* FROM space_assets a JOIN space_sources s ON s.asset=a.id WHERE s.entry_id=?`);
  const pending = db.prepare(`SELECT DISTINCT a.id,a.stage,a.remote_path,a.local_stamp
    FROM space_sources s JOIN space_assets a ON a.id=s.asset
    JOIN messages m ON m.chat_id=s.chat AND m.msg_id=s.message
    WHERE s.chat=@chat AND s.instance=@instance AND a.stage IN ('capture','upload') AND a.remote_id IS NULL
    AND (@cut IS NULL OR (m.timestamp>0 AND m.timestamp<@cut)) AND (@path IS NULL OR m.media_rel_path=@path)`);
  const insert = db.prepare('INSERT INTO space_sources(entry_id,chat,instance,message,snapshot,asset,hidden_tags) VALUES(?,?,?,?,?,?,?)');
  const findAsset = db.prepare("SELECT id FROM space_assets WHERE source_key=? AND stage!='cleanup'");
  function save(id,b,check) {
    const row = read.get(b.chat_id,b.incarnation,b.msg_id);
    check(row && !row.revoked_at,404,'Original unavailable');
    const snapshot = !!row.is_group || row.chat_id.endsWith('@g.us') || b.independent === true;
    let asset = null;
    if (snapshot && (row.media_category || row.media_rel_path)) {
      check(row.media_category && row.media_status === 'saved' && validMedia(row.media_rel_path) &&
        row.media_rel_path.startsWith(row.folder_rel_path+'/Media/'),409,'Attachment unavailable. Retry when archived.');
      const {sha256,size} = expected(row.raw_message);
      const key = createHash('sha256').update(JSON.stringify([row.incarnation,row.msg_id,sha256])).digest('hex');
      asset = findAsset.get(key)?.id || files.allocate(key,sha256,size);
    }
    const kind = snapshot ? 'snapshot' : 'reference';
    db.prepare('UPDATE space_entries SET kind=? WHERE id=?').run(kind,id);
    insert.run(id,row.chat_id,row.incarnation,row.msg_id,snapshot ? JSON.stringify(describe(row)) : null,asset,null);
  }
  function copy(from,to) {
    const s = origin.get(from);
    insert.run(to,s.chat,s.instance,s.message,s.snapshot,s.asset,s.hidden_tags);
  }
  // Keep the caption and original link on the source message. A live
  // reference can serve its higher-quality file once it has arrived.
  function reference(s) {
    const m=read.get(s.chat,s.instance,s.message);
    if (m?.media_category!=='Photos' || m.revoked_at) return m;
    const pair=photoPairs?.lookup(s.chat,s.message);
    if (!pair || pair.base.msg_id!==s.message || pair.hd.media_status!=='saved') return m;
    const hd=read.get(s.chat,s.instance,pair.hd.msg_id);
    return {...hd,text_content:m.text_content,timestamp:m.timestamp};
  }
  function detail(entry) {
    const s = origin.get(entry.id);
    if (!s) return;
    const m = s.chat && !s.snapshot && reference(s);
    const live = s.snapshot ? s.chat && present.get(s.chat,s.instance,s.message) : m && !m.revoked_at;
    entry.original = live ? {chat_id:s.chat,incarnation:s.instance,msg_id:s.message} : null;
    // The archive's storage label can contain the original caption.
    entry.source = s.snapshot ? JSON.parse(s.snapshot) : live
      ? describe(s.hidden_tags ? {...m,file_name:null,text_content:routedText(m.text_content,s.hidden_tags)} : m) : null;
    if (entry.source?.file) {
      const a = owned.get(entry.id);
      let stage = a ? a.stage : m.media_status === 'saved' ? 'source' : 'unavailable';
      if (stage === 'upload' && !files.staged(a)) stage = 'unavailable';
      Object.assign(entry.source.file,{stage,retrying:!!a?.attempts,
        url:['source','ready','upload'].includes(stage) ? '/api/spaces/files/'+entry.id : null});
    }
  }
  function capture(id) {
    const s = db.prepare('SELECT * FROM space_sources WHERE asset=? LIMIT 1').get(id);
    return s && read.get(s.chat,s.instance,s.message);
  }
  function file(id) {
    const entry = {id};
    detail(entry);
    const info = entry.source?.file;
    if (!info?.url) return null;
    const a = owned.get(id);
    if (a) return {info,asset:a};
    const s = origin.get(id);
    return {info,row:reference(s)};
  }
  function fileChecks(id) {
    const item = file(id);
    if (!item) throw Error('Attachment unavailable');
    if (item.asset) return {size:item.asset.size,sha256:item.asset.sha256};
    return expected(item.row.raw_message);
  }
  function retry(id,check) {
    const a = owned.get(id);
    check(a && ['capture','upload'].includes(a.stage),409,'No pending copy');
    db.prepare('UPDATE space_assets SET next_try=0 WHERE id=?').run(a.id);
  }
  function merge(old,dest) {
    db.prepare('UPDATE space_sources SET chat=?,instance=? WHERE chat=? AND instance=?')
      .run(dest.chat_id,dest.incarnation,old.chat_id,old.incarnation);
  }
  function holds(c,cut=null,path=null) {
    if (!c) return false;
    for (const a of pending.iterate({chat:c.chat_id,instance:c.incarnation,cut,path})) {
      if (a.stage === 'capture' || !files.staged(a)) return true;
    }
    return false;
  }
  return {save,copy,detail,capture,file,fileChecks,retry,merge,holds,
    upload:(entry,meta,asset)=>insert.run(entry,null,null,null,JSON.stringify(meta),asset,null)};
}
