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

export function noteRouter(db) {
  const record = db.prepare('INSERT INTO space_routes(event) VALUES(?) ON CONFLICT DO NOTHING');
  const match = db.prepare('SELECT id FROM spaces WHERE hashtag=? AND archived=0');
  const insert = db.prepare("INSERT INTO space_entries(id,space_id,kind,text,created_at) VALUES(?,?,'reference','',?)");
  const source = db.prepare('INSERT INTO space_sources(entry_id,chat,instance,message,hidden_tags) VALUES(?,?,?,?,?)');
  const touch = db.prepare('UPDATE spaces SET activity=?,version=version+1 WHERE id=?');
  // Called in the archive insert transaction, including for negative decisions.
  return (chat, message, fresh) => {
    const event = createHash('sha256').update(JSON.stringify([chat.chat_id,message.msg_id])).digest();
    if (!record.run(event).changes || !fresh) return false;
    const destinations = new Map();
    for (const {tag} of leadingTags(message.text_content || '')) {
      const space = match.get(tag);
      if (space) destinations.set(space.id,tag);
    }
    if (!destinations.size) return false;
    const hidden = JSON.stringify([...destinations.values()]), now = Date.now();
    for (const space of destinations.keys()) {
      const id = randomUUID();
      insert.run(id,space,now);
      source.run(id,chat.chat_id,chat.incarnation,message.msg_id,hidden);
      touch.run(now,space);
    }
    return true;
  };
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
