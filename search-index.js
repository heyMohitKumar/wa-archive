// Only owned text is indexed. A reference borrows candidates from the live
// message index and must pass the chat generation and visibility checks below.
const extra = [
  ['entry_words','space_entries'],
  ['item_words','checklist_items'],
  ['snapshot_words','space_sources','snapshot',s=>`coalesce(json_extract(${s}.snapshot,'$.text'),'')||' '||
    coalesce(json_extract(${s}.snapshot,'$.file.name'),'')`],
  ['original_names','messages','raw_message,media_category',originalName]
];

// Use the same wrappers as unwrapRawMessageObject. Never index a filename from
// a quoted message or a thumbnail. SQLite triggers also work for offline imports.
function originalName(row) {
  const wrappers=['ephemeralMessage.message','viewOnceMessage.message','viewOnceMessageV2.message',
    'viewOnceMessageV2Extension.message','documentWithCaptionMessage.message','editedMessage.message',
    'protocolMessage.editedMessage','associatedChildMessage.message','botInvokeMessage.message',
    'botTaskMessage.message','botForwardedMessage.message','deviceSentMessage.message'];
  const filename=['documentMessage.fileName','imageMessage.fileName','videoMessage.fileName',
    'audioMessage.fileName','stickerMessage.fileName','documentMessage.title'];
  const fields=paths=>paths.map(path=>"json_extract(body,'$."+path+"')").join(',');
  return `(WITH RECURSIVE wrapped(body,depth) AS (
    SELECT ${row}.raw_message,0
    UNION ALL SELECT coalesce(${fields(wrappers)}),depth+1 FROM wrapped
      WHERE depth<8 AND json_valid(body)
  ) SELECT coalesce(${fields(filename)}) FROM wrapped WHERE json_valid(body)
      ORDER BY depth DESC LIMIT 1)`;
}

export function installUnifiedIndex(db) {
  db.function('has_link',{deterministic:true},value=>Number(/https?:\/\/[^\s<>"']+/i.test(value || '')));
  db.transaction(()=>{
    db.exec(`CREATE INDEX IF NOT EXISTS space_global_time ON space_entries(created_at,id);
      CREATE INDEX IF NOT EXISTS space_global_pins ON space_entries(created_at,id) WHERE pinned=1;
      CREATE INDEX IF NOT EXISTS message_global_pins ON messages(timestamp) WHERE message_pinned=1;`);
    for (const [name,table,columns='text',computed] of extra) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name=?").get(name+'_insert')) continue;
      const where = row=>name==='original_names'
        ? `${row}.media_category IS NOT NULL AND ${row}.raw_message IS NOT NULL`
        : name==='snapshot_words' ? `${row}.snapshot IS NOT NULL` : '1';
      const insert = row=>computed
        ? `INSERT INTO ${name}(rowid,text) SELECT id,label FROM
            (SELECT ${row}.rowid AS id,${computed(row)} AS label ${row==='src'?'FROM '+table+' src':''}
              WHERE ${where(row)}) WHERE typeof(label)='text' AND label!='';`
        : `INSERT INTO ${name}(rowid,text) VALUES(new.rowid,new.text);`;
      const remove = computed ? `DELETE FROM ${name} WHERE rowid=old.rowid;` :
        `INSERT INTO ${name}(${name},rowid,text) VALUES('delete',old.rowid,old.text);`;
      const changed=columns.split(',').map(c=>'old.'+c+' IS NOT new.'+c).join(' OR ');
      db.exec(`CREATE VIRTUAL TABLE ${name} USING fts5(text,${computed?'':"content='"+table+"',"}tokenize='trigram',detail=none);
        INSERT INTO ${name}(${name},rank) VALUES('secure-delete',1);
        ${computed?insert('src'):`INSERT INTO ${name}(${name}) VALUES('rebuild');`}
        CREATE TRIGGER ${name}_insert AFTER INSERT ON ${table} WHEN ${where('new')} BEGIN ${insert('new')} END;
        CREATE TRIGGER ${name}_delete AFTER DELETE ON ${table} WHEN ${where('old')} BEGIN ${remove} END;
        CREATE TRIGGER ${name}_update AFTER UPDATE OF ${columns} ON ${table} WHEN ${changed}
          BEGIN ${remove} ${insert('new')} END;`);
    }
  }).immediate();
}

export function validateUnifiedIndex(db,legacy=false) {
  const has=db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?");
  if (legacy && !has.get('chat_notes') && !extra.some(([name])=>has.get(name))) return;
  for (const [name] of extra) {
    if (!['insert','delete','update'].every(action=>has.get(name+'_'+action)))
      throw Error('Incomplete archive search index');
    db.prepare(`SELECT rowid FROM ${name} WHERE ${name} MATCH 'abc' LIMIT 1`).get();
  }
}

const live=`LEFT JOIN chats c ON c.chat_id=s.chat AND c.incarnation=s.instance
  LEFT JOIN messages m ON m.chat_id=c.chat_id AND m.msg_id=s.message AND m.revoked_at IS NULL`;
const media=`(SELECT CASE WHEN s.snapshot IS NOT NULL THEN json_extract(s.snapshot,'$.file.category')
  ELSE m.media_category END FROM space_sources s ${live} WHERE s.entry_id=e.id)`;
const sourceText=`CASE WHEN s.snapshot IS NOT NULL THEN json_extract(s.snapshot,'$.text')
  WHEN m.msg_id IS NOT NULL THEN routed_text(m.text_content,s.hidden_tags) END`;
const sourceName=`CASE WHEN s.snapshot IS NOT NULL THEN json_extract(s.snapshot,'$.file.name')
  WHEN m.media_category IS NOT NULL THEN coalesce((SELECT text FROM original_names WHERE rowid=m.rowid),
    document_name(m.raw_message,m.media_rel_path,CASE WHEN s.hidden_tags IS NULL THEN m.file_name END,m.mime_type)) END`;

export function categoryFilter(category,space) {
  const column=space?media:'m.media_category';
  switch (category) {
    case 'All': return '';
    case 'Pinned': return space?' AND e.pinned=1':' AND m.message_pinned=1';
    case 'Checklists': return space?" AND e.kind='checklist'":' AND 0';
    case 'Links': return space ? ` AND (has_link(e.text) OR EXISTS(SELECT 1 FROM checklist_items i
      WHERE i.entry_id=e.id AND has_link(i.text)) OR EXISTS(SELECT 1 FROM space_sources s ${live}
      WHERE s.entry_id=e.id AND has_link(${sourceText})))` : ' AND has_link(m.text_content)';
    case 'TextOnly': return ' AND '+column+' IS NULL';
    case 'Media': return ` AND ${column} IN ('Voice Notes','Audio','Photos','Stickers','Videos')`;
    case 'AudioAll': return ` AND ${column} IN ('Voice Notes','Audio')`;
    case 'SavedFiles': return space ? ` AND EXISTS(SELECT 1 FROM space_sources s ${live}
        LEFT JOIN space_assets a ON a.id=s.asset WHERE s.entry_id=e.id AND
        (a.stage IN ('upload','ready') OR (s.snapshot IS NULL AND m.media_category IS NOT NULL AND m.media_status='saved')))`
      : " AND m.media_category IS NOT NULL AND m.media_status='saved'";
    default: return ' AND '+column+'=@category';
  }
}

export function spaceFilter(query,category,params,{names=false}={}) {
  params.category=category;
  let sql=categoryFilter(category,true);
  const words=query.trim().split(/\s+/).filter(Boolean);
  if (words.length>32 || query.length>1024) throw new RangeError('Use up to 32 words and 1024 characters.');
  const terms=[...new Set(words)];
  const anchor=terms.find(t=>Array.from(t).length>=3);
  if (anchor) {
    params.anchor='"'+Array.from(anchor).slice(0,3).join('').replaceAll('"','""')+'"';
    params.nameWord=anchor;
    sql+=` AND e.id IN (
      SELECT id FROM space_entries WHERE rowid IN (SELECT rowid FROM entry_words WHERE entry_words MATCH @anchor)
      UNION ALL SELECT entry_id FROM checklist_items WHERE rowid IN (SELECT rowid FROM item_words WHERE item_words MATCH @anchor)
      UNION ALL SELECT entry_id FROM space_sources WHERE rowid IN (SELECT rowid FROM snapshot_words WHERE snapshot_words MATCH @anchor)
      UNION ALL SELECT s.entry_id FROM messages m JOIN chats c ON c.chat_id=m.chat_id
        JOIN space_sources s ON s.chat=c.chat_id AND s.instance=c.incarnation AND s.message=m.msg_id
        WHERE s.snapshot IS NULL AND m.rowid IN (
          SELECT rowid FROM message_substrings WHERE message_substrings MATCH @anchor
          UNION ALL SELECT rowid FROM original_names WHERE original_names MATCH @anchor)
      ${names?`UNION ALL SELECT x.id FROM spaces p JOIN space_entries x ON x.space_id=p.id
        WHERE instr(lower(p.name),lower(@nameWord))`:''}
    )`;
  }
  // Recheck every term against the current text. In particular, never show
  // hidden routing tags or content from a deleted or recreated conversation.
  for (const [index,term] of terms.entries()) {
    const key='term'+index;
    params[key]=term;
    const match=field=>`instr(lower(${field}),lower(@${key}))`;
    sql+=` AND (${match('e.text')}${names?' OR '+match('p.name'):''}
      OR EXISTS(SELECT 1 FROM checklist_items i WHERE i.entry_id=e.id AND ${match('i.text')})
      OR EXISTS(SELECT 1 FROM space_sources s ${live} WHERE s.entry_id=e.id
        AND (${match(sourceText)} OR ${match(sourceName)})))`;
  }
  return sql;
}
