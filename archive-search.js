// Keep substring lookup separate from the word-prefix FTS index: an invoice
// suffix may occur in the middle of a word. Index only searchable fields.
export function installSearchIndex(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(timestamp);
    CREATE INDEX IF NOT EXISTS idx_saved_time ON messages(timestamp)
      WHERE media_category IS NOT NULL AND media_status='saved'`);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='message_substrings'").get()) return;
  db.transaction(() => db.exec(`
    CREATE VIRTUAL TABLE message_substrings USING fts5(text_content,file_name,sender_name,
      content='messages', tokenize='trigram', detail=none);
    INSERT INTO message_substrings(message_substrings) VALUES('rebuild');
    INSERT INTO message_substrings(message_substrings,rank) VALUES('secure-delete',1);
    CREATE TRIGGER substring_insert AFTER INSERT ON messages BEGIN
      INSERT INTO message_substrings(rowid,text_content,file_name,sender_name)
        VALUES(new.rowid,new.text_content,new.file_name,new.sender_name);
    END;
    CREATE TRIGGER substring_delete AFTER DELETE ON messages BEGIN
      INSERT INTO message_substrings(message_substrings,rowid,text_content,file_name,sender_name)
        VALUES('delete',old.rowid,old.text_content,old.file_name,old.sender_name);
    END;
    CREATE TRIGGER substring_update AFTER UPDATE OF text_content,file_name,sender_name ON messages
    WHEN old.text_content IS NOT new.text_content OR old.file_name IS NOT new.file_name OR old.sender_name IS NOT new.sender_name BEGIN
      INSERT INTO message_substrings(message_substrings,rowid,text_content,file_name,sender_name)
        VALUES('delete',old.rowid,old.text_content,old.file_name,old.sender_name);
      INSERT INTO message_substrings(rowid,text_content,file_name,sender_name)
        VALUES(new.rowid,new.text_content,new.file_name,new.sender_name);
    END;
  `)).immediate();
}

export function substringFilter(q, params, {chatNames=false, phone=false, originals=false}={}) {
  const terms = String(q || '').trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return '';
  if (terms.length > 32 || String(q).length > 1024) throw new RangeError('Search is limited to 32 words and 1024 characters.');
  const fields = ['m.text_content','m.file_name','m.sender_name'];
  if (originals) fields.push('(SELECT text FROM original_names WHERE rowid=m.rowid)');
  if (chatNames) fields.push('c.display_name');
  if (phone) fields.push('c.phone_number');
  const literal = t => '%' + t.replace(/[\\%_]/g,'\\$&') + '%';
  const parts = terms.map((term,i) => {
    params['word'+i] = literal(term);
    return '(' + fields.map(f => `${f} LIKE @word${i} ESCAPE '\\'`).join(' OR ') + ')';
  });
  // A trigram is a necessary (not sufficient) condition. Short terms use
  // the ordered timeline/chat index and the page limit instead.
  const anchor = terms.find(t => Array.from(t).length >= 3);
  if (anchor) {
    params.trigram = '"' + Array.from(anchor).slice(0,3).join('').replaceAll('"','""') + '"';
    let candidates = 'SELECT rowid FROM message_substrings WHERE message_substrings MATCH @trigram';
    if (originals) candidates += ' UNION ALL SELECT rowid FROM original_names WHERE original_names MATCH @trigram';
    if (chatNames) {
      params.chatWord = literal(anchor);
      candidates += ` UNION ALL SELECT msg.rowid FROM chats ch CROSS JOIN messages msg ON msg.chat_id=ch.chat_id
        WHERE ch.display_name LIKE @chatWord ESCAPE '\\' ${phone ? "OR ch.phone_number LIKE @chatWord ESCAPE '\\'" : ''}`;
    }
    parts.unshift(`m.rowid IN (${candidates})`);
  }
  return ' AND ' + parts.join(' AND ');
}

// Return only ordered integer keys. Even a one-letter query can be answered
// from the compact search columns, without reading raw WhatsApp payloads.
export function chatMatches(db, chat, q, offset=0) {
  const limit=16384;
  if (!q.trim() || !Number.isSafeInteger(offset) || offset<0) throw new RangeError('Invalid search.');
  const params={chat};
  const originals=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='original_names'").get();
  const from=`FROM messages m INDEXED BY idx_chat_find WHERE m.chat_id=@chat${substringFilter(q,params,{originals})}`;
  const keys=db.prepare(`SELECT m.rowid ${from} ORDER BY m.timestamp DESC,m.rowid DESC
    LIMIT @take OFFSET @offset`).pluck().all({...params,take:limit+1,offset});
  const total=offset || keys.length>limit
    ? db.prepare(`SELECT count(*) ${from}`).pluck().get(params) : keys.length;
  if (keys.length>limit) keys.pop();
  return {keys,total,offset,limit};
}
