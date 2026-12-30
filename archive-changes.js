// Edits and revocations are evidence about a particular (chat, message), not new messages.
export const EDIT_SECONDS=15*60, DELETE_SECONDS=60*60*60;
export function messageChanges({db,canonical,notify,dirty,sock,originalKey,readText,forgotten=()=>false}) {
  db.exec(`CREATE TABLE IF NOT EXISTS pending_mutations(chat TEXT,id TEXT,kind TEXT,at INTEGER,value TEXT,actor TEXT,PRIMARY KEY(chat,id,kind)) WITHOUT ROWID`);
  const row=db.prepare('SELECT * FROM messages WHERE chat_id=? AND msg_id=?');
  const queue=db.prepare(`INSERT INTO pending_mutations VALUES(?,?,?,?,?,?) ON CONFLICT(chat,id,kind) DO UPDATE SET at=excluded.at,value=excluded.value,actor=excluded.actor WHERE excluded.at>at OR (excluded.at=at AND excluded.kind='edit' AND excluded.value IS NOT value)`);
  const latest=db.prepare('SELECT msg_id FROM messages WHERE chat_id=? ORDER BY timestamp DESC,rowid DESC LIMIT 1');
  const apply=db.transaction((chat,id,kind,at,value,actor)=>{
    if(!chat||typeof id!=='string'||!id||!Number.isSafeInteger(at)||at<=0||forgotten(chat,id))return;
    const r=row.get(chat,id);
    if(!r){queue.run(chat,id,kind,at,value,actor);return;}
    let preview;
    if(kind==='revoke'){
      if(r.revoked_at)return;
      const label=actor && r.sender_jid && canonical(actor)!==canonical(r.sender_jid) && chat.endsWith('@g.us')?'Deleted for everyone':r.from_me?'Deleted for everyone':'Deleted by sender';
      db.prepare('UPDATE messages SET revoked_at=?,revoke_label=? WHERE chat_id=? AND msg_id=?').run(at,label,chat,id);preview=`[${label}]`;
    }else{
      if(r.revoked_at||r.edited_at>at||typeof value!=='string'||(r.edited_at && r.text_content===value))return;
      // Preserve the original wire content, quote and attachment keys for archival use.
      db.prepare('UPDATE messages SET text_content=?,edited_at=? WHERE chat_id=? AND msg_id=?').run(value,at,chat,id);
      db.prepare('UPDATE messages_fts SET text_content=? WHERE chat_id=? AND msg_id=?').run(value,chat,id);preview=value;
    }
    if(latest.get(chat)?.msg_id===id)db.prepare('UPDATE chats SET last_message_preview=? WHERE chat_id=?').run(preview,chat);
    dirty(chat,r.year_month);notify({type:'archive_change',chat_id:chat,msg_id:id,text_content:kind==='edit'?value:r.text_content,edited_at:kind==='edit'?at:r.edited_at,revoked_at:kind==='revoke'?at:null,revoke_label:kind==='revoke'?preview.slice(1,-1):null});
  });
  function flush(chat,id){const rows=db.prepare('SELECT * FROM pending_mutations WHERE chat=? AND id=? ORDER BY at').all(chat,id);if(rows.length&&row.get(chat,id))db.transaction(()=>{for(const m of rows)apply(chat,id,m.kind,m.at,m.value,m.actor);db.prepare('DELETE FROM pending_mutations WHERE chat=? AND id=?').run(chat,id);})();return rows.length;}
  function merge(old,dest){for(const p of db.prepare('SELECT * FROM pending_mutations WHERE chat=?').all(old))queue.run(dest,p.id,p.kind,p.at,p.value,p.actor);
    db.prepare('DELETE FROM pending_mutations WHERE chat=?').run(old);
    for(const r of db.prepare('SELECT DISTINCT p.id FROM pending_mutations p JOIN messages m ON m.chat_id=p.chat AND m.msg_id=p.id WHERE p.chat=?').all(dest))flush(dest,r.id);}
  function event(key,kind,stamp,content,dest){if(!key?.remoteJid||!key.id)return;
    const chat=dest||canonical(key.remoteJid);
    const t=Number(stamp)||Date.now(),text=kind==='edit'?readText(content):null;
    if(kind==='edit'&&typeof text!=='string')return;
    apply(chat,key.id,kind,Math.floor(t<1e11?t*1000:t),text,key.participant||null);
  }
  const active=new Set();
  const eligible=(r,limit)=>{
    const age=Date.now()/1000-r.timestamp;
    return r.from_me && !r.revoked_at && age>=-5 && age<limit;
  };
  function install(app,deletion){
    if(deletion)app.post('/api/message-delete',async(req,res)=>{
      if(!req.is('application/json')||req.get('X-Archive-Action')!=='message-delete')return res.sendStatus(403);
      const {chat_id:chat,incarnation,confirm,ids,everyone}=req.body||{};
      const valid=s=>typeof s==='string'&&s.length>0&&s.length<=180;
      if(!valid(chat)||!valid(incarnation)||confirm!==chat||typeof everyone!=='boolean'||
        !Array.isArray(ids)||!ids.length||ids.length>50||!ids.every(valid)||new Set(ids).size!==ids.length)
        return res.status(400).json({error:'Confirm 1–50 messages from one conversation.'});
      const locks=[];
      let submitted=0,attempted=false;
      try{
        const current=()=>{
          if(canonical(chat)!==chat||deletion.busy())throw Error('Conversation changed or busy. Check it before deleting.');
        };
        current();
        const targets=deletion.expand(chat,ids);
        for(const id of targets){
          const key=JSON.stringify([chat,id]);
          if(active.has(key))throw Error('A message change is already in progress.');
          active.add(key);locks.push(key);
        }
        if(everyone){
          deletion.check(chat,incarnation,targets);
          const s=sock();
          const check=id=>{
            const r=row.get(chat,id);
            if(!r||!eligible(r,DELETE_SECONDS))
              throw Error('Delete for everyone requires your own messages sent within 60 hours that have not been revoked.');
            const key=originalKey(r);
            if(canonical(key.remoteJid)!==chat||key.id!==id||key.fromMe!==true)
              throw Error('Could not verify the WhatsApp message. Reopen the conversation.');
            return key;
          };
          // Reject an ineligible batch before sending anything. Never queue or
          // automatically repeat an uncertain WhatsApp operation.
          targets.forEach(check);
          if(!s)return res.status(503).json({error:'WhatsApp is disconnected. The archive is unchanged.'});
          for(const id of targets){
            current();
            if(s!==sock())throw Error('WhatsApp disconnected.');
            const key=check(id);
            attempted=true;
            const sent=await s.sendMessage(key.remoteJid,{delete:key});
            if(!sent?.key?.id)throw Error('Missing WhatsApp confirmation.');
            submitted++;
            apply(chat,id,'revoke',Date.now(),null,null);
          }
          current();
        }
        const result=deletion.remove(chat,incarnation,targets);
        return res.json({...result,submitted});
      }catch(e){
        if(attempted)return res.status(502).json({submitted,error:`Archive deletion not confirmed. ${submitted} WhatsApp ${submitted===1?'request':'requests'} submitted. Check WhatsApp and refresh before trying again.`});
        return res.status(409).json({error:e.code||e instanceof SyntaxError?'Could not verify the selection. Refresh and try again.':e.message});
      }finally{for(const key of locks)active.delete(key);}
    });
    app.post('/api/message-action',async(req,res)=>{
    if(!req.is('application/json')||req.get('X-Archive-Action')!=='message')return res.sendStatus(403);
    const {chat_id,id,action,text}=req.body||{};if(typeof chat_id!=='string'||typeof id!=='string'||!['edit','revoke'].includes(action))return res.sendStatus(400);
    const chat=canonical(chat_id),r=row.get(chat,id);if(!r)return res.sendStatus(404);
    if(!r.from_me)return res.status(403).json({error:'You can only change messages you sent.'});
    if(!eligible(r,action==='edit'?EDIT_SECONDS:DELETE_SECONDS))return res.status(409).json({error:'This message can no longer be changed.'});
    if(action==='edit'&&(!['conversation','extendedTextMessage'].includes(r.msg_type)||typeof text!=='string'||!text.trim()||text.length>16000))return res.status(400).json({error:'Choose a text message and enter 1–16,000 characters.'});
    const s=sock();if(!s)return res.status(503).json({error:'WhatsApp is disconnected.'});
    const lock=JSON.stringify([chat,id]);if(active.has(lock))return res.sendStatus(409);active.add(lock);
    try{const key=originalKey(r);const at=Date.now();await s.sendMessage(key.remoteJid,action==='edit'?{text:text.trim(),edit:key,linkPreview:null}:{delete:key});
      apply(canonical(chat),id,action,at,action==='edit'?text.trim():null,null);res.json({ok:true});
    }catch{return res.status(502).json({error:'WhatsApp did not confirm the request. Check the conversation before retrying.'});}finally{active.delete(lock);}
  });}
  return {event,flush,merge,install,busy:()=>active.size>0};
}
