// Optional development rehearsal. Run in the loopback-only namespace in docs/BASELINE.md.
// Uses a temporary browser profile and no external automation package.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createInterface} = require('node:readline');
const {mkdtempSync,readFileSync,rmSync} = require('node:fs');
const {tmpdir,networkInterfaces} = require('node:os');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const Database = require('better-sqlite3');

assert.deepEqual(Object.keys(networkInterfaces()),['lo'],'Run in a loopback-only network namespace');
const flags = [];
if (process.getuid() === 0) {
  // Chromium refuses to start as namespace root. Never run as real root.
  const [inside,outside,length] = readFileSync('/proc/self/uid_map','utf8').trim().split(/\s+/).map(Number);
  assert.ok(inside === 0 && outside > 0 && length === 1,'Use unshare -Urn as an ordinary user');
  flags.push('--no-sandbox');
}
const dir = mkdtempSync(path.join(tmpdir(),'spaces-ui-'));
const env = {PATH:process.env.PATH,LANG:'C.UTF-8',HOME:dir,TMPDIR:dir,WA_SKIP_SOCKET:'1',PORT:'0',
  DATA_DIR:path.join(dir,'data'),RCLONE_REMOTE:path.join(dir,'drive'),RCLONE_CONFIG:'/dev/null',
  RCLONE_SERVE_URL:'http://127.0.0.1:1'};
let app,chrome,url;
async function start() {
  app = spawn(process.execPath,['server.js'],{cwd:path.resolve(__dirname,'..'),env,stdio:['ignore','pipe','inherit']});
  for await (const line of createInterface({input:app.stdout})) {
    const match = line.match(/http:\/\/127\.0\.0\.1:\d+/);
    if (match) { url = match[0]; return; }
  }
  throw Error('Isolated server did not start');
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const closed = once(child,'exit');
  child.kill();
  await closed;
}

// Chromium's DevTools pipe uses NUL-delimited JSON. Keep both targets open on
// different session IDs so the second tab can only learn changes from the app.
async function run() {
  await start();
  chrome = spawn('google-chrome',[...flags,'--headless','--disable-gpu','--disable-background-networking',
    '--no-first-run','--remote-debugging-pipe','--user-data-dir='+path.join(dir,'chrome'),'about:blank'],
    {env,stdio:['ignore','ignore','ignore','pipe','pipe']});
  const pending = new Map(), errors = [], actions = [];
  function disconnected() {
    for (const task of pending.values()) task.reject(Error('Chromium disconnected'));
    pending.clear();
  }
  chrome.once('error',disconnected);
  chrome.once('exit',disconnected);
  let sessionId,seq = 0,buffer = '';
  function call(method,params={}) {
    return new Promise((resolve,reject)=>{
      const id = ++seq;
      pending.set(id,{resolve,reject});
      chrome.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
    });
  }
  chrome.stdio[4].setEncoding('utf8');
  chrome.stdio[4].on('data',chunk=>{
    const messages = (buffer+chunk).split('\0');
    buffer = messages.pop();
    for (const message of messages) {
      const m = JSON.parse(message);
      if (m.id) {
        const task = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) task.reject(m.error);
        else task.resolve(m.result);
      }
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text);
      if (m.method === 'Network.requestWillBeSent' && m.params.request.method === 'POST')
        actions.push(new URL(m.params.request.url).pathname);
    }
  });
  async function evaluate(expression) {
    const r = await call('Runtime.evaluate',{expression,returnByValue:true});
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception.description);
    return r.result.value;
  }
  async function wait(expression) {
    for (let i=0; i<120; i++) {
      if (await evaluate(expression)) return;
      await delay(100);
    }
    throw Error('Timed out waiting for '+expression);
  }
  const element=selector=>'document.querySelector('+JSON.stringify(selector)+')';
  const visible=selector=>wait(element(selector)+'?.getClientRects().length');
  async function click(selector){
    await visible(selector);
    await evaluate('void '+element(selector)+'.click()');
  }
  async function tap(selector) {
    await visible(selector);
    const point = await evaluate(`(()=>{
      const node=${element(selector)};
      node.scrollIntoView({block:'center'});
      const rect=node.getBoundingClientRect();
      return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};
    })()`);
    await call('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
    await call('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  }
  async function value(selector,text){
    await visible(selector);
    await evaluate('(()=>{const n='+element(selector)+';n.value='+JSON.stringify(text)+';n.dispatchEvent(new Event("input",{bubbles:true}))})()');
  }
  async function size(width,height=780) {
    await call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<500});
    await call('Emulation.setTouchEmulationEnabled',{enabled:width<500});
  }
  async function tab(width){
    sessionId=undefined;
    const {targetId}=await call('Target.createTarget',{url:'about:blank'});
    sessionId=(await call('Target.attachToTarget',{targetId,flatten:true})).sessionId;
    await call('Runtime.enable');await call('Network.enable');await size(width);
    await call('Page.navigate',{url:url+'/'});
    await wait("document.readyState==='complete'&&!!document.querySelector('#tab-mode-spaces')");
    await click('#tab-mode-spaces');
    await visible('.space-row');
    await click('.space-row');
    await visible('#space-name strong');
    return sessionId;
  }
  const desktop=await tab(1280);
  const phone=await tab(375);
  sessionId=desktop;
  await call('Page.bringToFront');
  await click('#checklist-new');
  await click('.space-form button[type=submit]');
  await wait("document.querySelector('#space-error').innerText.includes('Add at least')");
  await value('[aria-label="Title (optional)"]','Weekend shopping');
  await value('.check-row input','Keep first');
  await evaluate(`document.querySelector('.check-row input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}))`);
  assert.equal(await evaluate("document.querySelectorAll('.check-row').length"),1);
  await evaluate(`document.querySelector('.check-row input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await click('.space-form .inspector-body>.btn-ghost');
  await value('.check-row:last-child input','Keep last');
  await evaluate(`(()=>{const data=new DataTransfer();data.setData('text/plain','Milk\\r\\n  \\r\\nRice\\r\\nदूध');document.querySelector('.check-row:nth-child(2) input').dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}))})()`);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.check-row input')].map(n=>n.value)"),['Keep first','Milk','Rice','दूध','Keep last']);
  await click('.check-row:last-child [title="Remove item"]');
  await click('.check-row:first-child [title="Remove item"]');
  const commit='.space-form button[type=submit]';
  await click(commit);
  await visible('.check-title');
  const labels="Array.from(document.querySelectorAll('.msg-bubble > .check-item span'),n=>n.innerText).join('|')";
  const toggle="document.querySelector('.check-toggle')?.textContent";
  const tick='.msg-bubble > .check-item input';
  await wait(labels+"==='Milk|Rice|दूध'");
  sessionId=phone;
  await wait(labels+"==='Milk|Rice|दूध'");
  console.log('PASS blank rejection, IME, CRLF paste, insertion, remove and two clients');
  sessionId=desktop;
  await click('.msg-bubble > .check-item:nth-of-type(2) input');
  await wait(toggle+"==='Show completed (1)'");
  await wait(labels+"==='Milk|दूध'");
  sessionId=phone;await call('Page.bringToFront');
  await wait(toggle+"==='Show completed (1)'");
  const edit=async()=>{
    await click('.msg-bubble:has(.check-title) .space-more');
    await evaluate("[...document.querySelectorAll('#space-dialog button')].find(b=>b.textContent==='Edit').click()");
    await visible('.check-row');
  };
  await edit();
  await click('.check-row:nth-child(2) [title="Move up"]');
  await value('.check-row:first-child input','Brown rice');
  await click(commit);
  await wait("!document.querySelector('#space-dialog').open");
  await wait("document.querySelector('.msg-bubble:has(.check-title) .space-meta').innerText.includes('Edited')");
  await click('.check-toggle');
  await wait("document.querySelector('.check-done span')?.innerText==='Brown rice'");
  await click('.check-toggle');
  await tap(tick);await wait(toggle+"==='Show completed (2)'");
  await tap(tick);await wait(toggle+"==='Show completed (3)'");
  await visible('.check-complete');
  await tap('.check-toggle');
  await visible('.check-done input');
  await tap('.check-toggle');
  await wait(toggle+"==='Show completed (3)'");
  console.log('PASS mobile touch completion and expansion');
  sessionId=desktop;
  await visible('.check-complete');
  await click('.check-toggle');
  assert.equal(await evaluate("document.querySelectorAll('.check-done input').length"),3);
  await click('.check-done input');
  await wait(labels+"==='Brown rice'");
  sessionId=phone;
  await wait(labels+"==='Brown rice'");
  console.log('PASS reorder checked item, edit, complete all, reopen, uncheck, bidirectional SSE');
  await evaluate('window.beforeRefresh=true');
  await call('Page.reload',{ignoreCache:true});
  await wait("!window.beforeRefresh && document.readyState==='complete'");
  await wait(labels+"==='Brown rice'");
  await wait(toggle+"==='Show completed (2)'");
  await click('#space-find');await value('#space-query','milk');
  await visible('.check-done mark');
  await click('#space-clear');
  await wait(toggle+"==='Show completed (2)'");
  await click('.check-toggle');
  await click('.check-done input');
  await wait(labels+"==='Brown rice|Milk'");
  await edit();await value('.check-row input','Discard me');
  await click('.space-form footer .btn-ghost');
  assert.equal(await evaluate(labels),'Brown rice|Milk');
  // A failed checkbox mutation must restore the old state visibly.
  await evaluate(`(()=>{const raw=window.fetch; window.fetch=(path,opts)=>{if(path==='/api/spaces'&&opts?.method==='POST'){window.fetch=raw;return Promise.resolve(new Response(JSON.stringify({error:'Fixture write failed'}),{status:503}))}return raw(path,opts)}})()`);
  await click(tick);
  await wait("document.querySelector('#toast-container').innerText.includes('Fixture write failed')");
  assert.equal(await evaluate(element(tick)+'.checked'),false);
  await wait(labels+"==='Brown rice|Milk'");
  console.log('PASS rejected check restores row and reports failure');
  // Change the stored checklist while both streams are down. A fresh connection must resync.
  env.PORT = new URL(url).port;
  await stop(app);
  const off=new Database(path.join(env.DATA_DIR,'db','archive.sqlite'),{fileMustExist:true});
  off.exec("UPDATE checklist_items SET checked=1 WHERE text='Milk'; UPDATE space_entries SET version=version+1 WHERE kind='checklist'");
  off.close();
  await start();
  await wait(labels+"==='Brown rice'");
  sessionId=desktop;await wait(labels+"==='Brown rice'");
  sessionId=phone;
  console.log('PASS actual server restart resyncs missed change on both clients');
  assert.deepEqual(errors,[]);
  assert.deepEqual(actions.filter(p=>/^\/api\/(live\/(typing|read)|send-|message-action|forward)/.test(p)),[]);
  console.log('PASS no browser exceptions or WhatsApp actions');
}
let deadline;
const timeout = new Promise((_,reject)=>{
  deadline = setTimeout(()=>reject(Error('UI rehearsal timed out')),150000);
});
Promise.race([run(),timeout]).catch(err=>{console.error(err);process.exitCode=1;}).finally(async()=>{
  clearTimeout(deadline);
  await stop(chrome);
  await stop(app);
  rmSync(dir,{recursive:true,force:true,maxRetries:3});
});
