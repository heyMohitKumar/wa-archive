(() => {
  "use strict";

  // --- APPLICATION STATE ---
  const state = {
    theme: localStorage.getItem("wa_archive_theme") || "dark",
    status: { state: "connecting", qr: null, qrDataUrl: null, pendingMediaDownloads: 0, stats: null },
    chats: [],
    primaryMode: "chats", // conversation list (Chats or Groups) | spaces | vault

    activeChat: null,
    activeChatDetails: null,
    messages: [],
    hasOlder: false,
    hasNewer: false,
    viewingHistoricalSlice: false,
    latestTimeline: '',
    chatCategory: "All",
    inChatQuery: "",
    selectedMonth: "",
    highlightedMsgId: null,

    globalQuery: "",
    searchCategory: "All",
    searchChatId: "",
    searchDirection: "all",
    searchFromDate: "",
    searchToDate: "",
    searchSort: "newest",
    advSearchOpen: false,
    searchResults: null,
    searchLoading: false,

    vaultCategory: "All",
    vaultQuery: "",
    vaultItems: [],
    vaultHasMore: false,

    inspectorOpen: false,
    lightboxItems: [],
    lightboxIndex: -1,
    lightboxRotation: 0,
    lightboxZoom: 1,
    lightboxPanX: 0,
    lightboxPanY: 0,
    lightboxZoomed: false,
    lightboxObjectUrl: "",
    activeMessageInfoId: null,

    replyTarget: null, // { msg_id, sender_name, snippet }
    stagedFiles: [], // [{ id, file, name, size, isImage, previewUrl }]
    sendingOutbound: false
  };

  // --- DOM REFERENCES ---
  const $ = (id) => document.getElementById(id);
  const appEl = $("app");
  const chatListEl = $("chat-list");
  const emptyStageEl = $("empty-stage");
  const searchStageEl = $("search-stage");
  const vaultStageEl = $("vault-stage");
  const chatStageEl = $("chat-stage");
  const messagesViewportEl = $("messages-viewport");
  const messagesListEl = $("messages-list");
  const inspectorDrawerEl = $("inspector-drawer");
  const inspectorBackdropEl = $("inspector-backdrop");
  // Keep the same single pane when a phone turns sideways.
  const mobileLayout=window.matchMedia('(max-width:820px), (pointer:coarse) and (max-width:1024px) and (max-height:540px)');
  const isMobile=()=>mobileLayout.matches;
  const liveUI = window.archiveConversation({state,isMobile,toast:showToast,onCanonical:adoptChat,onReceiptUpdate:refreshOpenMessageInfo});
  const spacesUI = window.archiveSpaces({isMobile,toast:showToast,copy:copyToClipboard,
    openOriginal:async (origin,current)=>{
      const chat=await byId(origin.chat_id);
      if (!current()) return;
      if (chat?.chat_id!==origin.chat_id || chat.incarnation!==origin.incarnation) {
        showToast('Original unavailable');
        spacesUI.changed();
        return;
      }
      await selectChat(chat,origin.msg_id);
    },
    photo:file=>{
      state.lightboxItems=[{directUrl:file.url+'?inline=1',downloadUrl:file.url,title:file.name,sub:'Private space',space:true}];
      state.lightboxIndex=0;
      $('lightbox-modal').classList.remove('hidden');
      renderLightboxSlide();
    },
    syncPhoto:entries=>{
      const item=state.lightboxItems[state.lightboxIndex];
      if (item?.space && !entries.some(e=>e.source?.file?.url===item.downloadUrl)) closeLightbox();
    }});
  const archiveUI=window.archiveTools({state,toast:showToast,loadChats,loadDetails:loadChatDetails,renamedContact,deleted,reloadMessages:()=>loadMessages({isLiveRefresh:true})});

  const alerts=window.archiveDesktopAlerts({view:()=>chatStageEl.getClientRects().length&&!(isMobile()&&state.inspectorOpen)&&!document.querySelector('dialog[open],.modal-overlay:not(.hidden)')?state.activeChat?.chat_id:null,
    open:async target=>{const r=await fetch('/api/notification-chat?'+new URLSearchParams(target));if(!r.ok){showToast('That notification is no longer available.');return;}const c=await r.json();
      if (!$("status-modal").classList.contains("hidden")) closeStatusModal();
      for(const dialog of document.querySelectorAll('dialog[open]'))dialog.close();closeLightbox();for(const modal of document.querySelectorAll('.modal-overlay:not(.hidden)'))modal.classList.add('hidden');toggleInspector(false);resetAllSearchInputs(false);await selectChat(c);}});
  const sidebar=window.makeInboxSidebar({state,root:chatListEl,avatars:archiveUI,tick:liveUI.tick,initials:avatarInitials,color:avatarBg,time:formatShortListTime,header:renderActiveChatHeader,special:()=>isMobile()&&isSearchActive(),inline:renderMobileInlineSearch,toast:showToast});

  // --- UTILITIES ---
  function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  const graphemeSeg = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("und", { granularity: "grapheme" })
    : null;

  function splitGraphemes(str) {
    const s = String(str || "");
    if (!s) return [];
    if (graphemeSeg) return Array.from(graphemeSeg.segment(s), (x) => x.segment);
    return Array.from(s);
  }

  function highlightMatches(rawText, query) {
    const text = String(rawText ?? "");
    const tokens = query?.trim().split(/\s+/).filter(Boolean);
    if (!tokens?.length) return escapeHtml(text);
    const pattern = new RegExp(`(${tokens.slice(0,32).map(escapeRegExp).join("|")})`, "giu");
    return text.split(pattern).map((part,i) => i % 2 ? `<mark class="hl">${escapeHtml(part)}</mark>` : escapeHtml(part)).join("");
  }

  function formatRichText(rawText, highlightQuery = "") {
    if (!rawText) return "";
    const urlTokenRe = /(https?:\/\/[^\s<>"']+)/gi;
    const parts = String(rawText).split(urlTokenRe);
    return parts
      .map((part) => {
        if (/^https?:\/\//i.test(part)) {
          const cleanUrl = part.replace(/[.,;:!?)]+$/, "");
          const trailing = part.slice(cleanUrl.length);
          const safeUrl = escapeHtml(cleanUrl);
          return `<a href="${safeUrl}" target="_blank" rel="noreferrer noopener">${highlightMatches(cleanUrl, highlightQuery)}</a>${escapeHtml(trailing)}`;
        }
        return highlightMatches(part, highlightQuery);
      })
      .join("");
  }

  function avatarInitials(name, isGroup) {
    if (isGroup) return "👥";
    if (!name) return "?";
    const clean = String(name).normalize("NFC").replace(/^\+/, "").trim();
    if (!clean) return "?";
    if (/^\d+$/.test(clean)) return "#";
    const words = clean.split(/[\s._-]+/).filter(Boolean);
    const textWords = words.filter((w) => /[\p{L}\p{N}]/u.test(w));
    if (textWords.length >= 2) {
      const g1 = splitGraphemes(textWords[0]).find((g) => /[\p{L}\p{N}]/u.test(g)) || "";
      const g2 = splitGraphemes(textWords[1]).find((g) => /[\p{L}\p{N}]/u.test(g)) || "";
      return (g1 + g2).toUpperCase();
    }
    if (textWords.length === 1) {
      const letters = splitGraphemes(textWords[0]).filter((g) => /[\p{L}\p{N}]/u.test(g));
      if (letters.length > 0) return letters.slice(0, 2).join("").toUpperCase();
    }
    const graphemes = splitGraphemes(clean);
    if (graphemes.length === 0) return "?";
    return graphemes[0];
  }

  function avatarBg(seed) {
    let h = 0;
    const s = String(seed || "chat");
    for (let i = 0; i < s.length; i++) {
      h = (h * 31 + s.charCodeAt(i)) >>> 0;
    }
    const hues = [173, 196, 215, 152, 262, 28, 340, 188];
    const hue = hues[h % hues.length];
    return `hsl(${hue}, 48%, 34%)`;
  }

  function formatShortListTime(ts) {
    if (!ts) return "";
    const d = new Date(ts * 1000);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) {
      return d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true });
    }
    const diffDays = Math.floor((now - d) / 86400000);
    if (diffDays < 6 && diffDays >= 0) {
      return d.toLocaleDateString("en-IN", { weekday: "short" });
    }
    return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: d.getFullYear() !== now.getFullYear() ? "2-digit" : undefined });
  }

  // The archive groups days and transcript months in India time, even on a
  // device travelling outside India. Keep the timeline and calendar aligned.
  const archiveZone='Asia/Kolkata';
  const clockFormat=new Intl.DateTimeFormat("en-IN",{timeZone:archiveZone,hour:"2-digit",minute:"2-digit",hour12:true});
  const dayFormat=new Intl.DateTimeFormat("en-IN",{timeZone:archiveZone,weekday:"short",day:"2-digit",month:"short",year:"numeric"});
  const archiveDay=ts=>new Date((Number(ts)+19800)*1000).toISOString().slice(0,10);
  function formatTime(ts) { return ts ? clockFormat.format(ts*1000) : ""; }
  function formatFullDate(ts) { return ts ? dayFormat.format(ts*1000) : ""; }

  function formatExactDateTime(ts) {
    if (!ts) return "—";
    const d = new Date(ts * 1000);
    return d.toLocaleString("en-IN", {
      timeZone:archiveZone,
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true
    });
  }

  function formatYearMonthLabel(ym) {
    if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || "";
    const [y, m] = ym.split("-").map(Number);
    const d = new Date(y, m - 1, 1);
    return d.toLocaleDateString("en-IN", { month: "short", year: "numeric" });
  }

  function formatUptime(sec) {
    if (!sec) return "0m";
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function attachmentTitle(m) {
    return parseCleanDocTitle(m.document_name || m.file_name, Boolean(m.document_name));
  }

  function parseCleanDocTitle(fileName, original = false) {
    if (!fileName) return { title: "Attachment", ext: "FILE" };
    const dotIdx = fileName.lastIndexOf(".");
    const ext = dotIdx > 0 ? fileName.slice(dotIdx + 1).toUpperCase().slice(0, 5) : "FILE";
    if (original) return { title: fileName, ext };
    let base = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
    base = base.replace(/^\d{4}-\d{2}-\d{2}\s+\d{4}\s+(?:from|to)\s+.+?\s+-\s+/i, "");
    base = base.replace(/\s*\[(?:[a-f0-9]{5,8}|[a-f0-9]{24})\]$/i, "");
    return { title: base.trim() || fileName, ext };
  }

  function extBadgeClass(ext) {
    const e = String(ext || "").toLowerCase();
    if (e === "pdf") return "pdf";
    if (["xls", "xlsx", "xlsm", "csv"].includes(e)) return "xls";
    if (["zip", "rar", "7z", "json", "xml"].includes(e)) return "zip";
    return "";
  }

  function showToast(msg) {
    const box = $("toast-container");
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    box.replaceChildren(el);
    setTimeout(() => {
      el.remove();
    }, 2300);
  }

  async function copyToClipboard(text, label = "Copied") {
    try {
      await navigator.clipboard.writeText(text);
      showToast(label);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(label);
    }
  }

  // --- THEME ---
  function applyTheme(theme) {
    state.theme = theme === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", state.theme);
    localStorage.setItem("wa_archive_theme", state.theme);
    $("icon-sun").classList.toggle("hidden", state.theme === "light");
    $("icon-moon").classList.toggle("hidden", state.theme === "dark");
    const metaTheme = $("meta-theme-color");
    if (metaTheme) metaTheme.setAttribute("content", state.theme === "light" ? "#ffffff" : "#0c1116");
  }

  // --- MOBILE NAVIGATION & HISTORY ---
  function setMobilePane(pane, pushHistory = false) {
    if (state.primaryMode === 'spaces') return;
    appEl.setAttribute("data-mobile-pane", pane);
    if (pane === "sidebar") sidebar.restoreScroll();
    if (pushHistory && isMobile() && pane === "chat" && !history.state?.waPane) {
      history.pushState({ waPane: "chat" }, "");
    }
  }

  window.addEventListener("popstate", () => {
    if (leavingStatus) { leavingStatus = false; return; }
    const infoDlg = $("message-info-dialog");
    if (infoDlg?.open) {
      infoDlg.close();
      return;
    }
    if (!$("lightbox-modal").classList.contains("hidden")) {
      closeLightbox();
      return;
    }
    if (!$("transcript-modal").classList.contains("hidden")) {
      $("transcript-modal").classList.add("hidden");
      return;
    }
    if (!$("bulk-download-modal").classList.contains("hidden")) {
      $("bulk-download-modal").classList.add("hidden");
      return;
    }
    if (!$("new-message-modal").classList.contains("hidden")) {
      $("new-message-modal").classList.add("hidden");
      return;
    }
    if (!$("status-modal").classList.contains("hidden")) {
      closeStatusModal();
      return;
    }
    if (state.primaryMode === "spaces") return spacesUI.back();
    if (state.inspectorOpen && isMobile()) {
      toggleInspector(false);
      return;
    }
    if (isMobile() && appEl.getAttribute("data-mobile-pane") === "chat") {
      if (state.primaryMode === "vault") returnToList();
      else setMobilePane("sidebar", false);
    }
  });

  function hasActiveAdvancedFilters() {
    return Boolean(
      state.searchChatId ||
      state.searchDirection !== "all" ||
      state.searchFromDate ||
      state.searchToDate ||
      state.searchCategory !== "All"
    );
  }

  function isSearchActive() {
    return Boolean(state.globalQuery.trim()) || hasActiveAdvancedFilters();
  }

  // --- STAGE VISIBILITY ---
  function updateMainStageVisibility() {
    const showDesktopSearch = isSearchActive() && !state.inspectingResult && state.primaryMode !== "vault" && !isMobile();
    $("back-results").classList.toggle("hidden", !isSearchActive() || !state.inspectingResult);
    emptyStageEl.classList.toggle("hidden", showDesktopSearch || state.primaryMode === "vault" || Boolean(state.activeChat));
    searchStageEl.classList.toggle("hidden", !showDesktopSearch);
    vaultStageEl.classList.toggle("hidden", showDesktopSearch || state.primaryMode !== "vault");
    chatStageEl.classList.toggle("hidden", showDesktopSearch || state.primaryMode === "vault" || !state.activeChat);
  }

  // --- STATUS & HEADER RENDERING ---
  let connRevision=0,statsRevision=0;
  async function loadStatus() {
    const conn=connRevision,stats=statsRevision;
    try {
      const res = await fetch("/api/status");
      const data = await res.json();
      if (data && !data.error) {
        if(conn!==connRevision)for(const k of ['state','qr','qrDataUrl'])data[k]=state.status[k];if(stats!==statsRevision)data.stats=state.status.stats;
        const wasOpen = state.status.state === "open";
        state.status = data;
        renderConnectionUI();
        if (!wasOpen && state.status.state === "open") archiveUI.retry();
        return true;
      }
    } catch {}
  }

  // The dot is the connection; the symbol inside the cloud is the last
  // reported backup. Use the normal status snapshot and live events only.
  function renderSystemStatus() {
    const s = state.status;
    const button = $("btn-system-status");
    const live = connectedFeed && s.state === "open";
    const link = !connectedFeed ? "Live updates disconnected" :
      live ? (s.pendingMediaDownloads > 0 ? `Syncing (${s.pendingMediaDownloads})` : "Live") :
      s.state === "qr" ? "Scan QR" : s.state === "logged_out" ? "Logged out" : s.state || "Connecting";
    const dot = live ? "open" : s.state === "logged_out" ? "error" : "";
    const indicator = $("conn-dot");
    if (indicator.className !== `status-dot ${dot}`) indicator.className = `status-dot ${dot}`;
    const {database, session} = s.backup || {};
    let backup, label, symbol;
    if (s.dbBackupRunning) {
      backup = "pending"; label = "Backup in progress"; symbol = "M9 13h.01M12 13h.01M15 13h.01";
    } else if (database === "failed" || session === "failed" || session === "skipped") {
      backup = "failed"; label = "Backup incomplete"; symbol = "M12 9v4m0 3h.01";
    } else if (database === "verified" && session === "verified" && s.lastDbBackupAt) {
      const stale = Date.now() - s.lastDbBackupAt > 24 * 3600000;
      backup = stale ? "warning" : "verified";
      label = stale ? "Last backup over 24 hours ago" : "Last backup verified";
      symbol = stale ? "M12 9v4m0 3h.01" : "m9 13 2 2 4-4";
    } else {
      backup = "unknown"; label = "Backup unconfirmed"; symbol = "M9 13h.01M12 13h.01M15 13h.01";
    }
    if (button.dataset.backup !== backup) {
      button.dataset.backup = backup;
      $("backup-symbol").setAttribute("d", symbol);
    }
    const summary = `${link} · ${label}`;
    if ($("system-summary").textContent !== summary) {
      $("system-summary").textContent = summary;
      button.title = `System & Backup — ${summary}`;
      button.setAttribute("aria-label", button.title);
    }
  }

  function renderConnectionUI() {
    const s = state.status;
    renderSystemStatus();
    renderListTotals();

    const alertSlot = $("sidebar-alert-slot");
    if (s.state === "qr" && s.qrDataUrl) {
      alertSlot.innerHTML = `
        <div class="alert-banner warn">
          <div><strong>Link WhatsApp Companion:</strong> Open WhatsApp → Linked Devices → Link a Device</div>
          <img src="${escapeHtml(s.qrDataUrl)}" alt="WhatsApp QR" class="qr-preview-img" />
        </div>
      `;
    } else if (s.state === "logged_out") {
      alertSlot.innerHTML = `
        <div class="alert-banner danger">
          <strong>Session disconnected.</strong> Remove <code>auth_info</code> on the VM and restart to pair again.
        </div>
      `;
    } else if (s.state === "reconnecting") {
      alertSlot.innerHTML = `
        <div class="alert-banner warn">Reconnecting to WhatsApp servers...</div>
      `;
    } else {
      alertSlot.innerHTML = "";
    }
  }

  // --- CHATS LIST ---
  function loadChats(){return sidebar.load();}
  function renderSidebarList(){sidebar.render();}
  async function byId(id){return (await (await fetch('/api/chats?chat_id='+encodeURIComponent(id))).json())[0];}
  const optionSeq={};async function optionsFor(select,input,selected){const v=optionSeq[select]=(optionSeq[select]||0)+1,el=$(select),old=el.selectedOptions[0],all=select==='bulk-chat-select'?'ALL':'';
    try{const rows=await(await fetch('/api/chat-options?q='+encodeURIComponent($(input).value))).json();if(optionSeq[select]!==v)return;const opts=[new Option('All chats and groups',all),...rows.map(c=>new Option((c.is_group?'👥 ':'')+c.display_name,c.chat_id))];if(selected&&selected!==all&&!opts.some(o=>o.value===selected))opts.push(new Option(old?.value===selected?old.textContent:state.activeChat?.chat_id===selected?state.activeChat.display_name:selected,selected));el.replaceChildren(...opts);el.value=selected||all;}catch{} }

  function renderMobileInlineSearch() {
    const results = displayRows(state.searchResults || []);
    const catPills = ["All", "SavedFiles", "Documents", "Photos", "AudioAll", "Videos", "TextOnly"]
      .map((cat) => {
        const labels = { All: "All", SavedFiles: "Files", Documents: "Docs", Photos: "Photos", AudioAll: "Audio", Videos: "Videos", TextOnly: "Text" };
        return `<button type="button" class="chip ${state.searchCategory === cat ? "active" : ""}" data-inline-search-cat="${cat}">${labels[cat]}</button>`;
      })
      .join("");

    let bodyHtml = "";
    if (state.searchLoading) {
      bodyHtml = `<div style="padding:26px;text-align:center;color:var(--text-muted)">Searching archive...</div>`;
    } else if (results.length === 0) {
      bodyHtml = `<div style="padding:26px;text-align:center;color:var(--text-muted)">No matches found for current search &amp; filters.</div>`;
    } else {
      bodyHtml = results.map((m) => renderSearchCardHtml(m)).join("") + moreResultsButton();
    }

    chatListEl.innerHTML = `
      <div class="filter-strip" style="position:sticky;top:0;z-index:3">${catPills}</div>
      <div style="padding:10px 10px 24px">
        ${state.searchChatId ? `<p class="stage-subtitle">In ${escapeHtml($("search-chat-scope").selectedOptions[0]?.textContent || state.searchChatId)}</p>` : ""}
        ${bodyHtml}
      </div>
    `;
    watchPreviews(chatListEl);
  }

  // --- SELECTING A CHAT & LOADING MESSAGES ---
  function focusComposerOnDesktop() {
    if (isMobile()) return;
    if (!state.activeChat || chatStageEl.classList.contains("hidden")) return;
    if (document.querySelector("dialog[open], .modal-overlay:not(.hidden)")) return;
    const active = document.activeElement;
    if (active && (
      active.id === "global-search-input" ||
      active.id === "inchat-search-input" ||
      active.closest("#adv-search-panel") ||
      active.closest("#inspector-drawer") ||
      active.closest("#conversation-tools")
    )) return;
    const input = $("composer-input");
    if (input && !input.disabled) {
      input.focus({ preventScroll: true });
    }
  }

  function renderMonthFilterBanner() {
    const banner = $("month-filter-banner");
    if (!banner) return;
    const ym = state.selectedMonth;
    if (!ym || !state.activeChat) {
      banner.classList.add("hidden");
      return;
    }
    const months = state.activeChatDetails?.months || [];
    const idx = months.findIndex((m) => m.year_month === ym);
    const meta = idx >= 0 ? months[idx] : null;
    const countPart = meta ? ` · ${Number(meta.msg_count || 0).toLocaleString()} msgs` : "";
    $("month-filter-label").textContent = `📅 ${formatYearMonthLabel(ym)} (${ym})${countPart}`;
    // months[] is sorted DESC (newest first): prev older month is idx + 1, next newer month is idx - 1
    const prevBtn = $("btn-month-prev");
    const nextBtn = $("btn-month-next");
    if (prevBtn) {
      const hasPrev = idx >= 0 && idx + 1 < months.length;
      prevBtn.disabled = !hasPrev;
      prevBtn.dataset.targetMonth = hasPrev ? months[idx + 1].year_month : "";
    }
    if (nextBtn) {
      const hasNext = idx > 0;
      nextBtn.disabled = !hasNext;
      nextBtn.dataset.targetMonth = hasNext ? months[idx - 1].year_month : "";
    }
    banner.classList.remove("hidden");
  }

  let closedComposer = null;
  function closeDesktopChat(switching = false) {
    const row = !switching && chatListEl.querySelector('.chat-item.active');
    closedComposer = state.activeChat;
    ++openRequest; ++timelineVersion;
    state.activeChat = state.activeChatDetails = null;
    state.inspectingResult=false;
    resetMatchSearch();
    state.messages = []; state.latestTimeline = '';
    state.selectedMonth = '';
    renderMonthFilterBanner();
    deltaIds.clear(); fullDelta = false; deltaChat = '';
    releaseTimeline();
    $('inspector-body').replaceChildren();
    if (switching) return;
    setMobilePane('sidebar');
    updateMainStageVisibility(); renderSidebarList(); liveUI.refresh();
    (row?.isConnected ? row : $('global-search-input')).focus({preventScroll:true});
  }

  async function selectChat(chatOrId, targetMsgId = null) {
    $('chat-calendar').close();
    const epoch=eraseVersion,request=++openRequest;
    const chat = typeof chatOrId === "string"
      ? state.chats.find((c) => c.chat_id === chatOrId)||await byId(chatOrId)
      : chatOrId;
    if (!chat||epoch!==eraseVersion||request!==openRequest) return;
    const resumeComposer = closedComposer?.chat_id===chat.chat_id && closedComposer.incarnation===chat.incarnation;
    closedComposer = null;

    // A search result, Vault jump or notification can belong to either
    // section. Keep both sections' filters and the global result set intact.
    const owner = chat.is_group ? "groups" : "chats";
    if (state.primaryMode !== "chats" || sidebar.section !== owner) {
      sidebar.choose(owner);
      setSection("chats");
    }

    state.inspectingResult = isSearchActive();
    resetMatchSearch();

    if (state.activeChat?.chat_id !== chat.chat_id || state.activeChat?.incarnation !== chat.incarnation) {
      liveUI.clearSelection();
      state.messages=[];
      releaseTimeline();
      state.activeChatDetails=null;
      $('inspector-body').replaceChildren();
      $('month-jump-select').replaceChildren(new Option('Latest',''));
      if (!resumeComposer) $("composer-input").value='';
      autoResizeComposerInput();
      $("conversation-tools").open=false;
    }
    state.activeChat = chat;
    state.chatCategory = "All";
    state.inChatQuery = "";
    state.selectedMonth = "";
    clearComposerReply();
    if (!resumeComposer) clearStagedFiles();
    $("inchat-search-input").value = "";
    $("inchat-search-bar").classList.add("hidden");
    $("btn-toggle-inchat-search").classList.remove("active");
    $("month-jump-select").value = "";
    syncCategoryChips();
    renderMonthFilterBanner();

    updateMainStageVisibility();
    setMobilePane("chat", true);
    renderActiveChatHeader();
    sidebar.paint();
    if (resumeComposer) autoResizeComposerInput();
    liveUI.refresh();
    requestAnimationFrame(() => focusComposerOnDesktop());

    await loadMessages({ targetMsgId, opening:true });
    if(request!==openRequest||state.activeChat?.chat_id!==chat.chat_id)return;
    loadChatDetails(chat.chat_id);
    focusComposerOnDesktop();
  }

  function renderActiveChatHeader() {
    const c = state.activeChat;
    if (!c) return;
    const av = $("active-chat-avatar");
    const gen = c.incarnation || "";
    const label = c.display_name || "";
    const needsAvatarReset =
      av.dataset.photo !== c.chat_id ||
      av.dataset.generation !== gen ||
      (av.dataset.label !== label && !av.querySelector("img"));
    if (needsAvatarReset) {
      av.classList.remove("has-photo");
      av.textContent = avatarInitials(c.display_name, c.is_group);
      av.dataset.photo = c.chat_id;
      av.dataset.generation = gen;
      av.dataset.label = label;
      archiveUI.header(av);
    }
    av.style.background = avatarBg(c.chat_id);

    $("active-chat-name").textContent = c.display_name || c.chat_id;
    const phoneEl = $("active-chat-phone");
    if (c.phone_number && c.display_name !== c.phone_number) {
      phoneEl.textContent = c.phone_number;
      phoneEl.classList.remove("hidden");
    } else {
      phoneEl.classList.add("hidden");
    }

    $("active-chat-meta").textContent = `${c.archived_at?'Archived':c.is_group?'Group conversation':'Direct conversation'} · ${Number(c.msg_count||0).toLocaleString()} messages`;
    liveUI.paintPresence();
  }

  let detailRequest=0,detailController;
  async function loadChatDetails(chatId) {
    if(state.activeChat?.chat_id!==chatId)return;
    detailController?.abort();
    detailController=new AbortController();
    const request=++detailRequest;
    try {
      const res = await fetch(`/api/chat-details?chat_id=${encodeURIComponent(chatId)}`,{priority:'low',signal:detailController.signal});
      const data = await res.json();
      if (request!==detailRequest || !res.ok || !state.activeChat || state.activeChat.chat_id !== chatId || (data.chat?.incarnation && data.chat.incarnation !== state.activeChat.incarnation)) return;
      state.activeChatDetails = data;

      const monthSel = $("month-jump-select");
      const months = data.months || [];
      monthSel.innerHTML = `<option value="">Latest</option>` + months
        .map((m) => `<option value="${escapeHtml(m.year_month)}" ${state.selectedMonth === m.year_month ? "selected" : ""}>${escapeHtml(m.year_month)} (${m.msg_count})</option>`)
        .join("");

      renderMonthFilterBanner();
      if (state.inspectorOpen) {
        renderInspector();
      }
    } catch {}
  }

  // Only the newest page is reusable. Keep immutable wire text in this tab
  // while live invalidations are connected. Never prefetch presence or reads.
  const messagePageSize=250, recentPages=new Map();
  const pageLifetime=15*60000, pageFresh=30000, pageLimit=384*1024;
  let connectedFeed=false, pageCheck, checkTimer, hiddenAt=0;
  async function requestPage(params,options={}){
    const res=await fetch(`/api/messages?${params}`,{priority:'high',...options});
    if(!res.ok)throw Error(params.has('around_msg_id')&&res.status===404?'That message is no longer in the archive.':'Could not load the conversation.');
    return {text:await res.text(),older:res.headers.get('X-Has-Older')==='1',newer:res.headers.get('X-Has-Newer')==='1'};
  }
  function expirePage(id,until){
    if(recentPages.get(id)?.until===until)recentPages.delete(id);
  }
  function latestParams(id){
    return new URLSearchParams({chat_id:id,category:'All',limit:messagePageSize,previews:1});
  }
  function firstPage(c,opening=false){
    const id=c.chat_id,old=recentPages.get(id);
    if(old&&connectedFeed&&old.generation===c.incarnation&&old.count===c.msg_count&&old.last===c.last_message_ts&&old.until>Date.now()){
      if(opening){recentPages.delete(id);recentPages.set(id,old);}
      return old.page;
    }
    const page=requestPage(latestParams(id));
    if(!connectedFeed||!c.incarnation)return page;
    const item={generation:c.incarnation,count:c.msg_count,last:c.last_message_ts,until:Date.now()+pageFresh,page};
    recentPages.delete(id);
    recentPages.set(id,item);
    if(recentPages.size>8)recentPages.delete(recentPages.keys().next().value);
    const expire=()=>{if(recentPages.get(id)===item)recentPages.delete(id);};
    // A media-heavy 250-row page can exceed 180k characters.
    page.then(data=>{
      if(data.text.length>pageLimit)return expire();
      if(recentPages.get(id)!==item)return;
      item.checked=Date.now();
      item.until=item.checked+pageLifetime;
      setTimeout(expirePage,pageLifetime,id,item.until);
    },expire);
    return page;
  }
  // Show a warm page immediately, then check older snapshots for missed
  // receipts or other changes. A late check must never replace a newer view.
  function stopPageCheck(){
    clearTimeout(checkTimer);
    pageCheck?.abort();
  }
  function schedulePageCheck(id,version,shown){
    const item=recentPages.get(id);
    if(!item?.checked||Date.now()-item.checked<pageFresh||document.hidden||!connectedFeed)return;
    // Let quick switches settle before using bandwidth for a second read.
    checkTimer=setTimeout(()=>recheckPage(id,version,shown,item),350);
  }
  async function recheckPage(id,version,shown,item){
    if(version!==timelineVersion||recentPages.get(id)!==item||document.hidden)return;
    const controller=pageCheck=new AbortController();
    try{
      const fresh=await requestPage(latestParams(id),{priority:'low',signal:controller.signal});
      if(controller.signal.aborted||version!==timelineVersion||recentPages.get(id)!==item||
         state.activeChat?.chat_id!==id||state.activeChat.incarnation!==item.generation)return;
      item.checked=Date.now();
      if(fresh.text.length>pageLimit)recentPages.delete(id);
      else item.page=Promise.resolve(fresh);
      pageCheck=null;
      if(fresh.text!==shown.text||fresh.older!==shown.older||fresh.newer!==shown.newer)
        await loadMessages({isLiveRefresh:true,verifiedPage:fresh});
    }catch{
      if(!controller.signal.aborted&&recentPages.get(id)===item)recentPages.delete(id);
    }finally{if(pageCheck===controller)pageCheck=null;}
  }
  let hoverTimer;
  function warmChat(item){
    if(!connectedFeed||document.hidden||navigator.connection?.saveData||!item?.isConnected)return;
    const c=state.chats.find(row=>row.chat_id===item.dataset.chatId);
    if(c&&state.activeChat?.chat_id!==c.chat_id)firstPage(c).catch(()=>{});
  }
  chatListEl.addEventListener('pointerover',e=>{
    const item=e.target.closest('.chat-item');
    if(!item||item.contains(e.relatedTarget)||e.pointerType!=='mouse')return;
    clearTimeout(hoverTimer);
    hoverTimer=setTimeout(()=>warmChat(item),80);
  });
  chatListEl.addEventListener('pointerout',e=>{
    const item=e.target.closest('.chat-item');
    if(item&&!item.contains(e.relatedTarget))clearTimeout(hoverTimer);
  });
  chatListEl.addEventListener('pointerdown',e=>{
    if(e.button===0&&!e.target.closest('.avatar'))warmChat(e.target.closest('.chat-item'));
  });
  function resetPages(){recentPages.clear();stopPageCheck();clearTimeout(hoverTimer);}
  window.addEventListener('pagehide',resetPages);
  window.addEventListener('offline',resetPages);
  document.addEventListener('freeze',resetPages);
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden){
      hiddenAt=Date.now();
      clearTimeout(hoverTimer);
      stopPageCheck();
    }else{
      // An active chat already warms the connection with its foreground view.
      if(hiddenAt&&Date.now()-hiddenAt>=pageFresh&&!state.activeChat&&connectedFeed)loadStatus();
      hiddenAt=0;
    }
  });

  let timelineRequests=0, timelineVersion=0;
  async function loadMessages({ targetMsgId = null, yearMonth = undefined, mode = "replace", isLiveRefresh = false, opening=false, verifiedPage=null, dateJump=false } = {}) {
    if (!state.activeChat) return;
    if (yearMonth!==undefined) resetMatchSearch();
    stopPageCheck();
    const chatId = state.activeChat.chat_id;
    const v=++timelineVersion, namesAtStart=nameRevision;timelineRequests++;
    state.latestTimeline='';
    const distFromBottomBefore = messagesViewportEl.scrollHeight - messagesViewportEl.scrollTop - messagesViewportEl.clientHeight;

    if (targetMsgId) {
      state.chatCategory = "All";
      syncCategoryChips();
      state.selectedMonth = "";
      $("month-jump-select").value = "";
    } else if (yearMonth !== undefined) {
      state.selectedMonth = yearMonth;
      $("month-jump-select").value = yearMonth;
    }
    const activeMonth = targetMsgId ? "" : (state.selectedMonth || "");
    renderMonthFilterBanner();

    const params = new URLSearchParams({
      chat_id: chatId,
      category: state.chatCategory,
      limit: messagePageSize
    });

    if (activeMonth) {
      params.set("year_month", activeMonth);
    }

    if (targetMsgId) {
      params.set("around_msg_id", targetMsgId);
      if (state.activeChat.incarnation) params.set("incarnation",state.activeChat.incarnation);
      state.viewingHistoricalSlice = true;
    } else if (mode === "older" && state.messages.length > 0) {
      const oldest = state.messages[0];
      params.set("before_ts", String(oldest.timestamp));
      if (oldest._rowid) params.set("before_rowid", String(oldest._rowid));
    } else if (mode === "newer" && state.messages.length > 0) {
      const newest = state.messages[state.messages.length - 1];
      params.set("after_ts", String(newest.timestamp));
      if (newest._rowid) params.set("after_rowid", String(newest._rowid));
    } else {
      state.viewingHistoricalSlice = Boolean(activeMonth);
    }

    const olderBtn = $("btn-load-older");
    const newerBtn = $("btn-load-newer");
    if (mode === "older" && olderBtn) olderBtn.disabled = true;
    if (mode === "newer" && newerBtn) newerBtn.disabled = true;

    const prevScrollHeight = messagesViewportEl.scrollHeight;
    const prevScrollTop = messagesViewportEl.scrollTop;

    try {
      const latest=opening&&!targetMsgId&&!activeMonth&&state.chatCategory==='All';
      if(!latest&&!verifiedPage&&mode==='replace')recentPages.delete(chatId);
      const page=verifiedPage||await (latest?firstPage(state.activeChat,true):requestPage(params));
      const {text,older:hasOlderHeader,newer:hasNewerHeader}=page;
      if (v!==timelineVersion||state.activeChat?.chat_id !== chatId) return;
      const rows = page.rows || JSON.parse(text);
      if (!Array.isArray(rows)) return;
      rows.forEach(liveUI.reconcileRow);

      if (mode === "older") {
        if (rows.length > 0) {
          const seen = new Set(state.messages.map((m) => m.msg_id));
          const uniqueOlder = rows.filter((m) => !seen.has(m.msg_id));
          state.messages = [...uniqueOlder, ...state.messages];
        }
        state.hasOlder = hasOlderHeader && rows.length > 0;
      } else if (mode === "newer") {
        if (rows.length > 0) {
          const seen = new Set(state.messages.map((m) => m.msg_id));
          const uniqueNewer = rows.filter((m) => !seen.has(m.msg_id));
          state.messages = [...state.messages, ...uniqueNewer];
        }
        state.hasNewer = hasNewerHeader && rows.length > 0;
        if (!state.hasNewer && !activeMonth) state.viewingHistoricalSlice = false;
      } else {
        state.messages = rows;
        state.hasOlder = hasOlderHeader;
        state.hasNewer = hasNewerHeader;
      }

      state.highlightedMsgId = targetMsgId || (state.inChatQuery ? state.highlightedMsgId : null);
      renderMessages();
      if(latest)schedulePageCheck(chatId,v,page);
      if (namesAtStart!==nameRevision) scheduleMetadata();

      requestAnimationFrame(() => {
        if(v!==timelineVersion||state.activeChat?.chat_id!==chatId)return;
        if (mode === "older") {
          messagesViewportEl.scrollTop = messagesViewportEl.scrollHeight - prevScrollHeight + prevScrollTop;
        } else if (mode === "newer") {
          // Keep current reading position
        } else if (targetMsgId) {
          // A paired video may render both message IDs in its parent's bubble.
          const targetEl = document.getElementById(`msg-${targetMsgId}`)?.closest('.msg-row') ||
            messagesListEl.querySelector('.msg-bubble.highlighted')?.closest('.msg-row');
          if (targetEl) {
            if (dateJump) scrollToDay(targetEl);
            else scrollToMatch(targetEl);
          }
        } else if (activeMonth) {
          messagesViewportEl.scrollTop = 0;
        } else if (isLiveRefresh && distFromBottomBefore > 180) {
          messagesViewportEl.scrollTop = prevScrollTop;
        } else {
          messagesViewportEl.scrollTop = messagesViewportEl.scrollHeight;
        }
        updateJumpLatestButton();
        if(!state.hasNewer&&!state.viewingHistoricalSlice&&!state.selectedMonth&&!state.inChatQuery.trim()&&state.chatCategory==='All')state.latestTimeline=chatId;
        liveUI.scheduleReads();
      });
    } catch (err) { if(v===timelineVersion)showToast(err.message); } finally{
      if (olderBtn) olderBtn.disabled = false;
      if (newerBtn) newerBtn.disabled = false;
      timelineRequests--;
      scheduleDeltas();
    }
  }

  // Keep both wire IDs in state for pagination, live updates and receipts.
  // Only combine rows in the rendered view, including across page boundaries.
  function displayRows(rows) {
    if (!rows.some(m=>m.video_pair)) return rows;
    const children=new Map(), merged=new Map(), hidden=new Set();
    const key=(m,id)=>m.chat_id+'\0'+id;
    for (const m of rows) {
      if (!m.video_pair) continue;
      const parent=key(m,m.video_pair.parent);
      children.set(parent,children.has(parent) ? null : m);
    }
    for (const m of rows) {
      if (m.media_category!=='Videos' || m.media_status!=='saved' || m.revoked_at || m.edited_at) continue;
      const child=children.get(key(m,m.msg_id));
      if (!child || child.from_me!==m.from_me) continue;
      merged.set(m,{...m,videoChild:child});
      hidden.add(child);
    }
    return rows.filter(m=>!hidden.has(m)).map(m=>merged.get(m)||m);
  }

  function messageAttrs(m) {
    const id=escapeHtml(m.msg_id);
    return `id="msg-${id}" ${m.wa_unread ? `data-wa-unread="${id}"` : ''} ${m.ui_unread ? `data-ui-unread="${id}"` : ''}`;
  }

  let canPlayHevc;
  function videoSources(m) {
    const hd=m.videoChild || m, pair=hd.video_pair;
    if (!pair || hd.media_status!=='saved') return {play:mediaUrl(m)};
    // A search or page can contain only the HD row. Resolve its companion
    // by stable chat/message ID without exposing a second path or raw metadata.
    const base=m.videoChild ? mediaUrl(m) : pair.ready
      ? '/api/media?'+new URLSearchParams({chat:m.chat_id,mid:pair.parent}) : '';
    const original=mediaUrl(hd);
    if (pair.hevc) canPlayHevc ??= !!document.createElement('video').canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"');
    const preferHD=!pair.hevc || canPlayHevc;
    return {play:preferHD ? original : base, fallback:preferHD ? base : '', hd:original, base};
  }

  function videoPlayer(s,vault=false) {
    if (!s.play) return '<span class="att-status-note">HD video requires HEVC playback</span>';
    const fallback=s.fallback ? `data-fallback="${escapeHtml(s.fallback)}"` : '';
    return `<video controls playsinline preload="metadata" class="${vault?'vault-video':'att-video awaiting-size'}" src="${escapeHtml(s.play)}" ${fallback}></video>`;
  }

  function handleVideoLoad(event) {
    const v=event.target;
    if (v.tagName!=='VIDEO') return;
    if (event.type==='loadedmetadata' && v.videoWidth && v.videoHeight) {
      // Measure before releasing the placeholder: a tall video can otherwise
      // push the latest message and its controls below the chat viewport.
      if (v.classList.contains('awaiting-size')) {
        const vp=messagesViewportEl;
        const atBottom=vp.contains(v) && vp.scrollHeight-vp.clientHeight-vp.scrollTop<2;
        v.classList.remove('awaiting-size');
        if (atBottom) vp.scrollTop=vp.scrollHeight;
      }
      return;
    }
    // Some browsers report HEVC support but load only the audio track.
    if (!v.dataset.fallback) return;
    const resume=!v.paused;
    const url=v.dataset.fallback;
    delete v.dataset.fallback;
    v.src=url;
    const open=v.closest('.vault-card')?.querySelector('[data-video-open]');
    if (open) open.href=url;
    if (resume) v.play().catch(()=>{});
  }
  document.addEventListener('loadedmetadata',handleVideoLoad,true);
  document.addEventListener('error',handleVideoLoad,true);

  function videoDownloads(s) {
    const link=(url,label)=>`<a class="att-action-link" href="${escapeHtml(url)}&amp;download=1" download>${label}</a>`;
    return link(s.hd,'Download HD') + (s.base ? link(s.base,'Download compatible') : '');
  }

  function renderAttachmentHtml(m, highlightQ = "", timeline = false) {
    if (!m.media_category && !m.file_name) return "";

    if (m.media_status === "expired") {
      const parsed = attachmentTitle(m);
      return `
        <div class="att-status-note expired">
          <span>⚠️</span>
          <div style="min-width:0">
            <div class="att-file-label" style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${highlightMatches(parsed.title, highlightQ)}</div>
            <div style="font-size:10.5px;opacity:0.85">Expired on WhatsApp servers before archive</div>
          </div>
        </div>
      `;
    }

    if (m.media_status === "pending" || m.media_status === "failed") {
      const parsed = attachmentTitle(m);
      return `
        <div class="att-status-note">
          <span>⏳</span>
          <div style="min-width:0">
            <div class="att-file-label" style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${highlightMatches(parsed.title, highlightQ)}</div>
            <div style="font-size:10.5px">${m.media_status === "pending" ? "Downloading media..." : "Queued for retry"}</div>
          </div>
        </div>
      `;
    }

    if (!m.media_rel_path) return "";
    const viewUrl = mediaUrl(m);
    const dlUrl = viewUrl+'&download=1';
    const driveUrl = m.drive_file_id ? `https://drive.google.com/file/d/${encodeURIComponent(m.drive_file_id)}/view` : "";

    if (m.media_category === "Photos") {
      // A newly arrived image can be shown with the update itself. This is
      // a display-sized preview, not WhatsApp's tiny embedded thumbnail.
      const preview=m.arrival_preview&&!originals.has(viewUrl)
        ? `src="data:image/jpeg;base64,${escapeHtml(m.arrival_preview)}"` : '';
      return `
        <button type="button" class="att-photo-btn" data-lightbox-path="${escapeHtml(m.media_rel_path)}" data-lightbox-drive="${escapeHtml(driveUrl)}" data-lightbox-title="${escapeHtml(m.file_name || "Photo")}" data-lightbox-sub="${escapeHtml(formatFullDate(m.timestamp) + " " + formatTime(m.timestamp))}">
          <img ${preview} data-original="${escapeHtml(viewUrl)}" data-ratio="${Number.isFinite(m.photo_ratio)&&m.photo_ratio>0?m.photo_ratio:''}" alt="${escapeHtml(m.file_name || "Photo")}" decoding="async" />
        </button>
      `;
    }

    if (m.media_category === "Stickers") {
      return `
        <button type="button" class="att-sticker-btn" data-lightbox-path="${escapeHtml(m.media_rel_path)}" data-lightbox-drive="${escapeHtml(driveUrl)}" data-lightbox-title="${escapeHtml(m.file_name || "Sticker")}" data-lightbox-sub="${escapeHtml(formatFullDate(m.timestamp))}">
          <img data-original="${escapeHtml(viewUrl)}" alt="Sticker" decoding="async" />
        </button>
      `;
    }

    if (m.media_category === "Videos") {
      const sources=videoSources(m);
      const player=videoPlayer(sources);
      if (!m.videoChild && !sources.hd) return player;
      const alias=timeline && m.videoChild ? messageAttrs(m.videoChild) : '';
      return `<div ${alias}>${player}${sources.hd ? `<div class="video-downloads">${videoDownloads(sources)}</div>` : ''}</div>`;
    }

    if (m.media_category === "Voice Notes" || m.media_category === "Audio") {
      const parsed = attachmentTitle(m);
      const driveLinkHtml = driveUrl ? ` · <a href="${escapeHtml(driveUrl)}" target="_blank" rel="noreferrer">Drive ↗</a>` : "";
      return `
        <div class="att-audio-wrap">
          <audio controls preload="none">
            <source src="${viewUrl}" type="${escapeHtml(m.mime_type || "audio/ogg")}" />
          </audio>
          <div class="att-audio-label">${escapeHtml(parsed.title)} · <a href="${dlUrl}" download>Download</a>${driveLinkHtml}</div>
        </div>
      `;
    }

    const parsed = attachmentTitle(m);
    const badgeCls = extBadgeClass(parsed.ext);
    const driveBtnHtml = driveUrl
      ? `<a class="att-action-link" href="${escapeHtml(driveUrl)}" target="_blank" rel="noreferrer" title="Open directly in Google Drive">Drive ↗</a>`
      : "";
    return `
      <div class="att-doc-card">
        <div class="ext-badge ${badgeCls}">${escapeHtml(parsed.ext)}</div>
        <div class="att-doc-info">
          <div class="att-doc-title" title="${escapeHtml(parsed.title)}">${highlightMatches(parsed.title, highlightQ)}</div>
          <div class="att-doc-sub">${escapeHtml(m.media_category || "Document")}</div>
        </div>
        <div class="att-doc-actions">
          <a class="att-action-link" href="${viewUrl}" target="_blank" rel="noreferrer">Open</a>
          <a class="att-action-link" href="${dlUrl}" download>Save</a>
          ${driveBtnHtml}
        </div>
      </div>
    `;
  }

  function renderContactCardsHtml(m, hlQuery) {
    if (!Array.isArray(m.contacts) || m.contacts.length === 0) return "";
    const cards = m.contacts.map((c, idx) => {
      const name = c.name || "Contact";
      const subParts = [c.title, c.org].filter(Boolean);
      const subHtml = subParts.length
        ? `<div class="contact-card-sub">${escapeHtml(subParts.join(" · "))}</div>`
        : "";
      const phonesHtml = (c.phones || []).length
        ? (c.phones || []).map((p) => {
            const num = p.number || (p.waid ? `+${p.waid}` : "");
            const waTarget = p.waid || num.replace(/\D/g, "");
            return `
              <div class="contact-card-row">
                <div class="contact-card-num-wrap">
                  <span class="contact-card-num">${highlightMatches(num, hlQuery)}</span>
                  <span class="contact-card-label">${escapeHtml(p.label || "Phone")}</span>
                </div>
                <div class="contact-card-row-actions">
                  <button type="button" class="contact-card-btn" data-copy-text="${escapeHtml(num)}" title="Copy phone number">Copy</button>
                  ${waTarget ? `<button type="button" class="contact-card-btn primary" data-contact-chat="${escapeHtml(waTarget)}" data-contact-name="${escapeHtml(name)}" title="Message on WhatsApp">Message</button>` : ""}
                </div>
              </div>
            `;
          }).join("")
        : `<div class="contact-card-empty">No phone number in vCard</div>`;
      const emailsHtml = (c.emails || []).map((em) => `
        <div class="contact-card-row">
          <div class="contact-card-num-wrap">
            <span class="contact-card-num">${highlightMatches(em, hlQuery)}</span>
            <span class="contact-card-label">Email</span>
          </div>
          <div class="contact-card-row-actions">
            <button type="button" class="contact-card-btn" data-copy-text="${escapeHtml(em)}" title="Copy email">Copy</button>
          </div>
        </div>
      `).join("");
      return `
        <div class="contact-card">
          <div class="contact-card-head">
            <span class="avatar contact-card-av" style="background:${avatarBg(name)}">${escapeHtml(avatarInitials(name, false))}</span>
            <div class="contact-card-meta">
              <div class="contact-card-name">${highlightMatches(name, hlQuery)}</div>
              ${subHtml}
            </div>
          </div>
          <div class="contact-card-rows">${phonesHtml}${emailsHtml}</div>
        </div>
      `;
    }).join("");
    return `<div class="contact-cards">${cards}</div>`;
  }

  // The media endpoint is no-store. Share the original and its in-flight
  // request inside this tab, without writing private photos to disk.
  const originals=new Map(), downloads=new Map();
  let originalBytes=0;
  function discardOriginal(url){
    const entry=originals.get(url);
    if(!entry)return;
    URL.revokeObjectURL(entry.src);
    originalBytes-=entry.size;
    originals.delete(url);
  }
  function clearOriginals(chatId){
    const matches=url=>!chatId||new URL(url,location.href).searchParams.get('chat')===chatId;
    for(const [url,task] of downloads){
      if(!matches(url))continue;
      task.controller.abort();
      downloads.delete(url);
    }
    for(const url of originals.keys())if(matches(url))discardOriginal(url);
  }
  window.addEventListener('pagehide',event=>{if(!event.persisted)clearOriginals();});

  async function originalImage(url,priority='auto',timeline=false){
    const cached=originals.get(url);
    if(cached){
      originals.delete(url);
      originals.set(url,cached);
      return cached.src;
    }
    const running=downloads.get(url);
    if(running){
      if(!timeline)running.timeline=false; // also needed by the viewer or Vault
      return running.promise;
    }
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),45000);
    const promise=(async()=>{
      const r=await fetch(url,{signal:controller.signal,priority});
      if(!r.ok||!/^image\/(jpeg|png|webp|gif|avif)(;|$)/i.test(r.headers.get('Content-Type')||''))throw Error('Photo unavailable');
      const blob=await r.blob();
      if(!blob.size||controller.signal.aborted)throw Error('Incomplete photo');
      const src=URL.createObjectURL(blob);
      originals.set(url,{src,size:blob.size});
      originalBytes+=blob.size;
      while(originals.size>1&&(originals.size>96||originalBytes>24*1024*1024)){
        discardOriginal(originals.keys().next().value);
      }
      return src;
    })().finally(()=>{
      clearTimeout(timer);
      if(downloads.get(url)?.controller===controller)downloads.delete(url);
      schedulePreviews();
    });
    downloads.set(url,{promise,controller,timeline});
    return promise;
  }

  const waitingImages=new Map(), previewObservers=new Map();
  let previewFrame=0,lookaheadTimer,lookaheadReady=false;
  function releaseTimeline(){
    stopPageCheck();
    clearTimeout(lookaheadTimer);
    previewObservers.get(messagesViewportEl)?.disconnect();
    previewObservers.delete(messagesViewportEl);
    for(const [img,owner] of waitingImages)if(owner===messagesViewportEl)waitingImages.delete(img);
    messagesListEl.replaceChildren();
    messagesListEl.dataset.chat='';
    for(const [url,task] of downloads){
      if(!task.timeline)continue;
      downloads.delete(url);
      task.controller.abort();
    }
    detailController?.abort();
  }
  function schedulePreviews(){
    if(!previewFrame)previewFrame=requestAnimationFrame(pumpPreviews);
  }
  // Size the bubble and its caption together. The decoded photo takes
  // precedence for old messages without dimensions or with EXIF rotation.
  function sizePhoto(img,ratio){
    const frame=img.closest('.msg-bubble') || img.parentElement;
    frame.style.setProperty('--photo-ratio',String(ratio));
  }
  function showOriginal(img,priority){
    const url=img.dataset.original;
    const fail=()=>{
      if(!img.isConnected)return;
      if(originals.get(url)?.src===img.src)discardOriginal(url);
      if(img.src.startsWith('data:')&&img.naturalWidth)return;
      img.parentElement.dataset.photoState='failed';
    };
    originalImage(url,priority,messagesListEl.contains(img)).then(src=>{
      if(!img.isConnected)return;
      img.onload=()=>{
        if(!img.isConnected)return;
        const ratio=img.naturalWidth/img.naturalHeight;
        if(img.hasAttribute('data-ratio')&&ratio!==Number(img.dataset.ratio)){
          const vp=messagesViewportEl;
          const atBottom=vp.contains(img)&&vp.scrollHeight-vp.clientHeight-vp.scrollTop<2;
          sizePhoto(img,ratio);
          if(atBottom)vp.scrollTop=vp.scrollHeight;
        }
        delete img.parentElement.dataset.photoState;
      };
      img.onerror=fail;
      img.src=src;
    },fail);
  }
  function pumpPreviews(){
    previewFrame=0;
    if(document.hidden)return;
    const queue=[],bounds=new Map();
    for(const [img,root] of waitingImages){
      if(!img.isConnected){waitingImages.delete(img);continue;}
      if(!bounds.has(root))bounds.set(root,root.getBoundingClientRect());
      const box=bounds.get(root);
      if(!box.height)continue;
      const rect=img.getBoundingClientRect();
      if(!rect.height)continue;
      const distance=Math.max(0,box.top-rect.bottom,rect.top-box.bottom);
      queue.push({img,root,distance});
    }
    // Keep the normal 1200px window responsive. Once a chat has settled,
    // use at most two spare slots to warm the next few originals in order.
    const foreground=queue.some(({img,root,distance})=>root===messagesViewportEl&&!distance&&
      !img.hasAttribute('src')&&!originals.has(img.dataset.original)&&img.parentElement.dataset.photoState!=='failed');
    let ahead=0;
    for(const {img,root,distance} of queue.sort((a,b)=>a.distance-b.distance)){
      const distant=distance>1200;
      if(distant&&(root!==messagesViewportEl||++ahead>10))continue;
      if(img.dataset.requested)continue;
      const url=img.dataset.original;
      if(root===messagesViewportEl&&!originals.has(url)&&!downloads.has(url)){
        // On quick switches, reserve the connection for the next click.
        // Photos visible without an arrival preview still start immediately.
        if(!lookaheadReady&&(distance||img.hasAttribute('src')))continue;
        if(distance&&foreground)continue;
      }
      const max=distant?2:distance?3:4;
      if(!originals.has(url)&&!downloads.has(url)&&downloads.size>=max)continue;
      if(distant){
        // Warm compressed bytes only. Decoding full photos far off screen
        // costs several MiB per image, especially on a phone.
        if(!originals.has(url)&&!downloads.has(url)&&!img.dataset.warmed){
          img.dataset.warmed='1';
          originalImage(url,'low',true).catch(()=>{});
        }
        continue;
      }
      img.dataset.requested='1';
      showOriginal(img,distance?'low':'high');
    }
  }
  function watchPreviews(root){
    previewObservers.get(root)?.disconnect();
    const recent=new Set();
    for(const [img,owner] of waitingImages)if(owner===root){
      if(img.naturalWidth&&originals.has(img.dataset.original))recent.add(img.dataset.original);
      waitingImages.delete(img);
    }
    const timeline=root===messagesViewportEl,network=navigator.connection;
    const warm=timeline&&!network?.saveData&&!['slow-2g','2g'].includes(network?.effectiveType);
    if(timeline){
      clearTimeout(lookaheadTimer);
      lookaheadReady=false;
      lookaheadTimer=setTimeout(()=>{lookaheadReady=true;schedulePreviews();},600);
    }
    const observer=new IntersectionObserver(entries=>{
      if(previewObservers.get(root)!==observer)return;
      for(const e of entries){
        if(e.isIntersecting&&e.target.isConnected)waitingImages.set(e.target,root);
        else {
          const img=e.target;
          waitingImages.delete(img);
          // Drop far-away decoded images; the bounded Blob cache can reattach
          // them without another download when the reader scrolls back.
          if(img.isConnected&&img.src.startsWith('blob:')){
            img.onload=img.onerror=null;
            img.removeAttribute('src');
            delete img.dataset.requested;
            img.parentElement.dataset.photoState='loading';
          }
        }
      }
      schedulePreviews();
    },{root,rootMargin:network?.saveData?'120px 0px':warm?'6000px 0px':'1200px 0px'});
    previewObservers.set(root,observer);
    for(const img of root.querySelectorAll('img[data-original]')){
      if(!img.hasAttribute('src'))img.parentElement.dataset.photoState='loading';
      if(img.dataset.ratio)sizePhoto(img,Number(img.dataset.ratio));
      if(recent.has(img.dataset.original)){
        img.dataset.requested='1';
        showOriginal(img,'auto');
      }
      observer.observe(img);
    }
  }
  for(const root of [messagesViewportEl,chatListEl,$('vault-grid'),$('search-results-list')]){
    root.addEventListener('scroll',schedulePreviews,{passive:true});
  }
  document.addEventListener('visibilitychange',schedulePreviews);
  function messageCopyText(m){
    if(!Array.isArray(m.contacts)||!m.contacts.length)return m.text_content||'';
    return m.contacts.map(c=>{
      const nums=(c.phones||[]).map(p=>p.number).filter(Boolean).join(', ');
      return nums?`${c.name}: ${nums}`:c.name;
    }).join('\n')||m.text_content||'';
  }
  const pinIcon=$('chat-category-strip').querySelector('[data-cat="Pinned"] svg').outerHTML;
  const pinMark=`<span class="pin-mark" title="Pinned in this archive" role="img" aria-label="Pinned">${pinIcon}</span>`;
  const pendingPins=new Set();
  function applyMessagePin({chat_id,incarnation,msg_id,hd,pinned}) {
    recentPages.delete(chat_id);
    if (state.activeChat?.chat_id!==chat_id || state.activeChat.incarnation!==incarnation) return;
    const affected=m=>m.msg_id===msg_id || m.msg_id===hd;
    for (const page of matchRun?.pages||[]) {
      for (const row of page.rows) if (affected(row)) row.message_pinned=+pinned;
    }
    const rows=state.messages.filter(affected);
    if (!rows.length) {
      if (pinned && state.chatCategory==='Pinned') loadMessages({isLiveRefresh:true});
      return;
    }
    for (const m of rows) m.message_pinned=+pinned;
    if (!pinned && state.chatCategory==='Pinned') {
      state.messages=state.messages.filter(r=>!affected(r));
      if (!state.messages.length && (state.hasOlder||state.hasNewer)) loadMessages();
      else renderMessages();
      return;
    }
    const footer=$('msg-'+rows[0].msg_id)?.closest('.msg-row')?.querySelector('.msg-footer');
    if (!footer) return;
    const button=footer.querySelector('[data-message-pin]');
    if (button) button.textContent=pinned?'Unpin':'Pin';
    footer.querySelector('.pin-mark')?.remove();
    if (pinned) footer.querySelector('.msg-time').insertAdjacentHTML('afterbegin',pinMark);
  }
  async function toggleMessagePin(id) {
    const chat=state.activeChat,m=state.messages.find(m=>m.msg_id===id);
    if (!chat || !m || pendingPins.has(m)) return;
    const request={chat_id:chat.chat_id,incarnation:chat.incarnation,msg_id:id,pinned:!m.message_pinned};
    if (m.media_category==='Videos') {
      const hd=m.video_pair ? m : displayRows(state.messages).find(row=>row.msg_id===id)?.videoChild;
      if (hd) {request.hd=hd.msg_id;request.msg_id=hd.video_pair.parent;}
    }
    pendingPins.add(m);
    try {
      const res=await fetch('/api/message-pin',{method:'POST',
        headers:{'Content-Type':'application/json','X-Archive-Action':'message-pin'},body:JSON.stringify(request)});
      const result=await res.json();
      if (!res.ok) throw Error(result.error||'Could not update pin.');
      applyMessagePin(result);
      if (state.activeChat?.incarnation===chat.incarnation) showToast(result.pinned?'Saved to Pinned':'Message unpinned');
    } catch(err) { showToast(err.message||'Could not update pin.'); }
    finally {pendingPins.delete(m);}
  }
  // Avoid building hundreds of hidden menus and duplicating message text
  // in attributes on every switch. Keep native details once opened.
  function openMessageActions(button){
    const row=button.closest('.msg-row');
    const m=state.messages.find(x=>x.msg_id===row.dataset.dblReply);
    if(!m)return;
    const copy=messageCopyText(m);
    const id=escapeHtml(m.msg_id),age=Date.now()/1000-m.timestamp;
    const menu=document.createElement('details');
    menu.className='message-actions';
    menu.innerHTML=`<summary aria-label="Message actions" title="Reply, pin, info, copy or forward">•••</summary><div>
      <button type="button" class="msg-copy-btn" data-reply-msg="${id}" data-reply-sender="${escapeHtml(row.dataset.dblSender)}" data-reply-snippet="${escapeHtml(row.dataset.dblSnippet)}" title="Reply to this message">↩ Reply</button>
      <button type="button" class="msg-copy-btn" data-message-pin="${id}" title="Pin or unpin in this archive only">${m.message_pinned?'Unpin':'Pin'}</button>
      <button type="button" class="msg-copy-btn" data-msg-info="${id}" title="Message &amp; receipt info">Info</button>
      ${copy?`<button type="button" class="msg-copy-btn" data-copy-text="${escapeHtml(copy)}" title="Copy message text">Copy</button>`:''}
      ${m.from_me&&!m.revoked_at&&age<900&&['conversation','extendedTextMessage'].includes(m.msg_type)?`<button class="msg-copy-btn" type="button" data-message-edit="${id}">Edit</button>`:''}
      ${m.from_me&&!m.revoked_at&&age<216000?`<button class="msg-copy-btn" type="button" data-message-delete="${id}">Delete for everyone</button>`:''}
      ${row.querySelector('[data-pick-id]')?`<button type="button" class="msg-copy-btn" data-forward="${id}">Forward</button><button type="button" class="msg-copy-btn" data-select-start="${id}">Select multiple</button>`:''}
    </div>`;
    button.replaceWith(menu);
    menu.open=true;
    menu.firstElementChild.focus({preventScroll:true});
  }
  function renderMessages() {
    messagesListEl.dataset.chat=state.activeChat?.chat_id || '';
    $("older-loader-slot").classList.toggle("hidden", !state.hasOlder);
    $("newer-loader-slot").classList.toggle("hidden", !state.hasNewer);

    if (state.messages.length === 0) {
      messagesListEl.innerHTML = `
        <div style="padding:48px 20px;text-align:center;color:var(--text-muted);">
          ${state.chatCategory==='Pinned' ? 'No pinned messages here. Open ••• on a message or attachment and choose Pin.' : 'No messages match the current filter in this chat.'}
        </div>
      `;
      return;
    }

    const showSender = Boolean(state.activeChat?.is_group);
    let lastDay = null;
    const chunks = [];

    for (const m of displayRows(state.messages)) {
      const day = formatFullDate(m.timestamp);
      if (day !== lastDay) {
        lastDay = day;
        chunks.push(`<div class="day-divider"><button type="button" data-day="${archiveDay(m.timestamp)}" aria-haspopup="dialog" aria-label="${escapeHtml(day)}, jump to date" title="Jump to date">${escapeHtml(day)}</button></div>`);
      }

      const isOut = Boolean(m.from_me);
      const isHighlighted = state.highlightedMsgId &&
        (state.highlightedMsgId === m.msg_id || state.highlightedMsgId === m.videoChild?.msg_id);
      const hlQuery = isHighlighted ? state.inChatQuery.trim() : "";
      const senderHtml = (!isOut && showSender)
        ? `<div class="msg-sender">${highlightMatches(m.sender_name || "Participant", hlQuery)}</div>`
        : "";

      const quoteHtml = m.reply_to_preview
        ? `<div class="msg-quote" data-reply-jump="${escapeHtml(m.reply_to_id || "")}" title="Jump to quoted message">↩ ${escapeHtml(m.reply_to_preview)}</div>`
        : "";

      const attHtml = renderAttachmentHtml(m, hlQuery, true);
      const contactHtml = renderContactCardsHtml(m, hlQuery);
      const hideContactPlaceholder = Boolean(contactHtml && /^\[Contacts?:\s/.test(m.text_content || ""));
      const textHtml = (m.text_content && !hideContactPlaceholder)
        ? `<div class="msg-text">${formatRichText(m.text_content, hlQuery)}</div>`
        : "";

      const replySnippet = m.file_name
        ? `[${attachmentTitle(m).title}] ${m.text_content || ""}`.trim()
        : (messageCopyText(m) || `[${m.media_category || "Media"}]`);
      const replySender = isOut ? "Me" : (m.sender_name || state.activeChat?.display_name || "Contact");

      chunks.push(`
        <div class="msg-row ${isOut ? "out" : "in"}" ${messageAttrs(m)} data-dbl-reply="${escapeHtml(m.msg_id)}" data-dbl-sender="${escapeHtml(replySender)}" data-dbl-snippet="${escapeHtml(replySnippet.slice(0, 100))}">
          ${(m.media_category ? m.media_status==='saved' : m.text_content)? `<input type="checkbox" class="forward-check" data-pick-id="${escapeHtml(m.msg_id)}" aria-label="Select message to forward">`:''}
          <div class="msg-bubble ${isHighlighted ? "highlighted" : ""}">
            ${senderHtml}
            ${quoteHtml}
            ${attHtml}
            ${contactHtml}
            ${textHtml}
            ${changeLabel(m)}
            <div class="msg-footer">
              ${state.chatCategory !== "All" ? `<button type="button" class="msg-copy-btn ${state.chatCategory==='Pinned'?'pin-context':''}" data-context="${escapeHtml(m.msg_id)}">View in chat</button>` : ""}
              <button type="button" class="message-actions" aria-label="Message actions" aria-expanded="false" title="Reply, pin, info, copy or forward">•••</button>
              <span class="msg-time">${m.message_pinned?pinMark:''}${escapeHtml(formatTime(m.timestamp))}</span>
              ${isOut?liveUI.tick(m.wa_status,state.activeChat?.is_group,m.media_category==='Voice Notes',{id:m.msg_id,delivered_at:m.wa_delivered_at,read_at:m.wa_read_at,played_at:m.wa_played_at}):''}
            </div>
          </div>
        </div>
      `);
    }

    messagesListEl.innerHTML = chunks.join("");
    watchPreviews(messagesViewportEl);
    liveUI.syncSelection();
    liveUI.scheduleReads();
  }

  function renderMessageInfoContent(m) {
    const isOut = Boolean(m.from_me);
    const isGroup = Boolean(state.activeChat?.is_group);
    const isVoice = m.media_category === "Voice Notes";
    const statusLabels = ["Failed", "Sending", "Sent", "Delivered", "Read", "Played"];
    const statusText = Number.isInteger(m.wa_status) && statusLabels[m.wa_status]
      ? statusLabels[m.wa_status]
      : "No receipt recorded";
    const preview = (m.text_content || (m.file_name ? attachmentTitle(m).title : `[${m.media_category || m.msg_type || "Message"}]`)).slice(0, 180);

    const rows = [
      `<div class="kv-row"><span class="kv-key">${isOut ? "Sent" : "Received"}</span><span class="kv-val">${escapeHtml(formatExactDateTime(m.timestamp))}</span></div>`
    ];
    if (!isOut && m.sender_name) {
      rows.push(`<div class="kv-row"><span class="kv-key">From</span><span class="kv-val">${escapeHtml(m.sender_name)}</span></div>`);
    }
    if (isOut) {
      rows.push(`<div class="kv-row"><span class="kv-key">Status</span><span class="kv-val">${escapeHtml(statusText)}</span></div>`);
      const deliveredText = m.wa_delivered_at
        ? formatExactDateTime(m.wa_delivered_at)
        : (m.wa_status >= 3 ? "Recorded (time unavailable)" : "—");
      const readText = m.wa_read_at
        ? formatExactDateTime(m.wa_read_at)
        : (m.wa_status >= 4 ? "Recorded (time unavailable)" : "—");
      rows.push(`<div class="kv-row"><span class="kv-key">Delivered</span><span class="kv-val">${escapeHtml(deliveredText)}</span></div>`);
      rows.push(`<div class="kv-row"><span class="kv-key">Read</span><span class="kv-val">${escapeHtml(readText)}</span></div>`);
      if (isVoice || m.wa_played_at) {
        const playedText = m.wa_played_at
          ? formatExactDateTime(m.wa_played_at)
          : (m.wa_status === 5 ? "Recorded (time unavailable)" : "—");
        rows.push(`<div class="kv-row"><span class="kv-key">Played</span><span class="kv-val">${escapeHtml(playedText)}</span></div>`);
      }
    }
    if (m.edited_at) {
      rows.push(`<div class="kv-row"><span class="kv-key">Edited</span><span class="kv-val">${escapeHtml(formatExactDateTime(Math.floor(m.edited_at > 1e11 ? m.edited_at / 1000 : m.edited_at)))}</span></div>`);
    }
    if (m.revoked_at) {
      rows.push(`<div class="kv-row"><span class="kv-key">${escapeHtml(m.revoke_label || "Deleted")}</span><span class="kv-val">${escapeHtml(formatExactDateTime(Math.floor(m.revoked_at > 1e11 ? m.revoked_at / 1000 : m.revoked_at)))}</span></div>`);
    }
    const groupNote = isOut && isGroup
      ? `<div class="msg-info-note">In groups, delivery/read times reflect the first participant reported by WhatsApp.</div>`
      : "";

    return `
      <p class="msg-info-preview">${escapeHtml(preview)}</p>
      <div class="inspector-section" style="margin:0">${rows.join("")}</div>
      ${groupNote}
    `;
  }

  function openMessageInfo(msgId) {
    const m = state.messages.find((x) => x.msg_id === msgId);
    if (!m) return;
    state.activeMessageInfoId = msgId;
    $("msg-info-body").innerHTML = renderMessageInfoContent(m);
    const dlg = $("message-info-dialog");
    if (dlg && !dlg.open) dlg.showModal();
  }

  function refreshOpenMessageInfo(m) {
    const dlg = $("message-info-dialog");
    if (!dlg?.open || !m || state.activeMessageInfoId !== m.msg_id) return;
    $("msg-info-body").innerHTML = renderMessageInfoContent(m);
  }

  function updateJumpLatestButton() {
    if (!state.activeChat) return;
    const distFromBottom = messagesViewportEl.scrollHeight - messagesViewportEl.scrollTop - messagesViewportEl.clientHeight;
    const shouldShow = Boolean(state.selectedMonth) || state.hasNewer || state.viewingHistoricalSlice || distFromBottom > 420;
    $("btn-jump-latest").classList.toggle("hidden", !shouldShow);
  }

  function syncCategoryChips() {
    document.querySelectorAll("#chat-category-strip .chip").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.cat === state.chatCategory);
    });
    if (state.chatCategory==='All') $('chat-category-strip').scrollLeft=0;
  }

  function scrollToDay(row) {
    const divider=row.previousElementSibling;
    const anchor=divider?.classList.contains('day-divider')?divider:row;
    // Scroll only the timeline. Keep the date and the *start* of tall media visible.
    const vp=messagesViewportEl;
    vp.scrollTop+=anchor.getBoundingClientRect().top-vp.getBoundingClientRect().top-8;
    anchor.querySelector('[data-day]')?.focus({preventScroll:true});
    updateJumpLatestButton();
    liveUI.scheduleReads();
  }

  function installChatCalendar() {
    const dialog=$('chat-calendar'), month=$('calendar-month'), grid=$('calendar-days');
    const prev=$('calendar-prev'), next=$('calendar-next'), status=$('calendar-status');
    const first=$('calendar-first'), last=$('calendar-last'), retry=$('calendar-retry');
    const monthLabel=new Intl.DateTimeFormat('en-IN',{month:'long',year:'numeric',timeZone:'UTC'});
    const shortDate=new Intl.DateTimeFormat('en-IN',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'});
    const label=date=>shortDate.format(new Date(date+'T00:00:00Z'));
    let session;

    function readingDay() {
      const vp=messagesViewportEl, top=vp.getBoundingClientRect().top;
      const dividers=messagesListEl.querySelectorAll('.day-divider button');
      if (!dividers.length) return '';
      const highlighted=messagesListEl.querySelector('.msg-bubble.highlighted');
      if (highlighted) {
        const rect=highlighted.getBoundingClientRect();
        if (rect.bottom>top && rect.top<top+vp.clientHeight) {
          const day=highlighted.closest('.msg-row').previousElementSibling?.querySelector('[data-day]');
          if (day) return day.dataset.day;
        }
      }
      if (vp.scrollHeight-vp.scrollTop-vp.clientHeight<3 && !state.hasNewer) return dividers[dividers.length-1].dataset.day;
      let current=dividers[0];
      for (const item of dividers) {
        if (item.getBoundingClientRect().top>top+48) break;
        current=item;
      }
      return current.dataset.day;
    }
    function valid(s) {
      return session===s && dialog.open && state.activeChat?.chat_id===s.chat_id &&
        state.activeChat.incarnation===s.incarnation;
    }
    function note(text,marked=false) {
      status.classList.toggle('marked',marked);
      status.textContent=text;
    }
    function showMonth(ym,focus=false) {
      if (!session || session.busy || !ym) return;
      month.value=ym;
      prev.disabled=month.selectedIndex===0;
      next.disabled=month.selectedIndex===month.length-1;
      const [year,num]=ym.split('-').map(Number);
      const length=new Date(Date.UTC(year,num,0)).getUTCDate();
      const offset=new Date(Date.UTC(year,num-1,1)).getUTCDay();
      const cells=document.createDocumentFragment();
      let available=0, total=0, tab;
      for(let i=1;i<=length;i++){
        const date=ym+'-'+String(i).padStart(2,'0'), day=session.days.get(date);
        const b=document.createElement('button');
        b.type='button';
        b.textContent=i;
        b.tabIndex=-1;
        if(i===1)b.style.gridColumnStart=offset+1;
        if(day){
          available++;total+=day.n;
          b.dataset.date=date;
          b.title=`${label(date)} · ${day.n.toLocaleString()} ${day.n===1?'message':'messages'}`;
          b.setAttribute('aria-label',`Jump to ${b.title}`);
          if(date===session.reading) {
            b.className='reading';
            b.setAttribute('aria-current','date');
          }
          if(!tab||date===session.reading)tab=b;
        }else{
          b.disabled=true;
          b.setAttribute('aria-label',`${label(date)}, no messages`);
        }
        cells.append(b);
      }
      grid.replaceChildren(cells);
      tab.tabIndex=0;
      retry.hidden=true;
      note(`${total.toLocaleString()} ${total===1?'message':'messages'} on ${available} ${available===1?'day':'days'}`,true);
      if(focus)tab.focus({preventScroll:true});
    }
    async function request(s,date) {
      if (!valid(s)||s.busy) return;
      s.busy=true;
      month.disabled=true;
      retry.hidden=true;
      dialog.setAttribute('aria-busy','true');
      note(date?'Opening '+label(date)+'…':'Finding days with messages…');
      const query=new URLSearchParams({chat_id:s.chat_id,incarnation:s.incarnation});
      if(date)query.set('date',date);
      const controller=s.controller=new AbortController();
      const timeout=setTimeout(()=>controller.abort(),15000);
      try{
        const res=await fetch('/api/chat-days?'+query,{signal:controller.signal});
        const result=await res.json();
        if(!valid(s))return;
        if(!res.ok)throw Error(result.error||'Calendar unavailable.');
        return result;
      }catch(err){
        if(!valid(s))return;
        note(err.name==='Error'?err.message:'Could not load dates. Check your connection.');
        retry.hidden=false;
      }finally{
        clearTimeout(timeout);
        s.busy=false;
        if(valid(s)){
          month.disabled=false;
          dialog.removeAttribute('aria-busy');
        }
      }
    }
    async function open(reading,keyboard=false) {
      const chat=state.activeChat;
      if(!chat)return;
      session?.controller?.abort();
      const s=session={chat_id:chat.chat_id,incarnation:chat.incarnation,reading};
      $('calendar-nav').hidden=$('calendar-dates').hidden=$('calendar-shortcuts').hidden=true;
      const filters=$('calendar-filters');
      filters.hidden=!(state.selectedMonth||state.inChatQuery||state.chatCategory!=='All');
      filters.textContent=state.inChatQuery?'Jumping clears the chat search and filters.':'Jumping clears chat filters.';
      if(!dialog.open)dialog.showModal();
      const result=await request(s);
      if(!result||!valid(s))return;
      const {days}=result;
      if(!days.length){note('This chat has no archived messages yet.');return;}
      s.days=new Map(days.map(d=>[d.date,d]));
      const months=[...new Set(days.map(d=>d.date.slice(0,7)))];
      month.replaceChildren(...months.map(ym=>new Option(monthLabel.format(new Date(ym+'-01T00:00:00Z')),ym)));
      for(const [button,day] of [[first,days[0]],[last,days.at(-1)]]){
        button.dataset.date=day.date;
        button.querySelector('strong').textContent=label(day.date);
      }
      $('calendar-nav').hidden=$('calendar-dates').hidden=false;
      $('calendar-shortcuts').hidden=days.length===1;
      const current=reading.slice(0,7)||state.selectedMonth;
      showMonth(months.includes(current)?current:months.at(-1),keyboard);
    }
    async function jump(date) {
      const s=session, day=s?.days?.get(date);
      if(!day||s.busy||!valid(s))return;
      // The visible page may start midway through the chosen day. Only reuse
      // it when it contains the first key confirmed by the calendar query.
      const local=!timelineRequests && matchOnScreen(day.first);
      const row=local && archiveDay(local.timestamp)===date && $('msg-'+local.msg_id)?.closest('.msg-row');
      if(row&&messagesListEl.contains(row)){
        dialog.close();
        stopPageCheck();
        ++timelineVersion;
        resetMatchSearch();
        state.highlightedMsgId=local.msg_id;
        state.viewingHistoricalSlice=true;
        state.latestTimeline='';
        row.querySelector('.msg-bubble').classList.add('highlighted');
        scrollToDay(row);
        return;
      }
      const page=await request(s,date);
      if(!page||!valid(s))return;
      dialog.close();
      resetMatchSearch();
      loadMessages({targetMsgId:page.target,verifiedPage:page,dateJump:true});
    }
    function launch(e) {
      const tools=$('conversation-tools');
      if(tools.open){tools.open=false;tools.querySelector('summary').focus({preventScroll:true});}
      open(readingDay(),!e.detail);
    }
    $('btn-jump-date').onclick=$('menu-jump-date').onclick=launch;
    messagesListEl.addEventListener('click',e=>{
      const button=e.target.closest('.day-divider button');
      if(button)open(button.dataset.day,!e.detail);
    });
    $('calendar-close').onclick=()=>dialog.close();
    retry.onclick=e=>open(session.reading,!e.detail);
    dialog.addEventListener('close',()=>{
      if(dialog.open)return;
      session?.controller?.abort();
      session=null;
      grid.replaceChildren();
      month.replaceChildren();
    });
    dialog.addEventListener('click',e=>{
      if(e.target===dialog){dialog.close();return;}
      const b=e.target.closest('[data-date]');
      if(b)jump(b.dataset.date);
    });
    month.onchange=()=>showMonth(month.value);
    const step=(delta,focus)=>showMonth(month.options[month.selectedIndex+delta]?.value,focus);
    prev.onclick=e=>step(-1,!e.detail);
    next.onclick=e=>step(1,!e.detail);
    grid.onkeydown=e=>{
      if(!session||session.busy||!e.target.dataset.date)return;
      if(e.key==='PageUp'||e.key==='PageDown'){
        e.preventDefault();step(e.key==='PageUp'?-1:1,true);return;
      }
      const cells=grid.children, pos=Number(e.target.textContent)-1;
      const delta={ArrowLeft:-1,ArrowRight:1,ArrowUp:-7,ArrowDown:7,Home:-pos,End:cells.length-1-pos}[e.key];
      if(delta===undefined)return;
      e.preventDefault();
      let at=pos+delta;
      const direction=e.key==='Home'?1:e.key==='End'?-1:Math.sign(delta);
      while(cells[at]?.disabled)at+=direction;
      if(!cells[at])return;
      e.target.tabIndex=-1;
      cells[at].tabIndex=0;
      cells[at].focus();
    };
  }

  // A search owns its keys and a few small context windows, never a second
  // copy of the whole chat. Moving inside a rendered window keeps media alive.
  let matchTimer, matchRun, matchRefresh;
  function clearMatchHighlight() {
    const bubble=messagesListEl.querySelector('.msg-bubble.highlighted');
    if (!bubble) return;
    bubble.classList.remove('highlighted');
    for (const mark of bubble.querySelectorAll('mark.hl')) mark.replaceWith(mark.textContent);
    bubble.normalize();
  }
  function resetMatchSearch(close=true) {
    clearTimeout(matchTimer);
    clearTimeout(matchRefresh);
    matchRun?.controller.abort();
    matchRun?.jump?.abort();
    clearTimeout(matchRun?.warmTimer);
    matchRun=null;
    state.inChatQuery="";
    state.highlightedMsgId=null;
    clearMatchHighlight();
    $("match-status").textContent="";
    for(const button of document.querySelectorAll('.match-nav button')) button.disabled=true;
    if (close) {
      $("inchat-search-input").value="";
      $("inchat-search-bar").classList.add("hidden");
      $("btn-toggle-inchat-search").classList.remove("active");
    }
  }

  function matchStatus(run) {
    const {index,total}=run, left=total-index-1;
    $('match-older').disabled=$('match-oldest').disabled=left<=0;
    $('match-newer').disabled=$('match-newest').disabled=index<=0;
    const status=$('match-status');
    if (!total) {status.textContent='No matches';return;}
    const position=document.createElement('strong');
    position.textContent=`${index+1} of ${total}`;
    const divider=document.createElement('span');
    divider.textContent=' · ';
    status.replaceChildren(position,divider,total===1?'Only match':left?left+' left':'Last match');
  }
  function currentMatchRun(run) {
    return run===matchRun && state.activeChat?.incarnation===run.incarnation && state.activeChat.chat_id===run.chat_id;
  }
  function matchOnScreen(key) {
    if (state.chatCategory!=='All' || state.selectedMonth) return null;
    return state.messages.find(m=>m._rowid===key);
  }
  function focusMatch(m,query) {
    const row=$('msg-'+m.msg_id)?.closest('.msg-row');
    if (!row || !messagesListEl.contains(row)) return false;
    clearMatchHighlight();
    const bubble=row.querySelector('.msg-bubble');
    bubble.classList.add('highlighted');
    // Mark only text nodes of this match. Preserve links and video playback.
    for (const el of bubble.querySelectorAll('.msg-text,.msg-sender,.att-doc-title,.att-file-label,.contact-card-name,.contact-card-num')) {
      const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
      const nodes=[];
      while(walker.nextNode()) nodes.push(walker.currentNode);
      for (const text of nodes) {
        const html=highlightMatches(text.data,query);
        if (!html.includes('<mark')) continue;
        const template=document.createElement('template');
        template.innerHTML=html;
        text.replaceWith(template.content);
      }
    }
    state.highlightedMsgId=m.msg_id;
    scrollToMatch(row);
    updateJumpLatestButton();
    liveUI.scheduleReads();
    return true;
  }
  function scrollToMatch(row) {
    // Don't horizontally scroll a clipped filename when a keyboard leaves
    // less vertical space than the attachment. Center the matching field.
    const mark=row.offsetHeight>messagesViewportEl.clientHeight ? row.querySelector('mark.hl') : null;
    const anchor=mark?.closest('.att-doc-title,.att-file-label,.att-audio-label')||mark;
    (anchor||row).scrollIntoView({behavior:'instant',block:'center'});
  }
  function cachedWindow(run,key) {
    return run.pages.find(p=>p.rows.some(m=>m._rowid===key));
  }
  async function fetchMatches(run,params,priority='high',signal=run.controller.signal) {
    const url=new URLSearchParams({chat_id:run.chat_id,incarnation:run.incarnation,...params});
    const res=await fetch('/api/chat-matches?'+url,{signal,priority});
    const data=await res.json();
    if (!res.ok) throw Error(data.error||'Search unavailable.');
    if (!currentMatchRun(run)) throw new DOMException('Search closed','AbortError');
    // Keep the two ends ready even after navigating many sparse results.
    if (data.keys?.length) {
      if (!data.offset) run.newest=data.keys[0];
      if (data.offset+data.keys.length===data.total) run.oldest=data.keys.at(-1);
    }
    run.pages.unshift(...data.pages);
    for (let i=run.pages.length-1;run.pages.length>8 && i>=0;i--) {
      const page=run.pages[i];
      if (cachedWindow(run,run.newest)!==page && cachedWindow(run,run.oldest)!==page) run.pages.splice(i,1);
    }
    return data;
  }
  function warmMatches(run) {
    if (!currentMatchRun(run) || document.hidden || navigator.connection?.saveData || run.warming) return;
    const anchors=[];
    for (const step of [1,2,3,4]) {
      if (step===3 && !anchors.length) return;
      const key=run.keys[run.index-run.offset+step*run.direction];
      if (key!=null && !matchOnScreen(key) && !cachedWindow(run,key)) anchors.push(key);
    }
    if (!anchors.length) return;
    run.warming={anchors,promise:fetchMatches(run,{anchors:anchors.join(',')},'low')
      .catch(()=>{}).finally(()=>{run.warming=null;})};
  }
  async function showMatch(run) {
    const step=++run.step, index=run.index;
    run.jump?.abort();
    run.jump=null;
    const jump=params=>{
      run.jump=new AbortController();
      return fetchMatches(run,params,'high',run.jump.signal);
    };
    clearTimeout(run.warmTimer);
    matchStatus(run);
    if (!run.total) {clearMatchHighlight();state.highlightedMsgId=null;return;}
    try {
      if (index<run.offset || index>=run.offset+run.keys.length) {
        const offset=Math.floor(index/run.limit)*run.limit;
        const block=await jump({q:run.q,offset});
        if (step!==run.step) return;
        run.keys=block.keys;run.offset=offset;
      }
      const key=run.keys[index-run.offset];
      const ready=matchOnScreen(key);
      if (ready && !timelineRequests && focusMatch(ready,run.q)) {
        ++timelineVersion;
      } else {
        if (run.warming?.anchors.includes(key)) await run.warming.promise;
        if (!currentMatchRun(run) || step!==run.step) return;
        let page=cachedWindow(run,key);
        if (!page) {
          const result=await jump({anchors:key});
          if (step!==run.step) return;
          page=result.pages[0];
        }
        const target=page?.rows.find(m=>m._rowid===key);
        if (!target) throw Error('Match removed. Search again.');
        await loadMessages({targetMsgId:target.msg_id,verifiedPage:page});
      }
      if (currentMatchRun(run) && step===run.step) run.warmTimer=setTimeout(()=>warmMatches(run),45);
    } catch(err) {
      if (currentMatchRun(run) && step===run.step) $('match-status').textContent=err.message;
    }
  }
  async function beginMatches(action) {
    clearTimeout(matchTimer);
    const chat=state.activeChat,q=state.inChatQuery.trim();
    if (!chat || !q) return;
    stopPageCheck();
    matchRun?.controller.abort();
    matchRun?.jump?.abort();
    clearTimeout(matchRun?.warmTimer);
    const run=matchRun={chat_id:chat.chat_id,incarnation:chat.incarnation,q,step:0,
      controller:new AbortController(),index:0,direction:1,pages:[],firstAction:action};
    try {
      const terms=q.split(/\s+/);
      if (terms.length>32 || q.length>1024) throw Error('Use up to 32 words and 1024 characters.');
      if (!timelineRequests && !state.hasOlder && !state.hasNewer && state.chatCategory==='All' &&
          !state.selectedMonth && messagesListEl.dataset.chat===chat.chat_id && state.messages.length) {
        // SQLite LIKE is case-insensitive for ASCII only; %, _ and \ are literal.
        const fold=s=>s.replace(/[A-Z]/g,c=>c.toLowerCase());
        const tokens=terms.map(fold);
        run.keys=state.messages.filter(m=>{
          const fields=[m.text_content,m.file_name,m.sender_name].map(v=>fold(v||''));
          return tokens.every(token=>fields.some(value=>value.includes(token)));
        }).map(m=>m._rowid).reverse();
        run.offset=0;run.total=run.keys.length;
      } else {
        const {keys,total,offset,limit}=await fetchMatches(run,{q});
        Object.assign(run,{keys,total,offset,limit});
      }
      if (!currentMatchRun(run)) return;
      if (run.firstAction==='oldest') run.index=Math.max(0,run.total-1);
      await showMatch(run);
    } catch(err) {
      if (currentMatchRun(run)) {matchRun=null;$('match-status').textContent=err.message;}
    }
  }
  function navigateMatch(action) {
    const run=matchRun;
    if (!run) return beginMatches(action);
    if (!run.keys) {run.firstAction=action;return;}
    if (!run.total) return;
    const index=action==='newest'?0:action==='oldest'?run.total-1:run.index+(action==='older'?1:-1);
    if (index<0 || index>=run.total) return;
    run.direction=index<run.index?-1:1;
    run.index=index;
    showMatch(run);
  }
  function refreshMatches() {
    const run=matchRun;
    if (!run) return;
    clearTimeout(matchRefresh);
    matchRefresh=setTimeout(async()=>{
      if (!currentMatchRun(run)) return;
      try {
        const offset=run.offset||0, revision=run.revision=(run.revision||0)+1;
        const data=await fetchMatches(run,{q:run.q,offset},'low');
        if (revision!==run.revision || offset!==run.offset || !run.keys) return;
        const key=run.keys[run.index-offset];
        run.pages=data.pages;
        run.keys=data.keys;
        run.total=data.total;
        const kept=run.keys.indexOf(key);
        if (kept>=0 && state.highlightedMsgId===matchOnScreen(key)?.msg_id) {
          // A new arrival can change the count. Don't pull the reader back
          // to the match if they've scrolled to read the surrounding chat.
          run.index=offset+kept;
          matchStatus(run);
        } else {
          run.index=kept>=0?offset+kept:Math.max(0,Math.min(run.index,run.total-1));
          showMatch(run);
        }
      } catch {} // A transient refresh failure leaves navigation usable.
    },300);
  }

  // --- GLOBAL SEARCH & ADVANCED FILTERS ---
  let searchDebounce = null;
  let searchVersion = 0;

  function updateSearchFilterIndicator() {
    const active = hasActiveAdvancedFilters();
    $("search-filter-dot").classList.toggle("hidden", !active);
    $("btn-toggle-search-filters").classList.toggle("active", state.advSearchOpen || active);
  }

  function resetAllSearchInputs(shouldReload = true) {
    ++searchVersion;
    clearTimeout(searchDebounce);
    state.inspectingResult = state.searchMore = false;
    $("scope-lookup").value = "";
    optionSeq["search-chat-scope"] = (optionSeq["search-chat-scope"] || 0) + 1;
    state.globalQuery = "";
    state.searchCategory = "All";
    state.searchChatId = "";
    state.searchDirection = "all";
    state.searchFromDate = "";
    state.searchToDate = "";
    state.searchSort = "newest";
    state.searchResults = null;
    state.searchLoading = false;

    $("global-search-input").value = "";
    $("btn-clear-global-search").classList.add("hidden");
    $("search-kbd-hint").classList.remove("hidden");
    $("search-chat-scope").value = "";
    $("search-direction").value = "all";
    $("search-from-date").value = "";
    $("search-to-date").value = "";
    $("search-sort").value = "newest";
    document.querySelectorAll("#search-category-strip .chip").forEach((c) => {
      c.classList.toggle("active", c.dataset.searchCat === "All");
    });
    document.querySelectorAll("[data-search-preset]").forEach((c) => c.classList.remove("active"));
    updateSearchFilterIndicator();

    if (shouldReload) {
      renderSidebarList();
      updateMainStageVisibility();
    }
  }

  function triggerGlobalSearch(append = false) {
    const epoch=eraseVersion, namesAtStart=nameRevision;
    clearTimeout(searchDebounce);
    const reqVersion = ++searchVersion;
    if (!append) {
      state.inspectingResult = state.searchMore = false;
      if (state.primaryMode === "vault") setSection("chats");
    }
    updateSearchFilterIndicator();
    if (!isSearchActive()) {
      state.searchResults = null;
      state.searchLoading = false;
      renderSidebarList();
      updateMainStageVisibility();
      return;
    }

    const q = state.globalQuery.trim();
    state.searchLoading = true;
    if (append) {
      document.querySelectorAll("[data-search-more]").forEach(b => {b.disabled=true;b.textContent="Loading…";});
    } else if (isMobile()) {
      renderSidebarList();
    } else {
      updateMainStageVisibility();
      $("search-results-list").innerHTML = `<div style="padding:32px;text-align:center;color:var(--text-muted)">Searching archive...</div>`;
    }

    searchDebounce = setTimeout(async () => {
      try {
        const params = new URLSearchParams({
          q,
          category: state.searchCategory,
          direction: state.searchDirection,
          sort: state.searchSort
        });
        if (state.searchChatId) params.set("chat_id", state.searchChatId);
        if (state.searchFromDate) params.set("from_date", state.searchFromDate);
        if (state.searchToDate) params.set("to_date", state.searchToDate);

        const last = append && state.searchResults?.at(-1);
        if (last) { params.set("cursor_ts",last.timestamp); params.set("cursor_id",last._rowid); }
        const res = await fetch(`/api/search?${params.toString()}`);
        const data = await res.json();
        if(reqVersion!==searchVersion)return;
        if(epoch!==eraseVersion) {
          state.searchLoading=false;
          if(!state.inspectingResult && isSearchActive()) triggerGlobalSearch();
          return;
        }
        if (!res.ok || !Array.isArray(data)) throw Error(data.error || "Search unavailable.");
        state.searchResults = append ? state.searchResults.concat(data) : data;
        state.searchMore = res.headers.get("X-Has-More") === "1";
        if (namesAtStart!==nameRevision) scheduleMetadata();
        state.searchLoading = false;
        renderGlobalSearchResults();
        if (isMobile()) renderSidebarList();
      } catch (err) {
        if (reqVersion !== searchVersion) return;
        state.searchLoading=false;
        if (!append) state.searchResults=[];
        renderGlobalSearchResults();
        if (isMobile()) renderSidebarList();
        showToast(err.message || "Search unavailable.");
      }
    }, 160);
  }

  function moreResultsButton() {
    return state.searchMore ? '<button type="button" class="pagination-btn" data-search-more>Load more matches</button>' : '';
  }

  function renderSearchCardHtml(m) {
    const q = state.globalQuery.trim();
    const attHtml = renderAttachmentHtml(m, q);
    const textHtml = m.text_content
      ? `<div class="msg-text" style="margin-top:4px">${formatRichText(m.text_content, q)}</div>`
      : "";
    const copyHtml = m.text_content
      ? `<button type="button" class="att-action-link" data-copy-text="${escapeHtml(m.text_content)}" style="font-size:11px;padding:2px 7px">Copy</button>`
      : "";
    return `
      <div class="search-card">
        <div class="search-card-head">
          <button type="button" class="search-jump-btn" data-jump-chat="${escapeHtml(m.chat_id)}" data-jump-msg="${escapeHtml(m.msg_id)}">
            ${escapeHtml(m.is_group ? "👥 " : "")}${highlightMatches(m.chat_name, q)} — ${highlightMatches(m.from_me ? "Me" : m.sender_name, q)} ↗
          </button>
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
            ${copyHtml}
            <span class="chat-item-time">${escapeHtml(formatFullDate(m.timestamp) + " · " + formatTime(m.timestamp))}</span>
            ${m.from_me?liveUI.tick(m.wa_status,m.is_group,m.media_category==='Voice Notes',{delivered_at:m.wa_delivered_at,read_at:m.wa_read_at,played_at:m.wa_played_at}):''}
          </div>
        </div>
        ${changeLabel(m)}${attHtml}
        ${textHtml}
      </div>
    `;
  }

  function renderGlobalSearchResults() {
    const results = displayRows(state.searchResults || []);
    const q = state.globalQuery.trim();
    $("search-stage-title").textContent = q ? `Search Results for "${q}"` : "Filtered Archive Messages";

    const filterParts = [`${results.length}${state.searchMore ? "+" : ""} matches`];
    if (state.searchChatId) {
      const sc = state.chats.find((c) => c.chat_id === state.searchChatId);
      filterParts.push(`in ${sc?.display_name || $("search-chat-scope").selectedOptions[0]?.textContent || state.searchChatId}`);
    }
    if (state.searchFromDate || state.searchToDate) {
      filterParts.push(`${state.searchFromDate || "start"} → ${state.searchToDate || "today"}`);
    }
    $("search-stage-subtitle").textContent = filterParts.join(" · ");

    if (results.length === 0) {
      $("search-results-list").innerHTML = `
        <div style="padding:48px 20px;text-align:center;color:var(--text-muted);">
          No messages or attachments matched your search criteria.
        </div>
      `;
      return;
    }

    $("search-results-list").innerHTML = results.map((m) => renderSearchCardHtml(m)).join("") + moreResultsButton();
    watchPreviews($("search-results-list"));
  }

  // --- GLOBAL FILES VAULT ---
  let vaultDebounce = null;
  let vaultVersion = 0;
  async function loadVaultItems(append = false) {
    const epoch=eraseVersion, namesAtStart=nameRevision;
    const reqVersion = ++vaultVersion;
    const params = new URLSearchParams({
      category: state.vaultCategory,
      status: "saved",
      limit: "61"
    });
    for(const [field,id] of [["chat_id","vault-chat"],["type","vault-type"],["from_date","vault-from"],["to_date","vault-to"]]) {
      if ($(id).value) params.set(field,$(id).value);
    }
    $("vault-status").textContent = append ? "Loading older files…" : "Loading files…";
    if (!append) $("vault-grid").replaceChildren();
    else if ($("btn-vault-more")) $("btn-vault-more").disabled=true;
    if (state.vaultQuery.trim()) {
      params.set("q", state.vaultQuery.trim());
    }
    if (append && state.vaultItems.length > 0) {
      const oldest = state.vaultItems[state.vaultItems.length - 1];
      params.set("before_rowid",oldest._rowid);
      params.set("before_ts", String(oldest.timestamp));
    }

    try {
      const res = await fetch(`/api/recent-media?${params.toString()}`);
      const rows = await res.json();
      if (reqVersion!==vaultVersion) return;
      if (epoch!==eraseVersion) return loadVaultItems(false);
      if (!res.ok || !Array.isArray(rows)) throw Error();
      $("vault-status").textContent = "";
      state.vaultHasMore = rows.length > 60;
      state.vaultItems = append ? state.vaultItems.concat(rows.slice(0,60)) : rows.slice(0,60);
      if (namesAtStart!==nameRevision) scheduleMetadata();
      renderVault();
    } catch {
      if (reqVersion!==vaultVersion) return;
      $("vault-status").textContent = "Files could not be loaded.";
      if ($("btn-vault-more")) $("btn-vault-more").disabled=false;
    }
  }

  function renderVault() {
    const items = displayRows(state.vaultItems);
    if (items.length === 0) {
      $("vault-grid").innerHTML = `
        <div style="padding:48px 20px;text-align:center;color:var(--text-muted);">
          No saved files match this filter.
        </div>
      `;
      return;
    }

    const cards = items
      .map((m) => {
        const parsed = attachmentTitle(m);
        const video = m.media_category==="Videos" ? videoSources(m) : null;
        const viewUrl = video ? video.play : mediaUrl(m);
        const dlUrl = viewUrl+'&download=1';
        let thumbHtml = "";

        if (m.media_category === "Photos" || m.media_category === "Stickers") {
          const driveUrl = m.drive_file_id ? `https://drive.google.com/file/d/${encodeURIComponent(m.drive_file_id)}/view` : "";
          thumbHtml = `
            <div class="vault-thumb" data-lightbox-path="${escapeHtml(m.media_rel_path)}" data-lightbox-drive="${escapeHtml(driveUrl)}" data-lightbox-title="${escapeHtml(m.file_name || "")}" data-lightbox-sub="${escapeHtml(m.chat_name + " · " + formatFullDate(m.timestamp))}">
              <img data-original="${escapeHtml(viewUrl)}" alt="${escapeHtml(parsed.title)}" decoding="async" />
            </div>
          `;
        } else if (video) {
          thumbHtml = `<div class="vault-thumb">${videoPlayer(video,true)}</div>`;
        } else if (m.media_category === "Voice Notes" || m.media_category === "Audio") {
          thumbHtml = `
            <div class="vault-thumb" style="padding:14px">
              <audio controls preload="metadata" style="width:100%">
                <source src="${viewUrl}" type="${escapeHtml(m.mime_type || "audio/ogg")}" />
              </audio>
            </div>
          `;
        } else {
          const badgeCls = extBadgeClass(parsed.ext);
          thumbHtml = `
            <a class="vault-thumb" href="${viewUrl}" target="_blank" rel="noreferrer" style="text-decoration:none">
              <div class="ext-badge ${badgeCls}">${escapeHtml(parsed.ext)}</div>
            </a>
          `;
        }

        return `
          <div class="vault-card ${m.media_category === "Documents" ? "vault-document" : ""}">
            ${thumbHtml}
            <div class="vault-card-body">
              <div class="vault-card-title" title="${escapeHtml(m.document_name || m.file_name || "")}">${escapeHtml(parsed.title)}</div>
              <div class="vault-card-meta">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(m.chat_name)}${m.is_group && m.sender_name ? " · " + escapeHtml(m.from_me ? "Me" : m.sender_name) : ""}</span>
                <span style="flex-shrink:0">${escapeHtml(formatShortListTime(m.timestamp))}</span>
              </div>
              <div class="vault-card-actions">
                ${viewUrl ? `<a class="att-action-link" ${video?'data-video-open':''} href="${escapeHtml(viewUrl)}" target="_blank" rel="noreferrer">Open</a>` : ''}
                ${video?.hd ? videoDownloads(video) : `<a class="att-action-link" href="${escapeHtml(dlUrl)}" download>Download</a>`}
                <button type="button" class="att-action-link" data-jump-chat="${escapeHtml(m.chat_id)}" data-jump-msg="${escapeHtml(m.msg_id)}" style="margin-left:auto">Chat ↗</button>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    const loadMoreBtn = state.vaultHasMore
      ? `<div style="text-align:center;margin-top:18px"><button type="button" class="pagination-btn" id="btn-vault-more">Load older files</button></div>`
      : "";

    $("vault-grid").innerHTML = `<div class="vault-items-grid">${cards}</div>${loadMoreBtn}`;
    watchPreviews($("vault-grid"));
    const moreBtn = $("btn-vault-more");
    if (moreBtn) {
      moreBtn.addEventListener("click", () => loadVaultItems(true));
    }
  }

  // Keep archive-wide totals in System & Backup. Each list excludes the
  // other section, and quiet conversations have separate totals.
  function renderListTotals() {
    const s = state.status.stats;
    if (!s) return;
    alerts.title(s.directUnread);
    if (state.primaryMode === "vault" || s.groupInbox == null) return;
    const groups = sidebar.section === "groups", archived = sidebar.filter === "archived";
    const groupCount = archived ? s.totalGroups - s.groupInbox : s.groupInbox;
    const groupMessages = archived ? s.archivedGroupMessages : s.groupMessages;
    const groupFiles = archived ? s.archivedGroupFiles : s.groupFiles;
    const count = groups ? groupCount : (archived ? s.archivedChats : s.totalChats - s.archivedChats) - groupCount;
    const msgs = groups ? groupMessages : (archived ? s.archivedMessages : s.totalMessages - s.archivedMessages) - groupMessages;
    const files = groups ? groupFiles : (archived ? s.archivedFiles : s.savedMedia - s.archivedFiles) - groupFiles;
    const noun = groups ? "group" : "chat";
    const label = `${count.toLocaleString()} ${noun}${count===1?"":"s"} · ${msgs.toLocaleString()} msgs · ${files.toLocaleString()} files`;
    const el = $("sidebar-stats-line");
    if (el.textContent !== label) el.textContent = label;
  }

  function setSection(mode) {
    if (state.primaryMode === "spaces" && mode !== "spaces") spacesUI.leave();
    state.primaryMode = mode;
    const groups = sidebar.section === "groups";
    const section = mode === "chats" ? sidebar.section : mode;
    appEl.dataset.section = section;
    for (const button of $("archive-nav").querySelectorAll("[data-section]")) {
      if (button.dataset.section === section) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
    const heading = groups ? "Groups" : "Chats";
    $("list-title").textContent = sidebar.filter === "archived" ? `Archived ${heading.toLowerCase()}` : heading;
    $("btn-vault-back").setAttribute("aria-label", `Back to ${heading}`);
    $("btn-mobile-back").setAttribute("aria-label", `Back to ${isSearchActive() ? "search results" : heading}`);
    renderListTotals();
    $("chat-filter-bar").setAttribute("aria-label", groups ? "Filter groups" : "Filter chats");
    for (const chip of $("chat-filter-bar").querySelectorAll("[data-chat-filter]")) {
      chip.hidden = chip.dataset.chatFilter === "media" && !groups;
      const active = !chip.hidden && chip.dataset.chatFilter === sidebar.filter;
      chip.classList.toggle("active", active);
      chip.setAttribute("aria-pressed", String(active));
    }
    const more = $("more-chat-filters");
    more.hidden = groups;
    more.value = !groups && ["contacts", "media", "lid"].includes(sidebar.filter) ? sidebar.filter : "";
    more.classList.toggle("active", !!more.value);
  }

  function returnToList(filter, section = sidebar.section) {
    if (section !== sidebar.section) {
      if (state.activeChat) closeDesktopChat(true);
      else ++openRequest;
    }
    sidebar.choose(section, filter);
    setSection("chats");
    setMobilePane("sidebar");
    updateMainStageVisibility();
    renderSidebarList();
  }

  function navigate(section) {
    if (section === "vault" && state.primaryMode === "vault") return;
    if (state.inspectorOpen) toggleInspector(false);
    if (section === "spaces") {
      if (state.primaryMode === "spaces") return;
      ++openRequest;
      sidebar.saveScroll();
      setSection("spaces");
      spacesUI.enter();
      liveUI.refresh();
      return;
    }
    if (section === "vault") {
      ++openRequest;
      sidebar.saveScroll();
      setSection("vault");
      setMobilePane("chat", true);
      updateMainStageVisibility();
      loadVaultItems(false);
      return;
    }
    if (state.advSearchOpen) {
      state.advSearchOpen = false;
      $("adv-search-panel").classList.add("hidden");
      updateSearchFilterIndicator();
    }
    if (isSearchActive() || state.searchLoading) resetAllSearchInputs(false);
    returnToList(undefined, section);
  }

  // --- INSPECTOR DRAWER & TRANSCRIPT VIEWER ---
  function toggleInspector(forceState) {
    const next = typeof forceState === "boolean" ? forceState : !state.inspectorOpen;
    state.inspectorOpen = next;
    inspectorDrawerEl.classList.toggle("hidden", !next);
    inspectorBackdropEl.classList.toggle("hidden", !(next && isMobile()));
    $("btn-toggle-inspector").classList.toggle("active", next);
    if (next) {
      renderInspector();
      if (isMobile()) {
        history.pushState({ waInspector: true }, "");
      }
    }
  }

  function renderInspector() {
    const d = state.activeChatDetails;
    const c = state.activeChat;
    const body = $("inspector-body");
    const prevInspAv = $("inspector-avatar");
    if (prevInspAv) archiveUI.unobserve(prevInspAv);
    if (!c) {
      body.innerHTML = "";
      return;
    }

    const summary = d?.summary || { total_messages: c.msg_count || 0, sent_count: 0, received_count: 0 };
    const mediaList = d?.mediaBreakdown || [];
    const months = d?.months || [];

    const mediaRowsHtml = mediaList.length === 0
      ? `<div style="font-size:12px;color:var(--text-muted)">No media messages in this chat.</div>`
      : mediaList
          .map((mb) => `
            <div class="kv-row">
              <button type="button" class="search-jump-btn" style="font-weight:600;font-size:12.5px" data-filter-chat-cat="${escapeHtml(mb.media_category === "Voice Notes" || mb.media_category === "Audio" ? "AudioAll" : mb.media_category)}">
                ${escapeHtml(mb.media_category)}
              </button>
              <span class="kv-val">${mb.saved_count} saved / ${mb.total_count} total</span>
            </div>
          `)
          .join("");

    const monthsHtml = months.length === 0
      ? `<div style="font-size:12px;color:var(--text-muted)">No monthly transcripts yet.</div>`
      : months
          .map((m) => {
            const dlHref = `/api/transcript?chat_id=${encodeURIComponent(c.chat_id)}&year_month=${encodeURIComponent(m.year_month)}&download=1`;
            return `
              <div class="transcript-row">
                <div>
                  <div class="transcript-ym">${escapeHtml(m.year_month)}</div>
                  <div class="transcript-cnt">${m.msg_count} messages</div>
                </div>
                <div class="transcript-actions">
                  <button type="button" class="att-action-link" data-jump-month="${escapeHtml(m.year_month)}" title="Jump chat to this month">Jump</button>
                  <button type="button" class="att-action-link" data-view-transcript="${escapeHtml(m.year_month)}" title="Read Markdown transcript">Read</button>
                  <a class="att-action-link" href="${dlHref}" download title="Download .md file">.md ↓</a>
                </div>
              </div>
            `;
          })
          .join("");

    const driveFolderRowHtml = (d?.chat?.drive_folder_id || c.drive_folder_id)
      ? `<div class="kv-row">
          <span class="kv-key">Google Drive</span>
          <a class="kv-val search-jump-btn" href="https://drive.google.com/drive/folders/${encodeURIComponent(d?.chat?.drive_folder_id || c.drive_folder_id)}" target="_blank" rel="noreferrer">Open Folder in Drive ↗</a>
        </div>`
      : "";

    body.innerHTML = `
      <div class="inspector-section inspector-profile-card">
        <button type="button" class="avatar avatar-lg avatar-btn" id="inspector-avatar" data-photo="${escapeHtml(c.chat_id)}" data-generation="${escapeHtml(c.incarnation || "")}" style="background:${avatarBg(c.chat_id)}" title="View full-size profile photo" aria-label="View full-size profile photo">${escapeHtml(avatarInitials(c.display_name, c.is_group))}</button>
        <div class="inspector-profile-meta">
          <div class="inspector-profile-name">${escapeHtml(c.display_name || c.chat_id)}</div>
          ${c.phone_number && c.display_name !== c.phone_number ? `<div class="inspector-profile-phone">${escapeHtml(c.phone_number)}</div>` : ""}
          <button type="button" class="search-jump-btn inspector-photo-link" id="btn-inspector-view-photo">View full profile photo</button>
        </div>
      </div>

      <div class="inspector-section">
        <h4>Identity &amp; Drive Location</h4>
        <div class="kv-row">
          <span class="kv-key">Name</span>
          <span class="kv-val">${escapeHtml(c.display_name)}</span>
        </div>
        ${c.phone_number ? `
        <div class="kv-row">
          <span class="kv-key">Phone</span>
          <button type="button" class="kv-val search-jump-btn" data-copy-text="${escapeHtml(c.phone_number)}">${escapeHtml(c.phone_number)} ⧉</button>
        </div>` : ""}
        <div class="kv-row">
          <span class="kv-key">WhatsApp ID</span>
          <button type="button" class="kv-val search-jump-btn" data-copy-text="${escapeHtml(c.chat_id)}">${escapeHtml(c.chat_id)} ⧉</button>
        </div>
        <div class="kv-row">
          <span class="kv-key">Drive Path</span>
          <button type="button" class="kv-val search-jump-btn" data-copy-text="WhatsApp-Archive/${escapeHtml(c.folder_rel_path)}">WhatsApp-Archive/${escapeHtml(c.folder_rel_path)} ⧉</button>
        </div>
        ${driveFolderRowHtml}
        ${d?.chat?.rename_pending?'<p class="stage-subtitle" role="status">Name saved. Drive folder sync pending.</p>':''}
        ${c.chat_id.endsWith('@bot')||d?.chat?.is_bot?'<div class="drawer-actions"><button type="button" class="btn-ghost btn-sm" id="bot-history">Request recent replies from phone</button></div>':''}
        <div class="drawer-actions"><button type="button" class="btn-ghost btn-sm" id="archive-pin">${c.pinned_at?'Unpin':'Pin'} chat</button>
        ${!c.is_group&&c.folder_rel_path!=='Chats/You (Notes)'?'<button type="button" class="btn-ghost btn-sm" id="archive-rename">Rename contact</button>':''}</div>
        <div class="drawer-actions"><button type="button" class="btn-ghost btn-sm" id="inbox-archive">${c.archived_at?'Move to inbox':'Archive quietly'}</button></div>
        <div style="margin-top:10px">
          <button type="button" class="btn-secondary btn-sm" style="width:100%" id="btn-inspector-bulk-zip">⬇ Bulk Download Media (.zip)</button>
        </div>
      </div>

      <div class="inspector-section">
        <h4>Message Volume</h4>
        <div class="stat-tiles">
          <div class="stat-tile">
            <div class="stat-tile-num">${(summary.total_messages || 0).toLocaleString()}</div>
            <div class="stat-tile-lbl">Total Archived</div>
          </div>
          <div class="stat-tile">
            <div class="stat-tile-num">${(c.saved_media_count || 0).toLocaleString()}</div>
            <div class="stat-tile-lbl">Saved Files</div>
          </div>
          <div class="stat-tile">
            <div class="stat-tile-num">${(summary.received_count || 0).toLocaleString()}</div>
            <div class="stat-tile-lbl">Received</div>
          </div>
          <div class="stat-tile">
            <div class="stat-tile-num">${(summary.sent_count || 0).toLocaleString()}</div>
            <div class="stat-tile-lbl">Sent by You</div>
          </div>
        </div>
      </div>

      <div class="inspector-section">
        <h4>Attachments by Type (Click to filter)</h4>
        ${mediaRowsHtml}
      </div>

      <div class="inspector-section">
        <h4>Monthly Markdown Transcripts</h4>
        ${monthsHtml}
      </div>
      <div class="inspector-section"><button class="btn-ghost btn-sm" id="inbox-delete">Delete permanently…</button></div>
    `;
    const inspAv = $("inspector-avatar");
    if (inspAv) archiveUI.header(inspAv);
  }

  let transcriptVersion = 0;
  async function openTranscriptViewer(yearMonth) {
    if (!state.activeChat) return;
    const c = state.activeChat;
    const epoch=eraseVersion;
    const reqVersion = ++transcriptVersion;
    $("transcript-modal-title").textContent = isMobile()?`${yearMonth} — ${c.display_name}`:`${c.display_name} — ${yearMonth}`;
    $("transcript-modal-sub").textContent = c.folder_rel_path?`WhatsApp-Archive/${c.folder_rel_path}/Transcripts`:'Monthly transcript';
    $("transcript-modal-content").textContent = "Loading Markdown transcript...";
    $("btn-download-transcript").href = `/api/transcript?chat_id=${encodeURIComponent(c.chat_id)}&year_month=${encodeURIComponent(yearMonth)}&download=1`;
    $("transcript-modal").classList.remove("hidden");

    try {
      const res = await fetch(`/api/transcript?chat_id=${encodeURIComponent(c.chat_id)}&year_month=${encodeURIComponent(yearMonth)}`);
      const text = await res.text();
      if(epoch!==eraseVersion||reqVersion!==transcriptVersion||state.activeChat?.chat_id!==c.chat_id)return;
      $("transcript-modal-content").textContent = text;
    } catch (err) {
      if (reqVersion === transcriptVersion) {
        $("transcript-modal-content").textContent = `Failed to load transcript: ${err.message}`;
      }
    }
  }

  // --- PHOTO LIGHTBOX WITH ROTATE, ZOOM, PAN/SCROLL, PINCH & PROFILE VIEWER ---
  const LB_MIN_ZOOM = 1;
  const LB_MAX_ZOOM = 5;
  let profilePhotoReqSeq = 0;
  let resetLightboxGestures = () => {};

  function revokeLightboxObjectUrl() {
    if (state.lightboxObjectUrl) {
      URL.revokeObjectURL(state.lightboxObjectUrl);
      state.lightboxObjectUrl = "";
    }
  }

  function getLightboxPanBounds(zoom = state.lightboxZoom, rot = state.lightboxRotation) {
    const stage = $("lightbox-stage");
    const img = $("lightbox-img");
    if (!stage || !img) return { maxX: 0, maxY: 0 };
    const stageW = stage.clientWidth || 0;
    const stageH = stage.clientHeight || 0;
    const baseW = img.offsetWidth || 0;
    const baseH = img.offsetHeight || 0;
    if (!stageW || !stageH || !baseW || !baseH) return { maxX: 0, maxY: 0 };
    const isSideways = Math.abs(rot % 180) === 90;
    const visW = (isSideways ? baseH : baseW) * zoom;
    const visH = (isSideways ? baseW : baseH) * zoom;
    const pad = 28;
    return {
      maxX: visW > stageW ? (visW - stageW) / 2 + pad : 0,
      maxY: visH > stageH ? (visH - stageH) / 2 + pad : 0
    };
  }

  function clampLightboxPan() {
    if (state.lightboxZoom <= 1.01) {
      state.lightboxPanX = 0;
      state.lightboxPanY = 0;
      return;
    }
    const { maxX, maxY } = getLightboxPanBounds();
    state.lightboxPanX = Math.max(-maxX, Math.min(maxX, state.lightboxPanX));
    state.lightboxPanY = Math.max(-maxY, Math.min(maxY, state.lightboxPanY));
  }

  function applyLightboxTransform(immediate = false) {
    const stage = $("lightbox-stage");
    const img = $("lightbox-img");
    if (!stage || !img) return;
    const rot = state.lightboxRotation;
    const zoom = Math.max(LB_MIN_ZOOM, Math.min(LB_MAX_ZOOM, state.lightboxZoom));
    state.lightboxZoom = zoom <= 1.02 ? 1 : zoom;
    state.lightboxZoomed = state.lightboxZoom > 1.01;
    const isSideways = Math.abs(rot % 180) === 90;
    img.classList.toggle("sideways", isSideways);
    clampLightboxPan();
    img.classList.toggle("zoomed", state.lightboxZoomed);
    stage.classList.toggle("zoomed", state.lightboxZoomed);
    if (immediate) img.classList.add("dragging");
    img.style.transform = `translate3d(${Math.round(state.lightboxPanX * 10) / 10}px, ${Math.round(state.lightboxPanY * 10) / 10}px, 0) scale(${state.lightboxZoom}) rotate(${rot}deg)`;
    const readout = $("btn-zoom-reset");
    if (readout) readout.textContent = `${Math.round(state.lightboxZoom * 100)}%`;
    const zOut = $("btn-zoom-out");
    const zIn = $("btn-zoom-in");
    if (zOut) zOut.disabled = state.lightboxZoom <= 1.01;
    if (zIn) zIn.disabled = state.lightboxZoom >= LB_MAX_ZOOM - 0.01;
  }

  function setLightboxZoom(nextZoom, focalClientX = null, focalClientY = null, immediate = false) {
    const stage = $("lightbox-stage");
    const z0 = state.lightboxZoom || 1;
    const clamped = Math.max(LB_MIN_ZOOM, Math.min(LB_MAX_ZOOM, nextZoom));
    const z1 = clamped <= 1.04 ? 1 : clamped;
    if (z1 <= 1) {
      state.lightboxZoom = 1;
      state.lightboxPanX = 0;
      state.lightboxPanY = 0;
    } else {
      if (stage && focalClientX !== null && focalClientY !== null) {
        const rect = stage.getBoundingClientRect();
        const dx = focalClientX - (rect.left + rect.width / 2);
        const dy = focalClientY - (rect.top + rect.height / 2);
        const ratio = z1 / z0;
        state.lightboxPanX = dx - (dx - state.lightboxPanX) * ratio;
        state.lightboxPanY = dy - (dy - state.lightboxPanY) * ratio;
      } else {
        const ratio = z1 / z0;
        state.lightboxPanX *= ratio;
        state.lightboxPanY *= ratio;
      }
      state.lightboxZoom = z1;
    }
    applyLightboxTransform(immediate);
  }

  function resetLightboxView(resetRotation = false) {
    if (resetRotation) state.lightboxRotation = 0;
    state.lightboxZoom = 1;
    state.lightboxPanX = 0;
    state.lightboxPanY = 0;
    $("lightbox-img")?.classList.remove("dragging");
    applyLightboxTransform();
  }

  function rotateLightbox(deltaDeg) {
    state.lightboxRotation = (state.lightboxRotation + deltaDeg) % 360;
    $("lightbox-img")?.classList.remove("dragging");
    applyLightboxTransform();
    requestAnimationFrame(() => applyLightboxTransform());
  }

  function mediaUrl(m){
    const params=new URLSearchParams({path:m.media_rel_path});
    if(m.chat_id&&m.msg_id){params.set('chat',m.chat_id);params.set('mid',m.msg_id);}
    return '/api/media?'+params;
  }
  function openLightbox(relPath, title, sub, driveUrl = "") {
    profilePhotoReqSeq++;
    revokeLightboxObjectUrl();
    $("lightbox-loading")?.classList.add("hidden");
    const triggers = Array.from(document.querySelectorAll("[data-lightbox-path]")).filter(el=>el.getClientRects().length);
    state.lightboxItems = triggers.map((el) => ({
      path: el.dataset.lightboxPath,
      directUrl:el.querySelector('img')?.dataset.original||el.querySelector('img')?.getAttribute('src')||undefined,
      drive: el.dataset.lightboxDrive || "",
      title: el.dataset.lightboxTitle || "Image",
      sub: el.dataset.lightboxSub || ""
    }));
    const idx = state.lightboxItems.findIndex((it) => it.path === relPath);
    state.lightboxIndex = idx >= 0 ? idx : 0;
    if (state.lightboxItems.length === 0) {
      state.lightboxItems = [{ path: relPath, drive: driveUrl, title, sub }];
      state.lightboxIndex = 0;
    }
    renderLightboxSlide();
    $("lightbox-modal").classList.remove("hidden");
  }

  async function openProfilePhotoLightbox(chat) {
    if (!chat?.chat_id) return;
    const reqSeq = ++profilePhotoReqSeq;
    const q = new URLSearchParams({ chat_id: chat.chat_id, g: chat.incarnation || "", size: "full" });
    const fullUrl = `/api/profile-photo?${q.toString()}`;
    const dlUrl = `/api/profile-photo?${q.toString()}&download=1`;
    const title = chat.display_name || chat.chat_id;
    const sub = chat.phone_number && chat.phone_number !== title
      ? `Profile photo · ${chat.phone_number}`
      : (chat.is_group ? "Group photo" : "Profile photo");

    // Show lightbox right away with cached preview if available, then upgrade seamlessly to full resolution
    resetLightboxGestures();
    revokeLightboxObjectUrl();
    state.lightboxItems = [{ directUrl: fullUrl, downloadUrl: dlUrl, title, sub, isProfile: true }];
    state.lightboxIndex = 0;
    state.lightboxRotation = 0;
    state.lightboxZoom = 1;
    state.lightboxPanX = 0;
    state.lightboxPanY = 0;

    const img = $("lightbox-img");
    const loadingEl = $("lightbox-loading");
    $("lightbox-title").textContent = title;
    $("lightbox-sub").textContent = sub;
    $("lightbox-download").href = dlUrl;
    $("lightbox-drive-link").classList.add("hidden");
    $("btn-lightbox-prev").classList.add("hidden");
    $("btn-lightbox-next").classList.add("hidden");

    const previewThumb = document.querySelector(`[data-photo="${CSS.escape(chat.chat_id)}"] img.profile-thumb`);
    if (previewThumb?.src) {
      img.src = previewThumb.src;
      img.classList.remove("hidden");
    } else {
      img.removeAttribute("src");
      img.classList.add("hidden");
    }
    img.classList.remove("dragging");
    applyLightboxTransform();
    loadingEl?.classList.remove("hidden");
    $("lightbox-modal").classList.remove("hidden");

    try {
      const res = await fetch(fullUrl);
      if (reqSeq !== profilePhotoReqSeq || $("lightbox-modal").classList.contains("hidden")) return;
      loadingEl?.classList.add("hidden");
      if (res.status === 204 || res.status === 404) {
        closeLightbox();
        showToast("No profile photo available for this chat.");
        return;
      }
      if (res.status === 429) {
        if (!previewThumb?.src) closeLightbox();
        showToast("Profile photo rate-limited; try again shortly.");
        return;
      }
      if (!res.ok) {
        if (!previewThumb?.src) closeLightbox();
        showToast("Could not load profile photo (WhatsApp offline).");
        return;
      }
      const blob = await res.blob();
      if (reqSeq !== profilePhotoReqSeq || $("lightbox-modal").classList.contains("hidden")) return;
      const objUrl = URL.createObjectURL(blob);
      revokeLightboxObjectUrl();
      state.lightboxObjectUrl = objUrl;
      img.src = objUrl;
      img.classList.remove("hidden");
      const isFallback = res.headers.get("X-Photo-Fallback") === "preview";
      $("lightbox-sub").textContent = isFallback ? `${sub} (preview)` : sub;
    } catch {
      if (reqSeq !== profilePhotoReqSeq) return;
      loadingEl?.classList.add("hidden");
      if (!previewThumb?.src) {
        closeLightbox();
        showToast("Could not load profile photo.");
      }
    }
  }

  function renderLightboxSlide() {
    const item = state.lightboxItems[state.lightboxIndex];
    if (!item) return;
    resetLightboxGestures();
    revokeLightboxObjectUrl();
    const viewUrl = item.directUrl || `/api/media?path=${encodeURIComponent(item.path)}`;
    const dlUrl = item.downloadUrl || viewUrl+'&download=1';
    state.lightboxRotation = 0;
    state.lightboxZoom = 1;
    state.lightboxPanX = 0;
    state.lightboxPanY = 0;
    state.lightboxZoomed = false;
    const img = $("lightbox-img");
    img.classList.remove("hidden", "dragging");
    img.style.removeProperty("translate");
    const request=++profilePhotoReqSeq;
    const loading=$('lightbox-loading');
    img.removeAttribute('src');
    loading.classList.toggle('hidden',originals.has(viewUrl));
    // Avoid keeping reference photos in the chat preview cache after erasure.
    (item.space ? Promise.resolve(viewUrl) : originalImage(viewUrl,'high')).then(src=>{
      if(request!==profilePhotoReqSeq)return;
      img.src=src;
      loading.classList.add('hidden');
      // If an earlier inline fetch failed, a successful retry repairs it too.
      for(const preview of document.querySelectorAll('img[data-original]')){
        if(preview.dataset.original===viewUrl&&preview.parentElement.dataset.photoState==='failed')showOriginal(preview);
      }
    },()=>{
      if(request!==profilePhotoReqSeq)return;
      loading.classList.add('hidden');
      $('lightbox-sub').textContent='Photo unavailable. Open it again to retry.';
    });
    applyLightboxTransform();

    $("lightbox-title").textContent = item.isProfile ? item.title : parseCleanDocTitle(item.title).title;
    $("lightbox-sub").textContent = item.sub;
    $("lightbox-download").href = dlUrl;

    const driveLink = $("lightbox-drive-link");
    if (item.drive) {
      driveLink.href = item.drive;
      driveLink.classList.remove("hidden");
    } else {
      driveLink.classList.add("hidden");
    }

    $("btn-lightbox-prev").classList.toggle("hidden", state.lightboxItems.length <= 1);
    $("btn-lightbox-next").classList.toggle("hidden", state.lightboxItems.length <= 1);
  }

  function stepLightbox(delta) {
    if (state.lightboxItems.length <= 1) return;
    state.lightboxIndex = (state.lightboxIndex + delta + state.lightboxItems.length) % state.lightboxItems.length;
    renderLightboxSlide();
  }

  function closeLightbox() {
    if (state.lightboxItems[state.lightboxIndex]?.space) {
      state.lightboxItems=[];
      state.lightboxIndex=-1;
      $('lightbox-title').textContent=$('lightbox-sub').textContent='';
      $('lightbox-download').removeAttribute('href');
    }
    profilePhotoReqSeq++;
    resetLightboxGestures();
    revokeLightboxObjectUrl();
    $("lightbox-loading")?.classList.add("hidden");
    $("lightbox-modal").classList.add("hidden");
    const img = $("lightbox-img");
    img.removeAttribute("src");
    img.classList.remove("hidden", "dragging", "zoomed", "sideways");
    img.style.removeProperty("transform");
    img.style.removeProperty("translate");
    $("lightbox-stage")?.classList.remove("zoomed");
    state.lightboxRotation = 0;
    state.lightboxZoom = 1;
    state.lightboxPanX = 0;
    state.lightboxPanY = 0;
    state.lightboxZoomed = false;
  }

  // --- BULK MULTI-MEDIA ZIP DOWNLOADER ---
  function computePresetDates(preset) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const today = fmt(now);

    if (preset === "all" || !preset) return { from: "", to: "" };
    if (preset === "this_month" || preset === "month") {
      return { from: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`, to: today };
    }
    if (preset === "last_month") {
      const firstLast = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const endLast = new Date(now.getFullYear(), now.getMonth(), 0);
      return { from: fmt(firstLast), to: fmt(endLast) };
    }
    if (preset === "year") {
      return { from: `${now.getFullYear()}-01-01`, to: today };
    }
    const daysMap = { "7d": 7, "30d": 30, "90d": 90 };
    if (daysMap[preset]) {
      const past = new Date(now.getTime() - daysMap[preset] * 86400000);
      return { from: fmt(past), to: today };
    }
    return { from: "", to: "" };
  }

  function buildBulkParamsFromModal() {
    const chatId = $("bulk-chat-select").value || "ALL";
    const fromDate = $("bulk-from-date").value || "";
    const toDate = $("bulk-to-date").value || "";
    const direction = $("bulk-direction").value || "all";
    const checkedCats = Array.from(document.querySelectorAll("#bulk-type-checks input:checked")).map((el) => el.value);

    const params = new URLSearchParams({
      chat_id: chatId,
      categories: checkedCats.length > 0 ? checkedCats.join(",") : "__NONE__",
      direction
    });
    if (fromDate) params.set("from_date", fromDate);
    if (toDate) params.set("to_date", toDate);
    return { params, checkedCats };
  }

  let bulkSummaryTimer = null;
  let bulkSummaryVersion = 0;
  function refreshBulkSummary() {
    clearTimeout(bulkSummaryTimer);
    const reqVersion = ++bulkSummaryVersion;
    const summaryBox = $("bulk-summary-box");
    const dlBtn = $("btn-start-bulk-zip");
    const { params, checkedCats } = buildBulkParamsFromModal();

    if (checkedCats.length === 0) {
      summaryBox.innerHTML = `<div style="color:var(--amber);font-size:12.5px">Select at least one media type above.</div>`;
      dlBtn.removeAttribute("href");
      dlBtn.style.pointerEvents = "none";
      dlBtn.style.opacity = "0.5";
      return;
    }

    summaryBox.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px">Counting matching saved files...</div>`;
    bulkSummaryTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/bulk-media-summary?${params.toString()}`);
        const data = await res.json();
        if (reqVersion !== bulkSummaryVersion) return;
        const count = data?.count || 0;
        if (count === 0) {
          summaryBox.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px">0 saved files match the selected chat, period, and types.</div>`;
          dlBtn.removeAttribute("href");
          dlBtn.style.pointerEvents = "none";
          dlBtn.style.opacity = "0.5";
          dlBtn.textContent = "No Matching Files";
          return;
        }

        const catBreakdown = Object.entries(data.byCategory || {})
          .map(([k, v]) => `${v} ${k}`)
          .join(", ");
        const cappedNote = count > 500 ? ` (capped at first 500 per ZIP)` : "";
        const sampleHtml = (data.sampleFiles || [])
          .slice(0, 4)
          .map((fn) => `<div style="font-size:11px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">• ${escapeHtml(parseCleanDocTitle(fn).title)}</div>`)
          .join("");

        summaryBox.innerHTML = `
          <div style="font-weight:700;font-size:13.5px;color:var(--accent);margin-bottom:4px">
            ${count.toLocaleString()} saved file${count === 1 ? "" : "s"} ready${escapeHtml(cappedNote)}
          </div>
          <div style="font-size:12px;color:var(--text-secondary);margin-bottom:6px">${escapeHtml(catBreakdown)}</div>
          ${sampleHtml}
        `;
        dlBtn.href = `/api/bulk-media-zip?${params.toString()}`;
        dlBtn.style.pointerEvents = "auto";
        dlBtn.style.opacity = "1";
        dlBtn.textContent = `Download ${Math.min(count, 500)} File${count === 1 ? "" : "s"} (.zip)`;
      } catch {
        summaryBox.innerHTML = `<div style="color:var(--danger);font-size:12.5px">Failed to query media summary.</div>`;
      }
    }, 120);
  }

  function openBulkDownloadModal(defaultChatId = null) {
    const sel = $("bulk-chat-select");
    const targetId = defaultChatId || state.activeChat?.chat_id || "ALL";
    sel.innerHTML =
      `<option value="ALL" ${targetId === "ALL" ? "selected" : ""}>All Chats &amp; Groups</option>` +
      state.chats
        .map((c) => `<option value="${escapeHtml(c.chat_id)}" ${c.chat_id === targetId ? "selected" : ""}>${escapeHtml(c.is_group ? "👥 " : "")}${escapeHtml(c.display_name || c.chat_id)} (${c.saved_media_count || 0} files)</option>`)
        .join("");
    if(sel.value!==targetId){sel.add(new Option(state.activeChat?.chat_id===targetId?state.activeChat.display_name:targetId,targetId,true,true));}
    $('bulk-lookup').value='';optionsFor('bulk-chat-select','bulk-lookup',targetId);

    // If chat currently has a month selected, prefill that month's date range
    if (state.selectedMonth && /^\d{4}-\d{2}$/.test(state.selectedMonth) && targetId === state.activeChat?.chat_id) {
      const [y, m] = state.selectedMonth.split("-").map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      $("bulk-from-date").value = `${state.selectedMonth}-01`;
      $("bulk-to-date").value = `${state.selectedMonth}-${String(lastDay).padStart(2, "0")}`;
      document.querySelectorAll("#bulk-period-presets .chip").forEach((c) => c.classList.remove("active"));
    } else {
      $("bulk-from-date").value = "";
      $("bulk-to-date").value = "";
      document.querySelectorAll("#bulk-period-presets .chip").forEach((c) => {
        c.classList.toggle("active", c.dataset.bulkPreset === "all");
      });
    }

    $("bulk-download-modal").classList.remove("hidden");
    refreshBulkSummary();
  }

  // --- OUTBOUND WHATSAPP COMPOSER (TEXT, REPLIES, FILES, CLIPBOARD PASTE, NEW NUMBER) ---
  function formatBytesShort(bytes) {
    if (!bytes) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function autoResizeComposerInput() {
    const el = $("composer-input");
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }

  function setComposerReply(msgId, senderName, snippet) {
    if (!msgId) return;
    // On a short phone the search controls share space with the composer.
    if (isMobile() && !$("inchat-search-bar").classList.contains("hidden")) resetMatchSearch();
    state.replyTarget = {
      msg_id: msgId,
      sender_name: senderName || "Message",
      snippet: snippet || ""
    };
    $("composer-reply-sender").textContent = `Replying to ${state.replyTarget.sender_name}`;
    $("composer-reply-snippet").textContent = state.replyTarget.snippet;
    $("composer-reply-bar").classList.remove("hidden");
    $("composer-input").focus();
  }

  function clearComposerReply() {
    state.replyTarget = null;
    $("composer-reply-bar").classList.add("hidden");
  }

  function stageFilesForComposer(fileList) {
    if (!fileList || fileList.length === 0) return;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

    for (const rawFile of Array.from(fileList)) {
      if (!rawFile || rawFile.size === 0) continue;
      if (rawFile.size > 100 * 1024 * 1024) {
        showToast(`Skipped ${rawFile.name || "file"} (> 100 MB limit)`);
        continue;
      }

      const isImg = Boolean(rawFile.type && rawFile.type.startsWith("image/") && !rawFile.type.includes("svg"));
      let displayName = rawFile.name || "";
      if (!displayName || displayName === "image.png" || displayName === "blob") {
        const ext = (rawFile.type && rawFile.type.split("/")[1]) ? rawFile.type.split("/")[1].replace("jpeg", "jpg") : "png";
        displayName = `Screenshot ${stamp}.${ext}`;
      }

      const previewUrl = isImg ? URL.createObjectURL(rawFile) : "";
      state.stagedFiles.push({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        file: rawFile,
        name: displayName,
        size: rawFile.size,
        isImage: isImg,
        previewUrl
      });
    }

    renderStagedFiles();
    $("composer-input").focus();
  }

  function removeStagedFile(id) {
    const idx = state.stagedFiles.findIndex((f) => f.id === id);
    if (idx >= 0) {
      if (state.stagedFiles[idx].previewUrl) {
        URL.revokeObjectURL(state.stagedFiles[idx].previewUrl);
      }
      state.stagedFiles.splice(idx, 1);
      renderStagedFiles();
    }
  }

  function clearStagedFiles() {
    for (const f of state.stagedFiles) {
      if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
    }
    state.stagedFiles = [];
    $("composer-file-input").value = "";
    $("chk-send-as-doc").checked = false;
    renderStagedFiles();
  }

  function renderStagedFiles() {
    const bar = $("composer-files-bar");
    const list = $("staged-files-list");
    if (state.stagedFiles.length === 0) {
      bar.classList.add("hidden");
      list.innerHTML = "";
      return;
    }

    bar.classList.remove("hidden");
    const hasAnyImage = state.stagedFiles.some((f) => f.isImage);
    $("send-as-doc-wrap").classList.toggle("hidden", !hasAnyImage);

    list.innerHTML = state.stagedFiles
      .map((item) => {
        const ext = item.name.includes(".") ? item.name.split(".").pop().toUpperCase().slice(0, 4) : "FILE";
        const thumbHtml = item.isImage && item.previewUrl
          ? `<img src="${escapeHtml(item.previewUrl)}" alt="" class="staged-thumb" />`
          : `<div class="ext-badge ${extBadgeClass(ext)}" style="width:38px;height:38px;min-width:38px">${escapeHtml(ext)}</div>`;

        return `
          <div class="staged-item">
            ${thumbHtml}
            <div class="staged-meta">
              <div class="staged-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
              <div class="staged-size">${escapeHtml(formatBytesShort(item.size))}</div>
            </div>
            <button type="button" class="staged-remove" data-remove-staged="${escapeHtml(item.id)}" title="Remove">✕</button>
          </div>
        `;
      })
      .join("");
  }

  function setSendingUI(sending) {
    state.sendingOutbound = sending;
    $("btn-composer-send").disabled = sending;
    $("icon-send-arrow").classList.toggle("hidden", sending);
    $("composer-send-spinner").classList.toggle("hidden", !sending);
  }

  const operationId=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
  async function submitOnce(url,init,key=operationId()){
    try{
      const res=await fetch(url,{...init,headers:{...init.headers,'X-Archive-Operation':key}});
      const out=await res.json();
      if(!res.ok||out.error)throw Object.assign(Error(out.error||'Send not confirmed.'),{reported:true});
      if(out.archivePending)showToast('WhatsApp accepted the message. Archive pending. Do not resend.');
      return out;
    }catch(e){
      if(e.reported)throw e;
      throw Error('Delivery uncertain. Check WhatsApp before sending again.');
    }
  }
  async function sendOutboundFromComposer() {
    if (state.sendingOutbound || !state.activeChat) return;
    const textVal = $("composer-input").value.trim();
    const files = [...state.stagedFiles];
    const replyToId = state.replyTarget?.msg_id || "";
    const sendAsDoc = $("chk-send-as-doc").checked;

    if (!textVal && files.length === 0) return;

    setSendingUI(true);
    const targetChatId = state.activeChat.chat_id;
    const targetInstance = state.activeChat.incarnation;

    try {
      if (files.length === 0) {
        await submitOnce("/api/send-text", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: targetChatId,
            text: textVal,
            reply_to_id: replyToId || undefined
          })
        });
      } else {
        for (let i = 0; i < files.length; i++) {
          const item = files[i];
          const params = new URLSearchParams({
            chat_id: targetChatId,
            file_name: item.name,
            send_as: sendAsDoc ? "document" : "auto"
          });
          if (i === 0 && textVal) params.set("caption", textVal);
          if (i === 0 && replyToId) params.set("reply_to_id", replyToId);

          await submitOnce(`/api/send-media?${params.toString()}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/octet-stream",
              "X-File-Mime": item.file.type || "application/octet-stream"
            },
            body: item.file
          });
          if((state.activeChat||closedComposer)?.incarnation===targetInstance){
            removeStagedFile(item.id);
            if(i===0&&$("composer-input").value.trim()===textVal)$("composer-input").value='';
            if(state.replyTarget?.msg_id===replyToId)clearComposerReply();
          }
        }
      }

      if ((state.activeChat || closedComposer)?.incarnation !== targetInstance) return;
      if($("composer-input").value.trim()===textVal)$("composer-input").value = "";
      autoResizeComposerInput();
      if(state.replyTarget?.msg_id===replyToId)clearComposerReply();
      if(!state.stagedFiles.length)clearStagedFiles();
      if (!state.activeChat) return;

      resetMatchSearch();
      // Switch to latest messages view so user sees their sent message immediately
      state.selectedMonth = "";
      state.chatCategory = "All";
      state.inChatQuery = "";
      $("month-jump-select").value = "";
      $("inchat-search-input").value = "";
      syncCategoryChips();
      renderMonthFilterBanner();

      await loadMessages({ yearMonth: "" });
      loadChatDetails(targetChatId);
      focusComposerOnDesktop();
    } catch (err) {
      showToast(err.message || "Could not send WhatsApp message");
    } finally {
      setSendingUI(false);
    }
  }

  function openNewMessageModal() {
    $("new-msg-phone").value = "";
    $("new-msg-name").value = "";
    $("new-msg-text").value = "";
    $("new-msg-error").classList.add("hidden");
    $("new-message-modal").classList.remove("hidden");
    setTimeout(() => $("new-msg-phone").focus(), 40);
  }

  async function submitNewMessageModal(sendTextToo = true) {
    const phone = $("new-msg-phone").value.trim();
    const customName = $("new-msg-name").value.trim();
    const text = $("new-msg-text").value.trim();
    const errEl = $("new-msg-error");
    errEl.classList.add("hidden");

    if (!phone) {
      errEl.textContent = "Enter a WhatsApp phone number.";
      errEl.classList.remove("hidden");
      return;
    }

    const openBtn = $("btn-open-number-chat");
    const sendBtn = $("btn-send-new-message");
    if(sendBtn.disabled||openBtn.disabled)return;
    openBtn.disabled = true;
    sendBtn.disabled = true;

    try {
      if (sendTextToo && text) {
        const out = await submitOnce("/api/send-text", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            phone_number: phone,
            custom_name: customName || undefined,
            text
          })
        });
        $("new-message-modal").classList.add("hidden");
        await loadChats();
        await selectChat(out.chat_id);
        if(!out.archivePending)showToast("Message sent & archived");
      } else {
        const res = await fetch("/api/chats/start-number", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            phone_number: phone,
            custom_name: customName || undefined
          })
        });
        const out = await res.json();
        if (!res.ok || out.error) throw new Error(out.error || "Failed to verify number");

        $("new-message-modal").classList.add("hidden");
        await loadChats();
        await selectChat(out.chat?.chat_id || out.chat);
        setTimeout(() => $("composer-input").focus(), 60);
      }
    } catch (err) {
      errEl.textContent = err.message || "Error starting chat";
      errEl.classList.remove("hidden");
    } finally {
      openBtn.disabled = false;
      sendBtn.disabled = false;
    }
  }

  // --- SYSTEM STATUS MODAL ---
  let statusOpener, leavingStatus = false;
  function closeStatusModal() {
    $("status-modal").classList.add("hidden");
    appEl.inert = false;
    statusOpener?.focus({preventScroll:true});
    statusOpener = null;
    if (history.state?.waStatus) {
      leavingStatus = true;
      history.back();
    }
  }
  async function openStatusModal() {
    const opening = $("status-modal").classList.contains("hidden");
    if (opening) {
      statusOpener = document.activeElement;
      if (isMobile() && !history.state?.waStatus) history.pushState({waStatus:true}, "");
      $("device-privacy").open = false;
    }
    $("status-modal").classList.remove("hidden");
    if (opening) {
      appEl.inert = true;
      $("status-modal").querySelector(".settings-scroll").scrollTop = 0;
      $("btn-close-status").focus({preventScroll:true});
    }
    $("status-modal-body").innerHTML = `<div style="color:var(--text-secondary)">Checking archive status…</div>`;
    const refreshed = await loadStatus();
    if ($("status-modal").classList.contains("hidden")) return;
    if (!refreshed) {
      $("status-modal-body").textContent = "Could not refresh system status. Reopen System & Backup to try again.";
      return;
    }
    const s = state.status;
    const st = s.stats || {};
    const lastBackupText = s.lastDbBackupAt
      ? new Date(s.lastDbBackupAt).toLocaleString("en-IN")
      : "Scheduled (every 6h)";

    $("status-modal-body").innerHTML = `
      <div class="stat-tiles">
        <div class="stat-tile">
          <div class="stat-tile-num">${escapeHtml((s.state || "unknown").toUpperCase())}</div>
          <div class="stat-tile-lbl">WhatsApp Link</div>
        </div>
        <div class="stat-tile">
          <div class="stat-tile-num">${s.memoryRssMB || "—"} MB</div>
          <div class="stat-tile-lbl">Node Process RAM</div>
        </div>
        <div class="stat-tile">
          <div class="stat-tile-num">${s.dbSizeMB || "—"} MB</div>
          <div class="stat-tile-lbl">SQLite DB Size</div>
        </div>
        <div class="stat-tile">
          <div class="stat-tile-num">${formatUptime(s.uptimeSec)}</div>
          <div class="stat-tile-lbl">Service Uptime</div>
        </div>
      </div>

      <div class="inspector-section">
        <h4>Archive Totals</h4>
        <div class="kv-row"><span class="kv-key">Archived Messages</span><span class="kv-val">${(st.totalMessages || 0).toLocaleString()}</span></div>
        <div class="kv-row"><span class="kv-key">Chats / Groups</span><span class="kv-val">${st.totalChats || 0} (${st.totalGroups || 0} groups)</span></div>
        <div class="kv-row"><span class="kv-key">Known Contacts</span><span class="kv-val">${(st.totalContacts || 0).toLocaleString()}</span></div>
        <div class="kv-row"><span class="kv-key">Saved Drive Media</span><span class="kv-val">${(st.savedMedia || 0).toLocaleString()} files</span></div>
        <div class="kv-row"><span class="kv-key">Active Media Queue</span><span class="kv-val">${s.pendingMediaDownloads || 0}</span></div>
        <div class="kv-row"><span class="kv-key">Last verified full backup</span><span class="kv-val">${escapeHtml(lastBackupText)}</span></div>
        <div class="kv-row"><span class="kv-key">Database / session</span><span class="kv-val">${escapeHtml(s.backup?.database||'—')} / ${escapeHtml(s.backup?.session||'—')}</span></div>
        <div class="kv-row"><span class="kv-key">Pending moves / transcripts</span><span class="kv-val">${Number(s.storagePending||0)} / ${Number(s.transcriptPending||0)}</span></div>
        <div class="kv-row"><span class="kv-key">Stopped downloads / unresolved sends</span><span class="kv-val">${Number(s.downloadsStopped||0)} / ${Number(s.uncertainSends||0)}</span></div>
        ${s.outbox?.ok===false||s.transcripts?.ok===false?'<p>Drive sync incomplete. Local work retained for retry.</p>':''}
        ${s.conflicts?.duplicateFolders||s.conflicts?.duplicateFiles?`<p>Drive has duplicate names: ${Number(s.conflicts.duplicateFolders)} chat folders, ${Number(s.conflicts.duplicateFiles)} file paths. ${Number(s.conflicts.divergent)} file paths have different contents. Ambiguous changes are held for review.</p>`:''}
        <div class="kv-row"><span class="kv-key">Pending permanent deletions</span><span class="kv-val">${Number(s.cleanupPending||0)}</span></div>
        ${s.cleanupPending?'<button id="cleanup-retry" class="btn-ghost btn-sm">Retry storage cleanup</button><div id="cleanup-steps"></div>':''}
      </div>

      <div style="display:flex;gap:10px;flex-wrap:wrap">
        <button type="button" class="btn-secondary" id="btn-trigger-backup">Backup DB &amp; Session Now</button>
        <button type="button" class="btn-ghost" id="btn-trigger-reconcile">Reconcile Folders</button>
      </div>
    `;

    if($('cleanup-retry')){
      const steps=$('cleanup-steps'),retry=$('cleanup-retry');
      const stages={records:'Removing archived records',folders:'Verifying and removing files',index:'Updating the Drive index'};
      fetch('/api/inbox-cleanup').then(r=>r.json()).then(jobs=>{
        steps.textContent=jobs.map(j=>(stages[j.stage]||'Storage cleanup')+
          (j.problem?` · ${j.problem} · retry scheduled`:'')).join('; ');
      }).catch(()=>{steps.textContent='Cleanup details unavailable.';});
      retry.onclick=async()=>{
        retry.disabled=true;
        try{
          const r=await fetch('/api/inbox-cleanup',{method:'POST',headers:{'X-Archive-Action':'retry'}});
          if(!r.ok)throw Error();
          showToast('Cleanup retry queued.');
        }catch{showToast('Could not queue cleanup. Try again.');}
        finally{retry.disabled=false;}
      };
    }
    $("btn-trigger-backup")?.addEventListener("click", async () => {
      try {
        const res = await fetch("/api/actions/backup", { method: "POST" });
        const out = await res.json();
        showToast(out.message || "Backup triggered");
      } catch {
        showToast("Failed to trigger backup");
      }
    });

    $("btn-trigger-reconcile")?.addEventListener("click", async () => {
      try {
        const res = await fetch("/api/actions/reconcile", { method: "POST" });
        const out = await res.json();
        showToast(out.message || "Reconciliation queued");
      } catch {
        showToast("Failed to trigger reconciliation");
      }
    });
  }

  // --- EVENT DELEGATION & LISTENERS ---
  function bindEvents() {
    $("btn-theme-toggle").addEventListener("click", () => {
      applyTheme(state.theme === "dark" ? "light" : "dark");
    });

    $("btn-system-status").addEventListener("click", openStatusModal);
    $("btn-empty-open-status").addEventListener("click", openStatusModal);
    $("btn-close-status").addEventListener("click", closeStatusModal);

    $("btn-empty-open-vault").addEventListener("click", () => navigate("vault"));
    for (const button of $("archive-nav").querySelectorAll("[data-section]")) {
      button.addEventListener("click", () => navigate(button.dataset.section));
    }

    $("btn-mobile-back").addEventListener("click", () => setMobilePane("sidebar", false));
    $("btn-vault-back").addEventListener("click", () => returnToList());
    $("btn-search-back").addEventListener("click", () => {
      $("btn-close-search").click();
      setMobilePane("sidebar", false);
    });

    // Sidebar chat filter chips
    $("chat-filter-bar").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-chat-filter]");
      if (chip) returnToList(chip.dataset.chatFilter);
    });
    $("more-chat-filters").addEventListener("change", e => returnToList(e.target.value));

    // Chat list & inline mobile search delegation
    chatListEl.addEventListener("click", (e) => {
      const catChip = e.target.closest("[data-inline-search-cat]");
      if (catChip) {
        state.searchCategory = catChip.dataset.inlineSearchCat;
        triggerGlobalSearch();
        return;
      }
      const jumpBtn = e.target.closest("[data-jump-chat]");
      if (jumpBtn) {
        state.resultScroll = chatListEl.scrollTop;
        selectChat(jumpBtn.dataset.jumpChat, jumpBtn.dataset.jumpMsg || null);
        return;
      }
      const copyBtn = e.target.closest("[data-copy-text]");
      if (copyBtn) {
        copyToClipboard(copyBtn.dataset.copyText, "Copied message text");
        return;
      }
      const lb = e.target.closest("[data-lightbox-path]");
      if (lb) {
        openLightbox(lb.dataset.lightboxPath, lb.dataset.lightboxTitle, lb.dataset.lightboxSub, lb.dataset.lightboxDrive);
        return;
      }
      const avPhoto = e.target.closest(".chat-item .avatar.has-photo");
      if (avPhoto) {
        const chatRow = avPhoto.closest("[data-chat-id]");
        const c = state.chats.find((x) => x.chat_id === chatRow?.dataset.chatId);
        if (c) {
          e.stopPropagation();
          openProfilePhotoLightbox(c);
          return;
        }
      }
      const item = e.target.closest("[data-chat-id]");
      if (item) {
        selectChat(item.dataset.chatId);
      }
    });

    // Global Search input & Advanced Filters
    const gInput = $("global-search-input");
    gInput.addEventListener("input", () => {
      state.globalQuery = gInput.value;
      const hasVal = Boolean(gInput.value.trim());
      $("btn-clear-global-search").classList.toggle("hidden", !hasVal);
      $("search-kbd-hint").classList.toggle("hidden", hasVal);
      triggerGlobalSearch();
    });

    $("btn-toggle-search-filters").addEventListener("click", () => {
      state.advSearchOpen = !state.advSearchOpen;
      $("adv-search-panel").classList.toggle("hidden", !state.advSearchOpen);
      if(state.advSearchOpen)optionsFor('search-chat-scope','scope-lookup',state.searchChatId);
      updateSearchFilterIndicator();
    });

    $("search-chat-scope").addEventListener("change", (e) => {
      state.searchChatId = e.target.value;
      triggerGlobalSearch();
    });
    $("search-direction").addEventListener("change", (e) => {
      state.searchDirection = e.target.value;
      triggerGlobalSearch();
    });
    $("search-from-date").addEventListener("change", (e) => {
      state.searchFromDate = e.target.value;
      document.querySelectorAll("[data-search-preset]").forEach((c) => c.classList.remove("active"));
      triggerGlobalSearch();
    });
    $("search-to-date").addEventListener("change", (e) => {
      state.searchToDate = e.target.value;
      document.querySelectorAll("[data-search-preset]").forEach((c) => c.classList.remove("active"));
      triggerGlobalSearch();
    });
    $("search-sort").addEventListener("change", (e) => {
      state.searchSort = e.target.value;
      triggerGlobalSearch();
    });

    $("adv-search-panel").addEventListener("click", (e) => {
      const presetBtn = e.target.closest("[data-search-preset]");
      if (!presetBtn) return;
      const { from, to } = computePresetDates(presetBtn.dataset.searchPreset);
      state.searchFromDate = from;
      state.searchToDate = to;
      $("search-from-date").value = from;
      $("search-to-date").value = to;
      document.querySelectorAll("[data-search-preset]").forEach((c) => c.classList.toggle("active", c === presetBtn));
      triggerGlobalSearch();
    });

    $("btn-reset-search-filters").addEventListener("click", () => {
      resetAllSearchInputs(true);
    });

    $("btn-clear-global-search").addEventListener("click", () => {
      gInput.value = "";
      state.globalQuery = "";
      $("btn-clear-global-search").classList.add("hidden");
      $("search-kbd-hint").classList.remove("hidden");
      triggerGlobalSearch();
    });

    $("btn-close-search").addEventListener("click", () => {
      resetAllSearchInputs(true);
    });

    $("search-category-strip").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-search-cat]");
      if (!chip) return;
      state.searchCategory = chip.dataset.searchCat;
      document.querySelectorAll("#search-category-strip .chip").forEach((c) => c.classList.toggle("active", c === chip));
      triggerGlobalSearch();
    });

    // Vault filter & delegation
    $("vault-category-strip").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-vault-cat]");
      if (!chip) return;
      state.vaultCategory = chip.dataset.vaultCat;
      document.querySelectorAll("#vault-category-strip .chip").forEach((c) => c.classList.toggle("active", c === chip));
      loadVaultItems(false);
    });

    $("vault-search-input").addEventListener("input", (e) => {
      state.vaultQuery = e.target.value;
      clearTimeout(vaultDebounce);
      vaultDebounce = setTimeout(() => loadVaultItems(false), 180);
    });

    // Main stage delegation (search jump, lightbox, reply jump, copy, message info)
    $("main-stage").addEventListener("click", async (e) => {
      const context = e.target.closest("[data-context]");
      if (context) { resetMatchSearch(); await loadMessages({targetMsgId:context.dataset.context}); return; }
      const mutate=e.target.closest('[data-message-edit],[data-message-delete]');if(mutate){mutate.closest('details').open=false;archiveUI.open(mutate.dataset.messageEdit?'edit':'revoke',mutate.dataset.messageEdit||mutate.dataset.messageDelete);return;}
      for(const menu of messagesListEl.querySelectorAll('.message-actions[open]')) if(!menu.contains(e.target) || e.target.closest('button'))menu.open=false;
      const actions=e.target.closest('button.message-actions');
      if(actions){openMessageActions(actions);return;}
      const pin=e.target.closest('[data-message-pin]');
      if(pin){await toggleMessagePin(pin.dataset.messagePin);return;}
      const infoBtn = e.target.closest("[data-msg-info]");
      if (infoBtn) {
        openMessageInfo(infoBtn.dataset.msgInfo);
        return;
      }
      const f=e.target.closest('[data-forward]'); if(f){liveUI.forward(f.dataset.forward);return;}
      const lb = e.target.closest("[data-lightbox-path]");
      if (lb) {
        openLightbox(lb.dataset.lightboxPath, lb.dataset.lightboxTitle, lb.dataset.lightboxSub, lb.dataset.lightboxDrive);
        return;
      }

      const jumpBtn = e.target.closest("[data-jump-chat]");
      if (jumpBtn) {
        state.resultScroll = chatListEl.scrollTop;
        selectChat(jumpBtn.dataset.jumpChat, jumpBtn.dataset.jumpMsg || null);
        return;
      }

      const replyBtn = e.target.closest("[data-reply-msg]");
      if (replyBtn) {
        setComposerReply(replyBtn.dataset.replyMsg, replyBtn.dataset.replySender, replyBtn.dataset.replySnippet);
        return;
      }

      const contactChatBtn = e.target.closest("[data-contact-chat]");
      if (contactChatBtn) {
        openNewMessageModal();
        $("new-msg-phone").value = contactChatBtn.dataset.contactChat || "";
        $("new-msg-name").value = contactChatBtn.dataset.contactName || "";
        return;
      }

      const copyBtn = e.target.closest("[data-copy-text]");
      if (copyBtn) {
        copyToClipboard(copyBtn.dataset.copyText, "Copied message text");
        return;
      }

      const quoteEl = e.target.closest("[data-reply-jump]");
      if (quoteEl && quoteEl.dataset.replyJump) {
        const targetId = quoteEl.dataset.replyJump;
        const existingDom = document.getElementById(`msg-${targetId}`)?.closest('.msg-row');
        const original=state.messages.find(m=>m.msg_id===targetId);
        if (existingDom && state.chatCategory==='All' && !state.inChatQuery && !state.selectedMonth && !(original?.msg_type==='placeholderMessage'&&!original.edited_at&&!original.revoked_at)) {
          state.highlightedMsgId = targetId;
          document.querySelectorAll(".msg-bubble.highlighted").forEach((b) => b.classList.remove("highlighted"));
          existingDom.querySelector(".msg-bubble")?.classList.add("highlighted");
          existingDom.scrollIntoView({ behavior: "smooth", block: "center" });
        } else {
          const c=state.activeChat,anchor=quoteEl.closest('.msg-row.out')?.id.slice(4);
          if(c&&anchor&&(c.chat_id.endsWith('@bot')||state.activeChatDetails?.chat?.is_bot)){try{const r=await fetch('/api/bot-quote?'+new URLSearchParams({chat_id:c.chat_id,incarnation:c.incarnation,id:anchor}));if(state.activeChat?.incarnation!==c.incarnation||!quoteEl.isConnected)return;if(r.ok){const q=await r.json();quoteEl.removeAttribute('data-reply-jump');quoteEl.title='Quoted text from your phone';quoteEl.className='msg-text';quoteEl.textContent='Quoted on your phone:\n'+q.text;return;}}catch{}}
          if(c?.incarnation===state.activeChat?.incarnation){resetMatchSearch();await loadMessages({ targetMsgId: targetId });}
        }
      }
    });

    // Chat header & pagination controls
    $("chat-category-strip").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-cat]");
      if (!chip) return;
      resetMatchSearch();
      state.chatCategory = chip.dataset.cat;
      syncCategoryChips();
      loadMessages(state.chatCategory==='Pinned'?{yearMonth:''}:{});
    });

    $("month-jump-select").addEventListener("change", (e) => {
      const ym = e.target.value;
      $("conversation-tools").open = false;
      loadMessages({ yearMonth: ym });
    });

    $("btn-month-prev")?.addEventListener("click", () => {
      const ym = $("btn-month-prev")?.dataset.targetMonth;
      if (ym) loadMessages({ yearMonth: ym });
    });
    $("btn-month-next")?.addEventListener("click", () => {
      const ym = $("btn-month-next")?.dataset.targetMonth;
      if (ym) loadMessages({ yearMonth: ym });
    });
    $("btn-month-zip")?.addEventListener("click", () => {
      openBulkDownloadModal(state.activeChat?.chat_id);
    });
    $("btn-exit-month")?.addEventListener("click", () => {
      loadMessages({ yearMonth: "" });
    });

    $("btn-toggle-inchat-search").addEventListener("click", () => {
      const bar = $("inchat-search-bar");
      const opening = bar.classList.contains("hidden");
      bar.classList.toggle("hidden", !opening);
      $("btn-toggle-inchat-search").classList.toggle("active", opening);
      if (opening) {
        $("inchat-search-input").focus();
      } else resetMatchSearch();
    });
    $("inchat-search-input").oninput = e => {
      resetMatchSearch(false);
      state.inChatQuery = e.target.value;
      if (state.inChatQuery.trim()) {
        $("match-status").textContent = "Finding…";
        matchTimer = setTimeout(() => beginMatches(), 110);
      }
    };
    for (const action of ['older','newer','oldest','newest']) {
      $('match-'+action).onclick=e=>{
        navigateMatch(action);
        if (e.detail && !isMobile()) $('inchat-search-input').focus({preventScroll:true});
      };
    }
    $('inchat-search-input').addEventListener('keydown',e=>{
      if (e.isComposing || e.altKey) return;
      if (e.key==='Escape') {
        e.preventDefault();e.stopPropagation();resetMatchSearch();$('btn-toggle-inchat-search').focus();return;
      }
      const end=e.ctrlKey||e.metaKey;
      const action=e.key==='Enter' ? (e.shiftKey?'newer':'older') :
        e.key==='ArrowUp' ? (end?'oldest':'older') : e.key==='ArrowDown' ? (end?'newest':'newer') :
        end && e.key==='Home' ? 'newest' : end && e.key==='End' ? 'oldest' : null;
      if (action) {e.preventDefault();navigateMatch(action);}
    });
    $("btn-close-inchat-search").onclick = () => resetMatchSearch();
    $("back-results").onclick = () => {
      state.inspectingResult=false;
      updateMainStageVisibility();
      setMobilePane("sidebar");
      if (isMobile()) chatListEl.scrollTop = state.resultScroll || 0;
    };
    document.addEventListener("click",e=>{
      if(e.target.closest("[data-search-more]") && !state.searchLoading) triggerGlobalSearch(true);
    });
    $("vault-narrow").ontoggle=()=>{if($("vault-narrow").open)optionsFor("vault-chat","vault-lookup",$("vault-chat").value);};
    for (const id of ["vault-chat","vault-type","vault-from","vault-to"]) $(id).onchange=()=>loadVaultItems(false);

    $("btn-load-older").addEventListener("click", () => loadMessages({ mode: "older" }));
    $("btn-load-newer").addEventListener("click", () => loadMessages({ mode: "newer" }));
    $("btn-jump-latest").addEventListener("click", () => {
      resetMatchSearch();
      const wasFilteredMonth = Boolean(state.selectedMonth);
      if (wasFilteredMonth || state.hasNewer || state.viewingHistoricalSlice) {
        loadMessages({ yearMonth: "" });
      } else {
        messagesViewportEl.scrollTo({ top: messagesViewportEl.scrollHeight, behavior: "smooth" });
      }
    });

    messagesViewportEl.addEventListener("scroll", updateJumpLatestButton, { passive: true });
    // Opening the phone keyboard or adding a reply shrinks the list. Only
    // follow the bottom if the reader was already there before the resize.
    let previousHeight=0;
    new ResizeObserver(()=>{
      const vp=messagesViewportEl, old=previousHeight;
      previousHeight=vp.clientHeight;
      if (!old || !previousHeight || !isMobile() || previousHeight>=old || !state.activeChat) return;
      if (state.inChatQuery && document.activeElement===$('inchat-search-input')) {
        const row=$('msg-'+state.highlightedMsgId)?.closest('.msg-row');
        if (row) scrollToMatch(row);
      } else if (!state.inChatQuery && !state.viewingHistoricalSlice && !state.hasNewer &&
                 vp.scrollHeight-vp.scrollTop-old<3) {
        vp.scrollTop=vp.scrollHeight;
      }
      updateJumpLatestButton();
    }).observe(messagesViewportEl);
    messagesListEl.addEventListener('toggle',e=>{
      const menu=e.target;
      if (menu.open && menu.matches('details.message-actions') && isMobile())
        menu.scrollIntoView({block:'nearest',behavior:'instant'});
    },true);

    // Double-click any message row on desktop to quote-reply
    messagesListEl.addEventListener("dblclick", (e) => {
      if (messagesListEl.classList.contains('selecting') ||
          e.target.closest('button,summary,input,a,audio,video') || window.getSelection()?.toString()) return;
      const row = e.target.closest("[data-dbl-reply]");
      if (row) {
        setComposerReply(row.dataset.dblReply, row.dataset.dblSender, row.dataset.dblSnippet);
      }
    });

    // Composer & New Message bindings
    $("btn-new-message").addEventListener("click", openNewMessageModal);
    $("btn-empty-new-msg").addEventListener("click", openNewMessageModal);
    $("btn-close-new-message").addEventListener("click", () => $("new-message-modal").classList.add("hidden"));
    $("btn-cancel-new-message").addEventListener("click", () => $("new-message-modal").classList.add("hidden"));
    $("btn-open-number-chat").addEventListener("click", () => submitNewMessageModal(false));
    $("btn-send-new-message").addEventListener("click", () => submitNewMessageModal(true));
    $("new-msg-phone").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if ($("new-msg-text").value.trim()) submitNewMessageModal(true);
        else submitNewMessageModal(false);
      }
    });

    $("btn-cancel-reply").addEventListener("click", clearComposerReply);
    $("btn-clear-staged-files").addEventListener("click", clearStagedFiles);
    $("staged-files-list").addEventListener("click", (e) => {
      const rm = e.target.closest("[data-remove-staged]");
      if (rm) removeStagedFile(rm.dataset.removeStaged);
    });

    $("btn-composer-attach").addEventListener("click", () => $("composer-file-input").click());
    $("composer-file-input").addEventListener("change", (e) => {
      stageFilesForComposer(e.target.files);
      e.target.value = "";
    });

    const compInput = $("composer-input");
    compInput.addEventListener("input", autoResizeComposerInput);
    compInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !isMobile()) {
        e.preventDefault();
        sendOutboundFromComposer();
      }
    });
    $("btn-composer-send").addEventListener("click", sendOutboundFromComposer);

    // Clipboard Paste (Screenshots & Files) anywhere when a chat is active
    window.addEventListener("paste", (e) => {
      if (state.primaryMode !== 'chats' || !state.activeChat || chatStageEl.classList.contains("hidden")) return;
      const dt = e.clipboardData;
      if (!dt) return;
      const pastedFiles = [];
      if (dt.items && dt.items.length > 0) {
        for (const item of Array.from(dt.items)) {
          if (item.kind === "file") {
            const f = item.getAsFile();
            if (f) pastedFiles.push(f);
          }
        }
      } else if (dt.files && dt.files.length > 0) {
        pastedFiles.push(...Array.from(dt.files));
      }
      if (pastedFiles.length > 0) {
        e.preventDefault();
        stageFilesForComposer(pastedFiles);
      }
    });

    // Drag & Drop files onto active chat
    let dragDepth = 0;
    chatStageEl.addEventListener("dragenter", (e) => {
      if (!state.activeChat || !e.dataTransfer?.types?.includes("Files")) return;
      e.preventDefault();
      dragDepth++;
      $("chat-drop-overlay").classList.remove("hidden");
    });
    chatStageEl.addEventListener("dragover", (e) => {
      if (!state.activeChat || !e.dataTransfer?.types?.includes("Files")) return;
      e.preventDefault();
    });
    chatStageEl.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) $("chat-drop-overlay").classList.add("hidden");
    });
    chatStageEl.addEventListener("drop", (e) => {
      dragDepth = 0;
      $("chat-drop-overlay").classList.add("hidden");
      if (!state.activeChat || !e.dataTransfer?.files?.length) return;
      e.preventDefault();
      stageFilesForComposer(e.dataTransfer.files);
    });

    // Bulk Multi-Media ZIP controls
    $("btn-open-bulk-download").addEventListener("click", () => openBulkDownloadModal(state.activeChat?.chat_id));
    $("btn-vault-bulk-zip").addEventListener("click", () => openBulkDownloadModal("ALL"));
    $("btn-close-bulk-download").addEventListener("click", () => $("bulk-download-modal").classList.add("hidden"));
    $("btn-cancel-bulk").addEventListener("click", () => $("bulk-download-modal").classList.add("hidden"));
    $("bulk-chat-select").addEventListener("change", refreshBulkSummary);
    $("bulk-from-date").addEventListener("change", () => {
      document.querySelectorAll("#bulk-period-presets .chip").forEach((c) => c.classList.remove("active"));
      refreshBulkSummary();
    });
    $("bulk-to-date").addEventListener("change", () => {
      document.querySelectorAll("#bulk-period-presets .chip").forEach((c) => c.classList.remove("active"));
      refreshBulkSummary();
    });
    $("bulk-direction").addEventListener("change", refreshBulkSummary);
    $("bulk-type-checks").addEventListener("change", refreshBulkSummary);
    $("bulk-period-presets").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-bulk-preset]");
      if (!chip) return;
      const { from, to } = computePresetDates(chip.dataset.bulkPreset);
      $("bulk-from-date").value = from;
      $("bulk-to-date").value = to;
      document.querySelectorAll("#bulk-period-presets .chip").forEach((c) => c.classList.toggle("active", c === chip));
      refreshBulkSummary();
    });
    $("btn-start-bulk-zip").addEventListener("click", () => {
      if ($("btn-start-bulk-zip").getAttribute("href")) {
        showToast("Streaming ZIP archive download started...");
      }
    });

    // Chat Header Avatar & Inspector controls
    $("active-chat-avatar").addEventListener("click", (e) => {
      e.stopPropagation();
      if (state.activeChat) openProfilePhotoLightbox(state.activeChat);
    });
    $("btn-toggle-inspector").addEventListener("click", () => toggleInspector());
    $("btn-header-open-inspector").addEventListener("click", () => toggleInspector(true));
    $("btn-header-open-inspector").addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleInspector(true); }
    });
    $("btn-close-inspector").addEventListener("click", () => toggleInspector(false));
    inspectorBackdropEl.addEventListener("click", () => toggleInspector(false));

    // Message Info dialog controls
    const msgInfoDlg = $("message-info-dialog");
    $("msg-info-close")?.addEventListener("click", () => msgInfoDlg?.close());
    msgInfoDlg?.addEventListener("click", (e) => {
      if (e.target === msgInfoDlg) msgInfoDlg.close();
    });
    msgInfoDlg?.addEventListener("close", () => {
      state.activeMessageInfoId = null;
    });

    $("inspector-body").addEventListener("click", (e) => {
      if (e.target.closest("#inspector-avatar") || e.target.closest("#btn-inspector-view-photo")) {
        if (state.activeChat) openProfilePhotoLightbox(state.activeChat);
        return;
      }
      if(e.target.closest('#bot-history')){archiveUI.botHistory();return;}
      if(e.target.closest('#inbox-archive')){archiveUI.lifecycle();return;}if(e.target.closest('#inbox-delete')){archiveUI.open('erase');return;}
      if(e.target.closest('#archive-pin')){archiveUI.pin();return;}
      if(e.target.closest('#archive-rename')){archiveUI.open('rename');return;}
      if (e.target.closest("#btn-inspector-bulk-zip")) {
        if (isMobile()) toggleInspector(false);
        openBulkDownloadModal(state.activeChat?.chat_id);
        return;
      }
      const copyEl = e.target.closest("[data-copy-text]");
      if (copyEl) {
        copyToClipboard(copyEl.dataset.copyText, "Copied to clipboard");
        return;
      }
      const catEl = e.target.closest("[data-filter-chat-cat]");
      if (catEl) {
        resetMatchSearch();
        state.chatCategory = catEl.dataset.filterChatCat;
        syncCategoryChips();
        if (isMobile()) toggleInspector(false);
        loadMessages();
        return;
      }
      const jumpM = e.target.closest("[data-jump-month]");
      if (jumpM) {
        if (isMobile()) toggleInspector(false);
        loadMessages({ yearMonth: jumpM.dataset.jumpMonth });
        return;
      }
      const viewT = e.target.closest("[data-view-transcript]");
      if (viewT) {
        openTranscriptViewer(viewT.dataset.viewTranscript);
      }
    });

    // Transcript Modal
    $("btn-close-transcript").addEventListener("click", () => $("transcript-modal").classList.add("hidden"));
    $("btn-copy-transcript").addEventListener("click", () => {
      copyToClipboard($("transcript-modal-content").textContent || "", "Copied Markdown transcript");
    });

    // Lightbox Modal (Rotate, Zoom, Pan/Scroll, Pinch, Unzoomed Swipe, Prev/Next)
    $("btn-close-lightbox").addEventListener("click", closeLightbox);
    $("btn-rotate-left").addEventListener("click", (e) => { e.stopPropagation(); rotateLightbox(-90); });
    $("btn-rotate-right").addEventListener("click", (e) => { e.stopPropagation(); rotateLightbox(90); });
    $("btn-zoom-in").addEventListener("click", (e) => {
      e.stopPropagation();
      $("lightbox-img").classList.remove("dragging");
      setLightboxZoom(state.lightboxZoom < 1.5 ? 1.75 : state.lightboxZoom * 1.45);
    });
    $("btn-zoom-out").addEventListener("click", (e) => {
      e.stopPropagation();
      $("lightbox-img").classList.remove("dragging");
      setLightboxZoom(state.lightboxZoom / 1.45);
    });
    $("btn-zoom-reset").addEventListener("click", (e) => {
      e.stopPropagation();
      resetLightboxView(false);
    });
    $("btn-lightbox-prev").addEventListener("click", (e) => { e.stopPropagation(); stepLightbox(-1); });
    $("btn-lightbox-next").addEventListener("click", (e) => { e.stopPropagation(); stepLightbox(1); });

    const lbStage = $("lightbox-stage");
    const lbImg = $("lightbox-img");
    lbImg.addEventListener('error',()=>{
      if(!lbImg.getAttribute('src')||$('lightbox-modal').classList.contains('hidden'))return;
      $('lightbox-sub').textContent='Preview unavailable. Refresh the chat or retry later.';
      $('lightbox-loading')?.classList.add('hidden');
    });
    lbImg.addEventListener("load", () => {
      if (!$("lightbox-modal").classList.contains("hidden")) applyLightboxTransform();
    });

    // Unified Pointer / Touch / Pinch / Drag-to-Pan / Unzoomed Swipe controller
    const lbPointers = new Map();
    const lbCaptured = new Set();
    let lbGesture = null; // { type: 'pan' | 'swipe' | 'pinch', ... }
    let lbSuppressClickUntil = 0;

    function captureLbPointer(pid) {
      if (lbCaptured.has(pid)) return;
      try { lbStage.setPointerCapture(pid); lbCaptured.add(pid); } catch {}
    }

    function releaseLbPointer(pid) {
      if (!lbCaptured.has(pid)) return;
      lbCaptured.delete(pid);
      try { lbStage.releasePointerCapture(pid); } catch {}
    }

    function resetLbSwipePreview() {
      lbImg.style.removeProperty("translate");
    }

    resetLightboxGestures = () => {
      for (const pid of Array.from(lbCaptured)) releaseLbPointer(pid);
      lbPointers.clear();
      lbGesture = null;
      resetLbSwipePreview();
      lbImg.classList.remove("dragging");
      lbStage.classList.remove("grabbing");
    };

    lbStage.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button, a")) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      lbPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (lbPointers.size === 2) {
        resetLbSwipePreview();
        for (const pid of lbPointers.keys()) captureLbPointer(pid);
        const [p1, p2] = Array.from(lbPointers.values());
        const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
        lbGesture = {
          type: "pinch",
          startDist: dist,
          startZoom: state.lightboxZoom,
          startPanX: state.lightboxPanX,
          startPanY: state.lightboxPanY,
          midX: (p1.x + p2.x) / 2,
          midY: (p1.y + p2.y) / 2
        };
        lbImg.classList.add("dragging");
        return;
      }

      if (lbPointers.size === 1) {
        if (state.lightboxZoom > 1.01) {
          lbGesture = {
            type: "pan",
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            startPanX: state.lightboxPanX,
            startPanY: state.lightboxPanY,
            moved: false
          };
          lbStage.classList.add("grabbing");
        } else if (e.pointerType !== "mouse" && state.lightboxItems.length > 1) {
          lbGesture = {
            type: "swipe",
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            moved: false
          };
        } else {
          lbGesture = null;
        }
      }
    });

    lbStage.addEventListener("pointermove", (e) => {
      if (!lbPointers.has(e.pointerId)) return;
      lbPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (!lbGesture) return;

      if (lbGesture.type === "pinch" && lbPointers.size >= 2) {
        const [p1, p2] = Array.from(lbPointers.values());
        const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
        const midX = (p1.x + p2.x) / 2;
        const midY = (p1.y + p2.y) / 2;
        const targetZoom = Math.max(LB_MIN_ZOOM, Math.min(LB_MAX_ZOOM, lbGesture.startZoom * (dist / lbGesture.startDist)));
        const rect = lbStage.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const ratio = targetZoom / lbGesture.startZoom;
        const dx0 = lbGesture.midX - cx;
        const dy0 = lbGesture.midY - cy;
        state.lightboxZoom = targetZoom;
        state.lightboxPanX = (midX - cx) - (dx0 - lbGesture.startPanX) * ratio;
        state.lightboxPanY = (midY - cy) - (dy0 - lbGesture.startPanY) * ratio;
        applyLightboxTransform(true);
        lbSuppressClickUntil = Date.now() + 350;
        return;
      }

      if (lbGesture.type === "pan" && e.pointerId === lbGesture.pointerId) {
        const dx = e.clientX - lbGesture.startX;
        const dy = e.clientY - lbGesture.startY;
        if (!lbGesture.moved && Math.hypot(dx, dy) > 6) {
          lbGesture.moved = true;
          captureLbPointer(e.pointerId);
          lbImg.classList.add("dragging");
          lbSuppressClickUntil = Date.now() + 350;
        }
        if (lbGesture.moved) {
          state.lightboxPanX = lbGesture.startPanX + dx;
          state.lightboxPanY = lbGesture.startPanY + dy;
          applyLightboxTransform(true);
        }
        return;
      }

      if (lbGesture.type === "swipe" && e.pointerId === lbGesture.pointerId) {
        const dx = e.clientX - lbGesture.startX;
        const dy = e.clientY - lbGesture.startY;
        if (Math.abs(dy) > Math.abs(dx) + 14) {
          resetLbSwipePreview();
          lbGesture = null;
          return;
        }
        if (Math.abs(dx) > 8) {
          if (!lbGesture.moved) captureLbPointer(e.pointerId);
          lbGesture.moved = true;
          lbImg.style.translate = `${dx * 0.4}px 0`;
        }
      }
    });

    function finishLbPointer(e) {
      lbPointers.delete(e.pointerId);
      releaseLbPointer(e.pointerId);
      lbStage.classList.remove("grabbing");
      if (lbGesture?.type === "swipe" && e.pointerId === lbGesture.pointerId) {
        const dx = e.clientX - lbGesture.startX;
        const dy = e.clientY - lbGesture.startY;
        resetLbSwipePreview();
        if (!state.lightboxZoomed && Math.abs(dx) > 44 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          lbSuppressClickUntil = Date.now() + 400;
          stepLightbox(dx < 0 ? 1 : -1);
        }
        lbGesture = null;
      } else if (lbGesture?.type === "pan" && e.pointerId === lbGesture.pointerId) {
        if (lbGesture.moved) lbSuppressClickUntil = Date.now() + 300;
        lbImg.classList.remove("dragging");
        lbGesture = null;
      } else if (lbGesture?.type === "pinch" && lbPointers.size < 2) {
        lbImg.classList.remove("dragging");
        lbSuppressClickUntil = Date.now() + 350;
        lbGesture = null;
        applyLightboxTransform();
      }
    }

    lbStage.addEventListener("pointerup", finishLbPointer);
    lbStage.addEventListener("pointercancel", resetLightboxGestures);

    // Mouse wheel / trackpad scrolling when zoomed, Ctrl/Cmd+wheel to zoom
    lbStage.addEventListener("wheel", (e) => {
      if ($("lightbox-modal").classList.contains("hidden")) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.004);
        setLightboxZoom(state.lightboxZoom * factor, e.clientX, e.clientY, true);
        return;
      }
      if (state.lightboxZoom > 1.01) {
        e.preventDefault();
        const deltaX = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
        const deltaY = e.shiftKey && !e.deltaX ? 0 : e.deltaY;
        state.lightboxPanX -= deltaX;
        state.lightboxPanY -= deltaY;
        applyLightboxTransform(true);
      }
    }, { passive: false });

    lbImg.addEventListener("click", (e) => {
      e.stopPropagation();
      if (Date.now() < lbSuppressClickUntil) return;
      lbImg.classList.remove("dragging");
      if (state.lightboxZoom > 1.01) {
        resetLightboxView(false);
      } else {
        setLightboxZoom(2.2, e.clientX, e.clientY, false);
      }
    });
    lbStage.addEventListener("click", (e) => {
      if (Date.now() < lbSuppressClickUntil) return;
      if (e.target === lbStage) closeLightbox();
    });
    window.addEventListener("resize", () => {
      if (!$("lightbox-modal").classList.contains("hidden")) applyLightboxTransform(true);
    });

    // Close modals on backdrop click
    ["transcript-modal", "status-modal", "bulk-download-modal", "new-message-modal"].forEach((id) => {
      $(id).addEventListener("click", (e) => {
        if (e.target !== $(id)) return;
        if (id === "status-modal") closeStatusModal();
        else $(id).classList.add("hidden");
      });
    });

    // Keyboard shortcuts
    window.addEventListener("keydown", (e) => {
      if (state.primaryMode === "spaces" && $("status-modal").classList.contains("hidden") && $("lightbox-modal").classList.contains("hidden")) {
        spacesUI.key(e);
        return;
      }
      if (e.key === 'Escape' && (e.defaultPrevented || e.isComposing || e.repeat || document.querySelector('dialog[open]'))) return;
      if (!$("lightbox-modal").classList.contains("hidden")) {
        if (e.key === "Escape") { e.preventDefault(); closeLightbox(); }
        else if (e.key === "ArrowLeft") {
          e.preventDefault();
          if (state.lightboxZoom > 1.01 && !e.shiftKey) { state.lightboxPanX += 100; applyLightboxTransform(); }
          else stepLightbox(-1);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          if (state.lightboxZoom > 1.01 && !e.shiftKey) { state.lightboxPanX -= 100; applyLightboxTransform(); }
          else stepLightbox(1);
        } else if (e.key === "ArrowUp" && state.lightboxZoom > 1.01) {
          e.preventDefault(); state.lightboxPanY += 100; applyLightboxTransform();
        } else if (e.key === "ArrowDown" && state.lightboxZoom > 1.01) {
          e.preventDefault(); state.lightboxPanY -= 100; applyLightboxTransform();
        } else if (e.key === "r") rotateLightbox(90);
        else if (e.key === "R") rotateLightbox(-90);
        else if (e.key === "+" || e.key === "=") {
          e.preventDefault();
          lbImg.classList.remove("dragging");
          setLightboxZoom(state.lightboxZoom < 1.5 ? 1.75 : state.lightboxZoom * 1.4);
        } else if (e.key === "-") {
          e.preventDefault();
          lbImg.classList.remove("dragging");
          setLightboxZoom(state.lightboxZoom / 1.4);
        } else if (e.key === "z") {
          lbImg.classList.remove("dragging");
          if (state.lightboxZoom > 1.01) resetLightboxView(false);
          else setLightboxZoom(2.2);
        } else if (e.key === "0") {
          resetLightboxView(true);
        }
        return;
      }
      if (e.key === "Escape") {
        if (!$("transcript-modal").classList.contains("hidden")) {
          $("transcript-modal").classList.add("hidden");
          return;
        }
        if (!$("bulk-download-modal").classList.contains("hidden")) {
          $("bulk-download-modal").classList.add("hidden");
          return;
        }
        if (!$("new-message-modal").classList.contains("hidden")) {
          $("new-message-modal").classList.add("hidden");
          return;
        }
        if (!$("status-modal").classList.contains("hidden")) {
          closeStatusModal();
          return;
        }
        if (state.inspectorOpen) {
          toggleInspector(false);
          return;
        }
        const menu = chatStageEl.querySelector('details[open]');
        if (menu && !chatStageEl.classList.contains('hidden')) {
          menu.open = false; menu.querySelector('summary')?.focus(); return;
        }
        if (state.replyTarget) { clearComposerReply(); return; }
        if (!isMobile() && state.activeChat && !chatStageEl.classList.contains('hidden')) {
          if (!$('inchat-search-bar').classList.contains('hidden')) { $('btn-close-inchat-search').click(); return; }
          if (!$('forward-selection').hidden) { liveUI.clearSelection(); return; }
          e.preventDefault(); closeDesktopChat(); return;
        }
      }
      const tag = document.activeElement?.tagName;
      const inField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      if ((e.key === "/" && !inField) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k")) {
        if (document.querySelector("dialog[open],.modal-overlay:not(.hidden)")) return;
        e.preventDefault();
        if (state.primaryMode === "vault") returnToList();
        else if (isMobile()) setMobilePane("sidebar");
        gInput.focus();
        gInput.select();
      }
    });

    mobileLayout.addEventListener('change', () => {
      renderSidebarList();
      updateMainStageVisibility();
      inspectorBackdropEl.classList.toggle("hidden", !(state.inspectorOpen && isMobile()));
    });
    for(const [input,sel] of [['bulk-lookup','bulk-chat-select'],['scope-lookup','search-chat-scope'],['vault-lookup','vault-chat']]){let timer;$(input).oninput=()=>{clearTimeout(timer);timer=setTimeout(()=>optionsFor(sel,input,$(sel).value),180);};}
  }

  // --- REAL-TIME SSE STREAM ---
  let nameRevision=0, metadataTimer, metadataRequest;
  function scheduleMetadata() {
    clearTimeout(metadataTimer);
    metadataTimer=setTimeout(()=>refreshMetadata().catch(err=>{
      if(err.name!=='AbortError')showToast('Could not refresh contact names. Reopen the view to retry.');
    }),40);
  }

  function renamedContact(row) {
    recentPages.clear();
    ++nameRevision;
    sidebar.delta([{row}]);
    if (state.activeChat?.chat_id===row.chat_id) {
      if (state.inspectorOpen) renderInspector();
      loadChatDetails(row.chat_id);
    }
    for (const id of ['search-chat-scope','bulk-chat-select','vault-chat','forward-to']) {
      for (const opt of $(id).options) if(opt.value===row.chat_id) {
        opt.textContent=row.display_name+(id==='forward-to'&&row.phone_number?' · '+row.phone_number:'');
        if(id==='forward-to'&&opt.selected&&!$('forward-submit').disabled) $('forward-to').onchange();
      }
    }
    scheduleMetadata();
  }

  async function refreshMetadata() {
    metadataRequest?.abort();
    metadataRequest=new AbortController();
    const {signal}=metadataRequest, revision=nameRevision, epoch=eraseVersion;
    const requested=new Set([...state.messages,...(state.searchResults||[]),...state.vaultItems]
      .map(m=>m._rowid).filter(Number.isSafeInteger));
    const ids=[...requested];
    const rows=new Map();
    for(let i=0;i<ids.length;i+=400) {
      const res=await fetch('/api/visible-metadata',{method:'POST',signal,
        headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:ids.slice(i,i+400)})});
      if(!res.ok)throw Error();
      for(const m of await res.json())rows.set(m._rowid,m);
      if(signal.aborted||revision!==nameRevision||epoch!==eraseVersion)return;
    }
    function update(m) {
      const fresh=rows.get(m._rowid);
      if(!fresh || fresh.chat_id!==m.chat_id || fresh.msg_id!==m.msg_id) return false;
      const changed=fresh.file_name!==m.file_name || fresh.media_rel_path!==m.media_rel_path;
      Object.assign(m,fresh);
      return changed;
    }
    let attachmentChanged=false;
    for(const m of state.messages) {
      const old=m.sender_name;
      attachmentChanged=update(m)||attachmentChanged;
      if(m.from_me||old===m.sender_name)continue;
      const el=$('msg-'+m.msg_id);
      if(el) {
        el.dataset.dblSender=m.sender_name;
        const sender=el.querySelector('.msg-sender'),reply=el.querySelector('[data-reply-sender]');
        if(sender)sender.innerHTML=highlightMatches(m.sender_name,m.msg_id===state.highlightedMsgId?state.inChatQuery:'');
        if(reply)reply.dataset.replySender=m.sender_name;
      }
      if(state.replyTarget?.msg_id===m.msg_id) {
        state.replyTarget.sender_name=m.sender_name;
        $('composer-reply-sender').textContent=`Replying to ${m.sender_name}`;
      }
      refreshOpenMessageInfo(m);
    }
    if(attachmentChanged) {
      const top=messagesViewportEl.scrollTop;
      renderMessages();
      messagesViewportEl.scrollTop=top;
    }
    // A reconnect can miss a delete event. Reuse the metadata response to
    // drop stale rows, including a rowid since reused for a different message.
    const retained=m=>{
      if(!requested.has(m._rowid))return true;
      const r=rows.get(m._rowid);
      return r&&r.chat_id===m.chat_id&&r.msg_id===m.msg_id;
    };
    if(state.searchResults&&!state.searchLoading) {
      state.searchResults=state.searchResults.filter(retained);
      state.searchResults.forEach(update);
      renderGlobalSearchResults();
      if(isMobile()&&isSearchActive()) renderMobileInlineSearch();
    }
    state.vaultItems=state.vaultItems.filter(retained);
    state.vaultItems.forEach(update);
    if(state.primaryMode==='vault'&&!$('vault-status').textContent)renderVault();
  }
  function changeLabel(m){return m.revoked_at?`<div class="change-label revoked">${escapeHtml(m.revoke_label||'Deleted for everyone')} · archived copy</div>`:m.edited_at?'<div class="change-label">Edited</div>':'';}
  function adoptChat(old,id){
    recentPages.clear();
    if(!id||old===id)return;
    alerts.dismiss(old);
    sidebar.forget(old);
    if(state.activeChat?.chat_id===old){$('chat-calendar').close();resetMatchSearch();state.activeChat={...state.activeChat,chat_id:id};for(const m of state.messages)if(m.chat_id===old)m.chat_id=id;
      messagesListEl.dataset.chat=id;archiveUI.merge(old,id);liveUI.remap(old,id);renderActiveChatHeader();loadChatDetails(id);loadMessages({isLiveRefresh:true});}
  }
  let deltaChat='', deltaIds=new Set(),fullDelta=false,deltaBusy=false,deltaTimer=null,eraseVersion=0,openRequest=0;
  function scheduleDeltas(){if(deltaTimer||deltaBusy||timelineRequests||(!deltaIds.size&&!fullDelta))return;deltaTimer=setTimeout(drainDeltas,0);}
  async function drainDeltas(){deltaTimer=null;if(timelineRequests||deltaBusy)return;const id=deltaChat,ids=[...deltaIds],full=fullDelta;deltaIds.clear();fullDelta=false;if(!id||state.activeChat?.chat_id!==id)return;
    if(full || ids.length>40){if(!state.viewingHistoricalSlice)await loadMessages({isLiveRefresh:true});return;}
    deltaBusy=true;const version=timelineVersion,namesAtStart=nameRevision;
    try{const r=await fetch('/api/message-delta',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:id,ids,previews:true})});if(!r.ok)throw Error();const updates=await r.json();if(state.activeChat?.chat_id!==id)return;if(version!==timelineVersion){for(const m of ids)deltaIds.add(m);return;}
      const bottom=messagesViewportEl.scrollHeight-messagesViewportEl.scrollTop-messagesViewportEl.clientHeight<100,map=new Map(state.messages.map(m=>[m.msg_id,m]));let changed=false;
      for(const m of updates){liveUI.reconcileRow(m);const category=state.chatCategory,match=category==='All'||category==='Pinned'&&m.message_pinned||category===m.media_category||category==='AudioAll'&&['Voice Notes','Audio'].includes(m.media_category);const monthMatch=!state.selectedMonth||m.year_month===state.selectedMonth;
        if(!match||!monthMatch){changed=map.delete(m.msg_id)||changed;continue;}if(!map.has(m.msg_id)&&(state.hasNewer||state.viewingHistoricalSlice||state.hasOlder&&m.timestamp<state.messages[0]?.timestamp)){continue;}map.set(m.msg_id,m);changed=true;}
      if(changed){state.messages=[...map.values()].sort((a,b)=>a.timestamp-b.timestamp||a._rowid-b._rowid);if(bottom&&!state.hasNewer&&state.messages.length>500){state.messages=state.messages.slice(-250);state.hasOlder=true;}renderMessages();if(bottom&&!state.hasNewer)messagesViewportEl.scrollTop=messagesViewportEl.scrollHeight;}
    }catch{if(state.activeChat?.chat_id===id&&!state.viewingHistoricalSlice)await loadMessages({isLiveRefresh:true});}finally{if(namesAtStart!==nameRevision)scheduleMetadata();deltaBusy=false;scheduleDeltas();}}
  // SSE and the HTTP acknowledgement can arrive in either order. A late
  // duplicate must never close a newly started conversation or erase a draft.
  const deletionEvents=new Set();
  function deleted({chat_id:id,incarnation,token,stats},response=false){
    const key=token+':'+id;
    if(token&&deletionEvents.has(key))return;
    if(token){
      deletionEvents.add(key);
      if(deletionEvents.size>64)deletionEvents.delete(deletionEvents.values().next().value);
    }
    const current=state.activeChat?.chat_id===id?state.activeChat:state.chats.find(c=>c.chat_id===id);
    if(incarnation&&current&&current.incarnation!==incarnation)return;
    forgetChat(id);
    if(response)loadStatus().then(renderListTotals);
    else if(stats){statsRevision++;state.status.stats=stats;renderListTotals();}
  }
  function forgetChat(id){recentPages.delete(id);clearOriginals(id);eraseVersion++;for(const k of Object.keys(optionSeq))optionSeq[k]++;sidebar.forget(id);liveUI.forget(id);archiveUI.forget(id);if(id===deltaChat){deltaIds.clear();fullDelta=false;}
    if (state.activeChat?.chat_id===id) {
      detailController?.abort();detailRequest++;transcriptVersion++;stopPageCheck();
      state.inspectingResult=false;state.latestTimeline='';
      $('chat-calendar').close(); resetMatchSearch();releaseTimeline();
    }
    alerts.dismiss(id);
    if(closedComposer?.chat_id===id){closedComposer=null;$('composer-input').value='';clearStagedFiles();}
    if(state.activeChat?.chat_id===id){timelineVersion++;state.activeChat=null;state.activeChatDetails=null;state.messages=[];state.selectedMonth='';renderMonthFilterBanner();$('message-info-dialog')?.close();messagesListEl.replaceChildren();$('inspector-body').replaceChildren();toggleInspector(false);clearComposerReply();clearStagedFiles();$('composer-input').value='';$('active-chat-avatar').replaceChildren();$('active-chat-avatar').classList.remove('has-photo');$('active-chat-avatar').removeAttribute('data-photo');$('active-chat-name').textContent='';$('active-chat-meta').textContent='';$('month-jump-select').replaceChildren();$('transcript-modal').classList.add('hidden');$('transcript-modal-content').textContent='';setMobilePane('sidebar');}
    state.lightboxItems=[];closeLightbox();if(state.searchChatId===id)resetAllSearchInputs(false);if(state.searchResults){state.searchResults=state.searchResults.filter(m=>m.chat_id!==id);renderGlobalSearchResults();if(isMobile()&&isSearchActive())renderMobileInlineSearch();}
    state.vaultItems=state.vaultItems.filter(m=>m.chat_id!==id);if(state.primaryMode==='vault')renderVault();for(const sel of ['bulk-chat-select','search-chat-scope','vault-chat','forward-to'])for(const o of Array.from($(sel).options))if(o.value===id)o.remove();$('bulk-download-modal').classList.add('hidden');updateMainStageVisibility();liveUI.refresh();}
  async function resync(){const old=state.activeChat;await loadChats();await loadStatus();if(old){const id=old.chat_id,c=await byId(id);if(state.activeChat?.chat_id!==id)return;if(!c||c.incarnation!==old.incarnation){forgetChat(id);if(c)sidebar.delta([{row:c}]);return;}state.activeChat=c;renderActiveChatHeader();if(!state.viewingHistoricalSlice)await loadMessages({isLiveRefresh:true});}}
  function connectSSE() {
    const es = new EventSource("/api/events");
    // Subscribe BEFORE the snapshot, so a message landing during initial load is
    // either in the snapshot or in its overlay. Still permit browsing if SSE is offline.
    const fallback=setTimeout(()=>{loadStatus();loadChats();},1500);
    es.onopen=()=>{spacesUI.changed();resetPages();sidebar.invalidate();connectedFeed=true;clearTimeout(fallback);resync().catch(()=>{});refreshMatches();if(state.viewingHistoricalSlice||state.searchResults||state.vaultItems.length)scheduleMetadata();};
    es.onerror=()=>{connectedFeed=false;renderSystemStatus();resetPages();liveUI.disconnect();};
    es.onmessage = (e) => {
      try {
        const payload = JSON.parse(e.data);
        if(payload.type==='spaces_changed'){spacesUI.changed();return;}
        if(payload.type==='inbox_delta')spacesUI.sourcesChanged(payload.items.map(d=>d.row.chat_id));
        if(['archive_renamed','chat_merged','chat_deleted'].includes(payload.type))spacesUI.changed();
        if(payload.type==='inbox_receipt'){
          recentPages.delete(payload.chat_id);
          sidebar.receipt(payload);
          return;
        }
        if(payload.type==='message_pin'){applyMessagePin(payload);return;}
        if(payload.type==='inbox_delta')for(const d of payload.items){
          recentPages.delete(d.row.chat_id);
          if (matchRun?.chat_id===d.row.chat_id && (d.ids.length || d.reload)) refreshMatches();
        }
        if(payload.type==='wa_receipt')recentPages.delete(payload.chat_id);
        if(payload.type==='archive_renamed'&&payload.row){renamedContact(payload.row);return;}
        if(payload.type==='inbox_delta')alerts.delta(payload.items);
        if(payload.type==='inbox_delta'&&state.primaryMode==='chats'&&isSearchActive()&&!state.inspectingResult&&payload.items.some(item=>item.edited))triggerGlobalSearch();
        if(liveUI.receive(payload))return;
        if (payload.type === "status" && payload.status) {
          connRevision++;
          const wasOpen = state.status.state === "open";
          state.status = { ...state.status, ...payload.status };
          renderConnectionUI();
          liveUI.refresh(true);
          if (!wasOpen && state.status.state === "open") archiveUI.retry();
        } else if (payload.type === "chat_merged") {
          adoptChat(payload.old_chat_id,payload.new_chat_id);
        } else if(payload.type==='chat_deleted'){deleted(payload);}
        else if(payload.type==='cleanup_status'){state.status.cleanupPending=payload.pending;if(!$('status-modal').classList.contains('hidden'))openStatusModal();}
        else if(payload.type==='inbox_delta'){
          sidebar.delta(payload.items);statsRevision++;state.status.stats=payload.stats;renderListTotals();
          for(const d of payload.items){if(d.row.chat_id!==state.activeChat?.chat_id)continue;if(d.row.unread_count)liveUI.scheduleReads();if(deltaChat!==d.row.chat_id){deltaIds.clear();fullDelta=false;}deltaChat=d.row.chat_id;for(const mid of d.ids)deltaIds.add(mid);fullDelta||=d.reload||deltaIds.size>40;if(fullDelta)deltaIds.clear();if(d.details&&state.inspectorOpen)loadChatDetails(deltaChat);}
          scheduleDeltas();
        }
      } catch {}
    };
  }

  // --- BOOTSTRAP ---
  applyTheme(state.theme);
  installChatCalendar();
  bindEvents();
  setSection("chats");
  updateMainStageVisibility();
  if (history.state?.waSpace) navigate("spaces");
  alerts.boot();
  connectSSE();
})();
