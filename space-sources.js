// A reference stores only an identity. A snapshot owns its metadata and, if
// applicable, a share in an asset outside the chat's folder.
import {createHash} from 'node:crypto';
import {validMedia} from './archive-storage.js';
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
        (stage='cleanup') = EXISTS(SELECT 1 FROM space_sources s WHERE s.asset=a.id)
        OR (stage IN ('ready','upload') AND (size IS NULL OR size<=0 OR md5 IS NULL OR sha256 IS NULL))
        OR (stage='ready' AND (remote_id IS NULL OR parent_id IS NULL OR attempted!=1))
        OR (stage='upload' AND local_stamp IS NULL) LIMIT 1`).get())
    throw Error('Invalid Space asset ownership');
  db.prepare('SELECT source_key,remote_path,parent_id,local_stamp,attempted,removing,attempts,next_try FROM space_assets LIMIT 0').get();
}

function describe(row) {
  const file = row.media_category ? {
    name:resolveDownloadFileName({row,relPath:row.media_rel_path,extFromMime:mime.extension(row.mime_type || '')}),
    mime:row.mime_type || mime.lookup(row.file_name || '') || 'application/octet-stream',
    category:row.media_category
  } : null;
  return {text:row.text_content || '',sender:row.from_me ? 'You' : row.sender_name || row.sender_jid || row.display_name,
    conversation:row.display_name,timestamp:row.timestamp,file};
}

const liveJoin = `LEFT JOIN chats c ON c.chat_id=s.chat AND c.incarnation=s.instance
  LEFT JOIN messages m ON m.chat_id=c.chat_id AND m.msg_id=s.message AND m.revoked_at IS NULL`;

export const sourceCategory = `(SELECT CASE WHEN s.snapshot IS NOT NULL
  THEN json_extract(s.snapshot,'$.file.category') ELSE m.media_category END
  FROM space_sources s ${liveJoin} WHERE s.entry_id=e.id)`;

// This predicate resolves references at query time. A deleted source contributes
// no search terms even if cleanup of the retired messages is still in progress.
export const sourceSearch = `EXISTS(SELECT 1 FROM space_sources s ${liveJoin}
  WHERE s.entry_id=e.id AND instr(lower(CASE WHEN s.snapshot IS NOT NULL THEN
    coalesce(json_extract(s.snapshot,'$.text'),'')||' '||coalesce(json_extract(s.snapshot,'$.file.name'),'')
  WHEN m.msg_id IS NOT NULL THEN coalesce(routed_text(m.text_content,s.hidden_tags),'')||' '||
    CASE WHEN m.media_category IS NOT NULL THEN coalesce(document_name(m.raw_message,m.media_rel_path,
      CASE WHEN s.hidden_tags IS NULL THEN m.file_name END,m.mime_type),'') ELSE '' END
  ELSE '' END),lower(?)))`;

export function spaceSources(db, files, expected) {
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
  function detail(entry) {
    const s = origin.get(entry.id);
    if (!s) return;
    const m = s.chat && !s.snapshot && read.get(s.chat,s.instance,s.message);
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
    return {info,row:read.get(s.chat,s.instance,s.message)};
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
  return {save,copy,detail,capture,file,retry,merge,holds,
    upload:(entry,meta,asset)=>insert.run(entry,null,null,null,JSON.stringify(meta),asset,null)};
}
