/**
 * FB Feed Cleanup — popup controller
 * Talks to the content script in the active facebook.com tab.
 */

const els = {
  unfollowSub:   document.getElementById('unfollowSub'),
  pagesSub:      document.getElementById('pagesSub'),
  requestsSub:   document.getElementById('requestsSub'),
  groupsSub:     document.getElementById('groupsSub'),
  groupTypeSub:  document.getElementById('groupTypeSub'),
  groupAddedBySub: document.getElementById('groupAddedBySub'),
  groupAddedBy:  document.getElementById('groupAddedBy'),
  target:        document.getElementById('target'),
  delayMin:      document.getElementById('delayMin'),
  delayMax:      document.getElementById('delayMax'),
  startBtn:      document.getElementById('startBtn'),
  pauseBtn:      document.getElementById('pauseBtn'),
  stopBtn:       document.getElementById('stopBtn'),
  progressCount: document.getElementById('progressCount'),
  progressFill:  document.getElementById('progressFill'),
  status:        document.getElementById('status'),
  log:           document.getElementById('log'),
  clearLog:      document.getElementById('clearLog'),
  warning:       document.getElementById('warning'),
  modeHint:      document.getElementById('modeHint')
};

const iEls = {
  panel:       document.getElementById('inactivePanel'),
  scanBtn:     document.getElementById('scanBtn'),
  stopScanBtn: document.getElementById('stopScanBtn'),
  unfriendBtn: document.getElementById('unfriendInactiveBtn'),
  clearBtn:    document.getElementById('clearScanBtn'),
  scanCount:   document.getElementById('inactiveScanCount'),
  status:      document.getElementById('inactiveStatus'),
  fill:        document.getElementById('inactiveFill'),
  foundRow:    document.getElementById('inactiveFoundRow'),
  foundCount:  document.getElementById('inactiveFoundCount'),
  yearsSelect: document.getElementById('inactiveYears')
};

// Flat state used to drive the inactive panel UI
let inactiveSt = { phase: 'idle', total: 0, scanned: 0, inactiveCount: 0, unfriendCurrent: 0 };

function updateInactiveUI() {
  const { phase, total, scanned, inactiveCount, unfriendCurrent } = inactiveSt;
  const isRunning = phase === 'collecting' || phase === 'scanning' || phase === 'unfriending';
  const isDone    = phase === 'done';

  iEls.scanBtn.disabled     = isRunning;
  iEls.stopScanBtn.disabled = !isRunning;
  iEls.unfriendBtn.disabled = !(isDone && inactiveCount > 0);
  iEls.unfriendBtn.textContent = `Unfriend Inactive (${inactiveCount})`;

  if (phase === 'collecting') {
    iEls.scanCount.textContent = `Collecting friends to scan… ${total} found`;
    iEls.status.textContent    = 'collecting';
    iEls.status.className      = 'status running';
    iEls.fill.style.width      = '0%';
  } else if (phase === 'scanning') {
    iEls.scanCount.textContent = `${scanned} / ${total} scanned`;
    iEls.status.textContent    = 'scanning';
    iEls.status.className      = 'status running';
    iEls.fill.style.width      = (total > 0 ? Math.min(100, (scanned / total) * 100) : 0) + '%';
  } else if (phase === 'unfriending') {
    iEls.scanCount.textContent = `Unfriending: ${unfriendCurrent} / ${inactiveCount}`;
    iEls.status.textContent    = 'unfriending';
    iEls.status.className      = 'status running';
    iEls.fill.style.width      = (inactiveCount > 0 ? Math.min(100, (unfriendCurrent / inactiveCount) * 100) : 0) + '%';
  } else if (isDone) {
    iEls.scanCount.textContent = `${scanned} / ${total} scanned`;
    iEls.status.textContent    = 'done';
    iEls.status.className      = 'status';
    iEls.fill.style.width      = '100%';
  } else {
    iEls.scanCount.textContent = '0 / 0 scanned';
    iEls.status.textContent    = 'idle';
    iEls.status.className      = 'status';
    iEls.fill.style.width      = '0%';
  }

  iEls.foundCount.textContent = inactiveCount;
  iEls.foundRow.style.display = inactiveCount > 0 ? '' : 'none';
}

const MODE_META = {
  'unfollow':         { path: '/me/following' },
  'unfollow-friend':  { path: '/me/friends_all' },
  'unfriend':         { path: '/me/friends_all' },
  'unlike-page':      { path: '/me/likes' },
  'unfollow-page':    { path: '/me/following' },
  'cancel-sent':      { path: '/friends/requests/?from_request_type=sent_requests' },
  'decline-incoming': { path: '/friends/requests/' },
  'leave-group':         { path: '/groups/categories/?category=GYSJ' },
  'cancel-group-invite': { text: 'Open your group <b>Members</b> page, then use this mode to cancel invited friends. If Facebook shows <b>See all invited</b>, the tool will open it first.' },
  'remove-group-added-by': { text: 'Open your group <b>Members</b> page, enter the admin name exactly as it appears after <b>Added by</b>, then start with a small max count.' },
  'unban-member': { text: 'Open your group <b>Members</b> page and scroll to the <b>Banned</b> section, then start with a small max count.' },
  'delete-shared-post':  { text: 'Go to your profile → <b>Activity Log</b> → Posts → <b>Your posts, photos and videos</b>.<br>Only "shared a post/link/video" entries will be deleted — original posts are skipped.' }
};

// ---------------------------------------------------------------------------
// Tab + sub-mode helpers
// ---------------------------------------------------------------------------
function getActiveTab() {
  const t = document.querySelector('.tab.active');
  return t ? t.dataset.tab : 'unfollow';
}

function getActiveMode() {
  const tab = getActiveTab();
  if (tab === 'unfollow') {
    const r = document.querySelector('input[name="unfollowType"]:checked');
    return r ? r.value : 'unfollow-friend';
  }
  if (tab === 'pages') {
    const r = document.querySelector('input[name="pagesType"]:checked');
    return r ? r.value : 'unlike-page';
  }
  if (tab === 'requests') {
    const r = document.querySelector('input[name="requestsType"]:checked');
    return r ? r.value : 'cancel-sent';
  }
  if (tab === 'groups') {
    const r = document.querySelector('input[name="groupsType"]:checked');
    return r ? r.value : 'leave-group';
  }
  if (tab === 'posts')  return 'delete-shared-post';
  return 'unfriend';
}

function getGroupTypeFilter() {
  const r = document.querySelector('input[name="groupType"]:checked');
  return r ? r.value : 'all';
}

function getGroupAddedByFilter() {
  return (els.groupAddedBy.value || '').trim();
}

function updateModeHint() {
  const meta = MODE_META[getActiveMode()];
  if (!meta) { els.modeHint.innerHTML = ''; return; }
  if (meta.text) {
    els.modeHint.innerHTML = meta.text;
    return;
  }
  const url = 'https://www.facebook.com' + meta.path;
  els.modeHint.innerHTML =
    `Navigate to: <a href="${url}" target="_blank">${meta.path}</a>`;
}

function updateGroupTypeVisibility() {
  const isGroupsTab = getActiveTab() === 'groups';
  const mode = getActiveMode();
  const showGroupTypes = isGroupsTab && mode === 'leave-group';
  const showAddedBy = isGroupsTab && mode === 'remove-group-added-by';
  els.groupTypeSub.style.display = showGroupTypes ? '' : 'none';
  els.groupAddedBySub.style.display = showAddedBy ? '' : 'none';
}

function showSubMode(tab) {
  els.unfollowSub.style.display = tab === 'unfollow'  ? '' : 'none';
  els.pagesSub.style.display    = tab === 'pages'     ? '' : 'none';
  els.requestsSub.style.display = tab === 'requests'  ? '' : 'none';
  els.groupsSub.style.display   = tab === 'groups'    ? '' : 'none';
  updateGroupTypeVisibility();

  const isInactive = tab === 'inactive';
  document.getElementById('mainSection').style.display  = isInactive ? 'none' : '';
  document.getElementById('mainControls').style.display = isInactive ? 'none' : '';
  document.getElementById('mainProgress').style.display = isInactive ? 'none' : '';
  iEls.panel.style.display                              = isInactive ? '' : 'none';
}

// Tab click
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    showSubMode(tab.dataset.tab);
    updateModeHint();
    saveSettings();
  });
});

// Radio change
['unfollowType', 'pagesType', 'requestsType', 'groupsType', 'groupType'].forEach((name) => {
  document.querySelectorAll(`input[name="${name}"]`).forEach((r) => {
    r.addEventListener('change', () => { updateGroupTypeVisibility(); updateModeHint(); saveSettings(); });
  });
});

// ---------------------------------------------------------------------------
// Inactive panel event handlers
// ---------------------------------------------------------------------------
iEls.scanBtn.addEventListener('click', async () => {
  const tab = await getActiveTabInfo();
  if (!tab || !tab.url || !tab.url.includes('facebook.com')) {
    appendLog({ ts: Date.now(), level: 'error', msg: 'Open a Facebook tab first.' });
    return;
  }
  if (!tab.url.includes('friends')) {
    appendLog({ ts: Date.now(), level: 'error', msg: 'Navigate to facebook.com/me/friends_all first, then click Scan.' });
    return;
  }
  const years = Math.max(1, Math.floor(parseInt(iEls.yearsSelect.value, 10) || 2));
  const resp = await sendToContent({ type: 'startInactiveScan', years });
  if (resp && resp.ok) {
    inactiveSt = { phase: 'collecting', total: 0, scanned: 0, inactiveCount: 0, unfriendCurrent: 0 };
    updateInactiveUI();
  } else {
    appendLog({ ts: Date.now(), level: 'error', msg: 'Failed to start scan. Reload the Facebook tab and try again.' });
  }
});

iEls.stopScanBtn.addEventListener('click', async () => {
  // Write to storage directly — the content script may be mid-navigation and unreachable via messaging.
  try { await chrome.storage.local.set({ 'fbCleanup.inactiveState': { phase: 'idle' } }); } catch (_) {}
  await sendToContent({ type: 'stopInactiveScan' });
  inactiveSt = { phase: 'idle', total: 0, scanned: 0, inactiveCount: 0, unfriendCurrent: 0 };
  updateInactiveUI();
});

iEls.unfriendBtn.addEventListener('click', async () => {
  const resp = await sendToContent({ type: 'startInactiveUnfriend' });
  if (resp && resp.ok) {
    inactiveSt = { ...inactiveSt, phase: 'unfriending', unfriendCurrent: 0 };
    updateInactiveUI();
  } else {
    appendLog({ ts: Date.now(), level: 'error', msg: 'No inactive friends found. Run a scan first.' });
  }
});

iEls.clearBtn.addEventListener('click', async () => {
  try { await chrome.storage.local.set({ 'fbCleanup.inactiveState': { phase: 'idle' } }); } catch (_) {}
  await sendToContent({ type: 'stopInactiveScan' });
  inactiveSt = { phase: 'idle', total: 0, scanned: 0, inactiveCount: 0, unfriendCurrent: 0 };
  updateInactiveUI();
});

const SETTINGS_KEY = 'fbCleanup.settings';
let currentTabId = null;

// ---------------------------------------------------------------------------
// Settings persistence
// ---------------------------------------------------------------------------
async function loadSettings() {
  try {
    const data = await chrome.storage.local.get(SETTINGS_KEY);
    const s = data[SETTINGS_KEY];
    if (!s) return;

    // Restore active tab
    if (s.activeTab) {
      document.querySelectorAll('.tab').forEach((t) => {
        t.classList.toggle('active', t.dataset.tab === s.activeTab);
      });
      showSubMode(s.activeTab);
    }

    // Restore sub-mode selections
    if (s.unfollowType) {
      const r = document.querySelector(`input[name="unfollowType"][value="${s.unfollowType}"]`);
      if (r) r.checked = true;
    }
    if (s.pagesType) {
      const r = document.querySelector(`input[name="pagesType"][value="${s.pagesType}"]`);
      if (r) r.checked = true;
    }
    if (s.requestsType) {
      const r = document.querySelector(`input[name="requestsType"][value="${s.requestsType}"]`);
      if (r) r.checked = true;
    }
    if (s.groupsType) {
      const r = document.querySelector(`input[name="groupsType"][value="${s.groupsType}"]`);
      if (r) r.checked = true;
    }
    if (s.groupType) {
      const r = document.querySelector(`input[name="groupType"][value="${s.groupType}"]`);
      if (r) r.checked = true;
    }
    if (s.groupAddedBy) els.groupAddedBy.value = s.groupAddedBy;
    updateGroupTypeVisibility();

    if (s.target)   els.target.value   = s.target;
    if (s.delayMin) els.delayMin.value = s.delayMin;
    if (s.delayMax) els.delayMax.value = s.delayMax;
  } catch (_) {}
}

async function saveSettings() {
  try {
    const unfollowRadio  = document.querySelector('input[name="unfollowType"]:checked');
    const pagesRadio     = document.querySelector('input[name="pagesType"]:checked');
    const requestsRadio  = document.querySelector('input[name="requestsType"]:checked');
    const groupsRadio    = document.querySelector('input[name="groupsType"]:checked');
    const groupTypeRadio = document.querySelector('input[name="groupType"]:checked');
    await chrome.storage.local.set({
      [SETTINGS_KEY]: {
        activeTab:    getActiveTab(),
        unfollowType: unfollowRadio  ? unfollowRadio.value  : 'unfollow-friend',
        pagesType:    pagesRadio     ? pagesRadio.value     : 'unlike-page',
        requestsType: requestsRadio  ? requestsRadio.value  : 'cancel-sent',
        groupsType:   groupsRadio    ? groupsRadio.value    : 'leave-group',
        groupType:    groupTypeRadio ? groupTypeRadio.value : 'all',
        groupAddedBy:  getGroupAddedByFilter(),
        target:       parseInt(els.target.value, 10),
        delayMin:     parseInt(els.delayMin.value, 10),
        delayMax:     parseInt(els.delayMax.value, 10)
      }
    });
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------
async function getActiveTabInfo() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function sendToContent(msg) {
  return new Promise((resolve) => {
    if (!currentTabId) return resolve(null);
    try {
      chrome.tabs.sendMessage(currentTabId, msg, (response) => {
        if (chrome.runtime.lastError) {
          void chrome.runtime.lastError;
          resolve(null);
        } else {
          resolve(response);
        }
      });
    } catch (e) {
      console.warn('sendToContent threw:', e);
      resolve(null);
    }
  });
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------
function setRunningUI(running, paused = false) {
  els.startBtn.disabled = running;
  els.pauseBtn.disabled = !running;
  els.stopBtn.disabled  = !running;
  els.pauseBtn.textContent = paused ? 'Resume' : 'Pause';
  els.status.textContent = running ? (paused ? 'paused' : 'running') : 'idle';
  els.status.className   = 'status ' + (running ? (paused ? 'paused' : 'running') : '');
  // Disable tabs while running so mode can't be changed mid-run
  document.querySelectorAll('.tab').forEach((t) => { t.disabled = running; });
}

function updateProgress(processed, target) {
  els.progressCount.textContent = `${processed} / ${target}`;
  const pct = target > 0 ? Math.min(100, (processed / target) * 100) : 0;
  els.progressFill.style.width = pct + '%';
}

function appendLog(entry) {
  const ts = new Date(entry.ts).toLocaleTimeString();
  const line = document.createElement('div');
  line.className = entry.level || 'info';
  line.textContent = `[${ts}] ${entry.msg}`;
  els.log.appendChild(line);
  els.log.scrollTop = els.log.scrollHeight;
}

async function refreshLog() {
  const resp = await sendToContent({ type: 'getLog' });
  if (resp && resp.log) {
    els.log.innerHTML = '';
    resp.log.forEach(appendLog);
  }
}

async function refreshStatus() {
  const resp = await sendToContent({ type: 'status' });
  if (resp) {
    setRunningUI(resp.running, resp.paused);
    updateProgress(resp.processed, resp.target);
  }
}

// ---------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------
els.startBtn.addEventListener('click', async () => {
  let delayMin = parseInt(els.delayMin.value, 10);
  let delayMax = parseInt(els.delayMax.value, 10);
  if (delayMax < delayMin) delayMax = delayMin;
  if (delayMin < 500)      delayMin = 500;

  const opts = {
    mode:            getActiveMode(),
    target:          Math.max(1, Math.min(10000, parseInt(els.target.value, 10) || 50)),
    delayMin:        delayMin,
    delayMax:        delayMax,
    groupTypeFilter: getGroupTypeFilter(),
    groupAddedByFilter: getGroupAddedByFilter()
  };

  if (opts.mode === 'remove-group-added-by' && !opts.groupAddedByFilter) {
    appendLog({
      ts: Date.now(),
      level: 'error',
      msg: 'Enter the admin name from "Added by ..." before starting.'
    });
    return;
  }

  await saveSettings();
  const resp = await sendToContent({ type: 'start', opts });
  if (resp && resp.ok) {
    setRunningUI(true);
    updateProgress(0, opts.target);
  } else {
    appendLog({
      ts: Date.now(),
      level: 'error',
      msg: 'Failed to start. Reload the Facebook tab and try again.'
    });
  }
});

els.pauseBtn.addEventListener('click', async () => {
  const isPause = els.pauseBtn.textContent === 'Pause';
  await sendToContent({ type: isPause ? 'pause' : 'resume' });
  setRunningUI(true, isPause);
});

els.stopBtn.addEventListener('click', async () => {
  // Clear nav state directly in storage so the loop stops even if the
  // content script is mid-navigation and unreachable via messaging.
  try { await chrome.storage.local.set({ 'fbCleanup.unfollowNav': { phase: 'idle' } }); } catch (_) {}
  await sendToContent({ type: 'stop' });
  setRunningUI(false);
});

els.clearLog.addEventListener('click', async () => {
  els.log.innerHTML = '';
  await sendToContent({ type: 'clearLog' });
});

['change', 'input'].forEach((ev) => {
  [els.target, els.delayMin, els.delayMax, els.groupAddedBy].forEach((el) => {
    el.addEventListener(ev, saveSettings);
  });
});

// Live updates from the content script
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'progress') {
    updateProgress(msg.processed, msg.target);
  } else if (msg.type === 'log') {
    appendLog(msg.entry);
  } else if (msg.type === 'finished') {
    setRunningUI(false);
  } else if (msg.type === 'inactiveCollect') {
    inactiveSt = { phase: 'collecting', total: msg.count, scanned: 0, inactiveCount: 0, unfriendCurrent: 0 };
    updateInactiveUI();
  } else if (msg.type === 'inactiveScanProgress') {
    inactiveSt = { phase: 'scanning', total: msg.total, scanned: msg.current, inactiveCount: msg.inactiveCount, unfriendCurrent: 0 };
    updateInactiveUI();
  } else if (msg.type === 'inactiveScanComplete') {
    inactiveSt = { phase: 'done', total: msg.total, scanned: msg.total, inactiveCount: msg.inactiveFriends.length, unfriendCurrent: 0 };
    updateInactiveUI();
  } else if (msg.type === 'inactiveUnfriendProgress') {
    inactiveSt = { ...inactiveSt, phase: 'unfriending', unfriendCurrent: msg.current, inactiveCount: msg.total };
    updateInactiveUI();
  } else if (msg.type === 'inactiveUnfriendComplete') {
    inactiveSt = { ...inactiveSt, phase: 'idle', inactiveCount: 0 };
    updateInactiveUI();
  } else if (msg.type === 'inactiveDone') {
    inactiveSt = { ...inactiveSt, phase: 'idle' };
    updateInactiveUI();
    if (msg.reason === 'wrong-page') {
      appendLog({ ts: Date.now(), level: 'error', msg: 'Scan stopped: not on friends page. Go to facebook.com/me/friends_all.' });
    } else if (msg.reason === 'no-friends') {
      appendLog({ ts: Date.now(), level: 'warn', msg: 'Scan finished: no friends found on the page. Try scrolling the friends list manually first.' });
    }
  }
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
(async () => {
  await loadSettings();
  updateModeHint();

  const tab = await getActiveTabInfo();
  if (!tab || !tab.url || !/^https:\/\/([a-z0-9-]+\.)?facebook\.com\//.test(tab.url)) {
    els.warning.textContent = 'Open a Facebook page first.';
    els.warning.classList.add('visible');
    els.startBtn.disabled = true;
    return;
  }
  currentTabId = tab.id;

  let ping = await sendToContent({ type: 'ping' });
  if (!ping || !ping.ok) {
    // Tab was open before the extension loaded — inject the script now.
    try {
      await chrome.scripting.executeScript({ target: { tabId: currentTabId }, files: ['content.js'] });
      await new Promise((r) => setTimeout(r, 300));
      ping = await sendToContent({ type: 'ping' });
    } catch (_) {}
  }
  if (!ping || !ping.ok) {
    els.warning.textContent = 'Content script not loaded. Reload the Facebook tab.';
    els.warning.classList.add('visible');
    els.startBtn.disabled = true;
    return;
  }

  await refreshStatus();
  await refreshLog();

  // If the unfollow-page nav is mid-run (page-to-page navigation mode), the
  // content script may report running=false during the inter-page gap, so check
  // chrome.storage directly and mark the UI as running when nav is active.
  try {
    const navData = await chrome.storage.local.get('fbCleanup.unfollowNav');
    const navPhase = navData['fbCleanup.unfollowNav']?.phase;
    if (navPhase && navPhase !== 'idle') setRunningUI(true);
  } catch (_) {}

  // Restore inactive scan state if a scan was in progress
  const iState = await sendToContent({ type: 'getInactiveState' });
  if (iState) {
    const p = iState.phase || 'idle';
    inactiveSt = {
      phase:          p,
      total:          (iState.friendUrls || []).length,
      scanned:        iState.currentScanIndex || 0,
      inactiveCount:  (iState.inactiveFriends || []).length,
      unfriendCurrent: iState.currentUnfriendIndex || 0
    };
    updateInactiveUI();
  }
})();
