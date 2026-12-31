// Decisions belong to an account and message, independent of the lifetime of
// the chat, entry or hashtag. Only surviving references need the display mask.
import {createHash, randomUUID} from 'node:crypto';

export function normalizeTag(value) {
  const body = value.replace(/^#/,'').normalize('NFD');
  if (!/^[a-zA-Z0-9_\u0900-\u097f\p{M}]+$/u.test(body) ||
      !/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*$/u.test(body)) return null;
  return '#'+body.toLowerCase().normalize('NFC');
}

function* leadingTags(text) {
  for (const match of text.matchAll(/\S+/gu)) {
    const token = match[0];
    if (!token.startsWith('#') || token.length > 256) break;
    const tag = normalizeTag(token);
    if (!tag) break;
    yield {tag,start:match.index,end:match.index+token.length};
  }
}

export function routedText(text, hidden) {
  if (!text || !hidden) return text;
  const mask = new Set(JSON.parse(hidden));
  let result = '', cursor = 0;
  for (const {tag,start,end} of leadingTags(text)) {
    if (!mask.has(tag)) continue;
    result += text.slice(cursor,start);
    cursor = end;
    while (cursor < text.length && /\s/u.test(text[cursor])) cursor++;
  }
  return cursor ? (result + text.slice(cursor)).trimStart() : text;
}

const eventKey = (chat,id)=>createHash('sha256').update(JSON.stringify([chat,id])).digest();

// Only a fresh, verified Notes delivery can join an album. Store its scoped
// digest on the message so deletion also removes membership. No time buckets.
export function albumKey(chat,kind,id) {
  return eventKey([chat.chat_id,chat.incarnation,kind],id);
}

function albumGroup(db,chat,album) {
  const members=db.prepare(`SELECT msg_id,text_content FROM messages WHERE chat_id=? AND note_album=?
    AND from_me=1 AND media_category IS NOT NULL AND edited_at IS NULL AND revoked_at IS NULL
    ORDER BY timestamp,rowid LIMIT 101`).all(chat,album);
  if (members.length>100) return;
  const captions=members.filter(m=>leadingTags(m.text_content || '').next().value);
  if (captions.length===1) return {caption:captions[0],members};
}

function reference(db,chat,instance,message,space,hidden,now) {
  const id=randomUUID();
  db.prepare("INSERT INTO space_entries(id,space_id,kind,text,created_at) VALUES(?,?,'reference','',?)")
    .run(id,space,now);
  db.prepare('INSERT INTO space_sources(entry_id,chat,instance,message,hidden_tags) VALUES(?,?,?,?,?)')
    .run(id,chat,instance,message,hidden);
  return id;
}

// Pin the destination at caption arrival (or explicit linking). A later
// reassignment of a tag must never route the rest to a different Space.
const destinationKey=(album,caption,tag,space)=>eventKey(['album',album.toString('hex'),caption,tag],space);
function saveMember(db,chat,instance,message,space,hidden,now) {
  const key=eventKey(['album-save',chat,instance,message],space);
  if (!db.prepare('INSERT OR IGNORE INTO space_routes(event) VALUES(?)').run(key).changes) return;
  if (db.prepare(`SELECT 1 FROM space_sources s JOIN space_entries e ON e.id=s.entry_id
    WHERE s.chat=? AND s.instance=? AND s.message=? AND e.space_id=?`).get(chat,instance,message,space)) return;
  return reference(db,chat,instance,message,space,hidden,now);
}

function shareCaption(db,chat,instance,group,album,space,tag,hidden,now,changed) {
  const key=destinationKey(album,group.caption.msg_id,tag,space);
  if (!db.prepare('INSERT OR IGNORE INTO space_routes(event) VALUES(?)').run(key).changes) return;
  let time=now;
  for (const m of group.members) if (m!==group.caption) {
    if (saveMember(db,chat,instance,m.msg_id,space,hidden,++time)) changed?.(chat,m.msg_id);
  }
}

export function noteRouter(db,changed) {
  const record = db.prepare('INSERT INTO space_routes(event) VALUES(?) ON CONFLICT DO NOTHING');
  const known = db.prepare('SELECT 1 FROM space_routes WHERE event=?');
  const match = db.prepare('SELECT id FROM spaces WHERE hashtag=? AND archived=0');
  const touch = db.prepare('UPDATE spaces SET activity=?,version=version+1 WHERE id=?');
  // Called in the archive insert transaction, including for negative decisions.
  return (chat, message, fresh, album) => {
    const event = eventKey(chat.chat_id,message.msg_id);
    if (!record.run(event).changes || !fresh) return false;
    let group;
    if (album) {
      db.prepare('UPDATE messages SET note_album=? WHERE chat_id=? AND msg_id=?')
        .run(album,chat.chat_id,message.msg_id);
      group=albumGroup(db,chat.chat_id,album);
    }
    const caption=group?.caption || message;
    const inherit=caption.msg_id!==message.msg_id;
    const destinations = new Map();
    for (const {tag} of leadingTags(caption.text_content || '')) {
      const space = match.get(tag);
      if (space && inherit && !known.get(destinationKey(album,caption.msg_id,tag,space.id))) continue;
      if (space) destinations.set(space.id,tag);
    }
    if (!destinations.size) return false;
    const hidden = JSON.stringify([...destinations.values()]), now = Date.now();
    for (const [space,tag] of destinations) {
      const save=group ? saveMember : reference;
      save(db,chat.chat_id,chat.incarnation,message.msg_id,space,hidden,now);
      if (group && !inherit)
        shareCaption(db,chat.chat_id,chat.incarnation,group,album,space,tag,hidden,now,changed);
      touch.run(now,space);
    }
    return true;
  };
}

// A missed tag can be linked explicitly from the original Notes bubble.
// Keep the original replay decision; only the selected send is saved.
export function noteLinks(db, isNotes, photos, changed) {
  const known = db.prepare('SELECT 1 FROM space_routes WHERE event=?');
  const assigned = db.prepare('SELECT archived FROM spaces WHERE hashtag=?');
  const original = db.prepare(`SELECT m.msg_id,m.from_me,m.text_content,m.revoked_at,m.edited_at,m.note_album
    FROM messages m JOIN chats c USING(chat_id)
    WHERE c.chat_id=? AND c.incarnation=? AND c.is_group=0 AND m.msg_id=?`);
  const existing = db.prepare(`SELECT e.id FROM space_sources s JOIN space_entries e ON e.id=s.entry_id
    WHERE s.chat=? AND s.instance=? AND s.message=? AND e.space_id=? LIMIT 1`);
  // A local label on the other album pages makes the result visible without
  // turning a private routing decision into a caption, search text or quote.
  const tags=db.prepare(`SELECT DISTINCT p.hashtag FROM space_sources s
    JOIN space_entries e ON e.id=s.entry_id JOIN spaces p ON p.id=e.space_id
    WHERE s.chat=? AND s.instance=(SELECT incarnation FROM chats WHERE chat_id=s.chat) AND s.message=?
    AND s.hidden_tags IS NOT NULL AND p.hashtag IN (SELECT value FROM json_each(s.hidden_tags))
    ORDER BY p.hashtag`).pluck();
  function inherited(chat,m) {
    if (!m.from_me || !m.media_category || m.revoked_at || m.edited_at || m.photo_pair?.hd===m.msg_id ||
        m.text_content?.trimStart().startsWith('#') || !isNotes(chat)) return;
    const found=tags.all(chat,m.msg_id);
    if (found.length) return found;
  }
  function missing(chat,m) {
    if (!m?.from_me || m.revoked_at || m.edited_at || !m.text_content?.trimStart().startsWith('#') ||
        !isNotes(chat) || !known.get(eventKey(chat,m.msg_id)) || m.photo_pair?.hd===m.msg_id) return;
    for (const {tag} of leadingTags(m.text_content)) {
      if (tag.length <= 128 && !assigned.get(tag)) return tag;
    }
  }
  function link(b,space,check,now) {
    const {chat_id:chat,incarnation,msg_id:id,hashtag:tag} = b;
    check(!space.archived && !space.hashtag,409,'Choose an active space without a hashtag.');
    const message = original.get(chat,incarnation,id);
    check(missing(chat,message) === tag && photos?.lookup(chat,id)?.hd.msg_id!==id,409,
      'The message or hashtag changed. Reopen You (Notes) and check the space.');
    db.prepare('UPDATE spaces SET hashtag=?,version=version+1 WHERE id=?').run(tag,space.id);
    const saved = existing.get(chat,incarnation,id,space.id);
    // Apply the same display mask as a new delivery with multiple tags.
    const hidden = new Set();
    for (const token of leadingTags(message.text_content)) {
      if (assigned.get(token.tag)?.archived === 0) hidden.add(token.tag);
    }
    const mask=JSON.stringify([...hidden]);
    const entry=saved?.id || reference(db,chat,incarnation,id,space.id,mask,now);
    if (message.note_album) {
      const group=albumGroup(db,chat,message.note_album);
      if (group?.caption.msg_id===id)
        shareCaption(db,chat,incarnation,group,message.note_album,space.id,tag,mask,now,changed);
    }
    db.prepare('UPDATE spaces SET activity=? WHERE id=?').run(now,space.id);
    return entry;
  }
  // Older archives discarded album keys. Proximity can suggest a set for
  // review, never authorize a save. Require one caption and complete, unique
  // pairs throughout the window, and recheck the exact set on confirmation.
  function review(chat,id) {
    if (!photos || !isNotes(chat)) return;
    const first=photos.lookup(chat,id);
    if (!first || first.base.msg_id!==id || first.base.album || !first.base.from_me) return;
    const {timestamp,text_content}=first.base;
    const tags=[...leadingTags(text_content || '')];
    if (tags.length!==1) return;
    const tag=tags[0].tag;
    const space=db.prepare('SELECT id,name FROM spaces WHERE hashtag=? AND archived=0').get(tag);
    const instance=db.prepare('SELECT incarnation FROM chats WHERE chat_id=? AND is_group=0').pluck().get(chat);
    if (!space || !instance) return;
    const decision=eventKey(['review-photos',chat,instance,id],space.id);
    if (known.get(decision)) return;
    const rows=db.prepare(`SELECT msg_id,media_category,from_me,media_status,note_album,reply_to_id
      FROM messages WHERE chat_id=? AND timestamp BETWEEN ? AND ? ORDER BY timestamp,rowid LIMIT 101`)
      .all(chat,timestamp-10,timestamp+15);
    if (rows.length<4 || rows.length>100 || rows[0].msg_id!==id || rows.length%2) return;
    const ids=[],children=[], cache=new Map();
    for (const r of rows) {
      if (!r.from_me || r.media_category!=='Photos' || r.media_status!=='saved' || r.note_album ||
          r.reply_to_id || !known.get(eventKey(chat,r.msg_id))) return;
      const pair=photos.lookup(chat,r.msg_id,cache);
      if (!pair || pair.base.album || pair.hd.album || pair.base.forwarded ||
          (pair.base.msg_id!==id && pair.base.text_content)) return;
      if (r.msg_id===pair.base.msg_id) {
        ids.push(r.msg_id);
        children.push(pair.hd.msg_id);
      }
    }
    if (ids.length*2!==rows.length || !children.every(mid=>rows.some(r=>r.msg_id===mid))) return;
    const refs=db.prepare(`SELECT e.id,s.message,s.hidden_tags,e.kind,e.pinned,e.version,e.text,e.edited_at,e.reply_to
      FROM space_sources s JOIN space_entries e ON e.id=s.entry_id
      WHERE s.chat=? AND s.instance=? AND s.message IN (SELECT value FROM json_each(?))
      AND e.space_id=? AND s.hidden_tags IS NOT NULL LIMIT 3`)
      .all(chat,instance,JSON.stringify([...ids,...children]),space.id);
    const keep=refs.find(r=>r.message===id),extra=refs.find(r=>r.message===children[0]);
    if (!keep || refs.length!==(extra ? 2 : 1) || !JSON.parse(keep.hidden_tags).includes(tag)) return;
    if (extra && (first.hd.text_content!==text_content || extra.kind!=='reference' || extra.pinned || extra.version!==1 || extra.text ||
        extra.edited_at || extra.reply_to || extra.hidden_tags!==keep.hidden_tags ||
        db.prepare('SELECT 1 FROM space_entries WHERE reply_to=? LIMIT 1').get(extra.id) ||
        db.prepare(`SELECT 1 FROM space_operations WHERE result_id=? OR (batch IS NOT NULL AND
          EXISTS (SELECT 1 FROM json_each(batch,'$.ids') WHERE value=?)) LIMIT 1`).get(extra.id,extra.id))) return;
    const confirm=eventKey([chat,instance,id,tag,space.id,space.name,keep.id,extra?.id,ids],children).toString('hex');
    return {preview:{ids,tag,name:space.name,duplicate:!!extra,confirm},instance,space,decision,keep,extra,children};
  }
  function applyPhotos(b,check,now) {
    const plan=review(b.chat_id,b.msg_id);
    check(plan && plan.instance===b.incarnation && plan.preview.confirm===b.confirm,409,
      'The photos or Space changed. Reopen You (Notes) to review them again.');
    const {preview,instance,space,decision,keep,extra,children}=plan;
    db.prepare('INSERT INTO space_routes(event) VALUES(?)').run(decision);
    if (extra) db.prepare('DELETE FROM space_entries WHERE id=?').run(extra.id);
    for (let i=1;i<preview.ids.length;i++) {
      if (!existing.get(b.chat_id,instance,children[i],space.id) &&
          saveMember(db,b.chat_id,instance,preview.ids[i],space.id,keep.hidden_tags,now+i))
        changed?.(b.chat_id,preview.ids[i]);
    }
    db.prepare('UPDATE spaces SET activity=?,version=version+1 WHERE id=?').run(now,space.id);
    return keep.id;
  }
  return {missing,inherited,link,review,applyPhotos};
}

// Baileys delivers new offline stanzas as append. Requested history can also
// surface as notify, losing requestId when buffered. Require the actual stanza
// on this socket for either type. A local send has its own commit path.
export function noteArrivals(self) {
  const pending = new Set();
  return {
    frame(node) {
      const a = node?.attrs;
      if (!a?.id || !self(a.from) || (a.recipient && !self(a.recipient)) ||
          a.category === 'peer' || a.participant || a.edit || !Array.isArray(node.content) ||
          !node.content.some(c=>c.tag === 'enc' || c.tag === 'plaintext')) return;
      pending.add(a.id);
      if (pending.size > 4096) pending.delete(pending.values().next().value);
    },
    take(upsert, message) {
      if (message.key?.fromMe !== true || !self(message.key.remoteJid)) return false;
      return pending.delete(message.key.id) && !upsert.requestId &&
        (upsert.type === 'notify' || upsert.type === 'append') && !message.messageStubType;
    }
  };
}
