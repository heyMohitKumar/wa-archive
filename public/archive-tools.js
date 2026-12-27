window.archiveTools=function({state,toast,loadChats,loadDetails,renamedContact,reloadMessages,deleted}){
  const $=id=>document.getElementById(id),observed=new Set(),visible=new Set(),miss=new Map();
  const checked=new WeakMap(),pending=new WeakMap();
  let frame=0,batchBusy=false,liveBusy=false,idleTimer,idle=false;
  const probe=new IntersectionObserver(entries=>{
    for(const e of entries){
      if(e.isIntersecting&&observed.has(e.target))visible.add(e.target);
      else visible.delete(e.target);
    }
    schedule();
  });
  function schedule(){
    if(!frame&&!document.hidden)frame=requestAnimationFrame(pump);
  }
  function deferBackground(){
    clearTimeout(idleTimer);
    idle=false;
    if(!document.hidden)idleTimer=setTimeout(()=>{idle=true;schedule();},900);
  }
  function valid({host,id,g}){
    return observed.has(host)&&host.isConnected&&host.dataset.photo===id&&host.dataset.generation===g;
  }
  function attach(item,src){
    const {host,g}=item;
    if(!valid(item)||host.querySelector('img')||pending.get(host)===g)return;
    pending.set(host,g);
    const img=new Image();
    img.alt='';img.decoding='async';img.className='profile-thumb';
    img.onload=()=>{
      if(pending.get(host)===g)pending.delete(host);
      if(!valid(item)||host.querySelector('img'))return;
      host.append(img);host.classList.add('has-photo');
    };
    img.onerror=()=>{
      if(!valid(item))return;
      pending.delete(host);checked.set(host,g);schedule();
    };
    img.src=src;
  }
  function rememberMiss(id){
    miss.delete(id);miss.set(id,Date.now()+120000);
    if(miss.size>400)miss.delete(miss.keys().next().value);
  }
  async function cached(items){
    batchBusy=true;
    try{
      const r=await fetch('/api/profile-previews',{method:'POST',priority:'low',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({items:items.map(({id,g})=>({id,g}))})});
      if(!r.ok)return;
      const photos=await r.json();
      if(!Array.isArray(photos)||photos.length!==items.length)return;
      items.forEach((item,i)=>{
        if(!valid(item))return;
        if(photos[i]===false)rememberMiss(item.id);
        else if(photos[i])attach(item,photos[i]);
      });
    }catch{}finally{
      for(const item of items)if(valid(item))checked.set(item.host,item.g);
      batchBusy=false;schedule();
    }
  }
  // One ordinary lookup at a time. The server keeps its WhatsApp rate limit.
  function lookup(item){
    const {id,g}=item, img=new Image();
    liveBusy=true;img.fetchPriority='low';img.decoding='async';
    img.onload=()=>{
      liveBusy=false;
      for(const host of observed)attach({host,id,g},img.src);
      schedule();
    };
    img.onerror=()=>{
      liveBusy=false;
      if(valid(item))rememberMiss(id);
      schedule();
    };
    img.src='/api/profile-photo?'+new URLSearchParams({chat_id:id,g});
  }
  function pump(){
    frame=0;
    if(document.hidden)return;
    const network=navigator.connection;
    const warm=idle&&!network?.saveData&&!['slow-2g','2g'].includes(network?.effectiveType)&&
      [...visible].some(el=>el.closest('.chat-item'));
    const front=[],rest=[];
    for(const host of observed){
      if(!host.isConnected){unobserve(host);continue;}
      const {photo:id,generation:g}=host.dataset;
      if(!id||!g||host.querySelector('img')||pending.get(host)===g||miss.get(id)>Date.now())continue;
      const item={host,id,g};
      if(visible.has(host))front.push(item);
      else if(warm&&host.closest('.chat-item'))rest.push(item);
    }
    const fresh=x=>checked.get(x.host)!==x.g;
    if(!batchBusy){
      const first=front.filter(fresh);
      const batch=first.length?first:rest.filter(fresh);
      if(batch.length)cached(batch.slice(0,50));
    }
    if(!liveBusy&&state.status?.state==='open'){
      const next=front.find(x=>!fresh(x))||(!batchBusy&&rest.find(x=>!fresh(x)));
      if(next)lookup(next);
    }
  }
  function header(host){
    if(!host)return;
    const {photo:id,generation:g}=host.dataset;
    const source=[...observed].find(el=>el!==host&&el.dataset.photo===id&&el.dataset.generation===g&&el.querySelector('img'));
    observed.add(host);probe.observe(host);
    if(source)attach({host,id,g},source.querySelector('img').src);
    if(host.closest('.chat-item'))deferBackground();
    schedule();
  }
  function unobserve(el){
    if(!el)return;
    observed.delete(el);visible.delete(el);probe.unobserve(el);
  }
  function retry(){miss.clear();schedule();}
  $('chat-list').addEventListener('pointerdown',deferBackground,{passive:true});
  document.addEventListener('visibilitychange',()=>{deferBackground();schedule();});
  const dialog=$('archive-action-dialog'),form=$('archive-action-form'),value=$('archive-action-value');let target=null,busy=false;
  function open(action,id){if(busy)return;const chat=state.activeChat;if(!chat)return;
    const m=id?state.messages.find(m=>m.msg_id===id&&m.chat_id===chat.chat_id):null;
    if(id&&(!m||!m.from_me||m.revoked_at))return;
    target={action,id,chat_id:chat.chat_id,incarnation:chat.incarnation,confirmName:chat.display_name};const del=action==='revoke',rename=action==='rename';
    if(action==='erase'){
      $('archive-action-title').textContent=`Delete “${target.confirmName||chat.chat_id}” permanently?`;
      $('archive-action-title').style.overflowWrap='anywhere';
      $('archive-action-note').textContent='This removes the chat from your archive now. Media and transcripts on the server and Google Drive are permanently deleted after verification. Backups may still contain them.';
      $('archive-action-label').hidden=true;value.required=false;value.value='';
      $('archive-action-submit').textContent='Delete permanently';
      $('archive-action-submit').classList.add('destructive');
      dialog.showModal();$('archive-action-cancel').focus();return;
    }
    $('archive-action-title').textContent=del?'Delete for everyone?':rename?'Rename archived contact':'Edit message';
    $('archive-action-note').textContent=del?'WhatsApp will request removal from this chat. The archived copy and saved files are retained.':rename?'Updates this archive, its transcripts and Drive folder. Your phone’s address book is unchanged.':'This edit will be sent to WhatsApp.';
    $('archive-action-label').hidden=del;value.required=!del;value.maxLength=rename?45:16000;value.value=rename?chat.display_name:m?.text_content||'';
    $('archive-action-submit').textContent=del?'Delete for everyone':'Save';$('archive-action-submit').classList.toggle('destructive',del);dialog.showModal();if(!del){value.focus();value.select();}}
  async function post(url,action,body,signal){const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Archive-Action':action},body:JSON.stringify(body),signal});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||'Request failed. Reopen the chat and try again.');return d;}
  $('archive-action-cancel').onclick=()=>dialog.close();form.onsubmit=async e=>{e.preventDefault();if(busy||!target)return;const t=target;busy=true;$('archive-action-submit').disabled=true;
    try{if(t.action==='erase'){
        $('archive-action-submit').textContent='Removing…';
        const result=await post('/api/chat-lifecycle','lifecycle',{chat_id:t.chat_id,action:'delete',incarnation:t.incarnation,confirm:t.confirmName},AbortSignal.timeout(15000));
        if(!result.cleanup)throw Error('Removal not confirmed. Refresh the archive to check.');
        dialog.close();
        for(const row of result.removed||[t])deleted({...row,token:result.cleanup,stats:result.stats},true);
        toast('Removed from the archive. Track file cleanup in System & Backup.');
        return;
      }
      if(t.action==='rename'){
        const name=value.value.trim();
        $('archive-action-submit').textContent='Saving…';
        $('archive-action-note').textContent='Saving the name in your archive…';
        value.readOnly=true;
        const result=await post('/api/chat-preference','chat',{...t,name},AbortSignal.timeout(15000));
        if(!result.ok)throw Error('Save not confirmed. Check Chat Info and try again.');
        dialog.close();
        toast(result.pending?'Name saved. Syncing Drive in the background.':'Archive name updated');
        // The response also updates a tab whose event stream was interrupted.
        const c=state.activeChat;
        if(result.row && c?.chat_id===t.chat_id && c.incarnation===t.incarnation){
          if(c.display_name!==result.row.display_name)renamedContact(result.row);
          else loadDetails(c.chat_id);
        }else await loadChats();
        return;
      }
      await post('/api/message-action','message',{...t,text:t.action==='edit'?value.value:undefined});
      dialog.close();toast('WhatsApp request sent');await loadChats();if(state.activeChat?.chat_id===t.chat_id){loadDetails(t.chat_id);reloadMessages();}
    }catch(err){
      const message=err.name==='TimeoutError'?(t.action==='erase'?'Removal not confirmed. Refresh the archive to check.':'Save not confirmed. Check Chat Info before trying again.'):err.message;
      if(dialog.open)$('archive-action-note').textContent=message;
      else toast(message);
    }finally{
      busy=false;value.readOnly=false;
      if(t.action==='rename')$('archive-action-submit').textContent='Save';
      if(t.action==='erase')$('archive-action-submit').textContent='Delete permanently';
      $('archive-action-submit').disabled=false;
    }};
  async function pin(){const c=state.activeChat;if(!c)return;try{await post('/api/chat-preference','chat',{chat_id:c.chat_id,action:'pin',pinned:!c.pinned_at});await loadChats();if(state.activeChat?.chat_id===c.chat_id)loadDetails(c.chat_id);}catch(err){toast(err.message);}}
  async function botHistory(){const c=state.activeChat;if(!c)return;try{await post('/api/bot-history','bot-history',{chat_id:c.chat_id,incarnation:c.incarnation});toast('Requested recent messages. Replies will appear if your phone shares them.');}catch(e){toast(e.message);}}
  async function lifecycle(){const c=state.activeChat;if(!c)return;try{await post('/api/chat-lifecycle','lifecycle',{chat_id:c.chat_id,incarnation:c.incarnation,action:c.archived_at?'unarchive':'archive'});toast(c.archived_at?'Moved to inbox':'Archived quietly. Find this chat under Archived.');}catch(e){toast(e.message);}}
  return {header,unobserve,retry,forget:id=>{miss.delete(id);if(target?.chat_id===id){target=null;dialog.close();}},open,pin,lifecycle,botHistory,merge:(old,id)=>{if(target?.chat_id===old)target.chat_id=id;}};
};
