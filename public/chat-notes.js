// Only this controller fetches private text. Sidebar rows, notifications,
// message results and the event stream never carry it.
window.archiveChatNotes = function({state,toast}) {
  const $=id=>document.getElementById('private-note'+id);
  const dialog=$(''), shortcut=$('-shortcut'), input=$('-input'), status=$('-status');
  const primary=$('-primary'), remove=$('-remove'), cancel=$('-cancel');
  const date=new Intl.DateTimeFormat('en-IN',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Kolkata'});
  let owner, note, mode, request=0, busy=false, loaded=false, stale=false;

  function paint() {
    shortcut.hidden=!note;
    const button=$('-open');
    if (button) button.textContent=!loaded?'Open note':note?'View note':'Add note';
    if (dialog.open && owner) $('-chat').textContent=state.activeChat?.display_name || owner.chat_id;
  }
  function display(action) {
    mode=action;
    const editing=mode==='edit', deleting=mode==='delete';
    $('-title').textContent=deleting?'Delete private note?':editing?(note?'Edit private note':'Add private note'):'Private note';
    $('-time').textContent=note?'Updated '+date.format(note.updated_at)+' IST':'Visible to anyone with archive access';
    $('-body').textContent=note?.body || '';
    $('-body').hidden=!note || editing;
    input.hidden=!editing;
    if (editing) input.value=note?.body || '';
    remove.hidden=editing || deleting || !note;
    cancel.hidden=!editing && !deleting;
    primary.textContent=deleting?'Delete permanently':editing?'Save note':note?'Edit':'Add note';
    primary.classList.toggle('destructive',deleting);
    stale=false;
    status.textContent=deleting?'This permanently removes the note from this conversation. This cannot be undone.':'';
    paint();
    if (!dialog.open) dialog.showModal();
    $('-chat').textContent=state.activeChat.display_name || owner.chat_id;
    (editing?input:deleting?cancel:primary).focus();
  }
  function close() {
    if (!busy) dialog.close();
  }
  dialog.onclose=()=>{
    input.value=$('-body').textContent=$('-chat').textContent='';
    status.textContent='';
    mode=null;
  };
  dialog.oncancel=event=>{if (busy) event.preventDefault();};
  dialog.onkeydown=event=>event.stopPropagation();
  $('-close').onclick=close;
  cancel.onclick=()=>note ? display('read') : close();
  remove.onclick=()=>display('delete');

  async function refresh(open=false) {
    if (!owner) return;
    const index=++request;
    try {
      const params=new URLSearchParams(owner);
      if (!open && !dialog.open) params.set('meta','1');
      const r=await fetch('/api/chat-note?'+params);
      if (!r.ok) throw Error();
      const data=await r.json();
      if (request!==index) return;
      const changed=note?.version!==data.note?.version;
      loaded=true;
      note=data.note;
      paint();
      if (open) display(note?'read':'edit');
      else if (dialog.open && !busy && changed) {
        if (mode==='read') {
          if (note) display('read');
          else { close(); toast('Private note deleted.'); }
        } else {
          stale=true;
          primary.textContent='Reload note';
          status.textContent='Note changed elsewhere. Reload replaces unsaved changes.';
        }
      }
    } catch {
      if (request===index && open) toast('Could not open private note. Reopen this conversation and try again.');
    }
  }
  shortcut.onclick=()=>refresh(true);
  document.getElementById('inspector-body').addEventListener('click',event=>{
    if (event.target.closest('#private-note-open')) refresh(true);
  });

  primary.onclick=async()=>{
    if (!owner || busy) return;
    if (stale) return refresh(true);
    if (mode==='read') return display('edit');
    const deleting=mode==='delete', target=owner;
    if (!deleting && !input.value.trim()) {
      status.textContent='Enter note text or cancel.';
      return;
    }
    busy=true;
    primary.disabled=cancel.disabled=remove.disabled=input.disabled=true;
    const body={...target,version:note?.version ?? null,...(deleting?
      {action:'delete',confirm:target.chat_id}:{action:'save',body:input.value})};
    try {
      const r=await fetch('/api/chat-note',{method:'POST',headers:{'Content-Type':'application/json',
        'X-Archive-Action':'chat-note'},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
      const data=await r.json();
      if (target!==owner) return;
      if (!r.ok) {
        if (r.status===409) {
          stale=true;
          primary.textContent='Reload note';
          status.textContent='Note changed elsewhere. Reload replaces unsaved changes.';
        } else status.textContent=data.error || 'Could not update the note.';
        return;
      }
      note=data.note;
      loaded=true;
      paint();
      dialog.close();
      toast(deleting?'Private note deleted':'Private note saved');
      refresh();
    } catch {
      if (target===owner) status.textContent='Update unconfirmed. Check the saved note before retrying.';
    } finally {
      busy=false;
      primary.disabled=cancel.disabled=remove.disabled=input.disabled=false;
    }
  };
  function select(chat) {
    if (owner && chat?.chat_id===owner.chat_id && chat.incarnation===owner.incarnation) return paint();
    ++request;
    if (dialog.open) dialog.close();
    owner=chat && {chat_id:chat.chat_id,incarnation:chat.incarnation};
    note=null;
    loaded=false;
    paint();
    if (owner) refresh();
  }
  return {select,paint,refresh:()=>refresh(),changed:event=>{
    if (event.chat_id===owner?.chat_id && event.incarnation===owner.incarnation) refresh();
  },back:()=>{if (!dialog.open) return false; close(); return true;}};
};
