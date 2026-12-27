// Summary columns are transactionally maintained for every writer (history, live,
// download workers, alias merge and deletion). Only migration scans the message table.
export function createInbox(db, send, listening=()=>true) {
  const saved=r=>`(${r}.media_category IS NOT NULL AND ${r}.media_status IS 'saved')`;
  const expired=r=>`(${r}.media_category IS NOT NULL AND ${r}.media_status IS 'expired')`;
  const unread=r=>`(${r}.wire IS NOT NULL AND ${r}.viewed=0 AND ${r}.ui_seen=0)`;
  db.transaction(()=>{
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='inbox_totals'").get())return;
    db.exec(`ALTER TABLE chats ADD COLUMN archived_at INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE chats ADD COLUMN incarnation TEXT NOT NULL DEFAULT '';
      ALTER TABLE chats ADD COLUMN lifecycle_at INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE chats ADD COLUMN msg_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE chats ADD COLUMN saved_media_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE chats ADD COLUMN badge_count INTEGER NOT NULL DEFAULT 0;
      UPDATE chats SET incarnation=lower(hex(randomblob(16))),
        msg_count=(SELECT count(*) FROM messages WHERE chat_id=chats.chat_id),
        saved_media_count=(SELECT count(*) FROM messages WHERE chat_id=chats.chat_id AND media_category IS NOT NULL AND media_status='saved'),
        badge_count=(SELECT count(*) FROM wa_delivery WHERE chat=chats.chat_id AND wire IS NOT NULL AND viewed=0 AND ui_seen=0);
      CREATE INDEX inbox_page ON chats((archived_at!=0),pinned_at DESC,last_message_ts DESC,chat_id DESC);
      CREATE INDEX inbox_unread ON chats(pinned_at DESC,last_message_ts DESC,chat_id DESC) WHERE archived_at=0 AND badge_count>0;
      CREATE TABLE inbox_totals(id INTEGER PRIMARY KEY CHECK(id=1), totalChats INTEGER,totalGroups INTEGER,totalContacts INTEGER,totalMessages INTEGER,savedMedia INTEGER,expiredMedia INTEGER,archivedChats INTEGER);
      INSERT INTO inbox_totals SELECT 1,(SELECT count(*) FROM chats),(SELECT count(*) FROM chats WHERE is_group=1),(SELECT count(*) FROM contacts),count(*),coalesce(sum(${saved('m')}),0),coalesce(sum(${expired('m')}),0),0 FROM messages m;
      CREATE TRIGGER inbox_chat_i AFTER INSERT ON chats BEGIN
        UPDATE chats SET incarnation=lower(hex(randomblob(16))) WHERE chat_id=NEW.chat_id AND incarnation='';
        UPDATE inbox_totals SET totalChats=totalChats+1,totalGroups=totalGroups+NEW.is_group,archivedChats=archivedChats+(NEW.archived_at!=0) WHERE id=1; END;
      CREATE TRIGGER inbox_chat_d AFTER DELETE ON chats BEGIN UPDATE inbox_totals SET totalChats=totalChats-1,totalGroups=totalGroups-OLD.is_group,archivedChats=archivedChats-(OLD.archived_at!=0) WHERE id=1; END;
      CREATE TRIGGER inbox_lifecycle AFTER UPDATE OF archived_at ON chats WHEN (NEW.archived_at!=0)!=(OLD.archived_at!=0) BEGIN UPDATE inbox_totals SET archivedChats=archivedChats+(NEW.archived_at!=0)-(OLD.archived_at!=0) WHERE id=1; END;
      CREATE TRIGGER inbox_contact_i AFTER INSERT ON contacts BEGIN UPDATE inbox_totals SET totalContacts=totalContacts+1 WHERE id=1; END;
      CREATE TRIGGER inbox_contact_d AFTER DELETE ON contacts BEGIN UPDATE inbox_totals SET totalContacts=totalContacts-1 WHERE id=1; END;
      CREATE TRIGGER inbox_msg_i AFTER INSERT ON messages BEGIN
        UPDATE chats SET msg_count=msg_count+1,saved_media_count=saved_media_count+${saved('NEW')} WHERE chat_id=NEW.chat_id;
        UPDATE inbox_totals SET totalMessages=totalMessages+1,savedMedia=savedMedia+${saved('NEW')},expiredMedia=expiredMedia+${expired('NEW')} WHERE id=1; END;
      CREATE TRIGGER inbox_msg_d AFTER DELETE ON messages BEGIN
        UPDATE chats SET msg_count=msg_count-1,saved_media_count=saved_media_count-${saved('OLD')} WHERE chat_id=OLD.chat_id;
        UPDATE inbox_totals SET totalMessages=totalMessages-1,savedMedia=savedMedia-${saved('OLD')},expiredMedia=expiredMedia-${expired('OLD')} WHERE id=1; END;
      CREATE TRIGGER inbox_msg_u AFTER UPDATE OF chat_id,media_category,media_status ON messages WHEN OLD.chat_id!=NEW.chat_id OR ${saved('OLD')}!=${saved('NEW')} OR ${expired('OLD')}!=${expired('NEW')} BEGIN
        UPDATE chats SET msg_count=msg_count-1,saved_media_count=saved_media_count-${saved('OLD')} WHERE chat_id=OLD.chat_id;
        UPDATE chats SET msg_count=msg_count+1,saved_media_count=saved_media_count+${saved('NEW')} WHERE chat_id=NEW.chat_id;
        UPDATE inbox_totals SET savedMedia=savedMedia+${saved('NEW')}-${saved('OLD')},expiredMedia=expiredMedia+${expired('NEW')}-${expired('OLD')} WHERE id=1; END;
      CREATE TRIGGER inbox_badge_i AFTER INSERT ON wa_delivery WHEN ${unread('NEW')} BEGIN UPDATE chats SET badge_count=badge_count+1 WHERE chat_id=NEW.chat; END;
      CREATE TRIGGER inbox_badge_d AFTER DELETE ON wa_delivery WHEN ${unread('OLD')} BEGIN UPDATE chats SET badge_count=badge_count-1 WHERE chat_id=OLD.chat; END;
      CREATE TRIGGER inbox_badge_u AFTER UPDATE OF wire,viewed,ui_seen ON wa_delivery WHEN ${unread('NEW')}!=${unread('OLD')} BEGIN UPDATE chats SET badge_count=badge_count+${unread('NEW')}-${unread('OLD')} WHERE chat_id=NEW.chat; END;`);
  })();
  // Track the contribution of each chat, including read/merge/erase and quiet
  // archive transitions. No scan of messages or sidebar pages on an SSE flush.
  db.transaction(()=>{if(db.pragma('table_info(inbox_totals)').some(c=>c.name==='directUnread'))return;
    const n=r=>`(CASE WHEN ${r}.is_group=0 AND ${r}.archived_at=0 THEN ${r}.badge_count ELSE 0 END)`;
    db.exec(`ALTER TABLE inbox_totals ADD COLUMN directUnread INTEGER NOT NULL DEFAULT 0;
      UPDATE inbox_totals SET directUnread=(SELECT coalesce(sum(badge_count),0) FROM chats WHERE is_group=0 AND archived_at=0);
      CREATE TRIGGER inbox_direct_i AFTER INSERT ON chats WHEN ${n('NEW')}!=0 BEGIN UPDATE inbox_totals SET directUnread=directUnread+${n('NEW')} WHERE id=1; END;
      CREATE TRIGGER inbox_direct_d AFTER DELETE ON chats WHEN ${n('OLD')}!=0 BEGIN UPDATE inbox_totals SET directUnread=directUnread-${n('OLD')} WHERE id=1; END;
      CREATE TRIGGER inbox_direct_u AFTER UPDATE OF badge_count,is_group,archived_at ON chats WHEN ${n('OLD')}!=${n('NEW')} BEGIN UPDATE inbox_totals SET directUnread=directUnread+${n('NEW')}-${n('OLD')} WHERE id=1; END;`);
  })();
  const order='pinned_at DESC,last_message_ts DESC,chat_id DESC';
  const subsets={media:'saved_media_count>0',groups:'is_group=1',contacts:"is_group=0 AND substr(chat_id,-4)!='@lid'",lid:"substr(chat_id,-4)='@lid'",unread:'badge_count>0'};
  for(const [name,expr] of Object.entries(subsets))db.exec(`CREATE INDEX IF NOT EXISTS inbox_${name} ON chats(${order}) WHERE archived_at=0 AND ${expr}`);
  // Look up just the last timeline key, including ties. Test direction *after*
  // choosing it so an incoming reply never inherits an older outgoing tick.
  const latest=`ORDER BY timestamp DESC,rowid DESC LIMIT 1`;
  const source=`FROM chats LEFT JOIN (SELECT rowid AS message_key,msg_id,from_me FROM messages) head ON head.message_key=(
      SELECT rowid FROM messages WHERE chat_id=chats.chat_id ${latest}
    ) AND head.from_me=1
    LEFT JOIN wa_delivery d ON d.chat=chats.chat_id AND d.id=head.msg_id`;
  const columns=`chats.chat_id,is_group,display_name,phone_number,folder_rel_path,drive_folder_id,last_message_ts,substr(last_message_preview,1,160) last_message_preview,pinned_at,archived_at,incarnation,msg_count,saved_media_count,CASE WHEN archived_at=0 THEN badge_count ELSE 0 END unread_count,
    head.message_key AS last_out,d.phase AS last_status`;
  const byId=db.prepare(`SELECT ${columns} ${source} WHERE chats.chat_id=?`);
  // Derive the direct inbox by subtraction. The two small subsets use the
  // existing group and archive indexes; no message scans or extra writes.
  const totals=db.prepare(`SELECT t.*,g.*,a.* FROM inbox_totals t
    CROSS JOIN (SELECT count(*) groupInbox,coalesce(sum(msg_count),0) groupMessages,
      coalesce(sum(saved_media_count),0) groupFiles FROM chats WHERE archived_at=0 AND is_group=1) g
    CROSS JOIN (SELECT coalesce(sum(msg_count),0) archivedMessages,coalesce(sum(saved_media_count),0) archivedFiles,
      coalesce(sum(msg_count) FILTER(WHERE is_group=1),0) archivedGroupMessages,
      coalesce(sum(saved_media_count) FILTER(WHERE is_group=1),0) archivedGroupFiles
      FROM chats WHERE (archived_at!=0)=1) a WHERE t.id=1`);
  const lastMessage=db.prepare(`SELECT rowid AS key,msg_id,from_me FROM messages WHERE chat_id=? ${latest}`);
  const stats=()=>{const {id,...s}=totals.get();return s;};
  const pending=new Map();let timer=null,lastStamp=0;
  function flush(){timer=null;if(!listening()){pending.clear();return;}let items=[],counts;
    for(const [id,change] of pending){
      const row=byId.get(id);if(!row)continue;
      if(change.receiptKey!==undefined){
        // Recheck after the transaction and any intervening messages. Only a
        // small status update goes to other tabs, without chat text or times.
        const {incarnation,last_out,last_status}=row;
        if(last_out===change.receiptKey && last_status!=null)
          send({type:'inbox_receipt',chat_id:id,incarnation,last_out,last_status});
        continue;
      }
      counts??=stats();
      const alert=!row.is_group&&!row.archived_at&&row.incarnation===change.alert?.instance?change.alert:undefined;
      items.push({row,ids:[...change.ids],reload:change.reload,details:change.details,edited:change.edited,alert});
      if(items.length===20){send({type:'inbox_delta',items,stats:counts});items=[];}
    }
    pending.clear();if(items.length)send({type:'inbox_delta',items,stats:counts});}
  function touch(id,msg,details=false,reload=false,edited=false){if(!id||!listening())return;if(pending.size>=128){clearTimeout(timer);flush();}let p=pending.get(id);if(!p){p={ids:new Set(),reload:false,details:false};pending.set(id,p);}p.details||=details;p.reload||=reload;p.edited||=edited;
    // A normal row change supersedes a queued tick and includes its latest state.
    p.receiptKey=undefined;
    if(edited&&p.alert?.id===msg)delete p.alert;
    if(msg&&!p.reload){p.ids.add(msg);if(p.ids.size>20){p.ids.clear();p.reload=true;}}if(!timer)timer=setTimeout(flush,55).unref();}
  function receipt(id,mid){
    if(!listening()||pending.has(id))return;
    const last=lastMessage.get(id);
    if(!last?.from_me||last.msg_id!==mid)return;
    touch(id);
    pending.get(id).receiptKey=last.key;
  }
  function arrival(id,instance,mid,body){if(!listening())return;touch(id,mid);pending.get(id).alert={id:mid,instance,body,stamp:lastStamp=Math.max(Date.now()*1000,lastStamp+1)};}
  const archive=db.transaction((id,flag)=>{const old=byId.get(id);if(!old)return null;
    if(flag&&pending.has(id))delete pending.get(id).alert;
    if(flag!==!!old.archived_at){const t=Date.now();db.prepare('UPDATE chats SET archived_at=?,lifecycle_at=? WHERE chat_id=?').run(flag?Math.floor(t/1000):0,t,id);
      db.prepare('UPDATE wa_delivery SET ui_seen=1 WHERE chat=? AND wire IS NOT NULL AND viewed=0 AND ui_seen=0').run(id);}
    touch(id,null,true);return byId.get(id);});
  const filters={all:'',archived:'',unread:subsets.unread,media:subsets.media,contacts:subsets.contacts,lid:subsets.lid};
  const plans=new Map();
  function page(section,filter,cursor,limit){
    if(!['chats','groups'].includes(section)||typeof filter!=='string'||!Object.hasOwn(filters,filter)||
      (section==='groups'&&(filter==='contacts'||filter==='lid')))throw Error('Unknown inbox view');
    const key=section+':'+filter+(cursor?':next':'');
    // Keep the literal conditions for SQLite's partial indexes. Apply the
    // section and the filter before the cursor, sort and look-ahead row.
    const archive=filter==='archived'?'(archived_at!=0)=1':
      section==='chats'&&filter==='all'?'(archived_at!=0)=0':'archived_at=0';
    if(!plans.has(key))plans.set(key,db.prepare(`SELECT ${columns} ${source}
      WHERE is_group=${+(section==='groups')} AND ${archive} ${filters[filter]?'AND '+filters[filter]:''}
      ${cursor?'AND (pinned_at,last_message_ts,chat_id)<(?,?,?)':''} ORDER BY ${order} LIMIT ?`));
    return plans.get(key).all(...(cursor||[]),limit);
  }
  function install(app){app.get('/api/chats',(req,res)=>{res.set('Cache-Control','no-store');if(typeof req.query.chat_id==='string'){const c=byId.get(req.query.chat_id);return res.json(c?[c]:[]);}try{
      // Older open tabs still use filter=groups. Direct lookups and the
      // cross-archive pickers remain independent of list navigation.
      const legacy=req.query.section===undefined&&req.query.filter==='groups';
      const section=legacy?'groups':req.query.section??'chats',filter=legacy?'all':req.query.filter??'all',raw=req.query.before;let cursor=null;
      if(raw){if(typeof raw!=='string'||raw.length>600)throw Error();cursor=JSON.parse(Buffer.from(raw,'base64url').toString());if(!Array.isArray(cursor)||cursor.length!==3||!cursor.slice(0,2).every(Number.isSafeInteger)||typeof cursor[2]!=='string')throw Error();}
      const limit=Math.max(1,Math.min(80,parseInt(req.query.limit)||50));const rows=page(section,filter,cursor,limit+1);if(rows.length>limit){rows.pop();const x=rows.at(-1);res.set('X-Next-Cursor',Buffer.from(JSON.stringify([x.pinned_at,x.last_message_ts,x.chat_id])).toString('base64url'));}return res.json(rows);
    }catch{return res.status(400).json({error:'Invalid inbox page.'});}});
    const options=db.prepare(`SELECT chat_id,display_name,is_group FROM chats WHERE instr(lower(display_name),lower(?)) OR instr(coalesce(phone_number,''),?) ORDER BY last_message_ts DESC LIMIT 100`);
    app.get('/api/chat-options',(req,res)=>{const q=String(req.query.q||'').slice(0,120);res.json(options.all(q,q));});
  }
  return {stats,one:id=>byId.get(id),touch,receipt,arrival,archive,install,forget:id=>pending.delete(id)};
}
