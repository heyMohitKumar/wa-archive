// A private note belongs to one incarnation. Draft contents never reach this
// module. Browsers can reconcile old, opaque incarnation IDs after going offline.
import {createHash, randomUUID} from 'node:crypto';

export function validateChatPrivacy(db, legacy=false) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('chat_notes','chat_transitions')").all();
  if (!tables.length && legacy && (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='archive_health'").get() ||
      !db.prepare("SELECT 1 FROM archive_health WHERE name='archive_id'").get())) return;
  if (tables.length!==2 ||
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='chat_retired'").get() ||
      db.prepare(`SELECT 1 FROM chat_notes n LEFT JOIN chats c USING(chat_id)
        WHERE n.incarnation IS NOT c.incarnation OR NOT length(n.body) OR NOT length(n.version) OR n.updated_at<=0 LIMIT 1`).get() ||
      db.prepare("PRAGMA foreign_key_check(chat_transitions)").get() ||
      !db.prepare("SELECT 1 FROM archive_health WHERE name='archive_id' AND length(value)=36").get())
    throw Error('Invalid chat note or conversation identity');
}

export function chatPrivacy(db,notify) {
  db.transaction(()=>{
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_notes (
        chat_id TEXT PRIMARY KEY REFERENCES chats(chat_id) ON DELETE CASCADE,
        incarnation TEXT NOT NULL, version TEXT NOT NULL, updated_at INTEGER NOT NULL,
        body TEXT NOT NULL CHECK(length(body)>0)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS chat_transitions (
        previous TEXT PRIMARY KEY, chat_id TEXT REFERENCES chats(chat_id) ON DELETE SET NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS chat_transitions_target ON chat_transitions(chat_id);
      CREATE TRIGGER IF NOT EXISTS chat_retired AFTER DELETE ON chats
      WHEN length(OLD.incarnation)>0 BEGIN
        INSERT OR IGNORE INTO chat_transitions(previous) VALUES(OLD.incarnation);
      END;
    `);
    db.prepare("INSERT OR IGNORE INTO archive_health VALUES('archive_id',?)").run(randomUUID());
  }).immediate();
  const id = db.prepare("SELECT value FROM archive_health WHERE name='archive_id'").pluck().get();
  const owner = db.prepare("SELECT value FROM archive_health WHERE name='archive_owner'").pluck();
  let scope = owner.get() || id;
  function account(jid) {
    if (!jid) return;
    const digest = createHash('sha256').update(JSON.stringify([id,jid])).digest('hex');
    // The first account inherits drafts started while the archive was offline.
    db.prepare("INSERT OR IGNORE INTO archive_health VALUES('first_account',?)").run(digest);
    const first = db.prepare("SELECT value FROM archive_health WHERE name='first_account'").pluck().get();
    const next = digest===first ? id : digest;
    if (scope===next) return;
    db.prepare("INSERT OR REPLACE INTO archive_health VALUES('archive_owner',?)").run(next);
    scope = next;
    notify({type:'archive_identity'});
  }
  const chat = db.prepare('SELECT incarnation FROM chats WHERE chat_id=?').pluck();
  const note = db.prepare('SELECT version,updated_at,body FROM chat_notes WHERE chat_id=?');
  const metadata = db.prepare('SELECT version,updated_at FROM chat_notes WHERE chat_id=?');
  const save = db.prepare(`INSERT INTO chat_notes(chat_id,incarnation,version,updated_at,body) VALUES(?,?,?,?,?)
    ON CONFLICT(chat_id) DO UPDATE SET version=excluded.version,updated_at=excluded.updated_at,body=excluded.body`);
  const reply = db.prepare(`SELECT msg_id,from_me,sender_name,substr(coalesce(nullif(text_content,''),file_name,media_category,'Message'),1,120) AS snippet
    FROM messages WHERE chat_id=? AND msg_id=? AND revoked_at IS NULL`);
  // Called inside the verified LID -> phone-number transaction. The old note
  // must be read before deleting its owner cascades to chat_notes.
  function merge(from,to,move) {
    const prior = note.get(from.chat_id);
    move();
    const instance = chat.get(to);
    db.prepare('UPDATE chat_transitions SET chat_id=? WHERE previous=?').run(to,from.incarnation);
    if (!prior) return;
    const current = note.get(to);
    const body = current && current.body!==prior.body ? current.body+'\n\n——\n\n'+prior.body : prior.body;
    save.run(to,instance,randomUUID(),Date.now(),body);
  }

  const valid = value=>typeof value==='string' && !!value && value.length<=180 && !value.includes('\0');
  function current({chat_id,incarnation}) {
    return valid(chat_id) && valid(incarnation) && chat.get(chat_id)===incarnation;
  }
  function checkSend(target,params,replyId) {
    // Legacy clients and new-number sends do not have a stored draft.
    if (params.incarnation===undefined && params.archive===undefined) return;
    if (target!==params.chat_id || params.archive!==scope || !current(params))
      throw Object.assign(Error('Conversation changed. Reopen it before sending.'),{statusCode:409});
    if (replyId && (!valid(replyId) || !reply.get(target,replyId)))
      throw Object.assign(Error('Reply target unavailable. Review this draft before sending.'),{statusCode:409});
  }
  function install(app) {
    app.get('/api/chat-context',(req,res)=>{
      const {after=''}=req.query;
      if (typeof after!=='string' || after.length>180) return res.sendStatus(400);
      const changes = db.prepare(`SELECT t.previous,c.chat_id,c.incarnation FROM chat_transitions t
        LEFT JOIN chats c USING(chat_id) WHERE t.previous>? ORDER BY t.previous LIMIT 201`).all(after);
      res.json({scope,changes:changes.slice(0,200),more:changes.length>200});
    });
    app.get('/api/reply-target',(req,res)=>{
      const {chat_id,msg_id}=req.query;
      if (!current(req.query) || !valid(msg_id)) return res.sendStatus(404);
      const row=reply.get(chat_id,msg_id);
      if (!row) return res.sendStatus(404);
      res.json({...row,sender_name:row.from_me?'You':row.sender_name});
    });
    app.get('/api/chat-note',(req,res)=>{
      if (!current(req.query)) return res.sendStatus(404);
      const row = (req.query.meta==='1'?metadata:note).get(req.query.chat_id);
      res.json({note:row || null});
    });
    app.post('/api/chat-note',(req,res)=>{
      if (!req.is('application/json') || req.get('X-Archive-Action')!=='chat-note') return res.sendStatus(403);
      const data=req.body || {}, {chat_id,incarnation,action,version,body,confirm}=data;
      const deleting = action==='delete';
      const allowed=['chat_id','incarnation','action','version',deleting?'confirm':'body'];
      if (!Object.keys(data).every(k=>allowed.includes(k)) ||
          (deleting ? confirm!==chat_id : action!=='save' || typeof body!=='string' || !body.trim() || body.includes('\0')))
        return res.status(400).json({error:'Check the note and try again.'});
      const updated=db.transaction(()=>{
        if (!current(data)) return false;
        const old=note.get(chat_id);
        if ((old?.version ?? null)!==version || (deleting && !old)) return false;
        if (deleting) db.prepare('DELETE FROM chat_notes WHERE chat_id=?').run(chat_id);
        else save.run(chat_id,incarnation,randomUUID(),Date.now(),body);
        return {note:note.get(chat_id) || null};
      }).immediate();
      if (!updated) return res.status(409).json({error:'This conversation or note changed. Reopen the note before saving.'});
      notify({type:'chat_note',chat_id,incarnation});
      res.json(updated);
    });
  }
  return {install,account,merge,checkSend};
}
