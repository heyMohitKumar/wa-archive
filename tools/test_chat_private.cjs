// Uses the loopback-only harness in test_spaces_ui.cjs. Outbound submissions
// are intercepted inside the test tab. No send request reaches the server.
const assert=require('node:assert/strict');
const path=require('node:path');
const Database=require('better-sqlite3');
const {setTimeout:delay}=require('node:timers/promises');
const {mkdirSync,mkdtempSync,writeFileSync}=require('node:fs');

module.exports=async ({url,env,call,evaluate,wait,click,visible,tap,size,value,element,desktop,phone,front})=>{
  const db=new Database(path.join(env.DATA_DIR,'db','archive.sqlite'),{fileMustExist:true});
  const stamp=Math.floor(Date.now()/1000);
  const a='one@s.whatsapp.net', b='two@s.whatsapp.net', group='planning@g.us';
  const names={[a]:'One',[b]:'Two',[group]:'Planning'};
  const row=id=>'.chat-item[data-chat-id="'+id+'"]';
  const input='#composer-input', draft=element(input), send='#btn-composer-send';
  const text=selector=>evaluate(element(selector)+'.textContent');
  const field=selector=>evaluate(element(selector)+'.value');
  const closed=selector=>wait('!'+element(selector)+'.open');
  const focus=async id=>{await front(id);await size(id===phone?320:1280,id===phone?568:800);};
  const screenshots=process.argv.includes('--screens') && mkdtempSync('/tmp/wa-chats-');
  async function capture(name) {
    if (!screenshots) return;
    const {data}=await call('Page.captureScreenshot',{format:'png'});
    const file=path.join(screenshots,name+'.png');
    writeFileSync(file,Buffer.from(data,'base64'));
    console.log('Captured',file);
  }
  async function reload(target) {
    await focus(target);
    // Previous tests may have been looking at a different app section.
    await evaluate("history.replaceState(null,'','/');window.oldDocument=true");
    await call('Page.reload',{ignoreCache:true});
    await wait("!window.oldDocument && document.readyState==='complete' && document.querySelector('.chat-item')");
    await evaluate("window.confirm=()=>true");
  }
  async function select(id,press=click) {
    if (await evaluate("document.querySelector('#btn-mobile-back').getClientRects().length")) await click('#btn-mobile-back');
    await press(id===group?'#tab-mode-groups':'#tab-mode-chats');
    await press(row(id));
    await wait(element('#active-chat-name')+'.textContent==='+JSON.stringify(names[id])+' && !'+draft+'.readOnly');
    await visible(input);
  }
  const reply=async mid=>{
    await click('#msg-'+mid+' .message-actions');
    await click('#item-actions [data-action="reply"]');
    await visible('#composer-reply-bar');
    await wait('!history.state?.waActions');
  };
  const files=names=>evaluate(`(()=>{
    const data=new DataTransfer();
    for (const name of ${JSON.stringify(names)}) data.items.add(new File(['fixture'],name,{type:'application/pdf'}));
    const f=document.getElementById('composer-file-input');
    f.files=data.files; f.dispatchEvent(new Event('change'));
  })()`);
  const saved=async()=>{
    const result=await call('Runtime.evaluate',{expression:`new Promise((resolve,reject)=>{
      const r=indexedDB.open('wa-local-drafts');
      r.onsuccess=()=>{const g=r.result.transaction('drafts').objectStore('drafts').getAll();
        g.onsuccess=()=>{r.result.close();resolve(g.result)};g.onerror=reject;};
    })`,returnByValue:true,awaitPromise:true});
    return result.result.value;
  };
  async function flush(id,expected) {
    for(let i=0;i<80;i++){
      const current=(await saved()).find(r=>r.key[1]===id);
      if (expected(current)) return current;
      await delay(40);
    }
    throw Error('Unexpected persisted draft for '+id);
  }
  async function fits(selector) {
    assert(await evaluate(`(()=>{const n=${element(selector)},r=n.getBoundingClientRect();
      return r.left>=-1 && r.right<=innerWidth+1 && r.bottom<=innerHeight+1 && n.scrollWidth<=n.clientWidth+1})()`),selector);
  }
  try {
    for (const [id,name] of Object.entries(names)) {
      db.prepare('INSERT INTO chats(chat_id,is_group,display_name,folder_rel_path,last_message_ts) VALUES(?,?,?,?,?)')
        .run(id,Number(id===group),name,(id===group?'Groups/':'Chats/')+name,stamp);
      db.prepare("INSERT INTO messages(chat_id,msg_id,year_month,timestamp,sender_name,text_content,msg_type) VALUES(?,?,'2026-12',?,'Alex',?,'conversation')")
        .run(id,'quote'+name,stamp,name+' original message');
    }
    db.prepare('UPDATE chats SET badge_count=3 WHERE chat_id=?').run(a);
    await reload(desktop);
    await select(a);
    await value(input,'Local secret draft');
    await reply('quoteOne');
    await files(['Tax.pdf','Books.pdf']);
    await evaluate(draft+".focus();"+draft+".setSelectionRange(2,9,'backward')");
    await select(b);
    assert.equal(await field(input),'');
    assert.equal(await evaluate("document.querySelectorAll('.staged-item').length"),0);
    await value(input,'Another draft');
    await select(group);
    assert.equal(await field(input),'');
    await value(input,'Group draft');
    await click('#tab-mode-spaces');
    await click('#tab-mode-vault');
    await select(a);
    await visible('#composer-reply-bar');
    assert.match(await text('#composer-reply-snippet'),/One original/);
    assert.equal(await field(input),'Local secret draft');
    assert.deepEqual(await evaluate(`[${draft}.selectionStart,${draft}.selectionEnd,${draft}.selectionDirection]`),[2,9,'backward']);
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('.staged-name'),n=>n.textContent)"),['Tax.pdf','Books.pdf']);
    await visible(row(a)+' .draft-mark');
    await visible(row(a)+' .unread-badge');
    assert(!String(await text(row(a))).includes('Local secret'));
    await capture('draft-desktop');
    const persisted=await flush(a,r=>r?.count===2 && r.start===2);
    assert.equal(persisted.reply,'quoteOne');
    assert(!/Tax\.pdf|Books\.pdf|original message/.test(JSON.stringify(persisted)));
    assert(!Object.values(persisted).some(v=>v && typeof v==='object' && !Array.isArray(v)));
    console.log('PASS H A → B → Group → Spaces → Vault → A with cursor, quote, files and separate unread badge');

    await reload(desktop);
    await select(a);
    await visible('#composer-reply-bar');
    assert.equal(await field(input),'Local secret draft');
    assert.equal(await evaluate(draft+'.selectionStart'),2);
    assert.match(await text('#draft-message'),/Reattach 2 files/);
    assert.equal(await evaluate("document.querySelectorAll('.staged-item').length"),0);
    await files(['Tax.pdf']);
    assert.match(await text('#draft-message'),/Reattach 1 file/);
    await click('#draft-ignore');
    await select(b);
    db.prepare('DELETE FROM messages WHERE chat_id=?').run(a);
    await select(a);
    await wait(element('#draft-message')+".textContent.includes('target unavailable')");
    assert.equal(await field(input),'Local secret draft');
    await click('#draft-discard');
    assert.equal(await field(input),'');
    await flush(a,r=>!r);
    console.log('PASS H reload, missing file warning, missing quote, explicit discard and no persisted file bytes');

    await select(group);
    assert.equal(await field(input),'Group draft');
    await evaluate(`window.submissions=[];window.pending=[];
      const original=window.fetch.bind(window);
      window.fetch=(url,opt)=>{
        if (!String(url).startsWith('/api/send-')) return original(url,opt);
        submissions.push({url,body:typeof opt.body==='string'?JSON.parse(opt.body):opt.body.name});
        return new Promise((resolve,reject)=>pending.push(status=>status?
          resolve(new Response(JSON.stringify(status===200?{ok:true,msg_id:'fake'}:{error:'Failed send'}),{status})):
          reject(Error('Network interrupted'))));
      }`);
    const submit=async()=>{await click(send);await wait('pending.length===1');};
    const resolve=async status=>{await evaluate('pending.shift()('+status+')');await wait('!'+element(send)+'.disabled');};
    await submit();
    await resolve(503);
    assert.equal(await field(input),'Group draft');
    await submit();
    await value(input,'A newer edit');
    await resolve(200);
    assert.equal(await field(input),'A newer edit');
    await submit();
    await value(input,'Changed in flight');
    await value(input,'A newer edit');
    await resolve(200);
    assert.equal(await field(input),'A newer edit');
    await reply('quotePlanning');
    await files(['Part1.pdf','Part2.pdf']);
    await submit();
    await evaluate('pending.shift()(200)');
    await wait('pending.length===1');
    await select(b);
    await resolve(503);
    assert.equal(await field(input),'Another draft');
    await select(group);
    assert.equal(await field(input),'');
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('.staged-name'),n=>n.textContent)"),['Part2.pdf']);
    const attempts=await evaluate('submissions.slice(-2)');
    assert.equal(new URL(attempts[0].url,url).searchParams.get('caption'),'A newer edit');
    assert.equal(new URL(attempts[0].url,url).searchParams.get('reply_to_id'),'quotePlanning');
    assert(!new URL(attempts[1].url,url).searchParams.has('caption'));
    await submit();
    await resolve(0);
    assert.match(await text('#draft-message'),/Delivery uncertain/);
    await select(b);
    await select(group);
    assert.equal(await evaluate('submissions.length'),6);
    await submit();
    await resolve(200);
    await flush(group,r=>!r);
    assert.equal(await evaluate("document.querySelectorAll('.staged-item').length"),0);
    console.log('PASS H failed, in-flight and same-text edits, partial batch while away, uncertain send and explicit retry');

    await evaluate(`window.previewLinks=[];window.revoked=[];
      const createUrl=URL.createObjectURL.bind(URL),revokeUrl=URL.revokeObjectURL.bind(URL);
      URL.createObjectURL=file=>{const url=createUrl(file);previewLinks.push(url);return url};
      URL.revokeObjectURL=url=>{revoked.push(url);revokeUrl(url)}`);
    await files(['Old.pdf']);
    await value(input,'Older caption');
    await submit();
    await value(input,'Later caption');
    await reply('quotePlanning');
    await evaluate(`(()=>{
      const data=new DataTransfer(),f=document.getElementById('composer-file-input');
      data.items.add(new File(['fixture'],'New.png',{type:'image/png'}));
      f.files=data.files;f.dispatchEvent(new Event('change'));
    })()`);
    await resolve(200);
    await flush(group,r=>r?.text==='Later caption' && r.count===1 && r.reply==='quotePlanning');
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('.staged-name'),n=>n.textContent)"),['New.png']);
    await select(b);
    await select(group);
    await visible('#composer-reply-bar');
    assert.ok(await evaluate('previewLinks.length===1 && !revoked.includes(previewLinks[0])'));
    await click('#draft-discard');
    await flush(group,r=>!r);
    await wait('revoked.includes(previewLinks[0])');
    assert.equal(await evaluate(element('#composer-reply-bar')+".classList.contains('hidden')"),true);
    console.log('PASS H late media confirmation preserves new caption, quote and file, with preview URL revoked on discard');

    await reload(phone);
    await select(b,tap);
    assert.equal(await field(input),'Another draft');
    await focus(desktop);
    await select(b);
    await value(input,'Desktop version');
    await flush(b,r=>r?.text==='Desktop version');
    await focus(phone);
    await visible('#draft-keep');
    await value(input,'Stale phone version');
    await fits('#draft-status');
    await capture('draft-conflict-phone');
    assert.equal((await saved()).find(r=>r.key[1]===b).text,'Desktop version');
    await tap('#draft-saved');
    await wait(draft+".value==='Desktop version'");
    await value(input,'Saved from phone');
    await flush(b,r=>r?.text==='Saved from phone');
    await focus(desktop);
    await visible('#draft-keep');
    await click('#draft-keep');
    await flush(b,r=>r?.text==='Desktop version');
    await click('#draft-discard');
    await flush(b,r=>!r);
    console.log('PASS H two tabs block stale writes and support both explicit conflict choices at 320px');

    const note='#private-note', editor=note+'-input', primary=note+'-primary';
    const privateText='Note only marker\nजाँच <em>literal</em>';
    const sendsBeforeNotes=await evaluate('submissions.length');
    await click('#btn-toggle-inspector');
    await click('#private-note-open');
    await value(editor,privateText);
    await click(primary);
    await closed(note);
    await visible('#private-note-shortcut');
    assert(!String(await text(row(b))).includes('Note only marker'));
    assert.equal(await field(input),'');
    await focus(phone);
    await visible('#private-note-shortcut');
    await tap('#private-note-shortcut');
    await visible('#private-note-body');
    assert.equal(await text('#private-note-body'),privateText);
    assert.match(await text('#private-note-time'),/Updated/);
    assert.equal(await evaluate("document.querySelector('#private-note-body em')"),null);
    await fits(note);
    await capture('note-phone');
    await tap(primary);
    await value(editor,'Edited on phone');
    await tap(primary);
    await closed(note);
    await focus(desktop);
    assert.equal(await evaluate('submissions.length'),sendsBeforeNotes);
    await click('#btn-close-inspector');
    await click('#private-note-shortcut');
    await wait(element('#private-note-body')+".textContent==='Edited on phone'");
    await click(primary);
    await value(editor,'Concurrent unsaved changes');
    await focus(phone);
    await click('#private-note-shortcut');
    await click(primary);
    await value(editor,'Latest phone edit');
    await click(primary);
    await closed(note);
    await focus(desktop);
    await wait(element(primary)+".textContent==='Reload note'");
    assert.equal(await field(editor),'Concurrent unsaved changes');
    await click(primary);
    await visible('#private-note-body');
    assert.equal(await text('#private-note-body'),'Latest phone edit');
    assert.equal(await text(primary),'Edit');
    await click('#private-note-remove');
    assert.equal(await text(primary),'Delete permanently');
    await click(primary);
    await closed(note);
    assert.equal(await evaluate('submissions.length'),sendsBeforeNotes);
    await focus(phone);
    await wait(element('#private-note-shortcut')+'.hidden');
    assert.equal(db.prepare('SELECT count(*) FROM chat_notes WHERE chat_id=?').pluck().get(b),0);
    console.log('PASS I two clients add, sync, edit, reject stale edits and confirm deletion of multiline private notes');

    await select(group,tap);
    await tap('#btn-toggle-inspector');
    await visible('#private-note-open');
    assert.equal(await text('#inspector-drawer h3'),'Group Info');
    await tap('#private-note-open');
    await value(editor,'Group only note');
    await tap(primary);
    await closed(note);
    await tap('#btn-close-inspector');
    await value(input,'Retire this draft');
    await flush(group,r=>r?.text==='Retire this draft');
    await fits('#chat-composer');
    const incarnation=db.prepare('SELECT incarnation FROM chats WHERE chat_id=?').pluck().get(group);
    mkdirSync(path.join(env.RCLONE_REMOTE,'Groups','Planning'),{recursive:true});
    mkdirSync(path.join(env.RCLONE_REMOTE,'Chats'),{recursive:true});
    const del=await fetch(url+'/api/chat-lifecycle',{method:'POST',headers:{'Content-Type':'application/json',
      'X-Archive-Action':'lifecycle'},body:JSON.stringify({action:'delete',chat_id:group,incarnation,confirm:names[group]})});
    assert.equal(del.status,202);
    await flush(group,r=>!r);
    const pending=db.prepare('SELECT count(*) FROM inbox_deletions').pluck();
    for (let i=0;i<200 && pending.get();i++) await delay(100);
    assert.equal(pending.get(),0);
    assert.equal(db.prepare('SELECT count(*) FROM chat_notes WHERE chat_id=?').pluck().get(group),0);
    console.log('PASS H/I Group Info and permanent deletion remove both the note and browser draft');

    await focus(desktop);
    await select(a);
    await evaluate("window.prevPut=IDBObjectStore.prototype.put;IDBObjectStore.prototype.put=function(){throw new DOMException('Full','QuotaExceededError')}");
    await value(input,'Storage failed');
    await wait(element('#draft-message')+".textContent.includes('not saved')");
    await select(b);
    await select(a);
    assert.equal(await field(input),'Storage failed');
    await evaluate('IDBObjectStore.prototype.put=prevPut');
    await value(input,'Recovered alias');
    await flush(a,r=>r?.text==='Recovered alias');
    await wait('!'+element('#draft-message')+".textContent.includes('not saved')");
    await select(b);
    await value(input,'Destination draft');
    await flush(b,r=>r?.text==='Destination draft');
    console.log('PASS H quota warning, memory fallback across chats and successful local retry');

    // The fault suite drives the real contact merge. Simulate the same
    // server-side identity record while this browser is offline.
    const prior=db.prepare('SELECT incarnation FROM chats WHERE chat_id=?').pluck().get(a);
    db.transaction(()=>{
      db.prepare('DELETE FROM chats WHERE chat_id=?').run(a);
      db.prepare('UPDATE chat_transitions SET chat_id=? WHERE previous=?').run(b,prior);
      db.prepare('INSERT INTO chats(chat_id,display_name,folder_rel_path,last_message_ts) VALUES(?,?,?,?)')
        .run(a,names[a],'Chats/Recreated',stamp);
    })();
    await reload(desktop);
    await select(b);
    await wait(element('#draft-message')+".textContent.includes('combined')");
    assert.equal(await field(input),'Destination draft\n\nRecovered alias');
    await flush(a,r=>!r);
    await select(a);
    assert.equal(await field(input),'');
    await select(b);
    assert.equal(await field(input),'Destination draft\n\nRecovered alias');
    await click('#draft-discard');
    await flush(b,r=>!r);
    console.log('PASS H offline merge keeps both drafts once and isolates a recreated chat');
  } finally { db.close(); }
};
