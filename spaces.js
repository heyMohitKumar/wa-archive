// Private archive operations are separate from the WhatsApp writer.
import {createHash, randomUUID} from 'node:crypto';
import {migrateSources,validateSources} from './space-sources.js';
import {installSpaceFiles} from './space-files.js';
import {spaceFilter} from './search-index.js';
import {normalizeTag} from './space-routing.js';

export function migrateSpaces(db) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS spaces (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL CHECK(length(trim(name)) > 0),
        icon TEXT NOT NULL DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
        created_at INTEGER NOT NULL,
        activity INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        CHECK ((id='inbox' AND name='Inbox' AND archived=0)
            OR (id!='inbox' AND lower(trim(name))!='inbox'))
      );
      CREATE TRIGGER IF NOT EXISTS spaces_keep_inbox BEFORE DELETE ON spaces
        WHEN old.id='inbox' BEGIN SELECT RAISE(ABORT,'Protected Inbox'); END;
      CREATE TRIGGER IF NOT EXISTS spaces_keep_id BEFORE UPDATE OF id ON spaces
        WHEN new.id!=old.id BEGIN SELECT RAISE(ABORT,'Immutable space ID'); END;
      CREATE INDEX IF NOT EXISTS spaces_list ON spaces(archived,pinned,activity,id);

      CREATE TABLE IF NOT EXISTS space_entries (
        id TEXT PRIMARY KEY NOT NULL,
        space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'text',
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        edited_at INTEGER,
        pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
        version INTEGER NOT NULL DEFAULT 1,
        reply_to TEXT
      );
      CREATE INDEX IF NOT EXISTS space_history ON space_entries(space_id,created_at,id);

      CREATE INDEX IF NOT EXISTS space_pins ON space_entries(space_id,created_at,id) WHERE pinned=1;
      CREATE INDEX IF NOT EXISTS space_lists ON space_entries(space_id,created_at,id) WHERE kind='checklist';
      CREATE TABLE IF NOT EXISTS checklist_items (
        id TEXT PRIMARY KEY NOT NULL,
        entry_id TEXT NOT NULL REFERENCES space_entries(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK(position>=0),
        text TEXT NOT NULL CHECK(length(trim(text))>0),
        checked INTEGER NOT NULL DEFAULT 0 CHECK(checked IN (0,1)),
        UNIQUE(entry_id,position)
      );

      -- Retain a fingerprint and result IDs, never the submitted content.
      CREATE TABLE IF NOT EXISTS space_operations (
        token TEXT PRIMARY KEY NOT NULL,
        fingerprint TEXT NOT NULL,
        result_id TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS space_routes (
        event BLOB PRIMARY KEY NOT NULL CHECK(length(event)=32)
      ) WITHOUT ROWID;
    `);
    migrateSources(db);
    if (!db.pragma('table_info(spaces)').some(c=>c.name === 'hashtag'))
      db.exec('ALTER TABLE spaces ADD COLUMN hashtag TEXT COLLATE NOCASE');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS spaces_hashtag ON spaces(hashtag) WHERE hashtag IS NOT NULL');
    if (!db.pragma('table_info(spaces)').some(c=>c.name === 'last_used'))
      db.exec('ALTER TABLE spaces ADD COLUMN last_used INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS spaces_recent ON spaces(last_used) WHERE last_used IS NOT NULL');
    if (!db.pragma('table_info(space_sources)').some(c=>c.name === 'hidden_tags'))
      db.exec("ALTER TABLE space_sources ADD COLUMN hidden_tags TEXT CHECK(hidden_tags IS NULL OR json_type(hidden_tags)='array')");
    if (!db.pragma('table_info(space_operations)').some(c=>c.name === 'batch'))
      db.exec("ALTER TABLE space_operations ADD COLUMN batch TEXT CHECK(batch IS NULL OR json_type(batch)='object')");
    const now = Date.now();
    db.prepare("INSERT INTO spaces(id,name,created_at,activity) VALUES('inbox','Inbox',?,?) ON CONFLICT(id) DO NOTHING").run(now,now);
  }).immediate();
}

export function validateSpaces(db, allowLegacy = false) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('spaces','space_entries','space_operations')").all();
  const lists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='checklist_items'").get();
  const routes = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='space_routes'").get();
  if (!tables.length && !lists && !routes && allowLegacy &&
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('space_sources','space_assets')").get()) return;
  if (tables.length !== 3) throw Error('Incomplete private archive schema');
  const inbox = db.prepare("SELECT id,name,archived,icon,pinned,created_at,activity,version FROM spaces WHERE lower(trim(name))='inbox' LIMIT 2").all();
  if (inbox.length !== 1 || inbox[0].id !== 'inbox' || inbox[0].name !== 'Inbox' || inbox[0].archived)
    throw Error('Invalid private Inbox');
  db.prepare('SELECT id,space_id,kind,text,created_at,edited_at,pinned,version,reply_to FROM space_entries LIMIT 0').get();
  db.prepare('SELECT token,fingerprint,result_id FROM space_operations LIMIT 0').get();
  if (db.prepare('PRAGMA foreign_key_check(space_entries)').get()) throw Error('Orphaned private entry');
  validateSources(db,allowLegacy);
  const additions = [['spaces','last_used'],['space_sources','hidden_tags'],['space_operations','batch']]
    .filter(([table,column])=>db.pragma('table_info('+table+')').some(c=>c.name === column));
  if (routes || additions.length || !allowLegacy) {
    if (!routes || additions.length !== 3) throw Error('Incomplete Space routing or batch schema');
    db.prepare('SELECT event FROM space_routes LIMIT 0').get();
    if (db.prepare("SELECT 1 FROM space_sources WHERE hidden_tags IS NOT NULL AND (snapshot IS NOT NULL OR json_type(hidden_tags)!='array') LIMIT 1").get())
      throw Error('Invalid routed reference');
    if (db.prepare(`SELECT 1 FROM space_operations WHERE batch IS NOT NULL AND (
        json_type(batch,'$.start') IS NOT 'integer' OR json_type(batch,'$.rank') IS NOT 'array'
        OR json_type(batch,'$.ids') IS NOT 'array' OR json_array_length(batch,'$.ids') NOT BETWEEN 1 AND 50
        OR json_array_length(batch,'$.ids')!=json_array_length(batch,'$.rank')
        OR EXISTS(SELECT 1 FROM json_each(batch,'$.ids') WHERE type NOT IN ('null','text'))
        OR EXISTS(SELECT 1 FROM json_each(batch,'$.rank')
          WHERE type!='integer' OR value < -1 OR value >= json_array_length(batch,'$.ids'))
      ) LIMIT 1`).get()) throw Error('Invalid Space batch receipt');
  }
  if (!lists) {
    if (allowLegacy && !db.prepare("SELECT 1 FROM space_entries WHERE kind='checklist' LIMIT 1").get()) return;
    throw Error('Missing checklist items');
  }
  db.prepare('SELECT hashtag FROM spaces LIMIT 0').get();
  db.prepare('SELECT id,entry_id,position,text,checked FROM checklist_items LIMIT 0').get();
  if (db.prepare('PRAGMA foreign_key_check(checklist_items)').get() ||
      db.prepare(`SELECT 1 FROM space_entries e WHERE (e.kind='checklist') !=
        EXISTS(SELECT 1 FROM checklist_items i WHERE i.entry_id=e.id) LIMIT 1`).get())
    throw Error('Invalid checklist ownership');
}

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function check(ok, status = 400, message = 'Invalid space request') {
  if (!ok) throw new RequestError(status, message);
}
function fields(body, allowed) {
  check(body && typeof body === 'object' && !Array.isArray(body) &&
    Object.keys(body).every(k => allowed.includes(k)));
}
function string(value, max, empty = false) {
  check(typeof value === 'string' && value.length <= max && !value.includes('\0') && (empty || value.trim()));
  return value;
}
function name(value) {
  const label = string(value, 160).trim();
  check(label.toLowerCase() !== 'inbox', 409, 'Inbox is reserved');
  return label;
}
function hashtag(value) {
  const input = string(value,128,true).trim();
  if (!input) return null;
  const tag = normalizeTag(input);
  check(tag && tag.length <= 128,
    400,'Use one hashtag with English or Hindi letters, numbers or underscores.');
  return tag;
}
function flag(value) {
  check(typeof value === 'boolean');
  return Number(value);
}
function current(row, body) {
  check(Number.isSafeInteger(body.version));
  check(row.version === body.version, 409, 'Changed since opening. Reload and try again.');
}
function linked(row) {
  return {...row, link: `/api/spaces/entries/${row.id}/open#entry`};
}

// Only this projection may leave the archive after explicit WhatsApp confirmation.
// In particular, e.text is a private annotation on a reference or snapshot.
export function spaceForwardContent(e) {
  let text, file;
  if (e.kind === 'text') text = e.text;
  else if (e.kind === 'checklist') {
    const open = e.items.filter(item=>!item.checked);
    if (!open.length) return null;
    text = [e.text,...open.map(item=>'☐ '+item.text)].filter(Boolean).join('\n');
  } else if (e.source) {
    text = e.kind === 'attachment' ? e.text : e.source.text;
    if (e.source.file) {
      const {name,mime,category,url} = e.source.file;
      if (!url) return null;
      file = {name,mime,category};
    }
  }
  if (!file && !text?.trim()) return null;
  return {text:text || '',file};
}

export function installSpaces(app, db, notify, sources, files, open, tmp, notes) {
  const saved = row => ['snapshot','reference','attachment'].includes(row.kind);
  const readItems = db.prepare('SELECT id,text,checked FROM checklist_items WHERE entry_id=? ORDER BY position');
  const insertItem = db.prepare('INSERT INTO checklist_items(id,entry_id,position,text,checked) VALUES(?,?,?,?,?)');
  function detail(row) {
    const result = linked(row);
    if (row.kind === 'checklist') result.items = readItems.all(row.id);
    if (saved(row)) sources.detail(result);
    // Editing a referenced WhatsApp message doesn't bump the entry version.
    const payload = spaceForwardContent(result);
    if (payload) result.forwardKey = createHash('sha256')
      .update(JSON.stringify([row.space_id,row.id,row.version,payload])).digest('hex');
    return result;
  }

  // An editor supplies existing IDs, never the checked state. Only a tick can change it.
  function replaceItems(id, items) {
    check(Array.isArray(items) && items.length && items.length <= 200,400,'Use 1 to 200 checklist items.');
    const previous = new Map(readItems.all(id).map(item => [item.id,item.checked]));
    db.prepare('DELETE FROM checklist_items WHERE entry_id=?').run(id);
    let size = 0;
    items.forEach((item,position) => {
      fields(item,['id','text']);
      const text = string(item.text,2000).trim();
      size += text.length;
      check(size <= 16000,400,'Shorten the checklist to 16,000 characters.');
      if ('id' in item) check(previous.has(item.id),400,'Invalid checklist item');
      insertItem.run(item.id ?? randomUUID(),id,position,text,previous.get(item.id) ?? 0);
      previous.delete(item.id);
    });
  }

  const space = id => {
    const row = db.prepare('SELECT * FROM spaces WHERE id=?').get(string(id,64));
    check(row, 404, 'Space unavailable');
    return row;
  };
  // A moved or deleted reply target must never resolve in a different space.
  const selectEntry = `SELECT e.*, r.id AS reply_target FROM space_entries e
    LEFT JOIN space_entries r ON r.id=e.reply_to AND r.space_id=e.space_id`;
  const entry = id => {
    const row = db.prepare(selectEntry+' WHERE e.id=?').get(string(id,64));
    check(row, 404, 'Entry unavailable');
    return row;
  };
  const touch = id => db.prepare('UPDATE spaces SET activity=?,version=version+1 WHERE id=?').run(Date.now(),id);
  // Only explicit destination choices affect the picker. Ticks, pins, automatic
  // routing and edits must not displace a recently chosen destination.
  const used = db.prepare(`UPDATE spaces SET last_used=(SELECT coalesce(max(last_used),0)+1
    FROM spaces WHERE last_used IS NOT NULL) WHERE id=?`);
  const operation = db.prepare('SELECT * FROM space_operations WHERE token=?');

  function identify(token,body) {
    // Sort object keys at every level, retaining item order and milestone 1 fingerprints.
    const canonical = JSON.stringify(body, (_,value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(k => [k,value[k]])) : value);
    const fingerprint = createHash('sha256').update(canonical).digest('hex');
    const prior = operation.get(token);
    check(!prior || prior.fingerprint === fingerprint, 409, 'Operation token already used');
    return {prior,fingerprint};
  }
  // A retry returns the original ID without reapplying even a move or delete.
  const write = db.transaction((token, body, reserved) => {
    const {prior,fingerprint} = identify(token,body);
    if (prior) return {id:prior.result_id,replay:true};
    const id = mutate(body,reserved);
    db.prepare('INSERT INTO space_operations(token,fingerprint,result_id) VALUES(?,?,?)').run(token,fingerprint,id);
    return {id};
  });

  function mutate(b,reserved,now=Date.now()) {
    switch (b.action) {
      case 'create-space': {
        fields(b,['action','name','icon','hashtag']);
        const id = randomUUID();
        const tag = 'hashtag' in b ? hashtag(b.hashtag) : null;
        if (tag) check(!db.prepare('SELECT 1 FROM spaces WHERE hashtag=?').get(tag),
          409,'That hashtag belongs to another space.');
        db.prepare('INSERT INTO spaces(id,name,icon,created_at,activity,hashtag) VALUES(?,?,?,?,?,?)')
          .run(id,name(b.name),'icon' in b ? string(b.icon,64,true) : '',now,now,tag);
        return id;
      }
      case 'link-hashtag': {
        fields(b,['action','chat_id','incarnation','msg_id','hashtag','space_id']);
        for (const key of ['chat_id','incarnation','msg_id']) string(b[key],180);
        check(notes && hashtag(b.hashtag) === b.hashtag);
        const s = space(b.space_id);
        const id = notes.link(b,s,check,now);
        used.run(s.id);
        return id;
      }
      case 'apply-photo-tag': {
        fields(b,['action','chat_id','incarnation','msg_id','confirm']);
        for (const key of ['chat_id','incarnation','msg_id','confirm']) string(b[key],180);
        check(notes && /^[a-f0-9]{64}$/.test(b.confirm));
        return notes.applyPhotos(b,check,now);
      }
      case 'update-space': {
        fields(b,['action','space_id','version','name','icon','pinned','archived','hashtag']);
        const s = space(b.space_id);
        current(s,b);
        check(['name','icon','pinned','archived','hashtag'].some(k => k in b));
        check(s.id !== 'inbox' || (!('name' in b) && !('archived' in b)),403,'Protected Inbox');
        const tag = 'hashtag' in b ? hashtag(b.hashtag) : s.hashtag;
        if (tag) check(!db.prepare('SELECT 1 FROM spaces WHERE hashtag=? AND id!=?').get(tag,s.id),
          409,'That hashtag belongs to another space.');
        db.prepare('UPDATE spaces SET name=?,icon=?,pinned=?,archived=?,hashtag=?,version=version+1 WHERE id=?')
          .run('name' in b ? name(b.name) : s.name, 'icon' in b ? string(b.icon,64,true) : s.icon,
            'pinned' in b ? flag(b.pinned) : s.pinned, 'archived' in b ? flag(b.archived) : s.archived,tag,s.id);
        return s.id;
      }
      case 'delete-space': {
        fields(b,['action','space_id','version','confirm']);
        const s = space(b.space_id);
        check(s.id !== 'inbox',403,'Protected Inbox');
        current(s,b);
        check(b.confirm === s.id);
        db.prepare('DELETE FROM spaces WHERE id=?').run(s.id);
        return s.id;
      }
      case 'save-message':
      case 'upload-file': {
        const s = space(b.space_id), id = randomUUID();
        if (b.action === 'save-message') {
          fields(b,['action','space_id','chat_id','incarnation','msg_id','independent','note']);
          for (const key of ['chat_id','incarnation','msg_id']) string(b[key],180);
          if ('independent' in b) flag(b.independent);
          db.prepare('INSERT INTO space_entries(id,space_id,text,created_at) VALUES(?,?,?,?)')
            .run(id,s.id,string(b.note ?? '',16000,true),now);
          sources.save(id,b,check);
          used.run(s.id);
        } else {
          check(reserved);
          db.prepare("INSERT INTO space_entries(id,space_id,kind,text,created_at,reply_to) VALUES(?,?,'attachment',?,?,?)")
            .run(id,s.id,string(b.caption,1024,true),now,b.reply_to || null);
          if (b.reply_to) check(entry(b.reply_to).space_id === s.id);
          files.adopt(reserved);
          sources.upload(id,{file:b.file},reserved);
        }
        touch(s.id);
        return id;
      }
      case 'create-checklist':
      case 'create-entry': {
        const list = b.action === 'create-checklist';
        fields(b,['action','space_id','text','reply_to',...(list ? ['items'] : [])]);
        const s = space(b.space_id);
        if ('reply_to' in b) check(entry(b.reply_to).space_id === s.id);
        const id = randomUUID();
        const text = list ? string(b.text ?? '',240,true).trim() : string(b.text,16000);
        db.prepare('INSERT INTO space_entries(id,space_id,kind,text,created_at,reply_to) VALUES(?,?,?,?,?,?)')
          .run(id,s.id,list ? 'checklist' : 'text',text,now,b.reply_to ?? null);
        if (list) replaceItems(id,b.items);
        touch(s.id);
        return id;
      }
    }
    const e = entry(b.entry_id);
    check(saved(e) || ['text','checklist'].includes(e.kind),409,'Unsupported entry type');
    current(e,b);
    const keys = ['action','entry_id','version'];
    switch (b.action) {
      case 'retry-copy':
        fields(b,[...keys]);
        sources.retry(e.id,check);
        return e.id;
      case 'update-note':
        fields(b,[...keys,'note']);
        check(e.kind === 'reference' || e.kind === 'snapshot');
        db.prepare('UPDATE space_entries SET text=?,edited_at=?,version=version+1 WHERE id=?')
          .run(string(b.note,16000,true),now,e.id);
        break;
      case 'update-checklist':
        fields(b,[...keys,'text','items']);
        check(e.kind === 'checklist');
        replaceItems(e.id,b.items);
        db.prepare('UPDATE space_entries SET text=?,edited_at=?,version=version+1 WHERE id=?')
          .run(string(b.text ?? e.text,240,true).trim(),now,e.id);
        break;
      case 'check-item':
        fields(b,[...keys,'item_id','checked']);
        check(e.kind === 'checklist');
        check(db.prepare('UPDATE checklist_items SET checked=? WHERE entry_id=? AND id=?')
          .run(flag(b.checked),e.id,string(b.item_id,64)).changes);
        db.prepare('UPDATE space_entries SET version=version+1 WHERE id=?').run(e.id);
        break;
      case 'update-entry':
        check(e.kind === 'text' || e.kind === 'attachment' || !('text' in b));
        fields(b,[...keys,'text','pinned']);
        check('text' in b || 'pinned' in b);
        db.prepare('UPDATE space_entries SET text=?,edited_at=?,pinned=?,version=version+1 WHERE id=?')
          .run('text' in b ? (e.kind === 'attachment' ? string(b.text,1024,true) : string(b.text,16000)) : e.text,'text' in b ? now : e.edited_at,
            'pinned' in b ? flag(b.pinned) : e.pinned,e.id);
        break;
      case 'move-entry':
      case 'copy-entry': {
        fields(b,[...keys,'destination']);
        const to = space(b.destination);
        used.run(to.id);
        if (b.action === 'copy-entry') {
          const id = randomUUID();
          db.prepare('INSERT INTO space_entries(id,space_id,kind,text,created_at,reply_to) VALUES(?,?,?,?,?,?)')
            .run(id,to.id,e.kind,e.text,now,to.id === e.space_id ? e.reply_to : null);
          if (saved(e)) sources.copy(e.id,id);
          if (e.kind === 'checklist') readItems.all(e.id).forEach((item,index) =>
            insertItem.run(randomUUID(),id,index,item.text,item.checked));
          touch(to.id);
          return id;
        }
        check(to.id !== e.space_id);
        db.prepare('UPDATE space_entries SET space_id=?,version=version+1 WHERE id=?').run(to.id,e.id);
        touch(to.id);
        break;
      }
      case 'delete-entry':
        fields(b,[...keys,'confirm']);
        check(b.confirm === e.id);
        db.prepare('DELETE FROM space_entries WHERE id=?').run(e.id);
        break;
      default: check(false);
    }
    touch(e.space_id);
    return e.id;
  }

  // One destination per operation. Bind the token to the entire request,
  // including item order, and retain only ordering data and successful IDs.
  // A retry can fill a gap without repeating a success or changing its place.
  function planBatch(b) {
    const saving = b.operation === 'save', deleting = b.operation === 'delete';
    check(['save','copy','move','delete'].includes(b.operation));
    fields(b,['action','operation','items',deleting?'confirm':'destination',
      ...(saving?['chat_id','incarnation','note','independent']:['space_id'])]);
    if (saving) {
      string(b.chat_id,180);
      string(b.incarnation,180);
      if ('independent' in b) flag(b.independent);
      if ('note' in b) string(b.note,16000,true);
    } else {
      space(b.space_id);
      if (deleting) check(b.confirm === b.space_id);
      if (b.operation === 'move') check(b.space_id !== b.destination,400,'Choose a different space.');
    }
    if (!deleting) space(b.destination);
    check(Array.isArray(b.items) && b.items.length && b.items.length <= 50,400,'Choose 1 to 50 items.');
    const ids = b.items.map(item=>{
      fields(item,saving?['id']:['id','version']);
      if (!saving) check(Number.isSafeInteger(item.version));
      return string(item.id,saving?180:64);
    });
    check(new Set(ids).size === ids.length);
    const rows = saving
      ? db.prepare(`SELECT msg_id FROM messages WHERE chat_id=? AND msg_id IN (SELECT value FROM json_each(?))
          ORDER BY timestamp,rowid`).pluck().all(b.chat_id,JSON.stringify(ids))
      : db.prepare(`SELECT id FROM space_entries WHERE space_id=? AND id IN (SELECT value FROM json_each(?))
          ORDER BY created_at,id`).pluck().all(b.space_id,JSON.stringify(ids));
    const rank = ids.map(id=>rows.indexOf(id));
    return {start:Date.now(),rank,ids:ids.map(()=>null)};
  }

  const applyItem = db.transaction((b,i,plan)=>{
    const {id,version} = b.items[i], now = plan.start+plan.rank[i];
    check(plan.rank[i] >= 0,404,b.operation === 'save'?'Original unavailable':'Entry unavailable');
    if (b.operation === 'save') return mutate({action:'save-message',space_id:b.destination,
      chat_id:b.chat_id,incarnation:b.incarnation,msg_id:id,note:b.note,independent:b.independent ?? false},null,now);
    check(entry(id).space_id === b.space_id,409,'Entry moved. Refresh and try again.');
    return mutate({action:b.operation+'-entry',entry_id:id,version,
      ...(b.operation === 'delete'?{confirm:id}:{destination:b.destination})},null,now);
  });

  const batch = db.transaction((token,b)=>{
    const {prior,fingerprint} = identify(token,b);
    const plan = prior ? JSON.parse(prior.batch) : planBatch(b);
    let changed = false;
    const results = b.items.map((item,i)=>{
      if (!plan.ids[i]) {
        try {
          plan.ids[i] = applyItem(b,i,plan);
          changed = true;
        } catch (err) {
          if (!(err instanceof RequestError)) throw err;
          return {error:err.message};
        }
      }
      const id = plan.ids[i];
      const stage = db.prepare('SELECT a.stage FROM space_sources s JOIN space_assets a ON s.asset=a.id WHERE s.entry_id=?')
        .pluck().get(id);
      return {id,stage};
    });
    const id = prior?.result_id || randomUUID();
    if (!prior || changed) db.prepare(`INSERT INTO space_operations(token,fingerprint,result_id,batch) VALUES(?,?,?,?)
      ON CONFLICT(token) DO UPDATE SET batch=excluded.batch`).run(token,fingerprint,id,JSON.stringify(plan));
    return {id,results,changed};
  });

  // Keyset pages keep equal timestamps stable. A reply can resolve only in its own space.
  function page(spaceId, anchor, newer, limit, {category='all',q='',day=''} = {}) {
    const categories = {all:'All',checklists:'Checklists',pinned:'Pinned',media:'Media',documents:'Documents',
      links:'Links',photos:'Photos',audio:'AudioAll',videos:'Videos'};
    check(typeof category==='string' && Object.hasOwn(categories,category));
    const params = {spaceId,limit};
    check(typeof q==='string' && q.length<=1024 && q.trim().split(/\s+/).length<=32);
    let filter = spaceFilter(q,categories[category],params);
    if (day !== '') {
      check(typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day));
      const from = Date.parse(day+'T00:00:00+05:30');
      check(Number.isFinite(from));
      filter += ' AND e.created_at>=@from AND e.created_at<@until';
      Object.assign(params,{from,until:from+86400000});
    }
    if (anchor) Object.assign(params,{at:anchor.created_at,id:anchor.id});
    const op = newer ? '>' : '<';
    const order = newer ? 'ASC' : 'DESC';
    const rows = db.prepare(`${selectEntry}
      WHERE e.space_id=@spaceId ${filter} ${anchor ? `AND (e.created_at,e.id) ${op} (@at,@id)` : ''}
      ORDER BY e.created_at ${order},e.id ${order} LIMIT @limit`).all(params);
    return (newer ? rows : rows.reverse()).map(detail);
  }
  const context = db.transaction(id => {
    const target = entry(id);
    const s = space(target.space_id);
    const before = page(s.id,target,false,26);
    const after = page(s.id,target,true,26);
    return {space:s,entry:detail(target),before:before.slice(-25),after:after.slice(0,25),
      older:before.length>25,newer:after.length>25};
  });

  function handle(fn) {
    return (req,res) => {
      try { fn(req,res); }
      catch (err) {
        if (err instanceof RequestError) res.status(err.status).json({error:err.message});
        else res.status(500).json({error:'Space request failed'});
      }
    };
  }
  function submit(token,body,upload) {
    if (body.action === 'batch') {
      const {id,results,changed} = batch.immediate(token,body);
      if (changed) {
        notify({type:'spaces_changed'});
        files.kick();
      }
      return {id,results};
    }
    let reserved;
    if (body.action === 'upload-file') {
      check(upload);
      if (!operation.get(token)) {
        space(body.space_id);
        reserved = files.reserve(upload);
      }
    }
    const {id,replay} = write.immediate(token,body,reserved);
    if (!replay) {
      const tags=['link-hashtag','apply-photo-tag','delete-space'].includes(body.action) || 'hashtag' in body;
      notify(tags ? {type:'spaces_changed',hashtags:true} : {type:'spaces_changed'});
      files.kick();
    }
    const result = {id};
    if (body.action === 'update-space')
      result.space = db.prepare('SELECT * FROM spaces WHERE id=?').get(id);
    if (['save-message','retry-copy','upload-file'].includes(body.action)) {
      const row = {id};
      sources.detail(row);
      if (row.source?.file) result.stage = row.source.file.stage;
    }
    return result;
  }
  installSpaceFiles(app,{open,submit,tmp});
  app.post('/api/spaces',handle((req,res) => {
    const token = req.get('X-Archive-Operation');
    check(req.get('X-Archive-Action') === 'spaces',403);
    check(token && /^[a-f0-9]{32}$/.test(token) && req.is('application/json') && typeof req.body?.action === 'string');
    res.json(submit(token,req.body));
  }));
  app.get('/api/spaces',handle((req,res) => {
    const {archived='0',before,q=''} = req.query;
    check(archived === '0' || archived === '1');
    const term = string(q,1024,true).trim();
    check(term.split(/\s+/).length<=32,400,'Use up to 32 words.');
    const anchor = before === undefined ? null : space(before);
    if (anchor) check(anchor.archived === Number(archived));
    const params = {archived:Number(archived),term};
    let hits = '', where = '', match = '', seek = '';
    if (term) {
      // Group matching entries by their owning Space. Reuse the same reference
      // visibility and indexed text checks as the search inside a Space.
      const filter = spaceFilter(term,'All',params);
      const name = 'instr(lower(s.name),lower(@term))';
      const tag = 'instr(lower(s.hashtag),lower(@term))';
      hits = `hits AS MATERIALIZED (SELECT DISTINCT e.space_id FROM space_entries e WHERE 1 ${filter}),`;
      where = ` AND (${name} OR ${tag} OR s.id IN hits)`;
      match = `CASE WHEN ${name} THEN 'name' WHEN ${tag} THEN 'hashtag' ELSE 'entry' END AS matched,`;
    }
    if (anchor && anchor.id!=='inbox') {
      Object.assign(params,{pin:anchor.pinned,activity:anchor.activity,id:anchor.id});
      seek = ' AND (pinned,activity,id)<(@pin,@activity,@id)';
    }
    // Seek in spaces_list before adding Inbox. Sorting the entire list by
    // an expression on every refresh would defeat the paging index.
    const rows = db.prepare(`WITH ${hits} eligible AS NOT MATERIALIZED (
        SELECT s.* FROM spaces s WHERE archived=@archived ${where}
      ), page AS (
        SELECT * FROM eligible WHERE id!='inbox' ${seek}
        ORDER BY pinned DESC,activity DESC,id DESC LIMIT 101
      )
      SELECT s.*, ${match}
      (SELECT substr(CASE WHEN kind='checklist' THEN coalesce(nullif(text,''),'Checklist')
        WHEN kind IN ('snapshot','reference','attachment') THEN coalesce(nullif(text,''),'Saved entry') ELSE text END,1,100)
        FROM space_entries WHERE space_id=s.id ORDER BY created_at DESC,id DESC LIMIT 1) AS preview
      FROM (SELECT * FROM eligible WHERE id='inbox' UNION ALL SELECT * FROM page) s
      ORDER BY s.id='inbox' DESC,pinned DESC,activity DESC,id DESC`).all(params);
    // Later pages keep the fixed row separate from the cursor results.
    const inbox = anchor && rows[0]?.id==='inbox' ? rows.shift() : undefined;
    res.json({spaces:rows.slice(0,100),more:rows.length>100,inbox});
  }));
  app.get('/api/spaces/destinations',handle((req,res)=>{
    const {archived='0',exclude='',q='',offset='0'} = req.query;
    check(archived === '0' || archived === '1');
    check(typeof offset === 'string' && /^\d{1,8}$/.test(offset));
    const params = {archived:Number(archived),exclude:string(exclude,64,true),q:string(q,160,true).trim(),offset:Number(offset)};
    const eligible = req.query.unassigned==='1' ? 'id!=@exclude AND archived=0 AND hashtag IS NULL'
      : 'id!=@exclude AND (archived=0 OR @archived)';
    const rows = db.prepare(`WITH recent AS (SELECT id FROM spaces
        WHERE ${eligible} AND pinned=0 AND last_used IS NOT NULL ORDER BY last_used DESC LIMIT 3)
      SELECT id,name,icon,pinned,archived,id IN recent AS recent FROM spaces
      WHERE ${eligible} AND instr(lower(name),lower(@q))
      ORDER BY pinned DESC,CASE WHEN pinned THEN activity WHEN id IN recent THEN last_used END DESC,
        name COLLATE NOCASE,id LIMIT 101 OFFSET @offset`).all(params);
    res.json({spaces:rows.slice(0,100),more:rows.length>100});
  }));
  app.get('/api/spaces/:id/entries',handle((req,res) => {
    const s = space(req.params.id);
    const {before,after,around} = req.query;
    check([before,after,around].filter(x=>x!==undefined).length<=1);
    const count = db.prepare('SELECT count(*) FROM space_entries WHERE space_id=?').pluck().get(s.id);
    if (around!==undefined) {
      const found=context(around);
      check(found.space.id===s.id);
      return res.json({space:s,count,entries:[...found.before,found.entry,...found.after],
        older:found.older,newer:found.newer});
    }
    const anchor = before === undefined && after === undefined ? null : entry(before ?? after);
    if (anchor) check(anchor.space_id === s.id);
    const rows=page(s.id,anchor,after!==undefined,101,req.query);
    res.json({space:s,count,entries:after ? rows.slice(0,100) : rows.slice(-100),
      older:!!after || rows.length>100,newer:!!before || (!!after && rows.length>100)});
  }));
  app.get('/api/spaces/entries/:id',handle((req,res) => res.json(context(req.params.id))));
  app.get('/api/spaces/entries/:id/open',handle((req,res) => {
    res.set('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    try { res.send(renderLink(context(req.params.id))); }
    catch (err) {
      if (err.status !== 404) throw err;
      res.status(404).send(renderLink(null));
    }
  }));
  return detail;
}

const time = new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',dateStyle:'medium',timeStyle:'short'});

// Read-only deep link. Never initialize the chat client, presence or read tracking.
function renderLink(data) {
  const escape = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  function content(e) {
    if ('source' in e) {
      const src = e.source, file = src?.file;
      const parts = [];
      if (!src) parts.push('Original unavailable');
      if (src?.conversation) parts.push(escape(src.conversation+' · '+src.sender)+' · '+time.format(src.timestamp*1000)+' IST');
      if (src?.text) parts.push(escape(src.text));
      if (file) parts.push(file.url ? `<a href="/api/spaces/files/${encodeURIComponent(e.id)}">${escape(file.name)}</a>`
        : file.stage === 'capture' ? 'Copy pending' : 'Attachment unavailable');
      if (e.text) parts.push((e.kind === 'attachment' ? '' : 'Personal note — ')+escape(e.text));
      return parts.join('\n');
    }
    if (!e.items) return escape(e.text);
    const lines = e.items.filter(i=>!i.checked).map(i=>'☐ '+escape(i.text));
    const done = e.items.filter(i=>i.checked).map(i=>'☑ '+escape(i.text));
    return escape(e.text || 'Checklist')+'\n'+(lines.join('\n') || 'Completed ✓')+
      (done.length ? `<details><summary>Show completed (${done.length})</summary>${done.join('\n')}</details>` : '');
  }
  const rows = data ? [...data.before,data.entry,...data.after].map(e =>
    `<article${e.id === data.entry.id ? ' id="entry" aria-current="true"' : ''}>${content(e)}<small>${time.format(e.created_at)} IST${e.edited_at ? ' · Edited' : ''}</small></article>`).join('') : '';
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Private space</title><style>
    :root{color-scheme:light dark;font:16px/1.5 system-ui}
    body{margin:auto;max-width:42rem;padding:0 1rem 2rem;overflow-wrap:anywhere}
    header{position:sticky;top:0;background:Canvas;padding:1rem 0}
    h1{font-size:1.2rem;margin:0;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
    article{white-space:pre-wrap;margin:.8rem 0;padding:.85rem 1rem;border-radius:1rem;background:#7489971a}
    small{display:block;opacity:.75}#entry{scroll-margin-top:7rem;outline:2px solid #22988d;background:#2ab3a626}
    </style><header>Private space<h1>${data ? escape(data.space.name) : 'Entry unavailable'}</h1></header>
    <main>${rows}</main></html>`;
}
