// WhatsApp can put the parent key on the envelope that Baileys unwraps.
// Keep that association with the archived video, without changing the message
// used by the downloader or retaining the whole envelope.
export function withVideoAssociation(content, envelope) {
  if (!content?.videoMessage || content.messageContextInfo?.messageAssociation) return content;
  for (let i=0; envelope && i<6; i++) {
    const association=envelope.messageContextInfo?.messageAssociation;
    if (association) return {...content, messageContextInfo:{
      ...content.messageContextInfo, messageAssociation:association
    }};
    envelope=(envelope.associatedChildMessage || envelope.ephemeralMessage ||
      envelope.viewOnceMessage || envelope.viewOnceMessageV2 || envelope.deviceSentMessage)?.message;
  }
  return content;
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
