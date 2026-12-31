// Shared action menus. The Space destination picker writes only to the
// private API. WhatsApp forwarding has its own recipient dialog.
window.archiveSpaceActions = function({isMobile,toast,openSpace}) {
  const $ = id=>document.getElementById(id);
  const menu = $('item-actions'), rows = menu.firstElementChild, picker = $('destination-dialog');
  const node = (tag,cls,text)=>{
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  };
  const operation = ()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
  async function api(path,options) {
    const response = await fetch('/api/spaces'+path,options);
    const data = await response.json().catch(()=>null);
    if (!response.ok) throw Object.assign(new Error(data?.error || 'Space request failed'),{status:response.status});
    if (!data) throw Error('Missing response');
    return data;
  }
  async function post(body,key=operation()) {
    const send = ()=>api('',{method:'POST',signal:AbortSignal.timeout(30000),headers:{'Content-Type':'application/json',
      'X-Archive-Action':'spaces','X-Archive-Operation':key},body:JSON.stringify(body)});
    return send().catch(err=>{
      if (err.status) throw err;
      return send();
    });
  }

  const icons = {
    reply:'m10 6-7 6 7 6v-4c6 0 9 2 11 5-1-8-5-10-11-10Z',
    text:'M8 8h12v13H8zM4 15V3h11',
    pin:'m14 3 7 7-3 1-4 4v4L5 10h4l4-4ZM10 14l-7 7',
    unpin:'M3 3l18 18M10 14l-7 7m10-11 1-4-1-2 2-1 6 6-1 2-2-1-2 2M7 9l-2 1 9 9v-3',
    save:'M6 3h12v18l-6-4-6 4ZM9 10h6m-3-3v6',
    forward:'m14 6 7 6-7 6v-4c-6 0-9 2-11 5 1-8 5-10 11-10Z',
    select:'M14 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M9 11l3 3 9-9',
    info:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 11v5m0-9v.5',
    edit:'M4 16 16 4a3 3 0 0 1 4 4L8 20l-5 1Zm10-10 4 4',
    delete:'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7',
    erase:'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15m-9 4 6 7m0-7-6 7',
    move:'M21 10V7H11L9 4H3v15h8m2-4h9m-4-4 4 4-4 4',
    copy:'M4 16V4h10v3M8 9h5l2 2h6v10H8Zm4 7h5m-2.5-2.5v5',
    link:'m9 15 6-6M8 10l-3 3a4 4 0 0 0 6 6l3-3m-4-8 3-3a4 4 0 1 1 6 6l-3 3'
  };

  let anchor, point, popPending = false, session, busy = false;
  const forward = $('forward-dialog');
  const opened = ()=>menu.open || picker.open || forward.open;
  // A menu and its picker share one history entry. Consume only our own
  // dismissal, leaving the conversation's mobile Back target in place.
  function mark() {
    if (!popPending && !history.state?.waActions)
      history.pushState({...history.state,waActions:true},'');
  }
  function finishHistory() {
    if (!popPending && !opened() && history.state?.waActions) {
      popPending = true;
      history.back();
    }
  }
  function restore() {
    const button = anchor?.current();
    if (button) {
      button.setAttribute('aria-expanded','false');
      button.focus({preventScroll:true});
    }
    anchor = point = null;
  }
  function closeMenu(run) {
    const current = anchor.current();
    menu.close();
    rows.replaceChildren();
    restore();
    if (current) run?.();
    else if (run) toast('Item no longer visible. Reopen its actions.');
    finishHistory();
  }
  function dismiss() {
    if (busy) return;
    if (menu.open) return closeMenu();
    if (forward.open) return forward.close();
    if (!picker.open) return;
    if (session.creating) return creating(false);
    const done = session.jobs?.some(j=>j.saved) ? session.done : null;
    session = null;
    picker.close();
    clearTimeout(filterTimer);
    list.replaceChildren();
    preview.textContent = query.value = note.value = '';
    form.reset();
    status('');
    done?.();
    finishHistory();
  }
  forward.addEventListener('close',finishHistory);
  function back() {
    if (popPending) {
      popPending = false;
      if (opened()) mark();
      return true;
    }
    if (!opened()) {
      if (!history.state?.waActions) return false;
      finishHistory();
      return true;
    }
    dismiss();
    if (opened()) mark();
    return true;
  }
  for (const dialog of [menu,picker]) {
    dialog.oncancel = event=>{event.preventDefault(); dismiss();};
    dialog.onclick = event=>{
      if (event.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (event.clientX<r.left || event.clientX>r.right || event.clientY<r.top || event.clientY>r.bottom) dismiss();
    };
    dialog.onkeydown = event=>{
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!event.repeat) dismiss();
      } else if (dialog === menu && ['ArrowUp','ArrowDown','Home','End'].includes(event.key)) {
        event.preventDefault();
        const items = [...rows.children], i = items.indexOf(document.activeElement);
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length-1
          : (i+(event.key === 'ArrowUp' ? -1 : 1)+items.length)%items.length;
        items[index].focus();
      }
    };
  }

  function position() {
    if (!menu.open && !picker.open) return;
    const vv = window.visualViewport;
    const left = vv?.offsetLeft || 0, top = vv?.offsetTop || 0;
    const width = vv?.width || innerWidth, height = vv?.height || innerHeight;
    const phone = isMobile(), dialog = menu.open ? menu : picker;
    const sheet = menu.open && phone, gap = sheet ? 0 : 8;
    dialog.classList.toggle('sheet',sheet);
    dialog.classList.toggle('compact',height<=540);
    dialog.style.maxWidth = (width-2*gap)+'px';
    dialog.style.maxHeight = (height-2*gap)+'px';
    const w = dialog.offsetWidth, h = dialog.offsetHeight;
    let x = (width-w)/2, y = sheet ? height-h : (height-h)/2;
    if (menu.open && !phone) {
      const r = point || anchor.current()?.getBoundingClientRect() || anchor.rect;
      x = r.right+6+w <= width-gap ? r.right+6 : r.left-6-w;
      y = r.bottom+6+h <= height-gap ? r.bottom+6 : r.top-6-h;
      if (y < gap) y = r.top-h/2;
    }
    dialog.style.left = Math.round(left+Math.max(gap,Math.min(x,width-gap-w)))+'px';
    dialog.style.top = Math.round(top+Math.max(gap,Math.min(y,height-gap-h)))+'px';
  }
  window.addEventListener('resize',position);
  window.visualViewport?.addEventListener('resize',position);
  window.visualViewport?.addEventListener('scroll',position);
  new ResizeObserver(position).observe(picker);

  // A long press can release over a *new* button in the sheet. Ignore the
  // resulting click unless the user actually pressed inside the open menu.
  let held = false;
  menu.addEventListener('pointerdown',()=>{held=false;},true);
  menu.addEventListener('click',event=>{
    if (!held || !event.detail) return;
    held = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  },true);

  function bind(list,selector,options,reply) {
    let press;
    const controls = 'a,button,label,input,textarea,summary,video,audio,img,[contenteditable],[data-reply-jump],[data-lightbox-path]';
    function show(button,at,touch=false) {
      if (!button || opened() || list.classList.contains('selecting')) return;
      const items = options(button);
      if (!items?.length) return;
      const row = button.closest('.msg-row');
      const key = row.dataset.entry ? 'data-entry' : 'data-dbl-reply', id = row.getAttribute(key);
      anchor = {rect:button.getBoundingClientRect(),current:()=>button.isConnected ? button :
        list.querySelector('['+key+'="'+CSS.escape(id)+'"] '+selector)};
      point = at;
      held = touch;
      button.setAttribute('aria-expanded','true');
      button.focus({preventScroll:true});
      menu.setAttribute('aria-label',button.getAttribute('aria-label'));
      rows.setAttribute('aria-label',button.getAttribute('aria-label'));
      rows.replaceChildren();
      for (const [icon,label,run,divide] of items) {
        const action = node('button',divide?'divider':'');
        action.type = 'button';
        action.dataset.action = icon;
        action.setAttribute('role','menuitem');
        // The SVG coordinates come only from the fixed set above.
        action.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+icons[icon]+'"/></svg>';
        action.append(label);
        action.onclick = ()=>closeMenu(run);
        rows.append(action);
      }
      mark();
      menu.showModal();
      position();
      menu.scrollTop = 0;
      rows.firstElementChild.focus({preventScroll:true});
    }
    function target(e) {
      if (list.classList.contains('selecting') || window.getSelection()?.toString()) return;
      const trigger = e.target.closest(selector);
      if (trigger) return trigger;
      if (e.target.closest(controls)) return;
      return e.target.closest('.msg-bubble')?.querySelector(selector);
    }
    const at = (x,y)=>({left:x,right:x,top:y,bottom:y});
    function cancel() {
      clearTimeout(press?.timer);
      press = null;
    }
    list.addEventListener('click',e=>{
      const button = e.target.closest(selector);
      if (button) {e.stopPropagation(); show(button);}
    });
    list.addEventListener('dblclick',e=>{
      // Chrome may select the nearest timestamp when clicking padding.
      // Respect word selection in the content and leave controls alone.
      if (isMobile() || list.classList.contains('selecting') || e.target.closest(controls) ||
          (!e.target.matches('.msg-bubble,.msg-row,.msg-footer,.space-meta') && window.getSelection()?.toString())) return;
      const row = e.target.closest('.msg-row');
      if (row) reply(row);
    });
    list.addEventListener('contextmenu',e=>{
      const button = target(e);
      if (!button) return;
      e.preventDefault();
      const touch = !!press || e.pointerType==='touch';
      cancel();
      show(button,e.clientX || e.clientY ? at(e.clientX,e.clientY) : null,touch);
    });
    list.addEventListener('pointerdown',e=>{
      cancel();
      if (e.pointerType !== 'touch' || !e.isPrimary) return;
      const button = target(e);
      if (!button) return;
      const x = e.clientX, y = e.clientY;
      press = {x,y,timer:setTimeout(()=>{
        if (button.isConnected && !window.getSelection()?.toString()) show(button,at(x,y),true);
        cancel();
      },480)};
    },{passive:true});
    list.addEventListener('pointermove',e=>{
      if (press && Math.hypot(e.clientX-press.x,e.clientY-press.y)>9) cancel();
    },{passive:true});
    for (const type of ['pointercancel','pointerup','scroll','dragstart']) list.addEventListener(type,cancel,{passive:true});
  }

  const title = $('destination-title'), preview = $('destination-preview'), query = $('destination-query');
  const list = $('destination-list'), archived = $('destination-archived'), feedback = $('destination-feedback');
  const independent = $('destination-copy'), note = $('destination-note'), form = $('destination-create');
  const submit = $('destination-confirm'), cancel = $('destination-cancel'), close = $('destination-close');
  const name = $('destination-name'), icon = $('destination-icon'), hashtag = $('destination-hashtag');
  const verbs = {save:'Save',copy:'Copy',move:'Move',delete:'Delete'};
  let filterTimer;

  function update() {
    const {operation,choices,creating,jobs} = session, count = choices.size;
    const deleting = operation === 'delete', routing = operation === 'route';
    title.textContent = creating ? 'New space' : routing ? 'Link hashtag' : deleting ? 'Delete permanently?' : verbs[operation]+' to Space';
    hashtag.hidden = routing;
    archived.closest('label').hidden = routing;
    $('destination-picker').hidden = !!(deleting || creating || jobs);
    form.hidden = !creating;
    cancel.textContent = jobs ? 'Close' : 'Cancel';
    submit.classList.toggle('destructive',deleting);
    submit.textContent = jobs ? 'Retry failed' : creating ? 'Create space' : deleting ? 'Delete permanently'
      : routing ? 'Link and save' : verbs[operation]+' to '+count+(count===1?' space':' spaces');
    submit.disabled = busy || (!jobs && !deleting && (creating ? !name.value.trim() : !count || (operation==='move' && count!==1)));
    close.disabled = cancel.disabled = name.disabled = icon.disabled = hashtag.disabled = busy;
    position();
  }
  function status(message) {
    feedback.textContent = message;
    feedback.hidden = !message;
  }
  function choose(space,yes) {
    if (session.operation === 'move' || session.operation === 'route') session.choices.clear();
    if (yes) session.choices.set(space.id,space);
    else session.choices.delete(space.id);
    update();
  }
  function option(space) {
    const row = node('label','destination-row'), box = node('input');
    box.type = session.operation === 'move' || session.operation === 'route' ? 'radio' : 'checkbox';
    box.name = 'destination';
    box.value = space.id;
    box.checked = session.choices.has(space.id);
    box.onchange = ()=>choose(space,box.checked);
    const icon = node('span','space-avatar',space.icon || (space.id==='inbox'?'↓':Array.from(space.name)[0]));
    icon.setAttribute('aria-hidden','true');
    row.append(icon,node('span','destination-label',space.name));
    const info = [space.pinned?'Pinned':space.recent?'Recent':'',space.archived?'Archived':''].filter(Boolean);
    if (info.length) row.append(node('small','',info.join(' · ')));
    row.append(box);
    return row;
  }
  async function load(offset=0) {
    const s = session;
    if (!s || s.jobs || s.creating) return;
    const request = ++s.request;
    const exclude = s.operation === 'move' ? s.source.space_id : '';
    const params = new URLSearchParams({q:query.value,archived:archived.checked?'1':'0',exclude,offset});
    if (s.operation==='route') params.set('unassigned','1');
    const current = ()=>session === s && s.request === request && !s.jobs;
    list.setAttribute('aria-busy','true');
    try {
      const result = await api('/destinations?'+params);
      if (!current()) return;
      if (!offset) {list.replaceChildren(); list.scrollTop = 0;}
      list.querySelector('button')?.remove();
      const seen = new Set([...list.querySelectorAll('input')].map(box=>box.value));
      for (const space of result.spaces) {
        if (!seen.has(space.id)) list.append(option(space));
        seen.add(space.id);
      }
      if (!seen.size) list.append(node('p','space-hint','No matching spaces'));
      if (result.more) {
        const more = node('button','btn-ghost','More spaces');
        more.onclick = ()=>load(offset+result.spaces.length);
        list.append(more);
      }
      const inbox = [...seen].indexOf('inbox');
      $('destination-inbox').hidden = s.operation==='route' || exclude==='inbox' || (inbox>=0 && inbox<4) || !!query.value;
    } catch {
      if (!current()) return;
      const retry = node('button','btn-ghost','Could not load spaces. Retry');
      retry.onclick = ()=>load();
      list.replaceChildren(retry);
    } finally {
      if (current()) list.removeAttribute('aria-busy');
    }
  }
  function creating(on) {
    session.creating = on;
    if (on) form.reset();
    status('');
    update();
    if (on) {
      name.focus({preventScroll:true});
    } else {
      $('destination-new').focus({preventScroll:true});
      load();
    }
  }
  async function create() {
    if (!form.reportValidity() || !name.value.trim()) return;
    const s = session;
    const body = {action:'create-space',name:name.value.trim(),icon:icon.value.trim()};
    if (!hashtag.hidden && hashtag.value.trim()) body.hashtag=hashtag.value.trim();
    const signature = JSON.stringify(body);
    if (s.create?.signature !== signature) s.create = {key:operation(),signature};
    busy = true;
    status('Creating space…');
    update();
    try {
      const {id} = await post(body,s.create.key);
      s.create = null;
      choose({id,name:body.name},true);
      query.value = body.name;
      creating(false);
    } catch (err) {
      status(err.status ? err.message : 'Creation unconfirmed. Retry with the same name.');
    } finally {
      busy = false;
      update();
    }
  }

  function plan(s) {
    if (s.operation==='route') {
      const [space]=s.choices.values();
      return [{key:operation(),space,body:{action:'link-hashtag',space_id:space.id,...s.source}}];
    }
    const batch=part=>({action:'batch',operation:part.operation,...part.source,items:part.items});
    if (s.operation === 'delete') return [{key:operation(),body:{...batch(s),confirm:s.source.space_id}}];
    // A selection in All Pins can span several conversations and spaces.
    // Each existing source/destination pair has its own durable retry token.
    return [...s.choices.values()].flatMap(space=>(s.parts || [s]).map(part=>{
      const body={...batch(part),destination:space.id};
      if (part.operation==='save') Object.assign(body,{note:note.value,independent:part.group || independent.checked});
      return {key:operation(),space,body,labels:part.labels};
    }));
  }
  async function commit() {
    if (!session || busy || submit.disabled) return;
    if (session.creating) return create();
    const s = session;
    // Freeze choices, versions and tokens from the first confirmation. Each
    // failed destination can be retried even after a response was lost.
    if (!s.jobs) {
      const jobs = plan(s);
      if (jobs.some(job=>new Blob([JSON.stringify(job.body)]).size>32768)) {
        status('Shorten the note or select fewer items to fit the archive request limit.');
        return;
      }
      s.jobs = jobs;
    }
    busy = true;
    update();
    const errors = [];
    for (const [index,job] of s.jobs.entries()) {
      if (job.complete) continue;
      status('Working… '+(index+1)+' of '+s.jobs.length);
      const prefix = job.space ? job.space.name+' · ' : '';
      try {
        const {results,id} = await post(job.body,job.key);
        job.complete = true;
        if (s.operation==='route') { job.saved=!!id; continue; }
        for (const [i,r] of results.entries()) {
          if (r.id) {
            job.saved = true;
            if (r.stage === 'capture') s.pending = true;
          } else {
            job.complete = false;
            const label = job.labels?.[i] || s.labels?.[i];
            errors.push(prefix+'Item '+(i+1)+(label ? ' · '+label.slice(0,54) : '')+' — '+r.error);
          }
        }
      } catch (err) {
        job.complete = false;
        errors.push(prefix+(err.status ? err.message : 'Result unconfirmed. Reconnect and retry.'));
      }
    }
    busy = false;
    if (errors.length) {
      preview.textContent = 'Some items could not be confirmed. Retrying will keep successful entries.';
      status(errors.join('\n'));
      update();
      submit.focus({preventScroll:true});
      return;
    }
    const first = s.jobs[0].space;
    dismiss();
    const verb = {save:'Saved',copy:'Copied',move:'Moved',delete:'Deleted',route:'Hashtag linked'}[s.operation];
    const where = first ? ' to '+(s.choices.size===1 ? first.name : s.choices.size+' spaces') : '';
    toast(verb+where+(s.pending?' · Copy pending':''),first ? ()=>openSpace(first.id) : null);
  }
  function pick({operation,items,source,group=false,labels=[],done,spaceName,parts}) {
    if (opened() || !items.length) return;
    session = {operation,items,source,group,labels,done,parts,choices:new Map(),request:0};
    const count = items.length, saving = operation === 'save', deleting = operation === 'delete';
    preview.textContent = operation==='route' ? `Choose a space without a hashtag. Save this message and any linked album items there once. Future notes starting with ${source.hashtag} go there too.`
      : deleting ? 'Permanently delete '+count+(count===1?' entry':' entries')+' from “'+spaceName+'”? This cannot be undone.'
      : count === 1 ? labels[0]?.slice(0,140) || (saving?'Message':'Entry')
      : parts ? count+' selected items'+(saving && parts.some(p=>p.operation==='copy')?' · Notes apply to messages only. Space entries are copied.':'')
      : count+(saving?' messages':' entries');
    query.value = note.value = '';
    archived.checked = independent.checked = false;
    $('destination-save').hidden = !saving;
    $('destination-group').hidden = parts ? !parts.some(p=>p.group) : !group;
    $('destination-independent').hidden = parts ? !parts.some(p=>p.operation==='save' && !p.group) : group;
    $('destination-inbox').hidden = true;
    list.replaceChildren();
    status('');
    update();
    mark();
    picker.showModal();
    position();
    (deleting ? cancel : isMobile() ? close : query).focus({preventScroll:true});
    if (!deleting) load();
  }
  query.oninput = ()=>{
    session.request++;
    clearTimeout(filterTimer);
    filterTimer = setTimeout(()=>load(),120);
  };
  archived.onchange = ()=>load();
  $('destination-inbox').onclick = ()=>{query.value = 'Inbox'; load();};
  $('destination-new').onclick = ()=>creating(true);
  form.onsubmit = e=>{e.preventDefault(); commit();};
  form.onkeydown = e=>{
    if (e.key==='Enter' && !e.isComposing && !e.repeat) {
      e.preventDefault();
      commit();
    }
  };
  name.oninput = update;
  close.onclick = cancel.onclick = dismiss;
  submit.onclick = commit;
  return {bind,pick,back,opened,api,post,operation,mark};
};
