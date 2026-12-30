// All read/typing traffic originates in a focused, visible conversation. A separate
// short server lease prevents a suspended or disconnected browser from acting later.
window.archiveConversation = function({state,isMobile,toast,onCanonical,onReceiptUpdate=()=>{},actions,onDelete}) {
  const $=id=>document.getElementById(id), panel=$('chat-stage'), viewport=$('messages-viewport'),
    list=$('messages-list'), tools=$('conversation-tools'), picker=$('forward-dialog');
  const typing=$('wa-typing-opt'), reads=$('wa-read-opt'), online=$('wa-online-opt');
  function loadPreferences() {
    online.checked=localStorage.getItem('wa.foregroundOnline')!=='no';
    typing.checked=localStorage.getItem('wa.typing')==='yes';
    reads.checked=localStorage.getItem('wa.viewReads')!=='no';
  }
  loadPreferences();
  let token='',seq=0,chat='',ready=false, people=[],lastUse=Date.now(), readTimer, pauseTimer,lastType=0,typingChat='', presenceTimer, readBusy=false, revision=0;
  const recentReceipts=new Map();
  const activeChat=()=>token && !document.hidden && document.hasFocus() && panel.getClientRects().length ? state.activeChat?.chat_id||'' : '';
  const uncovered=()=>!tools.open && !state.inspectorOpen && !document.querySelector('dialog[open],.modal-overlay:not(.hidden)');
  let groupOnline=null,groupUntil=0,countCached=false,subState='',unknownAt=0;
  const hotPresence=new Map();
  const escAttr=s=>String(s??'').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  function rememberPresence(id){
    if(!id)return;
    const t=Date.now(), until=t+60000;
    const stable=people.filter(p=>p.baseUntil>t && ['available','unavailable'].includes(p.base)).map(p=>{
      const expiry=Math.min(p.baseUntil,until);return {...p,kind:p.base,cached:true,expires:expiry,baseUntil:expiry};
    });
    hotPresence.delete(id);
    if(stable.length || (Number.isInteger(groupOnline)&&groupUntil>t))hotPresence.set(id,{stable,count:groupOnline,countUntil:Math.min(groupUntil,until),until});
    if(hotPresence.size>12)hotPresence.delete(hotPresence.keys().next().value);
  }
  const post=(action,body,keepalive=false)=>fetch('/api/live/'+action,{method:'POST',headers:{'Content-Type':'application/json','X-WA-View':token},body:JSON.stringify(body),keepalive});
  function applyPresence(data){people=(data.people||[]).map(p=>({...p,expires:Date.now()+p.ttl,baseUntil:Date.now()+(p.baseTtl||0)}));groupOnline=data.groupOnline;groupUntil=Date.now()+Math.min(90000,data.groupTtl??90000);countCached=!!data.countCached;subState=data.subscription;paintPresence();}
  function clockLabel(seconds) {
    const d=new Date(seconds*1000), today=new Date(), yesterday=new Date(); yesterday.setDate(today.getDate()-1);
    const day=d.toDateString()===today.toDateString()?'today':d.toDateString()===yesterday.toDateString()?'yesterday':d.toLocaleDateString(undefined,{day:'numeric',month:'short',year:'numeric'});
    return 'last seen '+day+' at '+d.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit',hour12:true}).toLowerCase();
  }
  function formatReceiptStamp(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    const d=new Date(seconds*1000), today=new Date(), yesterday=new Date(); yesterday.setDate(today.getDate()-1);
    const t=d.toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit',hour12:true});
    if (d.toDateString()===today.toDateString()) return `Today, ${t}`;
    if (d.toDateString()===yesterday.toDateString()) return `Yesterday, ${t}`;
    const dt=d.toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:d.getFullYear()!==today.getFullYear()?'numeric':undefined});
    return `${dt}, ${t}`;
  }
  function paintPresence() {
    clearTimeout(presenceTimer);
    const time=Date.now(),alive=people.map(p=>p.expires>time?p:{...p,kind:p.base,expires:p.baseUntil}).filter(p=>p.expires>time); let text='';
    if (chat && chat===state.activeChat?.chat_id && state.status.state==='open') {
      const activity=p=>p.kind==='recording'?'recording audio…':p.kind==='composing'?'typing…':'';
      if (state.activeChat.is_group) text=alive.filter(activity).slice(-3).map(p=>`${p.name} ${activity(p)}`).join(' · ') || (Number.isInteger(groupOnline)&&groupUntil>time?`${countCached?'Last reported: ':''}${groupOnline} online`:'');
      else {const p=alive.at(-1);if(p)text=activity(p)||(p.kind==='available'?(p.cached?'Last reported online':'Online'):p.seen?clockLabel(p.seen):p.kind==='unavailable'?(p.cached?'Last reported offline':'Offline'):'');
        if(!text && !state.activeChat.display_name?.startsWith('You (Notes)') && time>=unknownAt)text=subState==='failed'?'Presence request failed':'Presence not reported';}
      const times=[unknownAt,groupUntil,...alive.map(p=>p.expires)].filter(t=>t>time);if(times.length)presenceTimer=setTimeout(paintPresence,Math.max(50,Math.min(...times)-time+5));
    }
    $('wa-presence').textContent=text; $('wa-presence').hidden=!text; $('active-chat-meta').hidden=!!text;
  }
  function pause(){clearTimeout(pauseTimer); const old=typingChat; typingChat='';lastType=0;if(old && token) post('typing',{chat_id:old,on:false},true).catch(()=>{});}
  function refresh(force=false, hide=false) {
    if(state.status.state!=='open')hotPresence.clear();
    const next=hide?'':activeChat(); const changed=chat!==next;
    if (!changed && (!next||!force)) return;
    if (changed) {
      pause();if(state.status.state==='open')rememberPresence(chat);else hotPresence.clear();
      chat=next;ready=false;const saved=hotPresence.get(next),valid=saved && saved.until>Date.now();
      people=valid?saved.stable:[];groupOnline=valid?saved.count:null;groupUntil=valid?saved.countUntil:0;countCached=!!valid;
      subState='';unknownAt=Date.now()+8500;recentReceipts.clear();revision++;paintPresence();
    }
    clearTimeout(readTimer);readTimer=null;
    if (!token) return;
    const version=++seq, presenceRevision=revision;
    const ids=changed && list.dataset.chat===chat ? state.messages.filter(m=>m.from_me).map(m=>m.msg_id).slice(-400) : [];
    post('view',{seq:version,chat_id:chat,online:online.checked,typing:typing.checked,read:reads.checked,ids},!next).then(async r=>{
      if(version!==seq||!next) return;
      if(!r.ok){ready=false;return;}
      const data=await r.json(); if(version!==seq || chat!==activeChat())return;
      if(data.chat_id && data.chat_id!==chat){onCanonical(chat,data.chat_id);return;}
      ready=true; if(presenceRevision===revision)applyPresence(data);
      for(const x of data.receipts||[]) receipt(x.id,x.phase,{delivered_at:x.delivered_at,read_at:x.read_at,played_at:x.played_at});
      scheduleReads();
    }).catch(()=>{if(version===seq)ready=false;});
  }
  const protect = n=>Number.isInteger(n)&&n>=0&&n<=5;
  const pickEarlier = (a,b)=>a==null?b??null:b==null?a:Math.min(a,b);
  function tickTitle(n, group, voice, times={}) {
    const labels=['Failed','Sending','Sent','Delivered','Read','Played'];
    if (!protect(n)) return 'No receipt recorded';
    const lines=[];
    if (voice && times.played_at) lines.push(`Played: ${formatReceiptStamp(times.played_at)}`);
    if (times.read_at) lines.push(`Read: ${formatReceiptStamp(times.read_at)}`);
    if (times.delivered_at) lines.push(`Delivered: ${formatReceiptStamp(times.delivered_at)}`);
    if (!lines.length) lines.push(labels[n]);
    if (group && n>=3) lines.push('At least one participant');
    return lines.join(' · ');
  }
  function tick(n, group, voice, meta=null) {
    if(n===5 && !voice)n=4;
    const title=tickTitle(n,group,voice,meta||{});
    const paths=n===0?'M8 3v6m0 3v1':n===1?'M8 4v4l3 2':n>=2?'M1 8l3 3 8-8'+(n>=3?' M8 10l1 1 7-8':''):'';
    const inner=paths?`<svg viewBox="0 0 18 16" width="18" height="16" aria-hidden="true">${n===1?'<circle cx="8" cy="8" r="6"/>':''}<path d="${paths}"/></svg>${n===5?' ▸':''}${group && n>=3?'<small>1+</small>':''}`:'–';
    if (meta?.id) {
      return `<button type="button" class="wa-tick wa-tick-btn ${n>=4?'seen':''}" data-msg-info="${escAttr(meta.id)}" title="${escAttr(title)}" aria-label="${escAttr(title)}">${inner}</button>`;
    }
    return `<span class="wa-tick ${n>=4?'seen':''}" role="img" title="${escAttr(title)}" aria-label="${escAttr(title)}">${inner}</span>`;
  }
  function receipt(id,n,times=null){
    if(!protect(n))return;
    const prev=recentReceipts.get(id);
    const nextPhase=prev && ((prev.phase>=3&&n<prev.phase)||(prev.phase===0&&n<3)) ? prev.phase : n;
    const merged={
      phase:nextPhase,
      delivered_at:pickEarlier(prev?.delivered_at, times?.delivered_at),
      read_at:pickEarlier(prev?.read_at, times?.read_at),
      played_at:pickEarlier(prev?.played_at, times?.played_at)
    };
    recentReceipts.set(id,merged);
    if(recentReceipts.size>400)recentReceipts.delete(recentReceipts.keys().next().value);
    const m=state.messages.find(m=>m.msg_id===id&&m.from_me); if(!m)return;
    const cur=m.wa_status;
    if(cur==null || !((cur>=3 && merged.phase<cur)||(cur===0 && merged.phase<3))) m.wa_status=merged.phase;
    m.wa_delivered_at=pickEarlier(m.wa_delivered_at, merged.delivered_at);
    m.wa_read_at=pickEarlier(m.wa_read_at, merged.read_at);
    m.wa_played_at=pickEarlier(m.wa_played_at, merged.played_at);
    const old=document.getElementById(`msg-${id}`)?.querySelector('.wa-tick');
    if(old) old.outerHTML=tick(m.wa_status,state.activeChat?.is_group,m.media_category==='Voice Notes',{id:m.msg_id,delivered_at:m.wa_delivered_at,read_at:m.wa_read_at,played_at:m.wa_played_at});
    onReceiptUpdate(m);
  }
  let badgeBusy=false;
  function scheduleReads() {if(!readTimer && ready && chat && activeChat()===chat)readTimer=setTimeout(()=>{readTimer=null;markVisible();},350);}
  function visibleIds(wire){const bounds=viewport.getBoundingClientRect(),ids=[];
    for(const row of list.querySelectorAll(wire?'[data-wa-unread]':'[data-ui-unread]')){
      const r=row.getBoundingClientRect(); if(r.height>0 && Math.min(bounds.bottom,r.bottom)-Math.max(bounds.top,r.top)>=Math.min(r.height,30))ids.push(wire?row.dataset.waUnread:row.dataset.uiUnread);
      if(ids.length===40)break;
    }
    return ids;
  }
  function markVisible(){
    if(!ready||!chat||chat!==activeChat()||list.dataset.chat!==chat||!uncovered()||Date.now()-lastUse>=120000)return;
    const {incarnation,unread_count}=state.activeChat, ctx={chat_id:chat,incarnation,seq};
    const tail=state.messages.at(-1),latest=state.latestTimeline===chat && !state.viewingHistoricalSlice && !state.hasNewer && !state.selectedMonth && !state.inChatQuery.trim() && state.chatCategory==='All' && viewport.clientHeight>0 && viewport.scrollHeight-viewport.clientHeight-viewport.scrollTop<=80;
    // The archive badge and WhatsApp receipts have separate requests and in-flight guards.
    async function mark(action,ids){const wire=action==='read';if(wire)readBusy=true;else badgeBusy=true;
      try{const r=await post(action,{...ctx,...(action==='seen-latest'?{last_id:tail.msg_id}:{ids})});
        if(!r.ok||ctx.chat_id!==chat||incarnation!==state.activeChat?.incarnation)return;
        const applied=new Set(ids);for(const m of state.messages)if(applied.has(m.msg_id)){m.ui_unread=false;if(wire)m.wa_unread=false;const el=document.getElementById(`msg-${m.msg_id}`);if(el){delete el.dataset.uiUnread;if(wire)delete el.dataset.waUnread;}}
        if(ids.length===40 || (action==='seen-latest' && state.messages.at(-1)?.msg_id!==tail.msg_id))scheduleReads();
      }catch{}finally{if(wire)readBusy=false;else badgeBusy=false;if(ctx.chat_id!==chat || (tail&&tail.msg_id!==state.messages.at(-1)?.msg_id))scheduleReads();}
    }
    if(!badgeBusy){if(latest && tail){const ids=state.messages.filter(m=>m.ui_unread).map(m=>m.msg_id);if(unread_count||ids.length)mark('seen-latest',ids);}else{const ids=visibleIds(false);if(ids.length)mark('seen',ids);}}
    if(!readBusy && reads.checked && state.status.state==='open'){const ids=visibleIds(true);if(ids.length)mark('read',ids);}
  }
  function receive(p){
    if(p.type==='wa_session'){token=p.token;chat='';ready=false;refresh();refreshAudience();return true;}
    if(p.type==='wa_receipt'){if(p.chat_id===state.activeChat?.chat_id)receipt(p.id,p.phase,{delivered_at:p.delivered_at,read_at:p.read_at,played_at:p.played_at});return true;}
    if(p.type==='wa_presence'){if(p.chat_id===chat && chat===activeChat()){revision++;applyPresence(p);}return true;}
    return false;
  }
  function input(){
    lastUse=Date.now();refresh();
    if (!typing.checked||state.status.state!=='open'||!ready||!chat||!uncovered()||activeChat()!==chat||!$('composer-input').value.trim()){pause();return;}
    if (!typingChat||Date.now()-lastType>=4000) {typingChat=chat;lastType=Date.now();post('typing',{chat_id:chat,on:true}).catch(()=>{});}
    clearTimeout(pauseTimer);pauseTimer=setTimeout(pause,3200);
  }
  const preferences = new Map([[online,'wa.foregroundOnline'],[typing,'wa.typing'],[reads,'wa.viewReads']]);
  function syncPreferences() {
    loadPreferences();
    if (!typing.checked) pause();
    refresh(true);
  }
  for (const [control,key] of preferences) control.onchange=()=>{
    localStorage.setItem(key,control.checked?'yes':'no');
    syncPreferences();
  };
  window.addEventListener('storage',e=>{
    if (!e.key || [...preferences.values()].includes(e.key)) syncPreferences();
  });
  const audience=v=>({all:'Everyone',contacts:'My contacts',contact_blacklist:'My contacts except…',none:'Nobody',match_last_seen:'Same as last seen'})[v]||'Not reported';
  tools.addEventListener('toggle',()=>{if(!tools.open)scheduleReads();});
  const privacy=$('device-privacy');
  let audienceVersion=0;
  async function refreshAudience() {
    const version=++audienceVersion, label=$('wa-audience');
    if (!privacy.open) return;
    label.textContent='Looking up WhatsApp audience…';
    try {
      if (!token) throw Error();
      const r=await post('privacy',{});
      if (!r.ok) throw Error();
      const p=await r.json();
      if(version===audienceVersion) label.textContent=`WhatsApp audience — online: ${audience(p.online)}; last seen: ${audience(p.last)}.`;
    } catch {
      if(version===audienceVersion) label.textContent='WhatsApp audience unavailable. Reopen this section to retry.';
    }
  }
  privacy.addEventListener('toggle',refreshAudience);
  viewport.addEventListener('scroll',scheduleReads,{passive:true});
  $('composer-input').addEventListener('input',input); $('composer-input').addEventListener('blur',pause);
  $('btn-composer-send').addEventListener('click',pause); $('composer-input').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey)pause();});
  for(const name of ['pointerdown','keydown','wheel','touchmove']) document.addEventListener(name,()=>{
    if (actions.opened()) return;
    lastUse=Date.now();refresh();
  },{passive:true});
  window.addEventListener('blur',()=>refresh(false,true)); window.addEventListener('pagehide',()=>refresh(false,true));
  window.addEventListener('focus',()=>{lastUse=Date.now();refresh();});document.addEventListener('visibilitychange',()=>refresh());
  const changes=new MutationObserver(()=>{refresh();scheduleReads();});
  for(const el of [panel,$('app'),...document.querySelectorAll('.modal-overlay,dialog:not(.private-overlay),#inspector-drawer,#conversation-tools')]) changes.observe(el,{attributes:true,attributeFilter:['class','data-mobile-pane','open']});
  setInterval(()=>refresh(true),18000);
  document.addEventListener('click',e=>{if(!tools.contains(e.target)||e.target.closest('.menu-action'))tools.open=false;});

  // Fit the application to the actual visible rectangle when the soft keyboard
  // resizes/pans it. Never subtract keyboard height a second time or defeat pinch zoom.
  const vv=window.visualViewport;
  function fit(){const root=document.documentElement;
    const fitPhone=vv && isMobile() && Math.abs(vv.scale-1)<=.02;
    root.classList.toggle('short-view',!!fitPhone && vv.height<540);
    root.classList.toggle('tight-view',!!fitPhone && vv.height<270);
    if(!fitPhone){root.style.removeProperty('--wa-height');root.style.removeProperty('--wa-top');return;}
    root.style.setProperty('--wa-height',`${Math.round(vv.height)}px`);root.style.setProperty('--wa-top',`${Math.round(vv.offsetTop)}px`);
  }
  vv?.addEventListener('resize',fit); vv?.addEventListener('scroll',fit);window.addEventListener('resize',fit);fit();

  let source, busy=false, queryTimer, queryVersion=0, selectionChat='', watchTimer, ticket='';
  const selected=new Map();
  const forwardable=m=>m && (m.media_category ? m.media_status==='saved' && m.media_rel_path : m.text_content);
  const savable=m=>m && !m.revoked_at && m.msg_type!=='placeholderMessage' && (m.text_content || m.media_category);
  function selectionItem(m) {
    const label=(m.document_name||m.text_content||m.file_name||m.media_category||'Message').slice(0,180);
    return {label,forward:!!forwardable(m),save:!!savable(m),timestamp:m.timestamp,row:m._rowid,
      msg_id:m.msg_id,from_me:m.from_me,revoked_at:m.revoked_at,
      hasMedia:!!(m.media_category && m.media_status==='saved' && m.media_rel_path),relPath:m.media_rel_path||''};
  }
  function saveMessages(message) {
    const chat=state.activeChat;
    if (!chat || (message ? message.chat_id : selectionChat)!==chat.chat_id) return;
    const rows=message ? [[message.msg_id,selectionItem(message)]] : [...selected]
      .sort((a,b)=>a[1].timestamp-b[1].timestamp || a[1].row-b[1].row);
    if (!rows.length || rows.some(([,item])=>!item.save)) return;
    actions.pick({operation:'save',source:{chat_id:chat.chat_id,incarnation:chat.incarnation},
      group:!!chat.is_group,items:rows.map(([id])=>({id})),labels:rows.map(([,item])=>item.label),
      done:()=>{if (!message && selectionChat===chat.chat_id) clearSelection();}});
  }
  function selectedMediaItems() {
    const out=[];
    for(const [id,item] of selected)if(item.hasMedia)out.push({id,relPath:item.relPath});
    return out;
  }
  function syncSelection(){
    if(selectionChat && selectionChat!==state.activeChat?.chat_id){selected.clear();selectionChat='';}
    const on=!!selectionChat;
    $('forward-selection').hidden=!on;list.classList.toggle('selecting',on);
    $('selection-count').textContent=selected.size?`${selected.size} selected`:'Select messages';
    for (const m of state.messages) if (selected.has(m.msg_id)) selected.set(m.msg_id,selectionItem(m));
    $('forward-selected').disabled=!selected.size||busy||[...selected.values()].some(m=>!m.forward);
    $('save-selected').disabled=!selected.size||busy||[...selected.values()].some(m=>!m.save);
    $('delete-selected').disabled=!selected.size||busy;
    const dlBtn=$('download-selected');
    if(dlBtn){
      const mediaItems=selectedMediaItems();
      dlBtn.hidden=!mediaItems.length;
      dlBtn.disabled=!mediaItems.length||busy;
      dlBtn.textContent=mediaItems.length===1?'Download file ↓':`Download ${mediaItems.length} files (.zip)`;
    }
    for(const box of list.querySelectorAll('[data-pick-id]')){const yes=selected.has(box.dataset.pickId);box.checked=yes;box.closest('.msg-row').classList.toggle('picked',on&&yes);}
  }
  function clearSelection(){selected.clear();selectionChat='';syncSelection();}
  function pick(id){const m=state.messages.find(x=>x.msg_id===id && x.chat_id===selectionChat);
    if(!m||busy)return;
    if(selected.has(id))selected.delete(id);
    else if(selected.size<50)selected.set(id,selectionItem(m));
    else toast('Select up to 50 items per action.');
    syncSelection();}
  function beginSelection(id){
    if(busy){actions.mark();picker.showModal();return;}
    selectionChat=state.activeChat?.chat_id||'';
    tools.open=false;
    if(id&&!selected.has(id))pick(id);else syncSelection();
    (list.querySelector('.picked .forward-check') || $('clear-selection')).focus({preventScroll:true});
  }
  $('select-messages').onclick=()=>beginSelection();$('clear-selection').onclick=clearSelection;
  $('save-selected').onclick=()=>saveMessages();
  $('delete-selected').onclick=()=>{
    if(!busy&&selected.size&&selectionChat===state.activeChat?.chat_id)onDelete([...selected.values()]);
  };
  function removed(id,ids){
    if(source?.chat===id&&!busy&&source.ids.some(mid=>ids.has(mid))){picker.close();source=null;queryVersion++;}
    if(selectionChat!==id)return;
    for(const mid of ids)selected.delete(mid);
    if(!selected.size)clearSelection();else syncSelection();
  }
  $('forward-selected').onclick=()=>{if(selected.size)openPicker(selectionChat,[...selected.keys()]);};
  if($('download-selected'))$('download-selected').onclick=()=>{
    const mediaItems=selectedMediaItems();
    if(!mediaItems.length||!selectionChat)return;
    const a=document.createElement('a');
    if(mediaItems.length===1){
      a.href=`/api/media?path=${encodeURIComponent(mediaItems[0].relPath)}&download=1`;
    }else{
      const params=new URLSearchParams({chat_id:selectionChat,categories:'All',msg_ids:mediaItems.map(x=>x.id).join(',')});
      a.href=`/api/bulk-media-zip?${params.toString()}`;
    }
    a.download='';
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast(mediaItems.length===1?'Downloading file…':`Downloading ${mediaItems.length} files as ZIP…`);
  };
  list.addEventListener('click',e=>{
    if(!selectionChat)return;const row=e.target.closest('.msg-row');if(!row)return;
    const box=row.querySelector('[data-pick-id]');if(e.target!==box)e.preventDefault();e.stopPropagation();if(box)pick(box.dataset.pickId);
  },true);
  function choices(){const sel=$('forward-to'), query=$('forward-filter').value.trim(),version=++queryVersion;sel.replaceChildren();
    $('forward-submit').disabled=true;$('forward-note').textContent='Finding recipients…';clearTimeout(queryTimer);
    if(!source)return;
    queryTimer=setTimeout(async()=>{if(!source||version!==queryVersion)return;try{
      const srcChat=source.chat;
      const params=new URLSearchParams(source.space_id ? {q:query,scope:'chats'} : {q:query,source:srcChat});
      const r=await fetch('/api/forward-targets?'+params);if(!r.ok)throw Error();const rows=await r.json();if(!source||version!==queryVersion)return;
      for(const c of rows){
        const same=c.id===srcChat?' (Current chat)':'';
        const text=c.newNumber?`Verify & forward to ${c.phone}`:`${c.is_group?'Group: ':''}${c.name}${c.phone?' · '+c.phone:''}${same}`;
        const option=new Option(text,c.id);
        if(source.space_id)option.dataset.incarnation=c.incarnation;
        sel.add(option);
      }
      sel.selectedIndex=-1;
      $('forward-note').textContent=source.space_id ? (sel.length?'Choose a WhatsApp chat or group.':'No matching chat or group.') :
        rows[0]?.newNumber?'Choose the number above. WhatsApp will verify it before forwarding.':
        /^[+\d(]/.test(query)&&!rows.some(c=>c.phone?.replace(/\D/g,'')===query.replace(/\D/g,''))?
        'For a new number, enter 10 Indian mobile digits or start with + and the country code.':
        sel.length?'Choose a chat or search your contacts.':'No matching recipient.';
    }catch{if(version===queryVersion)$('forward-note').textContent='Could not load recipients. Try searching again.';}},query?150:0);
  }
  function openPicker(chatId,ids,space){if(busy){if(!picker.open){actions.mark();picker.showModal();}return;}
    source=space||{chat:chatId,ids}; const n=ids.length;
    $('forward-heading').textContent=space?'Forward to WhatsApp':n===1?'Forward message':`Forward ${n} items`;
    $('forward-preview').textContent=space ? space.preview : n===1 ? selected.get(ids[0])?.label||(()=>{const m=state.messages.find(x=>x.msg_id===ids[0]);return (m?.file_name||m?.text_content||'Message').slice(0,180);})() : `${n} messages and attachments will be sent in their original order.`;
    $('forward-preview').scrollTop=0;
    $('forward-privacy').hidden=!space;
    $('forward-more').hidden=!!space&&!space.more;
    $('forward-more').textContent=space?'Select more entries':'Select more messages';
    picker.querySelector('[for="forward-filter"]').textContent=space?'Find a chat or group':'Find a chat or enter a new number';
    $('forward-filter').placeholder=space?'Name or phone number':'Name, 10-digit mobile or +country code';
    $('forward-submit').textContent=n===1?'Forward':`Forward ${n} items`;
    $('forward-filter').value='';$('forward-more').disabled=false;choices();actions.mark();picker.showModal();
    (space&&isMobile()?$('forward-close'):$('forward-filter')).focus();
    if(!space)refresh();}
  function forwardSpace(space){openPicker(null,space.ids,space);}
  function forward(id){const m=state.messages.find(x=>x.msg_id===id);if(forwardable(m)&&state.activeChat?.chat_id===m.chat_id)openPicker(m.chat_id,[id]);}
  $('forward-more').onclick=()=>{if(!source||busy)return;picker.close();if(source.space_id)return source.more?.();beginSelection();for(const id of source.ids)if(!selected.has(id))pick(id);};
  $('forward-filter').oninput=choices;$('forward-to').onchange=()=>{const sel=$('forward-to');$('forward-submit').disabled=!sel.value;$('forward-note').textContent=sel.value?'Recipient: '+sel.selectedOptions[0].textContent:'Choose a conversation.';};
  $('forward-close').onclick=()=>picker.close();
  picker.addEventListener('close',()=>{
    if(!picker.open&&!busy){
      queryVersion++;source=null;
      $('forward-preview').textContent='';
    }
  });
  function lockPicker(locked){busy=locked;for(const el of picker.querySelectorAll('input,select,#forward-submit,#forward-more'))el.disabled=locked;syncSelection();}
  function finishJob(j){
    clearTimeout(watchTimer);watchTimer=null;
    if(source?.chat===selectionChat)for(const id of j.sent||[])selected.delete(id);
    if(source?.space_id)source.sent(j.sent||[]);
    ticket='';sessionStorage.removeItem('wa.forwardTicket');lockPicker(false);
    if(j.recipientError && source && j.done===0){
      $('forward-note').textContent=j.error;
      if(!picker.open){actions.mark();picker.showModal();}
      $('forward-filter').focus();
      $('forward-filter').select();
      return;
    }
    if(j.state==='complete'){if(!source?.space_id&&!selected.size)clearSelection();picker.close();toast(`Forwarded ${j.done} of ${j.total}.`);}
    else{const msg=`${j.done} of ${j.total} forwarded. ${j.error||'Job status unavailable.'} Check the destination before sending again.`;
      $('forward-note').textContent=msg; if(!picker.open)toast(msg);}
    source=null;$('forward-submit').disabled=true;$('forward-more').disabled=true;
  }
  async function watch(){const key=ticket;if(!key)return;
    try{const r=await fetch('/api/forward-batch/'+key,{cache:'no-store'});if(key!==ticket)return;
      if(r.status===404){finishJob({state:'unknown',done:'?',total:source?.ids.length||'?',error:'No batch record on this server.'});return;}
      if(!r.ok)throw Error();const j=await r.json();if(j.state!=='sending'){finishJob(j);return;}
      $('forward-note').textContent=`Forwarded ${j.done} of ${j.total}…`;
    }catch{$('forward-note').textContent='Reconnecting to check progress. Messages will not be resent.';}
    watchTimer=setTimeout(watch,1200);
  }
  $('forward-form').onsubmit=async e=>{e.preventDefault();const destination=$('forward-to').value;if(!source||!destination||busy)return;
    lockPicker(true);ticket=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');sessionStorage.setItem('wa.forwardTicket',ticket);
    $('forward-note').textContent=destination.startsWith('+')?'Verifying number on WhatsApp…':`Forwarding ${source.ids.length}…`;
    const space=!!source.space_id;
    const body=space?{space_id:source.space_id,ids:source.ids,revisions:source.revisions,destination,
      incarnation:$('forward-to').selectedOptions[0].dataset.incarnation,key:ticket}:{source:source.chat,ids:source.ids,destination,key:ticket};
    try{const r=await fetch(space?'/api/forward-space':'/api/forward-batch',{method:'POST',headers:{'Content-Type':'application/json','X-Archive-Action':space?'forward-space':'forward'},body:JSON.stringify(body)});
      if(!r.ok && (r.status<500 || r.status===503)){const data=await r.json();ticket='';sessionStorage.removeItem('wa.forwardTicket');lockPicker(false);$('forward-note').textContent=data.error||'Selection was not accepted.';return;}
    }catch{/* Delivery may have started: query by ticket rather than repeating POST. */}
    await watch();};
  ticket=sessionStorage.getItem('wa.forwardTicket')||'';if(ticket){lockPicker(true);watch();}
  function reconcileRow(m){if(chat===m.chat_id && m.from_me && recentReceipts.has(m.msg_id)){
    const rec=recentReceipts.get(m.msg_id),n=rec.phase,old=m.wa_status;
    if(old==null || (n===0 ? old<3 : old===0 ? n>=3 : n>old))m.wa_status=n;
    m.wa_delivered_at=pickEarlier(m.wa_delivered_at,rec.delivered_at);
    m.wa_read_at=pickEarlier(m.wa_read_at,rec.read_at);
    m.wa_played_at=pickEarlier(m.wa_played_at,rec.played_at);
  }}
  function remap(old,id){if(selectionChat===old)selectionChat=id;if(source?.chat===old)source.chat=id;if(typingChat===old)typingChat=id;if(chat===old)chat=id;hotPresence.delete(old);refresh(true);}
  function forget(id){hotPresence.delete(id);if(source?.chat===id||$('forward-to').value===id){picker.close();source=null;queryVersion++;}if(selectionChat===id)clearSelection();if(chat===id){refresh(false,true);hotPresence.delete(id);}}
  return {tick,receive,forward,forwardSpace,forwardable,savable,saveMessages,beginSelection,syncSelection,clearSelection,removed,refresh,paintPresence,scheduleReads,reconcileRow,remap,forget,disconnect(){seq++;token='';chat='';ready=false;people=[];hotPresence.clear();paintPresence();}};
};
