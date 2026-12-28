// Use the same engine as the service (older distro SQLite may not read newer FTS5 indexes).
const DB = require('better-sqlite3');
const fs = require('node:fs');
const file = process.argv[2];
if (fs.statSync(file).size < 512) throw Error('Missing or empty archive database');
const db = new DB(file, { readonly: true, fileMustExist: true });
try {
  const checks = db.pragma('integrity_check');
  if (checks.length !== 1 || checks[0].integrity_check !== 'ok') throw Error('SQLite integrity_check failed');
  for (const sql of [
    'SELECT chat_id,display_name,phone_number,folder_rel_path,is_group,last_message_ts,last_message_preview FROM chats LIMIT 0',
    'SELECT msg_id,chat_id,year_month,sender_jid,sender_name,from_me,timestamp,msg_type,media_category,media_status,text_content,reply_to_id,reply_to_preview,media_rel_path,file_name,mime_type,raw_message FROM messages LIMIT 0',
    'SELECT id,pn_jid,lid_jid,phone_number,saved_name,push_name FROM contacts LIMIT 0',
    "SELECT msg_id,chat_id,text_content FROM messages_fts WHERE messages_fts MATCH 'waarchivevalidation' LIMIT 1",
  ]) db.prepare(sql).all();
  require("../spaces.js").validateSpaces(db, true);
  require("../chat-private.js").validateChatPrivacy(db, true);
  require("../search-index.js").validateUnifiedIndex(db, true);
  console.log('Validated archive database and FTS5 index.');
} finally { db.close(); }
