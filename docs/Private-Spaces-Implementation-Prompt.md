# Implement Private Spaces in the existing WhatsApp Archive Vault

Work as the engineer responsible for this release. Implement the entire specification below in the supplied project. Read the existing code and applicable repository instructions first. Briefly identify the integration points and risks, then proceed through implementation, testing, fixes and documentation. A plan or mockup alone is incomplete.

The goal is to give the archive owner a fast place to save information, organise it into private conversations, and return to the original context. Preserve the familiar chat experience on desktop and mobile. Use standard product terms throughout the UI, source code, schema, examples and tests. Keep the interface minimal. Users choose their own space names, icons and hashtags.

## 1. Scope and working boundaries

- Deliver Private Spaces, interactive checklists, saving from WhatsApp, hashtag routing, the shared action menu and destination picker, unified search, All Pins, chat drafts and private chat notes. Include persistence, migrations, live updates, media handling, backup compatibility, tests and installer changes.
- Limit new features to this list. Leave out global quick capture, custom labels, favourites, rich-text and code editors, special link cards, automatic Space expiry, manual space ordering and new top-level dashboards. Keep existing unrelated capabilities intact.
- Defer the entire To-Do feature, including entry conversion, scheduling, reminders and the `Create Task` menu item. Checklist items are the only checkable work items in this release. Omit unfinished actions and placeholders.
- Work in the supplied source tree. Preserve unrelated changes. Use synthetic local data. This assignment gives no permission to deploy, publish, connect a live WhatsApp session, send real messages, change a live database or modify an actual Drive archive. Leave all credentials and existing session directories untouched. Exclude them, runtime data and private media from commits, test inputs, logs and deliverables.
- Keep the existing lightweight stack, browser UI, light and dark themes, navigation patterns, access controls and single WhatsApp writer. Target the existing 1 GB VM and its Node memory budget. Avoid a framework rewrite, a second database service, a new background daemon or heavyweight dependencies.
- Treat the current checkout as authoritative for paths and APIs. Reuse existing capabilities when equivalent. Resolve small implementation details independently and report assumptions. Preserve the product decisions below.

### Start with these integration points

| Area | Inspect first |
|---|---|
| Runtime and data | `package.json`, `README.md`, `server.js`, `inbox.js`, `live-chat.js` and `archive-changes.js` |
| Chat lifecycle | `public/app.js`, especially `selectChat`, `closeDesktopChat`, `renderMessages`, `openMessageActions`, `renderInspector`, the composer, `adoptChat` and `forgetChat` |
| UI components | `public/index.html`, `public/styles.css`, `public/sidebar.js`, `public/conversation.js` and `public/archive-tools.js` |
| Search and attachments | `archive-search.js`, `archive-utils.js`, `archive-storage.js`, `video-pairs.js` and the search, media and ZIP handlers |
| Lifecycle and recovery | `group-retention.js`, `erase-store.js`, `erasure.js`, database backup and restore, `install/validate-db.cjs`, `deploy.sh`, `tests/` and service definitions |

Trace a message from arrival through storage, search, pinning, source deletion and expiry. Trace switching chats with a partially composed reply. Inspect how the client invalidates cached pages and handles server-sent events. Split new logic into focused modules consistent with the existing code.

## 2. Product model and privacy

Keep these concepts distinct in the UI and data model.

- **You (Notes)** remains the real WhatsApp self-chat. Sending to it retains the current WhatsApp behaviour.
- **Space** is an archive-only conversation. An **entry** is a note, attachment, checklist, saved reference or independent copy within a space.
- **Private chat note** is a single editable note about a WhatsApp conversation. A **personal note on a saved item** belongs to that entry. A **draft** is an unsent WhatsApp composition. These have separate storage and lifecycles.
- **Pin** is a pointer to an existing item. Pinning grants no retention exemption.

Use explicit resource types and stable IDs. Never create fake WhatsApp contacts, JIDs or incoming messages for private content. Use separate internal save operations and server-side validation. Space actions must never call WhatsApp send, forward, edit, revoke, typing, presence or receipt operations. Exclude spaces from recipient pickers, WhatsApp transcripts, contact records, unread counters and message notifications. Only an explicit action opening a real conversation may enter its normal read behaviour.

Allow private features to work while WhatsApp is disconnected if the archive server is available. Synchronise server-backed changes across tabs and devices using the existing live update mechanism. Recover after reconnects. A stale response must never overwrite a newer edit or update the wrong conversation.

Private means confined to the archive. The existing application uses network-level access. Do not promise per-user secrecy to people who share archive access. Keep private content out of diagnostic logs, external link parameters and notification previews.

## 3. Spaces and conversation experience

1. Add a dedicated **Spaces** tab between **Groups** and **Files Vault**. Keep Chats, Groups, Files Vault and System & Backup working. Do not intermix spaces with the WhatsApp chat list. Reuse the desktop split view and mobile list-to-conversation navigation, including Back behaviour.
2. Create exactly one **Inbox** automatically for a fresh or upgraded archive. Protect its identity and name. It cannot be archived or deleted, including via direct API calls. Allow pinning, unpinning, icon changes, setting or disabling its hashtag, and permanent deletion of individual entries.
3. Allow unlimited user-created spaces, with just a required name and optional icon at creation. Provide a New Space action in the Spaces header and inside the destination picker. Support rename, icon changes, pin/unpin, archive/restore and permanent deletion after confirmation. Sort pinned spaces first and use recent activity within each group. Keep archived spaces accessible through Archived. No manual space ordering, descriptions or colour settings.
4. Reuse the current message bubbles, timestamps, date separators, scroll position, paginated history, search, date and month navigation, reply jumps, file previews, media player, image viewer and applicable file downloads. Avoid confusing a private space with a WhatsApp recipient. Use a visible **Private space** subtitle and **Save** in the composer. Hide delivery ticks, online status and WhatsApp-only controls.
5. Support multiline plain text, ordinary clickable URLs, documents, photos, audio and videos, multiple attachments, clipboard screenshots and drag-and-drop. Preserve original filenames, captions, MIME types and existing size limits. Allow editing private text at any time. Preserve creation time and record edits. Keep original source material and user annotations distinguishable.
6. Support replies within a space, copy text, pin/unpin, multiple selection, move, copy, copy entry link and permanent deletion. Preserve files, notes, dates, checklist state and source information across moves. A move keeps the same entry ID. A copy receives a fresh ID and independently editable content. Handle missing reply targets gracefully.
7. **Space Info** opens from the name or information button. Reuse the current info panel. Show name, icon, optional hashtag, creation date, entry count, media and document browsing, pinned entries and applicable management actions. Place destructive actions last. Confirm the target and consequences before permanent deletion. No in-app Trash.
8. Generate an archive-internal URL for every entry using a stable opaque entry ID. Opening it after a full reload must resolve the current space, fetch the correct history window, highlight the entry and respect existing access controls. It survives renames and moves. Deleted targets show an unavailable state. Never use a public sharing URL, file path or secret in the link.

## 4. Saving and the destination picker

Implement `Save to Space` for individual and selected messages. Preserve the current selection limit and source order for a batch. Use one destination picker for Save, Copy and Move. It must be separate from WhatsApp forwarding.

| Source or operation | Required result |
|---|---|
| Direct chat or You (Notes) | Save a reference by default. Offer an unchecked **Keep independent copy** option. |
| Group | Always save an independent copy, including attachment bytes. Show a short explanation and no reference toggle. Enforce this on the server even if a caller requests a reference. |
| Copy from a space | Create an independently editable entry in each selected destination. Preserve the original entry's reference or independent-copy semantics. |
| Move from a space | Choose exactly one different destination. Preserve the entry and its stable link. |

**Picker behaviour**

- Show a compact source preview or batch count, a name search, **New space**, a destination list and a clear confirmation button. For Save, offer an optional personal note. Apply a batch note consistently to the new entries.
- Show pinned destinations first, then the three most recently used destinations still absent from that list, then remaining destinations alphabetically. Show each destination once. Keep Inbox easy to reach. Search across eligible spaces, including a clearly marked way to find archived spaces. Keep the current space out of the Move choices.
- Start with no selection. Use checkboxes for Save and Copy, a single choice for Move. Keep choices when filtering. Disable confirmation until valid. Reflect the action and selected count on confirmation.
- Creating a space inline selects it and preserves previous valid selections, the note and copy setting. Keep Move single-select. Cancelling never saves or sends the source message. On success, show a brief confirmation with **Open**.
- Allow intentional repeat saves of the same message to the same space, silently, with a fresh entry ID each time. Do not warn, block, overwrite or merge entries. Make a retry of one interrupted request safe using the existing operation-token pattern. Distinct user actions remain distinct.

**Source handling**

Preserve the source timestamp separately from the time an entry was saved. Order batches consistently and show the original sender and date on saved items. Let the user edit a personal note without modifying the source. For multi-space saves, create separate entry records in each destination so editing or deleting one never changes another. On a partial failure identify the affected items and allow safe retry without duplicating the successful portion.

A reference resolves the original message, sender, date, conversation and available file through the archive. Use its canonical identity, message ID and conversation incarnation. Support **View original**. Resolve legitimate contact merges. Never resolve a deleted conversation's links to a later conversation with the same address.

When a reference loses its source, remove source-derived previews and search terms, leave the user's own annotation intact and show **Original unavailable**. Deleting a reference never deletes its source. An independent entry owns a snapshot of the text, caption, sender, source name, original date and attachments. It survives edits, removal, group expiry and permanent deletion of the source conversation. Hide or disable **View original** when the source disappears.

## 5. Interactive checklists

Add a checklist icon next to the attachment button inside the Space composer. Keep the existing attachment workflow intact.

- Open a compact editor with an optional title and editable item rows. Enter adds a row, with normal input-method composition respected. Pasting multiline plain text creates one item per non-empty line at the insertion point, including Windows line endings. Preserve unrelated rows.
- Add, edit, remove and reorder items. Provide drag handles or move arrows with an accessible alternative to dragging. Preserve checked state by stable item ID across edits and reorder operations. Require at least one non-empty item to save. Cancel leaves the prior checklist unchanged.
- Tick directly from the conversation. Save immediately, synchronise with other open clients and visibly recover from a failed write.
- **Automatically hide completed items.** Show **Show completed (N)** when relevant. Expand and collapse in place. Unchecking returns an item to its original relative position. Checking the last item keeps the title or default title visible with **Completed ✓** and an expandable completed section. Editing and reopening remain available.
- Include **Checklists** in the existing category strip. Search titles and all item texts, including collapsed items. Reveal a matching hidden item when navigating to a search hit. Support ordinary entry actions. No progress percentages, reset templates, dedicated duplication action, checklist dashboard, due dates or reminders.

## 6. Routing from You (Notes)

In Space Info allow one optional unique hashtag per space, editable independently of its name. Support English and Hindi letters, combining marks, numbers and underscores. Normalise Unicode consistently and compare case-insensitively. Reject collisions clearly, including tags assigned to archived spaces. A blank setting disables routing.

- Process only new self-authored messages and attachment captions in the genuine WhatsApp self-chat. Verify account and chat identity through the existing self-JID logic. Never infer this from a display name.
- Read complete whitespace-delimited hashtag tokens from the beginning only, after leading whitespace. Route multiple leading tags to all matching active spaces. Route once per matched space for each source event. A tag later in a sentence, a URL fragment or a prefix of another tag must not match.
- Save references. Hide successfully routed leading tags in the Space display while preserving the original WhatsApp content and any unmatched text. A caption containing just a tag still routes its attachment. Untagged and unknown messages stay in You (Notes). No automatic fallback to Inbox.
- Pause routing while a space is archived. Edits to settings, renames and restores do not reprocess history. Do not reinterpret an old message under a newly created mapping.
- Changing a hashtag affects future messages only. Retain the existing routing decision when a source message is edited. Refresh an existing reference using the normal edit rules. Never route from content that happens to appear inside a previously saved quote.
- Store durable routing decisions so reconnection, event replay, restart, alias resolution and later media completion cannot create extra automatic entries or resurrect deleted ones. Distinguish a genuinely new message received after a disconnect from a historical import. Do not interfere with manual repeat saves.

Examples with configured tags `#read` and `#ideas`

| New self-message | Result |
|---|---|
| `#READ Review chapter two` | One reference in the space assigned to `#read` |
| `#read #ideas Review chapter two` | One reference in each matching active space |
| `#reading Review chapter two` | No match for `#read` |
| `Review chapter two #read` | No routing |
| Attachment with caption `#ideas` | A reference to the attachment in the corresponding space |

## 7. Context menus and selection

Replace the expanding in-bubble actions with a compact anchored vertical menu on desktop and a bottom sheet on mobile. Keep the three-dot button and desktop double-click to reply. Support desktop right-click and mobile long-press without breaking text selection, links, media playback, scrolling or checkbox gestures.

- Use the application's icon style, text labels, subtle separators and destructive actions last. Keep the menu inside the viewport without moving the timeline. Support dismissal outside, Escape, Back, focus restoration, keyboard access and comfortable touch targets. Open one menu at a time and calculate eligibility when opened.
- **WhatsApp messages** — Reply, Copy text, Pin/Unpin, Save to Space, Forward, Select multiple, Message info, and eligible Edit or Delete for everyone. Preserve the current WhatsApp restrictions and confirmations.
- **Space entries** — Reply, Copy text, Pin/Unpin, Move to Space, Copy to Space, Copy entry link, Select multiple, Edit or Edit note, and Delete permanently. Keep View original accessible on saved content. Hide inapplicable actions.
- Extend the existing selection bar. For chats and groups support Save to Space, Forward, applicable downloads and Cancel. For spaces support Move, Copy to Space, applicable downloads, Delete and Cancel. Keep single-file download and multi-file ZIP behaviour. Use a single confirmation for batch deletion. Do not mix private entries into a forwarding job.

## 8. Unified search and All Pins

Extend the existing advanced search on both desktop and mobile. Provide scope **All / Chats / Groups / Spaces** with a matching conversation or space selector. Reuse date ranges, presets, sorting, categories, pagination and return-to-results behaviour. Hide irrelevant sender controls for Spaces. Keep the existing chat and group search working.

- Support search within a space, including next/previous match, text highlighting, original filenames, captions, saved-item annotations, checklist text and currently available references. Preserve Hindi, substring and prefix behaviour. Include full original filenames even when the display label is shortened.
- Reuse existing categories and gallery browsing for relevant documents, photos, audio, videos, links, pinned entries and checklists. Keep Links consistent wherever exposed. Do not introduce separate media libraries or duplicate search screens.
- Index efficiently using the existing SQLite search approach. Merge results with stable typed keys, deterministic chronological order and reliable cursors. Test ties, deletes, edits and moves. Never return private chat notes or browser drafts through message search.
- Add **All Pins** near global search or the sidebar header. Make it a unified view of pinned messages, attachments and space entries. Keep pinned conversations as a separate ordering preference. Reuse the same source, date and media filters. Show source, content, timestamp, open original, unpin, copy text, download, selection and applicable save/copy actions.
- Pin state is shared between the original conversation and All Pins. Unpinning updates both without deleting content. Avoid displaying a paired video twice. Group pins continue to expire under the existing two-calendar-month IST policy. An independently saved Space entry is unaffected.

## 9. Drafts and private chat notes

**Drafts apply to Chats and Groups only.** Preserve each conversation's unsent text, cursor or selection, valid reply target and staged files when switching conversations, opening search results or moving between tabs in the app.

- Persist text, cursor and minimal reply identity in local browser storage so they survive reload and reopening on that device. Validate the reply target before restoring it. Keep draft content out of server sync, Drive backups and transcripts. No automatic expiry. Show a **Draft** indicator without obscuring unread state.
- Keep staged File objects in browser memory only. Revoke unused object URLs and preserve attachments across in-app switches. After reload, signal when a file must be attached again without storing its bytes. Never upload merely to preserve a draft.
- Clear the matching version after a confirmed send or explicit discard. Retain unsent portions on partial failure, and preserve newer text if an older send finishes later. Respect uncertain-send handling. Never automatically resend. Prevent stale writes across tabs. Handle quota errors visibly.
- Key drafts by archive/account, canonical conversation and incarnation. Remap verified merges and remove drafts for permanently deleted chats. Never restore one person's draft into another conversation. Do not persist Space composer drafts.

**Chat notes** — Add one private multiline plain-text note per direct chat or group. Place **Private note → Add note** near the top of the existing Chat Info or Group Info panel. Once saved, show a small note icon beside the conversation name. It opens the note with last-updated time, Edit and confirmed permanent Delete.

Store and synchronise notes through the archive database. Keep contents out of the timeline, sidebar previews, WhatsApp, notifications and transcripts. Preserve through rename and archive. Delete with the owning conversation. Handle contact merges without silently overwriting either note. Keep notes separate from the optional personal annotation on a saved entry.

## 10. Persistence, storage and lifecycle guarantees

Use additive, repeatable migrations in the existing `archive.sqlite` database. Preserve current keys, data, WAL and search indexes. Model spaces, entries, checklist items, notes, source references, entry pins, attachment ownership, routing records and pending storage operations explicitly. Adapt the existing schema where appropriate. Use transactions, stable IDs, uniqueness where required, bounded queries and indexes. Keep the database valid across startup, upgrade, rollback and restore.

**Independent attachment retention is mandatory.** A copied original path or a Drive ID still owned exclusively by the source chat is insufficient.

1. Store Space uploads and independently retained files under `Spaces/Attachments/YYYY/MM/` relative to the configured archive root. Use stable collision-safe storage names and preserve the original download name. Do not hardcode a particular user's remote. Renaming a space or moving an entry must not move physical files.
2. Keep one independently owned physical asset for the same attachment saved into multiple spaces where safe. Distinguish entry identity from file identity. Each saved entry remains independently editable and deletable. Never identify equal files from their names alone.
3. Reuse verified local staging, streaming, background transfers and retries. Preserve byte-range reads, correct MIME handling, safe downloads and ZIP streaming. Bound concurrency and memory. Avoid loading large attachments or whole archives into memory.
4. Before reporting that an independent copy is protected, secure verified bytes outside the source cleanup path. Persist job state across crashes. If copying is pending, show that status, retain the required bytes or coordinate a temporary source hold, and prevent any cleanup race. Do not silently downgrade a group copy to a reference. On unavailable source media, report the affected item and provide a safe retry or clear failure.
5. Keep staged bytes until the independent Drive upload is verified. Check local and remote identity before cleanup. A rename, chat erasure, group expiry, stale remote listing, failed upload or interrupted restart must never remove a surviving independent asset. Check for remaining owners again before destructive cleanup. Remove only the last unreferenced, verified Space-owned asset. Never delete the original WhatsApp media when deleting a Space entry.
6. Include new server records and durable pending work in the current verified database backup process. Retain compatibility with pre-upgrade backups. Validate restored ownership, search, Inbox and direct links. Document that database snapshots do not contain independent copies of all media bytes or browser drafts. Do not claim recovery of media that was never uploaded.
7. Respect existing origin checks, request validation, access boundaries and action headers. Validate ownership and resource type server-side. Use parameterised queries and safe rendering for untrusted names, notes, URLs and filenames. Reject arbitrary path access. Preserve deletion and replay protections. Do not expose private content to the WhatsApp writer through generic endpoints.

## 11. Verification and delivery

Work in small testable increments. Keep the app usable throughout. Add focused regression tests and run existing tests. Use isolated temporary data directories, a local fixture remote or mocked storage, a non-production rclone config and no live account. Follow `tests/search.test.js` and `tests/faults.py` for the isolation pattern. `WA_SKIP_SOCKET=1` alone is insufficient because storage workers may still run. Exercise scheduled cleanup explicitly in fixtures.

Run the repository equivalents of `node --test --test-concurrency=1 tests/*.test.js`, `python3 tests/faults.py` when its prerequisites are present, `bash -n deploy.sh` and syntax checks for changed JavaScript. Validate the installer file lists, new modules, new assets and test inclusion. Keep any browser-only test tooling out of the production runtime. Exercise the actual responsive UI using a local browser where supported.

### Required acceptance scenarios

| ID | Verify end to end |
|---|---|
| A | Fresh install, upgrade an existing fixture, migrate twice, restart and restore a backup. Exactly one protected Inbox remains. Existing WhatsApp data is intact. |
| B | Save the same group PDF twice to one space and once to another. Each action creates an entry. Expire the original and verify byte-for-byte downloads. Repeat with permanent chat deletion. Delete some entries and verify the remaining file. |
| C | Interrupt an independent copy, restart, race cleanup with the pending transfer, retry, then verify retention and last-owner cleanup. Exercise conflicting and missing remote identities. |
| D | Save both a reference and an independent copy from a direct chat. Remove the source and recreate the chat with the same address. Only the independent copy retains source content. The reference never jumps into the new chat. |
| E | Move an entry, rename its space, reload the direct link and open it. Copy it and confirm independent links and edits. Delete one and verify its link is unavailable. |
| F | Paste several lines, tick, reorder, edit, complete all, expand, uncheck and refresh. Hidden items return in the correct order. Search finds collapsed items. A second open client receives changes. |
| G | Exercise multiple tags, Hindi and case variants, attachment-only captions, unknown tags, prefixes, URL fragments, spoofed self-chat names, archive/restore, replay and repeated manual saves. |
| H | Switch A → B → A with partial text, selection, a quoted reply and staged files. Reload, handle missing targets, discard, fail a send and simulate partial batch success. No cross-chat leakage or silent loss. |
| I | Add, edit and delete a private chat note. Verify visibility, sync, archive, rename and deletion. Confirm it never appears in outgoing messages, previews, transcripts or notifications. |
| J | Test every search scope and All Pins with mixed results, equal timestamps, pagination, unpin, original navigation, an expired group message and a retained copy. Search a suffix near the end of a long filename. |
| K | On desktop and narrow mobile widths, test menus near screen edges, touch, keyboard dismissal, selection, picker search, new-space creation and cancel. Confirm no timeline movement or accidental sending. |
| L | With WhatsApp disconnected, use Spaces and edit checklists and notes. Instrument outgoing actions to prove zero WA sends, typing signals, receipts or forwards from private operations. Recheck legacy chat, group, Files Vault, ZIP, backup and retention behaviours. |

Before handoff, compare the finished behaviour against sections 1–10. Fix regressions and rerun affected tests. Include a compact A–L verification checklist in your final report so the owner can distinguish an implemented feature from a verified one.

Update the README, migration and recovery guidance, relevant installer validation, and the explicit `modules`, `public` and `tests` lists in `deploy.sh`. Include any new runtime files in the installed package. Keep existing test coverage and explain any changed assumptions.

Finish with a concise report listing what was implemented, files changed, migrations and backup implications, exact commands and results, acceptance scenarios verified, unverified cases and a safe rollout and rollback procedure. If an environment limitation blocks a test, say exactly which one and what remains unverified. Do not represent planned tests as passed. Do not deploy.
