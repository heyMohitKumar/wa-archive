import Database from 'better-sqlite3';
import path from 'node:path';
import { contentDisposition, sanitizePathSegment } from './archive-utils.js';

// Separate from the message DB: profile photos are expendable and never enter Drive backups.
export function profileCache({dir,socket,chat,fetchImage=fetch,now=Date.now}) {
  const db=new Database(path.join(dir,'profile-cache.sqlite'));
  db.pragma('cache_size=-256');
  db.exec(`
    CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY, until INTEGER NOT NULL, bytes BLOB, mime TEXT);
    CREATE TABLE IF NOT EXISTS photos_full(id TEXT PRIMARY KEY, until INTEGER NOT NULL, bytes BLOB, mime TEXT);
  `);
  const getPreview=db.prepare('SELECT * FROM photos WHERE id=? AND until>?');
  const putPreview=db.prepare('INSERT OR REPLACE INTO photos VALUES(?,?,?,?)');
  const trimPreview=db.prepare('DELETE FROM photos WHERE id IN (SELECT id FROM photos WHERE bytes IS NOT NULL ORDER BY until DESC LIMIT -1 OFFSET 160)');
  const getFull=db.prepare('SELECT * FROM photos_full WHERE id=? AND until>?');
  const putFull=db.prepare('INSERT OR REPLACE INTO photos_full VALUES(?,?,?,?)');
  const trimFull=db.prepare('DELETE FROM photos_full WHERE id IN (SELECT id FROM photos_full WHERE bytes IS NOT NULL ORDER BY until DESC LIMIT -1 OFFSET 32)');

  const pending=new Map(), versions=new Map();
  let next=0,blocked=0,chain=Promise.resolve();
  const min=60000, previewLimit=192*1024, fullLimit=2*1024*1024;

  async function downloadImage(url, maxBytes, timeoutMs) {
    const u=new URL(url);
    if(u.protocol!=='https:'||!/(^|\.)(whatsapp\.net|whatsapp\.com|fbcdn\.net|fbsbx\.com)$/.test(u.hostname))throw Error('Invalid photo host');
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
    try{
      const response=await fetchImage(u,{signal:controller.signal,redirect:'error'});
      if(!response.ok||Number(response.headers.get('content-length'))>maxBytes)throw Object.assign(Error('Photo unavailable'),{status:response.status});
      const chunks=[];let size=0;
      for await(const c of response.body){size+=c.length;if(size>maxBytes)throw Error('Large photo');chunks.push(c);}
      const b=Buffer.concat(chunks);
      const mime=b[0]===255&&b[1]===216?'image/jpeg':b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))?'image/png':b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP'?'image/webp':null;
      if(!mime)throw Error('Invalid photo format');
      return {bytes:b,mime};
    } finally{clearTimeout(timer);controller.abort();}
  }

  async function load(id, mode, version) {
    const isFull = mode === 'full';
    const slotKey = `${mode}:${id}`;
    const getStmt = isFull ? getFull : getPreview;
    const putStmt = isFull ? putFull : putPreview;
    const trimStmt = isFull ? trimFull : trimPreview;
    const maxBytes = isFull ? fullLimit : previewLimit;

    let bytes=null,mime=null,life=6*60*min;
    if (now()<blocked || !socket()) return null;
    await new Promise(r=>setTimeout(r,Math.max(0,next-now())));
    next=now()+1500;
    if(now()<blocked || !socket()) return null;

    const tryFetch = async (waType, timeoutMs) => {
      const url=await socket().profilePictureUrl(id,waType,timeoutMs);
      if(!url) return null;
      return downloadImage(url, maxBytes, timeoutMs + 2000);
    };

    try {
      if (isFull) {
        let img = null;
        try {
          img = await tryFetch('image', 8000);
        } catch (err) {
          const code = err?.output?.statusCode || err?.status;
          if (code === 429) { blocked = now() + 5 * min; throw err; }
          // Fall back to preview if full-resolution image is unavailable or fails
          try {
            img = await tryFetch('preview', 6000);
            if (img) life = 10 * min; // Allow retrying full-res sooner when fallback was used
          } catch (fbErr) {
            throw fbErr;
          }
        }
        if (img) {
          bytes = img.bytes;
          mime = img.mime;
          if (life === 6 * 60 * min) life = 24 * 60 * min;
        }
      } else {
        const img = await tryFetch('preview', 6000);
        if (img) {
          bytes = img.bytes;
          mime = img.mime;
          life = 24 * 60 * min;
        }
      }
    }catch(e){
      const code=e.output?.statusCode||e.status;
      if(code===429)blocked=now()+5*min;
      if(![401,403,404].includes(code))life=2*min;
    }

    if(version!==(versions.get(slotKey)||0)) return getStmt.get(id,now());
    const until=now()+life;
    putStmt.run(id,until,bytes,mime);
    trimStmt.run();
    db.prepare(`DELETE FROM ${isFull ? 'photos_full' : 'photos'} WHERE until<=?`).run(now());
    return {until,bytes,mime};
  }

  function invalidate(id,removed=false){
    if(!id)return;
    for (const mode of ['preview','full']) {
      const slotKey = `${mode}:${id}`;
      if(pending.has(slotKey))versions.set(slotKey,(versions.get(slotKey)||0)+1);
    }
    if(removed){
      const until = now()+6*60*min;
      putPreview.run(id,until,null,null);
      putFull.run(id,until,null,null);
    } else {
      db.prepare('DELETE FROM photos WHERE id=?').run(id);
      db.prepare('DELETE FROM photos_full WHERE id=?').run(id);
    }
  }

  function extForMime(mimeType) {
    if (mimeType === 'image/png') return '.png';
    if (mimeType === 'image/webp') return '.webp';
    return '.jpg';
  }

  function install(app){
    // Batch only the existing thumbnail cache. Never turn a sidebar page
    // into a burst of WhatsApp requests or send full-resolution photos here.
    app.post('/api/profile-previews',(req,res)=>{
      const items=req.body?.items;
      if(!Array.isArray(items)||items.length>50||items.some(x=>
        typeof x?.id!=='string'||!x.id||x.id.length>180||
        typeof x.g!=='string'||!x.g||x.g.length>128))return res.sendStatus(400);
      const time=now();
      let budget=128*1024;
      const previews=items.map(({id,g})=>{
        if(chat(id)?.incarnation!==g)return false;
        const row=getPreview.get(id,time);
        if(!row)return null; // uncached; normal paced route can look it up
        if(!row.bytes)return false; // known missing or private
        if(row.bytes.length>budget)return null;
        budget-=row.bytes.length;
        return `data:${row.mime};base64,${row.bytes.toString('base64')}`;
      });
      res.set('Cache-Control','private, no-store').json(previews);
    });
    app.get('/api/profile-photo',async(req,res)=>{
      const id=req.query.chat_id;
      const mode=req.query.size==='full'?'full':'preview';
      const forceDownload=req.query.download==='1';
      const c=typeof id==='string'&&chat(id);
      if(!c||req.query.g&&req.query.g!==c.incarnation)return res.sendStatus(404);
      const getStmt = mode === 'full' ? getFull : getPreview;
      const slotKey = `${mode}:${id}`;

      const sendRow = (row, fallbackPreview = false) => {
        if(!row.bytes) return res.status(204).end();
        const maxAge = fallbackPreview ? 60 : Math.min(600,Math.max(1,Math.floor((row.until-now())/1000)));
        res.set('Cache-Control',`private, max-age=${maxAge}`);
        if (fallbackPreview) res.set('X-Photo-Fallback', 'preview');
        if (forceDownload) {
          const base = sanitizePathSegment(c.display_name || 'Contact', 60);
          res.set('Content-Disposition', contentDisposition('attachment', `${base} - Profile Photo${extForMime(row.mime)}`));
        }
        return res.type(row.mime).send(row.bytes);
      };

      try{
        let row=getStmt.get(id,now());
        if(!row&&req.query.cached==='1')return res.set('Cache-Control','no-store').status(204).end();
        if(!row){
          if(!pending.has(slotKey)){
            const isOffline = !socket();
            if(isOffline||pending.size>=6||now()<blocked){
              if(mode==='full'){
                const cachedPrev=getPreview.get(id,now());
                if(cachedPrev?.bytes) return sendRow(cachedPrev, true);
              }
              if(isOffline) return res.set('Cache-Control','no-store').sendStatus(503);
              return res.set({'Retry-After':'60','Cache-Control':'no-store'}).sendStatus(429);
            }
            const v=versions.get(slotKey)||0;
            const job=chain.then(()=>load(id,mode,v)).finally(()=>{pending.delete(slotKey);versions.delete(slotKey);});
            chain=job.catch(()=>{});
            pending.set(slotKey,job);
          }
          row=await pending.get(slotKey);
        }
        if(!row || (!row.bytes && mode==='full')){
          if(mode==='full'){
            const cachedPrev=getPreview.get(id,now());
            if(cachedPrev?.bytes) return sendRow(cachedPrev, true);
          }
          if(!row) return res.set('Cache-Control','no-store').sendStatus(503);
        }
        return sendRow(row, false);
      }catch{
        return res.set('Cache-Control','no-store').sendStatus(503);
      }
    });
  }
  return {install,invalidate};
}
