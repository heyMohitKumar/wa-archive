import {jidNormalizedUser} from '@whiskeysockets/baileys';

const labels={Photos:'Photo',Documents:'Document',Videos:'Video',Audio:'Audio','Voice Notes':'Voice note',Stickers:'Sticker'};
export function notificationPreview(text,category){return (String(text||'').slice(0,640).replace(/\s+/g,' ').trim() || `[${labels[category]||'Message'}]`).slice(0,160);}

// The Baileys event buffer may combine append and notify upserts and lose
// requestId on recovery. Require evidence of a fresh peer stanza as well as a
// first SQLite insert. Nothing is replayed to a reconnecting browser.
export function liveArrivals(self,now=Date.now){const seen=new Map();let ready=false,since=0;
  const slot=(peer,id)=>jidNormalizedUser(peer)+'/'+id;
  return {ready(on){if(on&&!ready)since=Math.floor(now()/1000);ready=on;if(!on)seen.clear();},frame(node){const a=node?.attrs;if(!ready||!a?.id||!a.from||Object.hasOwn(a,'offline')||a.category==='peer'||a.recipient||a.participant||a.edit||self(a.from)||!/@(?:lid|s\.whatsapp\.net|bot)$/.test(a.from))return;
      if(!Array.isArray(node.content)||!node.content.some(c=>c.tag==='enc'||c.tag==='plaintext')||node.content.some(c=>Number(c.attrs?.count)>0 || c.tag==='bot'&&c.attrs?.edit || /@(?:g\.us|broadcast|newsletter)$/.test(c.attrs?.target_chat_jid||'')))return;
      const k=slot(a.from,a.id);seen.set(k,now());if(seen.size>512)seen.delete(seen.keys().next().value);},
    take(upsert,m){if(!ready||!m?.key?.remoteJid||!m.key.id)return false;
      const k=slot(m.key.remoteJid,m.key.id),t=seen.get(k);seen.delete(k);if(t===undefined||now()-t>=120000||upsert.type!=='notify'||upsert.requestId||m.key.fromMe!==false||m.messageStubType||!(Number(m.messageTimestamp)>=since))return false;
      let n=m.message;for(let i=0;n&&i<12;i++){if(n.protocolMessage||n.editedMessage||n.placeholderMessage)return false;n=n.ephemeralMessage?.message||n.viewOnceMessage?.message||n.viewOnceMessageV2?.message||n.associatedChildMessage?.message||n.botInvokeMessage?.message;}
      return !n;}};
}
