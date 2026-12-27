import test from 'node:test';import assert from 'node:assert/strict';import {liveArrivals,notificationPreview} from '../direct-alerts.js';
test('only consume fresh, post-drain peer envelopes once; an upsert label alone is insufficient',()=>{
 const peer='123@s.whatsapp.net',own='456@s.whatsapp.net';let t=10000;const a=liveArrivals(x=>x===own,()=>t);
 const frame=(id,from=peer,more={})=>a.frame({attrs:{id,from,...more},content:[{tag:'enc',attrs:{type:'msg'}}]});const take=(id,r=peer,u={},me=false)=>a.take({type:'notify',...u},{key:{remoteJid:r,id,fromMe:me},messageTimestamp:Math.floor(t/1000),message:{conversation:'example'}});
 frame('a');a.ready(true);assert(!take('a'));frame('b',peer,{offline:'1'});assert(!take('b'));frame('g','123@g.us');assert(!take('g','123@g.us'));frame('s',own);assert(!take('s',own));frame('c');assert(!take('c',peer,{type:'append'}));frame('d');assert(!take('d',peer,{requestId:'old'}));frame('e');assert(!take('e',peer,{},true));frame('f');assert(take('f'));assert(!take('f'));frame('g');t+=130000;assert(!take('g'));assert.equal(notificationPreview('', 'Photos'),'[Photo]');assert.equal(notificationPreview('', 'Documents'),'[Document]');
});
