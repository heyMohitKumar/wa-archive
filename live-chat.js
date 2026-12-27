// Delivery evidence belongs to SQLite, never to the transcript or FTS pipeline.
import { randomUUID } from 'node:crypto';
import { normalizeReceiptTimestamp } from './archive-utils.js';

const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 180;
const validPhase = n => Number.isInteger(n) && n >= 0 && n <= 5;
const better = (next, old) => old == null || (next === 0 ? old > 0 && old < 3 : old === 0 ? next >= 3 : next > old);

export function createLiveChat({db, canonical, label, socket, self, wireJid = id=>id, now = Date.now, unreadChanged=()=>{},receiptChanged=()=>{},forgotten=()=>false}) {
  db.exec(`CREATE TABLE IF NOT EXISTS wa_delivery (
    chat TEXT NOT NULL, id TEXT NOT NULL, phase INTEGER, wire TEXT, viewed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(chat,id)) WITHOUT ROWID`);
  const get = db.prepare('SELECT * FROM wa_delivery WHERE chat=? AND id=?');
  const existingCols = new Set(db.pragma('table_info(wa_delivery)').map(c=>c.name));
  if(!existingCols.has('ui_seen'))db.exec('ALTER TABLE wa_delivery ADD COLUMN ui_seen INTEGER NOT NULL DEFAULT 0');
  for(const col of ['delivered_at','read_at','played_at'])if(!existingCols.has(col))db.exec(`ALTER TABLE wa_delivery ADD COLUMN ${col} INTEGER`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_wa_unread ON wa_delivery(chat) WHERE wire IS NOT NULL AND viewed=0 AND ui_seen=0');
  const count=db.prepare('SELECT count(*) n FROM wa_delivery WHERE chat=? AND wire IS NOT NULL AND viewed=0 AND ui_seen=0');
  const uiSeen=db.prepare('UPDATE wa_delivery SET ui_seen=1 WHERE chat=? AND id=? AND ui_seen=0 AND wire IS NOT NULL');
  const pendingCounts=new Set();let countTimer;
  function changed(chat){pendingCounts.add(chat);if(!countTimer)countTimer=setTimeout(()=>{countTimer=null;for(const c of pendingCounts)unreadChanged(c);pendingCounts.clear();},100).unref();}
  function phoneRead(chat){if(chat&&db.prepare('UPDATE wa_delivery SET viewed=1,wire=NULL WHERE chat=? AND wire IS NOT NULL AND viewed=0').run(chat).changes)changed(chat);}
  const phase = db.prepare(`INSERT INTO wa_delivery(chat,id,phase,delivered_at,read_at,played_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(chat,id) DO UPDATE SET
      phase=COALESCE(excluded.phase,wa_delivery.phase),
      delivered_at=CASE WHEN wa_delivery.delivered_at IS NULL THEN excluded.delivered_at WHEN excluded.delivered_at IS NULL THEN wa_delivery.delivered_at ELSE MIN(wa_delivery.delivered_at,excluded.delivered_at) END,
      read_at=CASE WHEN wa_delivery.read_at IS NULL THEN excluded.read_at WHEN excluded.read_at IS NULL THEN wa_delivery.read_at ELSE MIN(wa_delivery.read_at,excluded.read_at) END,
      played_at=CASE WHEN wa_delivery.played_at IS NULL THEN excluded.played_at WHEN excluded.played_at IS NULL THEN wa_delivery.played_at ELSE MIN(wa_delivery.played_at,excluded.played_at) END`);
  const key = db.prepare('INSERT INTO wa_delivery(chat,id,wire) VALUES(?,?,?) ON CONFLICT(chat,id) DO UPDATE SET wire=excluded.wire WHERE wire IS NULL AND viewed=0');
  const viewed = db.prepare('INSERT INTO wa_delivery(chat,id,viewed) VALUES(?,?,1) ON CONFLICT(chat,id) DO UPDATE SET viewed=1,wire=NULL WHERE viewed=0');
  const known = db.prepare('SELECT 1 FROM chats WHERE chat_id=?');
  const readable = db.prepare(`SELECT d.wire FROM wa_delivery d JOIN messages m ON m.msg_id=d.id AND m.chat_id=d.chat WHERE d.chat=? AND d.id=? AND d.viewed=0 AND m.from_me=0`);
  const sessions = new Map(), rooms = new Map(), reading = new Set();
  const active = s => s.chat && s.until > now();
  const watched = chat => [...sessions.values()].some(s=>s.chat===chat && active(s));
  const HOT_MS=60000, MAX_IDLE=12;
  const emit = (chat, data) => {for (const s of sessions.values()) if (active(s) && s.chat === chat) s.send(data);};
  const snapshot = room => [...room.people.values()].map(({activity,activityUntil,...p})=>{
    const transient=activity && activityUntil>now();
    return {...p,kind:transient?activity:p.kind,ttl:Math.max(0,(transient?activityUntil:p.expires)-now()),base:p.kind,baseTtl:Math.max(0,p.expires-now())};
  });
  const counters={announcements:0,subscriptions:0,responses:0,errors:0};
  let announced=false, work=null, retryAfter=0, generation=0, onlineEpoch=0;
  const wantsOnline=()=>[...sessions.values()].some(s=>active(s)&&s.online);
  // One account-wide transition for all tabs. Re-evaluate after each awaited send:
  // closing the last tab during an in-flight 'available' must still send 'unavailable'.
  function syncAvailability() {
    if(work || now()<retryAfter || announced===wantsOnline()) return work;
    const epoch=generation;
    work=Promise.resolve().then(async()=>{
      while(epoch===generation && announced!==wantsOnline()) {
        const sock=socket(), desired=wantsOnline(); if(!sock)return;
        try {
          if (!sock.user?.name) throw new Error('Missing companion display name');
          await sock.sendPresenceUpdate(desired?'available':'unavailable');
          if(epoch!==generation)return;
          announced=desired; if(desired) onlineEpoch++; counters.announcements++;
        }catch{if(epoch===generation){announced=null;retryAfter=now()+10000;counters.errors++;}return;}
      }
    }).finally(()=>{if(epoch===generation)work=null;});
    return work;
  }
  const summary=room=>({people:snapshot(room),groupOnline:room.countUntil>now()?room.count:null,groupTtl:Math.max(0,(room.countUntil||0)-now()),countCached:!!room.countCached,subscription:room.reported?'received':room.subStatus});
  function ensureSubscription(chat,room) {
    const sock=socket();if(!sock || room.idleUntil || !watched(chat) || self(chat) || room.pending || rooms.get(chat)!==room)return;
    const alternate=!room.reported && room.wire!==chat && !room.triedAlternate && room.sub>0 && now()-room.sub>=8000;
    const minAge=room.refreshOnReturn?10000:60000;
    if(!alternate && room.epoch===onlineEpoch && now()-room.sub<minAge && room.sub>0)return;
    const address=alternate?chat:room.wire;
    room.pending=true;
    Promise.resolve(syncAvailability()).then(()=>{
      if(rooms.get(chat)!==room || socket()!==sock || !watched(chat))return;
      room.sub=now();room.epoch=onlineEpoch;room.refreshOnReturn=false;room.subStatus='requesting';
      if(alternate)room.triedAlternate=true;else{room.triedAlternate=false;room.reported=false;}
      return sock.presenceSubscribe(address).then(()=>{room.subStatus='requested';counters.subscriptions++;});
    }).catch(()=>{room.subStatus='failed';counters.errors++;}).finally(()=>{room.pending=false;});
  }
  const diagnostics=()=>({...counters,availability:announced===true?'available':announced===false?'unavailable':'unconfirmed',activeViews:[...sessions.values()].filter(active).length});

  function normTimes(times) {
    if (!times || typeof times !== 'object') return { d: null, r: null, p: null };
    return {
      d: normalizeReceiptTimestamp(times.delivered_at),
      r: normalizeReceiptTimestamp(times.read_at),
      p: normalizeReceiptTimestamp(times.played_at)
    };
  }
  function record(k, n, chat = canonical(k?.remoteJid), times = null) {
    if (!validId(chat) || !validId(k?.id) || !validPhase(n)||forgotten(chat,k.id)) return;
    if (k.fromMe === false && n >= 4) {if(viewed.run(chat,k.id).changes)changed(chat);return;}
    if (k.fromMe !== true) return;
    const old=get.get(chat,k.id);
    const phaseAdvances=better(n,old?.phase);
    const t=normTimes(times);
    const timeImproves=
      (t.d!=null && (old?.delivered_at==null || t.d<old.delivered_at)) ||
      (t.r!=null && (old?.read_at==null || t.r<old.read_at)) ||
      (t.p!=null && (old?.played_at==null || t.p<old.played_at));
    if (!phaseAdvances && !timeImproves) return;
    const nextPhase=phaseAdvances ? n : old.phase;
    phase.run(chat,k.id,nextPhase,t.d,t.r,t.p);
    const saved=get.get(chat,k.id);
    if(phaseAdvances)receiptChanged(chat,k.id);
    emit(chat,{type:'wa_receipt', chat_id:chat, id:k.id, phase:saved.phase, delivered_at:saved.delivered_at??null, read_at:saved.read_at??null, played_at:saved.played_at??null});
  }
  function participant(k, r, chat) {
    if (!r?.userJid || !validId(k?.id)) return;
    const d=normalizeReceiptTimestamp(r.receiptTimestamp);
    const rd=normalizeReceiptTimestamp(r.readTimestamp);
    const pl=normalizeReceiptTimestamp(r.playedTimestamp);
    if(self(r.userJid)){
      const id=chat||canonical(k.remoteJid);
      if(id && (rd!=null || pl!=null) && (k.fromMe===false || readable.get(id,k.id)))record({...k,fromMe:false},4,id);
      return;
    }
    if(!k.fromMe)return;
    const n = pl!=null ? 5 : rd!=null ? 4 : d!=null ? 3 : null;
    if (n != null) record(k,n,chat,{delivered_at:d,read_at:rd,played_at:pl});
  }
  function capture(msg, chat, history,quiet=false) {
    const k = msg.key;
    if (!validId(k?.id)) return;
    if (Object.hasOwn(msg,'status')) record(k,msg.status,chat,null);
    if (k.fromMe) { for (const r of msg.userReceipt || []) participant(k,r,chat); }
    else if (!history && (!chat.endsWith('@g.us') || k.participant)) {
      if(key.run(chat,k.id,JSON.stringify({id:k.id,fromMe:false,remoteJid:k.remoteJid,participant:k.participant})).changes){if(quiet)uiSeen.run(chat,k.id);changed(chat);}
    }
  }
  function merge(old, dest) {
    for (const row of db.prepare('SELECT * FROM wa_delivery WHERE chat=?').all(old)) {
      if (row.phase != null) record({fromMe:true,id:row.id},row.phase,dest,{delivered_at:row.delivered_at,read_at:row.read_at,played_at:row.played_at});
      if (row.wire) key.run(dest,row.id,row.wire);
      if (row.ui_seen)uiSeen.run(dest,row.id);
      if (row.viewed) viewed.run(dest,row.id);
    }
    db.prepare('DELETE FROM wa_delivery WHERE chat=?').run(old);
    const oldRoom=rooms.get(old);if(oldRoom){rooms.delete(old);if(!rooms.has(dest)||rooms.get(dest).idleUntil){oldRoom.wire=wireJid(dest)||dest;oldRoom.refreshOnReturn=true;rooms.set(dest,oldRoom);}}
    for(const s of sessions.values())if(s.chat===old)s.chat=dest;
    if(watched(dest)&&rooms.has(dest))rooms.get(dest).idleUntil=0;
  }

  function stopTyping(s) {
    if (!s.typing) return;
    s.typing=0;
    if (![...sessions.values()].some(t=>t.chat===s.chat && t.typing>now())) socket()?.sendPresenceUpdate('paused',s.typingTo || s.chat).catch(()=>{});
  }
  function leave(s) {
    stopTyping(s);
    const chat=s.chat; s.chat=null; s.until=0;
    const room=rooms.get(chat);
    if(room && !watched(chat)) {
      room.idleUntil=now()+HOT_MS;
      room.countCached=true;
      for(const [who,p] of room.people){
        if(!p.expires || p.expires<=now())room.people.delete(who);
        else {p.activity=null;p.activityUntil=0;p.cached=true;p.expires=Math.min(p.expires,room.idleUntil);}
      }
      // Retain a recent observation, not a background subscription/online lease.
      const idle=[...rooms].filter(([,r])=>r.idleUntil).sort((a,b)=>a[1].idleUntil-b[1].idleUntil);
      for(const [key] of idle.slice(0,Math.max(0,idle.length-MAX_IDLE)))rooms.delete(key);
    }
  }
  function connect(send) {
    const token=randomUUID(), s={send, seq:0, typing:0, chat:null, until:0}; sessions.set(token,s);
    send({type:'wa_session',token});
    return () => {leave(s); sessions.delete(token);syncAvailability();};
  }
  async function presence({id,presences}) {
    if(!rooms.size || ![...sessions.values()].some(active))return;
    let chat=canonical(id);
    if (!rooms.has(chat) && chat?.endsWith('@lid')) {
      // The socket may already know a reverse mapping not yet ingested into contacts.
      try{const pn=await socket()?.signalRepository?.lidMapping?.getPNForLID(chat);if(pn)chat=canonical(pn);}catch{}
    }
    const room=rooms.get(chat);
    const viewing=watched(chat);
    if (!room || (!viewing && !(room.idleUntil>now()))) return;
    for (const [jid,p] of Object.entries(presences || {})) {
      const who=canonical(jid), group=chat.endsWith('@g.us');
      if (!who || self(jid)) continue;
      if(group && who===chat){if(Number.isFinite(p.groupOnlineCount)){room.count=p.groupOnlineCount;room.countUntil=now()+90000;room.countCached=!viewing;room.reported=true;}continue;}
      const kind=p.lastKnownPresence, activity=kind==='composing'||kind==='recording';
      if(activity && !viewing)continue;
      room.reported=true;
      if (group && !activity) room.people.delete(who);
      else if (['available','unavailable','paused','composing','recording'].includes(kind)) {
        const old=room.people.get(who);room.people.delete(who);
        room.people.set(who,{name:group?label(who):'',kind:activity?old?.kind||'unknown':kind,
          activity:activity?kind:null,activityUntil:activity?now()+10000:0,cached:activity?old?.cached:!viewing,
          seen:activity?old?.seen:kind==='unavailable' && Number.isFinite(p.lastSeen) && p.lastSeen>0?p.lastSeen:null,
          expires:activity?old?.expires||0:now()+100000});
        if (room.people.size>32) room.people.delete(room.people.keys().next().value);
      }
    }
    counters.responses++;emit(chat,{type:'wa_presence',chat_id:chat,...summary(room)});
  }
  function reset() {generation++;work=null;announced=false;retryAfter=0;for (const s of sessions.values()) {s.typing=0; leave(s);} rooms.clear();}
  const clock=setInterval(()=>{
    for (const s of sessions.values()) {if (s.chat&&!active(s)) leave(s); else if (s.typing && s.typing<=now()) stopTyping(s);}
    syncAvailability();
    for (const [chat,room] of rooms) {if(room.idleUntil){if(room.idleUntil<=now())rooms.delete(chat);continue;}ensureSubscription(chat,room);for (const [who,p] of room.people) if (Math.max(p.expires,p.activityUntil)<=now()) room.people.delete(who);}
  },3000); clock.unref();

  function install(app) {
    const incarnation=db.prepare('SELECT incarnation FROM chats WHERE chat_id=?');
    const head=db.prepare('SELECT msg_id FROM messages WHERE chat_id=? ORDER BY timestamp DESC,rowid DESC LIMIT 1');
    const clearBadge=db.prepare('UPDATE wa_delivery INDEXED BY idx_wa_unread SET ui_seen=1 WHERE chat=? AND wire IS NOT NULL AND viewed=0 AND ui_seen=0');
    // Require the same generation and timeline head the tab actually rendered.
    // A message arriving before this request must not be swallowed by a stale view.
    const acknowledge=db.transaction((chat,instance,last)=>{
      if(incarnation.get(chat)?.incarnation!==instance || head.get(chat)?.msg_id!==last)return false;
      if(clearBadge.run(chat).changes)changed(chat);
      return true;
    });
    // The capability is issued only on this tab's existing same-origin event stream.
    app.post('/api/live/:action',async(req,res)=>{
      const s=sessions.get(req.get('X-WA-View')), b=req.body||{}, action=req.params.action;
      if (!s) return res.sendStatus(403);
      try {
        if (action==='view') {
          if (!Number.isSafeInteger(b.seq) || b.seq<=s.seq) return res.sendStatus(409);
          s.seq=b.seq;
          const chat=typeof b.chat_id==='string' ? canonical(b.chat_id) : null;
          if (chat!==s.chat || !chat) leave(s);
          if (!chat) {await syncAvailability();return res.sendStatus(204);}
          if (!known.get(chat)) return res.sendStatus(409);
          s.chat=chat; s.until=now()+35000; s.read=b.read===true; s.signal=b.typing===true;s.online=b.online===true;
          if (!s.signal) stopTyping(s);
          const ids=Array.isArray(b.ids) ? [...new Set(b.ids.filter(validId))].slice(-400) : [];
          const receipts=ids.length ? db.prepare('SELECT id,phase,delivered_at,read_at,played_at FROM wa_delivery WHERE chat=? AND phase IS NOT NULL AND id IN (SELECT value FROM json_each(?))').all(chat,JSON.stringify(ids)) : [];
          if (!socket()) return res.json({chat_id:chat,people:[],receipts,subscription:'offline'});
          let room=rooms.get(chat);
          if(room?.idleUntil){if(room.idleUntil<=now())room=null;else{room.idleUntil=0;room.refreshOnReturn=true;}}
          if (!room) {room={people:new Map(),sub:0,wire:wireJid(chat)||chat,reported:false,subStatus:'waiting'}; rooms.set(chat,room);}
          syncAvailability();ensureSubscription(chat,room);
          return res.json({...summary(room),chat_id:chat,availability:diagnostics().availability,receipts});
        }
        if (action==='privacy') {
          const sock=socket();
          if (!sock) return res.status(503).json({error:'WhatsApp is disconnected.'});
          const prefs=await sock.fetchPrivacySettings();
          return res.json({last:prefs?.last||null,online:prefs?.online||null,availability:diagnostics().availability});
        }
        if (!active(s)||s.chat!==canonical(b.chat_id)||(b.seq!=null && b.seq!==s.seq)) return res.sendStatus(409);
        if (action==='seen-latest') {
          if(!validId(b.last_id)||!validId(b.incarnation)||!Number.isSafeInteger(b.seq))return res.sendStatus(400);
          return res.sendStatus(acknowledge.immediate(s.chat,b.incarnation,b.last_id)?204:409);
        }
        if (action==='seen') {
          if (!Array.isArray(b.ids)||b.ids.length>40||!b.ids.every(validId))return res.sendStatus(400);
          if (b.incarnation && b.incarnation!==incarnation.get(s.chat)?.incarnation)return res.sendStatus(409);
          db.transaction(()=>{for(const id of b.ids)if(uiSeen.run(s.chat,id).changes)changed(s.chat);})();return res.sendStatus(204);
        }
        if (!socket()) return res.sendStatus(409);
        if (action==='typing') {
          if (!s.signal || !b.on) stopTyping(s);
          else {const send=!s.typing || now()-s.lastType>=4000; s.typing=now()+6000;
            if (send) {s.lastType=now();s.typingTo=rooms.get(s.chat)?.wire || s.chat;await socket().sendPresenceUpdate('composing',s.typingTo);} }
          return res.sendStatus(204);
        }
        if (action==='read' && s.read) {
          if (!Array.isArray(b.ids)||b.ids.length>40||!b.ids.every(validId)) return res.sendStatus(400);
          const chat=s.chat, keys=[], locks=[];
          for (const id of new Set(b.ids)) {
            const lock=`${chat}/${id}`, wire=readable.get(chat,id)?.wire;
            if (!wire||reading.has(lock)) continue;
            reading.add(lock); locks.push(lock); keys.push(JSON.parse(wire));
          }
          try {if (keys.length) {await socket().readMessages(keys); const dest=canonical(chat);for (const k of keys)if(!forgotten(dest,k.id))viewed.run(dest,k.id);changed(dest);}}
          finally {for (const lock of locks) reading.delete(lock);}
          return res.sendStatus(204);
        }
        return res.sendStatus(400);
      } catch {return res.status(503).json({error:'WhatsApp is temporarily unavailable.'});}
    });
  }
  // Batch page hydration, including receipts received while the tab was hidden.
  function decorate(chat, rows) {
    if (!rows.length) return rows;
    const records=db.prepare('SELECT id,phase,delivered_at,read_at,played_at,ui_seen,wire IS NOT NULL AND viewed=0 AS unread FROM wa_delivery WHERE chat=? AND id IN (SELECT value FROM json_each(?))').all(chat,JSON.stringify(rows.map(m=>m.msg_id)));
    const byId=new Map(records.map(r=>[r.id,r]));
    return rows.map(m=>{const rec=byId.get(m.msg_id);return {...m,wa_status:m.from_me ? rec?.phase ?? null : null,wa_delivered_at:m.from_me ? rec?.delivered_at ?? null : null,wa_read_at:m.from_me ? rec?.read_at ?? null : null,wa_played_at:m.from_me ? rec?.played_at ?? null : null,wa_unread:!m.from_me && !!rec?.unread,ui_unread:!m.from_me && !!rec?.unread && !rec?.ui_seen};});
  }
  function forget(chat){for(const s of sessions.values())if(s.chat===chat)leave(s);rooms.delete(chat);pendingCounts.delete(chat);syncAvailability();}
  return {record,participant,capture,merge,connect,presence,install,decorate,reset,diagnostics,phoneRead,forget,unread:chat=>count.get(chat).n,close(){clearTimeout(countTimer);clearInterval(clock);reset();}};
}
