import {getContentType,jidNormalizedUser,isJidBot,normalizeMessageContent} from '@whiskeysockets/baileys';

export function botAddress(jid){if(typeof jid!=='string')return false;const j=jidNormalizedUser(jid);return j.endsWith('@bot') || isJidBot(j.replace(/@s\.whatsapp\.net$/,'@c.us'));}
// Only complementary address namespaces can describe the same remote peer.
export function peerAlternate(k,self){const peer=jidNormalizedUser(k.remoteJid);if(botAddress(peer)||!/@(?:lid|s\.whatsapp\.net)$/.test(peer))return null;
  const candidates=k.fromMe?[k.remoteJidAlt]:[k.remoteJidAlt,k.senderPn,k.senderLid];for(const a of candidates){if(typeof a!=='string')continue;const alt=jidNormalizedUser(a);if(self(alt)!==self(peer))continue;
    if(peer.endsWith('@lid')&&alt.endsWith('@s.whatsapp.net')||peer.endsWith('@s.whatsapp.net')&&alt.endsWith('@lid'))return alt;
  }return null;}
export function unwrap(raw){let n=normalizeMessageContent(raw);for(let i=0;i<5&&n;i++){const inner=n.botInvokeMessage?.message||n.botTaskMessage?.message||n.botForwardedMessage?.message||n.deviceSentMessage?.message;if(!inner)break;n=normalizeMessageContent(inner);}return n;}
export function richText(r){const out=[];let left=65536;const add=v=>{if(typeof v!=='string'||!v.trim()||left<=0)return;const s=v.slice(0,left);out.push(s);left-=s.length+2;};
  for(const s of (r?.submessages||[]).slice(0,256)){if(!s||left<=0)break;if(s.messageText)add(s.messageText);
    if(s.codeMetadata){let code='';for(const b of (s.codeMetadata.codeBlocks||[]).slice(0,2048)){if(code.length>=left)break;if(typeof b?.codeContent==='string')code+=b.codeContent.slice(0,left-code.length);}add(code);}
    if(s.tableMetadata){add(s.tableMetadata.title);for(const row of (s.tableMetadata.rows||[]).slice(0,128))add((row.items||[]).slice(0,32).map(x=>x.slice(0,1024)).join(' | '));}
    add(s.imageMetadata?.imageText);add(s.latexMetadata?.text);if(!s.latexMetadata?.text)for(const e of (s.latexMetadata?.expressions||[]).slice(0,32))add(e.latexExpression);
    for(const a of (s.mapMetadata?.annotations||[]).slice(0,32)){add(a.title);add(a.body);}
    for(const i of (s.contentItemsMetadata?.itemsMetadata||[]).slice(0,32))add(i.reelItem?.title);
  }return out.join('\n\n').trim();}
export function editText(raw){const n=unwrap(raw),t=getContentType(n||{});if(t==='richResponseMessage')return richText(n[t])||undefined;return t==='conversation'?n.conversation:t==='extendedTextMessage'?n[t]?.text:n?.[t]?.caption;}
export function aiEvidence(message){const n=unwrap(message);return !!(n?.richResponseMessage || n?.messageContextInfo?.botMetadata?.personaId);}
