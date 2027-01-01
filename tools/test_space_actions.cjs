// Loaded by test_spaces_ui.cjs inside the same isolated loopback rehearsal.
const assert = require('node:assert/strict');
const {randomBytes} = require('node:crypto');
const {mkdirSync,mkdtempSync,writeFileSync} = require('node:fs');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const Database = require('better-sqlite3');

module.exports = async function exercise({url,env,call,evaluate,wait,click,visible,tap,size,value,element,
  desktop,phone,front,actions}) {
  const db = new Database(path.join(env.DATA_DIR,'db','archive.sqlite'),{fileMustExist:true});
  const screenshots = process.argv.includes('--screens') && mkdtempSync('/tmp/wa-actions-');
  async function capture(label) {
    if (!screenshots) return;
    const {data} = await call('Page.captureScreenshot',{format:'png'});
    const file = path.join(screenshots,label+'.png');
    writeFileSync(file,Buffer.from(data,'base64'));
    console.log('Captured',file);
  }
  const stamp = Math.floor(Date.now()/1000), month = new Date().toISOString().slice(0,7);
  const direct = 'demo@s.whatsapp.net', group = 'demo@g.us';
  const pdf = Buffer.from('%PDF-1.7\nSynthetic attachment\n%%EOF');
  function seed(chat,folder,rows) {
    const dir = path.join(env.RCLONE_REMOTE,folder,'Media','Documents');
    mkdirSync(dir,{recursive:true});
    db.prepare('INSERT INTO chats(chat_id,is_group,display_name,folder_rel_path,last_message_ts) VALUES(?,?,?,?,?)')
      .run(chat,Number(chat===group),chat===group?'Discussion':'Demo',folder,stamp);
    const add = db.prepare('INSERT INTO messages(chat_id,msg_id,year_month,timestamp,text_content,msg_type,from_me,'+
      'sender_name,media_category,media_status,media_rel_path,file_name,mime_type,raw_message) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const [id,body,age=0,own=0,media] of rows) {
      const name = id+'.pdf';
      if (media) writeFileSync(path.join(dir,name),pdf);
      add.run(chat,id,month,stamp-age,body,media?'documentMessage':'conversation',own,own?'You':'Sam',
        media?'Documents':null,media||null,media?folder+'/Media/Documents/'+name:null,media?name:null,
        media?'application/pdf':null,JSON.stringify(media?{documentMessage:{fileName:name,fileLength:pdf.length}}:{conversation:body}));
    }
    return db.prepare('SELECT incarnation FROM chats WHERE chat_id=?').pluck().get(chat);
  }
  async function post(body) {
    const r = await fetch(url+'/api/spaces',{method:'POST',headers:{'Content-Type':'application/json',
      'X-Archive-Action':'spaces','X-Archive-Operation':randomBytes(16).toString('hex')},body:JSON.stringify(body)});
    assert.equal(r.status,200);
    return (await r.json()).id;
  }
  const entries = (space)=>db.prepare('SELECT e.*,s.message FROM space_entries e LEFT JOIN space_sources s ON e.id=s.entry_id '+
    'WHERE e.space_id=? ORDER BY e.created_at,e.id').all(space);
  const key = async key=>{
    await call('Input.dispatchKeyEvent',{type:'keyDown',key,code:key,text:key==='Enter'?'\r':'',
      windowsVirtualKeyCode:{Escape:27,Enter:13,ArrowDown:40,End:35}[key]});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key,code:key});
  };
  const rect = selector=>evaluate(element(selector)+'.getBoundingClientRect().toJSON()');
  const text = selector=>evaluate(element(selector)+'.innerText');
  const menu = '#item-actions', picker = '#destination-dialog', confirm = '#destination-confirm';
  const action = id=>menu+' [data-action="'+id+'"]';
  const option = id=>'#destination-list input[value="'+id+'"]';
  const entry = id=>'[data-entry="'+id+'"]';
  const more = id=>entry(id)+' .space-more';
  const dots = id=>'#msg-'+id+' .message-actions';
  const open = id=>click('.toast button').then(()=>wait(element('#space-name strong')+'?.innerText==='+JSON.stringify(id)));
  const closed = ()=>wait("!document.querySelector('dialog[open]') && !history.state?.waActions");
  const names = ()=>evaluate("Array.from(document.querySelectorAll('#item-actions button'),b=>b.textContent)");
  const point = async selector=>{
    await visible(selector);
    await evaluate(element(selector)+".scrollIntoView({block:'center',behavior:'instant'})");
    const r=await rect(selector);
    return {x:r.left+r.width/2,y:r.top+r.height/2};
  };
  const mouse = async (point,button='left',clickCount=1)=>{
    for (const type of ['mousePressed','mouseReleased']) await call('Input.dispatchMouseEvent',{type,button,clickCount,...point});
  };
  async function fits(selector) {
    const bounds = await rect(selector);
    const [w,h] = await evaluate('[visualViewport.width,visualViewport.height]');
    assert(bounds.left>=-1 && bounds.top>=-1 && bounds.right<=w+1 && bounds.bottom<=h+1,selector+' outside viewport');
    assert(await evaluate(element(selector)+'.scrollWidth<='+element(selector)+'.clientWidth+1'),selector+' overflow');
  }
  async function longPress(selector) {
    const p = await point(selector);
    await call('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[p]});
    await delay(640);
    await call('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await delay(100);
    assert(await evaluate(element(menu)+'.open'),'Releasing a long press must not activate the button underneath');
  }
  const positions = (id,viewport)=>evaluate('['+element(viewport)+'.scrollTop,'+element(viewport)+'.scrollHeight,'+
    element(id)+'.getBoundingClientRect().top]');
  const posted = ()=>actions.filter(p=>p==='/api/spaces').length;
  try {
    const directID = seed(direct,'Chats/Demo',[
      ['expired','Old message',220000,1],
      ...Array.from({length:25},(_,n)=>['row-'+n,'Earlier message '+n,3600-n]),
      ['old','Older than fifteen minutes',1000,1],['first','Read https://example.test/ before Friday',70],
      ['file-a','Invoice A',60,0,'saved'],['file-b','Invoice B',59,0,'saved'],['pending','Waiting for media',55,0,'pending'],
      ['second','Review the two numbers',40],['own-remove','Archive only',10,1],['own','New message',5,1]
    ]);
    const groupID = seed(group,'Groups/Demo',[
      ['draft','Group note',40],['report','Report',20,0,'pending'],['summary','Summary',10,1]
    ]);
    const make = name=>post({action:'create-space',name});
    const alpha = await make('Alpha'), beta = await make('Beta'), archived = await make('Archived folder');
    await post({action:'update-space',space_id:archived,version:1,archived:true,hashtag:'#Read'});
    await post({action:'update-space',space_id:beta,version:1,pinned:true});
    const shortcut = (chat_id,incarnation,msg_id)=>post({action:'save-message',chat_id,incarnation,msg_id,space_id:'inbox'});
    const directRef = await shortcut(direct,directID,'second'), groupRef = await shortcut(group,groupID,'draft');

    await front(desktop);
    await visible(entry(directRef)+' .space-view');
    await click('#space-info');
    const spaceControls="[...document.querySelectorAll('#space-dialog button')].map(b=>b.textContent)";
    assert(!(await evaluate(spaceControls)).some(text=>/^(Unpin|Pin) space$/.test(text)));
    assert((await evaluate(spaceControls)).includes('Pinned entries'));
    await click('#space-dialog [aria-label="Close"]');
    await closed();
    console.log('PASS Inbox keeps pinned entries and omits space pin controls');
    await click(entry(directRef)+' .space-view');
    await visible(dots('own'));
    await delay(340);
    const viewport = '#messages-viewport';
    const initial = await positions(dots('own'),viewport);
    await click(dots('own'));
    await fits(menu);
    assert.deepEqual(await names(),['Reply','Copy text','Pin','Save to Space','Forward','Select multiple','Message info','Edit','Delete for everyone','Delete permanently']);
    await capture('desktop-menu');
    assert.deepEqual(await positions(dots('own'),viewport),initial);
    await key('ArrowDown');
    assert.equal(await evaluate('document.activeElement.textContent'),'Copy text');
    await key('End');
    assert.equal(await evaluate('document.activeElement.textContent'),'Delete permanently');
    await key('Escape');
    await closed();
    assert(await evaluate('document.activeElement==='+element(dots('own'))));
    assert.deepEqual(await positions(dots('own'),viewport),initial);
    await key('Enter');
    await visible(action('edit'));
    await click(action('edit'));
    await visible('#archive-action-dialog');
    await click('#archive-action-cancel');
    await closed();
    await click(dots('own'));
    await click(action('pin'));
    await visible('#msg-own .pin-mark');
    await click(dots('own'));
    await click(action('unpin'));
    await wait(element('#msg-own .pin-mark')+'===null');
    await closed();
    await click(dots('old'));
    assert(!(await names()).includes('Edit'));
    await click(action('delete'));
    assert.equal(await text('#archive-action-title'),'Delete for everyone?');
    assert.match(await text('#archive-action-note'),/archived copy.*retained/);
    await evaluate(`(()=>{
      const raw=window.fetch;
      window.fetch=async(p,o)=>{
        if(p==='/api/message-action'){
          window.revokeAttempt=JSON.parse(o.body);
          return Response.json({ok:true});
        }
        if(p==='/api/message-delete'){
          window.archiveAttempt=JSON.parse(o.body);
          window.fetch=raw;
        }
        return raw(p,o);
      };
    })()`);
    await click('#archive-action-submit');
    await closed();
    const revoke=await evaluate('window.revokeAttempt');
    assert.deepEqual([revoke.action,revoke.chat_id,revoke.id],['revoke',direct,'old']);
    assert(db.prepare("SELECT 1 FROM messages WHERE msg_id='old'").get());
    console.log('PASS Delete for everyone submits only a simulated revoke and preserves the archive');
    const deleteDialog='#archive-action-dialog';
    const archiveOnly=async()=>{
      assert.equal(await text('#archive-action-submit'),'Delete permanently');
      assert.match(await text('#archive-action-note'),/your archive only/);
      assert.doesNotMatch(await text(deleteDialog),/Delete for everyone/i);
      assert(!await evaluate(element(deleteDialog)+`.querySelector('input[type=checkbox]')!==null`));
    };
    const deletions=()=>actions.filter(p=>p==='/api/message-delete').length;
    await click(dots('own'));
    await click(action('erase'));
    await fits(deleteDialog);
    assert.equal(await evaluate('document.activeElement.id'),'archive-action-cancel');
    await archiveOnly();
    await capture('archive-only');
    await click('#archive-action-cancel');
    await closed();
    assert.equal(deletions(),0);
    await click(dots('own-remove'));
    await click(action('erase'));
    await archiveOnly();
    await click('#archive-action-submit');
    await closed();
    await wait('!'+element(dots('own-remove')));
    assert.deepEqual(await evaluate('window.archiveAttempt'),{chat_id:direct,incarnation:directID,confirm:direct,ids:['own-remove']});
    assert(!db.prepare("SELECT 1 FROM messages WHERE msg_id='own-remove'").get());
    await visible(dots('own'));
    assert.equal(deletions(),1);
    await click(dots('expired'));
    assert(!(await names()).includes('Delete for everyone'));
    await click(action('erase'));
    await archiveOnly();
    await click('#archive-action-cancel');
    await closed();
    await click(dots('row-24'));
    await click(action('erase'));
    await archiveOnly();
    await click('#archive-action-submit');
    await closed();
    await wait('!'+element(dots('row-24')));
    assert.equal(deletions(),2);
    assert(!db.prepare("SELECT 1 FROM messages WHERE msg_id='row-24'").get());
    assert.equal(db.prepare('SELECT incarnation FROM chats WHERE chat_id=?').pluck().get(direct),directID);
    console.log('PASS eligible and incoming chat messages delete only from the archive, with cancellation and preserved chat');
    await mouse(await point('#msg-second .msg-text'),'right');
    await visible(menu);
    await fits(menu);
    assert(!(await names()).includes('Delete for everyone'));
    await click(action('info'));
    await visible('#message-info-dialog');
    await key('Escape');
    await closed();
    // Double-clicking text selects a word. The surrounding bubble still replies.
    await mouse(await point('#msg-second .msg-text'),'left',2);
    assert(await evaluate('!!window.getSelection().toString()'));
    assert(!await evaluate(element('#composer-reply-bar')+'.getClientRects().length'));
    await evaluate('window.getSelection().removeAllRanges()');
    await mouse(await point('#msg-second .msg-footer'),'left',2);
    await visible('#composer-reply-bar');
    await click('#btn-cancel-reply');
    await click(dots('second'));
    await click(action('forward'));
    await visible('#forward-dialog');
    assert(!(await evaluate(element(picker)+'.open')));
    await wait("document.getElementById('forward-note').textContent!=='Finding recipients…'");
    const recipients = await evaluate("Array.from(document.getElementById('forward-to').options,o=>o.value)");
    assert(![alpha,beta,archived,'inbox'].some(id=>recipients.includes(id)));
    await click('#forward-close');
    await closed();
    assert(await evaluate(element('#msg-first a')+".dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))"));
    assert(!(await evaluate(element(menu)+'.open')));
    console.log('PASS K desktop anchoring, right click, keyboard, focus, dismissal, stable scroll, reply and WhatsApp eligibility');

    await click(dots('pending'));
    assert((await names()).includes('Save to Space') && !(await names()).includes('Forward'));
    await click(action('select'));
    assert(await evaluate(element('#forward-selected')+'.disabled'));
    assert(!await evaluate(element('#save-selected')+'.disabled'));
    await click('#clear-selection');
    await click(dots('file-b'));
    await click(action('select'));
    assert.equal(await text('#download-selected'),'Download file ↓');
    await click('#msg-file-a .forward-check');
    assert.match(await text('#download-selected'),/2 files/);
    await click('#clear-selection');
    const writes = posted();
    await click(dots('second'));
    await click(action('select'));
    await click('#msg-first .forward-check');
    await click('#save-selected');
    await visible(option('inbox'));
    await fits(picker);
    assert(await evaluate(element(confirm)+'.disabled'));
    assert.equal(await evaluate("document.querySelectorAll('#destination-list input:checked').length"),0);
    assert(!await evaluate(element('#destination-copy')+'.checked'));
    assert.equal(await text('#destination-preview'),'2 messages');
    assert.equal(await evaluate("document.querySelector('#destination-list input').value"),beta);
    assert(!await evaluate(element(option(archived))));
    await click(option(alpha));
    await click('#destination-new');
    await value('#destination-name','Discard');
    await key('Escape');
    await visible(option(alpha));
    assert(await evaluate(element(option(alpha))+'.checked'));
    await click('#destination-archived');
    await visible(option(archived));
    assert.match(await text('#destination-list'),/Archived/);
    await click(option(archived));
    await value('#destination-note','अ'.repeat(12000));
    await click(confirm);
    assert.match(await text('#destination-feedback'),/Shorten the note/);
    assert.equal(posted(),writes);
    assert.equal(await evaluate("document.querySelectorAll('#destination-list input:checked').length"),2);
    await click('#destination-cancel');
    await closed();
    assert.equal(posted(),writes);
    assert.equal(await text('#selection-count'),'2 selected');
    await click('#clear-selection');
    assert.equal(entries(alpha).length,0);
    console.log('PASS K chat selection, pending eligibility, downloads, no default, archive and cancellation with zero writes');

    await click(dots('second'));
    await click(action('select'));
    await click('#msg-first .forward-check');
    await click('#save-selected');
    await visible(option(beta));
    await click(option(beta));
    await value('#destination-note','Plan for Friday');
    await click('#destination-copy');
    await value('#destination-query','ALP');
    await wait(element(option(beta))+'===null');
    await click(option(alpha));
    assert.equal(await text(confirm),'Save to 2 spaces');
    await click('#destination-new');
    await value('#destination-name','Review');
    await value('#destination-icon','R');
    await value('#destination-hashtag','#Trial');
    await evaluate(element('#destination-name')+'.focus()');
    await key('Enter');
    await wait(element(confirm)+".innerText==='Save to 3 spaces' && !"+element(confirm)+'.disabled');
    const review = db.prepare("SELECT id FROM spaces WHERE name='Review'").pluck().get();
    assert.equal(db.prepare('SELECT hashtag FROM spaces WHERE id=?').pluck().get(review),'#trial');
    await visible(option(review));
    assert(await evaluate(element(option(review))+'.checked'));
    assert(await evaluate(element('#destination-copy')+'.checked'));
    assert.equal(await evaluate(element('#destination-note')+'.value'),'Plan for Friday');
    await value('#destination-query','');
    await visible(option(beta));
    assert.equal(await evaluate("document.querySelectorAll('#destination-list input:checked').length"),3);
    await capture('desktop-picker');
    // Lose the response to the first request after the server commits.
    await evaluate("(()=>{const raw=window.fetch;window.fetch=async(p,o)=>{const r=await raw(p,o);if(p==='/api/spaces'&&o?.method==='POST'){window.fetch=raw;throw Error('Lost response')}return r;};})()");
    await click(confirm);
    await closed();
    for (const id of [beta,alpha,review]) {
      const saved = entries(id);
      assert.deepEqual(saved.map(e=>e.message),['first','second']);
      assert(saved.every(e=>e.kind==='snapshot' && e.text==='Plan for Friday'));
    }
    assert(await evaluate(element('#forward-selection')+'.hidden'));
    for (let i=0;i<2;i++) {
      await click(dots('second'));
      await click(action('save'));
      await visible(option(review));
      assert(!await evaluate(element('#destination-copy')+'.checked'));
      assert.equal(await evaluate(element('#destination-note')+'.value'),'');
      await click(option(review));
      await click(confirm);
      await closed();
    }
    const saved = entries(review);
    assert.deepEqual(saved.map(e=>e.kind),['snapshot','snapshot','reference','reference']);
    assert.equal(new Set(saved.map(e=>e.id)).size,4);
    await open('Review');
    console.log('PASS K inline creation, filtered batch, note, independent toggle, lost response, repeated references and Open');

    const source = saved[2].id, other = saved[3].id;
    await visible(more(source));
    await mouse(await point(entry(source)+' .space-meta'),'left',2);
    await visible('#space-reply');
    await click('#space-reply button');
    await click(more(source));
    await fits(menu);
    assert.deepEqual(await names(),['Reply','Copy text','Pin','Move to Space','Copy to Space','Forward','Copy entry link',
      'Select multiple','Edit note','Delete permanently']);
    await click(action('forward'));
    await visible('#forward-dialog');
    await wait(element('#forward-to')+'.options.length>=2');
    assert.equal(await text('#forward-heading'),'Forward to WhatsApp');
    assert.equal(await text('#forward-preview'),'Review the two numbers');
    assert.equal(await evaluate(element('#forward-to')+'.selectedIndex'),-1);
    assert(await evaluate(element('#forward-submit')+'.disabled'));
    await value('#forward-filter','Discussion');
    await wait(element('#forward-to')+'.options.length===1');
    assert(await evaluate(element('#forward-to')+'.options[0].textContent.includes("Group: Discussion")'));
    await click('#forward-more');
    await closed();
    assert(await evaluate('document.activeElement.matches(".entry-check")'));
    await click(entry(other)+' .entry-check');
    assert.equal(await text('#entry-count'),'2 selected');
    assert(!await evaluate(element('#forward-selection')+'.getClientRects().length'));
    await click('#entry-forward');
    await wait(element('#forward-to')+'.options.length>=2');
    assert.equal(await text('#forward-submit'),'Forward 2 items');
    await fits('#forward-dialog');
    await click('#forward-close');
    await closed();
    assert.equal(await text('#entry-count'),'2 selected');
    console.log('PASS Space forwarding preview, explicit group recipient, select more and cancel without sending');
    await click('#entry-copy');
    await visible(option(review));
    assert.equal(await evaluate(element(option(review))+'.type'),'checkbox');
    assert(await evaluate(element(confirm)+'.disabled'));
    await click(option(alpha));
    await click(option(beta));
    await click(confirm);
    await closed();
    const copies = entries(alpha).slice(2);
    assert.equal(copies.length,2);
    assert(copies.every(c=>c.kind==='reference' && c.id!==source && c.id!==other));
    assert.equal(entries(beta).length,4);
    await open('Alpha');
    await click(more(copies[0].id));
    await click(action('select'));
    await click(entry(copies[1].id)+' .entry-check');
    const beforeDelete = posted();
    await click('#entry-delete');
    assert.match(await text('#destination-preview'),/2 entries.*Alpha/);
    await click('#destination-cancel');
    await closed();
    assert.equal(posted(),beforeDelete);
    await click('#entry-delete');
    await click(confirm);
    await closed();
    assert.equal(posted(),beforeDelete+1);
    assert.equal(entries(alpha).length,2);
    assert.equal(entries(review).length,4);
    console.log('PASS K private batch Copy to two spaces and one confirmation for permanent batch deletion');

    await front(phone);
    await size(375,720);
    await tap(entry(directRef)+' .space-view');
    await visible(dots('second'));
    await delay(450);
    const start = await point('#msg-second .msg-text');
    await call('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]});
    await call('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:start.x,y:start.y+46}]});
    await delay(570);
    await call('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    assert(!await evaluate(element(menu)+'.open'));
    await point('#msg-second .msg-text');
    const phoneTop = await positions(dots('second'),viewport);
    await longPress('#msg-second .msg-text');
    await fits(menu);
    assert.deepEqual(await positions(dots('second'),viewport),phoneTop);
    assert((await names()).includes('Forward'));
    await tap(action('save'));
    await visible(option(alpha));
    await fits(picker);
    await capture('mobile-save');
    await size(320,360);
    // CDP can return the new dimensions before the visualViewport resize
    // handler has run. Wait for the actual layout change before measuring.
    await wait(element(picker)+".classList.contains('compact')");
    await capture('short-viewport');
    await fits(picker);
    await value('#destination-query','alpha');
    await wait(element(option(beta))+'===null');
    await tap(option(alpha));
    assert.equal(await text(confirm),'Save to 1 space');
    await key('Escape');
    await closed();
    assert.equal(entries(alpha).length,2);
    await size(320,568);
    await tap(dots('old'));
    await tap(action('select'));
    await tap('#msg-own .forward-check');
    await fits('#forward-selection');
    await tap('#delete-selected');
    await fits(deleteDialog);
    assert.match(await text('#archive-action-title'),/2 messages/);
    await archiveOnly();
    await tap('#archive-action-cancel');
    await closed();
    await tap('#msg-row-23 .forward-check');
    await tap('#delete-selected');
    await archiveOnly();
    await capture('phone-delete');
    await tap('#archive-action-submit');
    await closed();
    await wait(element('#forward-selection')+'.hidden && !'+element(dots('own')));
    assert.equal(deletions(),3);
    await visible(dots('second'));
    console.log('PASS 320px touch selection, mixed eligibility, cancel and one confirmed archive deletion');
    await size(375,720);
    await tap('#btn-mobile-back');
    await tap('#tab-mode-spaces');
    await visible('.space-row');
    console.log('PASS K phone chat scroll, long press, Save, short viewport, search and keyboard dismissal');
    await size(320,568);
    await evaluate("document.documentElement.dataset.theme='light'");
    const showSpace = async name=>{
      if (await evaluate(element('#space-back')+'.getClientRects().length')) await tap('#space-back');
      const match = "[...document.querySelectorAll('.space-row')].find(b=>b.querySelector('strong').textContent==="+JSON.stringify(name)+")";
      await wait(match+"?.getClientRects().length");
      await evaluate("void "+match+".click()");
      await wait(element('#space-name strong')+'?.innerText==='+JSON.stringify(name));
    };
    await showSpace('Review');
    await visible(more(source));
    await point(entry(source)+' .space-text');
    const beforeSheet = await positions(more(source),'#space-history');
    await longPress(entry(source)+' .space-text');
    await visible('#item-actions.sheet');
    await fits(menu);
    assert.equal(Math.round((await rect(menu)).bottom),568);
    assert.deepEqual(await positions(more(source),'#space-history'),beforeSheet);
    await capture('mobile-sheet');
    await evaluate('history.back()');
    await closed();
    assert(await evaluate('document.activeElement==='+element(more(source))));
    assert.deepEqual(await positions(more(source),'#space-history'),beforeSheet);
    await tap(more(source));
    await visible(action('copy'));
    await tap(action('copy'));
    await visible(option(alpha));
    await fits(picker);
    await tap(option(alpha));
    await value('#destination-query','Beta');
    await wait(element(option(alpha))+'===null');
    await tap(option(beta));
    assert.equal(await text(confirm),'Copy to 2 spaces');
    await tap('#destination-cancel');
    await closed();
    assert.equal(entries(beta).length,4);
    await tap(more(source));
    await tap(action('select'));
    await tap(entry(other)+' .entry-check');
    assert.equal(await text('#entry-count'),'2 selected');
    await fits('#entry-selection');
    await tap('#entry-forward');
    await visible('#forward-dialog');
    await fits('#forward-dialog');
    assert(!await evaluate(element('#forward-preview')+'.textContent.includes("Plan for Friday")'));
    await evaluate('history.back()');
    await closed();
    assert.equal(await text('#entry-count'),'2 selected');
    console.log('PASS mobile Space forwarding fits at 320px and leaves the selection intact on cancel');
    await tap('#entry-move');
    await visible(option(alpha));
    assert(!await evaluate(element(option(review))));
    assert(await evaluate(element(confirm)+'.disabled'));
    assert.equal(await evaluate(element(option(alpha))+'.type'),'radio');
    await tap(option(alpha));
    await tap(option(beta));
    assert.equal(await text(confirm),'Move to 1 space');
    await tap('#destination-cancel');
    await closed();
    await tap('#entry-cancel');
    assert.equal(entries(review).length,4);
    console.log('PASS K 320px touch, bottom sheet, Back and focus, filtered Copy, Move eligibility and batch cancel');

    await evaluate("Object.defineProperty(navigator.clipboard,'writeText',{configurable:true,value:async s=>{window.entryUrl=s}})");
    await tap(more(source));
    await tap(action('link'));
    await closed();
    const link = await evaluate('window.entryUrl');
    assert.equal(link,url+'/api/spaces/entries/'+source+'/open#entry');
    await tap(more(source));
    await tap(action('move'));
    await tap(option(beta));
    await tap('#destination-new');
    await value('#destination-name','Moved');
    await tap(confirm);
    await wait(element(confirm)+".innerText==='Move to 1 space' && !"+element(confirm)+'.disabled');
    const moved = db.prepare("SELECT id FROM spaces WHERE name='Moved'").pluck().get();
    await visible(option(moved));
    await value('#destination-query','');
    await visible(option(beta));
    assert.equal(await evaluate("document.querySelectorAll('#destination-list input:checked').length"),1);
    assert(await evaluate(element(option(moved))+'.checked'));
    await capture('mobile-move');
    await tap(confirm);
    await closed();
    await open('Moved');
    await visible(more(source));
    assert.deepEqual(entries(moved).map(e=>[e.id,e.created_at]),[[source,saved[2].created_at]]);
    assert.equal(entries(review).length,3);
    await call('Page.navigate',{url:link});
    await visible('article#entry');
    assert.equal(await text('header h1'),'Moved');
    assert.match(await text('article#entry'),/Review the two numbers/);
    const spaceVersion=()=>db.prepare('SELECT version FROM spaces WHERE id=?').pluck().get(moved);
    await post({action:'update-space',space_id:moved,version:spaceVersion(),name:'Renamed'});
    await call('Page.reload',{ignoreCache:true});
    await wait("document.querySelector('header h1')?.innerText==='Renamed'");
    await visible('article#entry[aria-current=true]');
    assert.equal(await evaluate('location.href'),link);
    const duplicate=await post({action:'copy-entry',entry_id:source,version:2,destination:alpha});
    const copyUrl=url+(await (await fetch(url+'/api/spaces/entries/'+duplicate)).json()).entry.link;
    assert.notEqual(copyUrl,link);
    await post({action:'update-note',entry_id:duplicate,version:1,note:'Edited copy'});
    await call('Page.navigate',{url:copyUrl});
    await wait("document.querySelector('article#entry')?.innerText.includes('Edited copy')");
    assert.equal(await text('header h1'),'Alpha');
    assert.equal(entries(moved)[0].text,saved[2].text);
    await post({action:'delete-entry',entry_id:source,version:2,confirm:source});
    await call('Page.navigate',{url:link});
    await wait("document.querySelector('header h1')?.innerText==='Entry unavailable'");
    assert.equal(await evaluate("document.querySelector('article#entry')===null"),true);
    assert.equal((await fetch(link)).status,404);
    assert.equal((await fetch(copyUrl)).status,200);
    console.log('PASS E/K mobile Move, rename and full reload, distinct edited copy, unavailable deleted link');

    await front(desktop);
    await evaluate("[...document.querySelectorAll('.space-row')].find(b=>b.querySelector('strong').textContent==='Inbox').click()");
    await visible(entry(groupRef)+' .space-view');
    await click(entry(groupRef)+' .space-view');
    await visible(dots('summary'));
    await click(dots('summary'));
    assert((await names()).includes('Delete for everyone'));
    await click(action('delete'));
    assert.equal(await text('#archive-action-title'),'Delete for everyone?');
    await click('#archive-action-cancel');
    await closed();
    await click(dots('summary'));
    await click(action('select'));
    await click('#msg-report .forward-check');
    await click('#msg-draft .forward-check');
    await click('#save-selected');
    await visible(option(review));
    assert.match(await text('#destination-group'),/independent copies/);
    assert(!await evaluate(element('#destination-copy')+'.getClientRects().length'));
    await click(option(review));
    await click(option(moved));
    await value('#destination-note','Keep for later');
    await click(confirm);
    await wait(element(confirm)+".innerText==='Retry failed' && !"+element(confirm)+'.disabled');
    const errors = await text('#destination-feedback');
    assert.match(errors,/Review.*report\.pdf.*Attachment unavailable/);
    assert.match(errors,/Renamed.*report\.pdf.*Attachment unavailable/);
    const groupEntries = id=>entries(id).filter(e=>e.text==='Keep for later');
    for (const id of [review,moved]) assert.deepEqual(groupEntries(id).map(e=>e.message),['draft','summary']);
    await capture('retry');
    const local=path.join(env.DATA_DIR,'media_outbox','Groups/Demo/Media/Documents');
    mkdirSync(local,{recursive:true});
    writeFileSync(path.join(local,'report.pdf'),pdf);
    db.prepare("UPDATE messages SET media_status='saved' WHERE chat_id=? AND msg_id='report'").run(group);
    await click(confirm);
    await closed();
    for (const id of [review,moved]) {
      const items = groupEntries(id);
      assert.deepEqual(items.map(e=>e.message),['draft','report','summary']);
      assert(items.every(e=>e.kind==='snapshot'));
    }
    await open('Review');
    const report = groupEntries(review)[1];
    // Capture is asynchronous. The filename appears before its bytes are ready.
    await visible(entry(report.id)+' a.space-filename[href]');
    const download = async id=>{
      const r=await fetch(url+'/api/spaces/files/'+id);
      assert.equal(r.status,200);
      assert(Buffer.from(await r.arrayBuffer()).equals(pdf));
    };
    await download(report.id);
    await download(groupEntries(moved)[1].id);
    await value('#space-input','Unsent text');
    await click(more(report.id));
    await click(action('copy'));
    await click(option(review));
    await click(confirm);
    await closed();
    await open('Review');
    assert.equal(await evaluate(element('#space-input')+'.value'),'Unsent text');
    const secondReport = groupEntries(review).at(-1);
    await visible(more(secondReport.id));
    assert.notEqual(secondReport.id,report.id);
    await click(more(report.id));
    await click(action('select'));
    await visible('#entry-download');
    assert.equal(await text('#entry-download'),'Download file');
    await evaluate("window.downloadPaths=[];HTMLAnchorElement.prototype.click=function(){window.downloadPaths.push(this.href)}");
    await click('#entry-download');
    await click(entry(secondReport.id)+' .entry-check');
    assert.match(await text('#entry-download'),/2 files/);
    await click('#entry-download');
    const urls = await evaluate('window.downloadPaths');
    assert.equal(urls[0],url+'/api/spaces/files/'+report.id);
    assert.deepEqual(new URL(urls[1]).searchParams.get('ids').split(','),[report.id,secondReport.id]);
    const zip = await fetch(urls[1]);
    assert.equal(zip.status,200);
    const bytes = Buffer.from(await zip.arrayBuffer());
    assert.equal(bytes.readUInt32LE(bytes.length-22),0x06054b50);
    assert.equal(bytes.readUInt16LE(bytes.length-12),2);
    await click('#entry-cancel');
    console.log('PASS K mandatory group copies, per-item failures, two destinations, safe retry, original order, retained PDF and ZIP');

    // Capture only the explicit handoff. No browser write reaches the socket.
    await evaluate(`(()=>{
      const raw=window.fetch;
      window.fetch=async(p,o)=>{
        if (p==='/api/forward-space') {
          window.forwardAttempt={body:JSON.parse(o.body),action:o.headers['X-Archive-Action']};
          return Response.json({state:'sending'},{status:202});
        }
        if (window.forwardAttempt && p==='/api/forward-batch/'+window.forwardAttempt.body.key) {
          window.fetch=raw;
          return Response.json({state:'complete',sent:window.forwardAttempt.body.ids,total:1,done:1});
        }
        return raw(p,o);
      };
    })()`);
    await click(more(report.id));
    await click(action('forward'));
    await wait(element('#forward-to')+'.options.length>=2');
    assert.equal(await text('#forward-preview'),'report.pdf\nReport');
    await evaluate(`(()=>{const sel=document.querySelector('#forward-to');sel.value=${JSON.stringify(direct)};sel.dispatchEvent(new Event('change'))})()`);
    assert(!await evaluate(element('#forward-submit')+'.disabled'));
    await click('#forward-submit');
    await closed();
    const attempt=await evaluate('window.forwardAttempt');
    assert.equal(attempt.action,'forward-space');
    assert.equal(attempt.body.destination,direct);
    assert.equal(attempt.body.incarnation,directID);
    assert.equal(attempt.body.space_id,review);
    assert.deepEqual(attempt.body.ids,[report.id]);
    assert.match(attempt.body.revisions[0],/^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(attempt.body).sort(),['destination','ids','incarnation','key','revisions','space_id']);
    assert.equal(await evaluate("sessionStorage.getItem('wa.forwardTicket')"),null);
    console.log('PASS confirmed Space attachment forward passes only selected identities and revision to the simulated sender');

    const tag = '#space-dialog [aria-label="Hashtag (optional)"]';
    const editTag = async()=>{
      await click('#space-info');
      assert((await evaluate(spaceControls)).includes('Pin space'));
      await evaluate("[...document.querySelectorAll('#space-dialog button')].find(b=>b.textContent==='Edit space').click()");
      await visible(tag);
    };
    await editTag();
    await value(tag,'#READ');
    await click('#space-dialog button[type=submit]');
    await wait(element('#space-error')+".textContent.includes('another space')");
    await value(tag,'#विचार_१');
    await click('#space-dialog button[type=submit]');
    await closed();
    const settings = db.prepare('SELECT name,hashtag FROM spaces WHERE id=?');
    assert.deepEqual(settings.get(review),{name:'Review',hashtag:'#विचार_१'});
    await editTag();
    assert.equal(await evaluate(element(tag)+'.value'),'#विचार_१');
    await value(tag,'');
    await click('#space-dialog button[type=submit]');
    await closed();
    assert.deepEqual(settings.get(review),{name:'Review',hashtag:null});
    console.log('PASS G Space Info rejects archived case collision, stores Hindi tag without renaming and disables routing');
    await front(phone);
    await call('Page.navigate',{url:url+'/'});
    // The tab button exists before the deferred application scripts bind it.
    await visible('.chat-item[data-chat-id="'+direct+'"]');
    await click('#tab-mode-groups');
    await click('.chat-item[data-chat-id="'+group+'"]');
    await visible(dots('summary'));
    await wait('!'+element('#composer-input')+'.readOnly');
    await click(dots('summary'));
    await click(action('reply'));
    await visible('#composer-reply-bar');
    await value('#composer-input','Draft survives deletion');
    await front(desktop);
    await click(entry(groupEntries(review)[0].id)+' button.space-view');
    await visible(dots('report'));
    await click(dots('report'));
    await click(action('select'));
    await click('#msg-summary .forward-check');
    await click('#delete-selected');
    assert.match(await text('#archive-action-title'),/Discussion/);
    await archiveOnly();
    await click('#archive-action-submit');
    await closed();
    await wait('!'+element(dots('report'))+' && !'+element(dots('summary')));
    await visible(dots('draft'));
    assert.equal(deletions(),4);
    await download(report.id);
    assert.equal(entries(review).find(e=>e.id===report.id).message,null);
    console.log('PASS permanent group selection deletion preserves the saved independent file');
    await front(phone);
    await wait('!'+element(dots('report'))+' && !'+element(dots('summary'))+' && '+element('#composer-reply-bar')+".classList.contains('hidden')");
    await visible(dots('draft'));
    assert.equal(await evaluate(element('#composer-input')+'.value'),'Draft survives deletion');
    console.log('PASS group deletion syncs to a second tab, clears the unavailable reply and keeps the draft');

    // Simulate the self-chat timeline marker; faults.py tests its creation
    // and the routing transaction with the real server and fake account.
    await front(desktop);
    await call('Page.navigate',{url:url+'/'});
    await visible('.chat-item[data-chat-id="'+direct+'"]');
    await evaluate(`(()=>{
      const raw=window.fetch;
      window.fetch=async(p,o)=>{
        if (p==='/api/spaces'&&o?.method==='POST'&&JSON.parse(o.body).action==='link-hashtag') {
          window.linkedBody=JSON.parse(o.body);window.fetch=raw;
          return Response.json({id:'saved'});
        }
        const res=await raw(p,o);
        if(typeof p==='string'&&p.startsWith('/api/messages?')){
          const rows=await res.json(),m=rows.find(m=>m.msg_id==='second');
          if(m){m.unassigned_tag='#book';m.from_me=1;m.text_content='#book Chapter 1';}
          return Response.json(rows);
        }
        return res;
      };
    })()`);
    await click('.chat-item[data-chat-id="'+direct+'"]');
    await click('#msg-second .note-link');
    await visible(option(review));
    assert.equal(await text('#destination-title'),'Link hashtag');
    assert.equal(await evaluate(element(option(review))+'.type'),'radio');
    assert(await evaluate(element(confirm)+'.disabled'));
    assert(!await evaluate(element('#destination-archived')+'.getClientRects().length'));
    await click(option(review));
    assert.equal(await text(confirm),'Link and save');
    await click(confirm);
    await closed();
    assert.deepEqual(await evaluate('window.linkedBody'),{action:'link-hashtag',chat_id:direct,
      incarnation:directID,msg_id:'second',hashtag:'#book',space_id:review});
    await wait('!'+element('#msg-second .note-link'));
    console.log('PASS unmatched Notes tag offers one active destination and explicit Link and save');

    // Simulate the server's two photo rows per page. Only one side needs
    // the association when the other arrived in an earlier live update.
    await call('Page.navigate',{url:url+'/'});
    await visible('.chat-item[data-chat-id="'+direct+'"]');
    await evaluate(`(()=>{
      const raw=window.fetch;
      const ids=Array.from({length:6},(_,i)=>'sd'+i);
      const preview={ids,tag:'#pages',name:'Pages',duplicate:true,confirm:'1'.repeat(64)};
      window.photoFetches=[];
      window.hdRequests={};
      const canvas=document.createElement('canvas');
      canvas.width=32;canvas.height=24;
      const arrival=canvas.toDataURL('image/jpeg').split(',')[1];
      window.previewWidths=[];
      document.addEventListener('load',e=>{
        if(e.target.matches?.('#msg-sd5 .att-photo-btn img'))previewWidths.push(e.target.naturalWidth);
      },true);
      const src=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');
      Object.defineProperty(HTMLImageElement.prototype,'src',{...src,set(url){
        src.set.call(this,String(url).includes('/api/media?')?'/icon-192.png':url);
      }});
      window.fetch=async(p,o)=>{
        if (String(p).startsWith('/api/media?')){
          const mid=new URL(p,location.href).searchParams.get('mid');
          photoFetches.push(mid);
          const first=photoFetches.indexOf(mid)===photoFetches.length-1;
          if(mid==='sd6'||(first&&mid==='sd5'))throw Error('Offline');
          if(mid==='sd7'||(first&&mid==='sd4'))return new Response('broken',{headers:{'Content-Type':'image/jpeg'}});
          if(mid==='sd8')await new Promise(resolve=>{window.releaseStandard=resolve;});
          if(mid.startsWith('hd')){
            const response=await new Promise(resolve=>{hdRequests[mid]=resolve;});
            if(response==='offline')throw Error('Offline');
            if(response==='broken')return new Response('broken',{headers:{'Content-Type':'image/jpeg'}});
            return raw('/icon-512.png');
          }
          return raw('/icon-192.png');
        }
        if (p==='/api/spaces' && o?.method==='POST' && JSON.parse(o.body).action==='apply-photo-tag') {
          window.photoBody=JSON.parse(o.body);
          return Response.json({id:'retained'});
        }
        const res=await raw(p,o);
        if(typeof p==='string'&&p.startsWith('/api/messages?')){
          const rows=await res.json(),base=rows.find(m=>m.msg_id==='second');
          function page(i,hd) {
            const id=(hd?'hd':'sd')+i;
            return {...base,msg_id:id,_rowid:900+i+(hd?6:0),media_category:'Photos',msg_type:'imageMessage',
              media_status:'saved',file_name:id+'.png',media_rel_path:'demo/'+id+'.png',from_me:1,
              text_content:i?'':'#pages One',photo_review:!i&&!hd?preview:null,
              arrival_preview:(i===5&&hd || (i===6||i===8)&&!hd)?arrival:null,
              album_tags:i&&!hd?['#pages']:null,
              photo_pair:i%2===+hd?{parent:'sd'+i,hd:'hd'+i,ready:true}:null};
          }
          // Also cover a page containing only the HD child or only the parent.
          if(window.failedPreviews)return Response.json([page(6,false),page(6,true),page(7,true),page(8,false)]);
          return Response.json([...ids.map((_,i)=>page(i,false)),...[4,2,0,5,3,1].map(i=>page(i,true))]);
        }
        return res;
      };
    })()`);
    await click('.chat-item[data-chat-id="'+direct+'"]');
    await visible('#msg-sd0 [data-review-photos]');
    assert.equal(await evaluate("document.querySelectorAll('.msg-row .att-photo-btn').length"),6);
    assert.equal(await evaluate("document.querySelectorAll('.msg-row .change-label').length"),5);
    assert.equal(await text('#msg-sd3 .change-label'),'Saved via #pages');
    for(let i=5;i>=0;i--) {
      const selector=`#msg-sd${i} #msg-hd${i} img`;
      assert.match(await evaluate(element(selector)+'.dataset.original'),new RegExp('mid=sd'+i+'$'));
      assert.match(await evaluate(element(selector)+'.dataset.full'),new RegExp('mid=hd'+i+'$'));
      await evaluate(element(selector)+".scrollIntoView({block:'center',behavior:'instant'})");
      await wait(element(selector)+'.naturalWidth===192');
    }
    const expectedRequests=['sd0','sd1','sd2','sd3','sd4','sd4','sd5','sd5'];
    assert.deepEqual(await evaluate('photoFetches.slice().sort()'),expectedRequests);
    assert.deepEqual(await evaluate('previewWidths'),[192]);
    // Force a timeline redraw and check that the loaded image survives the
    // replacement of the surrounding row without a placeholder or another load.
    await evaluate(`window.beforeRefresh=${element('#msg-sd5 .att-photo-btn img')};
      window.oldRow=${element('#msg-sd5')};void 0`);
    await click('#chat-category-strip [data-cat="All"]');
    await wait('!oldRow.isConnected');
    assert(await evaluate(`beforeRefresh===${element('#msg-sd5 .att-photo-btn img')} &&
      beforeRefresh.naturalWidth===192 && !beforeRefresh.parentElement.dataset.photoState`));
    assert.deepEqual(await evaluate('photoFetches.slice().sort()'),expectedRequests);
    assert.deepEqual(await evaluate('previewWidths'),[192]);
    console.log('PASS standard preview survives refresh, skips arrival swap, retries one network and one decode failure');
    const lightbox=element('#lightbox-img');
    const previewMatches=id=>`${lightbox}.src===${element('#msg-sd'+id+' img')}.src && ${lightbox}.naturalWidth===192`;
    const openPhoto=async id=>{
      const selector='#msg-sd'+id+' .att-photo-btn';
      // No timer or network turn between clicking the photo and assigning its preview.
      assert(await evaluate(`(()=>{const b=${element(selector)};b.click();return ${lightbox}.src===b.querySelector('img').src &&
        ${element('#lightbox-loading')}.classList.contains('hidden')})()`));
      await wait(previewMatches(id));
      await wait(`typeof hdRequests.hd${id}==='function'`);
      assert.match(await evaluate(element('#lightbox-download')+'.href'),new RegExp('mid=hd'+id+'&download=1$'));
    };
    await openPhoto(0);
    await click('#btn-lightbox-next');
    await wait(previewMatches(1));
    await evaluate("hdRequests.hd0('ok')");
    await wait("typeof hdRequests.hd1==='function'");
    await click('#btn-zoom-in');
    const zoom=await text('#btn-zoom-reset');
    await evaluate("hdRequests.hd1('ok')");
    await wait(lightbox+'.naturalWidth===512');
    assert.equal(await text('#btn-zoom-reset'),zoom);
    await click('#btn-close-lightbox');
    await openPhoto(2);
    await evaluate("hdRequests.hd2('broken')");
    await wait(element('#lightbox-sub')+".textContent.includes('Showing preview')");
    assert(await evaluate(previewMatches(2)));
    await click('#btn-close-lightbox');
    await openPhoto(3);
    await click('#btn-close-lightbox');
    await evaluate("hdRequests.hd3('ok')");
    await delay(150);
    assert(!await evaluate(lightbox+".hasAttribute('src')"));
    console.log('PASS standard photo scroll, immediate viewer, delayed HD, zoom, damaged HD and late response after close');
    await click(dots('sd0'));
    await click(action('erase'));
    assert.match(await text('#archive-action-note'),/standard and HD/);
    await click('#archive-action-cancel');
    await closed();
    await click('#msg-sd0 [data-review-photos]');
    await fits('#photo-review');
    assert.match(await text('#photo-review-note'),/Remove the extra Space entry/);
    await click('#photo-review-cancel');
    assert(!await evaluate('window.photoBody'));
    await size(320,568);
    await tap('#msg-sd4 .att-photo-btn');
    await wait(previewMatches(4));
    await evaluate("hdRequests.hd4('offline')");
    await wait(element('#lightbox-sub')+".textContent.includes('Showing preview')");
    assert(await evaluate(previewMatches(4)));
    await click('#btn-close-lightbox');
    await tap('#msg-sd5 .att-photo-btn');
    await wait(previewMatches(5));
    await evaluate("hdRequests.hd5('ok')");
    await wait(lightbox+'.naturalWidth===512');
    await click('#btn-close-lightbox');
    await click('#msg-sd0 [data-review-photos]');
    await fits('#photo-review');
    await wait("!document.querySelector('#photo-review-apply').disabled");
    await click('#photo-review-apply');
    await closed();
    assert.deepEqual(await evaluate('window.photoBody'),{action:'apply-photo-tag',chat_id:direct,
      incarnation:directID,msg_id:'sd0',confirm:'1'.repeat(64)});
    await evaluate('window.failedPreviews=true;window.photoFetches=[];void 0');
    await click('#chat-category-strip [data-cat="All"]');
    await wait("typeof releaseStandard==='function'");
    assert(!await evaluate(element('#msg-sd8 img')+".hasAttribute('src')"));
    assert(!await evaluate("photoFetches.some(id=>id.startsWith('hd'))"));
    await tap('#msg-sd8 .att-photo-btn');
    await wait(lightbox+'.naturalWidth===32 && typeof hdRequests.hd8==="function"');
    await evaluate("releaseStandard();hdRequests.hd8('ok')");
    await wait(lightbox+'.naturalWidth===512');
    await click('#btn-close-lightbox');
    await wait(element('#msg-sd8 img')+'.naturalWidth===192');
    await evaluate(element('#msg-sd6')+".scrollIntoView({block:'center',behavior:'instant'})");
    await wait(element('#msg-sd6 img')+'.naturalWidth===32');
    await wait(element('#msg-hd7 .att-photo-btn')+".dataset.photoState==='failed'");
    assert.deepEqual(await evaluate('photoFetches.slice().sort()'),['hd8','sd6','sd6','sd7','sd7','sd8']);
    await tap('#msg-sd6 .att-photo-btn');
    await wait(lightbox+'.naturalWidth===32 && typeof hdRequests.hd6==="function"');
    await evaluate("hdRequests.hd6('ok')");
    await wait(lightbox+'.naturalWidth===512');
    await click('#btn-close-lightbox');
    await tap('#msg-hd7 .att-photo-btn');
    await wait("typeof hdRequests.hd7==='function'");
    await evaluate("hdRequests.hd7('ok')");
    await wait(lightbox+'.naturalWidth===512');
    await click('#btn-close-lightbox');
    assert.deepEqual(await evaluate("photoFetches.filter(id=>id.startsWith('hd'))"),['hd8','hd6','hd7']);
    console.log('PASS mobile paired previews: early tap, fallback after one retry, unavailable preview and HD only on demand');
    await size(1280);
    await call('Page.navigate',{url:url+'/'});
    await visible('.chat-item[data-chat-id="'+direct+'"]');
    console.log('PASS six paired photo bubbles from twelve rows, touch preview with offline and successful HD, desktop cancellation and phone album review');

    await click('#tab-mode-spaces');
    await click('#space-new');
    await value('#space-dialog [aria-label="Space name"]','Reading list');
    await value(tag,'#Books');
    await click('#space-dialog button[type=submit]');
    await closed();
    await wait(element('#space-name strong')+'?.innerText==="Reading list"');
    for (const label of ['Pin space','Unpin space']) {
      await click('#space-info');
      assert.match(await text('#space-dialog'),/#books/);
      await evaluate(`[...document.querySelectorAll('#space-dialog button')].find(b=>b.textContent===${JSON.stringify(label)}).click()`);
      await closed();
      await wait(`Boolean(document.querySelector('.space-row[aria-current=true] .space-pin'))===${label==='Pin space'}`);
      assert.equal(await text('.space-row strong'),'Inbox');
    }
    console.log('PASS New space saves the hashtag and ordinary pinning keeps Inbox first');
  } finally {db.close();}
};
