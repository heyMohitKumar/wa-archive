import {createHash} from 'node:crypto';
export const hash=s=>createHash('sha256').update(s).digest('hex');
export function initFences(db){db.exec(`CREATE TABLE IF NOT EXISTS erased_scopes(scope TEXT PRIMARY KEY,cut INTEGER NOT NULL,epoch TEXT NOT NULL) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS erased_keys(scope TEXT,mid TEXT,PRIMARY KEY(scope,mid)) WITHOUT ROWID`);}
export function safeFolder(p){return typeof p==='string' && /^(Chats|Groups)\/[^/\\\x00-\x1f\x7f]+$/u.test(p) && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(p) && !['.','..'].includes(p.split('/')[1]);}

// A BLOB cannot equal any WhatsApp address or HTTP string, even if a caller
// knows the cleanup token. Keep the original rowids until the FTS5 delete
// trigger runs: inserting another message must never reuse a pending key.
const retired=(token,i)=>Buffer.from(`erase:${token}:${i}`);
export function installRecordCleanup(db){
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_erase_fts(
    token TEXT NOT NULL,k INTEGER NOT NULL,PRIMARY KEY(token,k)) WITHOUT ROWID`);
}
function detach(db,job,ids){
  // This index has its own independent rowids. Find them in ONE scan, before
  // the address can be reused. Public search always joins back to messages.
  db.prepare(`INSERT INTO inbox_erase_fts SELECT ?,rowid FROM messages_fts
    WHERE chat_id IN (SELECT value FROM json_each(?))`).run(job.token,JSON.stringify(ids));
  const move=db.prepare(`UPDATE messages SET chat_id=?,media_status=NULL,media_rel_path=NULL,
    drive_file_id=NULL,sender_jid=NULL,raw_message=NULL,wa_key=NULL,msg_type=NULL,
    reply_to_id=NULL,reply_to_preview=NULL,message_pinned=0 WHERE chat_id=?`);
  let n=0;
  for(const id of ids){
    const key=retired(job.token,job.aliases.indexOf(id));
    n+=move.run(key,id).changes;
    db.prepare("DELETE FROM archive_work WHERE kind='dirty' AND substr(k,1,?)=?")
      .run(key.length+3,key.toString()+'|||');
  }
  // The existing move trigger accounts for saved and expired files. Count
  // the message removal now, offsetting the delete trigger in each batch.
  db.prepare('UPDATE inbox_totals SET totalMessages=totalMessages-? WHERE id=1').run(n);
}
export function recordBatch(db,job,limit){
  db.pragma('secure_delete=ON');
  return db.transaction(()=>{
    const keys=db.prepare('SELECT k FROM inbox_erase_fts WHERE token=? ORDER BY k LIMIT ?')
      .pluck().all(job.token,limit);
    if(keys.length){
      const selected=JSON.stringify(keys);
      db.prepare(`DELETE FROM messages_fts WHERE rowid IN (SELECT value FROM json_each(?))
        AND chat_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.chat_id=messages_fts.chat_id AND m.msg_id=messages_fts.msg_id)`)
        .run(selected,JSON.stringify(job.aliases));
      db.prepare('DELETE FROM inbox_erase_fts WHERE token=? AND k IN (SELECT value FROM json_each(?))')
        .run(job.token,selected);
      return true;
    }
    for(let i=0;i<job.aliases.length;i++){
      const n=db.prepare(`DELETE FROM messages WHERE rowid IN
        (SELECT rowid FROM messages WHERE chat_id=? LIMIT ?)`).run(retired(job.token,i),limit).changes;
      if(!n)continue;
      db.prepare('UPDATE inbox_totals SET totalMessages=totalMessages+? WHERE id=1').run(n);
      return true;
    }
    return false;
  })();
}

// A message-only fence has no date cutoff. Preserve any older whole-chat
// cutoff and folder generation, including across linked PN/LID addresses.
export function eraseMessages(db,chat,aliases,ids){
  const mark=db.prepare('INSERT OR IGNORE INTO erased_scopes VALUES(?,0,?)');
  const key=db.prepare('INSERT OR IGNORE INTO erased_keys VALUES(?,?)');
  const digests=ids.map(hash);
  for(const alias of aliases){
    const scope=hash(alias);
    mark.run(scope,scope);
    for(const digest of digests)key.run(scope,digest);
  }
  db.pragma('secure_delete=ON');
  db.exec("INSERT INTO messages_fts(messages_fts,rank) VALUES('secure-delete',1)");
  const selected=JSON.stringify(ids);
  // One FTS scan per selection: its message and chat columns are unindexed.
  db.prepare(`DELETE FROM messages_fts WHERE chat_id=? AND msg_id IN (SELECT value FROM json_each(?))`).run(chat,selected);
  // A receipt or edit may have arrived on the linked address before the
  // original. messagePlan has ruled out another archived row on that address.
  for(const table of ['wa_delivery','pending_mutations']){
    const clear=db.prepare(`DELETE FROM ${table} WHERE chat=? AND id IN (SELECT value FROM json_each(?))`);
    for(const alias of aliases)clear.run(alias,selected);
  }
  const removed=db.prepare(`DELETE FROM messages WHERE chat_id=? AND msg_id IN (SELECT value FROM json_each(?))`).run(chat,selected);
  if(removed.changes!==ids.length)throw Error('Selection changed. Reopen the conversation.');
  const last=db.prepare(`SELECT timestamp,text_content,media_category,msg_type,revoked_at,revoke_label
    FROM messages WHERE chat_id=? ORDER BY timestamp DESC,rowid DESC LIMIT 1`).get(chat);
  const preview=last?.revoked_at ? `[${last.revoke_label||'Deleted'}]` :
    last?.text_content || (last ? `[${last.media_category||last.msg_type||'Message'}]` : '');
  db.prepare('UPDATE chats SET last_message_ts=?,last_message_preview=? WHERE chat_id=?').run(last?.timestamp||0,preview,chat);
}

// Store replay markers before removing any message keys from the live archive.
export function eraseRecords(db,job){initFences(db);const has=t=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
  db.pragma('secure_delete=ON');if(has('messages_fts'))db.exec("INSERT INTO messages_fts(messages_fts,rank) VALUES('secure-delete',1)");
  if(job.selective){const matches=new Set(job.digests);for(const id of job.aliases){const affected=db.prepare('SELECT msg_id FROM messages WHERE chat_id=?').all(id).filter(r=>matches.has(hash(r.msg_id)));
    for(const {msg_id} of affected){for(const [t,c,m] of [['messages','chat_id','msg_id'],['messages_fts','chat_id','msg_id'],['wa_delivery','chat','id'],['pending_mutations','chat','id']])if(has(t))db.prepare(`DELETE FROM ${t} WHERE ${c}=? AND ${m}=?`).run(id,msg_id);}
    if(affected.length){const last=db.prepare('SELECT timestamp,text_content,media_category FROM messages WHERE chat_id=? ORDER BY timestamp DESC,rowid DESC LIMIT 1').get(id);db.prepare('UPDATE chats SET last_message_ts=?,last_message_preview=? WHERE chat_id=?').run(last?.timestamp||0,last?.text_content||(last?.media_category?`[${last.media_category}]`:''),id);}
    const s=hash(id);db.prepare('INSERT INTO erased_scopes VALUES(?,?,?) ON CONFLICT(scope) DO NOTHING').run(s,job.cut,job.epoch);for(const h of matches)db.prepare('INSERT OR IGNORE INTO erased_keys VALUES(?,?)').run(s,h);
  }return;}
  const hasGen=db.pragma('table_info(chats)').some(c=>c.name==='incarnation');
  const fence=db.prepare('INSERT INTO erased_scopes VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET cut=excluded.cut,epoch=excluded.epoch WHERE excluded.cut>=cut');
  const key=db.prepare('INSERT OR IGNORE INTO erased_keys VALUES(?,?)');
  const scopes=job.aliases.map(hash);
  // Never apply an old deletion to a recreated chat with the same address.
  const ids=job.aliases.filter(id=>{const c=db.prepare('SELECT * FROM chats WHERE chat_id=?').get(id);return !c||!hasGen||job.instances.includes(c.incarnation)||(!c.incarnation);});
  // Clear source pointers in the same transaction as chat detachment. Saved
  // annotations, independently owned snapshots and file shares stay intact.
  if(has('space_sources')){
    const retire=db.prepare('UPDATE space_sources SET chat=NULL,instance=NULL,message=NULL WHERE chat=?');
    for(const id of ids)retire.run(id);
  }
  for(const s of scopes)fence.run(s,job.cut,job.token);
  for(const id of ids){let after='';for(;;){const rows=db.prepare('SELECT msg_id FROM messages WHERE chat_id=? AND msg_id>? ORDER BY msg_id LIMIT 512').all(id,after);if(!rows.length)break;for(const r of rows){const h=hash(r.msg_id);for(const s of scopes)key.run(s,h);}after=rows.at(-1).msg_id;}}
  if(job.stage==='records')detach(db,job,ids);
  for(const id of ids){
    if(job.stage!=='records'){
      for(const table of ['messages_fts','messages'])if(has(table))db.prepare(`DELETE FROM ${table} WHERE chat_id=?`).run(id);
    }
    for(const [table,col] of [['wa_delivery','chat'],['pending_mutations','chat'],['archive_names','jid'],['archive_rename_jobs','jid'],['groups_meta','jid'],['chats','chat_id']])if(has(table))db.prepare(`DELETE FROM ${table} WHERE ${col}=?`).run(id);
  }
  if(ids.length===job.aliases.length && !job.aliases.some(id=>db.prepare('SELECT 1 FROM messages WHERE sender_jid=? LIMIT 1').get(id))){for(const id of ids)db.prepare('DELETE FROM contacts WHERE id=? OR lid_jid=? OR pn_jid=?').run(id,id,id);}
}
