import path from "node:path";
import { createHash } from "node:crypto";

export function identityTag(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,24);
}

export function bytePrefix(text, max) {
  if(Buffer.byteLength(text)<=max) return text;
  let out='', bytes=0;
  for(const {segment} of graphemeSegmenter.segment(text)){
    bytes+=Buffer.byteLength(segment);
    if(bytes>max) break;
    out+=segment;
  }
  return out.trimEnd();
}

export function mediaName(label, chat, id, extension) {
  const ext=/^[a-z0-9]{1,16}$/i.test(extension) ? extension : 'bin';
  const suffix=` [${identityTag(chat,id)}].${ext}`;
  return bytePrefix(label,240-Buffer.byteLength(suffix))+suffix;
}

// A chat upgrade may commit between resolving metadata and resuming an
// awaited caller. Only use the latest folder of the same chat generation.
export function currentArchiveChat(snapshot, lookup) {
  if (!snapshot) return null;
  const current=lookup.get(snapshot.chat_id);
  return current && current.incarnation===snapshot.incarnation ? current : null;
}

const graphemeSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("und", { granularity: "grapheme" })
  : null;

// Remove unpaired UTF-16 surrogates, ASCII control/DEL bytes, and invisible bidi/BOM marks.
// Preserves ZWJ (\u200D) and ZWNJ (\u200C) which are required for emoji sequences and Devanagari/Indic conjuncts.
export function stripUnsafeUnicode(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .normalize("NFC")
    .replace(/[\x00-\x1F\x7F\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "");
}

// Slice a string to at most `maxCodeUnits` UTF-16 code units without splitting
// surrogate pairs, ZWJ emoji clusters, or Devanagari combining-mark clusters.
export function sliceGraphemes(str, maxCodeUnits) {
  const s = String(str || "");
  if (!Number.isFinite(maxCodeUnits) || maxCodeUnits <= 0) return "";
  if (s.length <= maxCodeUnits) return s;

  if (graphemeSegmenter) {
    let out = "";
    for (const { segment } of graphemeSegmenter.segment(s)) {
      if (out.length + segment.length > maxCodeUnits) break;
      out += segment;
    }
    return out;
  }

  let out = "";
  for (const ch of s) {
    if (out.length + ch.length > maxCodeUnits) break;
    out += ch;
  }
  return out;
}

export function sanitizePathSegment(str, maxLen = 70) {
  if (!str) return "Unknown";
  const cleaned = stripUnsafeUnicode(str)
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const sliced = sliceGraphemes(cleaned, maxLen)
    .replace(/\.+$/g, "")
    .trim();
  if (!sliced || /^\.+$/.test(sliced)) return "Unknown";
  return sliced;
}

export function cleanDisplayString(val) {
  if (!val || typeof val !== "string") return null;
  const cleaned = stripUnsafeUnicode(val).replace(/\s+/g, " ").trim();
  if (!cleaned || /^\.+$/.test(cleaned)) return null;
  if (
    cleaned.endsWith("@s.whatsapp.net") ||
    cleaned.endsWith("@lid") ||
    cleaned.endsWith("@g.us") ||
    cleaned.endsWith("@bot")
  ) {
    return null;
  }
  return cleaned;
}

// Build a guaranteed-ASCII, RFC 5987 compliant Content-Disposition header value.
// Never throws ERR_INVALID_CHAR for Hindi, Devanagari, emojis, quotes, or control chars.
export function contentDisposition(type, rawFileName) {
  const disp = type === "inline" ? "inline" : "attachment";
  const cleaned = stripUnsafeUnicode(rawFileName || "download")
    .replace(/[/\\<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "") || "download";

  const asciiExt = cleaned.match(/\.[A-Za-z0-9]{1,10}$/)?.[0] || "";
  const stem = cleaned.slice(0,cleaned.length-asciiExt.length);
  // Keep the original basename within a normal filesystem component. If it
  // must be shortened for download, keep the extension and the search label.
  const rawStem = bytePrefix(stem,255-asciiExt.length);
  const finalName = (rawStem || 'download') + asciiExt;

  let asciiStem = rawStem
    .replace(/[^\x20-\x7E]/g, "_")
    .replace(/["\\;]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_ .]+|[_ .]+$/g, "")
    .slice(0, 120);

  if (!asciiStem || !/[A-Za-z0-9]/.test(asciiStem)) {
    asciiStem = "download";
  }

  const asciiFallback = `${asciiStem}${asciiExt}`;
  const utf8Encoded = encodeURIComponent(finalName).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );

  return `${disp}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

export function safeEncodePathSegments(relPath) {
  return String(relPath || "")
    .split("/")
    .map((seg) => encodeURIComponent(stripUnsafeUnicode(seg)))
    .join("/");
}

// Unwrap nested WhatsApp message wrappers (pure JS, no Baileys runtime dependency)
export function unwrapRawMessageObject(raw) {
  let cur = raw;
  for (let i = 0; i < 8 && cur && typeof cur === "object"; i++) {
    const next =
      cur.ephemeralMessage?.message ||
      cur.viewOnceMessage?.message ||
      cur.viewOnceMessageV2?.message ||
      cur.viewOnceMessageV2Extension?.message ||
      cur.documentWithCaptionMessage?.message ||
      cur.editedMessage?.message ||
      cur.protocolMessage?.editedMessage ||
      cur.associatedChildMessage?.message ||
      cur.botInvokeMessage?.message ||
      cur.botTaskMessage?.message ||
      cur.botForwardedMessage?.message ||
      cur.deviceSentMessage?.message;
    if (!next || typeof next !== "object") break;
    cur = next;
  }
  return cur;
}

export function extractRawFileName(rawMessage, full=false) {
  if (!rawMessage) return null;
  let parsed = rawMessage;
  if (typeof rawMessage === "string") {
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;

  const unwrapped = unwrapRawMessageObject(parsed);
  if (!unwrapped || typeof unwrapped !== "object") return null;

  const doc = unwrapped.documentMessage;
  const candidate =
    doc?.fileName ||
    unwrapped.imageMessage?.fileName ||
    unwrapped.videoMessage?.fileName ||
    unwrapped.audioMessage?.fileName ||
    unwrapped.stickerMessage?.fileName ||
    doc?.title ||
    null;

  if (typeof candidate !== "string") return null;
  const cleaned = stripUnsafeUnicode(candidate)
    .replace(/[/\\<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned || /^\.+$/.test(cleaned)) return null;
  return full ? cleaned : sliceGraphemes(cleaned, 180);
}

function stripArchivePrefix(archiveName) {
  if (!archiveName || typeof archiveName !== "string") return "";
  const ext = path.posix.extname(archiveName);
  let base = ext ? archiveName.slice(0, -ext.length) : archiveName;
  base = base.replace(/^\d{4}-\d{2}-\d{2}\s+\d{4}\s+(?:from|to)\s+.+?\s+-\s+/i, "");
  base = base.replace(/\s*\[(?:[a-f0-9]{5,8}|[a-f0-9]{24})\]$/i, "").trim();
  if (!base || /^\.+$/.test(base)) return "";
  return `${base}${ext}`;
}

export function resolveDownloadFileName({ row, relPath, extFromMime = null, dateParts = null, full=false }) {
  const pathExt = path.posix.extname(String(relPath || row?.file_name || "")).toLowerCase();
  const cleanMimeExt = extFromMime ? `.${String(extFromMime).replace(/^\./, "").toLowerCase()}` : "";
  const fallbackExt = /^\.[a-z0-9]{1,10}$/.test(pathExt)
    ? pathExt
    : /^\.[a-z0-9]{1,10}$/.test(cleanMimeExt)
      ? cleanMimeExt
      : "";

  const orig = extractRawFileName(row?.raw_message,full);
  if (orig) {
    const hasExt = /\.[A-Za-z0-9]{1,10}$/.test(orig);
    return hasExt || !fallbackExt ? orig : `${orig}${fallbackExt}`;
  }

  if (row?.media_category === "Documents" && row?.file_name) {
    const stripped = stripArchivePrefix(row.file_name);
    if (stripped && !/^Document(\.[a-z0-9]+)?$/i.test(stripped)) {
      return stripped;
    }
  }

  const labelByCat = {
    Photos: "WhatsApp Photo",
    Videos: "WhatsApp Video",
    "Voice Notes": "WhatsApp Voice Note",
    Audio: "WhatsApp Audio",
    Stickers: "WhatsApp Sticker",
    Documents: "WhatsApp Document"
  };
  const label = labelByCat[row?.media_category] || "WhatsApp Attachment";
  const stamp = dateParts
    ? `${dateParts.dateStr} ${String(dateParts.timeReadable || dateParts.timeCompact || "").replace(/:/g, "")}`.trim()
    : "";
  const base = stamp ? `${label} ${stamp}` : label;
  return `${base}${fallbackExt}`;
}

// A forwarding target must be unambiguous: no bare international prefixes,
// extensions, or arbitrary text with a number embedded in it.
export function forwardPhone(value) {
  if (typeof value !== 'string' || value.length > 120) return null;
  const raw=value.trim();
  if (!/^\+?[\d\s().-]+$/.test(raw)) return null;
  const compact=raw.replace(/[\s().-]/g,'');
  if (/^[6-9]\d{9}$/.test(compact)) return '+91'+compact;
  return /^\+[1-9]\d{6,14}$/.test(compact) ? compact : null;
}

export async function verifyForwardPhone(sock, value) {
  const phone=forwardPhone(value);
  if (!phone) throw Error('Enter a 10-digit Indian mobile number or an international number starting with +.');
  const jid=phone.slice(1)+'@s.whatsapp.net';
  let matches, timer;
  try {
    matches=await Promise.race([
      sock.onWhatsApp(jid),
      new Promise((_,reject)=>{timer=setTimeout(reject,15000);})
    ]);
  } catch {
    throw Error('Could not verify this number on WhatsApp. Please try again.');
  } finally {clearTimeout(timer);}
  if (!Array.isArray(matches)) throw Error('WhatsApp could not verify this number. Please try again.');
  if (!matches.length || matches[0]?.exists===false) throw Error(`${phone} is not registered on WhatsApp.`);
  if (matches.length!==1 || !matches[0]?.exists || matches[0].jid!==jid) {
    throw Error('WhatsApp did not confirm this exact number. Check the country code and try again.');
  }
  return jid;
}

// Fetch only metadata for the rows a tab already holds, including historical
// pages. Never send raw messages, contact keys, or attachment bytes here.
export function visibleMetadata(db, ids) {
  if (!Array.isArray(ids) || ids.length>400 || !ids.every(Number.isSafeInteger)) return null;
  return db.prepare(`SELECT m.rowid AS _rowid,m.chat_id,m.msg_id,m.sender_name,m.file_name,
    m.media_rel_path,c.display_name AS chat_name
    FROM messages m JOIN chats c ON c.chat_id=m.chat_id
    WHERE m.rowid IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
}

// Preserves Unicode letters AND combining marks (\p{M}, essential for Hindi/Devanagari matras & halant).
export function buildFtsQuery(rawQuery) {
  const q = stripUnsafeUnicode(rawQuery || "").trim();
  if (!q) return { tokens: [], ftsQuery: "", hasNonFtsChars: false };

  const tokens = q
    .replace(/[^\p{L}\p{M}\p{N}_-]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0 && /[\p{L}\p{N}]/u.test(t));

  const strippedForCheck = q.replace(/[\p{L}\p{M}\p{N}_\s-]+/gu, "");
  const hasNonFtsChars = strippedForCheck.length > 0;
  const ftsQuery = tokens.length > 0
    ? tokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(" AND ")
    : "";

  return { tokens, ftsQuery, hasNonFtsChars };
}

export function normalizeReceiptTimestamp(val) {
  if (val === null || val === undefined) return null;
  let num;
  if (typeof val === "object" && typeof val.toNumber === "function") {
    num = val.toNumber();
  } else {
    num = Number(val);
  }
  if (!Number.isFinite(num) || num <= 0) return null;
  const sec = num > 1e11 ? Math.floor(num / 1000) : Math.floor(num);
  return Number.isSafeInteger(sec) && sec > 0 ? sec : null;
}
function unescapeVcardValue(val) {
  return stripUnsafeUnicode(String(val || ""))
    .replace(/\\n/gi, " ")
    .replace(/\\([,;\\])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTelLabel(params, customLabel = "") {
  if (customLabel) {
    const cleaned = customLabel.replace(/^_\$!<|>!\$_$/g, "").trim();
    if (cleaned) return cleaned;
  }
  const upper = params.toUpperCase();
  if (/\bCELL\b|\bMOBILE\b/.test(upper)) return "Mobile";
  if (/\bWORK\b/.test(upper)) return "Work";
  if (/\bHOME\b/.test(upper)) return "Home";
  if (/\bFAX\b/.test(upper)) return "Fax";
  if (/\bMAIN\b/.test(upper)) return "Main";
  return "Phone";
}

export function parseVcard(vcard, fallbackName = "") {
  const rawVcard = typeof vcard === "string" ? vcard.trim() : "";
  const fallback = stripUnsafeUnicode(fallbackName || "").replace(/\s+/g, " ").trim();
  const result = {
    name: fallback,
    phones: [],
    emails: [],
    org: "",
    title: "",
    vcard: rawVcard
  };
  if (!rawVcard) {
    return result.name ? result : null;
  }

  // RFC 2426 / 6350 line unfolding
  const unfolded = rawVcard.replace(/\r?\n[ \t]/g, "");
  const lines = unfolded.split(/\r?\n/);

  const itemLabels = new Map();
  for (const line of lines) {
    const m = line.match(/^([^.:;]+)\.X-ABLABEL(?:;[^:]*)?:(.*)$/i);
    if (m) {
      itemLabels.set(m[1].toLowerCase(), unescapeVcardValue(m[2]));
    }
  }

  let fnName = "";
  let nName = "";
  const seenDigits = new Set();
  const seenEmails = new Set();

  for (const rawLine of lines) {
    const colonIdx = rawLine.indexOf(":");
    if (colonIdx <= 0) continue;
    const left = rawLine.slice(0, colonIdx).trim();
    const val = rawLine.slice(colonIdx + 1).trim();
    if (!val) continue;

    const semiIdx = left.indexOf(";");
    const rawKey = semiIdx >= 0 ? left.slice(0, semiIdx) : left;
    const params = semiIdx >= 0 ? left.slice(semiIdx + 1) : "";
    const dotIdx = rawKey.indexOf(".");
    const itemGroup = dotIdx >= 0 ? rawKey.slice(0, dotIdx).toLowerCase() : "";
    const prop = (dotIdx >= 0 ? rawKey.slice(dotIdx + 1) : rawKey).toUpperCase();

    if (prop === "FN" && !fnName) {
      fnName = unescapeVcardValue(val);
    } else if (prop === "N" && !nName) {
      const parts = val.split(";").map(unescapeVcardValue);
      const composed = [parts[3], parts[1], parts[2], parts[0], parts[4]].filter(Boolean).join(" ").trim();
      if (composed) nName = composed;
    } else if (prop === "ORG" && !result.org) {
      const orgParts = val.split(";").map(unescapeVcardValue).filter(Boolean);
      if (orgParts.length) result.org = orgParts.join(" · ");
    } else if (prop === "TITLE" && !result.title) {
      result.title = unescapeVcardValue(val);
    } else if (prop === "EMAIL") {
      const email = unescapeVcardValue(val);
      const key = email.toLowerCase();
      if (email && !seenEmails.has(key)) {
        seenEmails.add(key);
        result.emails.push(email);
      }
    } else if (prop === "TEL") {
      const waidMatch = params.match(/(?:^|;)waid=([0-9+]+)/i);
      const waidDigits = waidMatch ? waidMatch[1].replace(/\D/g, "") : "";
      const displayNum = unescapeVcardValue(val.replace(/^tel:/i, ""));
      const numDigits = displayNum.replace(/\D/g, "");
      const dedupKey = waidDigits || numDigits;
      if (!dedupKey || seenDigits.has(dedupKey)) continue;
      seenDigits.add(dedupKey);
      result.phones.push({
        number: displayNum || (waidDigits ? `+${waidDigits}` : ""),
        waid: waidDigits || numDigits,
        label: normalizeTelLabel(params, itemGroup ? itemLabels.get(itemGroup) || "" : "")
      });
    }
  }

  result.name = fnName || fallback || nName || (result.phones[0]?.number || "Contact");
  return result;
}

export function extractContactsFromRawMessage(rawMessage) {
  if (!rawMessage) return [];
  let parsed = rawMessage;
  if (typeof rawMessage === "string") {
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      return [];
    }
  }
  if (!parsed || typeof parsed !== "object") return [];
  const unwrapped = unwrapRawMessageObject(parsed);
  if (!unwrapped || typeof unwrapped !== "object") return [];

  const contacts = [];
  if (unwrapped.contactMessage) {
    const c = parseVcard(unwrapped.contactMessage.vcard, unwrapped.contactMessage.displayName);
    if (c) contacts.push(c);
  } else if (unwrapped.contactsArrayMessage) {
    const list = Array.isArray(unwrapped.contactsArrayMessage.contacts)
      ? unwrapped.contactsArrayMessage.contacts
      : [];
    for (const item of list) {
      const c = parseVcard(item?.vcard, item?.displayName);
      if (c) contacts.push(c);
    }
  }
  return contacts;
}

export function formatContactsText(contacts, fallbackName = "Card") {
  if (!Array.isArray(contacts) || contacts.length === 0) {
    return `[Contact: ${stripUnsafeUnicode(fallbackName || "Card") || "Card"}]`;
  }
  if (contacts.length === 1) {
    const c = contacts[0];
    const nums = (c.phones || []).map((p) => p.number).filter(Boolean).join(", ");
    if (nums) return `[Contact: ${c.name} — ${nums}]`;
    return `[Contact: ${c.name}]`;
  }
  const parts = contacts.map((c) => {
    const firstPhone = c.phones?.[0]?.number;
    return firstPhone ? `${c.name} (${firstPhone})` : c.name;
  });
  return `[Contacts: ${parts.join(", ")}]`;
}

