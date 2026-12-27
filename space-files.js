import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {contentDisposition} from './archive-utils.js';
import {inspectBytes} from './space-storage.js';

const limit = 100*1024*1024;
const typePattern = /^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/i;
function category(type) {
  if (type.startsWith('image/')) return 'Photos';
  if (type.startsWith('audio/')) return 'Audio';
  if (type.startsWith('video/')) return 'Videos';
  return 'Documents';
}

export function installSpaceFiles(app,{open,submit,tmp}) {
  let uploads = 0;
  app.post('/api/spaces/upload',async(req,res)=>{
    const token = req.get('X-Archive-Operation');
    if (req.get('X-Archive-Action') !== 'spaces' || !req.is('application/octet-stream')) return res.sendStatus(403);
    if (!token || !/^[a-f0-9]{32}$/.test(token)) return res.sendStatus(400);
    if (uploads >= 2) return res.sendStatus(429);
    if (Number(req.get('Content-Length')) > limit) return res.sendStatus(413);
    uploads++;
    const temp = path.join(tmp,randomUUID()+'.part');
    try {
      const meta = JSON.parse(decodeURIComponent(req.get('X-Space-File') || '{}'));
      const {name,mime='application/octet-stream',caption='',space_id,reply_to} = meta;
      if (Object.keys(meta).some(k=>!['name','mime','caption','space_id','reply_to'].includes(k)) ||
          typeof name !== 'string' || !name.trim() || ['.','..'].includes(name.trim()) || !name.isWellFormed() ||
          name.length>512 || /[\x00-\x1f\x7f/\\]/.test(name) ||
          typeof mime !== 'string' || mime.length>255 || !typePattern.test(mime) || typeof caption !== 'string' || caption.length>1024 ||
          typeof space_id !== 'string' || (reply_to !== undefined && typeof reply_to !== 'string')) return res.sendStatus(400);
      let size = 0;
      await pipeline(req,async function* (input) {
        for await (const chunk of input) {
          size += chunk.length;
          if (size > limit) throw Error('Upload exceeds limit');
          yield chunk;
        }
      },fs.createWriteStream(temp,{flags:'wx',mode:0o600}));
      if (!size) return res.sendStatus(400);
      const bytes = await inspectBytes(temp);
      const body = {action:'upload-file',space_id,reply_to,caption,sha256:bytes.sha256,
        file:{name,mime:mime.toLowerCase(),category:category(mime.toLowerCase())}};
      res.json(submit(token,body,{...bytes,path:temp}));
    } catch (err) {
      if (!res.destroyed) res.status(err.status || 400).json({error:'Attachment could not be saved.'});
    } finally {
      uploads--;
      fs.rmSync(temp,{force:true});
    }
  });

  app.get('/api/spaces/files/:id',async(req,res)=>{
    let reader;
    try {
      reader = await open(req.params.id,size=>{
        if (!req.headers.range) return;
        const ranges = req.range(size);
        return ranges.type === 'bytes' && ranges.length === 1 ? ranges[0] : -1;
      });
      if (!reader) return res.sendStatus(404);
      if (reader.invalid) return res.set('Content-Range','bytes */'+reader.size).sendStatus(416);
      if (res.destroyed) return;
      const {info,size,start,end,partial,stream} = reader;
      const base = info.mime.split(';',1)[0].trim();
      const type = typePattern.test(base) ? base : 'application/octet-stream';
      const inline = req.query.inline === '1' && /^(image\/(jpeg|png|webp|gif|avif)|audio\/[\w.+-]+|video\/[\w.+-]+|application\/pdf)$/i.test(type);
      res.set({'Content-Type':type,'Content-Disposition':contentDisposition(inline?'inline':'attachment',info.name),
        'Content-Security-Policy':"sandbox; default-src 'none'; media-src 'self'; img-src 'self'",
        'Accept-Ranges':'bytes','Content-Length':String(end-start+1)});
      if (partial) res.status(206).set('Content-Range',`bytes ${start}-${end}/${size}`);
      if (req.method === 'HEAD') return res.end();
      await pipeline(stream,res);
    } catch {
      if (!res.headersSent && !res.destroyed) res.status(503).send('Attachment unavailable. Retry later.');
      else res.destroy();
    } finally { reader?.destroy?.(); }
  });
}
