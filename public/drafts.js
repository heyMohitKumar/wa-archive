// Draft bodies live only in this browser. A transaction compares versions
// before every write. Other tabs receive only an invalidation, never a File.
window.archiveDrafts = function({state,toast,redraw,resize,renderFiles,renderReply,token}) {
  const $=id=>document.getElementById(id);
  const input=$('composer-input'), asDoc=$('chk-send-as-doc'), bar=$('draft-status');
  const cache=new Map(), owners=new Map(), retired=new Set();
  let db,scope,active,requested,loadId=0;
  const channel=typeof BroadcastChannel==='function' ? new BroadcastChannel('wa-drafts') : null;
  function connect() {
    return new Promise((resolve,reject)=>{
      const req=indexedDB.open('wa-local-drafts',1);
      req.onupgradeneeded=()=>req.result.createObjectStore('drafts',{keyPath:'key'});
      req.onsuccess=()=>resolve(req.result);
      req.onerror=req.onblocked=()=>reject(Error('Draft storage unavailable'));
    });
  }
  function transact(mode,run) {
    return new Promise((resolve,reject)=>{
      const tx=db.transaction('drafts',mode);
      let result;
      tx.oncomplete=()=>resolve(result);
      tx.onabort=()=>reject(tx.error);
      // A synchronous quota or cloning failure inside a request callback
      // must abort the whole transaction just like an IDB request error.
      const guarded=fn=>()=>{try {fn();} catch {tx.abort();}};
      run(tx.objectStore('drafts'),value=>{result=value;},guarded);
    });
  }
  const read=key=>transact('readonly',(store,done)=>{
    const req=store.get(key);
    req.onsuccess=()=>done(req.result);
  });
  const keyFor=c=>[scope,c.chat_id,c.incarnation];
  const revoke=f=>{if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);};
  const nonempty=d=>!!(d.text || d.reply || d.files.length || d.missing);
  const marked=c=>owners.get(c.incarnation)===c.chat_id;
  function mark(key,yes) {
    const [,id,instance]=key;
    if (yes===owners.has(instance)) return;
    if (yes) owners.set(instance,id);
    else owners.delete(instance);
    redraw();
  }
  function load(key,row) {
    return {key,text:row?.text || '',start:row?.start || 0,end:row?.end || 0,dir:row?.dir || 'none',
      reply:row?.reply || '',files:[],missing:row?.count || 0,asDoc:!!row?.asDoc,uncertain:!!row?.uncertain,
      version:row?.version,merged:!!row?.merged,typed:0,quoted:0,verification:0,
      target:null,checking:false,message:'',writes:Promise.resolve(),failed:!db};
  }
  function status() {
    const d=active;
    bar.hidden=!d || !(nonempty(d) || d.conflict || d.failed || d.message);
    if (!d || bar.hidden) return;
    $('draft-saved').hidden=$('draft-keep').hidden=!d.conflict;
    $('draft-discard').hidden=d.conflict || !nonempty(d);
    $('draft-saved').disabled=$('draft-keep').disabled=$('draft-discard').disabled=!!d.sending;
    $('draft-ignore').hidden=!!d.conflict || !(d.missing || d.merged || d.message);
    const warnings=[];
    if (d.conflict) warnings.push('Draft changed in another tab. Choose which version to keep.');
    if (d.failed) warnings.push('Draft not saved on this device. Check browser storage.');
    if (d.missing) warnings.push('Reattach '+d.missing+(d.missing===1?' file':' files')+' before sending.');
    if (d.uncertain && !d.sending) warnings.push('Delivery uncertain. Check WhatsApp before sending again.');
    if (d.merged) warnings.push('Drafts combined. Review the text, files and reply.');
    if (d.message) warnings.push(d.message);
    bar.classList.toggle('warning',!!warnings.length);
    $('draft-message').textContent=warnings.join(' ') || 'Draft';
  }
  function show(d) {
    state.stagedFiles=d?.files || [];
    asDoc.checked=!!d?.asDoc;
    $('composer-file-input').value='';
    if (input.value!==(d?.text || '')) input.value=d?.text || '';
    if (d) input.setSelectionRange(d.start,d.end,d.dir);
    input.readOnly=!d;
    $('btn-composer-attach').disabled=!d;
    renderReply(d?.target || null);
    renderFiles();
    resize();
    status();
  }
  function snapshot(d) {
    const {key,text,start,end,dir,reply,asDoc,uncertain,merged}=d;
    return {key,text,start,end,dir,reply,asDoc,uncertain,merged,count:d.files.length+d.missing,version:token()};
  }
  function conflict(d,row) {
    d.other=row?.version;
    d.conflict=true;
    if (active===d) status();
  }
  function persist(d) {
    if (!d || d.dead) return;
    const row=nonempty(d)?snapshot(d):null;
    mark(d.key,!!row);
    if (active===d) status();
    if (!db || d.conflict) return;
    d.writes=d.writes.then(async()=>{
      if (d.conflict || d.dead) return;
      const result=await transact('readwrite',(store,done,guarded)=>{
        const current=store.get(d.key);
        current.onsuccess=guarded(()=>{
          if (d.dead) return done({skipped:true});
          if (current.result?.version!==d.version) return done({conflict:true,row:current.result});
          if (row) store.put(row);
          else store.delete(d.key);
          done({ok:true});
        });
      });
      if (d.dead || result.skipped) return;
      if (result.conflict) return conflict(d,result.row);
      d.version=row?.version;
      d.failed=false;
      channel?.postMessage({key:d.key,version:d.version});
      if (active===d) status();
    }).catch(()=>{d.failed=true;if (active===d) status();});
  }
  // Cursor-only changes must not invalidate a confirmed text send.
  function capture(typed=false) {
    const d=active;
    if (!d || d.dead) return;
    const {selectionStart:start,selectionEnd:end,selectionDirection:dir,value:text}=input;
    if (typed || d.text!==text) ++d.typed;
    else if (!nonempty(d) || (start===d.start && end===d.end && dir===d.dir)) return;
    Object.assign(d,{text,start,end,dir});
    persist(d);
  }
  function setReply(target) {
    if (!active) return;
    ++active.quoted;
    active.target=target;
    active.reply=target?.msg_id || '';
    active.checking=false;
    active.message='';
    renderReply(target);
    persist(active);
  }
  async function verify(d) {
    if (!d.reply) return;
    const quoted=d.quoted, check=++d.verification;
    const current=()=>!d.dead && check===d.verification && quoted===d.quoted;
    d.checking=true;
    const [,chat_id,incarnation]=d.key;
    try {
      const r=await fetch('/api/reply-target?'+new URLSearchParams({chat_id,incarnation,msg_id:d.reply}));
      const row=r.ok ? await r.json() : null;
      if (!current()) return;
      if (r.status===404) {
        d.reply='';
        d.target=null;
        d.message='Reply target unavailable. Your draft is still here.';
        persist(d);
      } else if (!row) throw Error();
      else {d.target=row;d.message='';}
      if (active===d) renderReply(d.target);
    } catch {
      if (current()) {
        d.target=null;
        if (active===d) renderReply(null);
        d.message='Could not verify the reply. Reopen the chat or dismiss to remove the reply.';
      }
    } finally {
      if (current()) d.checking=false;
      if (active===d) status();
    }
  }

  function dispose(d) {
    if (!d) return;
    d.dead=true;
    d.files.forEach(revoke);
    cache.delete(d.key[2]);
  }
  function forget({incarnation,chat_id}) {
    if (!incarnation) return;
    retired.add(incarnation);
    const d=cache.get(incarnation), id=owners.get(incarnation) || d?.key[1] || chat_id;
    if (requested?.incarnation===incarnation) select(null);
    dispose(d);
    if (!id || !scope) return;
    const key=[scope,id,incarnation];
    mark(key,false);
    if (db) transact('readwrite',store=>store.delete(key)).catch(()=>toast('Could not clear local draft storage.'));
  }
  // Both old and new records change atomically, even if two tabs see a merge.
  async function transition({previous,chat_id,incarnation}) {
    if (!chat_id) return forget({incarnation:previous});
    const old=cache.get(previous), id=owners.get(previous) || old?.key[1];
    retired.add(previous);
    if (!id) return;
    const key=[scope,chat_id,incarnation], from=[scope,id,previous], dest=cache.get(incarnation);
    if (requested?.incarnation===previous || requested?.incarnation===incarnation) select(null);
    await Promise.all([old?.writes,dest?.writes]);
    const join=(a,b)=>{
      if (!a) return b;
      if (!b) return {...a,key,version:token()};
      return {...b,text:[b.text,a.text].filter(Boolean).join('\n\n'),count:b.count+a.count,
        reply:b.reply || a.reply,uncertain:b.uncertain || a.uncertain,merged:true,version:token()};
    };
    const combined=db ? await transact('readwrite',(store,done,guarded)=>{
      const a=store.get(from), b=store.get(key);
      b.onsuccess=guarded(()=>{
        const row=join(a.result,b.result);
        if (a.result) {store.put(row);store.delete(from);}
        done(row);
      });
    }) : null;
    const localOnly=old?.conflict || old?.failed || dest?.conflict || dest?.failed;
    const row=localOnly ? join(old && snapshot(old),dest && snapshot(dest)) : combined;
    const d=load(key,row);
    d.files=[...(dest?.files || []),...(old?.files || [])];
    d.missing=Math.max(0,d.missing-d.files.length);
    if (localOnly && db) conflict(d,combined);
    if (old) old.dead=true;
    if (dest) dest.dead=true;
    cache.delete(previous);
    cache.set(incarnation,d);
    mark(from,false);
    mark(key,nonempty(d));
  }
  async function reconcile() {
    let after='';
    do {
      const response=await fetch('/api/chat-context?'+new URLSearchParams({after}));
      if (!response.ok) throw Error();
      const data=await response.json();
      if (scope!==data.scope) {
        if (scope) {
          select(null);
          await Promise.all([...cache.values()].map(d=>d.writes));
          for (const d of cache.values()) dispose(d);
          owners.clear();
          retired.clear();
        }
        scope=data.scope;
        try {
          db??=await connect();
          const keys=await transact('readonly',(store,done)=>{
            const req=store.getAllKeys(IDBKeyRange.bound([scope],[scope,[]]));
            req.onsuccess=()=>done(req.result);
          });
          for (const [,id,instance] of keys) owners.set(instance,id);
        } catch {db=null;}
        redraw();
      }
      for (const change of data.changes) {
        if (!retired.has(change.previous) || owners.has(change.previous)) await transition(change);
      }
      after=data.more && data.changes.at(-1).previous;
    } while (after);
  }
  let ready;
  function refresh() {
    const prior=ready;
    ready=(prior || Promise.resolve()).then(reconcile).catch(()=>toast('Could not check this archive’s draft storage.'));
    ready.then(()=>{
      const chat=state.activeChat;
      if (scope && chat && !requested && !retired.has(chat.incarnation)) select(chat);
    });
    return ready;
  }
  async function select(chat) {
    if (chat && requested?.chat_id===chat.chat_id && requested.incarnation===chat.incarnation && active)
      return verify(active);
    capture();
    // Idle, successfully persisted drafts can be read back on demand. Keep
    // in-memory files and uncommitted edits until the user resolves them.
    const prior=active;
    if (prior) prior.writes.then(()=>{
      if (!prior.dead && prior!==active && prior.key[2]!==requested?.incarnation &&
          !prior.files.length && !prior.failed && !prior.conflict && !prior.sending && !prior.message &&
          !prior.checking && !retired.has(prior.key[2])) dispose(prior);
    });
    const request=++loadId;
    requested=chat;
    active=null;
    show(null);
    if (!chat) return;
    await (scope && ready || refresh());
    if (!scope || request!==loadId || retired.has(chat.incarnation)) return;
    const key=keyFor(chat);
    let d=cache.get(chat.incarnation);
    if (!d) {
      try {d=load(key,db && await read(key));}
      catch {d=load(key);d.failed=true;}
      if (request!==loadId || retired.has(chat.incarnation)) return;
      cache.set(chat.incarnation,d);
    }
    if (d.key[1]!==chat.chat_id) return;
    active=d;
    mark(key,nonempty(d));
    d.target=null;
    show(d);
    verify(d);
  }
  if (channel) channel.onmessage=async({data:{key,version}})=>{
    if (key[0]!==scope || retired.has(key[2])) return;
    const d=cache.get(key[2]);
    if (!d) return mark(key,!!version);
    await d.writes;
    if (d.dead || d.version===version) return;
    try {
      const row=await read(key);
      if (d.dead || d.version===row?.version) return;
      if (d.files.length || d.sending || d.conflict || d.failed ||
          (active===d && (nonempty(d) || document.activeElement===input))) return conflict(d,row);
      dispose(d);
      mark(key,!!row);
      if (active===d) {active=null;select(requested);}
    } catch {d.failed=true;status();}
  };

  function files(added=0) {
    if (!active) return;
    active.files=state.stagedFiles;
    active.missing=Math.max(0,active.missing-added);
    active.asDoc=asDoc.checked;
    renderFiles();
    persist(active);
  }
  async function begin() {
    const d=active;
    if (!d || d.dead || d.conflict || d.missing || d.checking || (d.reply && !d.target) ||
        d.key[2]!==state.activeChat?.incarnation || d.key[1]!==state.activeChat?.chat_id) {
      toast('Review the draft before sending.');
      return;
    }
    capture();
    if (!d.text.trim() && !d.files.length) return;
    if (d.uncertain && !confirm('Delivery was uncertain. Have you checked WhatsApp and want to send again?')) return;
    const [archive,chat_id,incarnation]=d.key;
    const batch={d,archive,chat_id,incarnation,text:d.text.trim(),files:[...d.files],asDoc:d.asDoc,
      reply:d.reply,typed:d.typed,quoted:d.quoted};
    d.sending=d.uncertain=true;
    persist(d);
    await d.writes;
    if (d.dead || d.conflict) {d.sending=d.uncertain=false;status();return;}
    return batch;
  }
  function confirmed(batch,index) {
    const {d,files}=batch;
    if (d.dead) return;
    if (!index && batch.typed===d.typed) {d.text='';d.start=d.end=0;}
    if (!index && batch.quoted===d.quoted) {++d.quoted;d.target=null;d.reply='';d.checking=false;}
    if (files[index]) {
      revoke(files[index]);
      d.files=d.files.filter(f=>f!==files[index]);
      if (!d.files.length) d.asDoc=false;
    }
    d.uncertain=index+1<files.length;
    if (active===d) show(d);
    persist(d);
  }
  function finish(batch,err) {
    if (!batch || batch.d.dead) return;
    const d=batch.d;
    d.sending=false;
    if (err) {
      d.uncertain=!err.reported || /uncertain|already submitted/i.test(err.message);
      persist(d);
    }
    if (active===d) status();
  }
  input.addEventListener('input',()=>capture(true));
  for (const event of ['select','selectionchange','keyup','pointerup','blur']) input.addEventListener(event,()=>capture());
  window.addEventListener('pagehide',()=>capture());
  asDoc.onchange=()=>files();
  $('draft-discard').onclick=()=>{
    const d=active;
    if (!d || d.sending || !confirm('Discard this draft and its staged files?')) return;
    d.files.forEach(revoke);
    const fresh=load(d.key);
    Object.assign(d,fresh,{version:d.version,writes:d.writes,typed:d.typed+1,quoted:d.quoted+1});
    show(d);
    persist(d);
  };
  $('draft-ignore').onclick=()=>{
    const d=active;
    if (!d) return;
    if (d.reply && !d.target) setReply(null);
    d.missing=0;
    d.message='';
    d.merged=false;
    persist(d);
    status();
  };
  $('draft-saved').onclick=()=>{
    if (!active || !confirm('Replace the draft in this tab with the saved version? Files here will be cleared.')) return;
    dispose(active);
    active=null;
    select(requested);
  };
  $('draft-keep').onclick=()=>{
    if (!active || !confirm('Replace the saved draft with this version?')) return;
    active.version=active.other;
    active.conflict=false;
    persist(active);
  };
  return {marked,select,forget,refresh,files,setReply,begin,confirmed,finish,
    ready:()=>!!active,verify:()=>{if (active?.reply) verify(active);}};
};
