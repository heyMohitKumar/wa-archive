// One bounded page per visited section. Only one list is mounted. An inactive
// page receives data changes, never DOM updates, avatar work or refill requests.
window.makeInboxSidebar=function({state,root,avatars,tick,initials,color,time,header,special,inline,toast,drafted}){
 const max=50,views=new Map();
 function page(section){
   if(!views.has(section))views.set(section,{section,filter:'all',rows:new Map(),nodes:new Map(),
     host:document.createElement('div'),starts:[null],next:false,ready:false,scroll:0});
   return views.get(section);
 }
 let view=page('chats'),mounted=null,loading=null,refill=0,searchMode=false;
 const $=id=>document.getElementById(id),compare=(a,b)=>b.pinned_at-a.pinned_at||b.last_message_ts-a.last_message_ts||(a.chat_id<b.chat_id?1:a.chat_id===b.chat_id?0:-1);
 const owner=c=>c.is_group?'groups':'chats';
 function matches(v,c){
   if(owner(c)!==v.section||!!c.archived_at!==(v.filter==='archived'))return false;
   switch(v.filter){
     case 'unread':return c.unread_count>0;
     case 'media':return c.saved_media_count>0;
     case 'contacts':return !c.chat_id.endsWith('@lid');
     case 'lid':return c.chat_id.endsWith('@lid');
     default:return true;
   }
 }
 const tuple=c=>[c.pinned_at,c.last_message_ts,c.chat_id];
 const encode=c=>{const bytes=new TextEncoder().encode(JSON.stringify(c));let bin='';for(const b of bytes)bin+=String.fromCharCode(b);return btoa(bin).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');};
 const below=(r,x)=>!x||compare(r,{pinned_at:x[0],last_message_ts:x[1],chat_id:x[2]})>0;
 const text=(n,s)=>{if(n.textContent!==s)n.textContent=s;};
 const visible=()=>state.primaryMode==='chats'&&!special();
 function build(c){const node=document.createElement('button');node.type='button';node.className='chat-item';node.dataset.chatId=c.chat_id;
   node.innerHTML='<span class="avatar"><span></span></span><span class="chat-item-body"><span class="chat-item-top"><span class="pin-indicator" role="img" aria-label="Pinned" hidden></span><span class="chat-item-name"></span><span class="chat-item-time"></span></span><span class="chat-item-bottom"><span class="chat-item-preview"></span><span class="chat-item-badges"><span class="unread-badge" aria-label="Unread messages" hidden></span><span class="mini-badge media" title="Saved files" hidden></span></span></span></span>';
   const q=s=>node.querySelector(s),av=q('.avatar');av.dataset.photo=c.chat_id;av.dataset.generation=c.incarnation;av.style.background=color(c.chat_id);
   const n={node,av,letters:av.firstChild,name:q('.chat-item-name'),pin:q('.pin-indicator'),time:q('.chat-item-time'),preview:q('.chat-item-preview'),badge:q('.unread-badge'),media:q('.mini-badge'),inc:c.incarnation};
   n.draft=document.createElement('span');n.draft.className='draft-mark';n.draft.textContent='Draft';
   n.preview.before(n.draft);
   view.nodes.set(c.chat_id,n);if(mounted===view)avatars.header(av);return n;}
 function drop(v,id){const n=v.nodes.get(id);if(n){avatars.unobserve(n.av);n.node.remove();v.nodes.delete(id);}}
 function detach(){
   if(!mounted)return;
   if(root.clientHeight)mounted.scroll=root.scrollTop;
   for(const n of mounted.nodes.values())avatars.unobserve(n.av);
   mounted.host.remove();
   mounted=null;
 }
 function paintReceipt(n,c){
   const phase=c.last_out!=null ? c.last_status : null;
   if(n.phase===phase)return;
   n.phase=phase;
   n.mark?.remove();
   n.mark=null;
   // Reuse the conversation's non-interactive SVG. A missing receipt is
   // common in imported history; it provides no evidence of delivery.
   if(Number.isInteger(phase)&&phase>=0&&phase<=5){
     n.preview.insertAdjacentHTML('beforebegin',tick(phase,c.is_group,false));
     n.mark=n.preview.previousElementSibling;
     if(phase===0)n.mark.classList.add('failed');
   }
 }
 // Only keep patches while a page is in flight. An older page response must
 // neither lose a receipt nor attach it to a later message in the same second.
 function receipt(p){
   loading?.receipts.set(p.chat_id,p);
   for(const v of views.values()){
     const c=v.rows.get(p.chat_id);
     if(c)applyReceipt(v,c,p);
   }
 }
 function applyReceipt(v,c,p){
   const phase=p.last_status;
   if(!c||c.incarnation!==p.incarnation||c.last_out==null||c.last_out!==p.last_out||
       !Number.isInteger(phase)||phase<0||phase>5)return;
   const old=c.last_status;
   if(old!=null && !(phase===0 ? old>0 && old<3 : old===0 ? phase>=3 : phase>old))return;
   c.last_status=phase;
   const n=v.nodes.get(c.chat_id);
   if(mounted===v&&visible()&&n?.last===c)paintReceipt(n,c);
 }
 function controls(){
   const hidden=!visible();
   $('inbox-pages').toggleAttribute('hidden',hidden);
   $('inbox-previous').toggleAttribute('disabled',view.starts.length===1||!!loading);
   $('inbox-next').toggleAttribute('disabled',!view.next||!!loading);
   text($('inbox-page'),`Page ${view.starts.length}`);
   $('chat-filter-bar').classList.toggle('hidden',hidden);
 }
 function paint(){
   const {rows,nodes,host}=view,list=[...rows.values()].sort(compare);
   state.chats=list;
   controls();
   if(special()){if(!searchMode){detach();searchMode=true;inline();}return;}
   if(state.primaryMode==='vault')return;
   if(searchMode){root.replaceChildren();searchMode=false;}
   for(const [id,n] of nodes)if(rows.get(id)?.incarnation!==n.inc)drop(view,id);
   if(list.length)view.empty?.remove();
   let at=host.firstElementChild;
   for(const c of list){const n=nodes.get(c.chat_id)||build(c);
      n.draft.hidden=!drafted(c);
      if(n.last!==c){
        if(c.is_group){
          if(!n.letters.firstElementChild)n.letters.innerHTML='<svg class="group-placeholder" width="21" height="21" aria-label="Group" role="img"><use href="#group-glyph"/></svg>';
        }else text(n.letters,initials(c.display_name,false));
        text(n.name,c.display_name||c.chat_id);
        n.pin.toggleAttribute('hidden',!c.pinned_at);
        text(n.time,time(c.last_message_ts));
        text(n.preview,c.last_message_preview||'No messages');
        n.badge.toggleAttribute('hidden',!c.unread_count);text(n.badge,String(c.unread_count));
        n.media.toggleAttribute('hidden',!c.saved_media_count);text(n.media,String(c.saved_media_count));
        n.last=c;
      }
     paintReceipt(n,c);
     n.node.classList.toggle('active',state.activeChat?.chat_id===c.chat_id);
     if(n.node!==at)host.insertBefore(n.node,at);
     at=n.node.nextElementSibling;
   }
   if(!list.length){
     if(!view.empty){view.empty=document.createElement('p');view.empty.className='inbox-empty';}
     const what=view.section==='groups'?'groups':'chats';
     text(view.empty,loading?`Loading ${what}…`:!view.ready?`Could not load ${what}. Select the section to retry.`:
       view.filter==='archived'?`No archived ${what}.`:view.filter==='unread'?`No unread ${what}.`:`No ${what} in this view.`);
     if(!view.empty.parentNode)host.append(view.empty);
   }
   if(!mounted){
     root.replaceChildren(host);mounted=view;
     for(const n of nodes.values())if(!n.av.querySelector('img'))avatars.header(n.av);
     view.restore=true;
     restoreScroll();
   }
 }
 function restoreScroll(){
   if(mounted?.restore&&root.clientHeight){
     root.scrollTop=mounted.scroll;
     mounted.restore=false;
   }
 }
 function saveScroll(){
   if(mounted&&root.clientHeight)mounted.scroll=root.scrollTop;
 }
 function updateHeader(c){
   if(state.activeChat?.chat_id===c.chat_id && state.activeChat.incarnation===c.incarnation){state.activeChat=c;header();}
 }
 function apply(v,c){
   const {rows,starts}=v,had=rows.delete(c.chat_id);
   if(!matches(v,c)||!below(c,starts.at(-1)))return had;
   rows.set(c.chat_id,c);
   if(rows.size>max){
     const oldest=[...rows.values()].sort(compare).at(-1);
     rows.delete(oldest.chat_id);v.next=true;return had||oldest.chat_id!==c.chat_id;
   }
   return true;
 }
 function fillGap(){
   if(loading||refill||!view.ready||!visible())return;
   if(!view.rows.size&&view.starts.length>1){
     refill=setTimeout(()=>{refill=0;load(view.starts.slice(0,-1));},90);
     return;
   }else if(!view.next||view.rows.size>=max)return;
   refill=setTimeout(()=>{refill=0;load();},90);
 }
 function delta(items){
   let affected=false;
   for(const {row:c} of items){
     updateHeader(c);
     const v=views.get(owner(c));
     if(!v)continue;
     if(v===view)loading?.overlay.set(c.chat_id,c);
     if(apply(v,c)&&v===view)affected=true;
   }
   if(affected&&visible()){paint();fillGap();}
 }
 function cancel(){
   clearTimeout(refill);refill=0;
   loading?.controller.abort();loading=null;
 }
 async function load(starts=view.starts){
   cancel();
   const v=view,req=loading={starts,controller:new AbortController(),overlay:new Map(),receipts:new Map()};
   const args=new URLSearchParams({section:v.section,filter:v.filter,limit:max});
   if(starts.at(-1))args.set('before',encode(starts.at(-1)));
   controls();
   try{
     const r=await fetch('/api/chats?'+args,{signal:req.controller.signal});
     if(!r.ok)throw Error();
     const data=await r.json();if(loading!==req)return;
     if(!Array.isArray(data)||data.some(c=>!matches(v,c)))throw Error();
     // Commit page position only after a successful response. A failed or
     // cancelled turn must leave the current rows and cursor together.
     if(starts!==v.starts){v.starts=starts;v.scroll=root.scrollTop=0;}
     v.rows.clear();v.next=!!r.headers.get('X-Next-Cursor');
     for(const c of data){v.rows.set(c.chat_id,c);if(!req.overlay.has(c.chat_id))updateHeader(c);}
     for(const [id,c] of req.overlay){if(c)apply(v,c);else v.rows.delete(id);}
     for(const [id,p] of req.receipts){const c=v.rows.get(id);if(c)applyReceipt(v,c,p);}
     v.ready=true;req.success=true;
   }catch{
     if(loading===req){
       if(starts===v.starts)v.ready=false;
       toast('Could not load conversations.');
     }
   }finally{
     if(loading===req){loading=null;paint();if(req.success)fillGap();}
   }
 }
 function choose(section,filter){
   const target=page(section);
   if(target!==view){
     if(loading?.starts===view.starts)view.ready=false;
     cancel();detach();view=target;
   }
   if(filter&&filter!==view.filter){
     cancel();view.filter=filter;view.ready=false;
     view.starts=[null];view.next=false;view.scroll=root.scrollTop=0;
     for(const [id,c] of view.rows)if(!matches(view,c))view.rows.delete(id);
   }
   if(!view.ready&&!loading)load();
   else fillGap();
 }
 function invalidate(){
   for(const v of views.values())if(v!==view)v.ready=false;
 }
 function forget(id){
   loading?.overlay.set(id,null);loading?.receipts.delete(id);
   for(const v of views.values()){
     const had=v.rows.delete(id);drop(v,id);
     if(had&&v===view){paint();fillGap();}
   }
 }
 function turn(forward){
   if(loading||refill)return;
   if(forward){
     if(view.next&&state.chats.length)load([...view.starts,tuple(state.chats.at(-1))]);
   }else if(view.starts.length>1)load(view.starts.slice(0,-1));
 }
 $('inbox-next').onclick=()=>turn(true);
 $('inbox-previous').onclick=()=>turn(false);
 return {get section(){return view.section;},get filter(){return view.filter;},
   load,choose,invalidate,delta,receipt,forget,saveScroll,restoreScroll,paint,
   render(){if(special()&&searchMode)inline();else{paint();fillGap();}}};
};
