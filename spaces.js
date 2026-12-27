// Private archive data only. No socket, WhatsApp identity or storage dependencies.
import {createHash, randomUUID} from 'node:crypto';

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

      -- Keep only the request fingerprint and resulting ID, even after deletion.
      CREATE TABLE IF NOT EXISTS space_operations (
        token TEXT PRIMARY KEY NOT NULL,
        fingerprint TEXT NOT NULL,
        result_id TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
    const now = Date.now();
    db.prepare("INSERT INTO spaces(id,name,created_at,activity) VALUES('inbox','Inbox',?,?) ON CONFLICT(id) DO NOTHING").run(now,now);
  }).immediate();
}

export function validateSpaces(db, allowLegacy = false) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('spaces','space_entries','space_operations')").all();
  if (!tables.length && allowLegacy) return;
  if (tables.length !== 3) throw Error('Incomplete private archive schema');
  const inbox = db.prepare("SELECT id,name,archived,icon,pinned,created_at,activity,version FROM spaces WHERE lower(trim(name))='inbox' LIMIT 2").all();
  if (inbox.length !== 1 || inbox[0].id !== 'inbox' || inbox[0].name !== 'Inbox' || inbox[0].archived)
    throw Error('Invalid private Inbox');
  db.prepare('SELECT id,space_id,kind,text,created_at,edited_at,pinned,version,reply_to FROM space_entries LIMIT 0').get();
  db.prepare('SELECT token,fingerprint,result_id FROM space_operations LIMIT 0').get();
  if (db.prepare('PRAGMA foreign_key_check(space_entries)').get()) throw Error('Orphaned private entry');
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

export function installSpaces(app, db) {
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

  // A retry returns the original ID without reapplying even a move or delete.
  const write = db.transaction((token, body) => {
    // All accepted payloads are flat. Ignore JSON property order on retry.
    const fingerprint = createHash('sha256').update(JSON.stringify(body,Object.keys(body).sort())).digest('hex');
    const prior = db.prepare('SELECT * FROM space_operations WHERE token=?').get(token);
    if (prior) {
      check(prior.fingerprint === fingerprint, 409, 'Operation token already used');
      return prior.result_id;
    }
    const id = mutate(body);
    db.prepare('INSERT INTO space_operations(token,fingerprint,result_id) VALUES(?,?,?)').run(token,fingerprint,id);
    return id;
  });

  function mutate(b) {
    const now = Date.now();
    switch (b.action) {
      case 'create-space': {
        fields(b,['action','name','icon']);
        const id = randomUUID();
        db.prepare('INSERT INTO spaces(id,name,icon,created_at,activity) VALUES(?,?,?,?,?)')
          .run(id,name(b.name),'icon' in b ? string(b.icon,64,true) : '',now,now);
        return id;
      }
      case 'update-space': {
        fields(b,['action','space_id','version','name','icon','pinned','archived']);
        const s = space(b.space_id);
        current(s,b);
        check(['name','icon','pinned','archived'].some(k => k in b));
        check(s.id !== 'inbox' || (!('name' in b) && !('archived' in b)),403,'Protected Inbox');
        db.prepare('UPDATE spaces SET name=?,icon=?,pinned=?,archived=?,version=version+1 WHERE id=?')
          .run('name' in b ? name(b.name) : s.name, 'icon' in b ? string(b.icon,64,true) : s.icon,
            'pinned' in b ? flag(b.pinned) : s.pinned, 'archived' in b ? flag(b.archived) : s.archived,s.id);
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
      case 'create-entry': {
        fields(b,['action','space_id','text','reply_to']);
        const s = space(b.space_id);
        if ('reply_to' in b) check(entry(b.reply_to).space_id === s.id);
        const id = randomUUID();
        db.prepare('INSERT INTO space_entries(id,space_id,text,created_at,reply_to) VALUES(?,?,?,?,?)')
          .run(id,s.id,string(b.text,16000),now,b.reply_to ?? null);
        touch(s.id);
        return id;
      }
    }
    const e = entry(b.entry_id);
    check(e.kind === 'text',409,'Unsupported entry type');
    current(e,b);
    const keys = ['action','entry_id','version'];
    switch (b.action) {
      case 'update-entry':
        fields(b,[...keys,'text','pinned']);
        check('text' in b || 'pinned' in b);
        db.prepare('UPDATE space_entries SET text=?,edited_at=?,pinned=?,version=version+1 WHERE id=?')
          .run('text' in b ? string(b.text,16000) : e.text,'text' in b ? now : e.edited_at,
            'pinned' in b ? flag(b.pinned) : e.pinned,e.id);
        break;
      case 'move-entry':
      case 'copy-entry': {
        fields(b,[...keys,'destination']);
        const to = space(b.destination);
        if (b.action === 'copy-entry') {
          const id = randomUUID();
          db.prepare('INSERT INTO space_entries(id,space_id,text,created_at,reply_to) VALUES(?,?,?,?,?)')
            .run(id,to.id,e.text,now,to.id === e.space_id ? e.reply_to : null);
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

  // Keyset pages keep equal timestamps stable. A reply can resolve only in its own space.
  function page(spaceId, anchor, newer, limit) {
    const op = newer ? '>' : '<';
    const order = newer ? 'ASC' : 'DESC';
    const rows = db.prepare(`${selectEntry}
      WHERE e.space_id=? ${anchor ? `AND (e.created_at,e.id) ${op} (?,?)` : ''}
      ORDER BY e.created_at ${order},e.id ${order} LIMIT ?`)
      .all(spaceId,...(anchor ? [anchor.created_at,anchor.id] : []),limit);
    return (newer ? rows : rows.reverse()).map(linked);
  }
  const context = db.transaction(id => {
    const target = entry(id);
    const s = space(target.space_id);
    const before = page(s.id,target,false,25);
    const after = page(s.id,target,true,25);
    return {space:s,entry:linked(target),before,after};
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
  app.post('/api/spaces',handle((req,res) => {
    const token = req.get('X-Archive-Operation');
    check(req.get('X-Archive-Action') === 'spaces',403);
    check(token && /^[a-f0-9]{32}$/.test(token) && req.is('application/json') && typeof req.body?.action === 'string');
    res.json({id:write.immediate(token,req.body)});
  }));
  app.get('/api/spaces',handle((req,res) => {
    const {archived='0',before} = req.query;
    check(archived === '0' || archived === '1');
    const anchor = before === undefined ? null : space(before);
    if (anchor) check(anchor.archived === Number(archived));
    const rows = db.prepare(`SELECT * FROM spaces WHERE archived=?
      ${anchor ? 'AND (pinned,activity,id)<(?,?,?)' : ''}
      ORDER BY pinned DESC,activity DESC,id DESC LIMIT 100`)
      .all(Number(archived),...(anchor ? [anchor.pinned,anchor.activity,anchor.id] : []));
    res.json({spaces:rows});
  }));
  app.get('/api/spaces/:id/entries',handle((req,res) => {
    const s = space(req.params.id);
    const {before,after} = req.query;
    check(before === undefined || after === undefined);
    const anchor = before === undefined && after === undefined ? null : entry(before ?? after);
    if (anchor) check(anchor.space_id === s.id);
    res.json({space:s,entries:page(s.id,anchor,after !== undefined,100)});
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
}

const time = new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',dateStyle:'medium',timeStyle:'short'});

// Read-only deep link. Never initialize the chat client, presence or read tracking.
function renderLink(data) {
  const escape = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const rows = data ? [...data.before,data.entry,...data.after].map(e =>
    `<article${e.id === data.entry.id ? ' id="entry" aria-current="true"' : ''}>${escape(e.text)}<small>${time.format(e.created_at)} IST${e.edited_at ? ' · Edited' : ''}</small></article>`).join('') : '';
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
