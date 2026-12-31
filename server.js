import makeWASocket, {
  useMultiFileAuthState,
  DEFAULT_CACHE_TTLS,
  makeCacheableSignalKeyStore,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  normalizeMessageContent,
  getContentType,
  BufferJSON,
  generateMessageIDV2, WAMessageStubType, proto,
  toNumber,
  Browsers,
  isJidGroup,
  isJidBroadcast,
  isJidStatusBroadcast,
  isJidNewsletter,
  jidNormalizedUser
} from "@whiskeysockets/baileys";
import NodeCache from '@cacheable/node-cache';
import {disconnectInfo,retryDelay} from './socket-retry.js';
import {spaceSources} from './space-sources.js';
import {spaceStorage,spaceReader} from './space-storage.js';
import {migrateSpaces, installSpaces, validateSpaces, spaceForwardContent} from './spaces.js';
import {albumKey,noteArrivals,noteRouter,noteLinks} from './space-routing.js';
import {chatPrivacy,validateChatPrivacy} from './chat-private.js';
import {installUnifiedSearch} from './unified-search.js';
import {installUnifiedIndex,validateUnifiedIndex} from './search-index.js';
import { installSearchIndex, substringFilter, chatMatches } from './archive-search.js';
import { videoPairLookup, photoPairLookup, withMediaAssociation, isQualityChild } from './video-pairs.js';
import Database from "better-sqlite3";
import {createInbox} from './inbox.js';
import {createErasure} from './erasure.js';
import {groupCutoff,expiredGroupMessage,groupRetention} from './group-retention.js';
import { createLiveChat } from './live-chat.js';
import { profileCache } from './profile-cache.js';
import { messageChanges } from './archive-changes.js';
import {peerAlternate,botAddress,unwrap,richText,editText,aiEvidence} from './bot-content.js';
import {botRecovery,containedBotMessage} from './bot-recovery.js';
import {liveArrivals,notificationPreview} from './direct-alerts.js';
import {
  sanitizePathSegment,
  cleanDisplayString,
  contentDisposition,
  safeEncodePathSegments,
  extractRawFileName,
  resolveDownloadFileName,
  forwardPhone,
  verifyForwardPhone,
  visibleMetadata,
  currentArchiveChat,
  normalizeReceiptTimestamp,
  extractContactsFromRawMessage,
  formatContactsText
} from './archive-utils.js';
import express from "express";
import pino from "pino";
import {mediaName,identityTag} from './archive-utils.js';
import {driveInventory,driveFolders,installStorage,storageJobs,workSet,publish,fileDigest,validMedia} from './archive-storage.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {networkInterfaces} from 'node:os';
import QRCode from "qrcode";
import mime from "mime-types";
import fs from "fs";
import path from "path";
import http from "http";
import crypto from "crypto";
import zlib from "zlib";
import { once } from "events";
import { pipeline } from "stream/promises";
import { execFile } from "child_process";
import { promisify } from "util";
import { fileURLToPath } from "url";

process.umask(0o077);
let stopping=false;
const executeFile=promisify(execFile);
function execFileAsync(command,args,options={}){
  if(command==='rclone')args=[...args,'--contimeout=15s','--timeout=90s','--low-level-retries=3',
    ...(args.includes('--retries')?[]:['--retries=2'])];
  return executeFile(command,args,{timeout:600000,killSignal:'SIGKILL',...options});
}
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- CONFIGURATION ---
const DATA_DIR = process.env.DATA_DIR || "/var/lib/wa-archive";
const AUTH_DIR = path.join(DATA_DIR, "auth_info");
const DB_PATH = path.join(DATA_DIR, "db", "archive.sqlite");
const DB_BACKUP_DIR = path.join(DATA_DIR, "db_backup");
const TRANSCRIPTS_DIR = path.join(DATA_DIR, "transcripts");
const MEDIA_TMP_DIR = path.join(DATA_DIR, "media_tmp");
const MEDIA_OUTBOX_DIR = path.join(DATA_DIR, "media_outbox");
const RCLONE_REMOTE = process.env.RCLONE_REMOTE || "gdrive:WhatsApp-Archive";
const RCLONE_SERVE_URL = process.env.RCLONE_SERVE_URL || "http://127.0.0.1:8081";
const PORT = Number(process.env.PORT || 3000);
const TIMEZONE = process.env.TZ || "Asia/Kolkata";

for (const dir of [AUTH_DIR, path.dirname(DB_PATH), DB_BACKUP_DIR, TRANSCRIPTS_DIR, MEDIA_TMP_DIR, MEDIA_OUTBOX_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

try {
  for (const f of fs.readdirSync(MEDIA_TMP_DIR)) {
    try { fs.unlinkSync(path.join(MEDIA_TMP_DIR, f)); } catch {}
  }
} catch {}

const logger = pino({level:'warn',formatters:{log:()=>({component:'socket'})}});

// --- SQLITE DATABASE SETUP (WAL Mode + FTS5) ---
const newDatabase=!fs.existsSync(DB_PATH);
const db = new Database(DB_PATH);
if(newDatabase)db.pragma('auto_vacuum=INCREMENTAL');
db.pragma("journal_mode = WAL");
db.pragma("synchronous = FULL");
db.pragma("busy_timeout = 5000");

db.exec(`
  CREATE TABLE IF NOT EXISTS contacts (
    id TEXT PRIMARY KEY,
    pn_jid TEXT,
    lid_jid TEXT,
    phone_number TEXT,
    saved_name TEXT,
    push_name TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_contacts_pn ON contacts(pn_jid);
  CREATE INDEX IF NOT EXISTS idx_contacts_lid ON contacts(lid_jid);

  CREATE TABLE IF NOT EXISTS groups_meta (
    jid TEXT PRIMARY KEY,
    subject TEXT,
    raw_json TEXT
  );

  CREATE TABLE IF NOT EXISTS chats (
    chat_id TEXT PRIMARY KEY,
    is_group INTEGER DEFAULT 0,
    display_name TEXT,
    phone_number TEXT,
    folder_rel_path TEXT,
    last_message_ts INTEGER DEFAULT 0,
    last_message_preview TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_chats_folder ON chats(folder_rel_path);

  CREATE TABLE IF NOT EXISTS messages (
    msg_id TEXT,
    chat_id TEXT,
    year_month TEXT,
    sender_jid TEXT,
    sender_name TEXT,
    from_me INTEGER DEFAULT 0,
    timestamp INTEGER,
    msg_type TEXT,
    media_category TEXT,
    media_status TEXT DEFAULT 'saved',
    text_content TEXT,
    reply_to_id TEXT,
    reply_to_preview TEXT,
    media_rel_path TEXT,
    file_name TEXT,
    mime_type TEXT,
    raw_message TEXT,
    PRIMARY KEY (chat_id, msg_id)
  );
  CREATE INDEX IF NOT EXISTS idx_messages_msgid ON messages(msg_id);
  CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_jid);
  CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages(chat_id, timestamp ASC);
  CREATE INDEX IF NOT EXISTS idx_messages_chat_ym ON messages(chat_id, year_month, timestamp ASC);

  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    msg_id UNINDEXED,
    chat_id UNINDEXED,
    chat_name,
    sender_name,
    text_content,
    file_name
  );
`);

installSearchIndex(db);
migrateSpaces(db);

// Schema migrations for Google Drive direct File/Folder ID linking
const chatCols = new Set(db.prepare(`PRAGMA table_info(chats)`).all().map(c => c.name));
if (!chatCols.has("drive_folder_id")) {
  db.exec(`ALTER TABLE chats ADD COLUMN drive_folder_id TEXT`);
}
const msgCols = new Set(db.prepare(`PRAGMA table_info(messages)`).all().map(c => c.name));
if (!msgCols.has("drive_file_id")) {
  db.exec(`ALTER TABLE messages ADD COLUMN drive_file_id TEXT`);
}
db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_drive_missing ON messages(media_status, drive_file_id)`);
if(!chatCols.has('pinned_at'))db.exec('ALTER TABLE chats ADD COLUMN pinned_at INTEGER NOT NULL DEFAULT 0');
// Archive-only bookmarks live on the message, so deletion and retention also
// remove its pin. Neither the WhatsApp message nor its Drive copy is changed.
if(!msgCols.has('message_pinned'))db.exec('ALTER TABLE messages ADD COLUMN message_pinned INTEGER NOT NULL DEFAULT 0');
db.exec(`CREATE INDEX IF NOT EXISTS idx_message_pins ON messages(chat_id,timestamp) WHERE message_pinned=1;
  CREATE INDEX IF NOT EXISTS idx_chat_find ON messages(chat_id,timestamp,text_content,file_name,sender_name)`);
for(const [name,type] of [['edited_at','INTEGER'],['revoked_at','INTEGER'],['revoke_label','TEXT'],['wa_key','TEXT']])if(!msgCols.has(name))db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
if(!msgCols.has('note_album'))db.exec('ALTER TABLE messages ADD COLUMN note_album BLOB');
db.exec('CREATE INDEX IF NOT EXISTS notes_album ON messages(chat_id,note_album) WHERE note_album IS NOT NULL');
db.exec('CREATE TABLE IF NOT EXISTS archive_names(jid TEXT PRIMARY KEY,name TEXT NOT NULL) WITHOUT ROWID');
db.exec('CREATE TABLE IF NOT EXISTS archive_rename_jobs(jid TEXT PRIMARY KEY,old_folder TEXT,old_name TEXT,name TEXT NOT NULL)');
installStorage(db);
// Older snapshots may have stale trigram postings. Rebuild only this derived
// index on upgrade, and check it against the message content before committing.
if(!db.prepare("SELECT 1 FROM archive_health WHERE name='substring_v2'").get()){
  db.transaction(()=>{
    if(!newDatabase){
      db.pragma('secure_delete=ON');
      db.exec(`INSERT INTO message_substrings(message_substrings) VALUES('rebuild');
        INSERT INTO message_substrings(message_substrings,rank) VALUES('integrity-check',1)`);
    }
    db.exec("INSERT INTO archive_health VALUES('substring_v2','true')");
  }).immediate();
}
const archivedName=db.prepare('SELECT name FROM archive_names WHERE jid=?');
const pendingRename=db.prepare('SELECT * FROM archive_rename_jobs WHERE jid=?');

// --- PREPARED STATEMENTS ---
const stmtGetContact = db.prepare(`
  SELECT * FROM contacts
  WHERE id = ? OR pn_jid = ? OR lid_jid = ?
  ORDER BY (saved_name IS NOT NULL) DESC, (pn_jid IS NOT NULL) DESC, (push_name IS NOT NULL) DESC
  LIMIT 1
`);

const stmtFindMatchingContacts = db.prepare(`
  SELECT * FROM contacts
  WHERE id = @pn_jid OR id = @lid_jid
     OR (@pn_jid IS NOT NULL AND pn_jid = @pn_jid)
     OR (@lid_jid IS NOT NULL AND lid_jid = @lid_jid)
`);

const stmtDeleteContactById = db.prepare(`DELETE FROM contacts WHERE id = ?`);

const stmtUpsertContact = db.prepare(`
  INSERT INTO contacts (id, pn_jid, lid_jid, phone_number, saved_name, push_name)
  VALUES (@id, @pn_jid, @lid_jid, @phone_number, @saved_name, @push_name)
  ON CONFLICT(id) DO UPDATE SET
    pn_jid = COALESCE(excluded.pn_jid, contacts.pn_jid),
    lid_jid = COALESCE(excluded.lid_jid, contacts.lid_jid),
    phone_number = COALESCE(excluded.phone_number, contacts.phone_number),
    saved_name = COALESCE(excluded.saved_name, contacts.saved_name),
    push_name = COALESCE(excluded.push_name, contacts.push_name)
`);

const stmtUpsertGroup = db.prepare(`
  INSERT INTO groups_meta (jid, subject, raw_json)
  VALUES (?, ?, ?)
  ON CONFLICT(jid) DO UPDATE SET
    subject = COALESCE(excluded.subject, groups_meta.subject),
    raw_json = COALESCE(excluded.raw_json, groups_meta.raw_json)
`);

const stmtGetGroup = db.prepare(`SELECT * FROM groups_meta WHERE jid = ?`);
const stmtGetChat = db.prepare(`SELECT * FROM chats WHERE chat_id = ?`);

const stmtUpsertChat = db.prepare(`
  INSERT INTO chats (chat_id, is_group, display_name, phone_number, folder_rel_path, last_message_ts, last_message_preview)
  VALUES (@chat_id, @is_group, @display_name, @phone_number, @folder_rel_path, @last_message_ts, @last_message_preview)
  ON CONFLICT(chat_id) DO UPDATE SET
    last_message_ts = MAX(chats.last_message_ts, excluded.last_message_ts),
    last_message_preview = CASE
      WHEN excluded.last_message_ts >= chats.last_message_ts AND length(COALESCE(excluded.last_message_preview, '')) > 0
      THEN excluded.last_message_preview
      ELSE chats.last_message_preview
    END
`);

const stmtInsertMessage = db.prepare(`
  INSERT INTO messages (
    msg_id, chat_id, year_month, sender_jid, sender_name, from_me, timestamp,
    msg_type, media_category, media_status, text_content, reply_to_id, reply_to_preview,
    media_rel_path, file_name, mime_type, raw_message
  ) VALUES (
    @msg_id, @chat_id, @year_month, @sender_jid, @sender_name, @from_me, @timestamp,
    @msg_type, @media_category, @media_status, @text_content, @reply_to_id, @reply_to_preview,
    @media_rel_path, @file_name, @mime_type, @raw_message
  )
  ON CONFLICT(chat_id, msg_id) DO UPDATE SET
    text_content = CASE WHEN length(COALESCE(excluded.text_content, '')) > 0 THEN excluded.text_content ELSE messages.text_content END,
    media_status = COALESCE(messages.media_status, excluded.media_status),
    media_rel_path = COALESCE(messages.media_rel_path, excluded.media_rel_path),
    file_name = COALESCE(messages.file_name, excluded.file_name),
    raw_message = COALESCE(messages.raw_message, excluded.raw_message)
`);

const stmtGetExistingMsg = db.prepare(`
  SELECT msg_id, chat_id, year_month, sender_name, text_content, media_category, media_status, media_rel_path, file_name,msg_type,edited_at,revoked_at
  FROM messages
  WHERE chat_id = ? AND msg_id = ?
`);
// Drive labels include captions and can truncate the original basename. Only
// resolve document rows, in the existing query, without exposing raw_message.
db.function('document_name',{deterministic:true},(raw,relPath,fileName,mimeType)=>
  resolveDownloadFileName({
    row:{raw_message:raw,media_category:'Documents',file_name:fileName},
    relPath,extFromMime:mimeType?mime.extension(mimeType):null,full:true
  }));
const documentNameColumn=`CASE WHEN m.media_category='Documents' THEN
  document_name(m.raw_message,m.media_rel_path,
    CASE WHEN coalesce(m.text_content,'')='' THEN m.file_name END,m.mime_type)
  END AS document_name`;

const stmtGetMsgSummaryById = db.prepare(`
  SELECT chat_id, sender_name, text_content, file_name, year_month, ${documentNameColumn}
  FROM messages m
  WHERE chat_id = ? AND msg_id = ?
  LIMIT 1
`);
const stmtGetRawMsgById = db.prepare(`SELECT raw_message FROM messages WHERE chat_id = ? AND msg_id = ?`);
const stmtDeleteFts = db.prepare(`DELETE FROM messages_fts WHERE msg_id = ? AND chat_id = ?`);
const stmtInsertFts = db.prepare(`
  INSERT INTO messages_fts (msg_id, chat_id, chat_name, sender_name, text_content, file_name)
  VALUES (?, ?, ?, ?, ?, ?)
`);
const stmtGetMonthMessages = db.prepare(`
  SELECT msg_id, sender_jid, sender_name, from_me, timestamp, text_content, reply_to_preview, media_category, media_status, media_rel_path, file_name, drive_file_id, edited_at,revoked_at,revoke_label
  FROM messages
  WHERE chat_id = ? AND year_month = ?
  ORDER BY timestamp ASC, rowid ASC
`);

// --- HELPERS ---
// sanitizePathSegment & cleanDisplayString imported from ./archive-utils.js

function isPhoneOrDigitsOnly(str, chatId = "", phone = "") {
  if (!str || str === "Unknown") return true;
  const s = String(str).trim();
  if (!s) return true;
  if (phone && s === phone) return true;
  if (chatId && s === chatId.split("@")[0]) return true;
  return /^\+?[\d\s()-]+$/.test(s);
}

const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
function getISTDateParts(rawTimestamp) {
  const epochSeconds = toNumber(rawTimestamp) || Math.floor(Date.now() / 1000);
  const safeEpoch = epochSeconds > 10000000000 ? Math.floor(epochSeconds / 1000) : epochSeconds;
  const date = new Date(safeEpoch * 1000);
  const parts = Object.fromEntries(formatter.formatToParts(date).map(p => [p.type, p.value]));
  return {
    epochSeconds: safeEpoch,
    yearMonth: `${parts.year}-${parts.month}`,
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    timeCompact: `${parts.hour}${parts.minute}`,
    timeReadable: `${parts.hour}:${parts.minute}:${parts.second}`
  };
}

function jidToPhone(jid) {
  if (!jid || !jid.endsWith("@s.whatsapp.net")) return null;
  const num = jidNormalizedUser(jid).split("@")[0].replace(/\D/g, "");
  return num ? `+${num}` : null;
}

function normalizePnJid(raw) {
  if (!raw) return null;
  if (typeof raw !== "string") raw = String(raw);
  if (raw.endsWith('@s.whatsapp.net')||raw.endsWith('@c.us'))return jidNormalizedUser(raw);
  if (raw.includes('@')||!/^[+()\d\s.-]+$/.test(raw))return null;
  const digits = raw.replace(/\D/g, "");
  return digits.length >= 7 ? `${digits}@s.whatsapp.net` : null;
}

function normalizeLidJid(raw) {
  if (!raw || typeof raw !== "string") return null;
  if (raw.endsWith("@lid")) return jidNormalizedUser(raw);
  return null;
}

function isSelfJid(sock, jid) {
  if (!jid || typeof jid !== "string") return false;
  if (jid === "me") return true;
  if (isJidGroup(jid) || isJidBroadcast(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid)) return false;

  const norm = jidNormalizedUser(jid);
  const mePn = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null;
  const meLid = sock?.user?.lid ? jidNormalizedUser(sock.user.lid) : null;

  return (Boolean(mePn) && norm === mePn) || (Boolean(meLid) && norm === meLid);
}

const txSaveContactInfo = db.transaction(({ jid, lid, savedName, pushName }) => {
  const pnJid = normalizePnJid(jid);
  const lidJid = normalizeLidJid(lid) || normalizeLidJid(jid);
  if (!pnJid && !lidJid) return { contact: null, changed: false };

  const matches = stmtFindMatchingContacts.all({ pn_jid: pnJid, lid_jid: lidJid });
  const existingPn = matches.find(r => r.pn_jid)?.pn_jid || null;
  const existingLid = matches.find(r => r.lid_jid)?.lid_jid || null;
  const existingPhone = matches.find(r => r.phone_number)?.phone_number || null;
  const existingSaved = matches.find(r => r.saved_name)?.saved_name || null;
  const existingPush = matches.find(r => r.push_name)?.push_name || null;

  const finalPn = pnJid || existingPn || null;
  const finalLid = lidJid || existingLid || null;
  const primaryId = finalPn || finalLid;
  if (!primaryId) return { contact: null, changed: false };

  const cleanSaved = cleanDisplayString(savedName);
  const cleanPush = cleanDisplayString(pushName);

  const finalPhone = jidToPhone(finalPn) || existingPhone || null;
  const finalSaved = cleanSaved && !isPhoneOrDigitsOnly(cleanSaved, primaryId, finalPhone || "")
    ? cleanSaved
    : (existingSaved || null);
  const finalPush = cleanPush && !isPhoneOrDigitsOnly(cleanPush, primaryId, finalPhone || "")
    ? cleanPush
    : (existingPush || null);

  if (
    matches.length === 1 &&
    matches[0].id === primaryId &&
    matches[0].pn_jid === finalPn &&
    matches[0].lid_jid === finalLid &&
    matches[0].phone_number === finalPhone &&
    matches[0].saved_name === finalSaved &&
    matches[0].push_name === finalPush
  ) {
    return { contact: matches[0], changed: false };
  }

  for (const row of matches) {
    if (row.id !== primaryId) {
      stmtDeleteContactById.run(row.id);
    }
  }

  const merged = {
    id: primaryId,
    pn_jid: finalPn,
    lid_jid: finalLid,
    phone_number: finalPhone,
    saved_name: finalSaved,
    push_name: finalPush
  };
  stmtUpsertContact.run(merged);
  return { contact: merged, changed: true };
});

function mismatchedOwnPair(sock,lid,pn){return !!(sock?.user?.lid&&sock.user.id&&lid&&pn&&isSelfJid(sock,lid)!==isSelfJid(sock,pn));}
function saveContactInfo(params) {
  if(params.jid?.endsWith('@bot')){const id=jidNormalizedUser(params.jid),old=stmtGetContact.get(id,id,id),saved=cleanDisplayString(params.savedName)||old?.saved_name||null,push=cleanDisplayString(params.pushName)||old?.push_name||null;
    const contact={id,pn_jid:null,lid_jid:null,phone_number:null,saved_name:saved,push_name:push};const changed=!old||old.push_name!==push||old.saved_name!==saved;if(changed)stmtUpsertContact.run(contact);return {contact,changed};}
  if(mismatchedOwnPair(activeSocket,normalizeLidJid(params.lid),normalizePnJid(params.jid)))return {contact:null,changed:false};
  const r=txSaveContactInfo(params);if(r.contact?.pn_jid&&r.contact?.lid_jid)erasure.link(r.contact.lid_jid,r.contact.pn_jid);return r;
}

function deduplicateContactsTable() {
  const all = db.prepare("SELECT * FROM contacts").all();
  for (const c of all) {
    if (c.pn_jid || c.lid_jid) {
      saveContactInfo({
        jid: c.pn_jid || (c.id?.endsWith("@s.whatsapp.net") ? c.id : null),
        lid: c.lid_jid || (c.id?.endsWith("@lid") ? c.id : null),
        savedName: c.saved_name,
        pushName: c.push_name
      });
    }
  }
}

function warmupLidMappingsFromAuthDir() {
  try {
    const files = fs.readdirSync(AUTH_DIR);
    for (const file of files) {
      if (!file.startsWith("lid-mapping-") || !file.endsWith(".json")) continue;
      const raw = fs.readFileSync(path.join(AUTH_DIR, file), "utf8");
      const val = JSON.parse(raw, BufferJSON.reviver);
      if (!val) continue;

      if (file.endsWith("_reverse.json")) {
        const lidNum = file.slice("lid-mapping-".length, -"_reverse.json".length).replace(/\D/g, "");
        const pnNum = String(val).replace(/\D/g, "");
        if (lidNum && pnNum) {
          saveContactInfo({ jid: `${pnNum}@s.whatsapp.net`, lid: `${lidNum}@lid` });
        }
      } else {
        const pnNum = file.slice("lid-mapping-".length, -".json".length).replace(/\D/g, "");
        const lidNum = String(val).replace(/\D/g, "");
        if (lidNum && pnNum) {
          saveContactInfo({ jid: `${pnNum}@s.whatsapp.net`, lid: `${lidNum}@lid` });
        }
      }
    }
  } catch {}
}

const stmtHasLidSender = db.prepare(`SELECT 1 FROM messages WHERE sender_jid = ? LIMIT 1`);

function scheduleLidToPnReconciliation(sock, rawLid, rawPn) {
  const lidJid = normalizeLidJid(rawLid);
  const pnJid = normalizePnJid(rawPn);
  if (!lidJid || !pnJid || lidJid === pnJid) return;
  if (stmtGetChat.get(lidJid) || stmtHasLidSender.get(lidJid)) {
    mergeLidChatIntoPnChat(sock, lidJid, pnJid).catch(() => {});
  }
}

async function resolveCanonicalUserJid(sock, primaryJid, altJid) {
  if (!primaryJid && !altJid) return "unknown@s.whatsapp.net";

  const mePn = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null;
  if(primaryJid?.endsWith('@bot'))return jidNormalizedUser(primaryJid);
  if (isSelfJid(sock, primaryJid) || (!primaryJid&&isSelfJid(sock,altJid))) {
    return mePn || jidNormalizedUser(primaryJid || altJid);
  }

  const candidates = [primaryJid, isSelfJid(sock,altJid)?null:altJid].filter(c => typeof c === "string" && c.length > 0);
  const directPn = candidates.find(c => c.endsWith("@s.whatsapp.net"));
  const directLid = candidates.find(c => c.endsWith("@lid"));

  if (directPn && directLid) {
    const normPn = jidNormalizedUser(directPn);
    const normLid = jidNormalizedUser(directLid);
    saveContactInfo({ jid: normPn, lid: normLid });
    scheduleLidToPnReconciliation(sock, normLid, normPn);
    return normPn;
  }
  if (directPn) return jidNormalizedUser(directPn);

  if (directLid) {
    const normalizedLid = jidNormalizedUser(directLid);
    const row = stmtGetContact.get(normalizedLid, "", normalizedLid);
    if (row?.pn_jid&&!mismatchedOwnPair(sock,normalizedLid,row.pn_jid)) {
      scheduleLidToPnReconciliation(sock, normalizedLid, row.pn_jid);
      return row.pn_jid;
    }

    try {
      const mappedPn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(normalizedLid);
      if (mappedPn && typeof mappedPn === "string") {
        const cleanPn = normalizePnJid(mappedPn);
        if (cleanPn&&!mismatchedOwnPair(sock,normalizedLid,cleanPn)) {
          saveContactInfo({ jid: cleanPn, lid: normalizedLid });
          scheduleLidToPnReconciliation(sock, normalizedLid, cleanPn);
          return cleanPn;
        }
      }
    } catch {}
    // A new-number send may still be learning its forward mapping. Give that
    // authoritative lookup a short chance to finish before making a LID row.
    if(peerLookups.size){let timer;try{await Promise.race([Promise.allSettled([...peerLookups.values()]),new Promise(r=>{timer=setTimeout(r,300);})]);}finally{clearTimeout(timer);}
      const pn=stmtGetContact.get(normalizedLid,'',normalizedLid)?.pn_jid;if(pn&&!mismatchedOwnPair(sock,normalizedLid,pn))return pn;}
    return normalizedLid;
  }

  return jidNormalizedUser(primaryJid || altJid);
}

function resolveUserDisplay(sock, userJid, fallbackPushName) {
  const mePn = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null;
  if (isSelfJid(sock, userJid)) {
    return { name: "You (Notes)", phone: jidToPhone(mePn) || "", savedName: "You (Notes)", pushName: null };
  }

  const normJid = userJid ? jidNormalizedUser(userJid) : "";
  const row = normJid ? stmtGetContact.get(normJid, normJid, normJid) : null;
  const phone = row?.phone_number || jidToPhone(row?.pn_jid || normJid) || "";
  const cleanFallback = cleanDisplayString(fallbackPushName);

  // Strict priority: saved_name (address book / verified) > push_name > fallbackPushName > phone > JID user
  const rawName =
    archivedName.get(row?.pn_jid||normJid)?.name ||
    row?.saved_name ||
    row?.push_name ||
    cleanFallback ||
    (botPeer(normJid)?'Meta AI':null) ||
    phone ||
    (normJid ? normJid.split("@")[0] : "Unknown");

  return {
    name: sanitizePathSegment(rawName, 45),
    phone,
    savedName: row?.saved_name || null,
    pushName: row?.push_name || null
  };
}

function stripCollisionSuffix(str, chatId) {
  if (!str || !chatId) return str;
  const shortId = chatId.split("@")[0].slice(-5);
  const suffix = ` [${shortId}]`;
  return str.endsWith(suffix) ? str.slice(0, -suffix.length).trim() : str;
}

// Compute clean folder paths avoiding group and contact collisions and preventing name downgrades
function computeFolderDetails(sock,chatId,...args){
  const c=baseFolderDetails(sock,chatId,...args);
  const taken=db.prepare(`SELECT 1 FROM chats WHERE folder_rel_path=? COLLATE NOCASE AND chat_id<>?
    UNION ALL SELECT 1 FROM storage_jobs WHERE kind='folder' AND src=? COLLATE NOCASE AND chat<>?
    UNION ALL SELECT 1 FROM archive_rename_jobs WHERE old_folder=? COLLATE NOCASE AND jid<>? LIMIT 1`);
  for(let n=0;n<32;n++){
    const suffix=n?` [${identityTag(chatId,n).slice(0,12)}]`:'';
    const p=erasure.folder(chatId,c.folderRelPath+suffix);
    if(!taken.get(p,chatId,p,chatId,p,chatId)&&!erasure.reserved(p))return {...c,folderRelPath:p};
  }
  throw Error('No unambiguous archive folder');
}
function baseFolderDetails(sock, chatId, fallbackPushName, candidatePhone) {
  const isGroup = isJidGroup(chatId);
  if (isGroup) {
    const grp = stmtGetGroup.get(chatId);
    const rawSub = cleanDisplayString(fallbackPushName) || cleanDisplayString(grp?.subject) || chatId.split("@")[0];
    const baseSubject = sanitizePathSegment(stripCollisionSuffix(rawSub, chatId), 55);
    const candidateFolder = path.posix.join("Groups", sanitizePathSegment(baseSubject, 65));
    const dup = db.prepare("SELECT chat_id FROM chats WHERE folder_rel_path = ? AND chat_id != ?").get(candidateFolder, chatId);
    const shortId = chatId.split("@")[0].slice(-5);
    const finalSubject = dup ? `${baseSubject} [${shortId}]` : baseSubject;
    return {
      displayName: finalSubject,
      phone: "",
      folderRelPath: path.posix.join("Groups", sanitizePathSegment(finalSubject, 65)),
      isGroup: 1
    };
  }

  const mePn = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null;
  if (isSelfJid(sock, chatId)) {
    return {
      displayName: "You (Notes)",
      phone: jidToPhone(mePn) || "",
      folderRelPath: path.posix.join("Chats", "You (Notes)"),
      isGroup: 0
    };
  }

  const existingChat = stmtGetChat.get(chatId);
  const info = resolveUserDisplay(sock, chatId, fallbackPushName);
  const phone = candidatePhone || info.phone || existingChat?.phone_number || "";

  let displayName = info.name;
  // Never downgrade an existing human display name back to a bare phone number or raw JID digits
  if (
    isPhoneOrDigitsOnly(displayName, chatId, phone) &&
    existingChat?.display_name &&
    existingChat.display_name !== "You (Notes)" &&
    !isPhoneOrDigitsOnly(stripCollisionSuffix(existingChat.display_name, chatId), chatId, phone)
  ) {
    displayName = stripCollisionSuffix(existingChat.display_name, chatId);
  }

  let folderTitle = (phone && displayName !== phone) ? `${displayName} (${phone})` : displayName;
  let folderRelPath = path.posix.join("Chats", sanitizePathSegment(folderTitle, 75));

  const dupFolder = db.prepare("SELECT chat_id FROM chats WHERE folder_rel_path = ? AND chat_id != ?")
    .get(folderRelPath, chatId);
  if (dupFolder) {
    const shortId = chatId.split("@")[0].slice(-5);
    if (!displayName.endsWith(`[${shortId}]`)) {
      displayName = `${displayName} [${shortId}]`;
    }
    folderTitle = (phone && !displayName.includes(phone)) ? `${displayName} (${phone})` : displayName;
    folderRelPath = path.posix.join("Chats", sanitizePathSegment(folderTitle, 75));
  }

  return {
    displayName,
    phone,
    folderRelPath,
    isGroup: 0
  };
}

// --- SERIALIZED RECONCILIATION / RENAME QUEUE ---
// Prevents concurrent folder moves, media renames, and LID->PN merges from racing each other
let reconcileChain = Promise.resolve();
function runReconcileTask(fn, propagate=false) {
  const next = reconcileChain.then(fn);reconcileChain=next.catch(err => {
    console.error("[Reconcile Queue Error]:", err.code||"operation deferred");
  });
  return propagate?next:reconcileChain;
}

const txUpdateChatFolderInDb = db.transaction(({ chatId, oldFolderRel, newFolderRel, newDisplayName, newPhone }) => {
  db.prepare(`
    UPDATE chats
    SET drive_folder_id=CASE WHEN folder_rel_path!=@newPath THEN NULL ELSE drive_folder_id END,
        display_name = @name, phone_number = COALESCE(NULLIF(@phone, ''), phone_number), folder_rel_path = @newPath
    WHERE chat_id = @id
  `).run({name:newDisplayName,phone:newPhone||'',newPath:newFolderRel,id:chatId});

  db.prepare(`UPDATE messages_fts SET chat_name = ? WHERE chat_id = ?`).run(newDisplayName, chatId);

  if (oldFolderRel && newFolderRel && oldFolderRel !== newFolderRel) {
    const oldPrefix = `${oldFolderRel}/`;
    const rows = db.prepare(`
      SELECT msg_id, media_rel_path FROM messages
      WHERE chat_id = ? AND media_rel_path LIKE ?
    `).all(chatId, `${oldPrefix}%`);

    const stmtUpdMediaPath = db.prepare(`
      UPDATE messages SET media_rel_path = ? WHERE chat_id = ? AND msg_id = ?
    `);
    for (const r of rows) {
      if (r.media_rel_path && r.media_rel_path.startsWith(oldPrefix)) {
        const updated = `${newFolderRel}/${r.media_rel_path.slice(oldPrefix.length)}`;
        stmtUpdMediaPath.run(updated, chatId, r.msg_id);
      }
    }
  }
});

function pruneStaleChangedTranscriptPaths(oldFolderRel) {
  if (!oldFolderRel) return;
  const prefix = `${oldFolderRel}/`;
  for (const p of Array.from(changedTranscriptFiles)) {
    if (p.startsWith(prefix)) changedTranscriptFiles.delete(p);
  }
}

async function moveRemoteDriveFolderSafely(src,dst,expectedId){
  if(!src||!dst||src===dst)return;
  guardMove(src,dst,'folder');
  const roots=driveRemote||expectedId ? await driveFolders(execFileAsync,RCLONE_REMOTE,[src,dst],expectedId) : null;
  const list=async rel=>{
    try{
      const r=await execFileAsync('rclone',['lsjson',`${RCLONE_REMOTE}/${rel}`,'-R','--hash','--hash-type','MD5','--no-modtime','--no-mimetype'],{maxBuffer:16*1024*1024});
      const entries=new Map();
      for(const f of JSON.parse(r.stdout)){
        if(entries.has(f.Path)||f.OrigID&&f.ID!==f.OrigID)throw Error('Ambiguous Drive entry');
        entries.set(f.Path,f);
      }
      return entries;
    }catch(e){if([3,4].includes(e.code))return new Map();throw e;}
  };
  const before=await list(src),target=await list(dst);
  if(roots&&((before.size&&!roots[0])||(target.size&&!roots[1])))
    throw Object.assign(Error('Drive folder changed while listing'),{code:'FOLDER_CHANGED'});
  for(const [p,f] of before){
    const other=target.get(p);
    if(!other)continue;
    if(f.IsDir&&other.IsDir)continue;
    if(!f.Hashes?.md5||f.Hashes.md5!==other.Hashes?.md5)throw Error('Drive destination conflict');
  }
  const owned=db.prepare(`SELECT media_rel_path,drive_file_id FROM messages WHERE chat_id=
    (SELECT chat_id FROM chats WHERE folder_rel_path=?) AND media_status='saved' AND media_rel_path IS NOT NULL`).all(dst);
  function verify(files){
    for(const m of owned){
      const p=m.media_rel_path.slice(dst.length+1);
      const f=files.get(p);
      if(!f&&!m.drive_file_id&&fs.existsSync(path.join(MEDIA_OUTBOX_DIR,m.media_rel_path)))continue;
      if(!f?.Size||m.drive_file_id&&f.ID!==m.drive_file_id)throw Error('Saved Drive attachment unresolved');
    }
  }
  // An interrupted move can leave a subset at either location. LID merges
  // may still have a second source; verify the combined set on the last move.
  const remaining=db.prepare("SELECT count(*) n FROM storage_jobs WHERE kind='folder' AND dst=?").get(dst).n;
  if(remaining<=1)verify(new Map([...before,...target]));
  if(before.size){
    viewAt=0;
    await execFileAsync('rclone',['move',`${RCLONE_REMOTE}/${src}`,`${RCLONE_REMOTE}/${dst}`,'--immutable','--checksum',
      '--delete-empty-src-dirs','--transfers=2','--checkers=2','--quiet']);
    const after=await list(dst);
    for(const [p,f] of before)if(!f.IsDir&&(!f.Hashes?.md5||f.Hashes.md5!==after.get(p)?.Hashes?.md5))
      throw Error('Incomplete Drive folder transfer');
    if(remaining<=1)verify(after);
  }
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function computeRenamedMediaFileName(fileName, oldName, newName, isGroup = false) {
  if (!fileName || !oldName || !newName || oldName === newName) return null;

  if (isGroup) {
    const oldGroup = sanitizePathSegment(oldName, 35);
    const newGroup = sanitizePathSegment(newName, 35);
    if (oldGroup === newGroup) return null;
    const alreadyNewRe = new RegExp(`^\\d{4}-\\d{2}-\\d{2} \\d{4} from .+? in ${escapeRegex(newGroup)} - `);
    if (alreadyNewRe.test(fileName)) return null;
    const exactOldRe = new RegExp(`^(\\d{4}-\\d{2}-\\d{2} \\d{4} from .+? in )${escapeRegex(oldGroup)}( - .+)$`);
    const m = fileName.match(exactOldRe);
    if (!m) return null;
    return `${m[1]}${newGroup}${m[2]}`;
  }

  const dirMatch = fileName.match(/^\d{4}-\d{2}-\d{2} \d{4} (from|to) /);
  if (!dirMatch) return null;
  const direction = dirMatch[1];
  const maxLen = direction === "to" ? 40 : 45;
  const newLabel = sanitizePathSegment(newName, maxLen);

  // Never touch a filename that already has the target party label in the header slot
  const alreadyNewRe = new RegExp(`^\\d{4}-\\d{2}-\\d{2} \\d{4} (?:from|to) ${escapeRegex(newLabel)} - `);
  if (alreadyNewRe.test(fileName)) return null;

  const oldCandidates = Array.from(new Set([
    sanitizePathSegment(oldName, 45),
    sanitizePathSegment(oldName, 40),
    String(oldName).trim()
  ])).filter(Boolean);

  for (const cand of oldCandidates) {
    if (cand === newLabel) continue;
    const exactOldRe = new RegExp(`^(\\d{4}-\\d{2}-\\d{2} \\d{4} (?:from|to) )${escapeRegex(cand)}( - .+)$`);
    const m = fileName.match(exactOldRe);
    if (m) {
      return `${m[1]}${newLabel}${m[2]}`;
    }
  }

  return null;
}

function planMedia(c,oldName,newName){
  const chatId=c.chat_id,isGroup=!!c.is_group;
  if(!oldName||oldName===newName)return;
  const msgs = db.prepare(`
    SELECT msg_id, chat_id, file_name, media_rel_path, media_status, year_month
    FROM messages
    WHERE chat_id = ? AND file_name IS NOT NULL
  `).all(chatId);

  for(const m of msgs){
    const name=computeRenamedMediaFileName(m.file_name,oldName,newName,isGroup);
    if(name)storage.file(m,name);
  }
  const prefix=`WhatsApp Chat - ${sanitizePathSegment(oldName,50)}-`;
  if(prefix!==`WhatsApp Chat - ${sanitizePathSegment(newName,50)}-`)
    obsoleteTranscripts.add(JSON.stringify([chatId,c.incarnation,prefix]));
}
function drainStorage(chat){
  return storage.drain(chat,moveRemoteDriveFolderSafely,planMedia);
}
async function renameMediaFilesForContact(chatId,folder,oldName,newName){
  const c=stmtGetChat.get(chatId);
  if(!c||c.folder_rel_path!==folder)return;
  db.transaction(()=>planMedia(c,oldName,newName))();
  await drainStorage(chatId);
}

// Retire only a matching local/remote pair after its replacement was verified.
async function retireTranscripts(){
  for(const key of obsoleteTranscripts){
    const [id,instance,prefix]=JSON.parse(key),c=stmtGetChat.get(id);
    if(!c||c.incarnation!==instance){obsoleteTranscripts.delete(key);continue;}
    if(storage.has(id)||!driveView||driveView.treeUnsafe(c.folder_rel_path))continue;
    const current=`WhatsApp Chat - ${sanitizePathSegment(c.display_name,50)}-`;
    if(current===prefix){obsoleteTranscripts.delete(key);continue;}
    const rel=c.folder_rel_path+'/Transcripts/',dir=path.join(TRANSCRIPTS_DIR,rel);
    let waiting=false;
    for(const f of fs.existsSync(dir)?fs.readdirSync(dir):[]){
      const suffix=f.slice(prefix.length);
      if(!f.startsWith(prefix)||!/^\d{4}-\d{2}\.md$/.test(suffix))continue;
      const replacement=current+suffix;
      if(!fs.existsSync(path.join(dir,replacement))){waiting=true;continue;}
      await verifyRemote(path.join(dir,replacement),rel+replacement);
      const old=path.join(dir,f);
      try{
        await verifyRemote(old,rel+f);
        await execFileAsync('rclone',['deletefile',`${RCLONE_REMOTE}/${rel}${f}`]);
      }catch(e){if(![3,4].includes(e.code))throw e;}
      fs.unlinkSync(old);
    }
    if(!waiting)obsoleteTranscripts.delete(key);
  }
}

// Keep group media filenames consistent when a group participant's name or phone number resolves
async function renameGroupSenderMediaFiles(senderJid, rawNewSenderName, strict=false) {
  if (!senderJid || !rawNewSenderName) return 0;
  const newLabel = sanitizePathSegment(rawNewSenderName, 45);
  if (!newLabel || newLabel === "Unknown") return 0;

  const rows = db.prepare(`
    SELECT m.msg_id, m.chat_id, m.year_month, m.file_name, m.media_rel_path, m.media_status, c.folder_rel_path, c.display_name AS group_name
    FROM messages m
    JOIN chats c ON c.chat_id = m.chat_id
    WHERE m.sender_jid = ? AND m.from_me = 0 AND c.is_group = 1 AND m.file_name IS NOT NULL
  `).all(senderJid);

  if (rows.length === 0) return 0;

  const candidates = [];
  for (const r of rows) {
    const grpLabel = sanitizePathSegment(r.group_name, 35);
    const alreadyOkRe = new RegExp(`^\\d{4}-\\d{2}-\\d{2} \\d{4} from ${escapeRegex(newLabel)} in ${escapeRegex(grpLabel)} - `);
    if (alreadyOkRe.test(r.file_name)) continue;

    const matchRe = new RegExp(`^(\\d{4}-\\d{2}-\\d{2} \\d{4} from )(.+?)( in ${escapeRegex(grpLabel)} - .+)$`);
    const m = r.file_name.match(matchRe);
    if (!m || m[2] === newLabel) continue;

    const newFileName = `${m[1]}${newLabel}${m[3]}`;
    const newRelPath = r.media_rel_path
      ? path.posix.join(path.posix.dirname(r.media_rel_path), newFileName)
      : null;
    candidates.push({ ...r, newFileName, newRelPath });
  }

  if (candidates.length === 0) return 0;

  db.transaction(()=>{for(const m of candidates)storage.file(m,m.newFileName);})();
  for(const id of new Set(candidates.map(m=>m.chat_id)))await drainStorage(id);
  return candidates.length;
}

// Reuse the hot statements across the entire address book on every reconnect.
const stmtSenderMonths=db.prepare(`
  SELECT DISTINCT chat_id, year_month FROM messages
  WHERE sender_jid = ? AND from_me = 0 AND sender_name IS NOT ?
`);
const stmtCanonicalSender=db.prepare('UPDATE messages SET sender_jid = ? WHERE sender_jid = ?');
const stmtChatFilenames=db.prepare('SELECT DISTINCT file_name FROM messages WHERE chat_id = ? AND file_name IS NOT NULL');

// ONLY updates DB and marks transcripts dirty when sender_name ACTUALLY differs!
function updateSenderNamesAndTranscripts(senderJid, rawNewSenderName, refreshRows=true) {
  if (!senderJid || !rawNewSenderName) return 0;
  const newSenderName = sanitizePathSegment(rawNewSenderName, 45);
  if (!newSenderName || newSenderName === "Unknown") return 0;

  const affected = stmtSenderMonths.all(senderJid, newSenderName);

  if (affected.length === 0) return 0;

  const info = db.prepare(`
    UPDATE messages
    SET sender_name = ?
    WHERE sender_jid = ? AND from_me = 0 AND sender_name IS NOT ?
  `).run(newSenderName, senderJid, newSenderName);

  if (info.changes > 0) {
    db.prepare(`
      UPDATE messages_fts
      SET sender_name = ?
      WHERE rowid IN (
        SELECT f.rowid
        FROM messages_fts f
        JOIN messages m ON m.chat_id = f.chat_id AND m.msg_id = f.msg_id
        WHERE m.sender_jid = ? AND m.from_me = 0
      )
    `).run(newSenderName, senderJid);

    for (const a of affected) {
      dirtyTranscripts.add(`${a.chat_id}|||${a.year_month}`);
      inbox.touch(a.chat_id,null,true,refreshRows);
    }
  }
  return info.changes;
}

// Unified chat upgrade/rename handler (must be called inside runReconcileTask)
async function applyChatUpgradeInternal(sock, chatId, fallbackPushName = null, candidatePhone = null, strict=false) {
  if(storage.has(chatId))await drainStorage(chatId);
  const existing = stmtGetChat.get(chatId);
  if (!existing) return false;

  const computed = computeFolderDetails(sock, chatId, fallbackPushName, candidatePhone);
  const folderChanged = existing.folder_rel_path !== computed.folderRelPath;
  const nameChanged = existing.display_name !== computed.displayName;
  const phoneChanged = Boolean(computed.phone && existing.phone_number !== computed.phone);

  if (!folderChanged && !nameChanged && !phoneChanged) return false;

  const oldFolderRel = existing.folder_rel_path;
  if((folderChanged||nameChanged)&&erasure.cleaning(chatId))return false;
  // A user rename publishes the display name first. File and transcript
  // labels still belong to the old folder until this serialized move.
  const rename=pendingRename.get(chatId);
  const oldDisplayName = rename?.old_folder===oldFolderRel && rename.name===computed.displayName
    ? rename.old_name : existing.display_name;
  if(folderChanged||nameChanged)guardMove(oldFolderRel,computed.folderRelPath,'folder');

  db.transaction(()=>{
    txUpdateChatFolderInDb({chatId,oldFolderRel,newFolderRel:computed.folderRelPath,
      newDisplayName:computed.displayName,newPhone:computed.phone});
    if(folderChanged||nameChanged)storage.folder(chatId,oldFolderRel,computed.folderRelPath,
      oldDisplayName,computed.displayName,existing.drive_folder_id);
  })();
  chatIndexDirty=true;
  if (nameChanged && !existing.is_group && !isSelfJid(sock, chatId)) {
    const name=stripCollisionSuffix(computed.displayName, chatId);
    updateSenderNamesAndTranscripts(chatId,name,!strict);
    if (strict) {
      const lid=stmtGetContact.get(chatId,chatId,'')?.lid_jid;
      if (lid && lid!==chatId && canon(lid)===chatId) updateSenderNamesAndTranscripts(lid,name,false);
      // Publish the local commit before waiting on Drive moves.
      emitSSE({type:'archive_renamed',row:inbox.one(chatId)});
    }
  }

  await drainStorage(chatId);
  broadcastSSE({ type: "chat_updated", chat_id: chatId });
  return true;
}

async function ensureChatMetadata(sock, rawChatJid, altChatJid, pushNameIfPrivate, ts, previewText, msgId=null,history=false) {
  const isGroup = isJidGroup(rawChatJid);
  const canonicalChatId = isGroup ? rawChatJid : canon(await resolveCanonicalUserJid(sock, rawChatJid, altChatJid));
  if(canonicalChatId.endsWith('@s.whatsapp.net')){const lid=normalizeLidJid(rawChatJid)||normalizeLidJid(altChatJid)||stmtGetContact.get(canonicalChatId,canonicalChatId,'')?.lid_jid;
    if(lid&&!mismatchedOwnPair(sock,lid,canonicalChatId)&&stmtGetChat.get(lid))await mergeLidChatIntoPnChat(sock,lid,canonicalChatId,true);}
  if(msgId&&erasure.replay(canonicalChatId,msgId,ts,history))return null;
  if(msgId){const known=db.prepare('SELECT revoked_at,revoke_label,edited_at,text_content FROM messages WHERE chat_id=? AND msg_id=?').get(canonicalChatId,msgId);
    if(known?.revoked_at)previewText=`[${known.revoke_label}]`;else if(known?.edited_at)previewText=known.text_content;}

  const existing = stmtGetChat.get(canonicalChatId);
  if (existing) {
    stmtUpsertChat.run({
      chat_id: canonicalChatId,
      is_group: isGroup ? 1 : 0,
      display_name: existing.display_name,
      phone_number: existing.phone_number,
      folder_rel_path: existing.folder_rel_path,
      last_message_ts: ts,
      last_message_preview: previewText
    });

    const computed = computeFolderDetails(sock, canonicalChatId, pushNameIfPrivate);
    if (
      existing.folder_rel_path !== computed.folderRelPath ||
      existing.display_name !== computed.displayName ||
      (computed.phone && existing.phone_number !== computed.phone)
    ) {
      runReconcileTask(() => applyChatUpgradeInternal(sock, canonicalChatId, pushNameIfPrivate));
    }
    return stmtGetChat.get(canonicalChatId);
  }

  const computed = computeFolderDetails(sock, canonicalChatId, pushNameIfPrivate);
  stmtUpsertChat.run({
    chat_id: canonicalChatId,
    is_group: computed.isGroup,
    display_name: computed.displayName,
    phone_number: computed.phone,
    folder_rel_path: computed.folderRelPath,
    last_message_ts: ts,
    last_message_preview: previewText
  });
  chatIndexDirty = true;

  return stmtGetChat.get(canonicalChatId);
}

const txMergeChatDbRecords = db.transaction(({ lidJid, pnJid, computed, mergedTs, mergedPreview, oldFolders }) => {
  const conflicts=db.prepare('SELECT a.msg_id FROM messages a JOIN messages b ON a.msg_id=b.msg_id WHERE a.chat_id=? AND b.chat_id=?').all(lidJid,pnJid);
  for(const {msg_id} of conflicts){
    const lookup=db.prepare('SELECT * FROM messages WHERE chat_id=? AND msg_id=?'),a=lookup.get(lidJid,msg_id),b=lookup.get(pnJid,msg_id);
    const edit=(a.edited_at||0)>(b.edited_at||0)?a:b, rev=b.revoked_at?b:a, media=b.media_status!=='saved'&&a.media_status==='saved'?a:b;
    if(a.message_pinned && !b.message_pinned)db.prepare('UPDATE messages SET message_pinned=1 WHERE chat_id=? AND msg_id=?').run(pnJid,msg_id);
    db.prepare('UPDATE messages SET edited_at=?,text_content=?,revoked_at=?,revoke_label=?,wa_key=coalesce(wa_key,?),media_status=?,media_category=?,media_rel_path=?,file_name=?,mime_type=?,drive_file_id=? WHERE chat_id=? AND msg_id=?')
      .run(edit.edited_at,edit.text_content,rev.revoked_at,rev.revoke_label,a.wa_key,media.media_status,media.media_category,media.media_rel_path,media.file_name,media.mime_type,media.drive_file_id,pnJid,msg_id);
    db.prepare('UPDATE messages_fts SET text_content=?,file_name=? WHERE chat_id=? AND msg_id=?').run(edit.text_content||'',media.file_name||'',pnJid,msg_id);
  }
  // Remove duplicate FTS entries for any msg_id present in both chats before merging
  db.prepare(`
    DELETE FROM messages_fts
    WHERE chat_id = ? AND msg_id IN (SELECT msg_id FROM messages WHERE chat_id = ?)
  `).run(lidJid, pnJid);

  db.prepare(`UPDATE OR IGNORE messages SET chat_id = ? WHERE chat_id = ?`).run(pnJid, lidJid);
  db.prepare(`DELETE FROM messages WHERE chat_id = ?`).run(lidJid);
  db.prepare(`UPDATE messages_fts SET chat_id = ?, chat_name = ? WHERE chat_id = ?`).run(pnJid, computed.displayName, lidJid);
  db.prepare(`UPDATE messages_fts SET chat_name = ? WHERE chat_id = ?`).run(computed.displayName, pnJid);

  // Normalize sender_jid from LID to canonical PN across all 1-on-1 & group messages
  db.prepare(`UPDATE messages SET sender_jid = ? WHERE sender_jid = ?`).run(pnJid, lidJid);

  const stmtUpdMediaPath = db.prepare(`UPDATE messages SET media_rel_path = ? WHERE chat_id = ? AND msg_id = ?`);
  for (const oldFolderRel of oldFolders) {
    if (!oldFolderRel || oldFolderRel === computed.folderRelPath) continue;
    const oldPrefix = `${oldFolderRel}/`;
    const rows = db.prepare(`
      SELECT msg_id, media_rel_path FROM messages WHERE chat_id = ? AND media_rel_path LIKE ?
    `).all(pnJid, `${oldPrefix}%`);
    for (const r of rows) {
      if (r.media_rel_path && r.media_rel_path.startsWith(oldPrefix)) {
        stmtUpdMediaPath.run(`${computed.folderRelPath}/${r.media_rel_path.slice(oldPrefix.length)}`, pnJid, r.msg_id);
      }
    }
  }

  db.prepare(`DELETE FROM chats WHERE chat_id = ?`).run(lidJid);
  db.prepare(`
    INSERT INTO chats (chat_id, is_group, display_name, phone_number, folder_rel_path, last_message_ts, last_message_preview)
    VALUES (?, 0, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET
      display_name = excluded.display_name,
      phone_number = excluded.phone_number,
      folder_rel_path = excluded.folder_rel_path,
      last_message_ts = excluded.last_message_ts,
      last_message_preview = excluded.last_message_preview
  `).run(pnJid, computed.displayName, computed.phone, computed.folderRelPath, mergedTs, mergedPreview);
});

async function mergeLidChatIntoPnChatInternal(sock, rawLidJid, rawPnJid,localDone=()=>{}) {
  const lidJid = normalizeLidJid(rawLidJid);
  const pnJid = normalizePnJid(rawPnJid);
  if (!lidJid || !pnJid || lidJid === pnJid || mismatchedOwnPair(sock,lidJid,pnJid)) return false;
  erasure.link(lidJid,pnJid);
  // Continue archiving on the PN while the older generation drains. Never
  // move an in-progress job to a different owner by changing its chat ID.
  if(stmtGetChat.get(lidJid)&&(storage.has(lidJid)||storage.has(pnJid)||erasure.cleaning(lidJid)||erasure.cleaning(pnJid)||!driveView||
      [stmtGetChat.get(lidJid),stmtGetChat.get(pnJid)].some(c=>c&&driveView.treeUnsafe(c.folder_rel_path)))){
    deferredMerges.add(JSON.stringify([lidJid,pnJid]));
    localDone();return false;
  }
  db.prepare('INSERT OR IGNORE INTO archive_names SELECT ?,name FROM archive_names WHERE jid=?').run(pnJid,lidJid);
  db.prepare('DELETE FROM archive_names WHERE jid=?').run(lidJid);

  // Even if no separate @lid chat exists, normalize any @lid sender_jid in group messages to canonical PN
  const lidSenderCount = db.prepare(`SELECT COUNT(*) as c FROM messages WHERE sender_jid = ?`).get(lidJid)?.c || 0;
  if (lidSenderCount > 0) {
    db.prepare(`UPDATE messages SET sender_jid = ? WHERE sender_jid = ?`).run(pnJid, lidJid);
  }

  let lidChat = stmtGetChat.get(lidJid);
  if (!lidChat) {
    db.transaction(()=>{live.merge(lidJid,pnJid);changes.merge(lidJid,pnJid);})();
    localDone();
    const info = resolveUserDisplay(sock, pnJid);
    const resolvedLabel = info.name || info.phone;
    if (resolvedLabel) {
      const changed = updateSenderNamesAndTranscripts(pnJid, resolvedLabel);
      if (changed > 0 || lidSenderCount > 0) {
        await renameGroupSenderMediaFiles(pnJid, resolvedLabel);
        broadcastSSE({ type: "history_sync" });
      }
    }
    return false;
  }

  let pnChat = stmtGetChat.get(pnJid);

  const fallbackName = !isPhoneOrDigitsOnly(lidChat.display_name, lidJid, "") ? lidChat.display_name : null;
  const computed = computeFolderDetails(sock, pnJid, fallbackName, pnChat?.phone_number);
  if(erasure.pruneMerge(lidJid,pnJid,computed.folderRelPath)){
    lidChat=stmtGetChat.get(lidJid);pnChat=stmtGetChat.get(pnJid);
    if(!lidChat.msg_count&&!pnChat?.msg_count&&erasure.chatErased(pnJid)){erasure.remove(lidJid,lidChat.display_name,lidChat.incarnation);return false;}
  }

  const oldFolders = [lidChat.folder_rel_path, pnChat?.folder_rel_path].filter(
    f => f && f !== computed.folderRelPath
  );

  const lidTs = lidChat.last_message_ts || 0;
  const pnTs = pnChat?.last_message_ts || 0;
  const mergedTs = Math.max(lidTs, pnTs);
  const mergedPreview = lidTs >= pnTs
    ? (lidChat.last_message_preview || pnChat?.last_message_preview || "")
    : (pnChat?.last_message_preview || lidChat.last_message_preview || "");

  db.transaction(()=>{
    if (pnChat) spaceSource.merge(lidChat,pnChat);
    privateChats.merge(lidChat,pnJid,()=>
      txMergeChatDbRecords({lidJid,pnJid,computed,mergedTs,mergedPreview,oldFolders}));
    if (!pnChat) spaceSource.merge(lidChat,stmtGetChat.get(pnJid));
    if(pnChat?.folder_rel_path!==computed.folderRelPath)db.prepare('UPDATE chats SET drive_folder_id=NULL WHERE chat_id=?').run(pnJid);
    for(const c of [lidChat,pnChat].filter(Boolean)){
      if(c.folder_rel_path!==computed.folderRelPath)storage.folder(pnJid,c.folder_rel_path,computed.folderRelPath,c.display_name,computed.displayName,c.drive_folder_id);
      else if(c.display_name!==computed.displayName)planMedia(stmtGetChat.get(pnJid),c.display_name,computed.displayName);
    }
    live.merge(lidJid,pnJid);
    changes.merge(lidJid,pnJid);
    const lastAction=(lidChat.lifecycle_at||0)>(pnChat?.lifecycle_at||0)?lidChat:(pnChat||lidChat);const quiet=lastAction.archived_at||0;
    const reopened=quiet && db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND from_me=1 AND timestamp>? LIMIT 1').get(pnJid,quiet);
    db.prepare(`UPDATE chats SET archived_at=?,lifecycle_at=?,msg_count=(SELECT count(*) FROM messages WHERE chat_id=?),saved_media_count=(SELECT count(*) FROM messages WHERE chat_id=? AND media_status='saved' AND media_category IS NOT NULL),badge_count=(SELECT count(*) FROM wa_delivery WHERE chat=? AND wire IS NOT NULL AND ui_seen=0 AND viewed=0) WHERE chat_id=?`).run(reopened?0:quiet,reopened?Date.now():lastAction.lifecycle_at,pnJid,pnJid,pnJid,pnJid);
    if(quiet&&!reopened)db.prepare('UPDATE wa_delivery SET ui_seen=1 WHERE chat=? AND wire IS NOT NULL AND ui_seen=0').run(pnJid);
    if(lidChat.pinned_at)db.prepare('UPDATE chats SET pinned_at=max(pinned_at,?) WHERE chat_id=?').run(lidChat.pinned_at,pnJid);
  })();
  forgetPhotoBytes(lidJid);
  broadcastSSE({ type: 'chat_merged',old_chat_id:lidJid,new_chat_id:pnJid,
    previous:lidChat.incarnation,incarnation:stmtGetChat.get(pnJid).incarnation });
  inbox.touch(pnJid,null,true,true);
  localDone();

  await drainStorage(pnJid);
  if (!isSelfJid(sock, pnJid)) {
    const senderLabel = stripCollisionSuffix(computed.displayName, pnJid);
    updateSenderNamesAndTranscripts(pnJid, senderLabel);
    await renameGroupSenderMediaFiles(pnJid, senderLabel);
  }

  const months = db.prepare(`SELECT DISTINCT year_month FROM messages WHERE chat_id = ?`).all(pnJid);
  for (const m of months) {
    dirtyTranscripts.add(`${pnJid}|||${m.year_month}`);
  }
  chatIndexDirty = true;
  return true;
}

const activePeerMerges=new Map();
function mergeLidChatIntoPnChat(sock, lidJid, pnJid,localOnly=false) {
  const key=lidJid+'/'+pnJid;let j=activePeerMerges.get(key);
  if(!j){let resolve,reject;const local=new Promise((yes,no)=>{resolve=yes;reject=no;});local.catch(()=>{});
    const all=runReconcileTask(()=>mergeLidChatIntoPnChatInternal(sock,lidJid,pnJid,resolve),true);
    all.then(resolve,reject).finally(()=>activePeerMerges.delete(key));j={all,local};activePeerMerges.set(key,j);}
  return localOnly?j.local:j.all;
}

// --- MASTER CHAT INDEX & BACKGROUND SWEEPS ---
let chatIndexDirty = true;
let lastUploadedIndexHash = null;
let initialSweepDone = false;

let indexChain=Promise.resolve();function generateAndUploadChatIndex(force=false,strict=false){const p=indexChain.then(()=>writeChatIndex(force,strict));indexChain=p.catch(()=>{});return p;}
async function writeChatIndex(force = false, strict=false) {
  if (!force && !chatIndexDirty) return;
  try {
    const chats = db.prepare("SELECT * FROM chats ORDER BY is_group ASC, display_name COLLATE NOCASE ASC").all();
    let body = `| Chat Name | Phone Number | Type | Google Drive Folder | Last Active |\n`;
    body += `| --- | --- | --- | --- | --- |\n`;

    for (const c of chats) {
      const type = c.is_group ? "Group" : "1-on-1 Contact";
      const phone = c.phone_number || "N/A";
      const lastActive = c.last_message_ts ? new Date(c.last_message_ts * 1000).toISOString().slice(0, 10) : "N/A";
      const folderPathText = `WhatsApp-Archive/${c.folder_rel_path}`;
      const folderCell = c.drive_folder_id
        ? `[${folderPathText}](https://drive.google.com/drive/folders/${c.drive_folder_id})`
        : folderPathText;
      body += `| ${c.display_name} | ${phone} | ${type} | ${folderCell} | ${lastActive} |\n`;
    }

    const bodyHash = crypto.createHash("sha256").update(body).digest("hex");
    if (!force && bodyHash === lastUploadedIndexHash) {
      chatIndexDirty = false;
      return;
    }

    let txt = `# WhatsApp Archive Master Chat Index\n`;
    txt += `> Generated: ${new Date().toLocaleString("en-IN", { timeZone: TIMEZONE })} IST | Total Chats: ${chats.length}\n\n`;
    txt += body;

    chatIndexDirty = false;
    const tmpIndex = path.join(MEDIA_TMP_DIR, `Chat_Index_${crypto.randomUUID()}.md`);
    try{
      fs.writeFileSync(tmpIndex, txt, "utf8");
      await execFileAsync("rclone", ["copyto", tmpIndex, `${RCLONE_REMOTE}/_System/Chat_Index.md`, "--quiet"]);
      await verifyRemote(tmpIndex,'_System/Chat_Index.md');
    }finally{fs.rmSync(tmpIndex,{force:true});}
    lastUploadedIndexHash = bodyHash;
    console.log("✅ Uploaded _System/Chat_Index.md to Google Drive.");
  } catch (err) {
    chatIndexDirty=true;
    console.warn("[Chat Index Error]:", err.code);
    if(strict)throw err;
  }
}

// Share the startup listing between ID discovery and the sweep. An incomplete
// listing is never evidence that a remote object is absent.
const driveRemote=/^[\w-]+:/.test(RCLONE_REMOTE);
let driveView=driveRemote?null:driveInventory([]),viewAt=0;
function guardMove(src,dst,kind){
  const unsafe=p=>kind==='folder'?driveView.treeUnsafe(p):driveView.unsafe(p);
  if(!driveView||unsafe(src)||unsafe(dst))throw Error('Drive ownership is ambiguous; move held');
}
async function refreshInventory(){
  const {stdout}=await execFileAsync('rclone',['lsjson',RCLONE_REMOTE,'-R','--fast-list',
    '--include','/Chats/**','--include','/Groups/**','--hash','--hash-type','MD5','--no-mimetype','--no-modtime'],
    {maxBuffer:32*1024*1024});
  const entries=JSON.parse(stdout);
  if(!Array.isArray(entries)||!entries.length&&db.prepare("SELECT 1 FROM chats WHERE drive_folder_id IS NOT NULL LIMIT 1").get())
    throw Error('Incomplete archive listing');
  driveView=driveInventory(entries);
  viewAt=Date.now();
  health('conflicts',{at:viewAt,...driveView.counts});
  return entries;
}
function inventoryReady(){
  if(!driveRemote||driveView&&Date.now()-viewAt<12*60*60*1000)return;
  return refreshInventory();
}
// A duplicate chat name can still be addressed by its recorded folder ID.
// Re-list within that ID before writing; never choose between two equal filenames.
async function transferTranscripts(files){
  if(!driveView)throw Error('Drive listing unavailable');
  const plain=[],byFolder=new Map(),done=[];
  for(const p of files){
    if(!driveView.unsafe(p)){plain.push(p);continue;}
    const folder=p.split('/').slice(0,2).join('/');
    if(!byFolder.has(folder))byFolder.set(folder,[]);
    byFolder.get(folder).push(p);
  }
  await transferList(TRANSCRIPTS_DIR,plain);
  done.push(...plain);
  for(const [folder,paths] of byFolder){
    const id=db.prepare('SELECT drive_folder_id FROM chats WHERE folder_rel_path=?').get(folder)?.drive_folder_id;
    if(!driveRemote||!driveView.anchored(folder,id))continue;
    const remote=RCLONE_REMOTE.split(':')[0]+':';
    const flags=['--drive-root-folder-id',id];
    const {stdout}=await execFileAsync('rclone',['lsjson',remote,'-R','--no-modtime','--no-mimetype',...flags]);
    const scoped=driveInventory(JSON.parse(stdout).map(x=>({...x,Path:`${folder}/${x.Path}`})));
    const safe=paths.filter(p=>!scoped.unsafe(p));
    await transferList(path.join(TRANSCRIPTS_DIR,folder),safe.map(p=>p.slice(folder.length+1)),false,remote,flags);
    done.push(...safe);
  }
  return done;
}

// Compare hashes without walking every Drive subdirectory. Changed files
// use the durable upload queue. Only restore missing paths in the sweep.
let sweepRunning = false;
async function sweepAllTranscriptsToDrive(){
  return scheduleWorker('sweep',async()=>{
    sweepRunning=true;
    try{
      if(!driveView||Date.now()-viewAt>60000)await refreshInventory();
      const missing=[];
      let different=0;
      for(const p of fs.readdirSync(TRANSCRIPTS_DIR,{recursive:true}).filter(currentTranscript)){
        const files=driveView.byPath.get(p);
        if(!files){missing.push(p);continue;}
        const md5=fileDigest(path.join(TRANSCRIPTS_DIR,p),'md5');
        if(!files.some(f=>f.Hashes?.md5===md5))different++;
      }
      for(const p of missing)changedTranscriptFiles.add(p);
      if(missing.length)await copyTranscripts(activeSocket);
      health('sweep',{ok:different===0&&!changedTranscriptFiles.size,at:Date.now(),different,missing:missing.length});
    }catch(e){health('sweep',{ok:false,at:Date.now()});console.warn('[Sweep pending]',e.code);}
    finally{sweepRunning=false;}
  });
}

// A phone-looking directory alone is not proof of ownership. Only replay
// operations tied to a recorded owner and the current incarnation.
async function recoverStorage(recheckFolders=false){
  const due=db.prepare(`SELECT chat FROM storage_jobs GROUP BY chat
    HAVING max(due)<=? OR (? AND min(kind='folder' AND problem='verification'))
    ORDER BY min(seq) LIMIT 20`).all(Date.now(),+recheckFolders);
  for(const {chat} of due)try{
    await drainStorage(chat);
    triggerMediaCopy();
  }catch(e){console.warn('[Move pending]',e.code||'verification');}
  for(const key of deferredMerges){
    const [lid,pn]=JSON.parse(key);
    if(storage.has(lid)||storage.has(pn)||!driveView||
       [stmtGetChat.get(lid),stmtGetChat.get(pn)].some(c=>c&&driveView.treeUnsafe(c.folder_rel_path)))continue;
    if(stmtGetChat.get(lid)&&canon(lid)===pn)await mergeLidChatIntoPnChatInternal(activeSocket,lid,pn);
    deferredMerges.delete(key);
  }
  for(const {sender} of db.prepare('SELECT sender FROM participant_work LIMIT 50').all()){
    const label=resolveUserDisplay(activeSocket,sender).name;
    if(!label||isPhoneOrDigitsOnly(label,sender)){
      db.prepare('DELETE FROM participant_work WHERE sender=?').run(sender);
      continue;
    }
    try{
      await renameGroupSenderMediaFiles(sender,label);
      db.prepare('DELETE FROM participant_work WHERE sender=?').run(sender);
    }catch(e){console.warn('[Participant rename pending]',e.code||'verification');}
  }
}

// Sync Google Drive File IDs & Folder IDs into SQLite so transcripts & UI can link directly to Drive objects
let driveIdSyncRunning = false;
async function syncMissingDriveIds({ targetedOnly = false } = {}) {
  if (driveIdSyncRunning) return 0;

  const missingFiles = db.prepare(`
    SELECT msg_id, chat_id, year_month, media_rel_path
    FROM messages
    WHERE media_status = 'saved' AND media_rel_path IS NOT NULL AND (drive_file_id IS NULL OR drive_file_id = '')
  `).all();

  const missingFoldersCount = db.prepare(`
    SELECT COUNT(*) AS c FROM chats WHERE drive_folder_id IS NULL OR drive_folder_id = ''
  `).get()?.c || 0;

  if (missingFiles.length === 0 && (targetedOnly || missingFoldersCount === 0)) {
    return 0;
  }

  driveIdSyncRunning = true;
  let updatedCount = 0;
  try {
    const distinctDirs = Array.from(new Set(
      missingFiles.map(m => path.posix.dirname(m.media_rel_path)).filter(Boolean)
    ));

    // If only 1-3 specific Media month folders have newly uploaded files, query just those dirs (~1s)
    if (targetedOnly && distinctDirs.length > 0 && distinctDirs.length <= 3) {
      const pathToId = new Map();
      for (const relDir of distinctDirs) {
        const items = await execFileAsync("rclone", [
          "lsjson",
          `${RCLONE_REMOTE}/${relDir}`,
          "--files-only",
          "--no-modtime",
          "--no-mimetype"
        ], { maxBuffer: 8 * 1024 * 1024 })
          .then(r => JSON.parse(r.stdout || "[]"))
          .catch(() => []);
        for (const it of items) {
          if (it?.Name && it?.ID) {
            const p=`${relDir}/${it.Name}`;
            pathToId.set(p,pathToId.has(p)||!it.Size||it.OrigID&&it.OrigID!==it.ID?null:it.ID);
          }
        }
      }

      const stmtSetFileId = db.prepare(`UPDATE messages SET drive_file_id = ? WHERE chat_id = ? AND msg_id = ? AND media_rel_path=?`);
      for (const mf of missingFiles) {
        const fid = pathToId.get(mf.media_rel_path);
        if (fid && stmtSetFileId.run(fid,mf.chat_id,mf.msg_id,mf.media_rel_path).changes) {
          dirtyTranscripts.add(`${mf.chat_id}|||${mf.year_month}`);
          updatedCount++;
        }
      }
      return updatedCount;
    }

    // Full fast-list scan (~5s single bulk Google Drive API listing for all folders + files)
    const allEntries = !targetedOnly&&driveView&&Date.now()-viewAt<60000?[...driveView.byPath.values()].flat():await refreshInventory();

    if (allEntries.length === 0) return 0;

    const dirIdMap = new Map();
    const fileIdMap = new Map();
    for (const item of allEntries) {
      if (!item?.Path || !item?.ID) continue;
      if (item.IsDir) {
        const p=item.Path.replace(/\/$/, "");
        dirIdMap.set(p,dirIdMap.has(p)||item.OrigID&&item.OrigID!==item.ID?null:item.ID);
      } else {
        fileIdMap.set(item.Path,fileIdMap.has(item.Path)||!item.Size||item.OrigID&&item.OrigID!==item.ID?null:item.ID);
      }
    }

    // Compare IDs on the listing already needed for this sync. Report drift;
    // do not silently reassign an object's identity based only on its name.
    const audit={at:Date.now(),missing:0,ambiguous:0,changedId:0,unreferenced:0};
    const owned=new Set();
    for(const r of db.prepare("SELECT media_rel_path p,drive_file_id id FROM messages WHERE media_status='saved' AND media_rel_path IS NOT NULL").iterate()){
      owned.add(r.p);
      if(!fileIdMap.has(r.p))audit.missing++;
      else if(!fileIdMap.get(r.p))audit.ambiguous++;
      else if(r.id&&r.id!==fileIdMap.get(r.p))audit.changedId++;
    }
    for(const p of fileIdMap.keys())if(validMedia(p)&&!owned.has(p))audit.unreferenced++;
    health('inventory',audit);
    const txApplyDriveIds = db.transaction(() => {
      const allChats = db.prepare(`SELECT chat_id, folder_rel_path, drive_folder_id FROM chats`).all();
      const stmtSetFolderId = db.prepare(`UPDATE chats SET drive_folder_id = ? WHERE chat_id = ?`);
      for (const c of allChats) {
        const folderId = dirIdMap.get(c.folder_rel_path);
        if (folderId && !c.drive_folder_id && !storage.has(c.chat_id)) {
          stmtSetFolderId.run(folderId, c.chat_id);
          chatIndexDirty = true;
        }
      }

      const stmtSetFileId = db.prepare(`UPDATE messages SET drive_file_id = ? WHERE chat_id = ? AND msg_id = ? AND media_rel_path=?`);
      for (const mf of missingFiles) {
        const fid = fileIdMap.get(mf.media_rel_path);
        if (fid && stmtSetFileId.run(fid,mf.chat_id,mf.msg_id,mf.media_rel_path).changes) {
          dirtyTranscripts.add(`${mf.chat_id}|||${mf.year_month}`);
          updatedCount++;
        }
      }
    });
    txApplyDriveIds();

    if (updatedCount > 0) {
      console.log(`🔗 Linked ${updatedCount} saved attachments to Google Drive File IDs.`);
    }
    return updatedCount;
  } catch (err) {
    console.warn("[Drive ID Sync Warning]:", err.code);
    return 0;
  } finally {
    driveIdSyncRunning = false;
  }
}

// Reconcile chats and folders cleanly without rewriting unchanged transcripts
function reconcileAllChatsAndFolders(sock) {
  return scheduleWorker('reconcile',async () => {
    await inventoryReady();
    await recoverStorage(!initialSweepDone);
    console.log("🔄 Starting chat & folder reconciliation...");
    deduplicateContactsTable();

    const mePn = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null;
    const meLid = sock?.user?.lid ? jidNormalizedUser(sock.user.lid) : null;

    if (mePn && meLid) {
      await mergeLidChatIntoPnChatInternal(sock, meLid, mePn);

    }

    const chats = db.prepare("SELECT * FROM chats").all();
    for (const ch of chats) {
      if(storage.has(ch.chat_id)||driveView.treeUnsafe(ch.folder_rel_path))continue;
      if (isSelfJid(sock, ch.chat_id)) {
        await applyChatUpgradeInternal(sock, ch.chat_id);
        continue;
      }

      if (ch.chat_id.endsWith("@lid")) {
        const contact = stmtGetContact.get(ch.chat_id, ch.chat_id, ch.chat_id);
        let pn = contact?.pn_jid || null;
        if (!pn) {
          try {
            const mapped = await sock?.signalRepository?.lidMapping?.getPNForLID?.(ch.chat_id);
            if (mapped) {
              pn = normalizePnJid(mapped);
              if (pn) saveContactInfo({ jid: pn, lid: ch.chat_id });
            }
          } catch {}
        }

        if (pn) {
          await mergeLidChatIntoPnChatInternal(sock, ch.chat_id, pn);
          continue;
        }

        await applyChatUpgradeInternal(sock, ch.chat_id);
        continue;
      }

      await applyChatUpgradeInternal(sock, ch.chat_id);
    }

    // Normalize LID->PN sender_jids and update stale sender_names + group media filenames
    const contacts = db.prepare(`
      SELECT * FROM contacts
      WHERE saved_name IS NOT NULL OR push_name IS NOT NULL OR (pn_jid IS NOT NULL AND lid_jid IS NOT NULL)
    `).all();
    for (const c of contacts) {
      if (c.pn_jid && c.lid_jid && !isSelfJid(sock, c.pn_jid)) {
        stmtCanonicalSender.run(c.pn_jid, c.lid_jid);
      }
      const name = archivedName.get(c.pn_jid||c.lid_jid)?.name || c.saved_name || c.push_name || c.phone_number;
      if (!name) continue;
      const targetSender = c.pn_jid || c.lid_jid;
      if (targetSender && !isSelfJid(sock, targetSender)) {
        const changed = updateSenderNamesAndTranscripts(targetSender, name);
        if (changed > 0) {
          await renameGroupSenderMediaFiles(targetSender, name);
        }
      }
    }

    // Keep FTS chat_name in sync with chats.display_name (only updates mismatched rows)
    db.prepare(`
      UPDATE messages_fts
      SET chat_name = (SELECT c.display_name FROM chats c WHERE c.chat_id = messages_fts.chat_id)
      WHERE EXISTS (
        SELECT 1 FROM chats c
        WHERE c.chat_id = messages_fts.chat_id AND c.display_name IS NOT messages_fts.chat_name
      )
    `).run();



    // Repair any 1-on-1 media filenames with mismatched/doubled party labels & ensure no missing local transcripts
    const allChatsNow = db.prepare("SELECT * FROM chats").all();
    const chatMapNow = new Map(allChatsNow.map(c => [c.chat_id, c]));
    for (const c of allChatsNow) {
      if (!storage.has(c.chat_id) && !driveView.treeUnsafe(c.folder_rel_path) && !c.is_group && c.display_name && c.display_name !== "You (Notes)") {
        const mediaRows = stmtChatFilenames.all(c.chat_id);
        const expectedFrom = sanitizePathSegment(c.display_name, 45);
        const expectedTo = sanitizePathSegment(c.display_name, 40);
        const validFromRe = new RegExp(`^\\d{4}-\\d{2}-\\d{2} \\d{4} from ${escapeRegex(expectedFrom)} - `);
        const validToRe = new RegExp(`^\\d{4}-\\d{2}-\\d{2} \\d{4} to ${escapeRegex(expectedTo)} - `);
        const staleParties = new Set();
        for (const mr of mediaRows) {
          if (validFromRe.test(mr.file_name) || validToRe.test(mr.file_name)) continue;
          const mm = mr.file_name.match(/^\d{4}-\d{2}-\d{2} \d{4} (from|to) ([^-]+?) - /);
          if (mm && mm[2]) {
            staleParties.add(mm[2].trim());
          }
        }
        for (const staleParty of staleParties) {
          await renameMediaFilesForContact(c.chat_id, c.folder_rel_path, staleParty, c.display_name, false);
        }
      }
    }

    await syncMissingDriveIds({ targetedOnly: false });

    const allChatMonths = db.prepare(`SELECT DISTINCT chat_id, year_month FROM messages WHERE year_month IS NOT NULL`).all();
    for (const cm of allChatMonths) {
      const c = chatMapNow.get(cm.chat_id);
      if (!c) continue;
      const expectedFile = path.join(
        TRANSCRIPTS_DIR,
        ...c.folder_rel_path.split("/"),
        "Transcripts",
        `WhatsApp Chat - ${sanitizePathSegment(c.display_name, 50)}-${cm.year_month}.md`
      );
      if (!fs.existsSync(expectedFile)) {
        dirtyTranscripts.add(`${cm.chat_id}|||${cm.year_month}`);
      } else {
        try {
          const fd = fs.openSync(expectedFile, "r");
          const buf = Buffer.alloc(180);
          const bytesRead = fs.readSync(fd, buf, 0, 180, 0);
          fs.closeSync(fd);
          const headerSample = buf.subarray(0, bytesRead).toString("utf8");
          if (!headerSample.includes("> **Period:**")) {
            dirtyTranscripts.add(`${cm.chat_id}|||${cm.year_month}`);
          }
        } catch {}
      }
    }

    await copyTranscripts(sock);
    await generateAndUploadChatIndex();

    if (!initialSweepDone) {
      initialSweepDone = true;
      sweepAllTranscriptsToDrive().catch(() => {});
    }
    retryFailedMediaDownloads(sock).catch(() => {});
    console.log("✅ Chat & folder reconciliation complete.");
  });
}

// --- ONE-TIME / STARTUP LEGACY ARTIFACT RESCUE & CLEANUP ---
const IGNORED_MESSAGE_TYPES = new Set([
  "protocolMessage",
  "senderKeyDistributionMessage",
  "reactionMessage",
  "encReactionMessage",
  "pollUpdateMessage",
  "pollUpdateMessageV2",
  "pinInChatMessage",
  "keepInChatMessage",
  "albumMessage",
  "secretEncryptedMessage",
  "groupStatusMentionMessage",
  "messageContextInfo"
]);

function unwrapArchiveContent(rawMsgObj) {
  if (!rawMsgObj) return { content: null, editedTargetId: null };
  let content = unwrap(rawMsgObj);
  let editedTargetId = null;

  if (content?.protocolMessage?.editedMessage) {
    editedTargetId = content.protocolMessage.key?.id || null;
    content = normalizeMessageContent(content.protocolMessage.editedMessage);
  }
  if (content?.associatedChildMessage?.message) {
    content = normalizeMessageContent(content.associatedChildMessage.message);
  }
  return { content, editedTargetId };
}

function getMediaCategoryForType(contentType, mediaObj) {
  if (contentType === "imageMessage") return "Photos";
  if (contentType === "stickerMessage") return "Stickers";
  if (contentType === "videoMessage") return "Videos";
  if (contentType === "audioMessage") return mediaObj?.ptt ? "Voice Notes" : "Audio";
  if (contentType === "documentMessage" || contentType === "documentWithCaptionMessage") return "Documents";
  return null;
}

function buildMediaFileNameAndRelPath({
  chatMeta,
  isGroup,
  fromMe,
  senderName,
  mediaCategory,
  contentType,
  mediaObj,
  textContent,
  targetMsgId,
  dateParts
}) {
  const origFileName = mediaObj?.fileName || "";
  const origExt = origFileName.includes(".") ? origFileName.split(".").pop().toLowerCase() : "";
  const origBase = origFileName ? origFileName.replace(/\.[^/.]+$/, "") : "";
  const mimeType = mediaObj?.mimetype || null;

  let ext = origExt || mime.extension(mimeType) || "bin";
  if (contentType === "audioMessage" && ext === "bin") ext = "ogg";
  if (contentType === "imageMessage" && (ext === "bin" || ext === "jpeg")) ext = "jpg";
  if (contentType === "stickerMessage") ext = "webp";
  if (contentType === "videoMessage" && ext === "bin") ext = "mp4";

  const contextParts = [];
  if (textContent) contextParts.push(sanitizePathSegment(textContent, 50));
  if (origBase && origBase.toLowerCase() !== (textContent || "").toLowerCase()) {
    contextParts.push(sanitizePathSegment(origBase, 50));
  }
  if (contextParts.length === 0) {
    contextParts.push(mediaCategory.replace(/s$/, ""));
  }

  let directionPartyLabel;
  if (isGroup) {
    directionPartyLabel = `from ${sanitizePathSegment(senderName,45)} in ${sanitizePathSegment(chatMeta.display_name, 35)}`;
  } else if (fromMe) {
    directionPartyLabel = `to ${sanitizePathSegment(chatMeta.display_name, 40)}`;
  } else {
    directionPartyLabel = `from ${sanitizePathSegment(senderName,45)}`;
  }

  const finalFileName=mediaName(`${dateParts.dateStr} ${dateParts.timeCompact} ${directionPartyLabel} - ${contextParts.join(" - ")}`,chatMeta.chat_id,targetMsgId,ext);
  const mediaRelPath = path.posix.join(
    chatMeta.folder_rel_path,
    "Media",
    mediaCategory,
    dateParts.yearMonth,
    finalFileName
  );
  return { finalFileName, mediaRelPath, mimeType };
}

function cleanupLegacyDbArtifacts() {
  try {
    const recentCutoff = Math.floor(Date.now() / 1000) - 14 * 86400;

    // 1. Rescue previously unwrapped associatedChildMessage (HD Images/Videos)
    const childRows = db.prepare(`
      SELECT msg_id, chat_id, year_month, sender_name, from_me, timestamp, raw_message
      FROM messages
      WHERE msg_type = 'associatedChildMessage' AND raw_message IS NOT NULL
    `).all();

    for (const r of childRows) {
      try {
        const rawObj = JSON.parse(r.raw_message, BufferJSON.reviver);
        const { content } = unwrapArchiveContent(rawObj);
        const cType = getContentType(content);
        const mediaObj = content?.[cType];
        const mediaCat = getMediaCategoryForType(cType, mediaObj);
        const chatMeta = stmtGetChat.get(r.chat_id);
        if (!cType || !mediaCat || !chatMeta) continue;

        const textContent = extractReadableText(content, cType, mediaObj);
        const dp = getISTDateParts(r.timestamp);
        const { finalFileName, mediaRelPath, mimeType } = buildMediaFileNameAndRelPath({
          chatMeta,
          isGroup: Boolean(chatMeta.is_group),
          fromMe: Boolean(r.from_me),
          senderName: r.sender_name || chatMeta.display_name,
          mediaCategory: mediaCat,
          contentType: cType,
          mediaObj,
          textContent,
          targetMsgId: r.msg_id,
          dateParts: dp
        });

        const hasDownloadableMedia = Boolean(mediaObj?.mediaKey || mediaObj?.url || mediaObj?.directPath);
        const status = (hasDownloadableMedia && r.timestamp > recentCutoff) ? "failed" : "expired";
        db.prepare(`
          UPDATE messages
          SET msg_type = ?, media_category = ?, media_status = ?, text_content = ?,
              media_rel_path = ?, file_name = ?, mime_type = ?, raw_message = ?
          WHERE chat_id = ? AND msg_id = ?
        `).run(
          cType,
          mediaCat,
          status,
          textContent,
          mediaRelPath,
          finalFileName,
          mimeType,
          JSON.stringify(content, BufferJSON.replacer),
          r.chat_id,
          r.msg_id
        );
        stmtDeleteFts.run(r.msg_id, r.chat_id);
        stmtInsertFts.run(r.msg_id, r.chat_id, chatMeta.display_name, r.sender_name || "", textContent || "", finalFileName);
        dirtyTranscripts.add(`${r.chat_id}|||${r.year_month}`);
      } catch {}
    }

    // 2. Backfill readable text on historical template / interactive / button / list messages
    const templateRows = db.prepare(`
      SELECT msg_id, chat_id, year_month, sender_name, msg_type, raw_message
      FROM messages
      WHERE msg_type IN ('templateMessage', 'interactiveMessage', 'buttonsMessage', 'buttonsResponseMessage', 'listMessage', 'listResponseMessage')
        AND (text_content IS NULL OR text_content = '')
        AND raw_message IS NOT NULL
    `).all();

    for (const r of templateRows) {
      try {
        const rawObj = JSON.parse(r.raw_message, BufferJSON.reviver);
        const { content } = unwrapArchiveContent(rawObj);
        const cType = getContentType(content) || r.msg_type;
        const txt = extractReadableText(content || {}, cType, content?.[cType]);
        if (txt) {
          db.prepare(`UPDATE messages SET text_content = ? WHERE chat_id = ? AND msg_id = ?`).run(txt, r.chat_id, r.msg_id);
          db.prepare(`UPDATE messages_fts SET text_content = ? WHERE chat_id = ? AND msg_id = ?`).run(txt, r.chat_id, r.msg_id);
          dirtyTranscripts.add(`${r.chat_id}|||${r.year_month}`);
        }
      } catch {}
    }

    // 3. Delete pure empty container/protocol rows (albumMessage, placeholderMessage, etc.)
    const emptyGhostRows = db.prepare(`
      SELECT msg_id, chat_id, year_month
      FROM messages
      WHERE msg_type IN ('albumMessage', 'placeholderMessage', 'secretEncryptedMessage', 'groupStatusMentionMessage')
        AND (text_content IS NULL OR text_content = '')
        AND file_name IS NULL
    `).all();

    if (emptyGhostRows.length > 0) {
      const delMsg = db.prepare(`DELETE FROM messages WHERE chat_id = ? AND msg_id = ?`);
      for (const g of emptyGhostRows) {
        delMsg.run(g.chat_id, g.msg_id);
        stmtDeleteFts.run(g.msg_id, g.chat_id);
        dirtyTranscripts.add(`${g.chat_id}|||${g.year_month}`);
      }
    }

    // 4. Refresh stale placeholder chat previews
    const weirdPreviewChats = db.prepare(`
      SELECT chat_id FROM chats
      WHERE last_message_preview IN ('[albumMessage]', '[placeholderMessage]', '[associatedChildMessage]', '[templateMessage]', '[secretEncryptedMessage]')
    `).all();

    for (const wc of weirdPreviewChats) {
      const latest = db.prepare(`
        SELECT timestamp, text_content, media_category, msg_type
        FROM messages
        WHERE chat_id = ?
        ORDER BY timestamp DESC, rowid DESC
        LIMIT 1
      `).get(wc.chat_id);
      if (latest) {
        const preview = latest.text_content || (latest.media_category ? `[${latest.media_category}]` : `[${latest.msg_type}]`);
        db.prepare(`UPDATE chats SET last_message_ts = ?, last_message_preview = ? WHERE chat_id = ?`)
          .run(latest.timestamp, preview, wc.chat_id);
      }
    }
  } catch (err) {
    console.warn("[Legacy Cleanup Warning]:", err.message);
  }
}

// Retry any media downloads that failed due to transient network glitches
async function retryFailedMediaDownloads(sock) {
  if (!sock) return;
  if(stopping||mediaDownloadQueue.length>=50)return;
  db.prepare("UPDATE messages SET media_status='failed' WHERE media_status='pending' AND download_attempts>=8 AND retry_after<=?").run(Date.now());
  const pending = db.prepare(`
    SELECT msg_id, chat_id, sender_jid, from_me, media_rel_path, raw_message, timestamp
    FROM messages
    WHERE media_status IN ('pending','failed') AND raw_message IS NOT NULL
      AND media_rel_path IS NOT NULL AND download_attempts<8 AND retry_after<=?
      AND NOT (chat_id GLOB '*@g.us' AND timestamp>0 AND timestamp<?)
    ORDER BY retry_after, timestamp DESC LIMIT 50
  `).all(Date.now(),groupCutoff());

  let queuedCount = 0;
  for (const row of pending) {
    const queueKey = `${row.chat_id}|||${row.msg_id}`;
    if (inFlightMediaKeys.has(queueKey)) continue;
    try {
      const msgObj = JSON.parse(row.raw_message, BufferJSON.reviver);
      const key = {
        id: row.msg_id,
        remoteJid: row.chat_id,
        fromMe: Boolean(row.from_me)
      };
      if (isJidGroup(row.chat_id) && !row.from_me && row.sender_jid) {
        key.participant = row.sender_jid;
      }
      enqueueMediaDownload({
        sock,
        msg: { key, message: msgObj },
        chatId: row.chat_id,
        targetMsgId: row.msg_id,
        mediaRelPath: row.media_rel_path,
        epochSeconds: row.timestamp,
        isHistorySync: row.timestamp<Date.now()/1000-14*86400
      });
      queuedCount++;
    } catch {db.prepare("UPDATE messages SET download_attempts=8,media_status='failed' WHERE chat_id=? AND msg_id=?").run(row.chat_id,row.msg_id);}
  }
  if (queuedCount > 0) {
    console.log(`🔄 Retrying ${queuedCount} transiently failed media downloads...`);
  }
}

// --- TRANSCRIPT BUILDER & OPTIMIZED RCLONE SYNC ---
const dirtyTranscripts=workSet(db,'dirty');
const changedTranscriptFiles=workSet(db,'upload');
const obsoleteTranscripts=workSet(db,'retire');
const deferredMerges=workSet(db,'merge');
const storage=storageJobs({db,outbox:MEDIA_OUTBOX_DIR,transcripts:TRANSCRIPTS_DIR,remote:RCLONE_REMOTE,
  exec:execFileAsync,dirty:dirtyTranscripts,changed:changedTranscriptFiles,guard:guardMove,
  notify:chat=>broadcastSSE({type:'chat_updated',chat_id:chat})});
const healthGet=db.prepare('SELECT value FROM archive_health WHERE name=?');
function health(name,value){
  if(value===undefined)return JSON.parse(healthGet.get(name)?.value||'null');
  db.prepare('INSERT OR REPLACE INTO archive_health VALUES(?,?)').run(name,JSON.stringify(value));
}
async function verifyRemote(local,rel){
  const r=await execFileAsync('rclone',['lsjson',`${RCLONE_REMOTE}/${rel}`,'--stat','--hash','--hash-type','MD5']);
  const f=JSON.parse(r.stdout);
  if(!f.Size||f.Size!==fs.statSync(local).size||f.Hashes?.md5!==fileDigest(local,'md5'))throw Error('Backup checksum mismatch');
}
// One bounded set of pending bulk tasks shares the mutation lane with
// renames and erasures. Socket ingress, downloads and reads stay independent.
const scheduled=new Set();
function scheduleWorker(key,fn){
  if(stopping||scheduled.has(key))return;
  scheduled.add(key);
  return runReconcileTask(fn).finally(()=>scheduled.delete(key));
}
let mediaCopyRunning = false;
let mediaCopyPending = false;
let transcriptSyncRunning = false;

function flushDirtyTranscriptsToDisk(sock) {
  if (dirtyTranscripts.size === 0) return false;
  const items = Array.from(dirtyTranscripts);


  let wroteAny = false;
  for (const key of items) {
    try {
    const [chatId, yearMonth] = key.split("|||");
    const chatMeta = stmtGetChat.get(chatId);
    if (!chatMeta) { dirtyTranscripts.delete(key);continue; }
    const rows = stmtGetMonthMessages.all(chatId, yearMonth);
    if (!rows.length){dirtyTranscripts.delete(key);continue;}

    const transcriptFileName = `WhatsApp Chat - ${sanitizePathSegment(chatMeta.display_name, 50)}-${yearMonth}.md`;
    const relTranscriptDir = path.posix.join(chatMeta.folder_rel_path, "Transcripts");
    const fullDir = path.join(TRANSCRIPTS_DIR, ...relTranscriptDir.split("/"));
    fs.mkdirSync(fullDir, { recursive: true });

    let md = "";
    if (chatMeta.is_group) {
      md += `# 👥 WhatsApp Group Transcript: ${chatMeta.display_name}\n`;
    } else {
      const phoneSub = chatMeta.phone_number ? ` (${chatMeta.phone_number})` : "";
      md += `# 💬 WhatsApp Chat Transcript: ${chatMeta.display_name}${phoneSub}\n`;
    }
    const folderDisplay = `WhatsApp-Archive/${chatMeta.folder_rel_path}`;
    const folderRef = chatMeta.drive_folder_id
      ? `[${folderDisplay}](https://drive.google.com/drive/folders/${chatMeta.drive_folder_id})`
      : `\`${folderDisplay}\``;
    const phoneMeta = (!chatMeta.is_group && chatMeta.phone_number) ? ` | **Phone:** ${chatMeta.phone_number}` : "";
    md += `> **Period:** ${yearMonth} | **Messages:** ${rows.length}${phoneMeta} | **Drive Folder:** ${folderRef}\n\n`;

    let currentDay = null;
    for (const r of rows) {
      const dp = getISTDateParts(r.timestamp);
      if (dp.dateStr !== currentDay) {
        currentDay = dp.dateStr;
        md += `---\n### 📅 ${currentDay}\n---\n\n`;
      }
      if (r.reply_to_preview) {
        md += `> ↩️ *Replying to:* ${r.reply_to_preview}\n`;
      }

      const activeSender = r.from_me ? "Me" : resolveUserDisplay(sock, r.sender_jid, r.sender_name).name;
      // Full ISO date + time on every message ensures chunked RAG / Gemini retrieval never loses date context
      md += `**[${dp.dateStr} ${dp.timeReadable}] ${activeSender}:** ${r.text_content || ""}\n`;
      if(r.edited_at) md+='> *Edited*\n';
      if(r.revoked_at) md+=`> *${r.revoke_label || 'Deleted for everyone'} · archived copy*\n`;

      if (r.file_name) {
        const safeBracketName = r.file_name.replace(/[\[\]]/g, (ch) => (ch === "[" ? "(" : ")"));
        if (r.media_status === "expired") {
          md += `> ⚠️ *Attachment [${r.media_category || "File"}]:* \`${r.file_name}\` *(Expired on WhatsApp servers before backup)*\n`;
        } else if (r.media_status === "failed") {
          md += `> 🔄 *Attachment [${r.media_category || "File"}]:* \`${r.file_name}\` *(Download pending retry)*\n`;
        } else if (r.media_status === "pending") {
          md += `> ⏳ *Attachment [${r.media_category || "File"}]:* \`${r.file_name}\` *(Downloading...)*\n`;
        } else if (r.drive_file_id) {
          const driveUrl = `https://drive.google.com/file/d/${r.drive_file_id}/view`;
          md += `> 📎 *Attachment [${r.media_category || "File"}]:* [${safeBracketName}](${driveUrl}) *(File ID: \`${r.drive_file_id}\` | Path: \`${r.media_rel_path}\`)*\n`;
        } else if (r.media_rel_path) {
          md += `> 📎 *Attachment [${r.media_category || "File"}]:* \`${r.file_name}\` *(Path: \`${r.media_rel_path}\`)*\n`;
        }
      }
      md += `\n`;
    }

    const finalPath = path.join(fullDir, transcriptFileName);
    const relFilePath = path.posix.join(relTranscriptDir, transcriptFileName);
    // Content-diff guard: never rewrite or re-upload a transcript file whose content is byte-for-byte identical!
    if (fs.existsSync(finalPath)) {
      try {
        const existingMd = fs.readFileSync(finalPath, "utf8");
        if (existingMd === md) {dirtyTranscripts.delete(key);continue;}
      } catch {}
    }

    const tmpPath = path.join(MEDIA_TMP_DIR, `transcript_${crypto.randomUUID()}.md`);
    fs.writeFileSync(tmpPath, md, "utf8");
    // Queue *before* rename. An interrupted rename is retried from SQLite.
    changedTranscriptFiles.add(relFilePath);uploadVersion++;
    fs.renameSync(tmpPath, finalPath);
    dirtyTranscripts.delete(key);
    wroteAny = true;
    }catch(e){console.warn('[Transcript write pending]',e.code||'write');}
  }
  return wroteAny;
}

async function transferList(root,files,immutable=false,remote=RCLONE_REMOTE,flags=[]){
  if(!files.length)return;
  const list=path.join(MEDIA_TMP_DIR,`sync_${crypto.randomUUID()}.txt`);
  const opts=[root,remote,'--files-from-raw',list,'--checkers=2','--quiet',...flags];
  try{
    fs.writeFileSync(list,files.join('\n')+'\n',{flag:'wx'});
    await execFileAsync('rclone',['copy',...opts,'--transfers=2','--checksum',...(immutable?['--immutable']:[])]);
    await execFileAsync('rclone',['check',...opts,'--one-way']);
  }finally{fs.rmSync(list,{force:true});}
}

let uploadVersion=0;
async function triggerTranscriptCopy(sock){
  return scheduleWorker('transcripts',()=>copyTranscripts(sock));
}
async function copyTranscripts(sock){
  if(erasure.working())return;
  transcriptSyncRunning=true;
  try{
    flushDirtyTranscriptsToDisk(sock);
    if(changedTranscriptFiles.size||obsoleteTranscripts.size)await inventoryReady();
    const version=uploadVersion;
    const files=[...changedTranscriptFiles].filter(p=>currentTranscript(p)&&fs.existsSync(path.join(TRANSCRIPTS_DIR,p)));
    const verified=await transferTranscripts(files);
    if(uploadVersion===version)db.transaction(()=>{for(const p of verified)changedTranscriptFiles.delete(p);})();
    if(obsoleteTranscripts.size)await retireTranscripts();
    if(files.length)health('transcripts',{ok:verified.length===files.length,held:files.length-verified.length,at:Date.now()});
  }catch(e){health('transcripts',{ok:false,at:Date.now()});console.warn('[Transcript sync pending]',e.code||'verification');}
  finally{transcriptSyncRunning=false;}
}
const stmtTranscriptOwner=db.prepare('SELECT chat_id,display_name FROM chats WHERE folder_rel_path=?');
const stmtTranscriptExists=db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND year_month=? LIMIT 1');
function currentTranscript(p){
  const parts=p.split('/');
  if(parts.length!==4||parts[2]!=='Transcripts')return false;
  const c=stmtTranscriptOwner.get(parts.slice(0,2).join('/'));
  if(!c||storage.has(c.chat_id))return false;
  const prefix=`WhatsApp Chat - ${sanitizePathSegment(c.display_name,50)}-`;
  const suffix=parts[3].slice(prefix.length);
  return parts[3].startsWith(prefix)&&/^\d{4}-\d{2}\.md$/.test(suffix)&&
    !!stmtTranscriptExists.get(c.chat_id,suffix.slice(0,7));
}
function triggerMediaCopy(){
  mediaCopyPending=true;
  if(scheduled.has('media')||stopping)return;
  scheduleWorker('media',async()=>{
    mediaCopyPending=false;
    await copyOutbox(false);
  }).finally(()=>{if(mediaCopyPending&&!stopping)triggerMediaCopy();});
}
function cleanupAgedOutboxMedia(){return scheduleWorker('cleanup',()=>copyOutbox(true));}
async function copyOutbox(clean){
  mediaCopyRunning=true;
  try{
    await inventoryReady();
    const stored=db.prepare("SELECT chat_id FROM messages WHERE media_rel_path=? AND media_status='saved'");
    const batch=new Map();
    let unknown=0,held=0;
    for(const p of fs.readdirSync(MEDIA_OUTBOX_DIR,{recursive:true})){
      const f=fs.lstatSync(path.join(MEDIA_OUTBOX_DIR,p));
      if(f.isDirectory())continue;
      const row=stored.get(p);
      if(!validMedia(p)||!row||!f.isFile()||!f.size){unknown++;continue;}
      if(!driveView||driveView.unsafe(p)||storage.has(row.chat_id)){held++;continue;}
      batch.set(p,f);
    }
    if(batch.size){
      await transferList(MEDIA_OUTBOX_DIR,[...batch.keys()],true);
      await syncMissingDriveIds({targetedOnly:true});
      if(clean)for(const [p,before] of batch){
        const local=path.join(MEDIA_OUTBOX_DIR,p),now=fs.lstatSync(local),row=stored.get(p);
        if(now.ino===before.ino&&now.ctimeMs===before.ctimeMs&&Date.now()-now.mtimeMs>1800000&&row&&
          !spaceSource.holds(stmtGetChat.get(row.chat_id),null,p))
          fs.unlinkSync(local);
      }
    }
    health('outbox',{ok:!held,at:Date.now(),unknown,held});
  }catch(e){health('outbox',{ok:false,at:Date.now()});console.warn('[Outbox retained]',e.code||'verification');}
  finally{mediaCopyRunning=false;}
}

// Atomic SQLite + Auth Session Online Backup to Google Drive with 7-day snapshot retention
let dbBackupRunning = false;
let lastDbBackupAt = health('lastFull')||0;
const DB_BACKUP_RECONNECT_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const DAILY_SNAPSHOT_RETENTION_DAYS = 7;

async function backupSqliteDatabaseToDrive(isScheduledOrInitial = true) {
  if (dbBackupRunning) return false;
  if (!isScheduledOrInitial && Date.now() - lastDbBackupAt < DB_BACKUP_RECONNECT_COOLDOWN_MS) {
    return false;
  }
  dbBackupRunning = true;
  const backup={at:Date.now(),database:'pending',session:'pending'};
  health('backup',backup);
  try {
    const todayStr = getISTDateParts(Math.floor(Date.now() / 1000)).dateStr;
    const backupFile = path.join(DB_BACKUP_DIR, "archive.sqlite");
    const datedBackupFile = path.join(DB_BACKUP_DIR, `archive-${todayStr}.sqlite`);
    const authTarFile = path.join(DB_BACKUP_DIR, "auth_info.tar.gz");

    // A snapshot must not export detached text awaiting secure index removal.
    // Remote file verification can continue independently of the backup.
    const deadline=Date.now()+15*60000;
    for(;;){
      while(erasure.recordsPending()&&!stopping&&Date.now()<deadline)
        await new Promise(r=>setTimeout(r,400));
      if(stopping||Date.now()>=deadline)throw Error('Local cleanup pending');
      await db.backup(backupFile);
      const snapshot=new Database(backupFile,{readonly:true,fileMustExist:true});
      try{
        if(snapshot.prepare("SELECT 1 FROM inbox_deletions WHERE json_extract(job,'$.stage')='records' LIMIT 1").get())
          continue; // a deletion landed while SQLite was copying pages
        if(snapshot.pragma('integrity_check',{simple:true})!=='ok')throw Error('Snapshot integrity');
        validateSpaces(snapshot);
        validateChatPrivacy(snapshot);
        validateUnifiedIndex(snapshot);
        break;
      }finally{snapshot.close();}
    }
    fs.copyFileSync(backupFile, datedBackupFile);

    await execFileAsync("rclone", ["copyto", backupFile, `${RCLONE_REMOTE}/_System_Backup/archive.sqlite`, "--quiet"]);
    await execFileAsync("rclone", ["copyto", datedBackupFile, `${RCLONE_REMOTE}/_System_Backup/archive-${todayStr}.sqlite`, "--quiet"]);
    await verifyRemote(backupFile,'_System_Backup/archive.sqlite');
    await verifyRemote(datedBackupFile,`_System_Backup/archive-${todayStr}.sqlite`);
    backup.database='verified';health('backup',backup);
    fs.unlinkSync(datedBackupFile);

    // Compress and upload live WhatsApp Signal auth_info (~230 KB single archive) for zero-QR VM recovery
    if (!fs.existsSync(path.join(AUTH_DIR,"creds.json")))throw Error("Missing session");
    {
      try {
        await execFileAsync("tar", ["-czf", authTarFile, "-C", DATA_DIR, "auth_info"]);
        const {stdout}=await execFileAsync("tar",["-xOzf",authTarFile,"auth_info/creds.json"]);
        const paired=JSON.parse(stdout,BufferJSON.reviver);
        if(!paired.me?.id||!Number.isInteger(paired.registrationId)||
           ![paired.noiseKey,paired.signedIdentityKey,paired.signedPreKey?.keyPair]
             .every(pair=>pair?.private?.length===32&&pair?.public?.length===32))
          throw Error('Session archive incomplete');
        await execFileAsync("rclone", ["copyto", authTarFile, `${RCLONE_REMOTE}/_System_Backup/auth_info.tar.gz`, "--quiet"]);
        await verifyRemote(authTarFile,'_System_Backup/auth_info.tar.gz');
        backup.session='verified';
      } finally {
        try { if (fs.existsSync(authTarFile)) fs.unlinkSync(authTarFile); } catch {}
      }
    }

    // Prune daily SQLite snapshots older than DAILY_SNAPSHOT_RETENTION_DAYS on Google Drive
    try {
      const remoteFiles = await execFileAsync("rclone", ["lsf", "--files-only", `${RCLONE_REMOTE}/_System_Backup`])
        .then(r => r.stdout.split("\n").map(s => s.trim()).filter(Boolean));
      const datedSnapshots = remoteFiles
        .filter(f => /^archive-\d{4}-\d{2}-\d{2}\.sqlite$/.test(f))
        .sort()
        .reverse();

      if (datedSnapshots.length > DAILY_SNAPSHOT_RETENTION_DAYS) {
        for (const staleFile of datedSnapshots.slice(DAILY_SNAPSHOT_RETENTION_DAYS)) {
          await execFileAsync("rclone", ["deletefile", `${RCLONE_REMOTE}/_System_Backup/${staleFile}`, "--quiet"]);
          console.log(`🧹 Pruned old DB snapshot: _System_Backup/${staleFile}`);
        }
      }
    } catch {backup.retention='pending';}

    lastDbBackupAt = Date.now();health("lastFull",lastDbBackupAt);
    console.log("✅ Database & auth session backed up to Google Drive (latest + rolling 7d snapshot).");
    return true;
  } catch (err) {
    if(backup.database==='pending'){backup.database='failed';backup.session='skipped';}
    else if(backup.session==='pending')backup.session='failed';
    console.error("[Backup incomplete]",err.code||'verification');
    return false;
  } finally {
    dbBackupRunning = false;health('backup',backup);
  }
}

// --- NON-BLOCKING BACKGROUND MEDIA DOWNLOAD QUEUE (Concurrency = 2) ---
const mediaDownloadQueue = [];
const activeMedia=new Set();
const inFlightMediaKeys = new Set();
let activeDownloads = 0;
const MAX_CONCURRENT_DOWNLOADS = 2;

function enqueueMediaDownload(job) {
  const queueKey = `${job.chatId}|||${job.targetMsgId}`;
  if (stopping||inFlightMediaKeys.has(queueKey)||mediaDownloadQueue.length>=100) return;
  inFlightMediaKeys.add(queueKey);
  mediaDownloadQueue.push({ ...job, queueKey });
  processMediaQueue();
}

async function processMediaQueue() {
  while (!stopping && activeDownloads < MAX_CONCURRENT_DOWNLOADS && mediaDownloadQueue.length > 0) {
    const job = mediaDownloadQueue.shift();
    activeDownloads++;
    (async () => {
      const tmpDownloadFile = path.join(MEDIA_TMP_DIR, `${crypto.randomUUID()}.part`);
      job.cancel=new AbortController();activeMedia.add(job);
      const timer=setTimeout(()=>job.cancel.abort(),300000);
      const original=job.chatId;
      const resolveChat=()=>stmtGetChat.get(original)?original:canon(original);
      try {
        job.chatId=resolveChat();
        const claim=db.prepare(`UPDATE messages SET download_attempts=download_attempts+1,retry_after=?
          WHERE chat_id=? AND msg_id=? AND media_status IN ('failed','pending') AND download_attempts<8
          RETURNING media_rel_path,download_attempts`).get(Date.now()+330000,job.chatId,job.targetMsgId);
        if(!claim)return;
        if(!validMedia(claim.media_rel_path))throw Error('Invalid media path');
        const unwrapped=unwrapArchiveContent(job.msg.message).content;
        const obj=unwrapped?.[getContentType(unwrapped)];
        const expected=obj?.fileSha256;
        const hash=expected&&(typeof expected==='string'?expected:Buffer.from(expected).toString('base64'));
        const length=Number(obj?.fileLength||0);
        const valid=f=>fs.statSync(f).size>0&&(!length||fs.statSync(f).size===length)&&(!hash||fileDigest(f,'sha256','base64')===hash);
        const existing=path.join(MEDIA_OUTBOX_DIR,claim.media_rel_path);
        if(hash&&fs.existsSync(existing)&&valid(existing)){
          db.prepare("UPDATE messages SET media_status='saved',retry_after=0 WHERE chat_id=? AND msg_id=?").run(job.chatId,job.targetMsgId);
          triggerMediaCopy();broadcastSSE({type:'new_message',chat_id:job.chatId,msg_id:job.targetMsgId});return;
        }
        const ageSeconds = Math.floor(Date.now() / 1000) - job.epochSeconds;
        const options = (!job.isHistorySync || ageSeconds < 14 * 86400)
          ? { logger, reuploadRequest: job.sock.updateMediaMessage }
          : { logger };

        const request=downloadMediaMessage(job.msg,"stream",{options:{signal:job.cancel.signal}},options);
        const stream=await Promise.race([
          request.then(s=>{if(job.cancel.signal.aborted)s.destroy();return s;}),
          new Promise((_,reject)=>job.cancel.signal.addEventListener('abort',()=>reject(Error('Download timeout')),{once:true}))
        ]);
        if(job.cancel.signal.aborted){stream.destroy();return;}
        const digest=crypto.createHash('sha256');
        let received=0;
        await pipeline(stream,async function*(source){
          for await(const chunk of source){
            received+=chunk.length;
            if(length&&received>length)throw Error('Attachment length mismatch');
            digest.update(chunk);yield chunk;
          }
        },fs.createWriteStream(tmpDownloadFile,{flags:'wx'}),{signal:job.cancel.signal});

        // Re-read current media_rel_path from SQLite in case the chat folder/filename was renamed while downloading
        if(!received||length&&length!==received||hash&&digest.digest('base64')!==hash)throw Error('Attachment integrity failed');
        job.chatId=resolveChat();const currentRow = stmtGetExistingMsg.get(job.chatId, job.targetMsgId);
        if(!currentRow?.media_rel_path||erasure.replay(job.chatId,job.targetMsgId)){fs.unlinkSync(tmpDownloadFile);return;}
        const effectiveRelPath = currentRow.media_rel_path;
        const localOutboxFile = path.join(MEDIA_OUTBOX_DIR, ...effectiveRelPath.split("/"));
        fs.mkdirSync(path.dirname(localOutboxFile), { recursive: true });
        if(currentRow.media_status==='saved'){fs.unlinkSync(tmpDownloadFile);return;}
        publish(tmpDownloadFile,localOutboxFile);

        db.prepare("UPDATE messages SET media_status = 'saved',retry_after=0 WHERE chat_id = ? AND msg_id = ?")
          .run(job.chatId, job.targetMsgId);
        if(!job.isHistorySync && currentRow.media_category==='Photos' && hash && received<=4*1024*1024){
          prepareArrivalPhoto(job.chatId,job.targetMsgId,localOutboxFile,hash);
        }
        if (currentRow?.year_month) {
          dirtyTranscripts.add(`${job.chatId}|||${currentRow.year_month}`);
        }
        triggerMediaCopy();
        if (!job.isHistorySync) {
          broadcastSSE({ type: "new_message", chat_id: job.chatId, msg_id: job.targetMsgId });
        }
      } catch (err) {
        try { if (fs.existsSync(tmpDownloadFile)) fs.unlinkSync(tmpDownloadFile); } catch {}

        const statusCode = err?.output?.statusCode || err?.statusCode || 0;
        const errMsg = (err?.message || "").toLowerCase();
        const isExpired = statusCode === 404 || statusCode === 410 || errMsg.includes("404") || errMsg.includes("410") || errMsg.includes("not-found") || errMsg.includes("expired") || errMsg.includes("empty media key") || errMsg.includes("not a media message");

        job.chatId=resolveChat();
        const nextStatus = isExpired ? "expired" : "failed";
        const currentRow = stmtGetExistingMsg.get(job.chatId, job.targetMsgId);
        if(!currentRow||currentRow.media_status==='saved')return;
        db.prepare("UPDATE messages SET media_status=?,retry_after=?+min(3600000,30000*(1<<download_attempts)) WHERE chat_id=? AND msg_id=?")
          .run(nextStatus,Date.now(),job.chatId,job.targetMsgId);
        if (currentRow?.year_month) {
          dirtyTranscripts.add(`${job.chatId}|||${currentRow.year_month}`);
        }
        if (!isExpired && !job.isHistorySync) {
          console.warn('[Media download deferred]',err.code||'transfer');
        }
        if (!job.isHistorySync) {
          broadcastSSE({ type: "new_message", chat_id: job.chatId, msg_id: job.targetMsgId });
        }
      } finally {
        clearTimeout(timer);activeMedia.delete(job);
        inFlightMediaKeys.delete(job.queueKey);
        activeDownloads--;
        processMediaQueue();
      }
    })().catch(e=>console.error('[Download queue]',e.code));
  }
}

// --- SERVER-SENT EVENTS (SSE) & CONNECTION STATUS ---
let waConnectionStatus = { state: "connecting", qr: null, qrDataUrl: null };
const sseClients = new Set();
let activeSocket = null;
let reconnectTimer = null;

// --- WhatsApp Web client version resolution (fixes code-405 "client too old" rejections) ---
let cachedWaVersion = null;
let cachedWaVersionAt = 0;
let forceRevalidateWaVersion = false;
const WA_VERSION_CACHE_TTL_MS = 5 * 60 * 60 * 1000; // 5h

async function resolveWaVersion() {
  const now = Date.now();
  if (!forceRevalidateWaVersion && cachedWaVersion && (now - cachedWaVersionAt) < WA_VERSION_CACHE_TTL_MS) {
    return cachedWaVersion;
  }
  forceRevalidateWaVersion = false;
  try {
    const wa = await fetchLatestWaWebVersion({signal:AbortSignal.timeout(8000)});
    if (wa?.isLatest && wa.version) {
      cachedWaVersion = wa.version;
      cachedWaVersionAt = now;
      console.log(`[WA version] using live WA Web version ${wa.version.join(".")}`);
      return cachedWaVersion;
    }
  } catch (e) {
    console.warn("[WA version] fetchLatestWaWebVersion failed:", e?.message || e);
  }
  try {
    const b = await fetchLatestBaileysVersion();
    if (b?.isLatest && b.version) {
      cachedWaVersion = b.version;
      cachedWaVersionAt = now;
      console.log(`[WA version] using Baileys-published version ${b.version.join(".")}`);
      return cachedWaVersion;
    }
  } catch (e) {
    console.warn("[WA version] fetchLatestBaileysVersion failed:", e?.message || e);
  }
  if (cachedWaVersion) {
    console.warn("[WA version] live fetches stale/failed, reusing last known version", cachedWaVersion.join("."));
    return cachedWaVersion;
  }
  console.warn("[WA version] no version resolved yet; letting Baileys use its bundled default");
  return null;
}

// Only the latest incident is retained. No polling or network probes.
let consecutiveFailures=0, consecutive405=0, retrySince=0, lastDisconnectInfo=null;
function cancelReconnect(){
  clearTimeout(reconnectTimer);
  reconnectTimer=null;
}
function socketRecovered(){
  cancelReconnect();
  if(retrySince){
    lastDisconnectInfo.recoveredAt=Date.now();
    console.log(`[Reconnect] recovered after ${lastDisconnectInfo.recoveredAt-retrySince}ms, attempts=${consecutiveFailures}`);
  }
  retrySince=consecutiveFailures=consecutive405=0;
}
function reconnectAfter(error){
  if(stopping)return;
  const info=disconnectInfo(error);
  if(reconnectTimer&&info.code!==401)return;
  cancelReconnect();
  const now=Date.now();
  if(!retrySince)retrySince=now;
  consecutive405=info.code===405?consecutive405+1:0;
  if(consecutive405)forceRevalidateWaVersion=true;
  const delay=retryDelay(info,++consecutiveFailures,now-retrySince,consecutive405);
  const shouldReconnect=delay!==null;
  lastDisconnectInfo={...info,since:retrySince,at:now,attempt:consecutiveFailures,delayMs:delay};
  live.reset();
  waConnectionStatus={state:shouldReconnect?'reconnecting':'logged_out',qr:null,qrDataUrl:null};
  broadcastSSE({type:'status',status:waConnectionStatus});
  console.warn(`Connection closed (code: ${info.code}). Reconnecting: ${shouldReconnect} reason=${info.reason} attempt=${consecutiveFailures} delayMs=${delay}`);
  if(shouldReconnect)reconnectTimer=setTimeout(connectOnce,delay);
  else console.error('LOGGED OUT: WhatsApp session revoked. Automatic retries stopped.');
}
function connectOnce(){
  reconnectTimer=null;
  if(stopping)return;
  startWhatsAppSocket().catch(error=>{
    // A failure before socket creation has no connection.update event.
    if(!activeSocket)reconnectAfter(error);
    else console.error('[WhatsApp] socket initialization failed after creation',disconnectInfo(error).reason);
  });
}
function socketKeys(store){
  // Baileys' default key cache creates an interval with no public shutdown
  // hook on the wrapped store. Own the timer; never clear the paired store.
  const cache=new NodeCache({stdTTL:DEFAULT_CACHE_TTLS.SIGNAL_STORE,useClones:false,deleteOnExpire:true});
  return {keys:makeCacheableSignalKeyStore(store,logger,cache),close:()=>cache.close()};
}
const canon=jid=>{if(typeof jid!=='string'||!jid)return null;const id=jidNormalizedUser(jid);if(!id.endsWith('@lid'))return id;const pn=stmtGetContact.get(id,'',id)?.pn_jid;return pn&&!mismatchedOwnPair(activeSocket,id,pn)?pn:id;};
const botDirectory=new Set();const botPeer=id=>botAddress(id)||botDirectory.has(id)||botDirectory.has(canon(id));
const botEvents={directoryPeers:0,rich:0,materializedEdits:0,encryptedUnavailable:0,unattributedMsmsg:0};
function countBot(reason){const n=++botEvents[reason];if(n===1||n%100===0)console.info(`[Bot archive] ${reason}: ${n}`);}
const connected=()=>waConnectionStatus.state==='open'?activeSocket:null;
const botHead=db.prepare('SELECT msg_id,from_me,timestamp FROM messages WHERE chat_id=? ORDER BY timestamp DESC,rowid DESC LIMIT 1');
const recovery=botRecovery({socket:connected,peer:id=>botAddress(id)||botDirectory.has(jidNormalizedUser(id)),chat:id=>stmtGetChat.get(id),head:id=>botHead.get(id),hasReply:(id,mid)=>{const r=stmtGetExistingMsg.get(id,mid);return r && (r.msg_type!=='placeholderMessage'||r.edited_at);}});
const photos=profileCache({dir:DATA_DIR,socket:connected,chat:id=>stmtGetChat.get(id)});
const changes=messageChanges({db,canonical:canon,notify:broadcastSSE,dirty:(c,m)=>dirtyTranscripts.add(`${c}|||${m}`),sock:connected,
  forgotten:(c,id)=>erasure.replay(c,id),
  originalKey:r=>r.wa_key?{...JSON.parse(r.wa_key),id:r.msg_id,fromMe:true}:{remoteJid:r.chat_id,id:r.msg_id,fromMe:true},
  readText:editText});
const noteChanged=(chat,id)=>inbox.touch(chat,id);
const routeNote=noteRouter(db,noteChanged);
function noteEvent(sock,msg,chat,fresh,association,batch) {
  const key=msg.key, account=normalizePnJid(sock?.user?.id);
  const realSelf=jid=>!!jid && jid!=='me' && isSelfJid(sock,jid);
  if (!account || key?.fromMe!==true || chat.is_group || chat.chat_id!==account ||
      !realSelf(key.remoteJid) || [key.remoteJidAlt,key.participant,msg.message?.deviceSentMessage?.destinationJid]
        .some(jid=>jid && !realSelf(jid))) return null;
  if (!fresh) return {fresh:false};
  if (batch) return {fresh,album:albumKey(chat,'composer',batch)};
  const parent=association?.parentMessageKey;
  if ([1,'MEDIA_ALBUM'].includes(association?.associationType) &&
      typeof parent?.id==='string' && parent.id && parent.id.length<=180 &&
      (!parent.remoteJid || realSelf(parent.remoteJid)) && (!parent.participant || realSelf(parent.participant)) &&
      !(Object.hasOwn(parent,'fromMe') && !parent.fromMe))
    return {fresh,album:albumKey(chat,'whatsapp',parent.id)};
  return {fresh};
}
const archiveInsert=db.transaction((r,name,key,historySnapshot=false,arrival=false,notes=null)=>{
  const c=stmtGetChat.get(r.chat_id);if(!c||erasure.replay(r.chat_id,r.msg_id))return;
  const existed=stmtCheckArchive.get(r.chat_id,r.msg_id);
  stmtInsertMessage.run(r);
  if(r.from_me)db.prepare("UPDATE send_operations SET phase='archived' WHERE mid=?").run(identityTag(r.msg_id));
  if(existed && r.msg_type!=='placeholderMessage')db.prepare(`UPDATE messages SET msg_type=@msg_type,media_status=@media_status,media_category=@media_category,mime_type=@mime_type,raw_message=@raw_message,reply_to_id=@reply_to_id,reply_to_preview=@reply_to_preview WHERE chat_id=@chat_id AND msg_id=@msg_id AND msg_type='placeholderMessage' AND edited_at IS NULL AND revoked_at IS NULL`).run(r);
  if(!existed&&r.from_me)db.prepare('UPDATE chats SET archived_at=0,lifecycle_at=? WHERE chat_id=? AND archived_at>0 AND (? > archived_at OR (?=archived_at AND ?=0))').run(Date.now(),r.chat_id,r.timestamp,r.timestamp,+historySnapshot);
  db.prepare('UPDATE messages SET wa_key=coalesce(wa_key,?) WHERE chat_id=? AND msg_id=?').run(JSON.stringify(key),r.chat_id,r.msg_id);
  if(existed)stmtDeleteFts.run(r.msg_id,r.chat_id);stmtInsertFts.run(r.msg_id,r.chat_id,name,r.sender_name,r.text_content||'',r.file_name||'');
  const mutated=changes.flush(r.chat_id,r.msg_id);
  inbox.touch(r.chat_id,r.msg_id);
  if (notes && !existed && routeNote(c,r,notes.fresh && !historySnapshot && !mutated,notes.album))
    queueMicrotask(()=>emitSSE({type:'spaces_changed'}));
  if(arrival&&!historySnapshot&&!existed&&!mutated&&r.from_me===0&&c.is_group===0&&!c.archived_at)return c.incarnation;
});
const stmtCheckArchive=db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND msg_id=?');
const live = createLiveChat({db,
  forgotten:(c,id)=>erasure.replay(c,id),
  unreadChanged:chat=>inbox.touch(chat),
  receiptChanged:(chat,id)=>inbox.receipt(chat,id),
  socket:()=>waConnectionStatus.state==='open' ? activeSocket : null,
  canonical: canon,
  wireJid: id=>id.endsWith('@s.whatsapp.net') ? stmtGetContact.get(id,id,id)?.lid_jid || id : id,
  self:jid=>isSelfJid(activeSocket,jid), label:jid=>resolveUserDisplay(activeSocket,jid).name
});

const inbox=createInbox(db,emitSSE,()=>sseClients.size>0);
const photoPairs=photoPairLookup(db);
const links=noteLinks(db,chat=>!!chat && normalizePnJid(activeSocket?.user?.id)===chat,photoPairs,noteChanged);
const privateChats=chatPrivacy(db,emitSSE);
installUnifiedIndex(db);
const spaceFiles=spaceStorage({db,dir:DATA_DIR,tmp:MEDIA_TMP_DIR,outbox:MEDIA_OUTBOX_DIR,remote:RCLONE_REMOTE,
  exec:execFileAsync,alternatives:storage.alternatives,serial:runReconcileTask,stopping:()=>stopping,notify:emitSSE});
const spaceSource=spaceSources(db,spaceFiles,raw=>{
  const {content}=unwrapArchiveContent(JSON.parse(raw || '{}',BufferJSON.reviver));
  const obj=content?.[getContentType(content)] || {};
  const hash=obj.fileSha256;
  return {size:Number(obj.fileLength)||null,sha256:hash ? (typeof hash==='string'?hash:Buffer.from(hash).toString('base64')) : null};
},photoPairs);
const openSpaceFile=spaceReader(spaceFiles,spaceSource);
spaceFiles.start(spaceSource);
let outboundRequests=0;const activeExports=new Map();
const erasure=createErasure({db,spaceHold:spaceSource.holds,dir:DATA_DIR,roots:[TRANSCRIPTS_DIR,MEDIA_OUTBOX_DIR],remote:RCLONE_REMOTE,exec:execFileAsync,serial:runReconcileTask,
  inventory:async()=>{
    const entries=await refreshInventory();
    return {view:driveView,parents:entries.filter(x=>/^(Chats|Groups)\/?$/.test(x.Path))};
  },stopping:()=>stopping,
  assertOwner:p=>guardMove(p,p,'folder'),
  busy:()=>mediaCopyRunning||transcriptSyncRunning||sweepRunning,
  segment:sanitizePathSegment,onRelease:()=>{if(mediaCopyPending&&!mediaCopyRunning)triggerMediaCopy();if(dirtyTranscripts.size||changedTranscriptFiles.size)scheduleQuickTranscriptFlush();},
  send:e=>emitSSE({...e,stats:inbox.stats()}),index:()=>generateAndUploadChatIndex(true,true),forget:(id,j)=>{inbox.forget(id);live.forget(id);photos.invalidate(id);chatIndexDirty=true;
    forgetPhotoBytes(id);
    recovery.cancel(id);
    for(const m of activeMedia)if(m.chatId===id||canon(m.chatId)===id)m.cancel.abort();
    for(const [r,ids] of activeExports)if(ids.has(id))r.destroy();
    for(const k of dirtyTranscripts)if(k.startsWith(id+'|||'))dirtyTranscripts.delete(k);for(const f of j.folders)pruneStaleChangedTranscriptPaths(f.path);
    for(let i=mediaDownloadQueue.length-1;i>=0;i--)if(mediaDownloadQueue[i].chatId===id){inFlightMediaKeys.delete(mediaDownloadQueue[i].queueKey);mediaDownloadQueue.splice(i,1);}for(const [key,f] of forwardJobs)if(f.signature.includes(JSON.stringify(id)))forwardJobs.delete(key);
  }});
function broadcastSSE(eventData) {
  const {type,chat_id:id,msg_id:msg}=eventData;
  if(['new_message','chat_updated','archive_change','unread_changed'].includes(type)){inbox.touch(id,msg,type==='chat_updated',!!eventData.senders,type==='archive_change');return;}
  if(type==='history_sync')return;
  emitSSE(eventData);
}
function emitSSE(eventData) {
  const payload = `data: ${JSON.stringify(eventData)}\n\n`;
  for (const res of sseClients) {
    try { if(res.writableLength>256*1024)res.destroy();else res.write(payload); } catch {}
  }
}

const groupExpiry=groupRetention({db,spaceHold:spaceSource.holds,transcripts:TRANSCRIPTS_DIR,outbox:MEDIA_OUTBOX_DIR,tmp:MEDIA_TMP_DIR,
  remote:RCLONE_REMOTE,exec:execFileAsync,inventory:async()=>{await refreshInventory();return driveView;},
  notify:id=>{forgetPhotoBytes(id);inbox.touch(id,null,true,true);chatIndexDirty=true;},
  flush:async()=>{await copyTranscripts(activeSocket);await generateAndUploadChatIndex(false,true);}
});
function checkGroupExpiry(){
  const cut=groupCutoff(),last=health('groupRetention');
  if(last?.ok&&last.cut===cut&&!groupExpiry.pending())return;
  scheduleWorker('group-retention',async()=>{
    const backup=health('backup');
    if(stopping||dbBackupRunning||backup?.database!=='verified'||backup.session!=='verified'||
      !lastDbBackupAt||Date.now()-lastDbBackupAt>24*3600000||erasure.recordsPending()||forwardBusy)return;
    try{
      const result=await groupExpiry.run(cut);
      health('groupRetention',{cut,at:Date.now(),ok:!result.held,...result});
      console.log('[Group retention]',result.messages,'messages removed;',result.held,'held');
    }catch(e){
      health('groupRetention',{cut,at:Date.now(),ok:false});
      console.warn('[Group retention deferred]',e.code||'verification');
    }
  });
}

// ROOT-LEVEL TIMERS (Created once, never duplicated across reconnects)
setInterval(() => triggerTranscriptCopy(activeSocket), 60 * 1000);
setInterval(cleanupAgedOutboxMedia, 10 * 60 * 1000);
setInterval(() => backupSqliteDatabaseToDrive(true), 6 * 60 * 60 * 1000);
setInterval(() => generateAndUploadChatIndex(false), 24 * 60 * 60 * 1000);
setInterval(sweepAllTranscriptsToDrive, 12 * 60 * 60 * 1000);
setInterval(() => retryFailedMediaDownloads(connected()).catch(e=>console.warn('[Retry]',e.code)), 60 * 1000);
setInterval(()=>{if(deferredMerges.size||db.prepare('SELECT 1 FROM storage_jobs WHERE due<=? UNION ALL SELECT 1 FROM participant_work LIMIT 1').get(Date.now()))scheduleWorker('recovery',recoverStorage);},60000);

// --- EXTRACT READABLE TEXT & REPLY METADATA ---
function extractReadableText(content, contentType, mediaObj) {
  if (!content) return "";
  const baseText =
    content.conversation ||
    content.extendedTextMessage?.text ||
    mediaObj?.caption ||
    content.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    "";
  if (baseText) return baseText;
  if(contentType==='richResponseMessage')return richText(mediaObj)||'[AI response without readable text]';

  if (contentType === "templateMessage") {
    const t = content.templateMessage;
    return (
      t?.interactiveMessageTemplate?.body?.text ||
      t?.hydratedTemplate?.hydratedContentText ||
      t?.hydratedFourRowTemplate?.hydratedContentText ||
      ""
    ).trim();
  }
  if (contentType === "interactiveMessage") {
    return (mediaObj?.body?.text || mediaObj?.header?.title || "").trim();
  }
  if (contentType === "buttonsMessage") {
    return (mediaObj?.contentText || mediaObj?.text || "").trim();
  }
  if (contentType === "buttonsResponseMessage" || contentType === "templateButtonReplyMessage") {
    return (mediaObj?.selectedDisplayText || "").trim();
  }
  if (contentType === "listMessage") {
    return [mediaObj?.title, mediaObj?.description].filter(Boolean).join(" — ").trim();
  }
  if (contentType === "listResponseMessage") {
    return [mediaObj?.title, mediaObj?.description].filter(Boolean).join(" — ").trim();
  }
  if (contentType === "locationMessage" || contentType === "liveLocationMessage") {
    const lat = mediaObj?.degreesLatitude;
    const lng = mediaObj?.degreesLongitude;
    const label = [mediaObj?.name, mediaObj?.address].filter(Boolean).join(" - ");
    return `[Location${label ? `: ${label}` : ""} https://maps.google.com/?q=${lat},${lng}]`;
  }
  if (contentType === "contactMessage") {
    const contacts = extractContactsFromRawMessage({ contactMessage: mediaObj });
    return formatContactsText(contacts, mediaObj?.displayName || "Card");
  }
  if (contentType === "contactsArrayMessage") {
    const contacts = extractContactsFromRawMessage({ contactsArrayMessage: mediaObj });
    const fallback = (mediaObj?.contacts || []).map(c => c.displayName).filter(Boolean).join(", ") || "Multiple";
    return contacts.length > 0 ? formatContactsText(contacts, fallback) : `[Contacts: ${fallback}]`;
  }
  if (contentType?.startsWith("pollCreationMessage")) {
    const opts = (mediaObj?.options || []).map(o => o.optionName).filter(Boolean).join(" | ");
    return `[Poll: ${mediaObj?.name || ""} — Options: ${opts}]`;
  }
  return "";
}

function extractReplyMetadata(content, contentType, mediaObj,chatId) {
  const ctx = mediaObj?.contextInfo || content?.extendedTextMessage?.contextInfo;
  const stanzaId = ctx?.stanzaId || null;
  if (!stanzaId) return { replyToId: null, replyToPreview: null };

  const existing = stmtGetMsgSummaryById.get(chatId,stanzaId);
  if (existing) {
    const snippet = existing.file_name
      ? `[File: ${existing.document_name || existing.file_name}] ${existing.text_content || ""}`
      : (existing.text_content || "[Media]");
    return {
      replyToId: stanzaId,
      replyToPreview: `${existing.sender_name}: ${snippet.slice(0, 90)}`
    };
  }

  if (ctx?.quotedMessage) {
    const { content: qNorm } = unwrapArchiveContent(ctx.quotedMessage);
    const qType = getContentType(qNorm);
    const qObj = qNorm?.[qType];
    const qText = extractReadableText(qNorm || {}, qType, qObj) || qObj?.fileName || `[${qType || "Message"}]`;
    return {
      replyToId: stanzaId,
      replyToPreview: qText.slice(0, 90)
    };
  }

  return { replyToId: stanzaId, replyToPreview: "[Quoted Message]" };
}

// --- CORE MESSAGE PROCESSOR ---
async function archiveMutation(sock,msg,key,kind,stamp,body,history){
  const peer=key.remoteJid;if(!peer||!key.id)return;
  const dest=isJidGroup(peer)?peer:await resolveCanonicalUserJid(sock,peer,peerAlternate(key,j=>isSelfJid(sock,j)));
  const at=Number(stamp)||Date.now(),sec=Math.floor(at>1e11?at/1000:at);
  if(expiredGroupMessage(dest,sec))return;
  if(erasure.replay(dest,key.id,sec,history))return;
  if(kind==='edit' && key.fromMe===false && !isSelfJid(sock,dest) && /@(?:bot|lid|s\.whatsapp\.net)$/.test(dest) && (botPeer(dest)||botPeer(peer)||aiEvidence(body)) && editText(body)?.trim() && !stmtCheckArchive.get(dest,key.id)){
    if(erasure.replay(dest,key.id,sec,true))return;
    await processIncomingMessage(sock,{...msg,key,message:unwrap(body),messageTimestamp:sec},history);
    if(stmtCheckArchive.get(dest,key.id))countBot('materializedEdits');
  }
  changes.event(key,kind,stamp,body,dest);
}
async function processIncomingMessage(sock, msg, isHistorySync = false, localCommit=false, historySnapshot=isHistorySync,arrival=false,noteArrival=localCommit,batch) {
  if(msg?.key?.remoteJid){
    if(expiredGroupMessage(msg.key.remoteJid,msg.messageTimestamp))return;
    const dest=msg.message?.deviceSentMessage?.destinationJid;if(msg.key.fromMe && isSelfJid(sock,msg.key.remoteJid) && typeof dest==='string' && /@(?:bot|lid|s\.whatsapp\.net)$/.test(dest) && !isSelfJid(sock,dest))msg={...msg,key:{...msg.key,remoteJid:dest,remoteJidAlt:undefined}};
    if(botPeer(msg.key.remoteJid)||botPeer(msg.key.participant))return;
    if(erasure.replay(canon(msg.key.remoteJid),msg.key.id,Number(msg.messageTimestamp)||0,isHistorySync))return;
    const n=unwrap(msg.message),p=n?.protocolMessage;
    // A companion can get the original prompt nested in a self-addressed fanout.
    // Only our own authenticated self envelope may supply a different chat key.
    if(p?.type===proto.Message.ProtocolMessage.Type.AI_QUERY_FANOUT){const f=p.aiQueryFanout,k=f?.messageKey,b=unwrap(f?.message);
      if(msg.key.fromMe===true && isSelfJid(sock,msg.key.remoteJid) && typeof k?.remoteJid==='string' && /@(?:bot|lid|s\.whatsapp\.net)$/.test(k.remoteJid) && !isSelfJid(sock,k.remoteJid) && k.id && !(Object.hasOwn(k,'fromMe')&&k.fromMe===false) && b && !b.protocolMessage && !b.editedMessage){
        return processIncomingMessage(sock,{key:{remoteJid:k.remoteJid,fromMe:true,id:k.id},message:b,messageTimestamp:Number(f.timestamp)||msg.messageTimestamp},isHistorySync,false,historySnapshot);
      }return;
    }
    if(n?.secretEncryptedMessage && msg.key.fromMe===false && botPeer(msg.key.remoteJid)){countBot('encryptedUnavailable');return;}
    if(msg.messageStubType===WAMessageStubType.REVOKE)return archiveMutation(sock,msg,msg.key,'revoke',msg.messageTimestamp,null,isHistorySync);
    if(p?.key?.id && (p.type===proto.Message.ProtocolMessage.Type.REVOKE || p.editedMessage)){
      return archiveMutation(sock,msg,{...msg.key,id:p.key.id},p.editedMessage?'edit':'revoke',p.timestampMs||msg.messageTimestamp,p.editedMessage,isHistorySync);
    }
    if(msg.message?.editedMessage?.message)return archiveMutation(sock,msg,msg.key,'edit',msg.messageTimestamp,msg.message.editedMessage.message,isHistorySync);
    if(!msg.message && msg.messageStubType===WAMessageStubType.CIPHERTEXT && msg.key.fromMe===false && botPeer(msg.key.remoteJid)){countBot('encryptedUnavailable');msg={...msg,message:{placeholderMessage:{}},archiveUnavailable:true};}
  }
  if (!msg?.message || !msg.key?.remoteJid) return;
  const rawJid = msg.key.remoteJid;
  if (isJidStatusBroadcast(rawJid) || isJidBroadcast(rawJid) || isJidNewsletter(rawJid)) return;

  const { content, editedTargetId } = unwrapArchiveContent(msg.message);
  if (!content) return;

  let contentType = getContentType(content);
  if (!contentType || IGNORED_MESSAGE_TYPES.has(contentType)) {
    return;
  }

  let mediaObj = content[contentType];
  if (contentType === "documentWithCaptionMessage" && mediaObj?.message?.documentMessage) {
    contentType = "documentMessage";
    mediaObj = mediaObj.message.documentMessage;
  }

  const mediaCategory = getMediaCategoryForType(contentType, mediaObj);
  const hasDownloadableMedia = Boolean(mediaCategory && (mediaObj?.mediaKey || mediaObj?.url || mediaObj?.directPath));
  const placeholder=contentType==='placeholderMessage';
  if(placeholder && (msg.key.fromMe!==false||!/@(?:bot|lid|s\.whatsapp\.net)$/.test(rawJid)))return;
  const textContent = placeholder?(msg.archiveUnavailable?'[Encrypted bot message unavailable on this linked device]':'[Message unavailable on this linked device]'):extractReadableText(content, contentType, mediaObj);

  // Ignore empty unknown protocol/payment/placeholder wrappers or keyless media stubs without text
  if (!hasDownloadableMedia && !textContent) {
    return;
  }

  const targetMsgId = editedTargetId || msg.key.id;
  if (!targetMsgId) return;
  if (!localCommit && msg.key.fromMe && outboundClaims.has(targetMsgId)) {
    const slot = outboundClaims.get(targetMsgId);
    slot.echo = msg;
    live.capture(msg, slot.chat || canon(rawJid), isHistorySync);
    return;
  }

  const isGroup = isJidGroup(rawJid);
  const fromMe = Boolean(msg.key.fromMe);
  const altRemoteJid = peerAlternate(msg.key,j=>isSelfJid(sock,j));
  const altParticipantJid = msg.key.participantAlt || msg.key.participantPn || msg.key.participantLid || null;
  if(fromMe&&!isHistorySync&&!historySnapshot&&!altRemoteJid&&rawJid.endsWith('@s.whatsapp.net'))await prepareOutboundPeer(sock,jidNormalizedUser(rawJid));

  let senderJid;
  let senderName;
  if (fromMe) {
    senderJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : "me";
    senderName = sanitizePathSegment(sock.user?.name || "Me", 40);
  } else if (isGroup) {
    senderJid = await resolveCanonicalUserJid(sock, msg.key.participant, altParticipantJid);
    if (msg.pushName) {
      saveContactInfo({ jid: senderJid, lid: msg.key.participant, pushName: msg.pushName });
    }
    senderName = resolveUserDisplay(sock, senderJid, msg.pushName).name;
  } else {
    senderJid = await resolveCanonicalUserJid(sock, rawJid, altRemoteJid);
    if (msg.pushName) {
      saveContactInfo({ jid: senderJid, lid: rawJid, pushName: msg.pushName });
    }
    senderName = resolveUserDisplay(sock, senderJid, msg.pushName).name;
  }

  const dateParts = getISTDateParts(msg.messageTimestamp);
  if(placeholder && stmtCheckArchive.get(senderJid,targetMsgId))return;
  const previewText = textContent || (mediaCategory ? `[${mediaCategory}]` : `[${contentType}]`);

  const snapshot = await ensureChatMetadata(
    sock,
    rawJid,
    altRemoteJid,
    !isGroup && !fromMe ? msg.pushName : null,
    dateParts.epochSeconds,
    previewText,targetMsgId,isHistorySync
  );
  const chatMeta=currentArchiveChat(snapshot,stmtGetChat);
  if(!chatMeta||erasure.replay(chatMeta.chat_id,targetMsgId,dateParts.epochSeconds,isHistorySync))return;

  const existingMsg = stmtGetExistingMsg.get(chatMeta.chat_id, targetMsgId);
  if (!editedTargetId&&!msg.archiveUnavailable) live.capture(msg,chatMeta.chat_id,isHistorySync,!!chatMeta.archived_at);
  if(contentType==='richResponseMessage')countBot('rich');

  // Handle message edits safely without clobbering media_status, file_name, or decryption keys in raw_message
  if (editedTargetId && existingMsg) {
    if (textContent && textContent !== existingMsg.text_content) {
      db.prepare(`UPDATE messages SET text_content = ? WHERE chat_id = ? AND msg_id = ?`)
        .run(textContent, chatMeta.chat_id, targetMsgId);
      stmtDeleteFts.run(targetMsgId, chatMeta.chat_id);
      stmtInsertFts.run(
        targetMsgId,
        chatMeta.chat_id,
        chatMeta.display_name,
        existingMsg.sender_name || senderName,
        textContent,
        existingMsg.file_name || ""
      );
      dirtyTranscripts.add(`${chatMeta.chat_id}|||${existingMsg.year_month}`);
      if (!isHistorySync) {
        broadcastSSE({ type: "new_message", chat_id: chatMeta.chat_id, msg_id: targetMsgId });
      }
    }
    return;
  }

  // Deduplicate replayed messages (e.g. reconnect / history sync overlap) so we NEVER clobber media_status or rewrite transcripts!
  const upgrading=existingMsg?.msg_type==='placeholderMessage' && !placeholder && !existingMsg.edited_at&&!existingMsg.revoked_at;
  if (existingMsg&&!upgrading) {
    if(!fromMe&&contentType==='richResponseMessage'&&!isHistorySync&&textContent!==existingMsg.text_content&&!existingMsg.revoked_at)changes.event(msg.key,'edit',msg.messageTimestamp,content,chatMeta.chat_id);
    if (!existingMsg.text_content && textContent) {
      db.prepare(`UPDATE messages SET text_content = ? WHERE chat_id = ? AND msg_id = ?`)
        .run(textContent, chatMeta.chat_id, targetMsgId);
      stmtDeleteFts.run(targetMsgId, chatMeta.chat_id);
      stmtInsertFts.run(
        targetMsgId,
        chatMeta.chat_id,
        chatMeta.display_name,
        existingMsg.sender_name || senderName,
        textContent,
        existingMsg.file_name || ""
      );
      dirtyTranscripts.add(`${chatMeta.chat_id}|||${existingMsg.year_month}`);
    }
    return;
  }

  const yearMonth = dateParts.yearMonth;
  const { replyToId, replyToPreview } = extractReplyMetadata(content, contentType, mediaObj,chatMeta.chat_id);

  let mediaRelPath = null;
  let finalFileName = null;
  let mimeType = mediaObj?.mimetype || null;
  let mediaStatus = mediaCategory ? (hasDownloadableMedia ? "pending" : "expired") : null;

  if (mediaCategory && hasDownloadableMedia) {
    const built = buildMediaFileNameAndRelPath({
      chatMeta,
      isGroup,
      fromMe,
      senderName,
      mediaCategory,
      contentType,
      mediaObj,
      textContent,
      targetMsgId,
      dateParts
    });
    finalFileName = built.finalFileName;
    mediaRelPath = built.mediaRelPath;
    mimeType = built.mimeType;
  }

  const archivedContent=mediaCategory ? withMediaAssociation(content,msg.message) : content;
  const association=mediaCategory && archivedContent.messageContextInfo?.messageAssociation;
  const alertInstance=archiveInsert({
    msg_id: targetMsgId,
    chat_id: chatMeta.chat_id,
    year_month: yearMonth,
    sender_jid: senderJid,
    sender_name: senderName,
    from_me: fromMe ? 1 : 0,
    timestamp: dateParts.epochSeconds,
    msg_type: contentType,
    media_category: mediaCategory,
    media_status: mediaStatus,
    text_content: textContent,
    reply_to_id: replyToId,
    reply_to_preview: replyToPreview,
    media_rel_path: mediaRelPath,
    file_name: finalFileName,
    mime_type: mimeType,
    raw_message: JSON.stringify(archivedContent, BufferJSON.replacer)
  },chatMeta.display_name,msg.key,historySnapshot,arrival&&!isHistorySync&&!editedTargetId&&!placeholder&&!msg.archiveUnavailable,
    noteEvent(sock,msg,chatMeta,noteArrival && !editedTargetId && !msg.archiveUnavailable &&
      !mediaObj?.contextInfo?.isForwarded && !(mediaObj?.contextInfo?.forwardingScore>0) &&
      (contentType==='conversation' || contentType==='extendedTextMessage' ||
        (mediaCategory && !isQualityChild(mediaObj,association) && (mediaObj?.caption || hasDownloadableMedia))),association,batch));
  if(alertInstance)inbox.arrival(chatMeta.chat_id,alertInstance,targetMsgId,notificationPreview(textContent,mediaCategory));
  if(fromMe&&!historySnapshot&&Date.now()/1000-dateParts.epochSeconds<180 && recovery.valid(chatMeta.chat_id)){
    const ctx=mediaObj?.contextInfo;const same=!ctx?.remoteJid||jidNormalizedUser(ctx.remoteJid)===chatMeta.chat_id;
    const quote=same && ctx?.quotedMessage && ctx.stanzaId && !erasure.replay(chatMeta.chat_id,ctx.stanzaId)?{id:ctx.stanzaId,byBot:!!ctx.participant&&canon(ctx.participant)===chatMeta.chat_id}:null;
    recovery.outgoing(chatMeta.chat_id,chatMeta.incarnation,targetMsgId,dateParts.epochSeconds,quote);
  }

  if (mediaCategory && hasDownloadableMedia) {
    enqueueMediaDownload({
      sock,
      msg: { key: msg.key, message: content },
      chatId: chatMeta.chat_id,
      targetMsgId,
      mediaRelPath,
      epochSeconds: dateParts.epochSeconds,
      isHistorySync
    });
  }

  dirtyTranscripts.add(`${chatMeta.chat_id}|||${yearMonth}`);

  if (!isHistorySync) {
    broadcastSSE({
      type: "new_message",
      chat_id: chatMeta.chat_id,
      msg_id: targetMsgId
    });
  }
}

// --- CONTACT & CHAT INGESTION ---
async function ingestContactsList(sock, list) {
  if (!Array.isArray(list) || list.length === 0) return;

  const chatsToReconcile = new Set();
  const lidMerges = [];
  const groupSenderRenames = [];

  for (const c of list) {
    if (!c) continue;
    const jid = c.id?.endsWith('@bot')?c.id:c.phoneNumber || (c.id?.endsWith("@s.whatsapp.net") ? c.id : null);
    const lid = c.lid || (c.id?.endsWith("@lid") ? c.id : null);
    const prev=jid||lid; const prior=prev?stmtGetContact.get(prev,prev,prev):null;
    const isUsernameFallback = Boolean(c.username && c.name === c.username);
    const savedName = (!isUsernameFallback ? c.name : null) || (prior?.saved_name ? null : c.verifiedName) || null;
    const pushName = c.notify || (isUsernameFallback ? c.username : null) || null;
    const { contact, changed } = saveContactInfo({ jid, lid, savedName, pushName });
    if (!contact) continue;
    if(c.imgUrl==='changed'||c.imgUrl==='removed')photos.invalidate(contact.pn_jid||contact.lid_jid,c.imgUrl==='removed');
    if(c.name && !isUsernameFallback && prior?.saved_name && contact.saved_name!==prior.saved_name)db.prepare('DELETE FROM archive_names WHERE jid IN (?,?)').run(contact.pn_jid,contact.lid_jid);

    // Only do follow-up work if this contact event actually introduced new info or an unmerged @lid chat/sender exists!
    const hasUnmergedLidChat = Boolean(
      contact.pn_jid &&
      contact.lid_jid &&
      (stmtGetChat.get(contact.lid_jid) || stmtHasLidSender.get(contact.lid_jid))
    );
    if (!changed && !hasUnmergedLidChat) continue;

    if (contact.pn_jid && contact.lid_jid && hasUnmergedLidChat) {
      lidMerges.push([contact.lid_jid, contact.pn_jid]);
    }

    const effectiveName = archivedName.get(contact.pn_jid||contact.lid_jid)?.name || contact.saved_name || contact.push_name || contact.phone_number;
    if (effectiveName) {
      const canonicalSender = contact.pn_jid || contact.lid_jid;
      if (canonicalSender && !isSelfJid(sock, canonicalSender)) {
        if (contact.pn_jid && contact.lid_jid) {
          db.prepare(`UPDATE messages SET sender_jid = ? WHERE sender_jid = ?`).run(contact.pn_jid, contact.lid_jid);
        }
        const rowsUpdated = updateSenderNamesAndTranscripts(canonicalSender, effectiveName);
        if (rowsUpdated > 0) {
          groupSenderRenames.push([canonicalSender, effectiveName]);
        }
      }
    }

    const targetChatId = contact.pn_jid || contact.lid_jid || contact.id;
    if (targetChatId && stmtGetChat.get(targetChatId)) {
      chatsToReconcile.add(targetChatId);
    }
  }

  if (lidMerges.length > 0 || chatsToReconcile.size > 0 || groupSenderRenames.length > 0) {
    await runReconcileTask(async () => {
      for (const [lidJid, pnJid] of lidMerges) {
        await mergeLidChatIntoPnChatInternal(sock, lidJid, pnJid);
      }
      for (const [senderJid, effName] of groupSenderRenames) {
        await renameGroupSenderMediaFiles(senderJid, effName);
      }
      for (const chatId of chatsToReconcile) {
        await applyChatUpgradeInternal(sock, chatId);
      }
    });
  }
}

async function ingestChatsList(sock, list) {
  if (!Array.isArray(list) || list.length === 0) return;
  const contactItems = [];

  for (const ch of list) {
    if (!ch?.id) continue;
    if (isJidGroup(ch.id)) {
      if (ch.name) {
        stmtUpsertGroup.run(ch.id, ch.name, null);
        if (stmtGetChat.get(ch.id)) {
          await runReconcileTask(() => applyChatUpgradeInternal(sock, ch.id, ch.name));
        }
      }
    } else {
      // Treat Chat.name as fallback pushName (notify), never saved_name, so deleting a phone contact never overwrites saved_name
      contactItems.push({
        id: ch.id,
        phoneNumber: ch.pnJid || (ch.id.endsWith("@s.whatsapp.net") ? ch.id : null),
        lid: ch.lidJid || (ch.id.endsWith("@lid") ? ch.id : null),
        notify: ch.name || null
      });
    }
  }

  if (contactItems.length > 0) {
    await ingestContactsList(sock, contactItems);
  }
}

// --- BAILEYS SOCKET LIFECYCLE ---
warmupLidMappingsFromAuthDir();
deduplicateContactsTable();
cleanupLegacyDbArtifacts();

async function startWhatsAppSocket() {
  if (activeSocket) {
    try {
      activeSocket.ev.removeAllListeners();
      if(activeSocket.ws&&!activeSocket.ws.isClosed)activeSocket.ws.close().catch(()=>{});
    } catch {}
    activeSocket = null;
  }

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const waVersion = await resolveWaVersion();
  if(stopping)return;

  const keyStore=socketKeys(state.keys);
  const options = {
    logger,
    auth: {
      creds: state.creds,
      keys: keyStore.keys
    },
    ...(waVersion ? { version: waVersion } : {}),
    browser: Browsers.ubuntu("Desktop"),
    markOnlineOnConnect: false,
    syncFullHistory: true,
    generateHighQualityLinkPreview: false,
    shouldIgnoreJid: (jid) =>
      !jid || isJidBroadcast(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid),
    cachedGroupMetadata: async (jid) => {
      const row = stmtGetGroup.get(jid);
      return row?.raw_json ? JSON.parse(row.raw_json) : undefined;
    },
    getMessage: async (key) => {
      if (!key?.id) return undefined;
      const row = stmtGetRawMsgById.get(canon(key.remoteJid),key.id);
      return row?.raw_message ? JSON.parse(row.raw_message, BufferJSON.reviver) : undefined;
    }
  };

  let sock,ended=false;
  try{sock=makeWASocket(options);}
  catch(error){keyStore.close();throw error;}
  activeSocket = sock;
  sock.registerSocketEndHandler(keyStore.close);
  const ingress=liveArrivals(j=>isSelfJid(sock,j));
  const notes=noteArrivals(j=>j!=='me' && isSelfJid(sock,j));
  sock.ws?.on('CB:message',node=>{
    if (sock!==activeSocket) return;
    if (sseClients.size) ingress.frame(node);
    notes.frame(node);
  });
  sock.ev.on?.('connection.update',u=>{if(u.connection==='close'||u.receivedPendingNotifications===false)ingress.ready(false);else if(u.receivedPendingNotifications===true)ingress.ready(true);});
  sock.ws?.on('frame',node=>{if(sock===activeSocket)recovery.frame(node);});
  // rc14 returns before emitting messages.upsert for msmsg and bot_unavailable_fanout.
  // Observe only routing metadata. Baileys owns every transport ack and decryption.
  sock.ws?.on('CB:message',node=>{if(sock!==activeSocket||!Array.isArray(node?.content))return;
    const {from,id,t,notify:pushName}=node.attrs||{},enc=node.content.find(c=>c.tag==='enc')?.attrs?.type;
    const fanout=node.content.some(c=>c.tag==='unavailable'&&c.attrs?.type==='bot_unavailable_fanout');
    if(!fanout && enc!=='msmsg' && !(enc&&from?.endsWith('@bot')))return;
    if(!from||!id||isSelfJid(sock,from)||!/@(?:bot|lid|s\.whatsapp\.net)$/.test(from)||!(botPeer(from)||fanout)){if(enc==='msmsg')countBot('unattributedMsmsg');return;}
    countBot('encryptedUnavailable');processIncomingMessage(sock,{key:{remoteJid:from,fromMe:false,id},messageTimestamp:Number(t),pushName,archiveUnavailable:true,message:{placeholderMessage:{}}},true).catch(()=>console.warn('[Bot archive] unavailable marker could not be stored'));
  });

  sock.ev.process(async (events) => {
    if (sock !== activeSocket) return;
    // Apply the phone's read boundary before ingesting new notifications from this event batch.
    for(const c of [...(events['chats.upsert']||[]),...(events['chats.update']||[])])if(c?.id && c.unreadCount===0 && !c.conditional)live.phoneRead(canon(c.id));
    if (events['presence.update']) await live.presence(events['presence.update']);
    for (const {key,update} of events['messages.update'] || []) {
      if (update?.status != null) {
        const ts = normalizeReceiptTimestamp(update.messageTimestamp) || (update.status >= 3 ? Math.floor(Date.now() / 1000) : null);
        const times = update.status === 5 ? { played_at: ts } : update.status === 4 ? { read_at: ts } : update.status === 3 ? { delivered_at: ts } : null;
        live.record(key, update.status, undefined, times);
      }
      const body=update?.message,n=body&&unwrap(body);
      if(body||update?.messageStubType)recovery.decoded('update',{...update,key});
      if(update?.messageStubType===WAMessageStubType.REVOKE || body && (body.editedMessage || n?.protocolMessage || n?.placeholderMessage || aiEvidence(body) || botPeer(key.remoteJid) || stmtGetExistingMsg.get(canon(key.remoteJid),key.id)?.msg_type==='placeholderMessage'))await processIncomingMessage(sock,{...update,key});
    }
    for (const {key,receipt} of events['message-receipt.update'] || []) live.participant(key,receipt);

    if (events["creds.update"]) {
      await saveCreds();
    }

    if (events["connection.update"] && sock===activeSocket && !ended && !stopping) {
      const { connection, lastDisconnect, qr } = events["connection.update"];
      if (qr) {
        console.log("\nScan this QR Code in WhatsApp -> Linked Devices:\n");

        let qrDataUrl=null;
        try {qrDataUrl=await QRCode.toDataURL(qr, { margin: 1, width: 256 });}catch{}
        if(!ended&&sock===activeSocket&&waConnectionStatus.state!=='open'&&!stopping){
          waConnectionStatus = { state: "qr", qr, qrDataUrl };
          broadcastSSE({ type: "status", status: waConnectionStatus });
        }
      }
      if (connection === "open" && !ended && sock===activeSocket && !stopping) {
        privateChats.account(normalizePnJid(sock.user?.id));
        socketRecovered();
        botDirectory.clear();botEvents.directoryPeers=0;sock.getBotListV2?.().then(list=>{if(sock!==activeSocket)return;for(const b of (list||[]).slice(0,256))if(typeof b.jid==='string')botDirectory.add(jidNormalizedUser(b.jid));botEvents.directoryPeers=botDirectory.size;}).catch(()=>{});
        waConnectionStatus = { state: "open", qr: null, qrDataUrl: null };
        broadcastSSE({ type: "status", status: waConnectionStatus });
        console.log("✅ WhatsApp Connected & Archiving to Google Drive!");
        retryFailedMediaDownloads(sock).catch(e=>console.warn('[Startup recovery]',e.code));
        triggerMediaCopy();
        retryArchiveRenames();
        backupSqliteDatabaseToDrive(false).catch(e => console.error("Backup error:", e.message));
        reconcileAllChatsAndFolders(sock).catch(e => console.error("Reconciliation error:", e.message));
      }
      if (connection === "close" && !ended && sock===activeSocket) {
        ended=true;
        reconnectAfter(lastDisconnect?.error);
      }
    }

    if (events["lid-mapping.update"]) {
      const updates = Array.isArray(events["lid-mapping.update"])
        ? events["lid-mapping.update"]
        : [events["lid-mapping.update"]];
      for (const u of updates) {
        if (u?.lid && u?.pn) {
          saveContactInfo({ jid: u.pn, lid: u.lid });
          await mergeLidChatIntoPnChat(sock, u.lid, u.pn);
        }
      }
    }

    if (events["contacts.upsert"]) await ingestContactsList(sock, events["contacts.upsert"]);
    if (events["contacts.update"]) await ingestContactsList(sock, events["contacts.update"]);
    if (events["chats.upsert"]) await ingestChatsList(sock, events["chats.upsert"]);
    if (events["chats.update"]) await ingestChatsList(sock, events["chats.update"]);

    if (events["groups.upsert"]) {
      for (const g of events["groups.upsert"]) {
        if (!g?.id) continue;
        stmtUpsertGroup.run(g.id, g.subject || null, JSON.stringify(g));
        if (g.subject && stmtGetChat.get(g.id)) {
          await runReconcileTask(() => applyChatUpgradeInternal(sock, g.id, g.subject));
        }
      }
    }
    if (events["groups.update"]) {
      for (const g of events["groups.update"]) {
        if (g?.id && g.subject) {
          stmtUpsertGroup.run(g.id, g.subject, null);
          if (stmtGetChat.get(g.id)) {
            await runReconcileTask(() => applyChatUpgradeInternal(sock, g.id, g.subject));
          }
        }
      }
    }

    const hist=events['messaging-history.set'],requested=hist&&recovery.history(hist);
    const inScope=id=>!requested || (canon(id)===requested.id && stmtGetChat.get(requested.id)?.incarnation===requested.instance);
    if (hist) {
      const chats=requested?hist.chats?.filter(c=>inScope(c.id)):hist.chats;
      const contacts=requested?hist.contacts?.filter(c=>inScope(c.id)):hist.contacts,messages=hist.messages;
      if (contacts) await ingestContactsList(sock, contacts);
      if (chats) await ingestChatsList(sock, chats);
      if (messages?.length) {
        console.log(`Syncing ${messages.length} historical messages...`);
        for (const m of messages) {
          if(!inScope(m.key?.remoteJid))continue;
          recovery.decoded('history',m);
          await processIncomingMessage(sock, m, true);
        }
        triggerTranscriptCopy(sock);
        broadcastSSE({ type: "history_sync" });
      }
    }

    if (events["messages.upsert"]) {
      const isAppend = events["messages.upsert"].type !== "notify";
      for (const m of events["messages.upsert"].messages || []) {
        const restored=recovery.returned(events['messages.upsert'].requestId,m);
        if(restored!==undefined){if(restored)await processIncomingMessage(sock,restored,true);continue;}
        if(m.messageStubType===WAMessageStubType.CIPHERTEXT && m.messageStubParameters?.some(x=>typeof x==='string'&&/no matching sessions|no session record|bad mac/i.test(x)))recovery.failedEcho(m.key);
        recovery.decoded('upsert',m);
        await processIncomingMessage(sock, m, isAppend,false,false,ingress.take(events['messages.upsert'],m),
          notes.take(events['messages.upsert'],m));
      }
      if (isAppend && events["messages.upsert"].messages?.length) {
        broadcastSSE({ type: "history_sync" });
      }
    }
    for(const [event,cs] of [['history',hist?.chats],['chat',events['chats.upsert']],['chat',events['chats.update']]])for(const c of cs||[]){if(!recovery.valid(c.id)||event==='history'&&!inScope(c.id))continue;
      for(const item of c.messages||[]){const m=containedBotMessage(c.id,item,recovery.valid);if(!m)continue;const old=stmtGetExistingMsg.get(canon(c.id),m.key.id);if(old&&(old.msg_type!=='placeholderMessage'||old.edited_at||old.revoked_at))continue;recovery.decoded(event,m);await processIncomingMessage(sock,m,true);}}
  });
}

// --- EXPRESS API & MEDIA PROXY ---
const app = express();
const operations=new AsyncLocalStorage();
app.disable('x-powered-by');
let tailIPs=[],checkedAt=0;
app.use((req,res,next)=>{
  if(Date.now()-checkedAt>10000){
    tailIPs=(networkInterfaces().tailscale0||[]).map(x=>x.address);
    checkedAt=Date.now();
  }
  const address=req.socket.localAddress?.replace(/^::ffff:/,'');
  if(!['127.0.0.1','::1',...tailIPs].includes(address))return res.sendStatus(403);
  res.set({'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
    'X-Frame-Options':'DENY','Cross-Origin-Resource-Policy':'same-origin'});
  if(!req.path.toLowerCase().startsWith('/api/'))return next();
  res.set('Cache-Control','private, no-store');
  if(stopping)return res.sendStatus(503);
  if(req.get('Sec-Fetch-Site')==='cross-site')return res.sendStatus(403);
  const origin=req.get('origin');
  if(origin&&origin!==`http://${req.get('host')}`&&origin!==`https://${req.get('host')}`)return res.sendStatus(403);
  if(req.method==='POST'&&!req.is('application/json')&&!req.get('X-Archive-Action')&&
     !(req.path==='/api/send-media'&&req.get('X-File-Mime'))&&!origin)return res.sendStatus(403);
  if(req.get('X-Archive-Action')==='spaces' && !['/api/spaces','/api/spaces/upload'].includes(req.path))return res.sendStatus(403);
  if(req.get('X-Archive-Action')==='chat-note' && req.path!=='/api/chat-note')return res.sendStatus(403);
  const key=req.get('X-Archive-Operation');
  if(key&&!/^[a-f0-9]{32}$/.test(key))return res.sendStatus(400);
  operations.run({key},next);
});
app.use('/api/chat-note',express.json({limit:'128kb'}));
app.use(express.json({ limit: "32kb" }));
// JSON parser errors can contain excerpts of private text. Keep them out of logs and responses.
app.use('/api/spaces',(err,req,res,next)=>{
  res.status(err.status === 413 ? 413 : 400).json({error:'Invalid space request'});
});
app.use('/api/chat-note',(err,req,res,next)=>{
  res.status(err.status === 413 ? 413 : 400).json({error:'Invalid or oversized note'});
});
app.use(express.static(path.join(__dirname, "public")));
live.install(app);
photos.install(app);
function sending(){return stopping||forwardBusy||outboundClaims.size||outboundRequests;}
changes.install(app,{
  busy:sending,
  expand(chat,ids,confirmed=[]) {
    const pairs=[];
    const targets=ids.flatMap(id=>{
      const photo=photoPairs.lookup(chat,id);
      if (!photo) return videoIds(chat,id);
      const pair=[photo.base.msg_id,photo.hd.msg_id];
      pairs.push(pair);
      return pair;
    });
    // A new HD upload, or a second possible match, may have arrived while
    // the confirmation was open. Never extend a deletion to an unseen photo.
    if (JSON.stringify(confirmed)!==JSON.stringify(pairs))
      throw Error('Photo versions changed. Reopen the chat and confirm the selection again.');
    return [...new Set(targets)];
  },
  remove(chat_id,incarnation,ids){
    const result=erasure.removeMessages(chat_id,incarnation,ids);
    const removed=new Set(ids);
    for(const id of ids){
      dropPhoto(photoKey(chat_id,id));
      inbox.touch(chat_id,id,true,false,true);
    }
    const selected=job=>removed.has(job.targetMsgId)&&canon(job.chatId)===chat_id;
    for(const job of activeMedia)if(selected(job))job.cancel.abort();
    for(let i=mediaDownloadQueue.length-1;i>=0;i--)if(selected(mediaDownloadQueue[i])){
      inFlightMediaKeys.delete(mediaDownloadQueue[i].queueKey);
      mediaDownloadQueue.splice(i,1);
    }
    for(const [stream,chats] of activeExports)if(chats.has(chat_id))stream.destroy();
    chatIndexDirty=true;
    scheduleQuickTranscriptFlush();
    const event={type:'messages_deleted',chat_id,incarnation,ids,...result};
    emitSSE(event);
    return event;
  }
});
inbox.install(app);
privateChats.install(app);
const spaceDetail=installSpaces(app,db,emitSSE,spaceSource,spaceFiles,openSpaceFile,MEDIA_TMP_DIR,links);
app.use(['/api/send-media','/api/send-text','/api/chats/start-number','/api/message-action'],(req,res,next)=>{outboundRequests++;res.once('close',()=>outboundRequests--);next();});

app.get("/api/status", (req, res) => {
  try {
    const counts = inbox.stats();
    let dbSizeBytes = 0;
    try { dbSizeBytes = fs.statSync(DB_PATH).size; } catch {}
    res.json({
      ...waConnectionStatus,
      lastDisconnect:lastDisconnectInfo,
      pendingMediaDownloads: mediaDownloadQueue.length + activeDownloads,
      dbBackupRunning,
      backup:health('backup'),outbox:health('outbox'),transcripts:health('transcripts'),sweep:health('sweep'),inventory:health('inventory'),conflicts:health('conflicts'),
      storagePending:db.prepare('SELECT count(*) n FROM storage_jobs').get().n,
      transcriptPending:dirtyTranscripts.size+changedTranscriptFiles.size,
      downloadsStopped:db.prepare("SELECT count(*) n FROM messages WHERE media_status IN ('pending','failed') AND download_attempts>=8").get().n,
      uncertainSends:db.prepare("SELECT count(*) n FROM send_operations WHERE phase<>'archived'").get().n,
      cleanupPending:erasure.pending(),
      spaceStorage:db.prepare("SELECT stage,count(*) AS pending,sum(attempts>0) AS retrying FROM space_assets WHERE stage!='ready' GROUP BY stage").all(),
      groupRetention:{...health('groupRetention'),monthsKept:2,pendingFiles:groupExpiry.pending()},
      presence: live.diagnostics(),
      botArchive:{...botEvents,recovery:recovery.status()},
      lastDbBackupAt,
      uptimeSec: Math.floor(process.uptime()),
      ...memoryStatus(),
      dbSizeMB: Math.round((dbSizeBytes / (1024 * 1024)) * 10) / 10,
      stats: counts
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bot-history',async(req,res)=>{if(!req.is('application/json')||req.get('X-Archive-Action')!=='bot-history')return res.sendStatus(403);
  try{const {chat_id,incarnation,beforeLatest,missing}=req.body||{};
    if(missing){if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress))return res.sendStatus(403);const n=await recovery.originals(chat_id,incarnation,missing);return res.status(202).json({originalsRequested:n});}
    const last=beforeLatest===true&&recovery.valid(chat_id)&&botHead.get(chat_id);await recovery.request(chat_id,incarnation,last?{id:last.msg_id,fromMe:!!last.from_me,timestamp:last.timestamp}:null);res.status(202).json({requested:true});}catch(e){res.status(e.statusCode||400).json({error:e.message});}});
app.get('/api/bot-quote',(req,res)=>{const {chat_id,incarnation,id}=req.query;res.set('Cache-Control','no-store');
  if(!recovery.valid(chat_id)||typeof id!=='string'||stmtGetChat.get(chat_id)?.incarnation!==incarnation)return res.sendStatus(404);
  const r=db.prepare('SELECT from_me,raw_message,reply_to_id,revoked_at FROM messages WHERE chat_id=? AND msg_id=?').get(chat_id,id);if(!r?.from_me||!r.reply_to_id||r.revoked_at)return res.sendStatus(404);
  const original=stmtGetExistingMsg.get(chat_id,r.reply_to_id);if(original&&(original.msg_type!=='placeholderMessage'||original.revoked_at||original.edited_at))return res.sendStatus(404);
  try{const n=unwrap(JSON.parse(r.raw_message)),ctx=n?.[getContentType(n)]?.contextInfo;
    if(ctx?.stanzaId!==r.reply_to_id||ctx.remoteJid&&jidNormalizedUser(ctx.remoteJid)!==chat_id)return res.sendStatus(404);
    const q=unwrap(ctx.quotedMessage),type=getContentType(q||{}),text=extractReadableText(q,type,q?.[type]);if(!text)return res.sendStatus(404);return res.json({text:text.slice(0,65536)});
  }catch{return res.sendStatus(404);}});

app.get("/api/events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.write(`data: ${JSON.stringify({ type: "status", status: waConnectionStatus })}\n\n`);
  sseClients.add(res);
  const disconnect = live.connect(data=>{try{if(!res.destroyed&&res.writableLength<=256*1024)res.write(`data: ${JSON.stringify(data)}\n\n`);}catch{}});
  res.once('close',()=>{sseClients.delete(res); disconnect();});
});

app.get('/api/notification-chat',(req,res)=>{const {chat,instance,id}=req.query;res.set('Cache-Control','no-store');if(typeof chat!=='string'||typeof instance!=='string'||typeof id!=='string')return res.sendStatus(400);
  const dest=canon(chat),c=dest&&inbox.one(dest);if(!c||c.is_group||c.archived_at||dest===chat&&c.incarnation!==instance||erasure.replay(dest,id))return res.sendStatus(404);
  const m=db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND msg_id=? AND from_me=0 AND revoked_at IS NULL').get(dest,id);return m?res.json(c):res.sendStatus(404);});

app.get('/api/inbox-cleanup',(req,res)=>res.set('Cache-Control','no-store').json(erasure.status().map(j=>({...j,
  problem:j.problem==='Storage identity needs review'?j.problem:j.problem?'Cleanup incomplete':null}))));
app.post('/api/inbox-cleanup',(req,res)=>{if(req.get('X-Archive-Action')!=='retry')return res.sendStatus(403);erasure.retry();res.json({ok:true});});
app.post('/api/chat-lifecycle',async(req,res)=>{
  if(!req.is('application/json')||req.get('X-Archive-Action')!=='lifecycle')return res.sendStatus(403);
  const {chat_id,action,confirm,incarnation}=req.body||{};
  if(typeof chat_id!=='string'||!['archive','unarchive','delete'].includes(action))return res.sendStatus(400);
  function current(){
    const id=canon(chat_id),c=stmtGetChat.get(id);
    if(!c||id!==chat_id||c.incarnation!==incarnation)throw Error('This chat has changed. Reopen Chat Info.');
    return id;
  }
  try{
    if(action!=='delete'){
      const chat=await runReconcileTask(()=>inbox.archive(current(),action==='archive'),true);
      return res.json({chat});
    }
    // No await between confirmation and the durable local commit. An
    // unrelated upload, inventory or folder rename cannot hold this request.
    if(sending()||changes.busy())throw Error('A send or message change is in progress. Wait for it to finish.');
    const result=erasure.remove(current(),confirm,incarnation);
    res.status(202).json({...result,stats:inbox.stats()});
  }catch(e){
    res.status(409).json({error:e.code?'Archive update failed. Refresh and try again.':e.message});
  }
});
// Short-lived, disposable RAM only. Never put photo bytes in the archive DB,
// backups or the project kit. Only complete, checksum-verified photos qualify.
const photoBytes=new Map();
const PHOTO_LIMIT=8*1024*1024;
let photoMemory=0, preparingPhotos=0, photoInFlight=0;
let photoCodec,previewWork=Promise.resolve();
function getPhotoCodec(){
  return photoCodec??=import('sharp').then(({default:sharp})=>{
    sharp.cache(false);
    sharp.concurrency(1);
    return sharp;
  },()=>null);
}
function memoryStatus(){
  const {rss,heapUsed,external,arrayBuffers}=process.memoryUsage();
  const mib=n=>Math.round(n*10/1048576)/10;
  return {memoryRssMB:mib(rss),memory:{
    heapUsedMB:mib(heapUsed),externalMB:mib(external),arrayBuffersMB:mib(arrayBuffers),
    photoBytes:photoMemory,photoLimitBytes:PHOTO_LIMIT,photoEntries:photoBytes.size,
    photoInFlightBytes:photoInFlight,previewJobs:preparingPhotos
  }};
}
const photoKey=(chat,id)=>JSON.stringify([chat,id]);
function dropPhoto(key){
  const entry=photoBytes.get(key);
  if(entry){photoMemory-=entry.size;photoBytes.delete(key);}
}
function forgetPhotoBytes(chat){
  for(const [key,entry] of photoBytes)if(entry.chat===chat)dropPhoto(key);
}
setInterval(()=>{
  const now=Date.now();
  for(const [key,entry] of photoBytes)if(now>=entry.until)dropPhoto(key);
},60000).unref();
function rememberPhoto(chat,id,hash,bytes,preview){
  if(stopping||!hash||bytes.length>4*1024*1024||crypto.createHash('sha256').update(bytes).digest('base64')!==hash)return;
  const current=stmtGetExistingMsg.get(chat,id);
  if(current?.media_status!=='saved'||current.media_category!=='Photos')return;
  // Arrival originals are already local for at least 30 minutes. Keep only
  // the small preview; use sendFile for the original and cache Drive hits.
  if(preview)bytes=null;
  const key=photoKey(chat,id),size=(bytes?.length||0)+(preview?.length||0);
  if(!size||size>PHOTO_LIMIT)return;
  dropPhoto(key);
  while(photoMemory+size>PHOTO_LIMIT||photoBytes.size>=96)dropPhoto(photoBytes.keys().next().value);
  photoBytes.set(key,{chat,hash,bytes,preview,size,until:Date.now()+(preview?1800000:900000)});
  photoMemory+=size;
}
function prepareArrivalPhoto(chat,id,file,hash){
  // Queue only paths, and decode one photo at a time off the message path.
  if(stopping||preparingPhotos>=4)return;
  preparingPhotos++;
  previewWork=previewWork.then(()=>buildPreview(chat,id,file,hash)).finally(()=>{preparingPhotos--;});
  return previewWork;
}
async function buildPreview(chat,id,file,hash){
  try{
    if(stopping)return;
    const bytes=await fs.promises.readFile(file);
    if(bytes.length>4*1024*1024)return;
    const sharp=await getPhotoCodec();
    if(!sharp)return;
    const image=sharp(bytes,{limitInputPixels:16000000});
    const info=await image.metadata();
    if(['jpeg','png'].includes(info.format)){
      const small=await image.rotate().resize({width:400,height:520,fit:'inside',withoutEnlargement:true})
        .flatten({background:'#fff'}).jpeg({quality:78}).toBuffer();
      if(small.length<=56*1024)rememberPhoto(chat,id,hash,bytes,small);
    }
  }catch{} // The full original works even without the optional image codec.
}
function capturePhoto(stream,length,chat,id,hash){
  // Cache opportunistically; larger bursts continue streaming without copies.
  if(!Number.isSafeInteger(length)||length<=0||length>1048576||photoInFlight+length>2097152)return;
  let bytes=Buffer.allocUnsafeSlow(length),total=0;
  photoInFlight+=length;
  function release(){
    if(!bytes)return;
    bytes=null;
    photoInFlight-=length;
  }
  stream.on('data',chunk=>{
    if(!bytes)return;
    if(total+chunk.length>length)return release();
    total+=chunk.copy(bytes,total);
  });
  stream.once('end',()=>{
    try{
      if(bytes&&stream.complete&&total===length)rememberPhoto(chat,id,hash,bytes);
    }catch{}finally{release();}
  });
  stream.once('close',release);
  stream.once('error',release);
}
async function restoreRecentPreviews(){
  // Rebuild only from the recent local outbox, never scan or pull from Drive.
  const rows=db.prepare(`SELECT chat_id,msg_id,media_rel_path,raw_message FROM messages
    WHERE media_category='Photos' AND media_status='saved' AND timestamp>?
    ORDER BY timestamp DESC LIMIT 8`).all(Math.floor(Date.now()/1000)-1800);
  for(const row of rows){
    if(stopping)break;
    if(!validMedia(row.media_rel_path)||photoBytes.has(photoKey(row.chat_id,row.msg_id)))continue;
    try{
      const file=path.join(MEDIA_OUTBOX_DIR,row.media_rel_path);
      const info=await fs.promises.lstat(file);
      if(!info.isFile()||info.size>4*1024*1024)continue;
      const hash=unwrap(JSON.parse(row.raw_message))?.imageMessage?.fileSha256;
      if(hash)await prepareArrivalPhoto(row.chat_id,row.msg_id,file,hash);
    }catch{} // Already uploaded or moved.
  }
}
function addArrivalPreviews(rows,limit){
  // Only recently received photos; no Drive reads or image processing here.
  for(let i=rows.length-1;i>=Math.max(0,rows.length-12)&&limit>0;i--){
    const m=rows[i];
    if(m.media_category!=='Photos'||m.media_status!=='saved')continue;
    const item=photoBytes.get(photoKey(m.chat_id,m.msg_id));
    if(item?.preview&&item.until>Date.now()){
      m.arrival_preview=item.preview.toString('base64');
      limit--;
    }
  }
}

// Reserve the correct preview shape before downloading photos. Read only the
// ratio with the existing page query; older messages may lack dimensions.
const timelineColumns = `
  rowid AS _rowid, msg_id, chat_id, year_month, sender_name, from_me, timestamp, msg_type, message_pinned,
  media_category, media_status, text_content, reply_to_id, reply_to_preview,
  media_rel_path, file_name, mime_type, drive_file_id, edited_at, revoked_at, revoke_label,
  ${documentNameColumn},
  CASE WHEN media_category='Photos' AND media_status='saved' THEN
    CASE WHEN json_valid(raw_message) THEN
      1.0 * json_extract(raw_message,'$.imageMessage.width') / json_extract(raw_message,'$.imageMessage.height')
    END
  END AS photo_ratio`;
const videos=videoPairLookup(db);
const annotateMediaPairs=rows=>photoPairs.annotate(videos(rows));
// A dual-upload bubble can straddle a page boundary. Require the same
// verified association for both pinning and permanent deletion.
function videoIds(chat_id,msg_id){
  const row=db.prepare("SELECT timestamp FROM messages WHERE chat_id=? AND msg_id=? AND media_category='Videos'")
    .get(chat_id,msg_id);
  if(!row)return [msg_id];
  const parent=videos([{chat_id,msg_id,media_category:'Videos'}])[0].video_pair?.parent;
  if(parent)return [parent,msg_id];
  const candidates=db.prepare(`SELECT chat_id,msg_id,media_category FROM messages
    WHERE chat_id=? AND timestamp BETWEEN ? AND ? AND media_category='Videos' LIMIT 65`)
    .all(chat_id,row.timestamp,row.timestamp+60);
  if(candidates.length<65){
    const matches=videos(candidates).filter(r=>r.video_pair?.parent===msg_id);
    if(matches.length===1)return [msg_id,matches[0].msg_id];
  }
  return [msg_id];
}
function decorateMessages(chatId, rows) {
  const decorated = annotateMediaPairs(live.decorate(chatId, rows));
  if (!decorated.length) return decorated;
  const contactIds = [];
  for (const m of decorated) {
    const tag=links.missing(chatId,m);
    if(tag)m.unassigned_tag=tag;
    const inherited=links.inherited(chatId,m);
    if (inherited) m.album_tags=inherited;
    if (m.photo_pair?.parent===m.msg_id && m.text_content?.trimStart().startsWith('#'))
      m.photo_review=links.review(chatId,m.msg_id)?.preview;
    if (m.msg_type === "contactMessage" || m.msg_type === "contactsArrayMessage") {
      contactIds.push(m.msg_id);
    }
  }
  if (!contactIds.length) return decorated;
  const rawRows = db.prepare(
    `SELECT msg_id, raw_message FROM messages WHERE chat_id = ? AND msg_id IN (SELECT value FROM json_each(?))`
  ).all(chatId, JSON.stringify(contactIds));
  const byId = new Map();
  for (const r of rawRows) {
    const contacts = extractContactsFromRawMessage(r.raw_message);
    if (contacts.length) byId.set(r.msg_id, contacts);
  }
  if (!byId.size) return decorated;
  return decorated.map((m) => (byId.has(m.msg_id) ? { ...m, contacts: byId.get(m.msg_id) } : m));
}
app.post('/api/message-pin',(req,res)=>{
  if (!req.is('application/json') || req.get('X-Archive-Action')!=='message-pin') return res.sendStatus(403);
  const {chat_id,incarnation,pinned}=req.body||{};
  let {msg_id,hd}=req.body||{};
  if (typeof pinned!=='boolean' || [chat_id,msg_id,incarnation].some(s=>typeof s!=='string'||!s||s.length>180)) return res.sendStatus(400);
  if (stmtGetChat.get(chat_id)?.incarnation!==incarnation) return res.status(409).json({error:'Chat changed. Reopen it to update pins.'});
  // A dual-upload attachment is one bubble. Verify its relationship before saving
  // both rows so Pinned keeps both playback and download choices.
  if (hd===undefined) {
    const photo=photoPairs.lookup(chat_id,msg_id);
    [msg_id,hd]=photo ? [photo.base.msg_id,photo.hd.msg_id] : videoIds(chat_id,msg_id);
  }
  if (hd!==undefined) {
    if (typeof hd!=='string'||!hd||hd.length>180) return res.sendStatus(400);
    const pair=videos([{chat_id,msg_id:hd,media_category:'Videos'}])[0].video_pair;
    const photo=!pair && photoPairs.lookup(chat_id,hd);
    if (pair?.parent!==msg_id && !(photo && photo.hd.msg_id===hd && photo.base.msg_id===msg_id))
      return res.status(409).json({error:'Attachment changed. Reopen it to update pins.'});
  }
  const changed=db.prepare('UPDATE messages SET message_pinned=? WHERE chat_id=? AND msg_id IN (?,?)').run(+pinned,chat_id,msg_id,hd??msg_id);
  if (!changed.changes) return res.status(404).json({error:'Message is no longer in the archive.'});
  const change={type:'message_pin',chat_id,incarnation,msg_id,hd,pinned};
  emitSSE(change);
  res.json(change);
});

function sendTimelineJson(req,res,data) {
  const body=JSON.stringify(data);
  res.vary('Accept-Encoding').type('json');
  if(body.length<1024||req.acceptsEncodings('gzip','identity')!=='gzip')return res.send(body);
  zlib.gzip(body,{level:3},(err,compressed)=>{
    if(res.destroyed)return;
    if(err)return res.send(body);
    res.set('Content-Encoding','gzip').send(compressed);
  });
}

// Calendar dates use the same midnight (+05:30) as transcripts and exports.
// Only touch the chat/time index until a day is actually opened. On a tie,
// the first rowid at the earliest timestamp is the first message in the UI.
const chatDays=db.prepare(`WITH days AS (
    SELECT CAST((timestamp+19800)/86400 AS INTEGER) AS day, count(*) AS n, min(timestamp) AS first_ts
    FROM messages INDEXED BY idx_messages_chat_ts
    WHERE chat_id=@chat AND timestamp>0 GROUP BY day
  )
  SELECT date(day*86400,'unixepoch') AS date, n,
    (SELECT rowid FROM messages WHERE chat_id=@chat AND timestamp=days.first_ts
     ORDER BY rowid LIMIT 1) AS first
  FROM days ORDER BY day`);
const dayBefore=db.prepare(`SELECT ${timelineColumns} FROM messages m
  WHERE chat_id=? AND timestamp<? ORDER BY timestamp DESC,rowid DESC LIMIT 51`);
const dayForward=db.prepare(`SELECT ${timelineColumns} FROM messages m
  WHERE chat_id=? AND timestamp>=? ORDER BY timestamp,rowid LIMIT 201`);
app.get('/api/chat-days',(req,res)=>{
  const {chat_id:chat,incarnation,date}=req.query;
  res.set('Cache-Control','no-store');
  if(typeof chat!=='string'||!chat||typeof incarnation!=='string'||!incarnation)return res.sendStatus(400);
  if(stmtGetChat.get(chat)?.incarnation!==incarnation)
    return res.status(409).json({error:'This chat changed. Reopen it to jump to a date.'});
  if(date===undefined)return sendTimelineJson(req,res,{days:chatDays.all({chat})});
  const start=typeof date==='string'?parseISTDateBound(date):null;
  // Date.parse normalizes some impossible dates, such as 31 February.
  if(start===null||new Date((start+19800)*1000).toISOString().slice(0,10)!==date)
    return res.status(400).json({error:'Invalid calendar date.'});
  const forward=dayForward.all(chat,start);
  if(!forward.length||forward[0].timestamp>=start+86400)
    return res.status(404).json({error:'No messages remain on this day. Refresh the calendar.'});
  const before=dayBefore.all(chat,start);
  // Leave room to scroll up for context. The regular pager continues in both
  // directions, including through days with more than a full page of messages.
  const rows=before.slice(0,50).reverse().concat(forward.slice(0,200));
  sendTimelineJson(req,res,{target:forward[0].msg_id,older:before.length>50,newer:forward.length>200,
    rows:decorateMessages(chat,rows)});
});

// Include a few small, continuous windows with each search. An extra record
// on either side tells the normal timeline pager where it can continue.
const matchTarget=db.prepare('SELECT timestamp FROM messages WHERE chat_id=? AND rowid=?');
const matchBefore=db.prepare(`SELECT ${timelineColumns} FROM messages m WHERE chat_id=?
  AND (timestamp,rowid)<=(?,?) ORDER BY timestamp DESC,rowid DESC LIMIT 14`);
const matchAfter=db.prepare(`SELECT ${timelineColumns} FROM messages m WHERE chat_id=?
  AND (timestamp,rowid)>(?,?) ORDER BY timestamp,rowid LIMIT 13`);
function matchWindows(chat,anchors) {
  const pages=[], covered=new Set();
  for (const key of anchors) {
    if (covered.has(key)) continue;
    const target=matchTarget.get(chat,key);
    if (!target) continue;
    const before=matchBefore.all(chat,target.timestamp,key);
    const after=matchAfter.all(chat,target.timestamp,key);
    const rows=before.slice(0,13).reverse().concat(after.slice(0,12));
    for (const m of rows) covered.add(m._rowid);
    pages.push({rows:decorateMessages(chat,rows),older:before.length>13,newer:after.length>12});
  }
  return pages;
}
app.get('/api/chat-matches',(req,res)=>{
  const {chat_id,incarnation,q,anchors,offset}=req.query;
  if(typeof chat_id!=='string'||typeof incarnation!=='string'||!incarnation)return res.sendStatus(400);
  if(stmtGetChat.get(chat_id)?.incarnation!==incarnation)return res.status(409).json({error:'Reopen this chat to search.'});
  try {
    if(anchors!==undefined) {
      if(typeof anchors!=='string'||!/^\d+(,\d+){0,3}$/.test(anchors))return res.sendStatus(400);
      const ids=anchors.split(',').map(Number);
      if(!ids.every(Number.isSafeInteger))return res.sendStatus(400);
      return sendTimelineJson(req,res,{pages:matchWindows(chat_id,ids)});
    }
    if(typeof q!=='string')return res.sendStatus(400);
    const result=chatMatches(db,chat_id,q,Number(offset||0));
    const {keys}=result;
    const first=keys.slice(0,3);
    if(keys.length>3)first.push(keys.at(-1));
    sendTimelineJson(req,res,{...result,pages:matchWindows(chat_id,first)});
  } catch (err) {
    res.status(err instanceof RangeError?400:500).json({error:err instanceof RangeError?err.message:'Search unavailable.'});
  }
});

app.post('/api/message-delta',(req,res)=>{const {chat_id,ids}=req.body||{};if(typeof chat_id!=='string'||!Array.isArray(ids)||ids.length>40||ids.some(id=>typeof id!=='string'||id.length>180))return res.sendStatus(400);
 const rows=db.prepare(`SELECT ${timelineColumns} FROM messages m WHERE chat_id=? AND msg_id IN(SELECT value FROM json_each(?)) ORDER BY timestamp,rowid`).all(chat_id,JSON.stringify(ids));
 if(req.body.previews===true)addArrivalPreviews(rows,2);
 res.json(decorateMessages(chat_id,rows));});

app.post('/api/visible-metadata',(req,res)=>{
  const rows=visibleMetadata(db,req.body?.ids);
  if (!rows) return res.sendStatus(400);
  res.set('Cache-Control','no-store').json(rows);
});

// Commit the user's name and a durable intent together, without waiting for
// network I/O. Keep the old path valid until the storage worker can move it.
const saveArchiveName=db.transaction((c,name)=>{
  const id=c.chat_id,queued=pendingRename.get(id);
  if(erasure.cleaning(id))throw Object.assign(Error('Wait for message cleanup before renaming.'),{status:409});
  if(queued&&queued.name!==name)
    throw Object.assign(Error('The previous name is still syncing to Drive. Try again once it finishes.'),{status:409});
  if(!queued&&c.display_name===name&&archivedName.get(id)?.name===name)return false;
  if(!queued)db.prepare('INSERT INTO archive_rename_jobs(jid,old_folder,old_name,name) VALUES(?,?,?,?)')
    .run(id,c.folder_rel_path,c.display_name,name);
  db.prepare('INSERT OR REPLACE INTO archive_names VALUES(?,?)').run(id,name);
  if(c.display_name!==name){
    db.prepare('UPDATE chats SET display_name=? WHERE chat_id=?').run(name,id);
    db.prepare('UPDATE messages_fts SET chat_name=? WHERE chat_id=?').run(name,id);
    updateSenderNamesAndTranscripts(id,name,false);
    const lid=stmtGetContact.get(id,id,'')?.lid_jid;
    if(lid&&lid!==id&&canon(lid)===id)updateSenderNamesAndTranscripts(lid,name,false);
  }
  return true;
});

async function finishArchiveRename(job){
  const id=canon(job.jid),c=stmtGetChat.get(id);if(!c)throw Error('Merged contact not ready');
  if(id!==job.jid)db.prepare('INSERT OR IGNORE INTO archive_names VALUES(?,?)').run(id,job.name);
  if(archivedName.get(id)?.name!==job.name)throw Error('Contact changed during rename');
  const target=computeFolderDetails(activeSocket,id);
  if(db.prepare('SELECT 1 FROM chats WHERE folder_rel_path IN (?,?) AND chat_id NOT IN (?,?)').get(job.old_folder,target.folderRelPath,id,job.jid))throw Error('Another chat owns the folder');
  const changed=await applyChatUpgradeInternal(activeSocket,id,null,null,true);
  if(!changed){ // resume a previous local commit whose remote operation was interrupted
    await moveRemoteDriveFolderSafely(job.old_folder,c.folder_rel_path);
    await renameMediaFilesForContact(id,c.folder_rel_path,job.old_name,c.display_name,false,true);

  }
  updateSenderNamesAndTranscripts(id,job.name,false);await renameGroupSenderMediaFiles(id,job.name,true);
  const after=stmtGetChat.get(id);
  if(driveRemote&&!after.drive_folder_id){
    const [folderId]=await driveFolders(execFileAsync,RCLONE_REMOTE,[after.folder_rel_path]);
    if(folderId)db.prepare('UPDATE chats SET drive_folder_id=? WHERE chat_id=? AND folder_rel_path=?')
      .run(folderId,id,after.folder_rel_path);
  }
  for(const m of db.prepare('SELECT DISTINCT year_month FROM messages WHERE chat_id=?').all(id))dirtyTranscripts.add(`${id}|||${m.year_month}`);
  chatIndexDirty=true;
  triggerMediaCopy();
  scheduleQuickTranscriptFlush();
  await generateAndUploadChatIndex(false,true);
  db.prepare('DELETE FROM archive_rename_jobs WHERE jid=? AND name=?').run(job.jid,job.name);
  emitSSE({type:'archive_renamed',row:inbox.one(id)});
}
function queueArchiveRename(jid){
  scheduleWorker('rename:'+jid,async()=>{
    const job=pendingRename.get(jid);
    if(!job)return;
    try{await finishArchiveRename(job);}
    catch(e){console.warn('[Queued archive rename]',e.code||'verification');}
  });
}
function retryArchiveRenames(){
  if(!connected())return;
  for(const {jid} of db.prepare('SELECT jid FROM archive_rename_jobs').all())queueArchiveRename(jid);
}
setInterval(retryArchiveRenames,5*60*1000).unref();

app.post('/api/chat-preference',async(req,res)=>{
  if(!req.is('application/json')||req.get('X-Archive-Action')!=='chat')return res.sendStatus(403);
  const {chat_id,action,name,pinned}=req.body||{};
  if(typeof chat_id!=='string')return res.sendStatus(400);const id=canon(chat_id),c=stmtGetChat.get(id);
  if(!c)return res.sendStatus(404);
  if(action==='pin' && typeof pinned==='boolean'){
    db.prepare('UPDATE chats SET pinned_at=? WHERE chat_id=? AND (pinned_at!=0)!=?').run(pinned?Date.now():0,id,+pinned);
    broadcastSSE({type:'chat_updated',chat_id:id});return res.json({ok:true});
  }
  if(action!=='rename'||c.is_group||isSelfJid(activeSocket,id)||c.folder_rel_path==='Chats/You (Notes)')return res.status(400).json({error:'Choose an individual contact to rename.'});
  const raw=typeof name==='string'?name.normalize('NFC').trim():'';
  if(!raw||raw.length>45||sanitizePathSegment(raw,45)!==raw||/^\.+$/.test(raw)||isPhoneOrDigitsOnly(raw,id,c.phone_number)||!cleanDisplayString(raw))return res.status(400).json({error:'Use a name of up to 45 characters without path separators.'});
  if(c.incarnation!==req.body.incarnation||id!==chat_id)
    return res.status(409).json({error:'Chat changed. Reopen Chat info.'});
  try{
    const pending=saveArchiveName(c,raw),row=inbox.one(id);
    if(pending){
      emitSSE({type:'archive_renamed',row});
      queueArchiveRename(id);
    }
    res.json({ok:true,pending,row});
  }catch(e){
    if(e.status===409)return res.status(409).json({error:e.message});
    console.warn('[Archive name save]',e.code||'failed');
    res.status(500).json({error:'Could not save the archive name. Try again.'});
  }
});

// Keep the chat inspector off the large raw-message table on slow disks.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_chat_summary ON messages(chat_id,from_me,timestamp);
  CREATE INDEX IF NOT EXISTS idx_chat_media_summary ON messages(chat_id,media_category,media_status)
    WHERE media_category IS NOT NULL;
`);
app.get("/api/chat-details", (req, res) => {
  try {
    const { chat_id } = req.query;
    if (!chat_id) return res.status(400).json({ error: "Missing chat_id" });
    const chat = stmtGetChat.get(chat_id);
    if (!chat) return res.status(404).json({ error: "Chat not found" });

    const summary = db.prepare(`
      SELECT
        COUNT(*) AS total_messages,
        MIN(timestamp) AS first_ts,
        MAX(timestamp) AS last_ts,
        SUM(CASE WHEN from_me = 1 THEN 1 ELSE 0 END) AS sent_count,
        SUM(CASE WHEN from_me = 0 THEN 1 ELSE 0 END) AS received_count
      FROM messages INDEXED BY idx_chat_summary
      WHERE chat_id = ?
    `).get(chat_id);

    const mediaBreakdown = db.prepare(`
      SELECT
        media_category,
        SUM(CASE WHEN media_status = 'saved' THEN 1 ELSE 0 END) AS saved_count,
        COUNT(*) AS total_count
      FROM messages INDEXED BY idx_chat_media_summary
      WHERE chat_id = ? AND media_category IS NOT NULL
      GROUP BY media_category
    `).all(chat_id);

    const months = db.prepare(`
      SELECT
        year_month,
        COUNT(*) AS msg_count,
        MIN(timestamp) AS first_ts,
        MAX(timestamp) AS last_ts
      FROM messages
      WHERE chat_id = ? AND year_month IS NOT NULL
      GROUP BY year_month
      ORDER BY year_month DESC
    `).all(chat_id);

    res.json({
      chat:{...chat,is_bot:recovery.valid(chat.chat_id),rename_pending:!!pendingRename.get(chat.chat_id)},
      summary,
      mediaBreakdown,
      months
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/messages", (req, res) => {
  try {
    const {
      chat_id,
      limit = 250,
      before_ts,
      before_rowid,
      after_ts,
      after_rowid,
      around_msg_id,
      year_month,
      q,
      category
    } = req.query;
    if (!chat_id) return res.json([]);
    if (req.query.incarnation !== undefined && stmtGetChat.get(chat_id)?.incarnation !== req.query.incarnation)
      return res.status(409).json({error:'Conversation changed'});
    const maxRows = Math.max(1,Math.min(Math.floor(Number(limit)) || 250, 2000));

    // Only compress timeline JSON; keep streams, byte ranges and SSE untouched.
    function sendRows(rows) {
      sendTimelineJson(req,res,decorateMessages(chat_id,rows));
    }

    let baseWhere = `WHERE chat_id = @chat_id`;
    const params = { chat_id, limit: maxRows };

    const validYearMonth = year_month && /^\d{4}-\d{2}$/.test(String(year_month)) ? String(year_month) : "";
    if (validYearMonth && !around_msg_id) {
      baseWhere += ` AND year_month = @year_month`;
      params.year_month = validYearMonth;
    }

    if (category && category !== "All") {
      if (category === "Pinned") {
        baseWhere += ` AND message_pinned=1`;
      } else if (category === "Links") {
        baseWhere += " AND has_link(m.text_content)";
      } else if (category === "AudioAll") {
        baseWhere += ` AND media_category IN ('Voice Notes', 'Audio')`;
      } else {
        baseWhere += ` AND media_category = @category`;
        params.category = category;
      }
    }

    const trimmedQ = typeof q === "string" ? q.trim() : "";
    baseWhere += substringFilter(trimmedQ, params,{originals:true});

    const checkHasBounds = (rows) => {
      if (!rows || rows.length === 0) {
        res.setHeader("X-Has-Older", "0");
        res.setHeader("X-Has-Newer", "0");
        return;
      }
      const first = rows[0];
      const last = rows[rows.length - 1];
      const olderExists = db.prepare(`
        SELECT 1 FROM messages m
        ${baseWhere} AND (timestamp < @f_ts OR (timestamp = @f_ts AND rowid < @f_id))
        LIMIT 1
      `).get({ ...params, f_ts: first.timestamp, f_id: first._rowid });
      const newerExists = db.prepare(`
        SELECT 1 FROM messages m
        ${baseWhere} AND (timestamp > @l_ts OR (timestamp = @l_ts AND rowid > @l_id))
        LIMIT 1
      `).get({ ...params, l_ts: last.timestamp, l_id: last._rowid });
      res.setHeader("X-Has-Older", olderExists ? "1" : "0");
      res.setHeader("X-Has-Newer", newerExists ? "1" : "0");
    };

    if (around_msg_id) {
      const target = db.prepare(`SELECT timestamp, rowid FROM messages m WHERE chat_id = ? AND msg_id = ?`)
        .get(chat_id, around_msg_id);
      if (target) {
        const half = Math.max(Math.floor(maxRows / 2), 80);
        const olderAndTarget = db.prepare(`
          SELECT ${timelineColumns}
          FROM messages m
          ${baseWhere} AND (timestamp < @t_ts OR (timestamp = @t_ts AND rowid <= @t_rowid))
          ORDER BY timestamp DESC, rowid DESC
          LIMIT @half
        `).all({ ...params, t_ts: target.timestamp, t_rowid: target.rowid, half });

        const newer = db.prepare(`
          SELECT ${timelineColumns}
          FROM messages m
          ${baseWhere} AND (timestamp > @t_ts OR (timestamp = @t_ts AND rowid > @t_rowid))
          ORDER BY timestamp ASC, rowid ASC
          LIMIT @half
        `).all({ ...params, t_ts: target.timestamp, t_rowid: target.rowid, half });

        const combined = [...olderAndTarget.reverse(), ...newer];
        checkHasBounds(combined);
        return sendRows(combined);
      }
      return res.status(404).json({error:"Message is no longer in the archive."});
    }

    if (after_ts) {
      params.after_ts = Number(after_ts);
      let afterClause = `${baseWhere} AND timestamp > @after_ts`;
      if (after_rowid) {
        params.after_rowid = Number(after_rowid);
        afterClause = `${baseWhere} AND (timestamp > @after_ts OR (timestamp = @after_ts AND rowid > @after_rowid))`;
      }
      const rows = db.prepare(`
        SELECT ${timelineColumns}
        FROM messages m
        ${afterClause}
        ORDER BY timestamp ASC, rowid ASC
        LIMIT @limit
      `).all(params);
      checkHasBounds(rows);
      return sendRows(rows);
    }

    if (validYearMonth && !before_ts) {
      const rows = db.prepare(`
        SELECT ${timelineColumns}
        FROM messages m
        ${baseWhere}
        ORDER BY timestamp ASC, rowid ASC
        LIMIT @limit
      `).all(params);
      checkHasBounds(rows);
      return sendRows(rows);
    }

    let pageWhere = baseWhere;
    if (before_ts) {
      params.before_ts = Number(before_ts);
      if (before_rowid) {
        params.before_rowid = Number(before_rowid);
        pageWhere += ` AND (timestamp < @before_ts OR (timestamp = @before_ts AND rowid < @before_rowid))`;
      } else {
        pageWhere += ` AND timestamp < @before_ts`;
      }
    }

    // On first open the newest row is already the upper bound. Fetch one
    // extra index entry instead of scanning the conversation for both bounds.
    const rows = db.prepare(`
        SELECT ${timelineColumns}
        FROM messages m
        ${pageWhere}
        ORDER BY timestamp DESC, rowid DESC
        LIMIT @limit
    `).all({...params,limit:before_ts?maxRows:maxRows+1});
    if(!before_ts){
      res.setHeader('X-Has-Older',rows.length>maxRows?'1':'0');
      res.setHeader('X-Has-Newer','0');
      if(rows.length>maxRows)rows.pop();
    }
    rows.reverse();
    if(before_ts)checkHasBounds(rows);
    else if(req.query.previews==='1')addArrivalPreviews(rows,1);
    sendRows(rows);
  } catch (err) {
    res.status(err instanceof RangeError ? 400 : 500).json({ error: err.message });
  }
});

app.get("/api/recent-media", (req, res) => {
  try {
    const { category = "All", status = "saved", q = "", before_ts, limit = 72 } = req.query;
    const maxRows = Math.max(1, Math.min(Math.floor(Number(limit)) || 72, 200));
    const params = { limit: maxRows };
    let where = `WHERE m.media_category IS NOT NULL`;

    if (status === "saved") {
      where += ` AND m.media_status = 'saved'`;
    }
    if (category && category !== "All") {
      if (category === "AudioAll") {
        where += ` AND m.media_category IN ('Voice Notes', 'Audio')`;
      } else {
        where += ` AND m.media_category = @category`;
        params.category = category;
      }
    }
    where += substringFilter(q, params, {chatNames:true,originals:true});
    if (req.query.chat_id) {
      params.chat = String(req.query.chat_id);
      where += ' AND m.chat_id=@chat';
    }
    for (const [key,op] of [['from_date','>='],['to_date','<=']]) {
      const bound = parseISTDateBound(req.query[key], key === 'to_date');
      if (bound !== null) {
        params[key] = bound;
        where += ` AND m.timestamp ${op} @${key}`;
      }
    }
    const suffixes = {pdf:['pdf'],excel:['xls','xlsx','xlsm','xlsb'],zip:['zip']};
    if (Object.hasOwn(suffixes,req.query.type)) {
      where += ' AND (' + suffixes[req.query.type].map(ext => `m.file_name LIKE '%.${ext}'`).join(' OR ') + ')';
    }
    if (before_ts) {
      params.before_ts = Number(before_ts);
      if (req.query.before_rowid) {
        params.before_rowid = Number(req.query.before_rowid);
        where += ' AND (m.timestamp,m.rowid) < (@before_ts,@before_rowid)';
      } else where += ' AND m.timestamp < @before_ts';
    }

    const rows = db.prepare(`
      SELECT
        m.rowid AS _rowid,
        m.msg_id,
        m.chat_id,
        c.display_name AS chat_name,
        c.is_group,
        m.sender_name,
        m.from_me,
        m.timestamp,
        m.media_category,
        m.media_status,
        m.text_content,
        m.media_rel_path,
        m.file_name,
        ${documentNameColumn},
        m.mime_type,
        m.drive_file_id
      FROM messages m
      JOIN chats c ON c.chat_id = m.chat_id
      ${where}
      ORDER BY m.timestamp DESC, m.rowid DESC
      LIMIT @limit
    `).all(params);

    res.json(annotateMediaPairs(rows));
  } catch (err) {
    res.status(err instanceof RangeError ? 400 : 500).json({ error: err.message });
  }
});

function parseISTDateBound(dateStr, isEndOfDay = false) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return null;
  const iso = `${dateStr}T${isEndOfDay ? "23:59:59" : "00:00:00"}+05:30`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

installUnifiedSearch(app,db,{dateBound:parseISTDateBound,documentNameColumn,annotateVideoPairs:annotateMediaPairs,spaceDetail});

// --- BULK MULTI-MEDIA QUERY & ZERO-RAM STREAMING ZIP DOWNLOADER ---
function buildBulkMediaFilter(query) {
  const {
    chat_id = "",
    categories = "All",
    from_date = "",
    to_date = "",
    direction = "all",
    msg_ids = ""
  } = query;

  const params = {};
  let where = `WHERE m.media_status = 'saved' AND m.media_rel_path IS NOT NULL`;

  if (chat_id && chat_id !== "ALL") {
    where += ` AND m.chat_id = @chat_id`;
    params.chat_id = String(chat_id);
  }
  if (Object.hasOwn(query, "msg_ids") && query.msg_ids !== undefined) {
    const idList = String(query.msg_ids)
      .split(",")
      .map(s => s.trim())
      .filter(s => s.length > 0 && s.length <= 180)
      .slice(0, 50);
    if (!chat_id || chat_id === "ALL" || idList.length === 0) {
      where += ` AND 1 = 0`;
    } else {
      params.msg_ids_json = JSON.stringify(idList);
      where += ` AND m.msg_id IN (SELECT value FROM json_each(@msg_ids_json))`;
    }
  }
  if (direction === "in") {
    where += ` AND m.from_me = 0`;
  } else if (direction === "out") {
    where += ` AND m.from_me = 1`;
  }

  const fromTs = parseISTDateBound(from_date, false);
  const toTs = parseISTDateBound(to_date, true);
  if (fromTs !== null) {
    where += ` AND m.timestamp >= @from_ts`;
    params.from_ts = fromTs;
  }
  if (toTs !== null) {
    where += ` AND m.timestamp <= @to_ts`;
    params.to_ts = toTs;
  }

  const rawCats = String(categories || "All")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);

  if (rawCats.length > 0 && !rawCats.includes("All")) {
    const expanded = new Set();
    for (const c of rawCats) {
      if (c === "AudioAll") {
        expanded.add("Voice Notes");
        expanded.add("Audio");
      } else {
        expanded.add(c);
      }
    }
    const catList = Array.from(expanded);
    if (catList.length > 0) {
      const placeholders = catList.map((_, i) => `@cat_${i}`);
      catList.forEach((val, i) => { params[`cat_${i}`] = val; });
      where += ` AND m.media_category IN (${placeholders.join(",")})`;
    }
  }

  return { where, params };
}

app.get("/api/bulk-media-summary", (req, res) => {
  try {
    const { where, params } = buildBulkMediaFilter(req.query);
    const rows = db.prepare(`
      SELECT m.media_category, m.file_name, m.timestamp
      FROM messages m
      ${where}
      ORDER BY m.timestamp DESC, m.rowid DESC
    `).all(params);

    const byCategory = {};
    for (const r of rows) {
      byCategory[r.media_category] = (byCategory[r.media_category] || 0) + 1;
    }

    res.json({
      count: rows.length,
      byCategory,
      sampleFiles: rows.slice(0, 12).map(r => r.file_name)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function epochToDosDateTime(epochSec) {
  const dp = getISTDateParts(epochSec);
  const [yr, mo, dy] = dp.dateStr.split("-").map(Number);
  const [hr, mn, sc] = dp.timeReadable.split(":").map(Number);
  const year = Math.min(Math.max(yr || 2026, 1980), 2107);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((mo || 1) & 0x0f) << 5) | ((dy || 1) & 0x1f);
  const dosTime = (((hr || 0) & 0x1f) << 11) | (((mn || 0) & 0x3f) << 5) | ((Math.floor((sc || 0) / 2)) & 0x1f);
  return { dosDate, dosTime };
}

async function openMediaReadStream(relPath) {
  if(!validMedia(relPath))return null;
  for(const p of [relPath,...storage.alternatives(relPath)]){
    const opened=await openSingleStream(p);
    if(opened)return opened;
  }
  return null;
}
function openSingleStream(relPath) {
  return new Promise((resolve) => {
    const localCandidate = path.resolve(MEDIA_OUTBOX_DIR, ...relPath.split("/"));
    if (localCandidate.startsWith(RESOLVED_OUTBOX_ROOT + path.sep) && fs.existsSync(localCandidate)) {
      const s = fs.createReadStream(localCandidate);
      s.once("open", () => resolve({ stream: s, destroy: () => s.destroy() }));
      s.once("error", () => resolve(null));
      return;
    }

    const encodedPath = safeEncodePathSegments(relPath);
    const targetUrl = new URL(`${RCLONE_SERVE_URL}/${encodedPath}`);
    const rReq = http.get(targetUrl, (rRes) => {
      if (rRes.statusCode !== 200 || rRes.headers['content-length']==='0') {
        rRes.resume();
        resolve(null);
        return;
      }
      resolve({ stream: rRes, destroy: () => rReq.destroy() });
    });
    rReq.setTimeout(45000,()=>rReq.destroy());
    rReq.on("error", () => resolve(null));
  });
}

app.get("/api/bulk-media-zip", async (req, res) => {
  try {
    const { chat_id = "" } = req.query;
    const { where, params } = buildBulkMediaFilter(req.query);
    const rows = db.prepare(`
      SELECT m.msg_id, m.chat_id, c.display_name AS chat_name, m.timestamp,
             m.media_category, m.media_rel_path, m.file_name, m.mime_type, m.raw_message
      FROM messages m
      JOIN chats c ON c.chat_id = m.chat_id
      ${where}
      ORDER BY m.timestamp ASC, m.rowid ASC
      LIMIT 500
    `).all(params);

    if (rows.length === 0) {
      return res.status(404).send("No saved media files matched the selected period and filters.");
    }

    const chatMeta = chat_id && chat_id !== "ALL" ? stmtGetChat.get(String(chat_id)) : null;
    const labelName = sanitizePathSegment(chatMeta?.display_name || "All-Chats", 40);
    const periodLabel = req.query.msg_ids
      ? `Selected-${rows.length}`
      : ([req.query.from_date, req.query.to_date].filter(Boolean).join("_to_") || "Archive");
    const zipFileName = `WhatsApp Media - ${labelName} (${periodLabel}).zip`;

    return streamArchiveZip(res,rows,chat_id,zipFileName);
  } catch { res.status(502).send('ZIP unavailable'); }
});

app.get('/api/spaces/files.zip',(req,res)=>{
  const ids=typeof req.query.ids==='string'?req.query.ids.split(','):[];
  if(!ids.length||ids.length>100||ids.some(id=>!id||id.length>64))return res.sendStatus(400);
  return selectedZip(res,ids.map(id=>['space',id]),'Space attachments.zip');
});

app.get('/api/search/files.zip',(req,res)=>{
  let items;
  try {items=JSON.parse(req.query.items);} catch {return res.sendStatus(400);}
  if(!Array.isArray(items)||!items.length||items.length>50)return res.sendStatus(400);
  return selectedZip(res,items,'Archive attachments.zip');
});

function selectedZip(res,items,name) {
  const rows=[];
  const message=db.prepare(`SELECT m.msg_id,m.chat_id,m.timestamp,m.media_category,m.media_rel_path,
    m.file_name,m.mime_type,m.raw_message FROM messages m JOIN chats c ON c.chat_id=m.chat_id
    WHERE c.incarnation=? AND m.rowid=? AND m.msg_id=? AND m.media_status='saved' AND m.media_rel_path IS NOT NULL`);
  for(const key of items){
    if(!Array.isArray(key) || typeof key[1]!=='string' || !key[1] || key[1].length>64)return res.sendStatus(400);
    const [type,id,rowid,mid]=key;
    if(type==='message' && key.length===4 && Number.isSafeInteger(rowid) && typeof mid==='string'){
      const row=message.get(id,rowid,mid);
      if(!row)return res.sendStatus(404);
      rows.push(row);
      continue;
    }
    if(type!=='space'||key.length!==2)return res.sendStatus(400);
    const f=spaceSource.file(id);
    if(!f)return res.sendStatus(404);
    const entry=db.prepare('SELECT created_at FROM space_entries WHERE id=?').get(id);
    rows.push({spaceEntry:id,msg_id:id,chat_id:f.row?.chat_id,media_category:f.info.category,
      timestamp:Math.floor(entry.created_at/1000)});
  }
  return streamArchiveZip(res,rows,'',name);
}

async function streamArchiveZip(res,rows,chat_id,zipFileName){
  let currentSource = null;
  try {
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", contentDisposition("attachment", zipFileName));
    res.setHeader("Cache-Control", "no-store");

    let clientAborted = false;
    activeExports.set(res,new Set(rows.map(r=>r.chat_id)));const abort=new AbortController();
    res.once("close", () => {
      activeExports.delete(res);abort.abort();
      clientAborted = true;
      if (currentSource) currentSource.destroy();
    });

    const distinctCats = new Set(rows.map(r => r.media_category));
    const useCategorySubdir = distinctCats.size > 1 || chat_id === "ALL";
    const usedEntryNames = new Set();
    const centralDirEntries = [];
    let offset = 0;

    const writeChunk = async (buf) => {
      if (clientAborted) return;
      offset += buf.length;
      if(offset>0xffffffff)throw Error('ZIP exceeds 4 GB. Choose a smaller period.');
      if (!res.write(buf)) {
        await once(res, "drain",{signal:abort.signal});
      }
    };

    for (const row of rows) {
      if (clientAborted) break;
      const opened = row.spaceEntry ? await openSpaceFile(row.spaceEntry)
        : await openMediaReadStream(stmtGetExistingMsg.get(row.chat_id,row.msg_id)?.media_rel_path);
      if (!opened) throw Error('Attachment unavailable; ZIP stopped.');
      if(clientAborted){opened.destroy();break;}
      currentSource = opened;

      const resolvedName = row.spaceEntry ? opened.info.name : resolveDownloadFileName({
        row,full:true,
        relPath: row.media_rel_path,
        extFromMime: row.mime_type ? mime.extension(row.mime_type) : null,
        dateParts: getISTDateParts(row.timestamp)
      });
      let baseEntry = String(resolvedName || path.posix.basename(row.media_rel_path))
        .replace(/[<>:"/\\|?*\x00-\x1F\x7F]/g, "_")
        .trim() || "attachment";
      let entryPath = useCategorySubdir
        ? `${sanitizePathSegment(row.media_category || "Files", 30)}/${baseEntry}`
        : baseEntry;
      if (chat_id === "ALL") {
        entryPath = `${sanitizePathSegment(row.chat_name || "Chat", 40)}/${entryPath}`;
      }
      if (usedEntryNames.has(entryPath)) {
        const ext = path.posix.extname(entryPath);
        const stem = entryPath.slice(0, entryPath.length - ext.length);
        const tag=identityTag(row.chat_id,row.msg_id).slice(0,10);
        let dedup = `${stem}_${tag}${ext}`;
        let counter = 2;
        while (usedEntryNames.has(dedup)) {
          dedup = `${stem}_${tag}_${counter++}${ext}`;
        }
        entryPath = dedup;
      }
      usedEntryNames.add(entryPath);

      const nameBuf = Buffer.from(entryPath, "utf8");
      const { dosDate, dosTime } = epochToDosDateTime(row.timestamp);
      const localHeaderOffset = offset;

      // PKZIP Local File Header (30 bytes + filename, flags 0x0808 = UTF-8 + streaming data descriptor, method 0 = STORE)
      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4);
      localHeader.writeUInt16LE(0x0808, 6);
      localHeader.writeUInt16LE(0, 8);
      localHeader.writeUInt16LE(dosTime, 10);
      localHeader.writeUInt16LE(dosDate, 12);
      localHeader.writeUInt32LE(0, 14);
      localHeader.writeUInt32LE(0, 18);
      localHeader.writeUInt32LE(0, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28);

      await writeChunk(localHeader);
      await writeChunk(nameBuf);

      let crc = 0;
      let fileSize = 0;
      try {
        for await (const chunk of opened.stream) {
          if (clientAborted) break;
          crc = zlib.crc32(chunk, crc);
          fileSize += chunk.length;
          await writeChunk(chunk);
        }
      } catch (e) {
        opened.destroy();
        throw e;
      }
      currentSource = null;
      if (clientAborted) break;
      if(!fileSize || row.spaceEntry && fileSize!==opened.size)throw Error('Empty attachment');

      const finalCrc = crc >>> 0;
      const dataDesc = Buffer.alloc(16);
      dataDesc.writeUInt32LE(0x08074b50, 0);
      dataDesc.writeUInt32LE(finalCrc, 4);
      dataDesc.writeUInt32LE(fileSize >>> 0, 8);
      dataDesc.writeUInt32LE(fileSize >>> 0, 12);
      await writeChunk(dataDesc);

      centralDirEntries.push({
        nameBuf,
        dosTime,
        dosDate,
        crc: finalCrc,
        size: fileSize >>> 0,
        localHeaderOffset
      });
    }

    if (!clientAborted) {
      const centralDirStart = offset;
      for (const ce of centralDirEntries) {
        const cdHeader = Buffer.alloc(46);
        cdHeader.writeUInt32LE(0x02014b50, 0);
        cdHeader.writeUInt16LE(20, 4);
        cdHeader.writeUInt16LE(20, 6);
        cdHeader.writeUInt16LE(0x0808, 8);
        cdHeader.writeUInt16LE(0, 10);
        cdHeader.writeUInt16LE(ce.dosTime, 12);
        cdHeader.writeUInt16LE(ce.dosDate, 14);
        cdHeader.writeUInt32LE(ce.crc, 16);
        cdHeader.writeUInt32LE(ce.size, 20);
        cdHeader.writeUInt32LE(ce.size, 24);
        cdHeader.writeUInt16LE(ce.nameBuf.length, 28);
        cdHeader.writeUInt16LE(0, 30);
        cdHeader.writeUInt16LE(0, 32);
        cdHeader.writeUInt16LE(0, 34);
        cdHeader.writeUInt16LE(0, 36);
        cdHeader.writeUInt32LE(0, 38);
        cdHeader.writeUInt32LE(ce.localHeaderOffset >>> 0, 42);
        await writeChunk(cdHeader);
        await writeChunk(ce.nameBuf);
      }

      const centralDirSize = offset - centralDirStart;
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(0, 4);
      eocd.writeUInt16LE(0, 6);
      eocd.writeUInt16LE(centralDirEntries.length, 8);
      eocd.writeUInt16LE(centralDirEntries.length, 10);
      eocd.writeUInt32LE(centralDirSize >>> 0, 12);
      eocd.writeUInt32LE(centralDirStart >>> 0, 16);
      eocd.writeUInt16LE(0, 20);
      await writeChunk(eocd);
      res.end();
    }
  } catch (err) {
    if (currentSource) currentSource.destroy();
    if (!res.headersSent) {
      res.removeHeader('Content-Disposition');
      res.status(502).type('text').send('ZIP incomplete: a file is unavailable or the selection is too large.');
    } else {
      res.destroy();
    }
  }
}

app.get("/api/transcript", (req, res) => {
  try {
    const { chat_id, year_month, download } = req.query;
    if (!chat_id || !year_month || !/^\d{4}-\d{2}$/.test(String(year_month))) {
      return res.status(400).send("Invalid parameters");
    }
    const chatMeta = stmtGetChat.get(String(chat_id));
    if (!chatMeta) return res.status(404).send("Chat not found");
    if(!db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND year_month=? LIMIT 1').get(chatMeta.chat_id,String(year_month)))
      return res.status(404).send('Transcript not found for this month');

    flushDirtyTranscriptsToDisk(activeSocket);
    if(db.prepare("SELECT 1 FROM archive_work WHERE kind='dirty' AND k=?").get(`${chat_id}|||${year_month}`))
      return res.status(503).send('Transcript update pending');
    const fileName = `WhatsApp Chat - ${sanitizePathSegment(chatMeta.display_name, 50)}-${year_month}.md`;
    const localPath = path.join(TRANSCRIPTS_DIR, ...chatMeta.folder_rel_path.split("/"), "Transcripts", fileName);

    if (!fs.existsSync(localPath)) {
      dirtyTranscripts.add(`${chatMeta.chat_id}|||${year_month}`);
      flushDirtyTranscriptsToDisk(activeSocket);
    }
    if (!fs.existsSync(localPath)) {
      return res.status(404).send("Transcript not found for this month");
    }

    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    if (download === "1") {
      res.setHeader("Content-Disposition", contentDisposition("attachment", fileName));
    }
    return res.sendFile(localPath);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// --- OUTBOUND WHATSAPP MESSAGING (TEXT, REPLIES, STREAMED ATTACHMENTS, NEW NUMBERS) ---
const outboundClaims=new Map();
async function ownSend(sock,jid,payload,options,commit,batch){
  const id=generateMessageIDV2(sock.user?.id),slot={chat:canon(jid)};
  const token=operations.getStore()?.key||crypto.randomUUID();
  if(!db.prepare("INSERT OR IGNORE INTO send_operations VALUES(?,?,'uncertain',?)").run(token,identityTag(id),Date.now()).changes)
    throw Object.assign(Error('Operation already submitted. Check WhatsApp before sending again.'),{statusCode:409});
  const phase=p=>db.prepare('UPDATE send_operations SET phase=? WHERE token=?').run(p,token);
  outboundClaims.set(id,slot);
  let sent;
  try{
    sent=await sock.sendMessage(jid,payload,{...options,messageId:id});
    if(!sent?.key?.id)throw Error('Missing send result');
    phase('accepted');
    const result=await commit(sent);
    if(!stmtCheckArchive.get(canon(jid),sent.key.id))throw Error('Archive not confirmed');
    phase('archived');
    return result;
  }catch(err){
    const accepted=sent?.key?.id?sent:slot.echo;
    if(!accepted)throw Object.assign(Error('Delivery uncertain. Check WhatsApp before sending again.'),{statusCode:502});
    let archived=false;
    try{
      if(!stmtCheckArchive.get(canon(jid),accepted.key.id))
        await processIncomingMessage(sock,accepted,false,true,false,false,!payload.contextInfo?.isForwarded,batch);
      archived=!!stmtCheckArchive.get(canon(jid),accepted.key.id);
      phase(archived?'archived':'accepted');
    }catch{console.warn('[Accepted send] Local archive incomplete');}
    // A resolved Baileys send is not a recipient read/delivery receipt.
    return {...accepted,ok:true,chat_id:slot.chat,msg_id:accepted.key.id,message:null,
      archivePending:!archived,accepted:true};
  }finally{outboundClaims.delete(id);}
}
function sendTextAndArchive(sock,jid,payload,options={}){return ownSend(sock,jid,payload,options,async sent=>{
  // An outgoing echo can omit contextInfo. Never route an explicit forward
  // back into a Space when the selected destination is You (Notes).
  await processIncomingMessage(sock,sent,false,true,false,false,!payload.contextInfo?.isForwarded);
  live.record(sent.key,2);scheduleQuickTranscriptFlush();return sent;
});}

let quickTranscriptTimer = null;
function scheduleQuickTranscriptFlush() {
  if (quickTranscriptTimer) clearTimeout(quickTranscriptTimer);
  quickTranscriptTimer = setTimeout(() => {
    quickTranscriptTimer = null;
    triggerTranscriptCopy(activeSocket).catch(() => {});
  }, 3500);
}

function parsePhoneInputToCandidateJid(rawPhone) {
  if (!rawPhone) return null;
  const trimmed = String(rawPhone).trim();
  const hasPlus = trimmed.startsWith("+");
  let digits = trimmed.replace(/\D/g, "");
  if (!digits) return null;

  // Handle local Indian 0-prefixed 11-digit mobile numbers (e.g. 09876543210 -> 919876543210)
  if (!hasPlus && digits.length === 11 && digits.startsWith("0")) {
    digits = `91${digits.slice(1)}`;
  } else if (!hasPlus && digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
    // Default 10-digit mobile numbers to +91 (India)
    digits = `91${digits}`;
  }

  if (digits.length < 7 || digits.length > 15) return null;
  return `${digits}@s.whatsapp.net`;
}

// onWhatsApp() checks registration but returns no LID in rc14. Resolve the
// verified PN→LID pair ahead of the first reply; never infer identity from names.
const peerLookups=new Map(),missedPeerLookups=new Map();
async function prepareOutboundPeer(sock,pn){if(!pn?.endsWith('@s.whatsapp.net')||isSelfJid(sock,pn)||botAddress(pn)||stmtGetContact.get(pn,pn,'')?.lid_jid)return pn;
  let job=peerLookups.get(pn);if(!job){if(peerLookups.size>=32||missedPeerLookups.get(pn)>Date.now())return pn;const before=stmtGetChat.get(pn)?.incarnation,started=Date.now()/1000;
    job=Promise.resolve().then(()=>sock.signalRepository?.lidMapping?.getLIDForPN?.(pn)).then(raw=>{const lid=normalizeLidJid(raw);
      if(!lid||sock!==activeSocket||mismatchedOwnPair(sock,lid,pn)||before&&stmtGetChat.get(pn)?.incarnation!==before||erasure.replay(pn,'lookup',started,true)||erasure.replay(lid,'lookup',started,true))return;
      const other=stmtGetContact.get(lid,'',lid);if(other?.pn_jid&&other.pn_jid!==pn)return;
      saveContactInfo({jid:pn,lid});scheduleLidToPnReconciliation(sock,lid,pn);
    }).catch(()=>{}).finally(()=>{peerLookups.delete(pn);if(!stmtGetContact.get(pn,pn,'')?.lid_jid){missedPeerLookups.set(pn,Date.now()+30000);if(missedPeerLookups.size>64)missedPeerLookups.delete(missedPeerLookups.keys().next().value);}});peerLookups.set(pn,job);}
  let timer;try{await Promise.race([job,new Promise(r=>{timer=setTimeout(r,1500);})]);}finally{clearTimeout(timer);}return pn;
}
async function resolveOutboundTargetJid(sock, { chat_id, phone_number }) {
  if (!sock || waConnectionStatus.state !== "open") {
    const err = new Error("WhatsApp is not currently connected. Wait a moment and try again.");
    err.statusCode = 503;
    throw err;
  }

  if (chat_id && typeof chat_id === "string") {
    const raw = chat_id.trim();
    if(!stmtGetChat.get(canon(raw))&&!stmtGetContact.get(raw,raw,raw))throw Object.assign(Error('Conversation no longer exists.'),{statusCode:404});
    if (isJidGroup(raw)) return raw;
    if (isSelfJid(sock, raw)) {
      return sock.user?.id ? jidNormalizedUser(sock.user.id) : raw;
    }
    const resolved = await resolveCanonicalUserJid(sock, raw, null);
    return prepareOutboundPeer(sock,resolved || raw);
  }

  if (phone_number) {
    const candidateJid = parsePhoneInputToCandidateJid(phone_number);
    if (!candidateJid) {
      const err = new Error("Enter a valid phone number (10-digit mobile or full country code, e.g. +919876543210).");
      err.statusCode = 400;
      throw err;
    }

    const mePn = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
    if (mePn && candidateJid === mePn) return mePn;

    const existingChat = stmtGetChat.get(candidateJid);
    if (existingChat) return prepareOutboundPeer(sock,candidateJid);

    if (typeof sock.onWhatsApp === "function") {
      const checkList = await sock.onWhatsApp(candidateJid);
      const match = Array.isArray(checkList) ? checkList[0] : null;
      if (!match?.exists) {
        const err = new Error(`Phone number +${candidateJid.split("@")[0]} is not registered on WhatsApp.`);
        err.statusCode = 400;
        throw err;
      }
      return prepareOutboundPeer(sock,jidNormalizedUser(match.jid || candidateJid));
    }
    return prepareOutboundPeer(sock,candidateJid);
  }

  const err = new Error("Missing target chat_id or phone_number.");
  err.statusCode = 400;
  throw err;
}

const stmtGetMsgForQuote = db.prepare(`
  SELECT msg_id, chat_id, sender_jid, sender_name, from_me, text_content, file_name, ${documentNameColumn}, raw_message,edited_at,msg_type
  FROM messages m
  WHERE chat_id = @chat_id AND msg_id = @msg_id
  LIMIT 1
`);

function buildQuotedMessageOption(targetJid, replyToId) {
  if (!replyToId) return { quoted: undefined, replyToId: null, replyToPreview: null };
  const row = stmtGetMsgForQuote.get({ chat_id: targetJid, msg_id: String(replyToId) });
  if (!row) return { quoted: undefined, replyToId: null, replyToPreview: null };

  let quotedMsgObj = row.edited_at && !row.file_name ? {conversation:row.text_content} : null;
  if (!quotedMsgObj && row.raw_message) {
    try {
      const parsed = JSON.parse(row.raw_message, BufferJSON.reviver);
      const norm = normalizeMessageContent(parsed);
      const mType = getContentType(norm);
      if (mType && norm?.[mType]) {
        quotedMsgObj = norm;
      }
    } catch {}
  }
  if (!quotedMsgObj) {
    quotedMsgObj = { conversation: row.text_content || row.file_name || "Message" };
  }

  const key = {
    id: row.msg_id,
    remoteJid: targetJid,
    fromMe: Boolean(row.from_me)
  };
  if (isJidGroup(targetJid) && !row.from_me && row.sender_jid) {
    key.participant = row.sender_jid;
  }

  const snippet = row.file_name
    ? `[File: ${row.document_name || row.file_name}] ${row.text_content || ""}`
    : (row.text_content || "[Media]");
  const senderLabel = row.from_me ? "Me" : (row.sender_name || "Contact");

  return {
    quoted: { key, message: quotedMsgObj },
    replyToId: row.msg_id,
    replyToPreview: `${senderLabel}: ${snippet.slice(0, 90)}`
  };
}

app.post("/api/chats/start-number", async (req, res) => {
  try {
    const { phone_number, custom_name } = req.body || {};
    const targetJid = await resolveOutboundTargetJid(activeSocket, { phone_number });
    if(res.destroyed||req.aborted)return;

    const cleanCustom = cleanDisplayString(custom_name);
    if (cleanCustom && !isSelfJid(activeSocket, targetJid)) {
      saveContactInfo({ jid: targetJid, savedName: cleanCustom });
    } else if (!isSelfJid(activeSocket, targetJid)) {
      saveContactInfo({ jid: targetJid });
    }

    const existing = stmtGetChat.get(targetJid);
    const chatMeta = await ensureChatMetadata(
      activeSocket,
      targetJid,
      null,
      cleanCustom || null,
      existing?.last_message_ts || Math.floor(Date.now() / 1000),
      existing?.last_message_preview || ""
    );

    const enriched = inbox.one(chatMeta.chat_id);

    broadcastSSE({ type: "chat_updated", chat_id: chatMeta.chat_id });
    res.json({ ok: true, chat: enriched || chatMeta });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || "Failed to start chat" });
  }
});

app.post("/api/send-text", async (req, res) => {
  try {
    const { chat_id, phone_number, text, reply_to_id, custom_name } = req.body || {};
    const cleanText = typeof text === "string" ? text.trim() : "";
    if (!cleanText) {
      return res.status(400).json({ error: "Message text cannot be empty." });
    }

    const targetJid = await resolveOutboundTargetJid(activeSocket, { chat_id, phone_number });
    if(res.destroyed||req.aborted)return;
    privateChats.checkSend(targetJid,req.body,reply_to_id);
    if (custom_name && !isJidGroup(targetJid) && !isSelfJid(activeSocket, targetJid)) {
      saveContactInfo({ jid: targetJid, savedName: cleanDisplayString(custom_name) });
    }

    const { quoted } = buildQuotedMessageOption(targetJid, reply_to_id);
    const sentMsg = await sendTextAndArchive(activeSocket,
      targetJid,
      { text: cleanText },
      quoted ? { quoted } : {}
    );


    const canonicalChatId = sentMsg.chat_id||canon(targetJid);
    let savedRow;
    try{savedRow = db.prepare(`
      SELECT ${timelineColumns} FROM messages m
      WHERE chat_id = ? AND msg_id = ?
    `).get(canonicalChatId, sentMsg.key.id);}catch{console.warn('[Accepted send] Could not refresh archived row');}

    res.json({
      ok: true,
      chat_id: canonicalChatId,
      msg_id: sentMsg.key.id,
      archivePending:!!sentMsg.archivePending||!savedRow,
      message: savedRow || null
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || "Failed to send message" });
  }
});

const MAX_OUTBOUND_MEDIA_BYTES = 100 * 1024 * 1024; // 100 MB safety cap

app.post("/api/send-media", async (req, res) => {
  const tmpUploadFile = path.join(MEDIA_TMP_DIR, `outbound_${crypto.randomUUID()}.bin`);
  try {
    const chatIdParam = req.query.chat_id ? String(req.query.chat_id) : "";
    const phoneParam = req.query.phone_number ? String(req.query.phone_number) : "";
    const rawOrigName = String(req.query.file_name || "attachment").replace(/[\x00-\x1F]/g, "").trim() || "attachment";
    const caption = typeof req.query.caption === "string" ? req.query.caption.trim() : "";
    const batch=req.get('X-Archive-Album');
    if (batch!==undefined && !/^[a-f0-9]{32}$/.test(batch)) return res.sendStatus(400);
    const replyToIdParam = req.query.reply_to_id ? String(req.query.reply_to_id) : "";
    const sendAs = String(req.query.send_as || "auto");

    const targetJid = await resolveOutboundTargetJid(activeSocket, {
      chat_id: chatIdParam,
      phone_number: phoneParam
    });

    // Stream raw request body directly to disk (< 1 MB RAM on 1 GB VM)
    let receivedBytes = 0;
    const upload = await fs.promises.open(tmpUploadFile, 'wx', 0o600);
    try {
      for await (const chunk of req) {
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_OUTBOUND_MEDIA_BYTES) {
          throw Object.assign(new Error("Attachment exceeds the 100 MB limit."), {statusCode:413});
        }
        await upload.writeFile(chunk);
      }
    } finally { await upload.close(); }

    if (receivedBytes === 0) {
      const err = new Error("Uploaded file is empty.");
      err.statusCode = 400;
      throw err;
    }

    const headerType = String(req.headers["x-file-mime"] || req.headers["content-type"] || "").split(";")[0].trim();
    const guessedMime = mime.lookup(rawOrigName) || "application/octet-stream";
    const mimeType = (headerType && headerType !== "application/octet-stream") ? headerType : guessedMime;

    let origFileName = rawOrigName;
    if (!origFileName.includes(".")) {
      const extFromMime = mime.extension(mimeType);
      if (extFromMime) origFileName = `${origFileName}.${extFromMime === "jpeg" ? "jpg" : extFromMime}`;
    }

    if(res.destroyed||req.aborted)return;
    privateChats.checkSend(targetJid,req.query,replyToIdParam);
    const result = await sendArchivedFile({targetJid,tmpUploadFile,origFileName,mimeType,caption,replyToIdParam,sendAs,batch});
    res.json({ok:true,chat_id:result.chat_id,msg_id:result.msg_id,message:result.message,archivePending:!!result.archivePending});
  } catch (err) {
    res.status(err.statusCode || 500).json({error:err.message || 'Failed to send attachment'});
  } finally {await fs.promises.rm(tmpUploadFile,{force:true}).catch(()=>{});}
});

async function sendArchivedFile({targetJid,tmpUploadFile,origFileName,mimeType,caption,replyToIdParam,sendAs,forwarded=false,batch}) {
    const forceDoc = sendAs === "document";
    let contentType;
    let mediaCategory;
    let waPayload;

    if (sendAs === 'sticker') {
      contentType='stickerMessage'; mediaCategory='Stickers'; waPayload={sticker:{url:tmpUploadFile},mimetype:mimeType};
    } else if (!forceDoc && mimeType.startsWith("image/") && !mimeType.includes("svg")) {
      contentType = "imageMessage";
      mediaCategory = "Photos";
      waPayload = { image: { url: tmpUploadFile }, mimetype: mimeType, caption: caption || undefined };
    } else if (!forceDoc && mimeType.startsWith("video/")) {
      contentType = "videoMessage";
      mediaCategory = "Videos";
      waPayload = { video: { url: tmpUploadFile }, mimetype: mimeType, caption: caption || undefined };
    } else if (!forceDoc && mimeType.startsWith("audio/") && !caption) {
      contentType = "audioMessage";
      mediaCategory = sendAs==='voice' ? 'Voice Notes' : 'Audio';
      waPayload = { audio: { url: tmpUploadFile }, mimetype: mimeType, ptt: sendAs==='voice' };
    } else {
      contentType = "documentMessage";
      mediaCategory = "Documents";
      waPayload = {
        document: { url: tmpUploadFile },
        fileName: origFileName,
        mimetype: mimeType,
        caption: caption || undefined
      };
    }

    if (forwarded) waPayload.contextInfo={isForwarded:true,forwardingScore:1};
    const { quoted, replyToId, replyToPreview } = buildQuotedMessageOption(targetJid, replyToIdParam);
    const sendingSocket=activeSocket;
    return ownSend(sendingSocket,targetJid,waPayload,quoted?{quoted}:{},async sentMsg=>{
    live.record(sentMsg.key,2);

    // Immediately archive locally into MEDIA_OUTBOX_DIR + SQLite with media_status = 'saved'
    // (avoids unnecessary re-download from WhatsApp servers and makes attachment viewable at 0ms!)
    const isGroup = isJidGroup(targetJid);
    const dateParts = getISTDateParts(sentMsg?.messageTimestamp || Math.floor(Date.now() / 1000));
    const previewText = caption || `[${mediaCategory}]`;
    const snapshot = await ensureChatMetadata(
      sendingSocket,
      targetJid,
      null,
      null,
      dateParts.epochSeconds,
      previewText
    );
    const chatMeta=currentArchiveChat(snapshot,stmtGetChat);
    if (!chatMeta) throw Error('Chat changed after sending. Check the archive before retrying.');

    const senderJid = sendingSocket?.user?.id ? jidNormalizedUser(sendingSocket.user.id) : "me";
    const senderName = sanitizePathSegment(sendingSocket?.user?.name || "Me", 40);
    const { content: sentContent } = unwrapArchiveContent(sentMsg.message);
    const sentMediaObj = sentContent?.[contentType] || { fileName: origFileName, mimetype: mimeType, caption };

    const built = buildMediaFileNameAndRelPath({
      chatMeta,
      isGroup,
      fromMe: true,
      senderName,
      mediaCategory,
      contentType,
      mediaObj: { ...sentMediaObj, fileName: origFileName, mimetype: mimeType },
      textContent: caption,
      targetMsgId: sentMsg.key.id,
      dateParts
    });

    const localOutboxFile = path.join(MEDIA_OUTBOX_DIR, ...built.mediaRelPath.split("/"));
    fs.mkdirSync(path.dirname(localOutboxFile), { recursive: true });
    publish(tmpUploadFile,localOutboxFile);

    archiveInsert({
      msg_id: sentMsg.key.id,
      chat_id: chatMeta.chat_id,
      year_month: dateParts.yearMonth,
      sender_jid: senderJid,
      sender_name: senderName,
      from_me: 1,
      timestamp: dateParts.epochSeconds,
      msg_type: contentType,
      media_category: mediaCategory,
      media_status: "saved",
      text_content: caption,
      reply_to_id: replyToId,
      reply_to_preview: replyToPreview,
      media_rel_path: built.mediaRelPath,
      file_name: built.finalFileName,
      mime_type: mimeType,
      raw_message: JSON.stringify(sentContent || sentMsg.message || {}, BufferJSON.replacer)
    },chatMeta.display_name,sentMsg.key,false,false,noteEvent(sendingSocket,sentMsg,chatMeta,!forwarded,null,batch));

    dirtyTranscripts.add(`${chatMeta.chat_id}|||${dateParts.yearMonth}`);
    triggerMediaCopy();
    scheduleQuickTranscriptFlush();
    broadcastSSE({
      type: "new_message",
      chat_id: chatMeta.chat_id,
      msg_id: sentMsg.key.id
    });

    const savedRow = db.prepare(`
      SELECT rowid AS _rowid, msg_id, chat_id, year_month, sender_name, from_me, timestamp, msg_type,
             media_category, media_status, text_content, reply_to_id, reply_to_preview,
             media_rel_path, file_name, mime_type, drive_file_id
      FROM messages
      WHERE chat_id = ? AND msg_id = ?
    `).get(chatMeta.chat_id, sentMsg.key.id);

    return {ok:true,chat_id:chatMeta.chat_id,msg_id:sentMsg.key.id,message:savedRow||null};
    },batch);
}

// A single explicitly selected recipient. Re-upload the archived bytes rather than
// forwarding an old WhatsApp CDN reference which may have expired months ago.
let forwardBusy=false;
const forwardRow=db.prepare('SELECT * FROM messages WHERE chat_id=? AND msg_id=?');
const eligibleForForward=r=>r && (r.media_category ? r.media_status==='saved' && /^(Chats|Groups)\/[^/]+\/Media\//.test(r.media_rel_path||'') && !r.media_rel_path.split('/').some(s=>s==='.'||s==='..') : !!r.text_content);
const forwardError=(statusCode,message)=>Object.assign(new Error(message),{statusCode});
const knownDestination=id=>stmtGetChat.get(id)||stmtGetContact.get(id,id,id);
async function forwardRecipient(destination) {
  const sock=connected();
  if (!sock) throw forwardError(503,'WhatsApp is disconnected.');
  if (destination.includes('@')) {
    if (!knownDestination(destination)) throw forwardError(404,'Destination contact not found.');
    return resolveOutboundTargetJid(sock,{chat_id:destination});
  }
  let jid;
  try { jid=await verifyForwardPhone(sock,destination); }
  catch (err) { throw forwardError(422,err.message); }
  if (connected()!==sock) throw forwardError(503,'WhatsApp reconnected. Please try again.');
  return prepareOutboundPeer(sock,jid);
}
app.get('/api/forward-targets',(req,res)=>{
  res.set('Cache-Control','no-store');
  const raw=String(req.query.q||'').trim();
  const q=raw.toLowerCase().slice(0,120);
  if(req.query.scope==='chats'){
    const rows=db.prepare(`SELECT chat_id AS id,display_name AS name,phone_number AS phone,is_group,incarnation
      FROM chats WHERE instr(lower(display_name),?) OR instr(coalesce(phone_number,''),?)
      ORDER BY last_message_ts DESC,display_name COLLATE NOCASE LIMIT 80`).all(q,q);
    return res.json(rows);
  }
  const rows=db.prepare(`WITH targets AS (
    SELECT chat_id AS id,display_name AS name,phone_number AS phone,is_group,last_message_ts AS recent FROM chats
    UNION ALL
    SELECT COALESCE(t.pn_jid,t.lid_jid),COALESCE(t.saved_name,t.push_name,t.phone_number,t.id),t.phone_number,0,0
    FROM contacts t WHERE (t.saved_name IS NOT NULL OR t.push_name IS NOT NULL OR t.phone_number IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM chats c WHERE c.chat_id=COALESCE(t.pn_jid,t.lid_jid))
  ) SELECT id,name,phone,is_group FROM targets WHERE id IS NOT NULL AND
    (instr(lower(name),?) OR instr(COALESCE(phone,''),?)) ORDER BY recent DESC,name COLLATE NOCASE LIMIT 80`)
    .all(q,q);
  const phone=forwardPhone(raw);
  if (phone && !rows.some(row=>row.id===phone.slice(1)+'@s.whatsapp.net')) {
    rows.unshift({id:phone,phone,newNumber:true});
  }
  res.json(rows);
});
app.post('/api/forward', async(req,res)=>{
  if (!req.is('application/json') || req.get('X-Archive-Action')!=='forward') return res.sendStatus(403);
  const {source, id, destination}=req.body||{};
  if (![source,id,destination].every(x=>typeof x==='string' && x.length>0 && x.length<=180)) return res.sendStatus(400);
  const row=forwardRow.get(source,id);
  if (!row) return res.status(404).json({error:'Source message not found.'});
  if (forwardBusy) return res.status(429).json({error:'Another forward is in progress. Try again shortly.'});
  forwardBusy=true;
  try {
    const jid=await forwardRecipient(destination);
    return res.json(await forwardItem(forwardRow.get(source,id),jid));
  } catch(err){return res.status(err.statusCode||502).json({error:err.message||'Forward failed.'});}
  finally {forwardBusy=false;}
});

async function forwardFile(opened,jid,{name,mime:type,category},caption,check,expected){
  if (!opened) throw forwardError(404,'The archived file could not be opened.');
  const temp=path.join(MEDIA_TMP_DIR,`forward_${crypto.randomUUID()}`);
  try {
    const hash=expected?.sha256 && crypto.createHash('sha256');
    let size=0;
    await pipeline(opened.stream,async function*(stream){
      for await(const chunk of stream){
        size+=chunk.length;
        if(size>MAX_OUTBOUND_MEDIA_BYTES)throw forwardError(413,'File exceeds the 100 MB send limit.');
        if(hash)hash.update(chunk);
        yield chunk;
      }
    },fs.createWriteStream(temp,{flags:'wx',mode:0o600}));
    if(!size || (expected && (size!==opened.size || (expected.size && size!==expected.size) ||
        (hash && hash.digest('base64')!==expected.sha256))))throw forwardError(409,'Attachment incomplete or changed.');
    check();
    const result=await sendArchivedFile({targetJid:jid,tmpUploadFile:temp,origFileName:name,
      mimeType:type||mime.lookup(name)||'application/octet-stream',caption,forwarded:true,
      sendAs:({Documents:'document',Stickers:'sticker','Voice Notes':'voice'})[category]||'auto'});
    return {ok:true,msg_id:result.msg_id,chat_id:result.chat_id};
  } finally {opened.destroy();await fs.promises.rm(temp,{force:true}).catch(()=>{});}
}
async function forwardText(sock,jid,text){
  const sent=await sendTextAndArchive(sock,jid,{text,linkPreview:null,contextInfo:{isForwarded:true,forwardingScore:1}});
  return {ok:true,msg_id:sent.key.id,chat_id:jid};
}
async function forwardItem(row,jid){
  if(!eligibleForForward(row)) throw forwardError(409,'Message or archived attachment is no longer available.');
  const sock=connected();
  if(!sock) throw forwardError(503,'WhatsApp is disconnected.');
  if(!row.media_category)return forwardText(sock,jid,row.text_content);
  // Avoid including the source chat/participant in the recipient's filename.
  const orig=extractRawFileName(row.raw_message);
  const name=path.basename(orig || `Attachment${path.extname(row.file_name||'')}`).replace(/[\x00-\x1f\x7f]/g,'_');
  return forwardFile(await openMediaReadStream(row.media_rel_path),jid,
    {name,mime:row.mime_type,category:row.media_category},row.text_content||'',()=>{
      if(connected()!==sock)throw forwardError(503,'WhatsApp reconnected. Check the destination.');
    });
}

// The browser chooses one recipient once. Only one file is streamed at a time;
// a lost HTTP response or status check must never resubmit a completed item.
const forwardJobs=new Map();
const jobState=j=>({state:j.state,total:j.ids.length,done:j.done,sent:j.ids.slice(0,j.done),error:j.error,recipientError:j.recipientError});
const entryForForward=db.prepare('SELECT * FROM space_entries WHERE space_id=? AND id=?');
function readForForward(space,id,revision){
  const row=entryForForward.get(space,id);
  const e=row && spaceDetail(row);
  if(!e || !e.forwardKey || e.forwardKey!==revision)
    throw forwardError(409,'An entry changed or is unavailable. Reopen the space and check your selection.');
  return spaceForwardContent(e);
}
app.post('/api/forward-batch',(req,res)=>forwardBatch(req,res,false));
app.post('/api/forward-space',(req,res)=>forwardBatch(req,res,true));
function forwardBatch(req,res,space){
  if (!req.is('application/json') || req.get('X-Archive-Action')!==(space?'forward-space':'forward'))return res.sendStatus(403);
  const body=req.body||{};
  const {ids,destination,key,revisions,incarnation}=body;
  const source=space?body.space_id:body.source;
  const valid=x=>typeof x==='string' && x.length>0 && x.length<=180;
  if(!valid(source)||!valid(destination)||typeof key!=='string'||!/^[0-9a-f]{32}$/.test(key)||!Array.isArray(ids)||!ids.length||ids.length>50||!ids.every(valid)||new Set(ids).size!==ids.length)return res.status(400).json({error:'Choose 1–50 distinct messages and a recipient.'});
  if(space && (Object.keys(body).some(k=>!['space_id','ids','destination','key','revisions','incarnation'].includes(k)) ||
    !valid(incarnation)||!Array.isArray(revisions)||revisions.length!==ids.length||
    !revisions.every(v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v))))
    return res.status(400).json({error:'Select current entries and one WhatsApp conversation.'});
  for(const [k,j] of forwardJobs)if(j.state!=='sending' && Date.now()-j.updated>1800000)forwardJobs.delete(k);
  const signature=JSON.stringify(space?['space',source,destination,incarnation,ids,revisions]:[source,destination,ids]);
  const previous=forwardJobs.get(key);
  if(previous)return previous.signature===signature?res.json(jobState(previous)):res.status(409).json({error:'Forward request already used.'});
  if(forwardBusy)return res.status(429).json({error:'Another forward is in progress. Try again shortly.'});
  const sock=connected();
  if(!sock)return res.status(503).json({error:'WhatsApp is disconnected.'});
  let ordered,send;
  if(space){
    const current=()=>connected()===sock && stmtGetChat.get(destination)?.incarnation===incarnation;
    if(!current())return res.status(409).json({error:'Recipient changed. Choose the chat or group again.'});
    const revision=new Map(ids.map((id,i)=>[id,revisions[i]]));
    ordered=db.prepare(`SELECT id FROM space_entries WHERE space_id=? AND id IN (SELECT value FROM json_each(?))
      ORDER BY created_at,id`).pluck().all(source,JSON.stringify(ids));
    const read=id=>readForForward(source,id,revision.get(id));
    try{
      if(ordered.length!==ids.length)throw forwardError(409,'Missing entry.');
      ordered.forEach(read);
    }catch{return res.status(409).json({error:'An entry changed or is unavailable. Nothing was forwarded.'});}
    send=async(id,jid)=>{
      const check=()=>{
        if(!current() || jid!==canon(destination))throw forwardError(409,'Connection or recipient changed.');
        return read(id);
      };
      const {text,file}=check();
      if(!file)return forwardText(sock,jid,text);
      const expected=spaceSource.fileChecks(id);
      return forwardFile(await openSpaceFile(id),jid,file,text,check,expected);
    };
  }else{
    const rows=db.prepare('SELECT msg_id,text_content,media_category,media_status,media_rel_path FROM messages WHERE chat_id=? AND msg_id IN (SELECT value FROM json_each(?)) ORDER BY timestamp,rowid').all(source,JSON.stringify(ids));
    if(rows.length!==ids.length||!rows.every(eligibleForForward))return res.status(409).json({error:'Selection contains missing messages or unavailable attachments. Nothing was forwarded.'});
    ordered=rows.map(r=>r.msg_id);
    send=(id,jid)=>forwardItem(forwardRow.get(source,id),jid);
  }
  const j={ids:ordered,done:0,state:'sending',signature,updated:Date.now()};
  if(forwardJobs.size>=32)forwardJobs.delete(forwardJobs.keys().next().value);
  forwardJobs.set(key,j);forwardBusy=true;res.status(202).json(jobState(j));
  (async()=>{try{
      let jid;
      try { jid=await forwardRecipient(destination); }
      catch(err) { j.recipientError=true; throw err; }
      for(const id of j.ids){
        await operations.run({key:`${key}:${j.done}`},()=>send(id,jid));
        j.done++;
      }
      j.state='complete';
    }
    catch(e){j.state='stopped';j.error=space&&!e.statusCode?'Forward failed. Check the entry and connection.':e.message||'Forward failed.';}
    finally{j.updated=Date.now();forwardBusy=false;}})();
}
app.get('/api/forward-batch/:key',(req,res)=>{
  res.set('Cache-Control','no-store');const j=forwardJobs.get(req.params.key);return j?res.json(jobState(j)):res.sendStatus(404);
});

app.post("/api/actions/backup", async (req, res) => {
  if (dbBackupRunning) {
    return res.json({ ok: true, running: true, message: "Backup is already in progress." });
  }
  backupSqliteDatabaseToDrive(true).catch(() => {});
  res.json({ ok: true, running: true, message: "Database & session backup started in background." });
});

app.post("/api/actions/reconcile", async (req, res) => {
  reconcileAllChatsAndFolders(activeSocket).catch(() => {});
  res.json({ ok: true, message: "Chat & folder reconciliation queued." });
});

// Secure media streaming proxy with XSS execution & path-traversal protection
const RESOLVED_OUTBOX_ROOT = path.resolve(MEDIA_OUTBOX_DIR);
db.exec('CREATE INDEX IF NOT EXISTS idx_archived_media_path ON messages(media_rel_path) WHERE media_rel_path IS NOT NULL');
const archivedMedia = db.prepare("SELECT msg_id, chat_id, media_category, file_name, mime_type, timestamp, raw_message FROM messages WHERE media_rel_path=? AND media_status='saved' LIMIT 1");

app.get("/api/media", (req, res) => {
  let relPath = req.query.path;
  if(req.query.mid!==undefined||req.query.chat!==undefined){
    const {mid,chat}=req.query;
    if(typeof mid!=='string'||typeof chat!=='string'||mid.length>180||chat.length>180)return res.sendStatus(400);
    relPath=stmtGetExistingMsg.get(chat,mid)?.media_rel_path;
  }
  const forceDownload = req.query.download === "1";
  const mediaRow = validMedia(relPath)
    ? archivedMedia.get(relPath)
    : null;
  if (!mediaRow) {
    return res.status(400).send("Invalid path");
  }

  // WhatsApp embeds a small JPEG in many photo messages. Only use it for
  // explicit inline thumbnails, never lightbox, ZIP, range or download reads.
  if(req.query.thumb==='1'&&!forceDownload&&!req.headers.range&&mediaRow.media_category==='Photos'){
    try{
      const thumb=unwrap(JSON.parse(mediaRow.raw_message))?.imageMessage?.jpegThumbnail;
      if(typeof thumb==='string'&&thumb.length<65536&&thumb.startsWith('/9j/')){
        const bytes=Buffer.from(thumb,'base64');
        if(bytes.length>32&&bytes.readUInt16BE(bytes.length-2)===0xffd9){
          return res.set('Content-Security-Policy',"sandbox; default-src 'none'").type('image/jpeg').send(bytes);
        }
      }
    }catch{} // Older messages can lack a usable thumbnail. Serve the original.
  }

  const paths=[relPath,...storage.alternatives(relPath)];
  const localCandidate = path.resolve(MEDIA_OUTBOX_DIR,paths.find(p=>fs.existsSync(path.join(MEDIA_OUTBOX_DIR,p)))||relPath);
  if (!localCandidate.startsWith(RESOLVED_OUTBOX_ROOT + path.sep)) {
    return res.status(400).send("Invalid path");
  }

  const ext = path.extname(relPath).toLowerCase();
  const mimeLower = (mediaRow.mime_type || mime.lookup(relPath) || "").toLowerCase();
  const isDangerous = ext === ".html" || ext === ".htm" || ext === ".svg" || ext === ".xhtml" || ext === ".xml" || mimeLower.includes("html") || mimeLower.includes("svg") || mimeLower.includes("javascript");

  const downloadName = resolveDownloadFileName({
    row: mediaRow,full:true,
    relPath,
    extFromMime: mediaRow.mime_type ? mime.extension(mediaRow.mime_type) : null,
    dateParts: getISTDateParts(mediaRow.timestamp)
  });
  const cdHeader = contentDisposition(isDangerous || forceDownload ? "attachment" : "inline", downloadName);
  res.set('Content-Security-Policy',"sandbox; default-src 'none'; media-src 'self'; img-src 'self'");

  // Recheck the live saved record and hash before any cache hit. Downloads,
  // exports and Range requests always follow the normal file/Drive path.
  let photoHash;
  if(!isDangerous&&!forceDownload&&!req.headers.range&&req.method==='GET'&&
     mediaRow.media_category==='Photos'&&['image/jpeg','image/png'].includes(mimeLower)){
    try{photoHash=unwrap(JSON.parse(mediaRow.raw_message))?.imageMessage?.fileSha256;}catch{}
    if(typeof photoHash!=='string'||photoHash.length!==44)photoHash=null;
    const key=photoKey(mediaRow.chat_id,mediaRow.msg_id),hit=photoBytes.get(key);
    if(photoHash&&hit?.bytes&&hit.hash===photoHash&&hit.until>Date.now()){
      photoBytes.delete(key);photoBytes.set(key,hit);
      return res.set('Content-Disposition',cdHeader).type(mimeLower).send(hit.bytes);
    }
  }

  if (fs.existsSync(localCandidate)) {
    res.setHeader("Content-Disposition", cdHeader);
    if (isDangerous) {
      res.setHeader("Content-Security-Policy", "default-src 'none'");
      res.setHeader("X-Content-Type-Options", "nosniff");
    }
    return res.sendFile(localCandidate);
  }

  function proxy(){
  const encodedPath = safeEncodePathSegments(paths.shift());
  const targetUrl = new URL(`${RCLONE_SERVE_URL}/${encodedPath}`);

  const proxyHeaders = {};
  if (req.headers.range) proxyHeaders.range = req.headers.range;

  const proxyReq = http.request(targetUrl, { headers: proxyHeaders }, (proxyRes) => {
    const status = proxyRes.statusCode || 200;
    if(status===404&&paths.length&&!res.destroyed){proxyRes.resume();return proxy();}
    if(status>=300&&status!==416||proxyRes.headers['content-length']==='0'){
      proxyRes.resume();
      return res.status(status===404?404:502).type('text').send('Attachment unavailable. Refresh the chat or retry later.');
    }
    const outHeaders = { ...proxyRes.headers };
    if (status >= 200 && status < 300) {
      delete outHeaders["Content-Disposition"];
      outHeaders["content-disposition"] = cdHeader;
      if (isDangerous) {
        outHeaders["content-security-policy"] = "default-src 'none'";
        outHeaders["x-content-type-options"] = "nosniff";
      }
    }
    res.writeHead(status, outHeaders);
    proxyRes.once("error", () => res.destroy());
    const length=Number(proxyRes.headers['content-length']);
    if(photoHash&&status===200&&!proxyRes.headers['content-range'])
      capturePhoto(proxyRes,length,mediaRow.chat_id,mediaRow.msg_id,photoHash);
    proxyRes.pipe(res);
  });

  res.on("close", () => {
    if (!res.writableEnded) proxyReq.destroy();
  });
  proxyReq.on("error", (err) => {
    if (!res.headersSent) res.status(502).send(`Rclone media server unreachable: ${err.message}`);
  });
  proxyReq.setTimeout(45000,()=>proxyReq.destroy(Error('Media timeout')));
  proxyReq.end();
  }
  proxy();
});

// --- GRACEFUL SHUTDOWN ---
async function handleShutdown(signal) {
  if(stopping)return;
  stopping=true;
  cancelReconnect();
  httpServer.close();
  for(const r of sseClients)r.end();
  for(const m of activeMedia)m.cancel.abort();
  const deadline=Date.now()+25000;
  while(Date.now()<deadline&&(outboundRequests||outboundClaims.size||forwardBusy||changes.busy()||activeDownloads||dbBackupRunning))
    await new Promise(r=>setTimeout(r,100));
  await Promise.race([reconcileChain,new Promise(r=>setTimeout(r,Math.max(0,deadline-Date.now())))]);
  console.log(`\nReceived ${signal}. Flushing dirty transcripts & closing SQLite...`);
  try {
    flushDirtyTranscriptsToDisk(activeSocket);
    db.close();
  } catch (err) {
    console.error("Shutdown error:", err.message);
  }
  process.exit(0);
}
process.on("SIGTERM", () => handleShutdown("SIGTERM"));
process.on("SIGINT", () => handleShutdown("SIGINT"));

const listenHost = process.env.WA_SKIP_SOCKET === "1" ? "127.0.0.1" : "0.0.0.0";
const httpServer = app.listen(PORT, listenHost, () => {
  console.log(`🌐 Interactive WhatsApp Archive UI running on http://${listenHost}:${httpServer.address().port}`);
  if (process.env.WA_SKIP_SOCKET !== "1") {
    setTimeout(checkGroupExpiry,15000).unref();
    setInterval(checkGroupExpiry,15*60000).unref();
    restoreRecentPreviews().catch(()=>{});
    if(driveRemote)scheduleWorker('inventory',refreshInventory);
    connectOnce();
  }
});
