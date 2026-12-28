// One query, cursor and selection for the desktop stage and mobile list.
// Result actions deliberately have no access to the WhatsApp sender.
window.archiveSearch=function({state,isMobile,active,sidebar,visibility,closeVault,actions,spaces,open,
  displayRows,renderAttachmentHtml,mediaUrl,formatRichText,highlightMatches,escapeHtml,stamp,tick,
  changeLabel,watchPreviews,toast,copy,pin,computePresetDates}) {
  const $=id=>document.getElementById(id);
  const input=$('global-search-input'),source=$('search-chat-scope'),lookup=$('scope-lookup');
  const list=$('search-results-list'),mobile=$('chat-list'),categories=$('search-category-strip');
  const selected=new Set();
  let results=new Map(),seq=0,optionSeq=0,controller,debounce,lookupTimer,refreshTimer,dirty=false;
  const scopeLabels={all:'All sources',chats:'All chats',groups:'All groups',spaces:'All spaces'};
  const viewport=()=>isMobile()?mobile:list;
  const inSpace=()=>state.scope==='spaces' || !!state.searchSpaceId;
  const space=r=>r.result_type==='space';
  const pinned=r=>space(r)?r.pinned:r.message_pinned;
  const pickable=r=>space(r) || !r.revoked_at && r.msg_type!=='placeholderMessage' && (r.text_content || r.media_category);
  const fileUrl=r=>space(r)?r.source?.file?.url:r.media_rel_path && r.media_status==='saved' && mediaUrl(r)+'&download=1';
  const text=r=>space(r)?[r.source?.text,r.text,...(r.items||[]).map(i=>(i.checked?'[x] ':'[ ] ')+i.text)]
    .filter(Boolean).join('\n'):r.text_content;
  const label=r=>r.source?.file?.name || r.document_name || text(r) || r.file_name || 'Message';

  async function options() {
    const id=++optionSeq;
    try {
      const res=await fetch('/api/search-options?'+new URLSearchParams({q:lookup.value,scope:state.scope}));
      const rows=await res.json();
      if (id!==optionSeq || !res.ok) return;
      const keep=source.value, old=source.selectedOptions[0];
      const opts=rows.map(r=>{
        const type=r.space_id?'Space':r.is_group?'Group':'Chat';
        const name=(state.scope==='all'?type+' · ':'')+r.display_name+(r.archived?' (archived)':'');
        const opt=new Option(name,r.space_id?'space/'+r.space_id:r.chat_id);
        if (r.space_id) opt.dataset.space=r.space_id;
        return opt;
      });
      if (keep && old && !opts.some(o=>o.value===keep)) opts.push(old);
      source.replaceChildren(new Option(scopeLabels[state.scope],''),...opts);
      source.value=keep;
    } catch {if (id===optionSeq) toast('Could not load search sources.');}
  }
  function controls() {
    const filtered=state.searchChatId || state.searchSpaceId || state.searchDirection!=='all' ||
      state.searchFromDate || state.searchToDate || state.searchCategory!=='All' || state.scope!=='all';
    $('search-filter-dot').classList.toggle('hidden',!filtered);
    $('btn-toggle-search-filters').classList.toggle('active',!!(state.advSearchOpen || filtered));
    $('btn-toggle-search-filters').setAttribute('aria-expanded',String(state.advSearchOpen));
    $('all-pins').setAttribute('aria-pressed',String(state.pins));
    $('search-scopes').hidden=!(active() || state.advSearchOpen);
    for (const el of $('search-scopes').children) el.setAttribute('aria-pressed',String(el.dataset.scope===state.scope));
    $('search-sender').hidden=inSpace();
    $('search-source-label').textContent=({all:'Source',chats:'Chat',groups:'Group',spaces:'Space'})[state.scope];
    if (inSpace()) state.searchDirection=$('search-direction').value='all';
    const lists=state.scope==='all' && !state.searchChatId && state.searchDirection==='all' || inSpace();
    if (!lists && state.searchCategory==='Checklists') state.searchCategory='All';
    for (const chip of categories.children) {
      chip.hidden=chip.dataset.searchCat==='Checklists' && !lists;
      chip.classList.toggle('active',chip.dataset.searchCat===state.searchCategory);
    }
    $('btn-clear-global-search').classList.toggle('hidden',!input.value);
    $('search-kbd-hint').classList.toggle('hidden',!!input.value);
  }
  function clearSource() {
    ++optionSeq;
    state.searchChatId=state.searchSpaceId=lookup.value='';
    source.replaceChildren(new Option(scopeLabels[state.scope],''));
    if (state.advSearchOpen) options();
  }
  function reset(reload=true) {
    state.globalQuery=input.value='';
    state.searchCategory='All';
    state.scope='all';
    state.pins=false;
    state.searchDirection=$('search-direction').value='all';
    state.searchFromDate=$('search-from-date').value='';
    state.searchToDate=$('search-to-date').value='';
    state.searchSort=$('search-sort').value='newest';
    clearSource();
    presets();
    trigger(false,false,reload);
  }
  const showing=()=>state.primaryMode==='chats' && !state.inspectingResult && !document.hidden;
  function changed(delay=150) {
    if (!active()) return;
    dirty=true;
    if (!showing() || state.searchLoading || refreshTimer) return;
    refreshTimer=setTimeout(()=>{
      refreshTimer=null;
      if (dirty && active() && showing() && !state.searchLoading) trigger(false,true);
    },delay);
  }
  function delta(items) {
    if (!active()) return;
    if (items.some(d=>d.reload || d.edited)) return changed();
    // An ordinary arrival cannot pin itself. An attachment on a current
    // result or live reference can finish downloading in the background.
    if (state.pins) {
      const visible=new Set([...results.values()].flatMap(r=>[r.msg_id,r.original?.msg_id,r.videoChild?.msg_id]));
      if (!items.some(d=>d.ids.some(id=>visible.has(id)))) return;
    } else if (!items.some(d=>d.ids.length)) return;
    changed(700);
  }
  document.addEventListener('visibilitychange',()=>{if (dirty) changed();});
  function trigger(append=false,refresh=false,reload=true) {
    const id=++seq;
    controller?.abort();
    clearTimeout(debounce);
    clearTimeout(refreshTimer);
    refreshTimer=null;
    dirty=false;
    if (!append && !refresh) {
      selected.clear();
      results.clear();
      state.searchResults=state.searchCursor=null;
      state.inspectingResult=false;
      state.resultScroll=0;
      $('search-selection').hidden=true;
      list.replaceChildren();
      if (reload) closeVault();
    }
    controls();
    if (!active()) {
      state.searchLoading=false;
      if (reload) {sidebar();visibility();}
      return;
    }
    controller=new AbortController();
    const {signal}=controller;
    state.searchLoading=true;
    if (append) {
      const more=viewport().querySelector('[data-search-more]');
      if (more) { more.disabled=true; more.textContent='Loading…'; }
    } else if (!refresh) {
      visibility();
      if (isMobile()) sidebar();
      else list.innerHTML='<p class="search-hint">Searching archive…</p>';
    }
    debounce=setTimeout(async()=>{
      const params=new URLSearchParams({scope:state.scope,q:state.globalQuery.trim(),category:state.searchCategory,
        direction:state.searchDirection,sort:state.searchSort});
      if (state.pins) params.set('pins','1');
      if (state.searchChatId) params.set('chat_id',state.searchChatId);
      if (state.searchSpaceId) params.set('space_id',state.searchSpaceId);
      if (state.searchFromDate) params.set('from_date',state.searchFromDate);
      if (state.searchToDate) params.set('to_date',state.searchToDate);
      const rows=append?[...state.searchResults]:[];
      let cursor=append && state.searchCursor;
      let repaint=true;
      try {
        // Keep loaded pages through a live pin change, edit or removal.
        const size=refresh?state.searchResults?.length || 0:0;
        do {
          if (cursor) params.set('cursor',cursor);
          const res=await fetch('/api/search?'+params,{signal});
          const page=await res.json();
          if (!res.ok || !Array.isArray(page)) throw Error(page.error || 'Search unavailable.');
          rows.push(...page);
          cursor=res.headers.get('X-Next-Cursor');
        } while (cursor && rows.length<size);
        if (id!==seq) return;
        // An unrelated live change must not stop playback or move focus.
        if (refresh && cursor===state.searchCursor && rows.length===state.searchResults?.length &&
            rows.every((r,i)=>JSON.stringify(r)===JSON.stringify(state.searchResults[i]))) repaint=false;
        state.searchResults=[...new Map(rows.map(r=>[r.result_key,r])).values()];
        state.searchCursor=cursor;
      } catch (err) {
        if (id!==seq) return;
        toast(err.message || 'Search unavailable.');
      }
      state.searchLoading=false;
      const y=refresh || append ? viewport().scrollTop : 0;
      if (repaint) render();
      viewport().scrollTop=y;
      if (dirty) changed();
    },refresh || append ? 0 : 160);
  }

  const action=(kind,label)=>`<button type="button" class="att-action-link" data-result="${kind}">${label}</button>`;
  function card(r) {
    const q=state.globalQuery.trim(),entry=space(r);
    const item=document.createElement('article');
    item.className='search-card';
    item.dataset.key=r.result_key;
    item.dataset.type=r.result_type;
    const source=entry?'Space · '+highlightMatches(r.space_name,q)+(r.space_archived?' (archived)':'')
      :(r.is_group?'Group':'Chat')+' · '+highlightMatches(r.chat_name,q);
    const sender=entry?'':highlightMatches(r.from_me?'Me':r.sender_name,q);
    const tools=[];
    if (text(r)) tools.push(action('copy','Copy text'));
    if (pickable(r)) tools.push(action('pick',entry?'Copy to Space':'Save to Space'));
    if (pinned(r)) tools.push(action('unpin','Unpin'));
    const file=r.source?.file;
    const message=value=>value?`<div class="msg-text">${formatRichText(value,q)}</div>`:'';
    const content=entry ? [
      r.source===null?'<span class="space-origin">Original unavailable</span>':'',
      r.source?.conversation?`<span class="space-origin">${r.kind==='reference'?'Reference':'Independent copy'} · ${escapeHtml(r.source.conversation)} · ${escapeHtml(r.source.sender)}</span>`:'',
      file?'<div class="result-file"></div>':'',message(r.source?.text),
      r.text && ['reference','snapshot'].includes(r.kind)?'<span class="space-annotation">Personal note</span>':'',
      message(r.text),
      ...(r.items||[]).map(i=>`<div class="result-item">${i.checked?'☑':'☐'} ${highlightMatches(i.text,q)}</div>`)
    ].join('') : changeLabel(r)+renderAttachmentHtml(r,q)+message(r.text_content);
    item.innerHTML=`<div class="search-card-head">
      <div class="result-source">
        ${state.pins && pickable(r)?'<input type="checkbox" data-result="select" aria-label="Select pin">':''}
        <button type="button" class="search-jump-btn" data-result="open" title="Open original">${source} ↗</button>
      </div>
      <div class="result-time">${pinned(r)?'<span class="search-pin">Pinned</span>':''}
        <span class="chat-item-time">${stamp(r.timestamp)}</span>${entry?'':tick(r)}
      </div></div>
      ${sender?'<div class="result-sender">'+sender+'</div>':''}${content}
      <div class="result-actions">${tools.join('')}</div>`;
    if (file) spaces.attachment(item.querySelector('.result-file'),r,file,q);
    return item;
  }
  function render() {
    const phone=isMobile(),root=viewport();
    const rows=displayRows(state.searchResults || []);
    results=new Map(rows.map(r=>[r.result_key,r]));
    for (const key of selected) if (!results.has(key) || !pickable(results.get(key))) selected.delete(key);
    const heading=state.pins?'All Pins':'Search results';
    const count=rows.length+(state.searchCursor?'+':'')+(rows.length===1?' match':' matches');
    const parts=[count];
    if (source.value) parts.push(source.selectedOptions[0].textContent);
    if (state.searchFromDate || state.searchToDate) parts.push((state.searchFromDate || 'Start')+' → '+(state.searchToDate || 'Today'));
    $('search-stage-title').textContent=heading;
    $('search-stage-subtitle').textContent=parts.join(' · ');
    const body=document.createElement('div');
    body.className='result-body';
    if (!rows.length) body.innerHTML='<p class="search-hint">'+(state.searchLoading?'Searching archive…':
      state.pins?'No pins match these filters.':'No matches found.')+'</p>';
    else {
      body.append(...rows.map(card));
      if (state.searchCursor) body.insertAdjacentHTML('beforeend','<button type="button" class="pagination-btn" data-search-more>Load more matches</button>');
    }
    if (phone) {
      const rail=document.createElement('div');
      rail.className='mobile-search-tools';
      rail.innerHTML='<div class="filter-strip">'+categories.innerHTML+'</div><div class="selection-bar" hidden></div>';
      body.insertAdjacentHTML('afterbegin','<div class="stage-subtitle">'+escapeHtml(heading+' · '+parts.join(' · '))+'</div>');
      root.replaceChildren(rail,body);
      rail.querySelector('.active')?.scrollIntoView({block:'nearest',inline:'nearest'});
    } else root.replaceChildren(body);
    syncSelection();
    watchPreviews(root);
  }
  const chosen=()=>[...selected].map(key=>results.get(key)).filter(Boolean);
  function syncSelection() {
    const bar=isMobile()?mobile.querySelector('.mobile-search-tools .selection-bar'):$('search-selection');
    if (!bar) return;
    const rows=chosen(),files=rows.filter(fileUrl);
    for (const box of viewport().querySelectorAll('[data-result="select"]')) {
      const item=box.closest('.search-card');
      box.checked=selected.has(item.dataset.key);
      item.classList.toggle('picked',box.checked);
    }
    bar.hidden=!rows.length;
    if (rows.length) bar.innerHTML=action('cancel','Cancel')+'<span>'+rows.length+' selected</span>'+
      (files.length?action('download',files.length>1?'Download ZIP':'Download'):'')+
      action('batch',rows.every(space)?'Copy to Space':'Save to Space');
  }
  function choose(rows,clear=false) {
    const parts=new Map();
    for (const r of [...rows].sort((a,b)=>a.timestamp-b.timestamp)) {
      const entry=space(r);
      const key=entry?'space/'+r.space_id:'chat/'+r.incarnation;
      if (!parts.has(key)) parts.set(key,{operation:entry?'copy':'save',group:!!r.is_group,
        source:entry?{space_id:r.space_id}:{chat_id:r.chat_id,incarnation:r.incarnation},items:[],labels:[]});
      const part=parts.get(key);
      part.items.push(entry?{id:r.id,version:r.version}:{id:r.msg_id});
      part.labels.push(label(r));
    }
    actions.pick({operation:rows.every(space)?'copy':'save',items:rows,parts:[...parts.values()],labels:rows.map(label),
      done:()=>{if (clear) {selected.clear();syncSelection();} changed();}});
  }
  function download() {
    const files=chosen().filter(fileUrl);
    if (!files.length) return;
    const keys=files.map(r=>space(r)?['space',r.id]:['message',r.incarnation,r._rowid,r.msg_id]);
    const link=document.createElement('a');
    link.href=files.length===1?fileUrl(files[0]):'/api/search/files.zip?'+new URLSearchParams({items:JSON.stringify(keys)});
    link.download='';
    link.click();
  }
  async function handle(event) {
    const button=event.target.closest('[data-result],[data-search-cat],[data-search-more]');
    if (!button) return;
    if (button.dataset.searchCat) {state.searchCategory=button.dataset.searchCat;trigger();return;}
    if (button.hasAttribute('data-search-more')) {if (!state.searchLoading) trigger(true);return;}
    const {result}=button.dataset;
    if (result==='cancel') {selected.clear();return syncSelection();}
    if (result==='batch') return choose(chosen(),true);
    if (result==='download') return download();
    const key=button.closest('.search-card')?.dataset.key,r=results.get(key);
    if (!r) return;
    if (result==='select') {
      if (!button.checked) selected.delete(key);
      else if (selected.size<50) selected.add(key);
      else toast('Select up to 50 items per action.');
      return syncSelection();
    }
    if (result==='open') {
      state.resultScroll=viewport().scrollTop;
      return open(r,()=>results.has(key));
    }
    if (result==='copy') return copy(text(r),'Copied text');
    if (result==='pick') return choose([r]);
    if (result==='unpin') {
      button.disabled=true;
      try {
        if (space(r)) await actions.post({action:'update-entry',entry_id:r.id,version:r.version,pinned:false});
        else await pin(r);
      } catch (err) {toast(err.message || 'Could not unpin.');}
      finally {button.disabled=false;changed();}
    }
  }
  for (const el of [mobile,$('search-stage')]) el.addEventListener('click',handle);
  function presets(which) {
    for (const b of document.querySelectorAll('[data-search-preset]')) b.classList.toggle('active',b===which);
  }
  $('all-pins').onclick=()=>{state.pins=!state.pins;trigger();};
  $('search-scopes').onclick=e=>{
    const scope=e.target.dataset.scope;
    if (!scope || state.scope===scope) return;
    state.scope=scope;
    clearSource();
    trigger();
  };
  input.oninput=()=>{state.globalQuery=input.value;trigger();};
  $('btn-clear-global-search').onclick=()=>{input.value='';input.oninput();input.focus();};
  $('btn-toggle-search-filters').onclick=()=>{
    state.advSearchOpen=!state.advSearchOpen;
    $('adv-search-panel').classList.toggle('hidden',!state.advSearchOpen);
    if (state.advSearchOpen) options();
    controls();
  };
  lookup.oninput=()=>{clearTimeout(lookupTimer);lookupTimer=setTimeout(options,160);};
  source.onchange=()=>{
    state.searchSpaceId=source.selectedOptions[0]?.dataset.space || '';
    state.searchChatId=state.searchSpaceId?'':source.value;
    trigger();
  };
  $('search-direction').onchange=e=>{state.searchDirection=e.target.value;trigger();};
  $('search-sort').onchange=e=>{state.searchSort=e.target.value;trigger();};
  $('search-from-date').onchange=e=>{state.searchFromDate=e.target.value;presets();trigger();};
  $('search-to-date').onchange=e=>{state.searchToDate=e.target.value;presets();trigger();};
  $('adv-search-panel').onclick=e=>{
    const b=e.target.closest('[data-search-preset]');
    if (!b) return;
    const {from,to}=computePresetDates(b.dataset.searchPreset);
    state.searchFromDate=$('search-from-date').value=from;
    state.searchToDate=$('search-to-date').value=to;
    presets(b);
    trigger();
  };
  $('btn-reset-search-filters').onclick=$('btn-close-search').onclick=()=>reset();
  function restore() {
    viewport().scrollTop=state.resultScroll || 0;
    if (dirty) changed();
  }
  return {controls,reset,render,changed,options,restore,delta};
};
