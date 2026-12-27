// No fetch handler, asset cache, push subscription, heartbeat or extra SSE stream.
self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
const tag=id=>'wa-direct:'+id,windows=async()=>(await clients.matchAll({type:'window',includeUncontrolled:true})).filter(c=>['/','/index.html'].includes(new URL(c.url).pathname));
let dbPromise,queue=Promise.resolve(),audioClient='';const recent=new Map(),lanes=new Map();
function ledger(){return dbPromise ||= new Promise((resolve,reject)=>{const q=indexedDB.open('wa-direct-alerts',1);q.onupgradeneeded=()=>q.result.createObjectStore('claims').createIndex('age','time');q.onsuccess=()=>resolve(q.result);q.onerror=()=>{dbPromise=null;reject(q.error);};});}
// A sleeping worker may restart between two tabs receiving the same SSE item.
// Claims contain only generation, numeric ordering and times; expire old entries.
async function claim(m){const db=await ledger();return new Promise((resolve,reject)=>{const tx=db.transaction('claims','readwrite'),s=tx.objectStore('claims'),q=s.get(m.instance),now=Date.now();let result=null;
    q.onsuccess=()=>{const old=q.result;if(old&&old.stamp>=m.stamp)return;const ring=!m.suppressed&&(!old||now-old.rang>=4000);result={ring};s.put({stamp:m.stamp,time:now,rang:ring?now:old?.rang||0},m.instance);
      const expired=s.index('age').openCursor(IDBKeyRange.upperBound(now-86400000));expired.onsuccess=()=>{const c=expired.result;if(c){c.delete();c.continue();}};};tx.oncomplete=()=>resolve(result);tx.onerror=tx.onabort=()=>reject(tx.error);});}
function probe(client,chat){return new Promise(resolve=>{const ch=new MessageChannel();const done=value=>{clearTimeout(t);ch.port1.close();resolve(value);},t=setTimeout(()=>done(null),600);ch.port1.onmessage=e=>done(e.data);try{client.postMessage({type:'alert-probe',chat},[ch.port2]);}catch{done(null);}});}
async function deliver(m,sourceId,lane){const cached=recent.get(m.instance);if(cached>=m.stamp)return;
  const pages=await windows(),front=pages.filter(p=>p.focused&&p.visibilityState==='visible'),info=await Promise.all(front.map(p=>probe(p,m.chat)));
  const source=pages.find(p=>p.id===sourceId),settings=info[0];m.suppressed=m.viewing||info.some(v=>v?.viewing)||lane.cancelled;
  const won=await claim(m);if(!won)return;recent.set(m.instance,m.stamp);if(recent.size>128)recent.delete(recent.keys().next().value);
  if(m.suppressed||lane.cancelled)return;
  const opts=settings||m;
  if(opts.desktop&&Notification.permission==='granted')await self.registration.showNotification(m.name||'Direct message',{body:m.body,tag:tag(m.chat),renotify:false,silent:true,icon:'/api/profile-photo?cached=1&chat_id='+encodeURIComponent(m.chat)+'&g='+encodeURIComponent(m.instance),data:{chat:m.chat,id:m.id,instance:m.instance}});
  if(opts.sound&&won.ring){const client=front[info.findIndex(v=>v?.audio)]||pages.find(p=>p.id===audioClient)||(m.audio?source:null);client?.postMessage({type:'alert-sound',chat:m.chat});}}
self.addEventListener('message',e=>{const m=e.data||{},source=e.source;if(!source?.id)return;
  if(m.type==='audio-ready'){audioClient=source.id;return;}
  if(m.type==='dismiss'||m.type==='dismiss-all'){for(const l of lanes.values())if(m.type==='dismiss-all'||l.chat===m.chat)l.cancelled=true;
    queue=queue.then(async()=>{for(const n of await self.registration.getNotifications(m.type==='dismiss'?{tag:tag(m.chat)}:{}))if(n.tag.startsWith('wa-direct:'))n.close();}).catch(()=>{});e.waitUntil(queue);return;}
  if(m.type!=='direct-arrival'||typeof m.chat!=='string'||!/@(?:s\.whatsapp\.net|lid|bot)$/.test(m.chat)||typeof m.instance!=='string'||!Number.isSafeInteger(m.stamp)||recent.get(m.instance)>=m.stamp)return;
  let lane=lanes.get(m.instance);if(lane&&!lane.cancelled){if(m.stamp>lane.latest.stamp){lane.latest=m;lane.source=source.id;}else if(m.stamp===lane.latest.stamp&&m.viewing)lane.latest.viewing=true;e.waitUntil(lane.work);return;}
  lane={latest:m,chat:m.chat,source:source.id};lanes.set(m.instance,lane);
  lane.work=queue=queue.then(async()=>{let item;do{item=lane.latest;await deliver(item,lane.source,lane);}while(!lane.cancelled&&lane.latest!==item);}).catch(()=>{}).finally(()=>{if(lanes.get(m.instance)===lane)lanes.delete(m.instance);});e.waitUntil(lane.work);});
self.addEventListener('notificationclick',e=>{const target=e.notification.data;e.notification.close();if(!target?.chat)return;e.waitUntil((async()=>{const pages=await windows(),p=pages.find(p=>p.focused)||pages[0];if(p){try{await p.focus();}catch{}try{p.postMessage({type:'alert-open',target});return;}catch{}}
  await clients.openWindow('/#direct-alert?'+new URLSearchParams(target));})());});
