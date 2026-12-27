// Pages own preferences and audio activation; a single origin-scoped worker
// arbitrates native notifications for every open window of this archive.
window.archiveDesktopAlerts=function({view,open}){
  const $=id=>document.getElementById(id),desktop=$('desktop-alert-opt'),sound=$('desktop-sound-opt'),note=$('desktop-alert-note');
  const base=document.title,secure=window.isSecureContext&&'serviceWorker' in navigator;
  const enabled=k=>localStorage.getItem('wa.alert.'+k)==='yes';
  const prefs=()=>({desktop:enabled('desktop')&&window.Notification?.permission==='granted',sound:enabled('sound')});
  let registration,ctx,fault='',prefVersion=0;const posted=new Set();
  function worker(){if(!secure)return Promise.resolve(null);return registration ||= navigator.serviceWorker.register('/notification-worker.js').then(()=>navigator.serviceWorker.ready).then(r=>r.active).catch(()=>{registration=null;fault='This browser could not start notifications.';paint();return null;});}
  const send=async m=>(await worker())?.postMessage(m);
  function paint(){desktop.checked=prefs().desktop;sound.checked=enabled('sound');desktop.disabled=!secure||!window.Notification;sound.disabled=!secure||!(window.AudioContext||window.webkitAudioContext);
    note.textContent=!secure?'Desktop alerts need HTTPS or localhost. The tab’s unread count still works.':fault||(!window.Notification?'Native notifications are unavailable in this browser.':Notification.permission==='denied'?'Notifications are blocked. Allow them in the browser’s site settings.':desktop.checked?'Notifications are enabled for this browser.':'Enable desktop notifications to allow native alerts.')+(sound.checked&&ctx?.state!=='running'?' Click inside this tab to enable sound.':'');}
  function unlock(){if(!secure||!enabled('sound'))return;try{ctx ||= new (window.AudioContext||window.webkitAudioContext)();if(ctx.state!=='running')ctx.resume().then(()=>{paint();if(ctx.state==='running')send({type:'audio-ready'});}).catch(()=>{});else send({type:'audio-ready'});}catch{} }
  function chime(){if(!enabled('sound')||ctx?.state!=='running')return;const o=ctx.createOscillator(),g=ctx.createGain(),t=ctx.currentTime;o.frequency.value=660;g.gain.setValueAtTime(.001,t);g.gain.exponentialRampToValueAtTime(.07,t+.016);g.gain.exponentialRampToValueAtTime(.001,t+.17);o.connect(g).connect(ctx.destination);o.start(t);o.stop(t+.18);o.onended=()=>{o.disconnect();g.disconnect();};}
  desktop.onchange=async()=>{const v=++prefVersion;let yes=desktop.checked;fault='';try{if(yes&&Notification.permission!=='granted')yes=(await Notification.requestPermission())==='granted';}catch{yes=false;fault='Permission could not be requested. Check site settings.';}if(v!==prefVersion)return;localStorage.setItem('wa.alert.desktop',yes?'yes':'no');if(yes)worker();else if(registration)send({type:'dismiss-all'});paint();};
  sound.onchange=()=>{localStorage.setItem('wa.alert.sound',sound.checked?'yes':'no');if(sound.checked)unlock();paint();};
  const gesture=()=>{if(ctx?.state!=='running')unlock();};window.addEventListener('pointerdown',gesture,{passive:true});window.addEventListener('keydown',gesture);
  window.addEventListener('storage',e=>{if(!e.key||e.key.startsWith('wa.alert.')){prefVersion++;paint();}});window.addEventListener('focus',paint);
  const appView=id=>!document.hidden&&document.hasFocus()&&view()===id;
  function launch(d){if(d&&typeof d.chat==='string'&&typeof d.instance==='string'&&typeof d.id==='string')open(d).catch(()=>{});}
  if(secure)navigator.serviceWorker.addEventListener('message',e=>{const m=e.data||{};
    if(m.type==='alert-probe')e.ports[0]?.postMessage({viewing:appView(m.chat),...prefs(),audio:ctx?.state==='running'});
    else if(m.type==='alert-sound'&&!appView(m.chat))chime();else if(m.type==='alert-open')launch(m.target);});
  function dismiss(id){if(posted.delete(id)&&registration)send({type:'dismiss',chat:id});}
  function delta(items){for(const {row,alert} of items){if(row.is_group||row.archived_at||!row.unread_count){dismiss(row.chat_id);continue;}
      const p=prefs();if(!alert||!secure||(!p.desktop&&!p.sound)||row.incarnation!==alert.instance)continue;
      posted.add(row.chat_id);if(posted.size>128)posted.delete(posted.values().next().value);
      send({type:'direct-arrival',chat:row.chat_id,name:row.display_name,instance:row.incarnation,id:alert.id,stamp:alert.stamp,body:alert.body,audio:ctx?.state==='running',viewing:appView(row.chat_id),...p});}}
  function boot(){paint();if(secure&&(enabled('sound')||enabled('desktop')))worker();const u=new URL(location.href);if(u.hash.startsWith('#direct-alert?')){const q=new URLSearchParams(u.hash.slice(14));history.replaceState(history.state,'',u.pathname+u.search);launch(Object.fromEntries(q));}}
  return {boot,delta,dismiss,title(n){if(Number.isSafeInteger(n)&&n>=0){const t=n?`(${n}) ${base}`:base;if(document.title!==t)document.title=t;}}};
};
