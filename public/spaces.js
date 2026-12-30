// Private views share the archive event stream but never enter the chat composer.
window.archiveSpaces = function({isMobile, actions, toast, copy, forward, openOriginal, photo, syncPhoto, highlightMatches, backToResults}) {
  const $ = id => document.getElementById(id);
  const app = $('app'), dialog = $('space-dialog'), list = $('space-list');
  const timeline = $('space-history'), input = $('space-input'), thread = $('space-thread');
  const query = $('space-query'), day = $('space-day');
  const listQuery = $('space-list-query'), listClear = $('space-list-clear');
  let listController, listTimer;
  const date = new Intl.DateTimeFormat('en-IN',{dateStyle:'medium',timeZone:'Asia/Kolkata'});
  const time = new Intl.DateTimeFormat('en-IN',{timeStyle:'short',timeZone:'Asia/Kolkata'});
  let active = false, selected = '', archived = false, space, count, reply;
  let category = 'all', cursor = {}, listPages = [], expanded = new Set();
  let matchId, matchBase=0, older=false, newer=false, fromSearch='', stepping=false;
  const positions = new Map();
  let lastView, restoreTop, rendered, focusItem;
  let request = 0, selection = 0, refreshTimer, controller, busy = false;
  let staged = [], uploading = false, origins = new Set();
  const {api,post,operation} = actions;
  const picked = new Map();
  let visibleEntries = new Map();
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  function button(text, action, cls='btn-ghost', label) {
    const node = el('button',cls,text);
    node.type = 'button';
    node.onclick = action;
    if (label) {
      node.title = label;
      node.setAttribute('aria-label',label);
    }
    return node;
  }
  function field(label,value,limit,tag='input') {
    const node = el(tag);
    node.setAttribute('aria-label',label);
    node.placeholder = label;
    node.value = value;
    node.maxLength = limit;
    node.autocomplete = 'off';
    return node;
  }
  function identity(s,subtitle) {
    const icon = el('span','space-avatar',s.icon || (s.id === 'inbox' ? '↓' : Array.from(s.name)[0]));
    icon.setAttribute('aria-hidden','true');
    const label = el('span','space-label');
    label.append(el('strong','',s.name),el('small','',subtitle));
    return [icon,label];
  }
  function pressed(node,yes) {
    node.classList.toggle('active',yes);
    node.setAttribute('aria-pressed',String(yes));
  }
  function error(message) {
    if (dialog.open) $('space-error').textContent = message;
    else toast(message);
  }
  async function save(body, success, failure) {
    if (busy) { failure?.(); error('Please wait for the previous save.'); return; }
    const view = selection, form = dialog.open && dialog.firstElementChild;
    busy = true;
    $('space-save').disabled = true;
    try {
      const result = await post(body);
      if (active && selection === view && (!form || form === dialog.firstElementChild)) {
        // An immediate reopen must see the server's normalized tag and new
        // version, even while the next history request is still in flight.
        if (result.space?.id === selected && result.space.version >= space?.version) space = result.space;
        success?.(result.id);
      }
    } catch (err) {
      failure?.();
      if (active && selection === view) error(err.status ? err.message : 'Save unconfirmed. Reconnect and check the space.');
    } finally {
      busy = false;
      $('space-save').disabled = false;
      refresh();
    }
  }
  function changed() {
    if (!active) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(()=>{ if (!busy || uploading) refresh(); },80);
  }
  function sourcesChanged(ids) {
    if (active && listQuery.value.trim()) scheduleList();
    if (selected && (query.value || category !== 'all' || ids.some(id=>origins.has(id)))) changed();
  }
  function remember(push=false) {
    const state = {waSpace:{id:selected,archived}};
    if (push && isMobile()) history.pushState(state,'');
    else history.replaceState(state,'');
  }
  function resetFilters() {
    matchId=null;
    matchBase=0;
    fromSearch='';
    query.value = day.value = '';
    category = 'all';
    cursor = {};
    $('space-search').hidden = true;
    $('space-find').setAttribute('aria-expanded','false');
  }
  // Remember a bounded set of history positions, never the text in the composer.
  function stashPosition() {
    if (!selected || !space || cursor.around || category !== 'all' || query.value || day.value) return;
    positions.delete(selected);
    positions.set(selected,{cursor,top:timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight < 36
      ? null : timeline.scrollTop});
    if (positions.size > 8) positions.delete(positions.keys().next().value);
  }
  function select(id, push=false, result, search='') {
    if (push && selected === id && !result) {
      if (search) {
        resetFilters();
        showEntrySearch(search);
        refresh(true);
      }
      return;
    }
    stashPosition();
    clearSelection();
    visibleEntries.clear();
    selection++;
    selected = id;
    space = reply = null;
    clearFiles();
    origins.clear();
    syncPhoto([]);
    expanded.clear();
    resetFilters();
    const position = positions.get(id);
    if (search) showEntrySearch(search);
    else if (result) {
      cursor={around:result.id};
      matchId=result.id;
      fromSearch=result.query;
    } else if (position) cursor=position.cursor;
    restoreTop=result || search ? null : position?.top;
    rendered = focusItem = null;
    dialog.close();
    input.value = '';
    input.style.height = '';
    $('space-reply').hidden = true;
    $('space-name').replaceChildren();
    timeline.replaceChildren();
    thread.hidden = !id;
    $('space-empty').hidden = !!id;
    app.dataset.mobilePane = id ? 'chat' : 'sidebar';
    remember(push);
    refresh(true);
  }
  function back() {
    if (dialog.open) {
      dialog.close();
      if (selected && isMobile()) remember(true);
      return;
    }
    if (!active) return;
    if (!$('entry-selection').hidden) {
      clearSelection();
      if (isMobile()) remember(true);
    } else if (!$('space-back-results').hidden) backToResults();
    else if (selected) select('');
  }
  function enter(result) {
    active = true;
    $('space-back-results').hidden=!result;
    $('space-back').setAttribute('aria-label',result?'Back to search results':'Back to spaces');
    const prior = history.state?.waSpace || (!isMobile() && lastView);
    archived = result ? !!result.archived : !!prior?.archived;
    listPages = [];
    select(result?.space_id || prior?.id || '',!!result,result);
  }
  function leave() {
    lastView = {id:selected,archived};
    stashPosition();
    active = false;
    clearSelection();
    visibleEntries.clear();
    clearFiles();
    origins.clear();
    syncPhoto([]);
    selection++;
    controller?.abort();
    clearTimeout(refreshTimer);
    clearTimeout(listTimer);
    listController?.abort();
    resetListSearch();
    dialog.close();
    if (history.state?.waSpace) history.replaceState(null,'');
    timeline.replaceChildren();
    list.replaceChildren();
    input.value = '';
    selected = '';
  }
  function showList(showArchived) {
    archived = showArchived;
    listPages = [];
    list.scrollTop = 0;
    select('');
  }
  function resetListSearch() {
    listQuery.value = '';
    listClear.hidden = true;
    listPages = [];
    list.scrollTop = 0;
  }
  function renderList({spaces:rows,more,inbox},term) {
    pressed($('space-all'),!archived);
    pressed($('space-archived'),archived);
    function row(s) {
      const entries = s.matched==='entry';
      const node = button('',()=>select(s.id,true,null,entries ? term : ''),'space-row');
      if (s.id==='inbox') node.classList.add('space-inbox');
      const subtitle = entries ? 'View matching entries' :
        s.matched==='hashtag' ? s.hashtag : s.preview || 'No entries yet';
      node.append(...identity(s,subtitle));
      if (s.matched==='name' || s.matched==='hashtag') {
        const label = node.querySelector(s.matched==='name'?'strong':'small');
        label.replaceChildren();
        mark(label,s.matched==='name'?s.name:s.hashtag,term);
      }
      if (s.pinned) node.append(el('small','space-pin','Pinned'));
      if (s.id === selected) node.setAttribute('aria-current','true');
      return node;
    }
    const children = rows.map(row);
    if (!rows.length) children.push(el('p','space-hint',term ? 'No matching spaces or entries' :
      archived ? 'No archived spaces' : 'No spaces on this page'));
    if (listPages.length) children.unshift(button('Previous spaces',()=>{listPages.pop(); refreshList(true);}));
    if (inbox) children.unshift(row(inbox));
    if (more) children.push(button('More spaces',()=>{listPages.push(rows.at(-1).id); refreshList(true);}));
    list.replaceChildren(...children);
  }

  // Sidebar typing must never cancel a timeline read or reset its composer.
  function scheduleList() {
    clearTimeout(listTimer);
    listController?.abort();
    listTimer = setTimeout(()=>refreshList(),160);
  }
  async function refreshList(top=false) {
    clearTimeout(listTimer);
    listController?.abort();
    listController = new AbortController();
    const {signal} = listController;
    const term = listQuery.value.trim();
    const params = new URLSearchParams({archived:archived?'1':'0'});
    if (term) params.set('q',term);
    if (listPages.length) params.set('before',listPages.at(-1));
    try {
      const index = await api('?'+params,{signal});
      if (signal.aborted || !active) return;
      renderList(index,term);
      if (top) list.scrollTop = 0;
    } catch (err) {
      if (signal.aborted || !active) return;
      if (listPages.length && [400,404].includes(err.status)) {
        listPages = [];
        return refreshList(true);
      }
      list.replaceChildren(el('p','space-hint',err.status===400 ? err.message : 'Could not load spaces.'),
        button('Retry',()=>refreshList()));
    }
  }

  // Abort superseded reads and never apply an old response to a different conversation.
  async function refresh(reset=false) {
    if (!active) return;
    clearTimeout(refreshTimer);
    const version = ++request;
    controller?.abort();
    controller = new AbortController();
    const options = {signal:controller.signal};
    refreshList();
    if (!selected) return;
    const filters = new URLSearchParams({category,q:query.value.trim(),day:day.value,...cursor});
    try {
      const page = await api('/'+encodeURIComponent(selected)+'/entries?'+filters,options);
      if (!active || version !== request) return;
      const changedSpace = space?.version !== page.space.version;
      space = page.space;
      count = page.count;
      if (!!space.archived !== archived) {
        archived = !!space.archived;
        listPages = [];
        remember();
        return refresh(reset);
      }
      $('space-name').replaceChildren(...identity(space,archived ? 'Private space · Archived' : 'Private space'));
      if (changedSpace && dialog.open && dialog.dataset.mode === 'info') info();
      // Changes elsewhere shouldn't clear selections, focus or expanded rows here.
      const key = JSON.stringify([filters.toString(),count,page.entries.map(e=>[e.id,e.version,e.reply_target,e.source,e.original])]);
      older=page.older;
      newer=page.newer;
      if (reset || key !== rendered) renderHistory(page.entries,reset);
      else matchControls();
      rendered = key;
    } catch (err) {
      if (!active || version !== request || err.name === 'AbortError') return;
      if (cursor.around && [400,404].includes(err.status)) {
        toast('This entry was removed or moved.');
        return filter();
      }
      if ([400,404].includes(err.status) && (cursor.before || cursor.after)) {
        cursor = {}; restoreTop = null; return refresh(true);
      }
      if (err.status === 404 && selected) { select(''); toast('Space unavailable'); }
      else error('Could not refresh spaces. Reconnect and try again.');
    }
  }
  function filter(next=category) {
    category = next;
    matchId=null;
    matchBase=0;
    fromSearch='';
    cursor = {};
    refresh(true);
  }
  function matchControls(scroll=false) {
    const keys=[...visibleEntries.keys()].reverse();
    const index=keys.indexOf(matchId);
    const searching=!!query.value.trim();
    $('space-match').textContent=!searching?'':!keys.length?'0':
      (matchBase+index+1)+' / '+(matchBase+keys.length)+(older?'+':'');
    $('space-older-match').disabled=!searching || !keys.length || (index===keys.length-1 && !older);
    $('space-newer-match').disabled=!searching || !keys.length || (!index && !newer);
    const row=matchId && timeline.querySelector('[data-entry="'+CSS.escape(matchId)+'"]');
    timeline.querySelector('.highlighted')?.classList.remove('highlighted');
    row?.querySelector('.msg-bubble')?.classList.add('highlighted');
    if (row && scroll) (row.querySelector('mark') || row).scrollIntoView({block:'center',inline:'nearest'});
  }
  async function nextPage(forward) {
    if (stepping) return;
    const ids=[...visibleEntries.keys()];
    if (!ids.length) return;
    stepping=true;
    cursor=forward?{after:ids.at(-1)}:{before:ids[0]};
    matchBase=forward?Math.max(0,matchBase-100):matchBase+ids.length;
    matchId=null;
    fromSearch='';
    try {await refresh(true);} finally {stepping=false;}
  }
  function step(forward) {
    if (!query.value.trim() || stepping || $('space-'+(forward?'newer':'older')+'-match').disabled) return;
    const ids=[...visibleEntries.keys()];
    const next=ids[ids.indexOf(matchId)+(forward?1:-1)];
    if (!next) return nextPage(forward);
    matchId=next;
    matchControls(true);
  }
  function renderHistory(entries,reset) {
    visibleEntries = new Map(entries.map(e=>[e.id,e]));
    // Source availability can change without incrementing an entry version.
    for (const e of entries) if (picked.get(e.id)?.version === e.version) picked.set(e.id,e);
    origins = new Set(entries.flatMap(e=>e.original ? [e.original.chat_id] : []));
    syncPhoto(entries);
    const bottom = timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight < 36;
    const y = timeline.scrollTop;
    const nodes = [];
    for (const chip of $('space-categories').children) pressed(chip,chip.dataset.category === category);
    if (entries.length && older) nodes.push(button('Older entries',()=>nextPage(false)));
    let lastDay;
    for (const e of entries) {
      const stamp = date.format(e.created_at);
      if (stamp !== lastDay) nodes.push(el('div','space-date',stamp));
      lastDay = stamp;
      nodes.push(bubble(e));
    }
    if (!entries.length) nodes.push(el('p','space-hint',category !== 'all' || query.value || day.value || count ?
      'No matching entries' : 'Write a note or start a checklist below.'));
    if (cursor.before || cursor.after || cursor.around) {
      if (entries.length && newer) nodes.push(button('Newer entries',()=>nextPage(true)));
      nodes.push(button('Latest entries',()=>filter()));
    }
    timeline.replaceChildren(...nodes);
    syncSelection();
    timeline.scrollTop = restoreTop ?? (reset || bottom ? timeline.scrollHeight : y);
    restoreTop = null;
    const newMatch=query.value.trim() && !visibleEntries.has(matchId);
    if (newMatch)
      matchId=(cursor.after ? entries[0] : entries.at(-1))?.id;
    matchControls(reset || stepping || newMatch);
    if (focusItem && document.activeElement === document.body) {
      const row = timeline.querySelector('[data-entry="'+CSS.escape(focusItem.entry)+'"]');
      const target = row?.querySelector('[data-item="'+CSS.escape(focusItem.item)+'"]') ||
        row?.querySelector('[data-item]:not(:checked),.check-toggle');
      target?.focus({preventScroll:true});
    }
    focusItem = null;
  }
  function mark(node,text,terms=query.value.trim() || fromSearch) {
    if (terms) node.insertAdjacentHTML('beforeend',highlightMatches(text,terms));
    else node.append(text);
  }
  function note(node,text) {
    for (const part of text.split(/(https?:\/\/[^\s<>"']+)/gi)) {
      if (!/^https?:\/\//i.test(part)) { mark(node,part); continue; }
      const a = el('a');
      a.href = part;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      mark(a,part);
      node.append(a);
    }
  }
  function checklist(node,e) {
    const title = el('strong','check-title');
    mark(title,e.text || 'Checklist');
    node.append(title);
    const done = e.items.filter(i=>i.checked);
    const words=(query.value.trim() || fromSearch).toLowerCase().split(/\s+/).filter(Boolean);
    const reveal=done.some(i=>words.some(w=>i.text.toLowerCase().includes(w)));
    function item(i) {
      const row = el('label','check-item'), box = el('input'), text = el('span');
      box.type = 'checkbox';
      box.dataset.item = i.id;
      box.checked = !!i.checked;
      box.onchange = () => {
        if (document.activeElement === box && box.matches(':focus-visible'))
          focusItem = {entry:e.id,item:i.id};
        box.disabled = true;
        save({action:'check-item',entry_id:e.id,version:e.version,item_id:i.id,checked:box.checked},
          ()=>{ if (box.checked) expanded.delete(e.id); },
          ()=>{ box.checked = !!i.checked; box.disabled = false; focusItem = null; });
      };
      mark(text,i.text);
      row.append(box,text);
      return row;
    }
    for (const i of e.items) if (!i.checked) node.append(item(i));
    if (done.length === e.items.length) node.append(el('div','check-complete','Completed ✓'));
    if (!done.length) return;
    const completed = el('div','check-done');
    const toggle = button('',()=>{
      if (completed.hidden) expanded.add(e.id);
      else expanded.delete(e.id);
      display(completed.hidden);
    },'check-toggle');
    function display(open) {
      completed.hidden = !open;
      toggle.textContent = (open ? 'Hide' : 'Show')+' completed ('+done.length+')';
      toggle.setAttribute('aria-expanded',String(open));
      if (open && !completed.childElementCount) completed.append(...done.map(item));
    }
    display(!!reveal || expanded.has(e.id));
    node.append(toggle,completed);
  }
  function attachment(node,e,file,terms) {
    const block = el('div','space-file');
    const label = el(file.url?'a':'span','space-filename');
    mark(label,file.name,terms);
    if (file.url) {
      label.href = file.url;
      label.download = file.name;
      label.title = 'Download '+file.name;
      label.prepend('↓ ');
      const url = file.url+'?inline=1';
      if (/^image\/(jpeg|webp|png|gif|avif)$/i.test(file.mime)) {
        const view = button('',()=>photo(file),'space-photo','View photo');
        const img = el('img');
        img.loading = 'lazy';
        img.alt = 'View photo';
        img.src = url;
        view.append(img);
        block.append(view);
      } else if (/^(audio|video)\//.test(file.mime)) {
        const player = el(file.mime.startsWith('audio')?'audio':'video');
        player.controls = true;
        player.preload = 'none';
        player.playsInline = true;
        player.src = url;
        block.append(player);
      } else if (file.mime === 'application/pdf') {
        const view = el('a','space-view','Open PDF');
        view.href = url;
        view.target = '_blank';
        view.rel = 'noopener noreferrer';
        block.append(view);
      }
    }
    block.append(label);
    if (!file.url || file.stage === 'upload') {
      const status = file.stage === 'capture' ? 'Copy pending · Original required'
        : file.stage === 'upload' ? 'Saved locally · Upload pending' : 'Attachment unavailable';
      block.append(el('small','',status+(file.retrying?' · Retrying':'')));
      if (file.retrying && terms===undefined) block.append(button('Retry now',()=>save({
        action:'retry-copy',entry_id:e.id,version:e.version
      }),'space-view'));
    }
    node.append(block);
  }
  function savedContent(node,e) {
    const src = e.source;
    if (!src) node.append(el('strong','space-origin','Original unavailable'));
    else {
      if (e.kind !== 'attachment') {
        const stamp = src.timestamp*1000;
        const heading = el('div','space-origin');
        const type = e.kind==='reference' ? 'Reference' :
          ['capture','unavailable'].includes(src.file?.stage) ? 'Copy pending' : 'Independent copy';
        heading.append(el('strong','',[src.sender,src.conversation].filter(Boolean).join(' · ')),
          el('small','',type+' · '+date.format(stamp)+' '+time.format(stamp)+' IST'));
        node.append(heading);
      }
      if (src.file) attachment(node,e,src.file);
      if (src.text) {
        const text = el('div','space-text');
        note(text,src.text);
        node.append(text);
      }
      if (e.original) node.append(button('View original',async()=>{
        const view = selection;
        const current = ()=>active && view === selection;
        try {
          const {entry} = await api('/entries/'+e.id);
          if (!current()) return;
          if (entry.space_id !== selected || !entry.original) throw Error();
          await openOriginal(entry.original,current);
        } catch {
          if (current()) { toast('Original unavailable'); refresh(); }
        }
      },'space-view'));
    }
    if (e.text) {
      const text = el('div','space-text');
      if (e.kind !== 'attachment') text.append(el('small','space-annotation','Personal note'));
      note(text,e.text);
      node.append(text);
    }
  }
  function bubble(e) {
    const row = el('article','msg-row out'), body = el('div','msg-bubble');
    row.dataset.entry = e.id;
    if (e.reply_to) {
      const quote = button(e.reply_target ? 'View replied entry' : 'Reply unavailable',()=>{
        window.open('/api/spaces/entries/'+encodeURIComponent(e.reply_target)+'/open#entry','_blank','noopener');
      },'space-quote');
      quote.disabled = !e.reply_target;
      body.append(quote);
    }
    if ('source' in e) savedContent(body,e);
    else if (e.items) checklist(body,e);
    else {
      const text = el('div','space-text');
      note(text,e.text);
      body.append(text);
    }
    const footer = el('footer','space-meta');
    footer.append(el('small','',(e.pinned?'Pinned · ':'')+(e.edited_at?'Edited · ':'')+time.format(e.created_at)));
    const more = button('•••',null,'space-more','Entry actions');
    more.setAttribute('aria-haspopup','menu');
    more.setAttribute('aria-expanded','false');
    footer.append(more);
    body.append(footer);
    const box = el('input','entry-check');
    box.type = 'checkbox';
    box.setAttribute('aria-label','Select entry');
    row.append(box,body);
    return row;
  }
  function setReply(e) {
    reply = e;
    $('space-reply').hidden = !e;
    if (e) {
      $('space-reply').replaceChildren(el('span','','Replying to '+(e.text || (e.items?'Checklist':'Saved entry'))),
        button('✕',()=>setReply(null),'icon-btn','Cancel reply'));
      input.focus();
    }
  }
  function create(action,values,done) {
    save({action,space_id:selected,...values,...(reply ? {reply_to:reply.id} : {})},()=>{
      setReply(null);
      resetFilters();
      done();
      timeline.scrollTop = timeline.scrollHeight;
    });
  }
  function showFiles() {
    const strip = $('space-files');
    strip.hidden = !staged.length;
    strip.replaceChildren(...staged.map(item=>{
      const row = el('div','space-staged');
      const remove = button('✕',()=>{
        staged = staged.filter(f=>f !== item);
        showFiles();
      },'icon-btn','Remove '+item.file.name);
      remove.disabled = uploading;
      row.append(el('span','',item.file.name),remove);
      return row;
    }));
    input.placeholder = staged.length ? 'Add a caption' : 'Write a private note';
    input.maxLength = staged.length ? 1024 : 16000;
  }
  function clearFiles() {
    staged = [];
    $('space-file-input').value = '';
    showFiles();
  }
  function stageFiles(files) {
    if (!space || !active || uploading || dialog.open) return;
    for (const file of files) {
      if (!file.size || file.size > 100*1024*1024) {
        toast('Skipped '+file.name+'. Choose a non-empty file up to 100 MB.');
        continue;
      }
      staged.push({file,key:operation()});
    }
    showFiles();
    input.focus();
  }
  $('space-attach').onclick = ()=>{if (space && !uploading) $('space-file-input').click();};
  $('space-file-input').onchange = event=>{
    stageFiles(event.target.files);
    event.target.value = '';
  };
  thread.ondragover = event=>{if (event.dataTransfer.types.includes('Files')) event.preventDefault();};
  thread.ondrop = event=>{
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    stageFiles(event.dataTransfer.files);
  };
  window.addEventListener('paste',event=>{
    if (!active || !space || dialog.open || actions.opened() || !event.clipboardData?.files.length) return;
    event.preventDefault();
    stageFiles(event.clipboardData.files);
  });
  async function saveFiles(caption) {
    if (busy) return;
    if (caption.length>1024) return error('Use up to 1,024 characters for a caption.');
    const view = selection, space_id = selected, reply_to = reply?.id;
    const batch = staged.slice();
    uploading = busy = $('space-save').disabled = true;
    showFiles();
    let current;
    try {
      for (current of batch) {
        // Preserve the token and metadata of an unconfirmed upload. A retry
        // never resubmits earlier files from a partially completed selection.
        const {file,key} = current;
        current.header ??= encodeURIComponent(JSON.stringify({space_id,reply_to,caption,name:file.name,
          mime:file.type || 'application/octet-stream'}));
        await api('/upload',{method:'POST',body:file,headers:{'Content-Type':'application/octet-stream',
          'X-Space-File':current.header,'X-Archive-Operation':key,'X-Archive-Action':'spaces'}});
        if (selection === view) {
          staged = staged.filter(item=>item !== current);
          showFiles();
        }
      }
      if (view === selection) {
        if (input.value === caption) { input.value = ''; input.style.height = ''; }
        if (reply_to === reply?.id) setReply(null);
        resetFilters();
        timeline.scrollTop = timeline.scrollHeight;
      }
    } catch (err) {
      if (err.status && err.status < 500) current.header = null;
      if (view === selection) error('Save unconfirmed for '+current.file.name+'. Retry the remaining files.');
      else toast('Attachment save incomplete. Check the space.');
    } finally {
      uploading = busy = $('space-save').disabled = false;
      showFiles();
      refresh();
    }
  }
  $('space-composer').onsubmit = event=>{
    event.preventDefault();
    const text = input.value;
    if (space && staged.length) return saveFiles(text);
    if (!text.trim() || !space) return;
    create('create-entry',{text},()=>{
      if (input.value === text) { input.value = ''; input.style.height = ''; }
      input.focus();
    });
  };
  input.onkeydown = event=>{
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $('space-composer').requestSubmit();
    }
  };
  input.oninput = ()=>{input.style.height = 'auto'; input.style.height = input.scrollHeight+'px';};

  // Only one editor is mounted at a time. Live snapshots never replace its fields.
  function panel(title,mode='edit') {
    const form = el('form','space-form'), header = el('header','inspector-header');
    const heading = el('h3','',title), body = el('div','inspector-body');
    heading.id = 'space-heading';
    header.append(heading,button('✕',()=>dialog.close(),'icon-btn','Close'));
    const errorLine = el('div','space-error');
    errorLine.id = 'space-error';
    errorLine.setAttribute('role','alert');
    form.append(header,body,errorLine);
    form.onsubmit = event=>event.preventDefault();
    form.autocomplete = 'off';
    dialog.dataset.mode = mode;
    dialog.replaceChildren(form);
    if (!dialog.open) dialog.showModal();
    return {form,body};
  }
  function editor(title,submit) {
    const {form,body} = panel(title);
    const actions = el('footer','space-bar');
    const commit = el('button','btn-secondary','Save');
    commit.type = 'submit';
    actions.append(button('Cancel',()=>dialog.close()),commit);
    form.append(actions);
    form.onsubmit = event=>{
      event.preventDefault();
      if (!busy) submit();
    };
    return body;
  }
  function confirmRemoval(title,message,body) {
    const view = panel(title);
    view.body.append(el('p','',message),button('Cancel',()=>dialog.close()),
      button('Delete permanently',()=>save(body,()=>{
        dialog.close();
        if (body.action === 'delete-space') select('');
      }),'btn-ghost space-danger'));
  }
  function editSpace(s) {
    const name = field('Space name',s?.name || '',160), icon = field('Icon (optional)',s?.icon || '',64);
    const tag = field('Hashtag (optional)',s?.hashtag || '',128);
    const body = editor(s?'Edit space':'New space',()=>{
      const data = {icon:icon.value.trim(),hashtag:tag.value.trim()};
      if (s?.id !== 'inbox') data.name = name.value;
      if (s) save({action:'update-space',space_id:s.id,version:s.version,...data},()=>dialog.close());
      else save({action:'create-space',...data},id=>{
        dialog.close(); archived = false; resetListSearch(); select(id,true);
      });
    });
    name.required = true;
    if (s?.id !== 'inbox') body.append(name);
    body.append(icon);
    body.append(tag,el('small','space-hint','Set a tag like #read. Start a message or caption in You (Notes) with that tag to save it here. Leave blank to turn off.'));
    (s?.id === 'inbox' ? icon : name).focus();
  }
  function info() {
    if (!space) return;
    const s = space, {body} = panel('Space Info','info');
    const profile = el('div','space-profile');
    profile.append(...identity(s,'Created '+date.format(s.created_at)));
    const update = values=>save({action:'update-space',space_id:s.id,version:s.version,...values},()=>dialog.close());
    body.append(profile);
    body.append(el('small','space-hint',s.hashtag ? `You (Notes) · ${s.hashtag}${s.archived?' (paused)':''}` : 'You (Notes) · No hashtag set'));
    body.append(el('div','',count+' '+(count === 1?'entry':'entries')),
      button('Media',()=>{dialog.close(); resetFilters(); filter('media');}),
      button('Documents',()=>{dialog.close(); resetFilters(); filter('documents');}),
      button('Pinned entries',()=>{dialog.close(); resetFilters(); filter('pinned');}),
      button(s.id === 'inbox'?'Edit icon and hashtag':'Edit space',()=>editSpace(s)));
    if (s.id !== 'inbox') body.append(
      button(s.pinned?'Unpin space':'Pin space',()=>update({pinned:!s.pinned})),
      button(s.archived?'Restore space':'Archive space',()=>update({archived:!s.archived})),
      button('Delete space',()=>confirmRemoval('Delete space?','Delete “'+s.name+'” and all '+count+' entries permanently?',
        {action:'delete-space',space_id:s.id,version:s.version,confirm:s.id}),'btn-ghost space-danger'));
  }
  const labelFor = e=>e.text || e.source?.text || e.source?.file?.name ||
    (e.items?'Checklist':e.kind==='reference'?'Saved reference':'Saved entry');

  function selectedFiles() {
    return [...picked.values()].filter(e=>e.source?.file?.url);
  }
  function syncSelection() {
    const on = !$('entry-selection').hidden, files = selectedFiles();
    timeline.classList.toggle('selecting',on);
    $('entry-count').textContent = picked.size ? picked.size+' selected' : 'Select entries';
    for (const id of ['entry-move','entry-copy','entry-delete']) $(id).disabled = !picked.size;
    $('entry-forward').disabled = !picked.size || [...picked.values()].some(e=>!e.forwardKey);
    const download = $('entry-download');
    download.hidden = !files.length;
    download.textContent = files.length===1?'Download file':'Download '+files.length+' files (.zip)';
    for (const row of timeline.querySelectorAll('[data-entry]')) {
      const yes = on && picked.has(row.dataset.entry);
      row.classList.toggle('picked',yes);
      row.querySelector('.entry-check').checked = yes;
      row.querySelector('.msg-bubble').inert = on;
    }
  }
  function clearSelection() {
    picked.clear();
    $('entry-selection').hidden = true;
    syncSelection();
  }
  function pickEntry(e) {
    if (picked.has(e.id)) picked.delete(e.id);
    else if (picked.size<50) picked.set(e.id,e);
    else toast('Select up to 50 items per action.');
    $('entry-selection').hidden = false;
    syncSelection();
  }
  function chooseDestination(operation,one) {
    const view = selection;
    const entries = one ? [one] : [...picked.values()].sort((a,b)=>a.created_at-b.created_at || a.id.localeCompare(b.id));
    actions.pick({operation,source:{space_id:selected},spaceName:space.name,labels:entries.map(labelFor),
      items:entries.map(({id,version})=>({id,version})),done:()=>{
        if (view !== selection) return;
        clearSelection();
        refresh();
      }});
  }
  $('entry-cancel').onclick = clearSelection;
  function forwardEntries(one) {
    const view=selection;
    const entries=one ? [one] : [...picked.values()].sort((a,b)=>a.created_at-b.created_at || a.id.localeCompare(b.id));
    if (!entries.length || entries.some(e=>!e.forwardKey || e.space_id!==selected)) return;
    const preview=entries.map(e=>{
      const text=e.kind==='checklist'
        ? [e.text,...e.items.filter(i=>!i.checked).map(i=>'☐ '+i.text)].filter(Boolean).join('\n')
        : e.kind==='text'||e.kind==='attachment' ? e.text : e.source?.text;
      return [e.source?.file?.name,text].filter(Boolean).join('\n');
    }).join('\n\n');
    forward({space_id:selected,ids:entries.map(e=>e.id),revisions:entries.map(e=>e.forwardKey),preview,
      more:one ? ()=>{
        if (view===selection && visibleEntries.has(one.id)) {
          pickEntry(visibleEntries.get(one.id));
          timeline.querySelector('.picked .entry-check')?.focus({preventScroll:true});
        }
      } : null,
      sent:ids=>{
        if (one || view!==selection) return;
        for (const e of entries) if (ids.includes(e.id) && picked.get(e.id)?.forwardKey===e.forwardKey) picked.delete(e.id);
        if (!picked.size) clearSelection(); else syncSelection();
      }});
  }
  $('entry-forward').onclick = ()=>forwardEntries();
  for (const action of ['move','copy','delete']) $('entry-'+action).onclick = ()=>chooseDestination(action);
  $('entry-download').onclick = ()=>{
    const files = selectedFiles();
    if (!files.length) return;
    const link = el('a');
    link.href = files.length === 1 ? files[0].source.file.url :
      '/api/spaces/files.zip?'+new URLSearchParams({ids:files.map(e=>e.id).join(',')});
    link.download = '';
    link.click();
  };
  timeline.addEventListener('click',event=>{
    if ($('entry-selection').hidden) return;
    const row = event.target.closest('[data-entry]');
    if (!row) return;
    event.stopPropagation();
    if (!event.target.matches('.entry-check')) event.preventDefault();
    pickEntry(visibleEntries.get(row.dataset.entry));
  },true);

  actions.bind(timeline,'.space-more',button=>{
    const e = visibleEntries.get(button.closest('[data-entry]').dataset.entry);
    if (!e) return;
    const ref = {entry_id:e.id,version:e.version};
    const annotated = e.kind === 'reference' || e.kind === 'snapshot';
    const text = [e.text,...(e.items || []).map(i=>(i.checked?'☑ ':'☐ ')+i.text)].filter(Boolean).join('\n');
    async function copyText() {
      if (!annotated) return copy(text);
      try {
        const fresh = (await api('/entries/'+e.id)).entry;
        const value = [fresh.source?.text,fresh.text].filter(Boolean).join('\n');
        if (value) copy(value);
        else error('Original unavailable');
      } catch { error('Entry unavailable'); }
    }
    function edit() {
      if (e.items) return editChecklist(e);
      const caption = e.kind === 'attachment';
      const text = field(caption?'Caption':'Note',e.text,caption?1024:16000,'textarea');
      text.rows = 6;
      editor(caption?'Edit caption':'Edit note',()=>save(annotated ?
        {action:'update-note',...ref,note:text.value} : {action:'update-entry',...ref,text:text.value},
        ()=>dialog.close())).append(text);
      text.focus();
    }
    return [
      ['reply','Reply',()=>setReply(e)],
      (text || e.source?.text) && ['text','Copy text',copyText],
      [e.pinned?'unpin':'pin',e.pinned?'Unpin':'Pin',()=>save({action:'update-entry',...ref,pinned:!e.pinned})],
      ['move','Move to Space',()=>chooseDestination('move',e),true],
      ['copy','Copy to Space',()=>chooseDestination('copy',e)],
      e.forwardKey && ['forward','Forward',()=>forwardEntries(e)],
      ['link','Copy entry link',()=>copy(new URL(e.link,location.href).href,'Entry link copied')],
      ['select','Select multiple',()=>{
        pickEntry(e);
        timeline.querySelector('.picked .entry-check')?.focus({preventScroll:true});
      }],
      ['edit',annotated?'Edit note':e.kind==='attachment'?'Edit caption':'Edit',edit,true],
      ['delete','Delete permanently',()=>confirmRemoval('Delete entry?','Permanently delete “'+labelFor(e).slice(0,80)+'”?',
        {action:'delete-entry',...ref,confirm:e.id}),true]
    ].filter(Boolean);
  },row=>setReply(visibleEntries.get(row.dataset.entry)));

  function editChecklist(e) {
    const title = field('Title (optional)',e?.text || '',240);
    const rows = el('div','check-rows');
    const body = editor(e?'Edit checklist':'New checklist',()=>{
      const items = Array.from(rows.children,row=>{
        const item = {text:row.querySelector('input').value.trim()};
        if (row.dataset.id) item.id = row.dataset.id;
        return item;
      }).filter(item=>item.text);
      if (!items.length) return error('Add at least one item.');
      const values = {text:title.value,items};
      if (e) save({action:'update-checklist',entry_id:e.id,version:e.version,...values},()=>dialog.close());
      else create('create-checklist',values,()=>dialog.close());
    });
    function add(after,item={}) {
      const row = el('div','check-row'), text = field('Item',item.text || '',2000);
      if (item.id) row.dataset.id = item.id;
      if (item.checked) {
        row.classList.add('done');
        text.setAttribute('aria-label','Completed item');
      }
      function move(up) {
        const sibling = up ? row.previousElementSibling : row.nextElementSibling;
        if (sibling) {
          if (up) sibling.before(row);
          else sibling.after(row);
          text.focus();
        }
      }
      row.append(text,button('↑',()=>move(true),'icon-btn','Move up'),
        button('↓',()=>move(false),'icon-btn','Move down'),
        button('✕',()=>{
          const next = row.nextElementSibling || row.previousElementSibling;
          row.remove();
          (next || add()).querySelector('input').focus();
        },'icon-btn','Remove item'));
      text.onkeydown = event=>{
        if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        add(row).querySelector('input').focus();
      };
      text.onpaste = event=>{
        const raw = event.clipboardData?.getData('text/plain') || '';
        if (!/[\r\n]/.test(raw)) return;
        event.preventDefault();
        const lines = raw.split(/\r\n?|\n/).map(s=>s.trim()).filter(Boolean);
        if (!lines.length) return;
        lines[0] = text.value.slice(0,text.selectionStart)+lines[0];
        lines[lines.length-1] += text.value.slice(text.selectionEnd);
        if (rows.childElementCount+lines.length-1 > 200 || lines.some(s=>s.length>2000))
          return error('Use up to 200 items and 2,000 characters per item.');
        text.value = lines.shift();
        let last = row;
        for (const line of lines) last = add(last,{text:line});
        last.querySelector('input').focus();
      };
      if (after) after.after(row);
      else rows.append(row);
      return row;
    }
    for (const item of e?.items || [{}]) add(null,item);
    body.append(title,rows,button('+ Add item',()=>add().querySelector('input').focus()));
    rows.querySelector('input').focus();
  }

  function showEntrySearch(term) {
    query.value = term;
    $('space-search').hidden = false;
    $('space-find').setAttribute('aria-expanded','true');
  }
  function find() {
    showEntrySearch(query.value);
    query.focus();
  }
  function closeSearch() {
    query.value = day.value = '';
    $('space-search').hidden = true;
    $('space-find').setAttribute('aria-expanded','false');
    filter();
  }
  $('space-new').onclick = ()=>editSpace();
  listQuery.oninput = ()=>{
    listClear.hidden = !listQuery.value;
    listPages = [];
    list.scrollTop = 0;
    if (listQuery.value.trim()) scheduleList();
    else refreshList();
  };
  listClear.onclick = ()=>{
    resetListSearch();
    refreshList();
    listQuery.focus();
  };
  $('space-all').onclick = ()=>showList(false);
  $('space-archived').onclick = ()=>showList(true);
  $('space-name').onclick = $('space-info').onclick = info;
  $('space-back').onclick = ()=>!$('entry-selection').hidden ? clearSelection() :
    $('space-back-results').hidden ? select('') : backToResults();
  $('checklist-new').onclick = ()=>{if (space) editChecklist();};
  $('space-find').onclick = ()=>$('space-search').hidden ? find() : closeSearch();
  $('space-clear').onclick = closeSearch;
  query.oninput = ()=>{
    cursor = {};
    matchId=null;
    matchBase=0;
    fromSearch='';
    controller?.abort();
    $('space-match').textContent='';
    $('space-older-match').disabled=$('space-newer-match').disabled=true;
    changed();
  };
  query.onkeydown=event=>{
    if (!event.isComposing && ['Enter','ArrowUp','ArrowDown'].includes(event.key)) {
      event.preventDefault();
      step(event.key==='Enter'?event.shiftKey:event.key==='ArrowDown');
    }
  };
  $('space-older-match').onclick=()=>step(false);
  $('space-newer-match').onclick=()=>step(true);
  day.onchange = ()=>filter();
  for (const chip of $('space-categories').children) chip.onclick = ()=>filter(chip.dataset.category);
  function key(event) {
    if (dialog.open || event.isComposing || event.defaultPrevented) return;
    if (event.target===listQuery && event.key==='Escape') {
      event.preventDefault();
      if (listQuery.value) listClear.click();
      else listQuery.blur();
      return;
    }
    if (event.key === 'Escape') {
      if (!selected) return;
      event.preventDefault();
      if (!$('entry-selection').hidden) clearSelection();
      else if (!$('space-search').hidden) closeSearch();
      else if (reply) setReply(null);
      else back();
    } else if (((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') ||
      (event.key === '/' && !event.target.matches('input,textarea'))) {
      event.preventDefault();
      if (selected && event.target!==listQuery) find();
      else listQuery.focus();
    }
  }
  window.addEventListener('pageshow',changed);
  document.addEventListener('visibilitychange',()=>{if (!document.hidden) changed();});
  function open(id) {
    positions.delete(id);
    resetListSearch();
    if (id === selected) {
      resetFilters();
      refresh(true);
    } else select(id,true);
  }
  return {enter,leave,changed,sourcesChanged,back,key,open,attachment};
};
