// WhatsApp puts album and dual-upload parent keys on a wrapper Baileys
// unwraps. Preserve the relationship without copying the whole envelope.
export function withMediaAssociation(content, envelope) {
  if (content?.messageContextInfo?.messageAssociation) return content;
  for (let i=0; envelope && i<10; i++) {
    const association=envelope.messageContextInfo?.messageAssociation;
    if (association) return {...content, messageContextInfo:{
      ...content.messageContextInfo, messageAssociation:association
    }};
    envelope=(envelope.associatedChildMessage || envelope.ephemeralMessage ||
      envelope.viewOnceMessage || envelope.viewOnceMessageV2 || envelope.viewOnceMessageV2Extension ||
      envelope.documentWithCaptionMessage || envelope.deviceSentMessage)?.message;
  }
  return content;
}

export function isQualityChild(media, association) {
  return [2,4,8,'HD_VIDEO_CHILD','HD_IMAGE_CHILD','HEVC_VIDEO_CHILD'].includes(media?.contextInfo?.pairedMediaType)
    || [5,10,19,'HD_VIDEO_DUAL_UPLOAD','HD_IMAGE_DUAL_UPLOAD','HEVC_VIDEO_DUAL_UPLOAD'].includes(association?.associationType);
}

function photo(row) {
  if (!row?.sender_jid || !row.raw_message) return;
  let raw;
  try { raw=JSON.parse(row.raw_message); } catch { return; }
  const image=raw?.imageMessage, role=image?.contextInfo?.pairedMediaType;
  const child=role===4 || role==='HD_IMAGE_CHILD';
  if (!child && role!==3 && role!=='SD_IMAGE_PARENT') return;
  const a=raw.messageContextInfo?.messageAssociation;
  let parent,album;
  if (a) {
    const id=a.parentMessageKey?.id;
    const peer=a.parentMessageKey?.remoteJid;
    if (typeof id!=='string' || !id || id.length>180 || id===row.msg_id) return;
    if (peer && peer!==row.chat_id && !(typeof peer==='string' &&
        ((peer.endsWith('@lid') && row.chat_id.endsWith('@s.whatsapp.net')) ||
         (peer.endsWith('@s.whatsapp.net') && row.chat_id.endsWith('@lid'))))) return;
    if ([1,'MEDIA_ALBUM'].includes(a.associationType)) album=id;
    else if (child && [10,'HD_IMAGE_DUAL_UPLOAD'].includes(a.associationType)) parent=id;
    else return;
  }
  const thumb=image.jpegThumbnail?.data ?? image.jpegThumbnail;
  const {raw_message,...fields}=row;
  return {...fields,child,parent,album,width:image.width,height:image.height,
    forwarded:!!(image.contextInfo?.isForwarded || image.contextInfo?.forwardingScore>0),
    thumb:typeof thumb==='string' && thumb.length>=32 ? thumb : null};
}

function photoMatch(base,hd) {
  if (!base || base.child || !hd?.child || base.sender_jid!==hd.sender_jid || base.forwarded!==hd.forwarded ||
      base.from_me!==hd.from_me || (hd.text_content && hd.text_content!==base.text_content) ||
      (hd.reply_to_id && hd.reply_to_id!==base.reply_to_id)) return false;
  if (hd.parent) return hd.parent===base.msg_id;
  // Older archives discarded the envelope. A burst can arrive in a different
  // order in each resolution. Never use position, timestamp or size alone.
  return base.thumb && base.thumb===hd.thumb && (!hd.album || base.album===hd.album) &&
    Math.abs(hd.timestamp-base.timestamp)<=60 &&
    base.width>0 && base.height>0 && hd.width>=base.width && hd.height>=base.height &&
    Math.abs((hd.width*base.height)/(hd.height*base.width)-1)<0.02;
}

export function photoPairLookup(db) {
  // Exact WhatsApp keys also work when the HD delivery is delayed. The
  // partial index skips unassociated images and tolerates older invalid JSON.
  const parent=`CASE WHEN json_valid(raw_message) THEN json_extract(raw_message,
    '$.messageContextInfo.messageAssociation.parentMessageKey.id') END`;
  const associated=`media_category='Photos' AND instr(raw_message,'messageAssociation')>0`;
  db.exec(`CREATE INDEX IF NOT EXISTS photo_associations ON messages(chat_id,${parent}) WHERE ${associated}`);
  const select=`SELECT chat_id,msg_id,sender_jid,from_me,timestamp,text_content,reply_to_id,media_status,raw_message
    FROM messages WHERE chat_id=? AND media_category='Photos' AND media_status IN ('pending','saved')
    AND media_rel_path IS NOT NULL AND revoked_at IS NULL AND edited_at IS NULL
    AND instr(raw_message,'pairedMediaType')>0`;
  const byId=db.prepare(`${select} AND msg_id=?`);
  const exact=db.prepare(`${select} AND ${associated} AND ${parent}=? LIMIT 3`);
  const nearby=db.prepare(`${select} AND timestamp BETWEEN ? AND ? LIMIT 241`);
  function lookup(chat,id,cache=new Map()) {
    const r=photo(byId.get(chat,id));
    if (!r) return;
    const direct=r.parent ? photo(byId.get(chat,r.parent)) : !r.child && r;
    if (direct) {
      const children=exact.all(chat,direct.msg_id).map(photo).filter(h=>h?.parent && photoMatch(direct,h));
      if (children.length===1 && (!r.child || children[0].msg_id===id)) return {base:direct,hd:children[0]};
      if (children.length) return;
    }
    if (r.parent) return;
    // Keep a bounded window per chat for a page, including candidates on
    // either side of a page boundary. Check uniqueness in both directions.
    let batch=cache.get(chat);
    if (!batch || Math.abs(batch.at-r.timestamp)>60) {
      const rows=nearby.all(chat,r.timestamp-180,r.timestamp+180);
      batch={at:r.timestamp,items:rows.length>240 ? [] : rows.map(photo).filter(Boolean)};
      cache.set(chat,batch);
    }
    const items=batch.items.filter(p=>!p.parent);
    const parents=r.child ? items.filter(p=>photoMatch(p,r)) : [r];
    if (parents.length!==1) return;
    const base=parents[0], children=items.filter(h=>photoMatch(base,h));
    if (children.length!==1) return;
    const hd=children[0];
    if (!r.child && items.some(p=>p.msg_id!==id && photoMatch(p,hd))) return;
    if (r.child && exact.get(chat,base.msg_id)) return;
    return {base,hd};
  }
  function annotate(rows) {
    const cache=new Map();
    for (const m of rows) {
      if (m.media_category!=='Photos' || !m.chat_id) continue;
      const pair=lookup(m.chat_id,m.msg_id,cache);
      if (pair) m.photo_pair={parent:pair.base.msg_id,hd:pair.hd.msg_id,ready:pair.hd.media_status==='saved'};
    }
    return rows;
  }
  return {lookup,annotate};
}

const roles=new Map([
  ['SD_VIDEO_PARENT',1],['HD_VIDEO_CHILD',2],
  ['HEVC_VIDEO_PARENT',7],['HEVC_VIDEO_CHILD',8]
]);
function video(row) {
  if (!row?.sender_jid || !row.raw_message) return null;
  let raw;
  try { raw=JSON.parse(row.raw_message); } catch { return null; }
  const v=raw?.videoMessage, tag=v?.contextInfo?.pairedMediaType;
  const role=roles.get(tag) ?? tag;
  if (![1,2,7,8].includes(role) || v.gifPlayback) return null;
  const association=raw.messageContextInfo?.messageAssociation;
  const hevc=role===7 || role===8;
  let parentId;
  if (association && role%2===0) {
    const expected=hevc ? [19,'HEVC_VIDEO_DUAL_UPLOAD'] : [5,'HD_VIDEO_DUAL_UPLOAD'];
    parentId=association.parentMessageKey?.id;
    if (!expected.includes(association.associationType) || !parentId) return null;
  }
  const {raw_message,...fields}=row;
  return {...fields, role, hevc, parentId, seconds:v.seconds, width:v.width, height:v.height};
}

function matches(base, hd) {
  if (!base || base.role+1!==hd.role || base.sender_jid!==hd.sender_jid ||
      base.from_me!==hd.from_me || (hd.text_content && hd.text_content!==base.text_content) ||
      (hd.reply_to_id && hd.reply_to_id!==base.reply_to_id)) return false;
  if (hd.parentId) return hd.parentId===base.msg_id;
  // Legacy rows lost the outer key. Require complementary WhatsApp markers,
  // the same duration, compatible aspect ratios and a unique match both ways.
  return hd.timestamp>=base.timestamp && hd.timestamp-base.timestamp<=60 &&
    hd.seconds>0 && hd.seconds===base.seconds &&
    base.width>0 && base.height>0 && hd.width>=base.width && hd.height>=base.height &&
    Math.abs((hd.width*base.height)/(hd.height*base.width)-1)<0.02;
}

export function videoPairLookup(db) {
  const select=`SELECT msg_id,sender_jid,from_me,timestamp,text_content,reply_to_id,media_status,raw_message
    FROM messages WHERE chat_id=? AND media_category='Videos' AND mime_type='video/mp4'
    AND media_status IN ('pending','saved') AND media_rel_path IS NOT NULL
    AND NOT coalesce(revoked_at,0) AND NOT coalesce(edited_at,0)`;
  const byId=db.prepare(`${select} AND msg_id=?`);
  const nearby=db.prepare(`${select} AND timestamp BETWEEN ? AND ? LIMIT 65`);
  return function annotate(rows) {
    for (const m of rows) {
      if (m.media_category!=='Videos') continue;
      const hd=video(byId.get(m.chat_id,m.msg_id));
      if (!hd || hd.role%2) continue;
      let base;
      if (hd.parentId) {
        base=video(byId.get(m.chat_id,hd.parentId));
        if (!matches(base,hd)) continue;
      } else {
        const window=nearby.all(m.chat_id,hd.timestamp-60,hd.timestamp+60);
        if (window.length>=65) continue;
        const candidates=window.map(video).filter(Boolean);
        const parents=candidates.filter(p=>matches(p,hd));
        if (parents.length!==1) continue;
        base=parents[0];
        if (candidates.some(c=>c.msg_id!==hd.msg_id && matches(base,c))) continue;
      }
      m.video_pair={parent:base.msg_id, hevc:hd.hevc, ready:base.media_status==='saved'};
    }
    return rows;
  };
}
