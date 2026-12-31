import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import DB from 'better-sqlite3';
import {
  sanitizePathSegment,
  cleanDisplayString,
  contentDisposition,
  extractRawFileName,
  resolveDownloadFileName,
  buildFtsQuery,
  normalizeReceiptTimestamp,
  safeEncodePathSegments,
  parseVcard,
  extractContactsFromRawMessage,
  formatContactsText,
  forwardPhone,
  verifyForwardPhone,
  visibleMetadata,
  currentArchiveChat
} from '../archive-utils.js';
import { createLiveChat } from '../live-chat.js';
import { profileCache } from '../profile-cache.js';
import { safeFolder } from '../erase-store.js';
import { photoPairLookup, videoPairLookup } from '../video-pairs.js';

test('photo pairs use parent IDs or unique matching previews, never upload order or a repeat send',()=>{
  const db=new DB(':memory:');
  try {
    db.exec(`CREATE TABLE messages(chat_id,msg_id,sender_jid,from_me,timestamp,media_category,
      media_status,media_rel_path,text_content,reply_to_id,edited_at,revoked_at,raw_message,
      PRIMARY KEY(chat_id,msg_id))`);
    const put=db.prepare(`INSERT INTO messages VALUES('chat',?,?,1,?,'Photos','saved','p.jpg',?,null,null,null,?)`);
    function add(id,role,thumb,ts,{sender='me',caption='',parent}={}) {
      const imageMessage={contextInfo:{pairedMediaType:role},width:900,height:1200,jpegThumbnail:thumb?.repeat(36)};
      const messageContextInfo=parent && {messageAssociation:{associationType:'HD_IMAGE_DUAL_UPLOAD',
        parentMessageKey:{id:parent,remoteJid:'chat'}}};
      put.run(id,sender,ts,caption,JSON.stringify({imageMessage,messageContextInfo}));
    }
    const pairs=photoPairLookup(db);
    const pair=id=>pairs.lookup('chat',id);
    add('hd-first',4,'a',104);
    add('ordinary',0,'a',100);
    add('unrelated',3,'a',100,{sender:'other'});
    add('different',3,'b',100);
    add('too-old',3,'a',1);
    assert.equal(pair('hd-first'),undefined);
    add('sd','SD_IMAGE_PARENT','a',100);
    assert.equal(pair('sd').hd.msg_id,'hd-first');
    assert.equal(pair('hd-first').base.msg_id,'sd');
    add('second-sd',3,'a',101);
    assert.equal(pair('hd-first'),undefined);
    assert.equal(pair('sd'),undefined);
    add('explicit','HD_IMAGE_CHILD',null,900,{parent:'second-sd'});
    assert.equal(pair('explicit').base.msg_id,'second-sd');
    assert.equal(pair('second-sd').hd.msg_id,'explicit');
    add('missing-sd',3,null,101);
    add('missing-hd',4,null,102);
    assert.equal(pair('missing-hd'),undefined);
    add('separate-sd',3,'x',111,{caption:'first'});
    add('separate-hd',4,'x',112,{caption:'second'});
    assert.equal(pair('separate-sd'),undefined);
    add('third-sd',3,'y',111);
    add('first-child',4,'y',112);
    add('second-child',4,'y',113);
    assert.equal(pair('third-sd'),undefined);
    assert.equal(pair('first-child'),undefined);
    db.exec("UPDATE messages SET edited_at=1 WHERE msg_id='explicit'");
    assert.equal(pair('explicit'),undefined);
  } finally {db.close();}
});

test('legacy dual uploads need one compatible parent and child even across result pages',()=>{
  const db=new DB(':memory:');
  try {
    db.exec(`CREATE TABLE messages(chat_id,msg_id,sender_jid,from_me,timestamp,media_category,
      media_status,mime_type,media_rel_path,text_content,reply_to_id,edited_at,revoked_at,raw_message,
      PRIMARY KEY(chat_id,msg_id))`);
    const put=db.prepare(`INSERT INTO messages VALUES(?,?,?,0,?,'Videos','saved','video/mp4','test.mp4',?,null,null,null,?)`);
    const add=(id,role,ts,seconds=16,{sender='s',chat='g',caption='',width=720,height=1280}={})=>{
      const videoMessage={seconds,width,height,contextInfo:{pairedMediaType:role}};
      put.run(chat,id,sender,ts,caption,JSON.stringify({videoMessage}));
    };
    const annotate=videoPairLookup(db);
    const result=()=>annotate([{chat_id:'g',msg_id:'hd',media_category:'Videos'}])[0];
    add('hd','HEVC_VIDEO_CHILD',111);
    add('other','HEVC_VIDEO_PARENT',100,16,{chat:'elsewhere'});
    add('other','HEVC_VIDEO_PARENT',100,16,{sender:'another'});
    add('different','HEVC_VIDEO_PARENT',100,16,{height:720,width:1280});
    add('ordinary','NOT_PAIRED_MEDIA',110);
    add('sd','SD_VIDEO_PARENT',106);
    add('old',7,50);
    assert.equal(result().video_pair,undefined);
    add('base','HEVC_VIDEO_PARENT',100,16,{width:478,height:850});
    add('separate','HEVC_VIDEO_PARENT',104,42);
    assert.deepEqual(result().video_pair,{parent:'base',hevc:true,ready:true});
    assert.equal(result().raw_message,undefined);
    add('ambiguous',7,101);
    assert.equal(result().video_pair,undefined);
    db.exec(`UPDATE messages SET revoked_at=1 WHERE msg_id='ambiguous'`);
    assert.equal(result().video_pair.parent,'base');
    add('secondChild',8,120);
    assert.equal(result().video_pair,undefined);
    db.exec(`UPDATE messages SET media_status='expired' WHERE msg_id='secondChild'`);
    add('withCaption','HD_VIDEO_CHILD',111,16,{caption:'a different message'});
    assert.equal(annotate([{chat_id:'g',msg_id:'withCaption',media_category:'Videos'}])[0].video_pair,undefined);
    db.exec(`UPDATE messages SET raw_message='invalid' WHERE msg_id='base'`);
    assert.equal(result().video_pair,undefined);
  } finally { db.close(); }
});

test('media arriving during a queued phone-folder upgrade uses the new path, never a recreated chat',async()=>{
  const db=new DB(':memory:');
  try {
    db.exec(`CREATE TABLE chats(chat_id PRIMARY KEY, incarnation, folder_rel_path);
      INSERT INTO chats VALUES('peer','first','Chats/+12025550100')`);
    const lookup=db.prepare('SELECT * FROM chats WHERE chat_id=?');
    const folder='Chats/New name (+12025550100)';
    async function metadata() {
      const snapshot=lookup.get('peer');
      queueMicrotask(()=>db.prepare('UPDATE chats SET folder_rel_path=?').run(folder));
      return snapshot;
    }
    const stale=await metadata();
    assert.notEqual(stale.folder_rel_path,folder);
    assert.equal(currentArchiveChat(stale,lookup).folder_rel_path,folder);
    db.exec('DELETE FROM chats');
    assert.equal(currentArchiveChat(stale,lookup),null);
    db.exec("INSERT INTO chats VALUES('peer','second','Chats/Other')");
    assert.equal(currentArchiveChat(stale,lookup),null);
  } finally {db.close();}
});

test('forwarding only accepts a confirmed Indian or international number',async()=>{
  assert.equal(forwardPhone('98765 43210'),'+919876543210');
  assert.equal(forwardPhone('+1 (202) 555-0100'),'+12025550100');
  let calls=0;
  const sock={async onWhatsApp(jid){calls++;return [{exists:true,jid}];}};
  for(const phone of ['123','919876543210','+00000000','call 9876543210','+44+2071234567','+1234567890123456']) {
    await assert.rejects(verifyForwardPhone(sock,phone),/10-digit/);
  }
  assert.equal(calls,0);
  assert.equal(await verifyForwardPhone(sock,'9876543210'),'919876543210@s.whatsapp.net');
  assert.equal(await verifyForwardPhone(sock,'+12025550100'),'12025550100@s.whatsapp.net');
  await assert.rejects(verifyForwardPhone({onWhatsApp:async()=>[]},'9876543210'),/not registered/);
  await assert.rejects(verifyForwardPhone({onWhatsApp:async()=>[{jid:'other@s.whatsapp.net',exists:true}]},'9876543210'),/exact number/);
  await assert.rejects(verifyForwardPhone({},'9876543210'),/Could not verify/);
});

test('rename refresh reads historical group and Vault metadata by row, not display name',()=>{
  const db=new DB(':memory:');
  try {
    db.exec(`CREATE TABLE chats(chat_id PRIMARY KEY,display_name);
      CREATE TABLE messages(chat_id,msg_id,sender_jid,sender_name,file_name,media_rel_path,raw_message);
      INSERT INTO chats VALUES('group','Work'),('peer','Old');
      INSERT INTO messages VALUES('group','m1','peer','Old','invoice.pdf','file','private'),
        ('group','m2','other','Old',null,null,null),('peer','m1','peer','Old',null,null,null);
      UPDATE chats SET display_name='नया' WHERE chat_id='peer';
      UPDATE messages SET sender_name='नया' WHERE sender_jid='peer';`);
    const rows=visibleMetadata(db,[1,2,3]);
    assert.equal(rows.find(m=>m._rowid===1).sender_name,'नया');
    assert.equal(rows.find(m=>m._rowid===2).sender_name,'Old');
    assert.equal(rows.find(m=>m._rowid===3).chat_name,'नया');
    assert.ok(rows.every(m=>!('raw_message' in m)));
    assert.equal(visibleMetadata(db,Array(401).fill(1)),null);
  } finally {db.close();}
});

test('Unicode, emoji (ZWJ/surrogates), and Hindi (Devanagari) path sanitization & display cleaning', () => {
  assert.equal(sanitizePathSegment('Groom squad✊', 70), 'Groom squad✊');
  assert.equal(sanitizePathSegment('श्री कृष्ण शरणम ममः', 70), 'श्री कृष्ण शरणम ममः');
  assert.equal(sanitizePathSegment('Nakul 🫱🏻‍🫲🏼🤍', 45), 'Nakul 🫱🏻‍🫲🏼🤍');
  assert.equal(sanitizePathSegment('\u200EAKDS & CO', 45), 'AKDS & CO');
  assert.equal(sanitizePathSegment('\u200E', 45), 'Unknown');
  assert.equal(sanitizePathSegment('.', 45), 'Unknown');
  assert.equal(sanitizePathSegment('..', 45), 'Unknown');
  assert.equal(cleanDisplayString('.'), null);
  assert.equal(cleanDisplayString('\u200E\u200F'), null);

  // Slicing never splits surrogate pairs, ZWJ emoji sequences, or Devanagari combining marks
  const zwj = 'Family 👨‍👩‍👧‍👦 Test';
  const cutZwj = sanitizePathSegment(zwj, 12);
  assert.ok(!/[\uD800-\uDFFF]/.test(cutZwj.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')));
  assert.equal(cutZwj, 'Family');

  const hindi = 'आधार कार्ड प्रमेंद्र कुमार';
  const cutHindi = sanitizePathSegment(hindi, 6);
  assert.ok(cutHindi.length <= 6);
  assert.ok(!cutHindi.endsWith('\u094D')); // never ends on broken trailing virama

  // Lone surrogates are stripped cleanly before URL encoding
  const broken = 'Hello\uD83DWorld';
  assert.equal(sanitizePathSegment(broken, 40), 'HelloWorld');
  assert.equal(safeEncodePathSegments(`Chats/${broken}/Media/a.jpg`), 'Chats/HelloWorld/Media/a.jpg');
  assert.equal(safeFolder('Chats/Groom squad✊'), true);
  assert.equal(safeFolder('Chats/श्री कृष्ण'), true);
  assert.equal(safeFolder('Chats/Bad\uD83DName'), false);
});

test('RFC 5987 Content-Disposition produces pure ASCII headers for Hindi, emoji, and special chars', () => {
  const cases = [
    'आधार ओर पेन कार्ड प्रमेंद्र कुमार सारण.pdf',
    'Groom squad✊ (2026-11).zip',
    'Quote "Invoice"; line\r\nbreak.xlsx',
    '🎉🎊.png',
    'Invoice_2026.pdf'
  ];
  for (const name of cases) {
    const header = contentDisposition('attachment', name);
    // Node HTTP rejects anything outside printable ASCII (0x20-0x7E)
    assert.match(header, /^[\x20-\x7E]+$/);
    assert.ok(header.startsWith('attachment; filename="'));
    assert.ok(header.includes("; filename*=UTF-8''"));
  }
  const hindiCd = contentDisposition('attachment', 'आधार कार्ड.pdf');
  assert.ok(hindiCd.includes('filename="download.pdf"'));
  assert.ok(hindiCd.includes(encodeURIComponent('आधार कार्ड.pdf')));
});

test('original filename extraction from raw_message with clean fallbacks', () => {
  const docRaw = JSON.stringify({
    documentMessage: {
      fileName: 'आधार ओर पेन कार्ड प्रमेंद्र कुमार सारण.pdf',
      mimetype: 'application/pdf'
    }
  });
  assert.equal(extractRawFileName(docRaw), 'आधार ओर पेन कार्ड प्रमेंद्र कुमार सारण.pdf');

  const wrappedRaw = JSON.stringify({
    ephemeralMessage: {
      message: {
        documentWithCaptionMessage: {
          message: {
            documentMessage: {
              fileName: 'GSTR-3B Oct 2026.xlsx',
              caption: 'Monthly return'
            }
          }
        }
      }
    }
  });
  assert.equal(extractRawFileName(wrappedRaw), 'GSTR-3B Oct 2026.xlsx');

  const resolvedDoc = resolveDownloadFileName({
    row: { raw_message: docRaw, media_category: 'Documents', file_name: '2026-10-21 1519 from X - long [e447aa].pdf', mime_type: 'application/pdf' },
    relPath: 'Chats/X/Media/Documents/2026-10/2026-10-21 1519 from X - long [e447aa].pdf',
    dateParts: { dateStr: '2026-10-21', timeReadable: '15:19:05' }
  });
  assert.equal(resolvedDoc, 'आधार ओर पेन कार्ड प्रमेंद्र कुमार सारण.pdf');

  const resolvedPhoto = resolveDownloadFileName({
    row: { raw_message: JSON.stringify({ imageMessage: { mimetype: 'image/jpeg' } }), media_category: 'Photos', file_name: '2026-11-21 1509 from Alice - Photo [d0d500].jpg', mime_type: 'image/jpeg' },
    relPath: 'Chats/Alice/Media/Photos/2026-11/2026-11-21 1509 from Alice - Photo [d0d500].jpg',
    dateParts: { dateStr: '2026-11-21', timeReadable: '15:09:42' }
  });
  assert.equal(resolvedPhoto, 'WhatsApp Photo 2026-11-21 150942.jpg');
});

test('FTS5 query builder preserves Devanagari combining marks and flags emojis for substring search', () => {
  const hindi = buildFtsQuery('आधार कार्ड प्रमेंद्र');
  assert.deepEqual(hindi.tokens, ['आधार', 'कार्ड', 'प्रमेंद्र']);
  assert.equal(hindi.ftsQuery, '"आधार"* AND "कार्ड"* AND "प्रमेंद्र"*');
  assert.equal(hindi.hasNonFtsChars, false);

  const emoji = buildFtsQuery('Groom ✊');
  assert.deepEqual(emoji.tokens, ['Groom']);
  assert.equal(emoji.hasNonFtsChars, true);

  const emojiOnly = buildFtsQuery('✊');
  assert.deepEqual(emojiOnly.tokens, []);
  assert.equal(emojiOnly.hasNonFtsChars, true);
});

test('wa_delivery persists delivered_at, read_at, played_at across updates, merges, and view hydration', () => {
  const db = new DB(':memory:');
  try {
    db.exec(`CREATE TABLE chats(chat_id PRIMARY KEY,incarnation);CREATE TABLE messages(chat_id,msg_id,from_me,timestamp,PRIMARY KEY(chat_id,msg_id));INSERT INTO chats VALUES('111@lid','g1'),('91999@s.whatsapp.net','g2')`);
    const events = [];
    const live = createLiveChat({ db, socket: () => null, canonical: (x) => x, label: (x) => x, self: () => false });
    const leave = live.connect((e) => events.push(e));
    try {
      assert.equal(normalizeReceiptTimestamp(1795900100000), 1795900100);
      assert.equal(normalizeReceiptTimestamp({ toNumber: () => 1795900200 }), 1795900200);

      live.record({ remoteJid: '111@lid', id: 'm1', fromMe: true }, 2);
      live.record({ remoteJid: '111@lid', id: 'm1', fromMe: true }, 3, '111@lid', { delivered_at: 1795900100 });
      live.record({ remoteJid: '111@lid', id: 'm1', fromMe: true }, 4, '111@lid', { read_at: 1795900250 });
      // Participant played receipt with earlier delivered timestamp
      live.participant({ remoteJid: '111@lid', id: 'm1', fromMe: true }, { userJid: '222@s.whatsapp.net', receiptTimestamp: 1795900090, readTimestamp: 1795900300, playedTimestamp: 1795900400 }, '111@lid');

      const [dec] = live.decorate('111@lid', [{ msg_id: 'm1', from_me: 1 }]);
      assert.equal(dec.wa_status, 5);
      assert.equal(dec.wa_delivered_at, 1795900090);
      assert.equal(dec.wa_read_at, 1795900250);
      assert.equal(dec.wa_played_at, 1795900400);

      // Merge LID -> PN retains receipt timestamps
      live.merge('111@lid', '91999@s.whatsapp.net');
      const [merged] = live.decorate('91999@s.whatsapp.net', [{ msg_id: 'm1', from_me: 1 }]);
      assert.equal(merged.wa_status, 5);
      assert.equal(merged.wa_delivered_at, 1795900090);
      assert.equal(merged.wa_read_at, 1795900250);
      assert.equal(merged.wa_played_at, 1795900400);
    } finally {
      leave();
      live.close();
    }
  } finally {
    db.close();
  }
});

test('profileCache serves full-res image with preview fallback and RFC 5987 download header', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-profile-test-'));
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const calls = [];
  let routeHandler, previewHandler;

  const sock = {
    async profilePictureUrl(id, type) {
      calls.push([id, type]);
      if (id === 'full-ok@s.whatsapp.net' && type === 'image') return 'https://pps.whatsapp.net/full.jpg';
      if (id === 'fallback@s.whatsapp.net' && type === 'image') throw Object.assign(new Error('not found'), { status: 404 });
      if (id === 'fallback@s.whatsapp.net' && type === 'preview') return 'https://pps.whatsapp.net/prev.png';
      return null;
    }
  };
  const fakeFetch = async (u) => {
    const bodyBytes = String(u).includes('full.jpg') ? jpegBytes : pngBytes;
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-length', String(bodyBytes.length)]]),
      body: (async function* () { yield bodyBytes; })()
    };
  };

  try {
    const cache = profileCache({
      dir: tmpDir,
      socket: () => sock,
      chat: (id) => ({ chat_id: id, incarnation: 'inc1', display_name: 'राजेश 🙏' }),
      fetchImage: fakeFetch
    });
    cache.install({
      get: (_p, h) => { routeHandler = h; },
      post: (p, h) => { assert.equal(p,'/api/profile-previews'); previewHandler=h; }
    });

    const invoke = async (query) => {
      const headers = {};
      let statusCode = 200, sentBody = null;
      const res = {
        set(k, v) { if (typeof k === 'object') Object.assign(headers, k); else headers[k.toLowerCase()] = v; return this; },
        type(t) { headers['content-type'] = t; return this; },
        status(c) { statusCode = c; return this; },
        sendStatus(c) { statusCode = c; return this; },
        send(b) { sentBody = b; return this; },
        end() { return this; }
      };
      await routeHandler({ query }, res);
      return { statusCode, headers, sentBody };
    };

    const r1 = await invoke({ chat_id: 'full-ok@s.whatsapp.net', g: 'inc1', size: 'full', download: '1' });
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.headers['content-type'], 'image/jpeg');
    assert.deepEqual(r1.sentBody, jpegBytes);
    assert.match(r1.headers['content-disposition'], /^[\x20-\x7E]+$/);
    assert.ok(r1.headers['content-disposition'].includes("filename*=UTF-8''"));

    const r2 = await invoke({ chat_id: 'fallback@s.whatsapp.net', g: 'inc1', size: 'full' });
    assert.equal(r2.statusCode, 200);
    assert.equal(r2.headers['content-type'], 'image/png');
    assert.deepEqual(r2.sentBody, pngBytes);
    assert.deepEqual(calls, [
      ['full-ok@s.whatsapp.net', 'image'],
      ['fallback@s.whatsapp.net', 'image'],
      ['fallback@s.whatsapp.net', 'preview']
    ]);
    const batch=items=>{
      let result;
      previewHandler({body:{items}},{
        set(k,v){assert.equal(k,'Cache-Control');assert.equal(v,'private, no-store');return this;},
        json(rows){result=rows;},sendStatus(code){result=code;}
      });
      return result;
    };
    assert.equal(batch(Array(51).fill({id:'a',g:'inc1'})),400);
    assert.equal(batch([{id:'a'}]),400);
    const id='fallback@s.whatsapp.net';
    const getBatch=()=>batch([{id,g:'inc1'},{id,g:'old'},{id:'full-ok@s.whatsapp.net',g:'inc1'}]);
    assert.deepEqual(getBatch(),[null,false,null]);
    await invoke({chat_id:id,g:'inc1'});
    assert.deepEqual(getBatch(),['data:image/png;base64,'+pngBytes.toString('base64'),false,null]);
    cache.invalidate(id,true);
    assert.deepEqual(getBatch(),[false,false,null]);
    assert.equal(calls.length,4,'the sidebar batch must not contact WhatsApp');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseVcard and extractContactsFromRawMessage handle Android, iOS item1.TEL, folded lines, and contactsArrayMessage', () => {
  const androidVcard = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'N:;Arjun;;;',
    'FN:Arjun',
    'TEL;type=CELL;type=VOICE;waid=919876543210:+91 98765 43210',
    'END:VCARD'
  ].join('\n');
  const single = extractContactsFromRawMessage(JSON.stringify({
    contactMessage: { displayName: 'Arjun', vcard: androidVcard }
  }));
  assert.equal(single.length, 1);
  assert.equal(single[0].name, 'Arjun');
  assert.equal(single[0].phones.length, 1);
  assert.equal(single[0].phones[0].number, '+91 98765 43210');
  assert.equal(single[0].phones[0].waid, '919876543210');
  assert.equal(single[0].phones[0].label, 'Mobile');
  assert.equal(formatContactsText(single), '[Contact: Arjun — +91 98765 43210]');

  const iosFoldedVcard = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'FN:राजेश कुमार',
    'ORG:Sharma Traders;',
    'TITLE:Director',
    'item1.TEL;waid=919829012345:+91 98290',
    ' 12345',
    'item1.X-ABLabel:_$!<Work>!$_',
    'TEL;type=HOME:+91 98290 12345',
    'TEL;type=HOME:+91 2988 220111',
    'EMAIL;type=INTERNET:rajesh@example.com',
    'END:VCARD'
  ].join('\r\n');
  const multi = extractContactsFromRawMessage({
    ephemeralMessage: {
      message: {
        contactsArrayMessage: {
          contacts: [
            { displayName: 'राजेश कुमार', vcard: iosFoldedVcard },
            { displayName: 'No Phone Card', vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:No Phone Card\nEND:VCARD' }
          ]
        }
      }
    }
  });
  assert.equal(multi.length, 2);
  assert.equal(multi[0].org, 'Sharma Traders');
  assert.equal(multi[0].title, 'Director');
  assert.equal(multi[0].phones.length, 2); // duplicate 919829012345 deduplicated
  assert.equal(multi[0].phones[0].label, 'Work');
  assert.equal(multi[0].phones[0].number, '+91 9829012345');
  assert.equal(multi[0].emails[0], 'rajesh@example.com');
  assert.equal(multi[1].phones.length, 0);
  assert.equal(formatContactsText(multi), '[Contacts: राजेश कुमार (+91 9829012345), No Phone Card]');
});

