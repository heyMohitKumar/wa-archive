import {buildFtsQuery} from './archive-utils.js';
import {substringFilter} from './archive-search.js';
import {categoryFilter,spaceFilter} from './search-index.js';

const pageSize = 75;

function scopeOf(query) {
  const scope=String(query.scope || 'all').toLowerCase();
  if (!['all','chats','groups','spaces'].includes(scope)) throw new RangeError('Invalid search scope');
  return scope;
}

// Sort a message by (seconds * 1000, 0, rowid), an entry by
// (milliseconds, 1, uuid). Keep predicates in native units so either
// timeline index can seek, even when the previous page's last row is gone.
function bounds(query,params,oldest) {
  const op=oldest?'>':'<';
  const bad=()=>{throw new RangeError('Invalid search cursor');};
  let cursor;
  if (query.cursor) {
    if (typeof query.cursor!=='string' || query.cursor.length>256) bad();
    try { cursor=JSON.parse(Buffer.from(query.cursor,'base64url').toString()); }
    catch { bad(); }
  } else if (query.cursor_ts && query.cursor_id) {
    cursor=[Number(query.cursor_ts)*1000,0,Number(query.cursor_id)];
  } else return {messages:'',entries:''};
  if (!Array.isArray(cursor) || cursor.length!==3) bad();
  const [ms,type,key]=cursor;
  if (!Number.isSafeInteger(ms)) bad();
  Object.assign(params,{ms,sec:Math.floor(ms/1000),key});
  if (type===0 && Number.isSafeInteger(key) && ms%1000===0) return {
    messages:` AND (m.timestamp,m.rowid) ${op} (@sec,@key)`,
    entries:` AND e.created_at ${oldest?'>=':'<'} @ms`
  };
  if (type===1 && typeof key==='string' && key.length<=64) return {
    messages:` AND m.timestamp ${oldest?'>':'<='} @sec`,
    entries:` AND (e.created_at,e.id) ${op} (@ms,@key)`
  };
  bad();
}

function keys(db,query,dateBound) {
  const input=String(query.q||'').trim(),scope=scopeOf(query);
  const terms=input.split(/\s+/);
  if (terms.length>32 || input.length>1024) throw new RangeError('Use up to 32 words and 1024 characters.');
  const q=[...new Set(terms)].join(' ');
  const {chat_id,space_id,category='All',direction='all',from_date,to_date}=query;
  const pins=query.pins==='1',oldest=query.sort==='oldest',dir=oldest?'ASC':'DESC';
  const from=dateBound(from_date),to=dateBound(to_date,true);
  if (typeof category!=='string' || !['all','in','out'].includes(direction) ||
      (chat_id && typeof chat_id!=='string') || (space_id && typeof space_id!=='string') ||
      (chat_id && space_id) || (from_date && from===null) || (to_date && to===null))
    throw new RangeError('Invalid search filter');
  if (!q && !pins && !chat_id && !space_id && category==='All' && direction==='all' &&
      from===null && to===null && scope==='all') return [];
  const params={take:pageSize+1,category,from,to};
  const {messages,entries}=bounds(query,params,oldest);
  const branches=[];
  if (scope!=='spaces' && !space_id && category!=='Checklists') {
    let where=messages+categoryFilter(category,false);
    if (pins) where+=' AND m.message_pinned=1';
    if (scope!=='all') where+=scope==='groups'?' AND c.is_group=1':' AND c.is_group=0';
    if (chat_id) { params.chat=chat_id; where+=' AND m.chat_id=@chat'; }
    if (direction!=='all') where+=direction==='in'?' AND m.from_me=0':' AND m.from_me=1';
    if (from!==null) where+=' AND m.timestamp>=@from';
    if (to!==null) where+=' AND m.timestamp<=@to';
    const order=`ORDER BY m.timestamp ${dir},m.rowid ${dir} LIMIT @take`;
    const literal=substringFilter(q,params,{chatNames:true,phone:true,originals:true});
    branches.push(`SELECT * FROM (SELECT m.timestamp*1000 AS ms,0 AS type,m.rowid AS k
      FROM messages m JOIN chats c ON c.chat_id=m.chat_id WHERE 1 ${where} ${literal} ${order})`);
    const {ftsQuery,hasNonFtsChars}=buildFtsQuery(q);
    if (ftsQuery && !hasNonFtsChars) {
      params.fts=ftsQuery;
      branches.push(`SELECT * FROM (SELECT DISTINCT m.timestamp*1000 AS ms,0 AS type,m.rowid AS k
        FROM messages_fts f JOIN messages m ON m.chat_id=f.chat_id AND m.msg_id=f.msg_id
        JOIN chats c ON c.chat_id=m.chat_id WHERE messages_fts MATCH @fts ${where} ${order})`);
    }
  }
  if ((scope==='all'||scope==='spaces') && !chat_id && direction==='all') {
    let where=entries+spaceFilter(q,category,params,{names:true});
    if (pins) where+=' AND e.pinned=1';
    if (space_id) { params.space=space_id; where+=' AND e.space_id=@space'; }
    if (from!==null) where+=' AND e.created_at>=@from*1000';
    if (to!==null) where+=' AND e.created_at<(@to+1)*1000';
    branches.push(`SELECT * FROM (SELECT e.created_at AS ms,1 AS type,e.id AS k
      FROM space_entries e JOIN spaces p ON p.id=e.space_id WHERE 1 ${where}
      ORDER BY e.created_at ${dir},e.id ${dir} LIMIT @take)`);
  }
  if (!branches.length) return [];
  return db.prepare(`WITH hits AS (${branches.join(' UNION ')})
    SELECT * FROM hits ORDER BY ms ${dir},type ${dir},k ${dir} LIMIT @take`).all(params);
}

export function installUnifiedSearch(app,db,{dateBound,documentNameColumn,annotateVideoPairs,spaceDetail}) {
  const message=db.prepare(`SELECT m.rowid AS _rowid,m.msg_id,m.chat_id,c.incarnation,
    c.display_name AS chat_name,c.phone_number AS chat_phone,c.is_group,
    d.phase AS wa_status,d.delivered_at AS wa_delivered_at,d.read_at AS wa_read_at,d.played_at AS wa_played_at,
    m.sender_name,m.from_me,m.timestamp,m.msg_type,m.media_category,m.media_status,m.text_content,m.message_pinned,
    m.reply_to_id,m.reply_to_preview,m.media_rel_path,m.file_name,${documentNameColumn},
    m.mime_type,m.drive_file_id,m.edited_at,m.revoked_at,m.revoke_label
    FROM messages m JOIN chats c ON c.chat_id=m.chat_id
    LEFT JOIN wa_delivery d ON m.from_me=1 AND d.chat=m.chat_id AND d.id=m.msg_id WHERE m.rowid=?`);
  const entry=db.prepare(`SELECT e.*,p.name AS space_name,p.archived AS space_archived
    FROM space_entries e JOIN spaces p ON p.id=e.space_id WHERE e.id=?`);

  // Fetch large payloads and receipts only for the merged page, in the
  // same read transaction as its keys. A move does not change an entry key.
  const search=db.transaction(query=>{
    const page=keys(db,query,dateBound);
    const more=page.length>pageSize;
    if (more) page.pop();
    const rows=page.map(({ms,type,k})=>{
      if (type) return {...spaceDetail(entry.get(k)),result_type:'space',
        result_key:JSON.stringify(['space',k]),timestamp:ms/1000};
      const row=message.get(k);
      return {...row,result_type:'message',
        result_key:JSON.stringify(['message',row.chat_id,row.incarnation,row.msg_id])};
    });
    let cursor;
    if (more) {
      const {ms,type,k}=page.at(-1);
      cursor=Buffer.from(JSON.stringify([ms,type,k])).toString('base64url');
    }
    return {rows:annotateVideoPairs(rows),cursor};
  });
  app.get('/api/search',(req,res)=>{
    try {
      const {rows,cursor}=search(req.query);
      res.set('X-Has-More',cursor?'1':'0');
      if (cursor) res.set('X-Next-Cursor',cursor);
      res.json(rows);
    } catch (err) {
      if (err instanceof RangeError) return res.status(400).json({error:err.message});
      res.status(500).json({error:'Archive search failed'});
    }
  });

  app.get('/api/search-options',(req,res)=>{
    let scope;
    try {scope=scopeOf(req.query);} catch {return res.sendStatus(400);}
    const q=String(req.query.q||'').slice(0,160);
    const rows=scope==='spaces'?[]:db.prepare(`SELECT chat_id,display_name,is_group,archived_at!=0 AS archived FROM chats
      WHERE (instr(lower(display_name),lower(@q)) OR instr(coalesce(phone_number,''),@q))
        AND (@all OR is_group=@group) ORDER BY last_message_ts DESC,chat_id LIMIT 100`)
      .all({q,all:Number(scope==='all'),group:Number(scope==='groups')});
    if (scope==='spaces' || scope==='all') rows.push(...db.prepare(`SELECT id AS space_id,name AS display_name,archived
      FROM spaces WHERE instr(lower(name),lower(?)) ORDER BY archived,pinned DESC,activity DESC,id LIMIT 100`).all(q));
    res.json(rows);
  });
}
