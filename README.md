# WhatsApp AI Backup System & Interactive Web Archive

A low-memory WhatsApp archiver for Linux VMs, backed by Google Drive and accessible through a private web UI.

## Live deployment and project repository

**GCP is the only running WhatsApp writer.** The GCP `e2-micro` in `us-east1-b` runs the archive from `/opt/wa-archiver`. Confirm the target with `tailscale ip -4` before deploying; the GCP and Azure hosts have the same OS hostname. Keep the Azure fallback stopped and disabled, with its original data intact.

**`gdrive:WhatsApp-Archive/_System_Project` is the VM project repository.** Its local deployment copy is `~/kit` on GCP. For each update, compare the live files, kit and Drive first, preserve rollback copies, test the changes, and update the kit with the verified deployed files. Include the documentation, tests and any changes to the installer, dependency lockfile or systemd services. Copy only the intended project changes to Drive and verify the complete repository:

```bash
/opt/wa-archiver/runtime/bin/rclone check "$HOME/kit" gdrive:WhatsApp-Archive/_System_Project \
  --exclude '/auth_info/**' --exclude '/rclone/**' --checkers 2
```

Resolve differences before marking the update complete. Leave the legacy `auth_info/` and `rclone/` directories alone. The current database and paired WhatsApp session belong in `_System_Backup`.

---

## 🌟 Architecture & Cost Optimization

- **Outbound connectivity**: GCP uses an ephemeral external IPv4 address on the Standard network tier.
- **Private access**: Use Tailscale SSH and Tailscale Serve HTTPS. Public SSH, application and media ports stay closed. The rclone media service listens on loopback.
- **Low RAM Footprint**: Single Node.js process + Baileys v7 + SQLite WAL on a 1 GB Linux instance. The service limits glibc arenas and uses a 2 MiB V8 semi-space while keeping the 384 MiB old-space ceiling. Resident memory varies with traffic and background work.
- **Dual-Layer Storage**: Text and search index (FTS5) are stored locally in SQLite; media is buffered for 30 minutes locally and migrated to Google Drive automatically via Rclone.
- **Gemini / AI-Optimized Transcripts**: Every message carries its full ISO timestamp (`[YYYY-MM-DD HH:MM:SS]`) so RAG chunking never loses date context, and every saved attachment embeds a permanent clickable Google Drive File ID link (`https://drive.google.com/file/d/<ID>/view`).
- **Mobile + Desktop Web Vault & Messenger**: Responsive `100dvh` UI with full outbound WhatsApp messaging (text, quoted replies, multi-file attachments, clipboard screenshot paste, drag-and-drop, and messaging new phone numbers), advanced multi-filter search, photo Lightbox with `±90°` rotation & zoom, monthly `.md` transcript viewer, and zero-RAM-bloat streaming `.zip` bulk media downloads.

---

## Recovery and health checks

Use the System & Backup dialog or `GET /api/status` on loopback or Tailscale. Tailnet access is account access: restrict TCP 3000 in the tailnet policy. The service checks its local interface and browser origins. It has no separate web login. Never include `auth_info`, `rclone`, the database or temporary media in a source export.

New attachments use readable labels and a 96-bit tag from the chat and message IDs. Older six-character labels remain valid. The browser resolves a saved attachment by its message IDs; path-only links are still supported. Local outbox files stay until a checksum check passes and they age past 30 minutes. Unmatched files are retained. Inspect `outbox.unknown`, `storagePending` and `transcriptPending` if sync stalls. A persistent destination conflict requires manual verification; don't delete either side to force a retry.

The inbox loads 250 messages per page. It prioritizes visible originals and uses up to two spare fetch slots for nearby photos after the chat settles. Data Saver and 2G disable this extra look-ahead. Recently received photos can include an uncropped, display-sized preview from the verified local file while the full original loads. The optional Sharp codec processes one preview at a time with its operation cache off. The server keeps only the preview for local arrivals (30 minutes), and can reuse verified Drive originals up to 1 MiB each for 15 minutes. Both share an 8 MiB / 96-entry RAM limit. Copies in progress from Drive have a separate 2 MiB budget; excess requests stream normally. No additional media is written to disk or backups. Direct downloads, range reads and ZIPs still use the original storage path.

**Connection recovery:** The systemd service gives Node's dual-address TCP attempts 4 seconds instead of 250 ms, allowing retransmission before falling back to an unreachable IPv6 route on an IPv4-only VM. Short network interruptions (408/428) retry first at 3–5 seconds and 10–12 seconds, then every 28–30 seconds. After 10 minutes of continuous failure the delay increases in stages to five minutes. Other errors keep a separate backoff; three consecutive 405 responses trigger a 30–60 minute cooldown. Logout stops automatic retries. Each socket releases its key-cache timer on exit. The journal reports the retry wait and a sanitized reason. `GET /api/status` includes the latest incident since process startup in `lastDisconnect` and current process/cache measurements in `memory`. Array buffers are included in external memory; these counters are not additive. No history or extra monitoring service is retained.

Switching tabs keeps up to eight recent first pages in this tab's memory for up to 15 minutes (384 Ki characters per page). Reopening a page older than 30 seconds displays it first and rechecks it at low priority. Changed chats are invalidated by live events. Going offline, freezing, leaving the page or losing the live feed clears the cache. No message pages are stored on disk.

Download attempts persist, with increasing delays and an eight-attempt budget. `downloadsStopped` flags exhausted work. Pending moves automatically resume; a delete can be retried after a move finishes. `archive_work`, `storage_jobs` and `participant_work` are part of the database backup. Keep the existing local data directory for upgrades. A Drive backup cannot recover local attachments still waiting for their first upload.

The last full backup timestamp advances only after both database copies and the auth bundle are verified. `backup.database` and `backup.session` describe the latest attempt. A submitted send and a confirmed archive insert are separate events. Check WhatsApp before manually resending an uncertain message. The service records operation tokens but never replays sends.

WhatsApp dual-upload videos share one player in chat, search and Files Vault. The browser chooses HD when supported and falls back to the compatible version if HEVC is unavailable or opens as audio only. Both downloads are available. Grouping is display-only: the archive retains both message IDs, original files and transcript links, without transcoding. Older uploads without a parent key require complementary WhatsApp video markers and an unambiguous match; timestamps alone never group videos.

WhatsApp can also send a standard and an HD file for a single photo. Chat, search and Files Vault show a verified pair as one photo. Scrolling uses the standard image, and chat refreshes keep it on screen. If the standard image fails, the app retries once, then shows a smaller preview if available or offers **Tap to open HD**. Opening the viewer or downloading the photo requests HD. The viewer shows a loaded preview immediately and preserves zoom and rotation when HD is ready. If HD fails, the preview stays visible; reopen to retry.

The archive keeps both files, message IDs and transcript links. File counts and full exports can therefore include both versions. Older pairs require WhatsApp's standard/HD markers, a unique matching thumbnail, compatible dimensions and the same sender and conversation. Ambiguous pairs stay separate.

## Private Spaces release candidate

Choose **Spaces** between Groups and Files Vault. Open **Inbox** or choose **New space**. On a phone, Back returns to the list. A private space works with WhatsApp disconnected. Anyone with archive access can read it. Saving here uses only the archive. **You (Notes)** remains a WhatsApp conversation.

- **Search spaces and entries** filters the Spaces list by name, hashtag or saved content. Choose **Archived** to search archived spaces. Each matching space appears once. Choose **View matching entries** to see highlighted results inside it. On a phone, Back keeps the search. Clear the list search with ✕ or Escape. Inbox stays above pinned spaces as you scroll and appears in search when it matches.
- Write a note and choose **Save**. Shift+Enter inserts a line break. Use the entry’s three-dot button to reply, copy text or a link, pin, edit or permanently delete. Unsent Space text is never stored as a draft.
- Attach one or more files with the paperclip, paste a screenshot or drop files onto the conversation. Choose **Save** to upload. A caption applies to every file in that selection. Each file can be up to 100 MiB. After a partial save, retry the remaining files in the composer. Leaving a space discards unsaved text and file selections.
- Choose the checklist icon beside the note field. The title is optional. Paste multiple lines into an item, press Enter to add a row, or use the arrows to reorder. Save to keep changes. Checking an item saves immediately and hides it. Select **Show completed (N)** to expand the list and uncheck an item in its original order. When all items are checked the title and **Completed ✓** remain visible.
- Use **Checklists**, **Pinned**, **Media**, **Documents**, **Photos**, **Audio**, **Videos** or **Links**. Search includes captions, original filenames, personal annotations, available references and collapsed checklist items. Matches expand completed rows. Enter or ↑ steps to an older match. Shift+Enter or ↓ steps to a newer one. A plus sign in the count indicates more pages. The calendar filters by date in India.
- Select the name or information icon for **Space Info**. It shows the creation date, entry count and access to media, documents and pinned entries. Edit the icon, name or hashtag, pin, archive or restore a space here. Inbox stays above other spaces automatically, so it has no Pin or Unpin control. You can still pin individual Inbox entries. Inbox always keeps its name and cannot be archived or deleted.
- Open clients refresh through the existing event stream and resync on reconnect. Changes from another client can make an editor stale. If a save conflicts, reopen the latest entry before applying your changes.

### Saving from the archive

Use **•••** or right-click a message or entry on desktop. Long-press a bubble on a phone to open the same actions in a bottom sheet. Use the arrow keys to navigate. Tap outside, press Escape or go Back to dismiss. Double-click a WhatsApp bubble on desktop to reply. Selecting message text still works.

- Choose **Save to Space** in a chat or group. In a space use **Copy to Space** or **Move to Space**. Search by name or use **Include archived**. Pinned destinations appear first, followed by up to three recently chosen spaces and the rest alphabetically. Select one or more for Save or Copy, or one different space for Move. The picker starts empty. **New space** selects the new space while retaining other valid choices. Cancelling leaves a newly created space in place and saves no source items.
- Use **Select multiple** for up to 50 items from one conversation. A personal note applies to every saved item. Save and Copy preserve source order. Move preserves dates and links. Saving again creates another entry. **Open** on the confirmation takes you to the first selected destination. If a batch partly fails, correct the reported problem and use **Retry failed** in the same picker. This preserves successful entries. After closing the picker, check the destination before starting another save.
- Download one selected attachment directly or multiple as a ZIP. Chats, Groups and Spaces allow permanent deletion with one confirmation.
- Direct chats and You (Notes) default to references. **View original** explicitly opens the real conversation. A reference follows source edits and verified contact merges. If the message is removed or its chat deleted, the reference shows **Original unavailable** and loses its source text, file and search matches. The personal note remains editable, even after the address is reused.
- A direct save can request an independent copy. The server always makes group saves independent. The snapshot preserves the original sender, conversation, date, text and file metadata separately from the save time and editable personal note. A move keeps the same entry. A copy gets its own link and editable note. Repeated saves can share one verified physical file. Deleting the last owner schedules cleanup of that file only.
- **Copy pending** means the original is still required. Group expiry holds the affected group when its expiring rows include a pending copy. Permanent chat deletion returns 409 until capture succeeds or all pending owners are removed. **Saved locally** means verified bytes are in the private outbox. Downloads can continue while the upload is pending. Transfer failures retry automatically with backoff from five seconds up to one hour. Choose **Retry now** for an earlier attempt. An unavailable archive attachment must be archived successfully before starting a new independent save.

### Forward from a Space to WhatsApp

Choose **••• → Forward** on an entry, or **Select multiple → Forward** for up to 50 entries in one Space. Review the preview, choose one existing WhatsApp chat or group, then press **Forward**. The picker starts with no recipient selected. This sends a copy through WhatsApp and keeps the Space entries in place.

The recipient gets the note text, available files with their captions, or a checklist title and its unfinished items. Personal annotations on saved messages, hidden routing tags and completed items stay private. A fully completed checklist, unavailable reference or pending file without readable bytes cannot be forwarded. WhatsApp must be connected. The archive sends entries in chronological order and stops on an error. Closing the dialog after submission leaves the job running. Check the destination before retrying.

### Route new messages from You (Notes)

Set a hashtag when creating a space or in **Space Info → Edit space** (**Edit icon and hashtag** for Inbox). Space names do not set up routing automatically. Use English or Hindi letters, combining marks, digits and underscores. One normalized, case-insensitive tag belongs to only one space, including archived spaces. Clear it to disable routing. Archiving pauses routing.

Start a new message or attachment caption in your real WhatsApp **You (Notes)** chat with one or more tags separated by whitespace. For instance, `#READ #विचार Chapter 2` saves one reference per matching active space. A tag alone can route an attachment. The archive hides matched leading tags in these references and leaves the original message intact. Unknown tags, prefixes, URL fragments, forwarded or quoted content and tags later in the message do not trigger a save. There is no automatic Inbox fallback.

For a WhatsApp album with one tagged caption, the archive saves each linked attachment once per matching Space, even if the caption arrives late. This also works when you select multiple files and send them together from the archive. **Saved via #tag** identifies the other routed items in Notes. Their WhatsApp captions stay unchanged. A standard/HD pair counts as one photo. Separate sends stay separate.

If a tag has no destination, use **Link #tag to a Space** on the missed message in **You (Notes)**. Choose an active space without a hashtag or create one, then choose **Link and save**. This saves the message and linked album items once and sets the tag for future messages. A previous save in the chosen space is kept, including its personal note.

Some older sends lack an album ID. When an isolated group of paired photos has a single tagged caption, use **Review photos** on that caption. Check the previews and destination, then choose **Apply hashtag** only if all the photos belong together. The archive adds missing references and, if shown in the confirmation, removes the extra automatic Space entry for the first photo. Original files and intentional saves are kept. If the set is unclear, cancel and use **Save to Space** on the desired photos.

Sending to You (Notes) still uses WhatsApp. Routing is local to the archive. It accepts new deliveries after a disconnect and ignores historical imports. Edits refresh existing references without changing their destinations. Renaming, restoring, changing tags, reconnecting or completing a media download never automatically reprocesses an old decision.

### Unified search and All Pins

Type in **Search entire archive** or open the filter button. Choose **All**, **Chats**, **Groups** or **Spaces**. Filter by source, date range, preset, sort order and category. Archived sources are included. The sender filter applies to WhatsApp messages and disappears for a Space source. **Links** matches HTTP and HTTPS links in text, captions, checklist items and saved annotations. Open the source name on a result to see its context. **Back to search results** keeps the loaded pages, filters and scroll position.

**All Pins** beside the search box uses the same filters. Pinning a conversation changes sidebar order only. Unpinning a message or entry here also unpins the original. It leaves the content intact. The usual two-calendar-month group cutoff applies to pins. An independent Space copy keeps its own pin and attachment.

Select up to 50 pins across sources to download available files or use the shared destination picker. WhatsApp messages follow their chat or group save rules. Existing Space entries are copied with their own annotations. The optional new note applies to messages only. Each source and destination has a separate retry token. These operations stay inside the archive.

### Drafts and private chat notes

- Chats and Groups show **Draft** alongside unread counts. IndexedDB in the current browser profile stores text, selection, reply ID and a missing-file count, keyed by archive, account and conversation identity. The app checks the reply before restoring it. File objects stay in the tab while switching conversations and app sections. Reattach files after reload or dismiss the warning to continue without them.
- A confirmed send clears the submitted version and successfully sent files. New edits and unsent files stay in the composer. Check WhatsApp before retrying an uncertain send. **Discard draft** clears the local draft after confirmation. When another tab edits the same draft, choose **Load saved** or **Keep mine**. Review the warning before replacing a version. A storage warning means changes may survive only in the current tab. Clearing site data removes local drafts. They have no automatic expiry or server backup.
- Use **Chat Info** or **Group Info → Private note → Add note**. The header shortcut opens the saved note with its update time, Edit and confirmed Delete. Everyone with archive access can read notes. They sync between clients and survive renaming and archiving. They stay out of messages, search, notifications, previews and transcripts.
- A verified contact merge preserves both notes and remaps device drafts. Review combined drafts, including any quoted target and attachments. Permanent chat deletion removes its note and retires its draft identity. Offline tabs reconcile retired identities on reconnect. A new chat at the same address has a fresh identity.

### Private Spaces API

- Read `GET /api/spaces` or `?archived=1`. Use `q` to search names, hashtags and entries. Results include the match type in `matched`. When `more` is true, pass the last space ID as `before` for the next page. Later pages return a matching Inbox separately in `inbox` to keep it visible without duplicating it in `spaces`.
- Read `GET /api/spaces/<space ID>/entries` with optional `before` or `after` entry ID, or `around` for the context of a global result. Filters include `category` (checklists, pinned, media, documents, photos, audio, videos or links), `q` and `day=YYYY-MM-DD` (IST). Pages contain up to 100 records. Entry history is chronological.
- Read `GET /api/spaces/destinations` in picker order. Use `q` to filter names, `archived=1` to include archived spaces, `exclude` for the Move origin, and increment `offset` by 100 while `more` is true.
- `GET /api/spaces/entries/<entry ID>` returns the current space, entry and up to 25 neighbors on each side. Use the returned relative `link` including its fragment to open a highlighted entry. Moving retains its link and creation time. A copy starts unpinned with a new ID and creation time. Deleted links return 404.
- Write JSON to `POST /api/spaces` with `X-Archive-Action: spaces` and a fresh 32-character lowercase hex `X-Archive-Operation` token per action. Retry identical requests with the same token to recover the resulting ID. Fetch the latest record after a write. Existing targets require the current integer `version`. Reload on conflict.
- Use `action` equal to `create-space` (name and optional icon and hashtag), `update-space` (space_id and changes to name, icon, hashtag, pinned or archived), or `delete-space` (space_id). Inbox has ID `inbox`. Its name, active state and identity are protected.
- For a Notes message with `unassigned_tag`, read `/api/spaces/destinations?unassigned=1`. Submit `link-hashtag` with `chat_id`, `incarnation`, `msg_id`, `hashtag` (the returned tag) and `space_id`. This checks the original and assigns the tag and entry in one transaction.
- For a caption with `photo_review`, show the proposed photos, destination and any duplicate reference before submitting `apply-photo-tag` with `chat_id`, `incarnation`, `msg_id` and the supplied `confirm` value. If the proposal has changed, reload and review it again.
- WhatsApp forwarding has a separate endpoint. Read `GET /api/forward-targets?scope=chats&q=…`. On confirmation, `POST /api/forward-space` with `X-Archive-Action: forward-space` and JSON containing `space_id`, `ids`, matching entry `forwardKey` values in `revisions`, recipient `destination` and `incarnation`, and a fresh 32-character lowercase hex `key`. Check `GET /api/forward-batch/<key>` for progress. Never automatically resubmit a send after losing the response.
- Use `create-entry` (space_id, text, optional reply_to), `update-entry` (entry_id and text or pinned), `copy-entry` or `move-entry` (entry_id, destination space ID in `destination`), or `delete-entry` (entry_id). Text supports multiple lines within 16,000 UTF-16 units and the existing 32 KiB JSON limit. Pin and archive changes take booleans. Both deletes require `confirm` equal to the target ID. Deleting a space permanently removes its entries.
- `create-checklist` takes space_id, optional title in text, optional reply_to and an items array of objects with text. `update-checklist` takes entry_id, version and the ordered items. Include each retained item's id. Omit the id on new items. `check-item` takes entry_id, version, item_id and a boolean checked. Editors preserve existing checked states. Each list supports 1–200 items, up to 2,000 UTF-16 units each and 16,000 total within the JSON limit.
- `save-message` takes `space_id`, `chat_id`, `incarnation`, `msg_id`, optional boolean `independent` and optional `note`. Read `entry.source` for display metadata, `entry.original` for the current chat identity and `entry.text` for the personal note. `update-note` takes `entry_id`, `version` and `note`. An empty note clears it. `retry-copy` takes `entry_id` and `version`. A fresh operation token always represents a separate save.
- `action=batch` accepts `operation` of `save`, `copy`, `move` or `delete` with 1–50 distinct `items`. Use one request and token per `destination`. For Save send `chat_id`, `incarnation`, optional `independent` and `note`, and each message's `id`. For space operations send `space_id` and each entry's `id` and `version`. Delete requires `confirm` equal to the space ID and omits `destination`. Check each element of `results` in request order for an ID, optional storage stage or an error. Retry the identical body and token. The server retains successful IDs and source order across restarts.
- `POST /api/spaces/upload` takes raw `application/octet-stream` bytes and the same action and operation headers. Set `X-Space-File` to URI-encoded JSON with `space_id`, `name` and optional `mime`, `caption` (up to 1,024 UTF-16 units) and `reply_to`. Use one request per file. Use `update-entry` to edit its caption. `GET /api/spaces/files/<entry ID>` supports ranges, original download names and `?inline=1` for supported previews. `GET /api/spaces/files.zip?ids=<comma-separated entry IDs>` streams up to 100 files within the existing ZIP size limit.
- `GET /api/search` takes `scope=all|chats|groups|spaces`, optional `pins=1`, `chat_id` or `space_id`, and the existing query, category, date, direction and sort filters. Results carry a typed `result_key`. Pass `X-Next-Cursor` as `cursor` on the same query to get another page of up to 75 rows. `GET /api/search-options` accepts the same scope and a name or phone query. Mixed file selections use `GET /api/search/files.zip` with typed IDs validated against current ownership.
- `GET /api/chat-note` requires `chat_id` and `incarnation`. Add `meta=1` for the version and update time alone. Write with `POST /api/chat-note`, JSON, `X-Archive-Action: chat-note`, the same owner, current `version` (null for creation) and either `action=save` with `body` or `action=delete` with `confirm` equal to the chat ID. Stale versions return 409. The change event contains only the owner. `GET /api/chat-context` supplies the device storage namespace and retired identities. It never receives draft contents.

### Storage and recovery

Startup adds `space_sources` and `space_assets` alongside `spaces`, `space_entries`, `space_operations` and `checklist_items` in the same SQLite database. Migrations are transactional and repeatable. The asset row stores the durable job and verification data. Its owners are the entries linked through `space_sources`. `GET /api/status` includes pending and retrying counts under `spaceStorage`.

Milestone 4 adds `spaces.last_used`, `space_sources.hidden_tags`, `space_operations.batch` and `space_routes`. The last table records digests of account and message IDs, including decisions that matched nothing. Keep these records when restoring a database. They prevent replay from recreating deleted automatic entries. Earlier backups upgrade without scanning or routing historical messages. Older builds cannot apply the routing and batch rules. Before rollback preserve the upgraded database and both outboxes, and rehearse recovery with a compatible build and only one writer.

Album support adds the nullable `messages.note_album` digest and partial indexes `notes_album` and `photo_associations`. Only fresh, eligible Notes deliveries receive an album digest. `space_routes` records the original album destinations and confirmed photo reviews. Startup leaves historical Space entries untouched.

Milestone 5 adds `chat_notes`, `chat_transitions` and the archive and account identifiers in `archive_health`. SQLite also builds timeline and pin indexes and four FTS5 trigram indexes for entries, checklist items, snapshots and original filenames. Allow time and disk space for the first backfill. The archive resolves references against the current conversation incarnation. A database backup includes private notes, transition records and search indexes. Restore validation checks note ownership and the search schema, and accepts older backups for upgrade. Preserve the archive identity on recovery. Older writers cannot preserve all of these lifecycle rules.

The worker streams bytes into `DATA_DIR/space_outbox` and verifies them before releasing the source hold. It uploads under `Spaces/Attachments/YYYY/MM/<asset ID>` relative to the configured archive root. Space renames and moves leave the physical file in place. The worker verifies destination identity, size and digest before dropping the local copy. Missing, duplicate or conflicting identities can leave work pending. Preserve the files and investigate ownership before any manual intervention.

Verified database backups include metadata, ownership and outstanding jobs. Restore validation accepts older archives and checks upgraded backups for Inbox, entry, checklist and asset consistency. It checks that storage paths belong to the recorded asset IDs, verified files have digests and identities, and pending jobs have usable scheduling metadata. **Database snapshots exclude media bytes and browser drafts.** Check a real download separately. If a pending upload loses its staged file, the worker protects an available original and can recapture it against the recorded digests. Without the original, staged bytes or a verified upload, the file cannot be recovered. Historic snapshots may retain deleted content.

Before a separately authorized upgrade, preserve a consistent database, session, both outboxes and all outstanding work. Rehearse on an isolated copy and verify Inbox, direct links, search, downloads and job recovery. Keep the sole writer stopped during cutover or rollback. The offline updater in the development checkout supports the reviewed 44-to-62-file transition from the December release. Do not run the installer for an ordinary update.

**Rollback depends on the data format.** Once the new service has started, keep the migrated database, `media_outbox` and `space_outbox` together. Pre-Spaces code cannot enforce source holds, manage shared assets or drain these jobs. Use a tested Spaces-compatible build. Restoring a pre-upgrade database loses later messages, private changes, deletion fences and job state. Retain the newer recovery point and both outboxes separately for reconciliation. Never merge directories blindly or replay sends.

## Choosing a new VM

The kit is portable; the installer does not call a cloud provider's API. Provide outbound internet, keep the UI private, and check your provider's current disk, IP and egress charges. See **Deploy or migrate to a small VM** below for the actual cutover steps.

---

## 📁 Google Drive Directory Structure

### Conversation controls

**Navigation.** Use the left rail on desktop or the bottom bar on a phone. **Chats** contains individual conversations. **Groups** contains group conversations. **Spaces** has its own private list. Each section has its own All, Unread, Archived and With Files views and remembers its filter, page and scroll position while the tab stays open. In Chats, **More filters** contains Contacts, With Files and Unsaved ID. The heading shows totals for that section’s inbox or its archive. **Search entire archive** covers chats, groups and spaces. **Files Vault** covers chats and groups, including archived conversations. Opening a result switches to the conversation’s section. On phones, use the back arrow to return to the list.

**System & Backup.** The dot shows the connection (green for live, amber while connecting or interrupted, red when logged out). The cloud shows the last reported database and session backup: a check for verified, dots for pending or unknown, and an exclamation for a failed or overdue backup. Open it to refresh the status, see the last verified time, manage privacy or start a backup. Navigation uses the existing status and event stream without background polling.

**Desktop alerts.** Open **System & Backup**. Under **On this browser**, enable **Desktop notifications (direct chats only)** and allow the browser prompt. Sound is optional. Keep at least one archive tab open. A live incoming direct message produces one native notification per browser profile/origin; a focused tab displaying that conversation suppresses it. Groups, quiet archives, outgoing messages, edits, revokes and offline/history imports do not generate alerts. The tab title shows the total unarchived direct unread **messages** across all pages, even without permission. Audio may require a click in the tab after reload.

OS notifications require HTTPS or localhost. Use the private HTTPS URL shown by `tailscale serve status` on the live GCP VM. Windows notification settings and Do Not Disturb still apply.

If a direct bot delivery has a Signal session error, the archiver can request the original by its observed ID from the paired phone (up to eight in a batch). Only returned WhatsApp messages are archived, using their own sender and timestamp. A wire failure alone is not proof that the bot answered.

**Missing bot replies.** After a new direct bot prompt remains unanswered in the archive for 20 seconds, the companion asks the linked phone for up to 16 recent messages from that chat. **Chat Info → Request recent replies from phone** makes the same request. Requests are limited to once per bot chat per two minutes. A sent request does not mean the phone shared the reply. Another option is to use **Reply** on the missing answer on the phone: this gives the archive a real later message as a history cursor. If only a quote is shared, clicking its preview in your outgoing message displays the quoted text supplied by the phone, without making up an original timestamp or a second message.

**Meta AI / Muse.** Direct bot addresses are conversations of their own. A sent message uses the recipient, never the sender's PN/LID, to select its conversation. Readable AI replies (including rich response submessages and streaming edits) use the same archive, search and transcript pipeline as other messages. A direct placeholder can be filled by a later readable update. If the linked device receives only an unsupported encrypted bot envelope, the timeline identifies the content as unavailable; it does not contain a recovered reply. `/api/status` → `botArchive` reports per-process event counts without message text or identifiers.

The pinned Baileys `7.0.0-rc14` decoder needs a small routing compatibility patch. `npm install` applies `baileys-bot-compat.js`; the script checks the upstream source checksums and is idempotent. It preserves the recipient on phone echoes, accepts plaintext `@bot` messages and leaves unsupported bot encryption on the missing-secret acknowledgement path. When upgrading Baileys, review this patch and run `node --test tests/*.js` before deploying.

**Inbox lifecycle.** In Chat Info choose **Archive quietly** to hide a conversation and its unread badge. Find it under **Chats → Archived** or **Groups → Archived**. Incoming messages are still saved. Global Search, Files Vault, downloads, transcripts and the Drive master index include quiet conversations. Choose **Chat Info → Move to inbox** or send a new message to return a conversation to its own inbox. An old history replay does not reopen it.

**Group retention.** All groups (including pinned and archived groups) keep two calendar months of messages and attachments. Once a day the server removes messages strictly before midnight IST on the corresponding date two months ago, clamped to the last day of the target month. For example, on December 14 it keeps October 14 onward. History replay uses the same cutoff. It preserves group membership, settings, private conversations, phone messages and newer messages including their own quotes. Full expired transcript months are removed; mixed months are regenerated. Existing backups rotate normally.

The service checks at startup and every 15 minutes until successful, after a verified recent backup. It verifies Drive ownership and file identities, protects remaining references, and records pending file deletions in `archive_work` in the same SQLite transaction as message removal. Only the exact listed files go to Drive Trash (normally freed after 30 days). A missing identity, conflicting path or pending rename holds that group for retry. Inspect `groupRetention` in `/api/status` for the last cutoff (Unix seconds), result, held work and pending files. Offline `WA_SKIP_SOCKET=1` fixtures do not schedule cleanup.

**Delete messages from the archive.** In Chats or Groups, choose **••• → Delete permanently** or **Select multiple → Delete** for up to 50 messages in one conversation. Check the conversation name and count before confirming. **Delete permanently** removes the selected messages from your archive only. It works offline and never requests deletion on WhatsApp. The conversation, private note and draft remain. Deleting a paired photo or video removes both versions. Pins, search results and Files Vault entries disappear, and replaying history cannot restore the messages. Transcript updates and verified file cleanup run in the background. Quotes in other messages, older backups and independent Space copies can still contain the content. Space references lose their original and keep their annotations. A pending Space copy can block removal until the file is captured.

**Delete for everyone** is a separate **•••** action on eligible messages you sent in the last 60 hours. Confirming it requests removal on WhatsApp and keeps the archived copy and saved files. WhatsApp controls removal on other devices.

For archive deletion the UI posts JSON to `/api/message-delete` with `X-Archive-Action: message-delete`, the current `chat_id` and `incarnation`, `confirm` equal to `chat_id` and an array `ids` of 1–50 distinct message IDs. The server accepts `everyone: false` from older tabs and rejects any other supplied value before deleting anything. A successful response includes the removed IDs, `submitted: 0` and whether file cleanup is pending. Only the separate `/api/message-action` request with `action: "revoke"` requests WhatsApp deletion. After a timeout or an uncertain response, refresh and check the conversation before taking further action. Never retry automatically.

**Delete a whole conversation.** In Chat Info or Group Info, **Delete permanently** shows the chat name and asks you to choose **Cancel** or **Delete permanently**. No typing is required. The server checks the name, conversation identity, linked contacts and local ownership. A send in progress, a pending move or file cleanup, or a conflicting local owner can block confirmation. Once accepted, removal is irreversible. The conversation disappears from Chats or Groups, search and Files Vault without waiting for Drive. Old history stays blocked by hashed replay markers. New messages can start a separate conversation with a different folder.

**System & Backup → Pending permanent deletions** tracks cleanup. SQLite records the job and detaches the old messages in the same transaction. The service securely removes remaining records and search entries in small batches, then checks Drive and removes verified files, local copies and the old master index entry. Database backups wait for local record cleanup. Drive verification runs behind ongoing uploads and starts from a fresh inventory on every retry. A duplicate, shortcut, changed identity or unrecognized file pauses destructive work. Keep both copies while investigating any conflict. The queue survives restarts and retries automatically; **Retry storage cleanup** requests another check.

Deletion does not rewrite backups. The next successful backup taken after deletion updates `_System_Backup/archive.sqlite`; the seven most recent daily snapshots are retained as usual. A pre-deletion snapshot (including a separately kept local rollback copy) may still contain the chat and will not have its new replay markers. Use a post-deletion backup to restore the deleted state. Archive-only deletion does not affect phones or independent downloads.

The sidebar uses `/api/chats?section=chats|groups&filter=…`. SQLite applies the section and filter before cursor pagination (50 rows). Only the selected list is mounted. One page per visited section can be reused, with coalesced SSE updates and a refresh after a stream reconnect. Global search, chat lookups by ID and the directory pickers are independent of the sidebar.

- Chat Info lets you pin chats and groups or rename an individual contact **in the archive**. Pins persist on the VM. Save updates the archive name and search index together and queues Drive work in SQLite. Chat Info shows when folder sync is pending. The worker verifies folder IDs from their parent listing, retries on reconnect and every five minutes, and leaves ambiguous destinations untouched. Archive names survive ordinary syncs and LID resolution; a subsequent phone address-book rename can update them.
- Sidebar badges count observed incoming messages, not imported history. Opening a focused chat or group at the bottom of its unfiltered timeline clears its whole **archive** badge, even while WhatsApp reconnects. When browsing older or filtered messages, only visible messages are acknowledged. The separate **Send WhatsApp read receipts for visible messages** setting only shares receipts for messages actually visible while connected. Phone read events still update open tabs.
- Message actions (`•••`) offer **Edit** on your text for 15 minutes and **Delete for everyone** on your messages for up to 60 hours, subject to WhatsApp accepting the request. An observed revoke annotates the archived copy, its transcript and search result. It does not erase already archived text or files. There is no reconstruction of content the archive never received.
- Sidebar avatars use cache-only batches for visible rows first, then the rest of the current 50-chat page while idle. Missing thumbnails use the normal paced WhatsApp lookup, one at a time. Hidden tabs, Data Saver and 2G skip background preloading. The chat header and Chat Info reuse loaded pictures. Up to 160 thumbnails are cached in `profile-cache.sqlite`. Clicking a profile picture opens the full-resolution WhatsApp image (`profilePictureUrl(jid, 'image')` with `'preview'` fallback, bounded to 32 full-res entries) in the Lightbox.
- The image Lightbox supports smooth zoom controls (`−`, `100%` reset, `+`, click/tap toggle, Ctrl+wheel, and pinch-to-zoom), mouse/touch drag-to-pan and wheel scrolling in all directions alongside `±90°` rotation, while preserving unzoomed left/right swipe navigation on mobile.
- Document cards in chat, search and Files Vault show the original WhatsApp filename including its extension, separately from the caption. Downloading attachments from the Web UI (`/api/media?download=1`) or multi-select/bulk ZIP serves the original WhatsApp filename (or a clean timestamped fallback) using RFC 5987 UTF-8 `Content-Disposition`, while Google Drive archive filenames remain unchanged. Contact names, filenames, transcripts, search (including Hindi/Devanagari matras), and cursors are UTF-8/grapheme-safe for emojis and non-Latin scripts.
- **Jump to date**: click the calendar beside chat search, choose **Tools → Jump to date**, or tap a date label between messages. Pick an archived month and a marked day to open its first message in India time. The arrows skip empty months. **First day** and **Latest day** jump to the start of those days. **Latest** at the bottom returns to the newest message. Choosing a day clears in-chat search and filters so you can read across dates. Closing the calendar keeps your place. With a day focused, use the arrow keys, Page Up / Page Down, and Enter.
- Filtering a chat by month stays strictly locked to that month while paginating older/newer messages, with an active month bar offering previous/next month switching, month `.zip` export, and **Back to Latest**.
- **Find in conversation** starts at the newest match. **Enter** or ↑ moves older, **Shift+Enter** or ↓ moves newer. Use **Oldest** / **Newest** (Ctrl+End / Ctrl+Home) to jump directly. The counter shows position, total and how many older matches remain. Esc closes search at the current message. Loaded chats can search locally; longer searches keep compact ordered keys and up to eight small context windows in the current tab.
- **••• → Pin** saves a message or attachment to **Pinned** beside **All** in its chat. Use **View in chat** to see the original conversation or **••• → Unpin** to remove the bookmark. These private archive pins sync across open tabs and are included in SQLite backups. They do not notify WhatsApp contacts or override group retention or permanent deletion.
- Global results are paged in timestamp order. Open a match to inspect nearby files, then use **Back to search results**. The Files Vault can narrow by sender or filename, chat, date and PDF/Excel/ZIP type.
- **System & Backup → WhatsApp privacy · On this device** shows account audience information and browser preferences, including when no conversation is open. Preference changes apply across tabs of the same browser and origin.
- The chat list shows a receipt before the preview when the **latest message is yours**: one grey tick for sent, two grey ticks for delivered, and two blue ticks for read or played. A clock means sending and an exclamation mark means failed. **1+** in a group means at least one participant. Incoming messages and older messages without a recorded status have no icon. Status changes use the existing live connection, including while another chat is open. Viewing the list sends no read receipts.
- Outgoing delivery, read, and played receipt timestamps (`delivered_at`, `read_at`, `played_at`) are persisted in SQLite (`wa_delivery`, without rewriting transcripts) and shown via tick hover tooltips on desktop as well as tapping ticks or `••• → Info` on mobile and desktop.
- Forwarding supports single or multi-select items (including forwarding to the currently open chat), and the multi-select bar also offers one-click `.zip` download for selected attachments. Opening a chat on desktop automatically focuses the message composer without opening the mobile keyboard or stealing focus from open modals/search.
- To forward to a new number, enter a 10-digit Indian mobile number or a number starting with `+` and the country code. Select **Verify & forward to** and press **Forward**. Registration is checked once per batch, before sending. If verification fails, correct the number without reselecting the messages.
- Renaming an archived contact updates open group sender labels, reply controls, search results and Vault cards across tabs without jumping to the latest message.

The title row shows presence when WhatsApp supplies it, including participant typing/recording and group online counts when reported. **Tools → Show me online in an open chat** is on by default. Only a focused, visible chat holds an online lease; the last view leaving (or its lease expiring) returns the companion to unavailable. Startup and background archiving stay passive. WhatsApp controls who can see whose presence. The Tools panel shows your reported WhatsApp privacy settings without changing them. Typing sharing remains optional; reads only apply to visible incoming messages.

**Tools → Select messages** or **••• → Select multiple** starts a selection. To forward, choose up to 50 eligible text messages and saved attachments from one chat, select **Forward**, then choose a WhatsApp recipient. The server forwards in archive order, one item at a time. The progress dialog reports completed items and stops on an error. Check the destination before retrying. Closing the dialog does not cancel a submitted batch.

Returning to a recently viewed chat can show its last reported availability or last-seen time immediately. A small memory-only cache lasts up to one minute; typing and recording are not replayed on return. Inactive chats do not renew subscriptions or hold the companion online.

Outgoing ticks are stored separately from transcripts. A clock means pending, one tick sent, two delivered, colored ticks read; a play mark denotes a reported played voice note. A dash means no receipt was recorded. Group participant receipts indicate *at least one* recipient, not everyone. Use **Forward** under a message to choose a destination and send its text or saved attachment. No delivery history is inferred for legacy messages.

```plaintext
Google Drive/
└── WhatsApp-Archive/
    ├── Chats/
    │   ├── Rajesh Sharma (+919876543210)/
    │   │   ├── Transcripts/
    │   │   │   └── WhatsApp Chat - Rajesh Sharma-2026-11.md
    │   │   └── Media/
    │   │       ├── Documents/2026-11/
    │   │       │   └── 2026-11-07 1430 from Rajesh Sharma - GST Notice - Invoice [3cb84d].pdf
    │   │       ├── Photos/2026-11/
    │   │       │   └── 2026-11-07 1432 from Rajesh Sharma - Office entrance [7a192b].jpg
    │   │       ├── Stickers/2026-11/
    │   │       │   └── 2026-11-07 1435 from Rajesh Sharma - Sticker [8c3f1e].webp
    │   │       ├── Voice Notes/2026-11/
    │   │       │   └── 2026-11-07 1510 from Rajesh Sharma - Voice Note [99df02].ogg
    │   │       ├── Audio/2026-11/
    │   │       └── Videos/2026-11/
    │   │
    │   └── You (Notes)/
    │       ├── Transcripts/
    │       │   └── WhatsApp Chat - You (Notes)-2026-11.md
    │       └── Media/
    │
    ├── Groups/
    │   └── Project Group/
    │       ├── Transcripts/
    │       │   └── WhatsApp Chat - Project Group-2026-11.md
    │       └── Media/
    │
    ├── Spaces/
    │   └── Attachments/YYYY/MM/<asset ID>
    │
    ├── _System/
    │   └── Chat_Index.md             <- Master contact & folder table for Gemini search
    │
    ├── _System_Backup/
    │   ├── archive.sqlite            <- Latest live database snapshot (updated every 6h)
    │   ├── auth_info.tar.gz          <- Latest WhatsApp Signal session archive
    │   └── archive-YYYY-MM-DD.sqlite <- Rolling 7-day daily database snapshots (auto-pruned)
    │
    └── _System_Project/              <- Clean setup repository
        ├── deploy.sh                 <- One-click installer (--restore or --fresh)
        ├── server.js                 <- Complete backend & sync engine
        ├── package.json              <- Dependencies (Baileys v7, better-sqlite3)
        ├── package-lock.json
        ├── public/                   <- Zero-build Mobile + Desktop Web UI (index.html, styles.css, app.js)
        ├── auth_info/                <- Legacy baseline; never substituted for latest backup
        ├── rclone/rclone.conf        <- Optional private bootstrap config
        ├── install/                  <- Latest-backup validators
        ├── tests/                    <- Runtime and installer regression checks
        ├── services/                 <- Actual systemd units installed by deploy.sh
        ├── README.md
        └── AGENT_PROMPT.md
```

---

## Deploy or migrate to a small VM

Use a systemd **Debian 12 or Ubuntu 22.04/24.04** VM, amd64 (including GCP `e2-micro`) or arm64, with a real **`kamlesh`** login, home directory and sudo. Allow space for a 2 GiB swap file on a 1 GiB VM, the native npm build, and both staged and previous data. A 30 GB boot disk is a practical starting point; check `df -h` first. The VM needs DNS and outbound internet for apt, nodejs.org, downloads.rclone.org, npm, Tailscale, WhatsApp and Drive. On GCP, a VM with no external IP generally needs Cloud NAT or equivalent egress; Tailscale is not a substitute for that. Keep ports 3000 and 8081 closed to the public internet. Cloud networking/costs are separate from the installer.

For a real migration, ensure uploads are drained. Make and verify a final database **and** auth backup and stop the old archiver before starting the same linked device on the new VM. For an exact cutoff, stop the old service at the planned cutover and take both backups from the quiesced data directory. Use SQLite's backup API or `.backup`, not a copy of an active WAL database. `_System_Backup/archive.sqlite` and `_System_Backup/auth_info.tar.gz` are separate files, not a single versioned transaction. A structural check cannot prove they were produced at the same instant. Never run two writers against the same archive root or WhatsApp session.

**Bootstrap as kamlesh** (not `sudo rclone`). A brand-new VM needs a way to access Drive *before* it can download the kit. Configure a writable `gdrive:` manually (`rclone config`, with remote browser authorization if needed), or transfer the kit and its private rclone config over an authorized SSH connection. Do not post credentials in chat.

```bash
sudo apt-get update && sudo apt-get install -y rclone
rclone config                         # only if gdrive: is not already configured
rclone lsf gdrive:WhatsApp-Archive/_System_Project --max-depth 1
umask 077
kit=$(mktemp -d "$HOME/wa-project.XXXXXXXX")
rclone copy gdrive:WhatsApp-Archive/_System_Project "$kit" --exclude '/auth_info/**' --exclude '/rclone/**'
cd "$kit" && chmod 700 deploy.sh

# Choose ONE:
sudo ./deploy.sh --restore
# OR:
sudo ./deploy.sh --fresh
```

**Restore** requires both latest files in `gdrive:WhatsApp-Archive/_System_Backup`. It checks their remote MD5 hashes before/after download, verifies gzip/JSON and paired auth keys, and runs SQLite integrity and FTS5/schema checks using the application's own native engine. Missing/invalid files, Drive access problems, and WhatsApp rejecting the restored session are errors; the installer does not switch to fresh mode, baseline auth, or an old local database.

**Fresh** starts unpaired with an empty local database. By default it creates a *new sibling Drive folder* named `gdrive:WhatsApp-Archive-Fresh-<suffix>` so a subsequent scheduled backup cannot overwrite your old archive. Note the printed folder; to restore that deployment later: `sudo WA_ARCHIVE_REMOTE=gdrive:WhatsApp-Archive-Fresh-<suffix> ./deploy.sh --restore` (substitute the actual name). To choose a new named root: `sudo WA_ARCHIVE_REMOTE=gdrive:My-New-Archive ./deploy.sh --fresh`. A nonempty fresh destination is rejected. Both modes require working Drive read/write access.

The installer uses the existing `~kamlesh/.config/rclone/rclone.conf` first; if absent, it can import `rclone/rclone.conf` from a privately transferred kit. It creates a dedicated swap file only when needed and verifies activation. It installs a checksum-pinned Node 22 runtime with matching headers and rclone under `/opt/wa-archiver/runtime/bin`; it does not depend on nvm, a root npm cache, or an SSH key for GitHub. Builds run as kamlesh with `npm ci`, one compile job, the lockfile and postinstall hook. Maintain the pinned tool versions and their SHA-256 values together in `deploy.sh`.

Build, backup validation and a uniquely named Drive write/read/delete probe finish **before** existing application units are stopped. The local installation and **entire** data directory are switched during cutover, including SQLite sidecars, outboxes, cache and transcripts. Existing directories/configuration are retained at the printed `.wa-previous.*` paths. On cutover failure, the installer exits nonzero and attempts to restore the previous local files and service state. Host prerequisites, remote writes and a linked session's state are not rolled back. Review any previous data for unsent media and retain it privately until the new deployment is verified.

Success means both units are active, the loopback rclone HTTP endpoint responds, and `/api/status` reports `open` (restore) or `qr`/`open` (fresh). A QR scan is only expected in fresh mode. Inspect failures with `sudo journalctl -b -u wa-archiver -u wa-rclone-media --no-pager -n 100`; logs can contain a pairing QR, so keep them private. Do not rerun `--fresh` to work around a restore failure.

---

## 📱 Accessing the Archive via Tailscale

Once Tailscale is connected (`sudo tailscale up --ssh`):

The new VM has its **own** tailnet identity. For private HTTPS and desktop notifications, run `sudo tailscale serve --bg http://127.0.0.1:3000` once and bookmark the HTTPS URL it prints. This does not reuse the old VM's hostname automatically.

1. **Find the VM's Tailscale IP**:
   ```bash
   tailscale ip -4
   ```
2. **Access Web Viewer on Any Device**:
    Open the private HTTPS address reported by `tailscale serve status` on a device connected to your tailnet.

3. **SSH via Tailscale**:
   ```bash
   ssh user@<tailscale-ip>
   ```

---

## 🛠️ Management & Monitoring Commands

### Service Control
```bash
# View Archiver logs
journalctl -u wa-archiver.service -f

# View Rclone Media Streamer logs
journalctl -u wa-rclone-media.service -f

# Restart services
sudo systemctl restart wa-archiver.service
sudo systemctl restart wa-rclone-media.service

# Check service status & memory
systemctl status wa-archiver.service
free -h
```

### Database Inspection
Use the service's SQLite engine. Older system `sqlite3` versions may not understand the archive's FTS5 format.
```bash
cd /opt/wa-archiver
runtime/bin/node --input-type=module <<'JS'
import Database from 'better-sqlite3';
const db = new Database('/var/lib/wa-archive/db/archive.sqlite', { readonly:true, fileMustExist:true });
console.log(db.prepare('SELECT (SELECT count(*) FROM chats) AS chats, count(*) AS messages FROM messages').get());
console.log(db.prepare('SELECT count(*) AS matches FROM messages_fts WHERE messages_fts MATCH ?').get('invoice*'));
db.close();
JS
```
