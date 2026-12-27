// rc14 discards the recipient on phone-to-bot echoes and uses senderAlt as the
// peer alias. Fix at decode time, before Baileys persists a PN/LID mapping.
// Install only on the exact reviewed sources; never patch an unknown upgrade.
import fs from 'node:fs';import {createHash} from 'node:crypto';import {fileURLToPath} from 'node:url';
const root=new URL('./node_modules/@whiskeysockets/baileys/',import.meta.url);
const specs=[['lib/Utils/decode-wa-message.js','ddd2f90e538b509e83a80a3e5198feced0337240885f0abf75c7352a34afe7cc',[
  ['if (recipient && !isJidMetaAI(recipient)) {','if (recipient && (!isJidMetaAI(recipient) || isMe(from) || isMeLid(from))) {'],
  ["else if (isJidGroup(from)) {",`else if (isJidMetaAI(from) && !stanza.content?.some?.(child => child.tag === 'enc')) {
        chatId = author = from;
        msgType = 'chat';
    }
    else if (isJidGroup(from)) {`],
  ["remoteJidAlt: !isJidGroup(chatId) ? addressingContext.senderAlt : undefined,",`remoteJidAlt: isJidGroup(chatId) || isJidMetaAI(chatId) ? undefined : fromMe && recipient ? addressingContext.recipientAlt : addressingContext.senderAlt,`],
  ['const decryptionJid = await getDecryptionJid(author, repository);',"const decryptionJid = tag === 'plaintext' ? author : await getDecryptionJid(author, repository);"],
  ['msg = msg.deviceSentMessage?.message || msg;',`const destination = msg.deviceSentMessage?.destinationJid;
                        const directEcho = isPnUser(fullMessage.key.remoteJid) || isLidUser(fullMessage.key.remoteJid);
                        const otherPeer = isJidMetaAI(destination) || (isPnUser(destination) && !areJidsSameUser(destination, meId)) || (isLidUser(destination) && !areJidsSameUser(destination, meLid));
                        if (directEcho && fullMessage.key.fromMe && !stanza.attrs.recipient && otherPeer) {
                            fullMessage.key.remoteJid = destination;
                            fullMessage.key.remoteJidAlt = undefined;
                        }
                        msg = msg.deviceSentMessage?.message || msg;`]
]],['lib/Socket/messages-recv.js','850445e6f9e076b1beb98034cbc5cf79562dfda26a44f5a874a84e3609bfd710',[
  ["if (encNode?.attrs.type === 'msmsg') {","if (encNode?.attrs.type === 'msmsg' || (encNode && node.attrs.from?.endsWith('@bot'))) {"],
  ["if (msg?.messageStubParameters?.[0] === MISSING_KEYS_ERROR_TEXT) {","if (msg.key.remoteJid?.endsWith('@bot') && msg.key.fromMe) { acked = true; await sendNode({ tag: 'receipt', attrs: { id: msg.key.id, to: node.attrs.from, recipient: msg.key.remoteJid, type: 'sender' } }); return sendMessageAck(node); }\n                    if (msg?.messageStubParameters?.[0] === MISSING_KEYS_ERROR_TEXT) {"],
  ["await sendReceipt(msg.key.remoteJid, participant, [msg.key.id], type);","await (msg.key.fromMe && msg.key.remoteJid?.endsWith('@bot') ? sendNode({ tag: 'receipt', attrs: { id: msg.key.id, to: node.attrs.from, recipient: msg.key.remoteJid, type: 'sender' } }) : sendReceipt(msg.key.remoteJid, participant, [msg.key.id], type));"],
  ["['notification', handleNotification]","['notification', handleNotification],\n        ['status', async (node) => { try { await sendMessageAck(node); } catch (error) { onUnexpectedError(error, 'acking status stanza'); } }]"],
  ["ws.on('CB:ack,class:message', (node) => {","ws.on('CB:status', async (node) => {\n        await processNode('status', node, 'acking status stanza', async (n) => { try { await sendMessageAck(n); } catch (error) { onUnexpectedError(error, 'acking status stanza'); } });\n    });\n    ws.on('CB:ack,class:message', (node) => {"]
]]];
const digest=s=>createHash('sha256').update(s).digest('hex');
const writes=[];for(const [rel,hash,edits] of specs){const file=fileURLToPath(new URL(rel,root)),live=fs.readFileSync(file,'utf8');let orig=live;
  if(digest(orig)!==hash){for(const [a,b] of [...edits].reverse())orig=orig.replace(b,a);if(digest(orig)!==hash)throw Error(`Unrecognized Baileys decoder: ${rel}. Review compatibility before upgrading.`);}
  let out=orig;for(const [a,b] of edits){if(out.split(a).length!==2)throw Error('Ambiguous patch: '+rel);out=out.replace(a,b);}if(out!==live)writes.push([file,out]);
}for(const [file,out] of writes){fs.writeFileSync(file+'.archive-next',out,{mode:fs.statSync(file).mode});fs.renameSync(file+'.archive-next',file);}
