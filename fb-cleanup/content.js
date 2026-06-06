/**
 * FB Feed Cleanup — content script
 *
 * Runs in the user's authenticated facebook.com tab. Listens for commands
 * from the popup, walks the page's More-options menus, and clicks Unfollow
 * or Unfriend. Aborts on CAPTCHA / checkpoint detection. Local state only —
 * nothing leaves the browser.
 */

(function () {
  'use strict';

  if (window.__fbCleanupLoaded) return;
  window.__fbCleanupLoaded = true;

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const state = {
    running: false,
    paused: false,
    mode: null,          // 'unfollow' | 'unfollow-page' | 'unfriend' | 'unlike-page' | 'cancel-sent' | 'decline-incoming' | 'leave-group' | 'cancel-group-invite' | 'delete-shared-post'
    processed: 0,
    skipped: 0,
    target: 50,
    log: [],
    groupTypeFilter: 'all',  // 'all' | 'public' | 'private'
    groupAddedByFilter: '',
    groupInviteListOpened: false
  };

  // ---------------------------------------------------------------------------
  // Selector strategies — multiple fallbacks per element class. FB rotates
  // obfuscated class names frequently, so we lean on role + aria-label + text.
  // ---------------------------------------------------------------------------
  const SELECTORS = {
    moreOptionsButton: [
      // Specific aria-label matches (most precise, preferred)
      '[aria-label*="More options" i]',
      '[aria-label*="Actions for" i]',
      '[aria-label="See options"]',
      '[aria-label="Options"]',
      '[aria-label*="options" i]',
      '[aria-label*="Actions" i]',
      // Broad popup-menu trigger — catches three-dot "⋯" icon buttons that have
      // no aria-label. Works for both <div role="button"> and <button> elements.
      '[role="button"][aria-haspopup="menu"]',
      'button[aria-haspopup="menu"]',
    ],
    menuItem: [
      'div[role="menuitem"]',
      '[role="menuitem"]'
    ],
    checkpointIndicators: [
      'form[action*="checkpoint"]',
      'input[name="captcha_response"]',
      '[aria-label*="security check" i]'
    ]
  };

  // Menu-item / button text candidates. Add localizations here if needed.
  const TEXT = {
    unfollow:           ['unfollow'],
    'unfollow-friend':  ['unfollow'],
    unfriend:           ['unfriend', 'remove friend'],
    'unlike-page':         ['unlike'],
    // After "View sent requests" is clicked, each card exposes a "Cancel request" button.
    'cancel-sent':         ['cancel request', 'cancel'],
    'cancel-sent-confirm': ['cancel request', 'cancel friend request'],
    'decline-incoming': ['delete request', 'decline', 'not now'],
    confirm:          ['confirm', 'remove', 'ok', 'yes'],
    'confirm-decline': ['delete', 'delete request', 'confirm'],
    'leave-group':              ['leave group'],
    'leave-group-confirm':      ['leave group', 'leave'],
    'see-all-invited':          ['see all invited', 'view invited'],
    'cancel-group-invite':      ['cancel invite', 'remove invite', 'cancel invitation', 'remove invitation'],
    'cancel-group-invite-confirm': ['cancel invite', 'remove invite', 'cancel invitation', 'remove invitation', 'confirm', 'remove'],
    'remove-group-member':      ['remove member'],
    'remove-group-member-confirm': ['confirm', 'remove', 'remove member'],
    'unban-member':            ['unban'],
    'unban-member-confirm':    ['unban'],
    'delete-shared-post':         ['delete post', 'delete', 'remove post', 'move to trash', 'remove'],
    'delete-shared-post-confirm': ['delete', 'move to trash', 'ok', 'confirm']
  };

  // Human-readable past-tense verb for each mode, used in log messages.
  const MODE_VERB = {
    'unfollow':            'Unfollowed',
    'unfollow-page':       'Unfollowed page',
    'unfollow-friend':     'Unfollowed friend',
    'unfriend':            'Unfriended',
    'unlike-page':         'Unliked page',
    'cancel-sent':         'Cancelled request',
    'decline-incoming':    'Declined request',
    'leave-group':         'Left group',
    'cancel-group-invite': 'Cancelled group invite',
    'remove-group-added-by': 'Removed group member',
    'unban-member':        'Unbanned member',
    'delete-shared-post':  'Deleted shared post'
  };

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = (min, max) => Math.floor(Math.random() * (max - min)) + min;

  function safeSend(msg) {
    try {
      chrome.runtime.sendMessage(msg, () => { void chrome.runtime.lastError; });
    } catch (_) {}
  }

  function log(msg, level = 'info') {
    const entry = { ts: Date.now(), level, msg };
    state.log.push(entry);
    if (state.log.length > 500) state.log.shift();
    safeSend({ type: 'log', entry });
    // eslint-disable-next-line no-console
    console.log(`[FB-Cleanup] ${msg}`);
  }

  function pushProgress() {
    safeSend({
      type: 'progress',
      processed: state.processed,
      skipped: state.skipped,
      target: state.target
    });
  }

  function $all(selectors, root = document) {
    const out = new Set();
    for (const sel of selectors) {
      try {
        root.querySelectorAll(sel).forEach((el) => out.add(el));
      } catch (_) { /* invalid selector in some browsers */ }
    }
    return Array.from(out);
  }

  function findMenuItemByText(textCandidates) {
    const items = $all(SELECTORS.menuItem);
    const lc = textCandidates.map((t) => t.toLowerCase());
    for (const item of items) {
      const text = (item.innerText || '').trim().toLowerCase();
      if (!text) continue;
      // Use startsWith so "Unfriend" menu items (which may contain "unfollow" in
      // their accessibility description) don't accidentally match an "unfollow" search.
      if (lc.some((t) => text === t || text.startsWith(t))) return item;
    }
    return null;
  }

  function findRoleButtonByText(textCandidates) {
    // Include plain <button> elements — Facebook dialogs use them without role="button"
    const buttons = document.querySelectorAll('[role="button"], button');
    const lc = textCandidates.map((t) => t.toLowerCase());
    for (const b of buttons) {
      const text = (b.innerText || '').trim().toLowerCase();
      if (!text) continue;
      if (lc.some((t) => text === t || text.startsWith(t))) return b;
    }
    return null;
  }

  // Walk up from a button to its card container and check whether a "Friends"
  // button exists within that card. Used to skip mutual friends in unfollow mode.
  function isFriendCard(anchorEl) {
    let node = anchorEl;
    for (let depth = 0; depth < 10 && node && node !== document.body; depth++) {
      const candidates = Array.from(node.querySelectorAll('[role="button"], button'));
      for (const b of candidates) {
        const text = (b.innerText || '').trim().toLowerCase();
        if (text === 'friends') return true;
      }
      if (node.querySelector('[aria-label="Friends"][role="button"]')) return true;
      node = node.parentElement;
    }
    return false;
  }

  function findUntouchedActionButton(textCandidates) {
    const lc = textCandidates.map((t) => t.toLowerCase());

    // Try aria-label match first (more precise than inner text)
    for (const phrase of lc) {
      try {
        const sel = `[role="button"][aria-label*="${phrase}" i]`;
        const found = Array.from(document.querySelectorAll(sel))
          .find((b) => !b.dataset.fbCleanupTouched);
        if (found) return found;
      } catch (_) {}
    }

    // Fall back to visible text content
    const all = Array.from(document.querySelectorAll('[role="button"], button'));
    for (const btn of all) {
      if (btn.dataset.fbCleanupTouched) continue;
      const text = (btn.innerText || '').trim().toLowerCase();
      if (!text) continue;
      if (lc.some((t) => text === t || text.includes(t))) return btn;
    }
    return null;
  }

  function detectCheckpoint() {
    if (location.pathname.includes('/checkpoint/')) return true;
    for (const sel of SELECTORS.checkpointIndicators) {
      try { if (document.querySelector(sel)) return true; } catch (_) {}
    }
    return false;
  }

  async function waitFor(predicate, timeoutMs = 4000, intervalMs = 100) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const r = predicate();
      if (r) return r;
      await sleep(intervalMs);
    }
    return null;
  }

  function closeAnyOpenMenu() {
    // ESC is the most reliable way to dismiss FB menus without side effects
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }

  // Extract a human-readable name from the element or its nearest card ancestor.
  // Works for page cards ("Liked, NASA"), friend cards, group cards, etc.
  function nameFromCard(el) {
    // 1. Strip known prefixes from aria-label: "Liked, Page", "Liked · Page", "Joined, Group"
    const raw = (el.getAttribute('aria-label') || '').trim();
    const stripped = raw.replace(/^(liked|following|joined|friends)[,·\s\-–]+/i, '').trim();
    if (stripped && stripped.length < 120 && stripped !== raw) return stripped;

    // 2. Walk up to the card container and grab the first short link or heading text.
    let node = el.parentElement;
    for (let depth = 0; depth < 10 && node && node !== document.body; depth++) {
      for (const sel of ['h1', 'h2', 'h3', 'h4', 'a[role="link"]', 'strong', 'span[dir="auto"]']) {
        const found = node.querySelector(sel);
        if (found) {
          const t = (found.innerText || '').trim();
          if (t && t.length > 1 && t.length < 120) return t;
        }
      }
      node = node.parentElement;
    }
    return '';
  }

  // ---------------------------------------------------------------------------
  // Core action
  // ---------------------------------------------------------------------------
  async function processOne() {
    if (detectCheckpoint()) {
      log('Security checkpoint / CAPTCHA detected. Aborting run.', 'error');
      state.running = false;
      return false;
    }

    // Search only within [role="main"] to avoid clicking profile header / nav buttons
    const mainRoot = document.querySelector('[role="main"]') || document.body;

    // Find the next unprocessed More-options button.
    // Filter out elements where .click has been overridden by FB's internals.
    const isClickable = (b) => !b.dataset.fbCleanupTouched && typeof b.click === 'function';

    let buttons = $all(SELECTORS.moreOptionsButton, mainRoot).filter(isClickable);

    if (buttons.length === 0) {
      log('No targets in view — scrolling to load more.', 'info');
      window.scrollBy(0, 800);
      await sleep(jitter(1500, 2500));
      buttons = $all(SELECTORS.moreOptionsButton, mainRoot).filter(isClickable);
      if (buttons.length === 0) {
        log('No more targets found after scrolling. Stopping.', 'info');
        return false;
      }
    }

    const btn = buttons[0];
    btn.dataset.fbCleanupTouched = '1';

    // Unfollow modes: skip mutual friends — only unfollow pages / non-friends.
    const isUnfollowMode = state.mode === 'unfollow' || state.mode === 'unfollow-page';
    if (isUnfollowMode && isFriendCard(btn)) {
      state.skipped++;
      log('Skipped — mutual friend (keeping follow to preserve friendship).');
      pushProgress();
      return true;
    }

    // Unfollow modes: if the button itself says "Follow" (not "Following"), it is a
    // suggestion button that would FOLLOW a new person when clicked. Skip it.
    // Three-dot "More options" buttons have no text or "⋮"; "Following" toggles
    // have text "Following" — only bare "Follow" suggestion buttons say "Follow".
    if (isUnfollowMode) {
      const btnText  = (btn.innerText || '').trim().toLowerCase();
      const btnLabel = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
      const isSuggestionFollow = btnText === 'follow' ||
        (btnLabel.startsWith('follow') && !btnLabel.startsWith('following'));
      if (isSuggestionFollow) {
        state.skipped++;
        log(`Skipped — button is a "Follow" suggestion (would add a new follow).`);
        pushProgress();
        return true;
      }
    }

    try { btn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    await sleep(jitter(250, 500));
    if (typeof btn.click !== 'function') {
      state.skipped++;
      log(`Skipped — element has no .click() (FB internal node).`, 'warn');
      pushProgress();
      return true;
    }
    reactClick(btn);

    const textCandidates = isUnfollowMode ? TEXT.unfollow : TEXT.unfriend;
    const menuItem = await waitFor(() => findMenuItemByText(textCandidates), 3000);

    if (!menuItem) {
      closeAnyOpenMenu();
      await sleep(jitter(400, 800));

      // For unfollow modes: if the card already shows a "Follow" button the
      // page is already unfollowed — count it as done so it doesn't stall.
      // Only walk up 4 levels (not 8) to stay within the card's own container
      // and avoid matching "Follow" buttons on adjacent cards.
      if (isUnfollowMode) {
        let node = btn.parentElement;
        let alreadyUnfollowed = false;
        for (let d = 0; d < 4 && node && node !== document.body; d++) {
          const followBtns = Array.from(node.querySelectorAll('[role="button"], button'));
          if (followBtns.some((b) => {
            const t = (b.innerText || '').trim().toLowerCase();
            const l = (b.getAttribute('aria-label') || '').trim().toLowerCase();
            return t === 'follow' || l === 'follow';
          })) { alreadyUnfollowed = true; break; }
          node = node.parentElement;
        }
        if (alreadyUnfollowed) {
          state.processed++;
          const verb = MODE_VERB[state.mode] || state.mode;
          const name = nameFromCard(btn);
          log(`[${state.processed}/${state.target}] ${verb}${name ? ` "${name}"` : ''} (already unfollowed — counted as done).`);
          pushProgress();
          return true;
        }
      }

      state.skipped++;
      log(`Skipped — "${textCandidates[0]}" option not found in menu (item ${state.processed + state.skipped}).`, 'warn');
      pushProgress();
      return true;
    }

    menuItem.click();
    await sleep(jitter(600, 1100));

    // Unfriend usually triggers a confirm dialog
    if (state.mode === 'unfriend') {
      const confirmBtn = await waitFor(
        () => findRoleButtonByText(TEXT.confirm),
        3000
      );
      if (confirmBtn) {
        confirmBtn.click();
        await sleep(jitter(500, 900));
      } else {
        log('Confirm button not found after Unfriend click.', 'warn');
      }
    }

    state.processed++;
    const verb = MODE_VERB[state.mode] || state.mode;
    const name = nameFromCard(btn);
    log(`[${state.processed}/${state.target}] ${verb}${name ? ` "${name}"` : ''} successfully.`);
    pushProgress();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Friend-request action (cancel-sent / decline-incoming)
  // These pages expose action buttons directly — no three-dot menu needed.
  // ---------------------------------------------------------------------------
  async function processOneFriendRequest() {
    if (detectCheckpoint()) {
      log('Security checkpoint / CAPTCHA detected. Aborting run.', 'error');
      state.running = false;
      return false;
    }

    const textCandidates = TEXT[state.mode];
    let btn = findUntouchedActionButton(textCandidates);

    if (!btn) {
      // Batch exhausted — try re-clicking "View sent requests" to load the next batch.
      if (state.mode === 'cancel-sent') {
        const viewBtn = findRoleButtonByText(['view sent requests']);
        if (viewBtn) {
          log('Batch exhausted — clicking "View sent requests" to load next batch…');
          viewBtn.click();
          await sleep(2000);
          btn = findUntouchedActionButton(textCandidates);
        }
      }

      if (!btn) {
        window.scrollBy(0, 800);
        await sleep(jitter(1500, 2500));
        btn = findUntouchedActionButton(textCandidates);
        if (!btn) {
          log('No more targets found after scrolling. Stopping.', 'info');
          return false;
        }
      }
    }

    btn.dataset.fbCleanupTouched = '1';
    try { btn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    await sleep(jitter(250, 500));
    btn.click();
    await sleep(jitter(700, 1200));

    // cancel-sent: clicking "Requested" opens a dropdown — wait for "Cancel request" inside it
    // decline-incoming: confirm dialog uses different text
    const confirmTexts = state.mode === 'cancel-sent'
      ? TEXT['cancel-sent-confirm']
      : state.mode === 'decline-incoming'
      ? TEXT['confirm-decline']
      : TEXT.confirm;

    const confirmBtn = await waitFor(() => {
      const b = findMenuItemByText(confirmTexts) || findRoleButtonByText(confirmTexts);
      return b && !b.dataset.fbCleanupTouched ? b : null;
    }, 3000);

    if (confirmBtn) {
      confirmBtn.dataset.fbCleanupTouched = '1';
      confirmBtn.click();
      await sleep(jitter(400, 800));
    }

    state.processed++;
    const verb2 = MODE_VERB[state.mode] || state.mode;
    const name2 = nameFromCard(btn);
    log(`[${state.processed}/${state.target}] ${verb2}${name2 ? ` "${name2}"` : ''} successfully.`);
    pushProgress();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Unfollow friends/pages — two sub-modes:
  //   unfollow-friend (/friends_all): click three-dot "More options" button →
  //     pick "Unfollow" from menu; skip if absent (already not following).
  //   unfollow-page (/following): click "Following" toggle button →
  //     pick "Unfollow"/"Unlike" from menu.
  // ---------------------------------------------------------------------------
  async function processOneUnfollowFriend() {
    if (detectCheckpoint()) {
      log('Security checkpoint / CAPTCHA detected. Aborting run.', 'error');
      state.running = false;
      return false;
    }

    const mainRoot = document.querySelector('[role="main"]') || document.body;

    // ---------------------------------------------------------------------------
    // unfollow-friend (/friends_all page)
    // Each card has a three-dot "More options" button. Click it → pick "Unfollow"
    // from the menu. Skip cards where "Unfollow" is absent (already not following).
    // Never click "Unfriend" — that removes the friendship entirely.
    // ---------------------------------------------------------------------------
    if (state.mode === 'unfollow-friend') {
      const isClickable = (b) => !b.dataset.fbCleanupTouched && typeof b.click === 'function';
      let buttons = $all(SELECTORS.moreOptionsButton, mainRoot).filter(isClickable);

      if (buttons.length === 0) {
        log('No targets in view — scrolling to load more.', 'info');
        window.scrollBy(0, 800);
        await sleep(jitter(1500, 2500));
        buttons = $all(SELECTORS.moreOptionsButton, mainRoot).filter(isClickable);
        if (buttons.length === 0) {
          log('No more targets found after scrolling. Stopping.', 'info');
          return false;
        }
      }

      const btn = buttons[0];
      btn.dataset.fbCleanupTouched = '1';
      try { btn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
      await sleep(jitter(250, 500));
      btn.click();

      const unfollowItem = await waitFor(
        () => {
          const item = findMenuItemByText(TEXT['unfollow-friend']) ||
                       findRoleButtonByText(TEXT['unfollow-friend']);
          return item && !item.dataset.fbCleanupTouched ? item : null;
        },
        3000
      );

      if (!unfollowItem) {
        // "Unfollow" absent — this friend is already not followed. Skip.
        closeAnyOpenMenu();
        await sleep(jitter(400, 800));
        state.skipped++;
        log(`Skipped — "Unfollow" not in menu; friend already not followed (item ${state.processed + state.skipped}).`);
        pushProgress();
        return true;
      }

      unfollowItem.dataset.fbCleanupTouched = '1';
      reactClick(unfollowItem);
      await sleep(jitter(500, 900));

      state.processed++;
      const name = nameFromCard(btn);
      log(`[${state.processed}/${state.target}] Unfollowed friend${name ? ` "${name}"` : ''} successfully.`);
      pushProgress();
      return true;
    }

    // ---------------------------------------------------------------------------
    // unfollow-page (/following page)
    // Cards expose a "Following" toggle button. Click it → click "Unfollow" in
    // the resulting dropdown (or "Unlike" for liked pages).
    // ---------------------------------------------------------------------------
    function findFollowingButton() {
      const candidates = Array.from(mainRoot.querySelectorAll('[role="button"], button'));
      return candidates.find((b) => {
        if (b.dataset.fbCleanupTouched) return false;
        const label = (b.getAttribute('aria-label') || '').trim().toLowerCase();
        const text  = (b.innerText || '').trim().toLowerCase();
        if (label.startsWith('following') || text.startsWith('following')) return true;
        // Liked pages may show "Liked" instead of "Following".
        if (label.startsWith('liked') || text === 'liked') return true;
        return false;
      }) || null;
    }

    let btn = findFollowingButton();

    if (!btn) {
      let retries = 0;
      while (!btn && retries < 6) {
        retries++;
        log(`No "Following" buttons in view — scrolling (${retries}/6)…`);
        window.scrollBy(0, 1000);
        await sleep(jitter(2000, 3000));
        btn = findFollowingButton();
      }
      if (!btn) {
        const sample = Array.from(mainRoot.querySelectorAll('[role="button"], button'))
          .filter(b => !b.dataset.fbCleanupTouched)
          .slice(0, 10)
          .map(b => (b.getAttribute('aria-label') || b.innerText || '').trim().slice(0, 35))
          .filter(Boolean);
        log(`No more items found. Main-area buttons: [${sample.join(' | ')}]`, 'info');
        return false;
      }
    }

    btn.dataset.fbCleanupTouched = '1';
    await sleep(jitter(250, 500));
    reactClick(btn);

    // "Unlike" accepted too — liked pages may show "Unlike Page" instead of "Unfollow".
    const unfollowCandidates = [...TEXT['unfollow-friend'], 'unlike'];
    const unfollowItem = await waitFor(
      () => {
        const item = findMenuItemByText(unfollowCandidates) ||
                     findRoleButtonByText(unfollowCandidates);
        return item && !item.dataset.fbCleanupTouched ? item : null;
      },
      3000
    );

    if (!unfollowItem) {
      // Facebook Pages may open a "Follow settings" dialog instead of a dropdown.
      const dialogHandled = await handleFollowSettingsDialog();
      if (dialogHandled) {
        state.processed++;
        const name = nameFromCard(btn);
        log(`[${state.processed}/${state.target}] Unfollowed page${name ? ` "${name}"` : ''} via Follow settings dialog.`);
        pushProgress();
        return true;
      }

      state.skipped++;
      log(`Skipped — "Unfollow/Unlike" option not found in menu or dialog (item ${state.processed + state.skipped}).`, 'warn');
      closeAnyOpenMenu();
      await sleep(jitter(400, 800));
      pushProgress();
      return true;
    }

    unfollowItem.dataset.fbCleanupTouched = '1';
    reactClick(unfollowItem);
    await sleep(jitter(500, 900));

    state.processed++;
    const name = nameFromCard(btn);
    log(`[${state.processed}/${state.target}] Unfollowed page${name ? ` "${name}"` : ''} successfully.`);
    pushProgress();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Leave-group — works on /groups/?category=joined
  // Each group card shows a "Joined" button. Click it → pick "Leave group" from
  // the dropdown → confirm the dialog. Group type (public/private) is read from
  // the card's text content so we can skip based on state.groupTypeFilter.
  // ---------------------------------------------------------------------------
  async function processOneLeaveGroup() {
    if (detectCheckpoint()) {
      log('Security checkpoint / CAPTCHA detected. Aborting run.', 'error');
      state.running = false;
      return false;
    }

    const mainRoot = document.querySelector('[role="main"]') || document.body;

    function normalizeText(value) {
      return (value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    }

    function findJoinedButton() {
      const candidates = Array.from(mainRoot.querySelectorAll('[role="button"], button'));
      return candidates.find((b) => {
        if (b.dataset.fbCleanupTouched || typeof b.click !== 'function') return false;
        const label = normalizeText(b.getAttribute('aria-label'));
        const text  = normalizeText(b.innerText);
        if (text === 'join group' || label === 'join group') return false;
        return text === 'joined' ||
               text === 'member' ||
               label === 'joined' ||
               label.startsWith('joined,') ||
               label.startsWith('joined ') ||
               label === 'member' ||
               label.startsWith('member,') ||
               label.startsWith('member ');
      }) || null;
    }

    // Walk up the DOM from the button to find "Public group" or "Private group"
    // text within the group's card container (typically 4-8 levels up).
    function getGroupType(el) {
      let node = el;
      for (let depth = 0; depth < 10 && node && node !== document.body; depth++) {
        const text = normalizeText(node.textContent);
        if (/\bpublic group\b/.test(text) || /\bpublic\b/.test(text)) return 'public';
        if (/\bprivate group\b/.test(text) || /\bprivate\b/.test(text)) return 'private';
        node = node.parentElement;
      }
      return 'unknown';
    }

    function groupContextScore(el) {
      let node = el;
      for (let depth = 0; depth < 8 && node && node !== document.body; depth++) {
        const text = normalizeText(node.textContent);
        if (text.includes('leave group')) return 4;
        if (/\bpublic group\b|\bprivate group\b/.test(text)) return 3;
        if (/\bpublic\b|\bprivate\b/.test(text)) return 2;
        if (/\bmembers\b|\bjoined\b/.test(text)) return 1;
        node = node.parentElement;
      }
      return 0;
    }

    function findGroupActionButton() {
      const joined = findJoinedButton();
      if (joined) return joined;

      const options = $all(SELECTORS.moreOptionsButton, mainRoot)
        .filter((b) => !b.dataset.fbCleanupTouched && typeof b.click === 'function')
        .map((b, index) => ({ b, index, score: groupContextScore(b) }))
        .filter((x) => x.score > 0)
        .sort((a, z) => (z.score - a.score) || (a.index - z.index));

      return options.length ? options[0].b : null;
    }

    function findLeaveGroupItem() {
      const item = findMenuItemByText(TEXT['leave-group']) ||
                   findRoleButtonByText(TEXT['leave-group']);
      return item && !item.dataset.fbCleanupTouched ? item : null;
    }

    function findLeaveDialog() {
      return Array.from(document.querySelectorAll('[role="dialog"]')).find((dialog) => {
        const text = normalizeText(dialog.innerText || dialog.textContent);
        return text.includes('leave group') || text.includes('leave this group');
      }) || null;
    }

    function findLeaveConfirmButton(dialog) {
      const buttons = Array.from((dialog || document).querySelectorAll('[role="button"], button'));
      return buttons.find((b) => {
        const text = normalizeText(b.innerText);
        const label = normalizeText(b.getAttribute('aria-label'));
        return text === 'leave group' || text === 'leave' || label === 'leave group' || label === 'leave';
      }) || null;
    }

    async function confirmLeaveDialog(groupName) {
      let dialog = findLeaveDialog();
      if (!dialog) return true;

      for (let attempt = 1; attempt <= 3; attempt++) {
        dialog = findLeaveDialog();
        if (!dialog) return true;

        const confirmBtn = findLeaveConfirmButton(dialog);
        if (!confirmBtn) return false;

        delete confirmBtn.dataset.fbCleanupTouched;
        reactClick(confirmBtn);
        await sleep(250);
        try { confirmBtn.click(); } catch (_) {}

        const closed = await waitFor(() => !findLeaveDialog(), 2500, 150);
        if (closed) return true;

        log(`Leave confirmation did not close${groupName ? ` for "${groupName}"` : ''}; retrying (${attempt}/3).`, 'warn');
      }

      return false;
    }

    async function findJoinedButtonWithScrolling() {
      let btn = findGroupActionButton();
      if (btn) return btn;

      for (let retry = 1; retry <= 20; retry++) {
        log(`No "Joined" buttons in view - scrolling (${retry}/20).`, 'info');
        const beforeY = window.scrollY;
        const beforeHeight = document.documentElement.scrollHeight;
        window.scrollBy(0, 1000);
        await sleep(jitter(1300, 2300));

        btn = findGroupActionButton();
        if (btn) return btn;

        const afterY = window.scrollY;
        const afterHeight = document.documentElement.scrollHeight;
        const atBottom = Math.ceil(window.innerHeight + afterY) >= afterHeight - 4;
        if (atBottom && afterY === beforeY && afterHeight === beforeHeight) break;
      }

      return null;
    }

    const openDialog = findLeaveDialog();
    if (openDialog) {
      log('Leave-group dialog was still open - confirming it before continuing.', 'warn');
      const recovered = await confirmLeaveDialog('');
      if (!recovered) {
        state.skipped++;
        log('Skipped - still-open leave-group dialog could not be confirmed.', 'warn');
        pushProgress();
      }
      return true;
    }

    let btn = await findJoinedButtonWithScrolling();

    if (!btn) {
      log('No "Joined" buttons visible — scrolling to load more.', 'info');
      window.scrollBy(0, 800);
      await sleep(jitter(1500, 2500));
      btn = findGroupActionButton();
      if (!btn) {
        log('No more groups found. Stopping.', 'info');
        return false;
      }
    }

    const groupType  = getGroupType(btn);
    const typeFilter = state.groupTypeFilter;

    // Skip if filter is set and the detected type doesn't match.
    // If type is 'unknown' we let it through so we don't silently drop groups
    // whose type indicator FB hasn't rendered yet.
    if (typeFilter !== 'all' && groupType !== 'unknown' && groupType !== typeFilter) {
      btn.dataset.fbCleanupTouched = '1';
      state.skipped++;
      log(`Skipped — group type is "${groupType}" (filter: "${typeFilter} only").`);
      pushProgress();
      return true;
    }

    btn.dataset.fbCleanupTouched = '1';
    try { btn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    await sleep(jitter(250, 500));
    reactClick(btn);

    const leaveItem = await waitFor(
      findLeaveGroupItem,
      4000
    );

    if (!leaveItem) {
      state.skipped++;
      log(`Skipped — "Leave group" option not found in menu (type: ${groupType}).`, 'warn');
      closeAnyOpenMenu();
      await sleep(jitter(400, 800));
      pushProgress();
      return true;
    }

    leaveItem.dataset.fbCleanupTouched = '1';
    reactClick(leaveItem);
    await sleep(jitter(600, 1000));

    const groupName = nameFromCard(btn);

    // Confirmation dialog ("Leave group?" → "Leave group" button)
    const confirmBtn = await waitFor(
      () => {
        const b = findMenuItemByText(TEXT['leave-group-confirm']) ||
                  findRoleButtonByText(TEXT['leave-group-confirm']);
        return b && !b.dataset.fbCleanupTouched ? b : null;
      },
      3000
    );

    if (confirmBtn) {
      confirmBtn.dataset.fbCleanupTouched = '1';
      reactClick(confirmBtn);
      await sleep(jitter(400, 800));
    }

    const confirmed = await confirmLeaveDialog(groupName);
    if (!confirmed) {
      state.skipped++;
      log(`Skipped${groupName ? ` "${groupName}"` : ''} - leave confirmation did not complete.`, 'warn');
      pushProgress();
      return true;
    }

    state.processed++;
    const typeLabel = groupType !== 'unknown' ? ` (${groupType})` : '';
    log(`[${state.processed}/${state.target}] Left group${groupName ? ` "${groupName}"` : ''}${typeLabel} successfully.`);
    pushProgress();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Cancel group invite - works from a group's Members page, including the
  // "See all invited" list when Facebook exposes it.
  // ---------------------------------------------------------------------------
  async function processOneCancelGroupInvite() {
    if (detectCheckpoint()) {
      log('Security checkpoint / CAPTCHA detected. Aborting run.', 'error');
      state.running = false;
      return false;
    }

    const mainRoot = document.querySelector('[role="main"]') || document.body;
    const actionTexts = TEXT['cancel-group-invite'];

    function textMatches(el, textCandidates) {
      const text = (el.innerText || '').trim().toLowerCase();
      const label = (el.getAttribute('aria-label') || '').trim().toLowerCase();
      return textCandidates.some((t) =>
        text === t || text.startsWith(t) || label === t || label.startsWith(t)
      );
    }

    function findDialogButtonByText(textCandidates) {
      const roots = Array.from(document.querySelectorAll('[role="dialog"]'));
      if (!roots.length) return null;

      for (const root of roots) {
        const buttons = Array.from(root.querySelectorAll('[role="button"], button'));
        const found = buttons.find((b) =>
          !b.dataset.fbCleanupTouched && textMatches(b, textCandidates)
        );
        if (found) return found;
      }
      return null;
    }

    function findDirectCancelButton() {
      const buttons = Array.from(mainRoot.querySelectorAll('[role="button"], button'));
      return buttons.find((b) =>
        !b.dataset.fbCleanupTouched && typeof b.click === 'function' && textMatches(b, actionTexts)
      ) || null;
    }

    function inviteContextScore(el) {
      let node = el;
      for (let depth = 0; depth < 8 && node && node !== document.body; depth++) {
        const text = (node.textContent || '').toLowerCase();
        if (/cancel invite|remove invite|cancel invitation|remove invitation/.test(text)) return 3;
        if (/\binvited\b|\binvite sent\b|\binvitation sent\b/.test(text)) return 2;
        node = node.parentElement;
      }
      return 0;
    }

    function findInviteMoreOptionsButtons() {
      return $all(SELECTORS.moreOptionsButton, mainRoot)
        .filter((b) => !b.dataset.fbCleanupTouched && typeof b.click === 'function')
        .map((b, index) => ({ b, index, score: inviteContextScore(b) }))
        .sort((a, z) => (z.score - a.score) || (a.index - z.index))
        .map((x) => x.b);
    }

    async function openInvitedListIfAvailable() {
      if (state.groupInviteListOpened) return false;
      state.groupInviteListOpened = true;

      const seeAllBtn = findRoleButtonByText(TEXT['see-all-invited']);
      if (!seeAllBtn || seeAllBtn.dataset.fbCleanupTouched) return false;

      seeAllBtn.dataset.fbCleanupTouched = '1';
      log('Opening "See all invited" first.');
      reactClick(seeAllBtn);
      await sleep(jitter(1200, 2200));
      return true;
    }

    await openInvitedListIfAvailable();

    let actionEl = findDirectCancelButton();
    let sourceEl = actionEl;
    let openedMoreMenu = false;

    if (!actionEl) {
      let buttons = findInviteMoreOptionsButtons();

      if (!buttons.length) {
        log('No invite controls in view - scrolling to load more.', 'info');
        window.scrollBy(0, 800);
        await sleep(jitter(1500, 2500));
        buttons = findInviteMoreOptionsButtons();
      }

      if (!buttons.length) {
        actionEl = findDirectCancelButton();
      }

      if (!actionEl && buttons.length) {
        const moreBtn = buttons[0];
        sourceEl = moreBtn;
        openedMoreMenu = true;
        moreBtn.dataset.fbCleanupTouched = '1';
        try { moreBtn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
        await sleep(jitter(250, 500));
        reactClick(moreBtn);

        actionEl = await waitFor(
          () => {
            const item = findMenuItemByText(actionTexts) || findRoleButtonByText(actionTexts);
            return item && !item.dataset.fbCleanupTouched ? item : null;
          },
          3000
        );
      }
    }

    if (!actionEl) {
      closeAnyOpenMenu();
      if (openedMoreMenu) {
        state.skipped++;
        log('Skipped - "Cancel invite" was not in this menu.', 'warn');
        pushProgress();
        return true;
      }
      log('No more invited friends found, or "Cancel invite" was not visible. Stopping.', 'info');
      return false;
    }

    actionEl.dataset.fbCleanupTouched = '1';
    try { actionEl.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    await sleep(jitter(250, 500));
    reactClick(actionEl);
    await sleep(jitter(600, 1000));

    const confirmBtn = await waitFor(
      () => findDialogButtonByText(TEXT['cancel-group-invite-confirm']),
      2500
    );

    if (confirmBtn) {
      confirmBtn.dataset.fbCleanupTouched = '1';
      reactClick(confirmBtn);
      await sleep(jitter(400, 800));
    }

    state.processed++;
    const name = nameFromCard(sourceEl || actionEl);
    log(`[${state.processed}/${state.target}] Cancelled group invite${name ? ` for "${name}"` : ''} successfully.`);
    pushProgress();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Remove group member by inviter/admin name - works from a group's Members page.
  // It only targets rows containing "Added by <name>" and ensures FB's extra
  // removal options are checked before confirming removal.
  // ---------------------------------------------------------------------------
  async function processOneRemoveGroupAddedBy() {
    if (detectCheckpoint()) {
      log('Security checkpoint / CAPTCHA detected. Aborting run.', 'error');
      state.running = false;
      return false;
    }

    const filterRaw = (state.groupAddedByFilter || '').trim();
    if (!filterRaw) {
      log('Missing "Added by" admin name. Enter a name in the popup before starting.', 'error');
      state.running = false;
      return false;
    }

    const mainRoot = document.querySelector('[role="main"]') || document.body;
    const normalizedFilter = normalizeText(filterRaw);
    const targetPhrase = `added by ${normalizedFilter}`;

    function normalizeText(value) {
      return (value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    }

    function textMatches(el, textCandidates) {
      const text = normalizeText(el.innerText);
      const label = normalizeText(el.getAttribute('aria-label'));
      return textCandidates.some((t) => {
        const n = normalizeText(t);
        return text === n || text.startsWith(n) || label === n || label.startsWith(n);
      });
    }

    function findMemberName(card) {
      for (const sel of ['strong', 'a[role="link"]', 'span[dir="auto"]']) {
        const found = card.querySelector(sel);
        const text = (found?.innerText || '').trim();
        if (text && text.length > 1 && text.length < 120) return text;
      }
      return '';
    }

    function findMatchingMemberRow() {
      const textNodes = Array.from(mainRoot.querySelectorAll('span, div'))
        .filter((el) => {
          if (el.dataset.fbCleanupAddedBySeen) return false;
          const text = normalizeText(el.textContent);
          return text.includes(targetPhrase) && text.length < 500;
        });

      for (const el of textNodes) {
        let node = el;
        for (let depth = 0; depth < 10 && node && node !== document.body; depth++) {
          if (node.dataset.fbCleanupAddedBySeen) break;
          const menuButtons = $all(SELECTORS.moreOptionsButton, node)
            .filter((b) => !b.dataset.fbCleanupTouched && typeof b.click === 'function');

          if (menuButtons.length) {
            return { card: node, moreBtn: menuButtons[0], addedByEl: el };
          }
          node = node.parentElement;
        }
      }
      return null;
    }

    function findRemoveMemberItem() {
      const item = findMenuItemByText(TEXT['remove-group-member']) ||
                   findRoleButtonByText(TEXT['remove-group-member']);
      return item && !item.dataset.fbCleanupTouched ? item : null;
    }

    function findRemovalDialog() {
      return Array.from(document.querySelectorAll('[role="dialog"]')).find((dialog) => {
        const text = normalizeText(dialog.innerText || dialog.textContent);
        return text.includes("you're removing") ||
               text.includes('you are removing') ||
               text.includes('do you want to take additional actions') ||
               text.includes('remove member');
      }) || null;
    }

    async function ensureExtraRemovalOptionsChecked(dialog) {
      const boxes = Array.from(dialog.querySelectorAll('[role="checkbox"], input[type="checkbox"]'));
      let changed = 0;

      for (const box of boxes) {
        const roleChecked = box.getAttribute('aria-checked');
        const checked = box.matches('input[type="checkbox"]') ? box.checked : roleChecked === 'true';
        if (!checked) {
          reactClick(box);
          changed++;
          await sleep(120);
        }
      }
      log(
        changed
          ? `Checked ${changed} extra removal option(s) before confirming.`
          : 'Extra removal options were already checked.'
      );
    }

    function findConfirmButton(dialog) {
      const buttons = Array.from(dialog.querySelectorAll('[role="button"], button'));
      return buttons.find((b) => textMatches(b, TEXT['remove-group-member-confirm'])) || null;
    }

    async function confirmRemovalDialog(memberName) {
      let dialog = findRemovalDialog();
      if (!dialog) return false;

      await ensureExtraRemovalOptionsChecked(dialog);

      for (let attempt = 1; attempt <= 3; attempt++) {
        dialog = findRemovalDialog();
        if (!dialog) return true;

        const confirmBtn = findConfirmButton(dialog);
        if (!confirmBtn) return false;

        delete confirmBtn.dataset.fbCleanupTouched;
        reactClick(confirmBtn);
        await sleep(250);
        try { confirmBtn.click(); } catch (_) {}

        const closed = await waitFor(() => !findRemovalDialog(), 2500, 150);
        if (closed) return true;

        log(`Confirm did not close the removal dialog${memberName ? ` for "${memberName}"` : ''}; retrying (${attempt}/3).`, 'warn');
      }

      return false;
    }

    async function findMatchingMemberRowWithScrolling() {
      let row = findMatchingMemberRow();
      if (row) return row;

      for (let retry = 1; retry <= 30; retry++) {
        log(`No "Added by ${filterRaw}" match in view - scrolling (${retry}/30).`, 'info');
        const beforeY = window.scrollY;
        const beforeHeight = document.documentElement.scrollHeight;
        window.scrollBy(0, 1000);
        await sleep(jitter(1300, 2300));

        row = findMatchingMemberRow();
        if (row) return row;

        const afterY = window.scrollY;
        const afterHeight = document.documentElement.scrollHeight;
        const atBottom = Math.ceil(window.innerHeight + afterY) >= afterHeight - 4;
        if (atBottom && afterY === beforeY && afterHeight === beforeHeight) break;
      }

      return null;
    }

    const openDialog = findRemovalDialog();
    if (openDialog) {
      log('Removal dialog was still open - confirming it before continuing.', 'warn');
      const recovered = await confirmRemovalDialog('');
      if (!recovered) {
        state.skipped++;
        log('Skipped - still-open removal dialog could not be confirmed.', 'warn');
        pushProgress();
      }
      return true;
    }

    const row = await findMatchingMemberRowWithScrolling();
    if (!row) {
      log(`No more members found that match "Added by ${filterRaw}". Stopping.`, 'info');
      return false;
    }

    const { card, moreBtn } = row;
    const memberName = findMemberName(card);

    card.dataset.fbCleanupAddedBySeen = '1';
    moreBtn.dataset.fbCleanupTouched = '1';
    try { moreBtn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    await sleep(jitter(250, 500));
    reactClick(moreBtn);

    const removeItem = await waitFor(findRemoveMemberItem, 3000);
    if (!removeItem) {
      closeAnyOpenMenu();
      state.skipped++;
      log(`Skipped${memberName ? ` "${memberName}"` : ''} - "Remove member" was not in the menu.`, 'warn');
      pushProgress();
      return true;
    }

    removeItem.dataset.fbCleanupTouched = '1';
    reactClick(removeItem);
    await sleep(jitter(700, 1100));

    const dialog = await waitFor(findRemovalDialog, 4000);
    if (!dialog) {
      state.skipped++;
      log(`Skipped${memberName ? ` "${memberName}"` : ''} - removal confirmation dialog was not found.`, 'warn');
      pushProgress();
      return true;
    }

    const confirmed = await confirmRemovalDialog(memberName);
    if (!confirmed) {
      state.skipped++;
      log(`Skipped${memberName ? ` "${memberName}"` : ''} - removal confirmation did not complete.`, 'warn');
      pushProgress();
      return true;
    }

    state.processed++;
    log(`[${state.processed}/${state.target}] Removed group member${memberName ? ` "${memberName}"` : ''} added by "${filterRaw}".`);
    pushProgress();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Unban member - works from a group's Members page Banned section.
  // Clicks the visible "Unban" button, then confirms "Unban" in the dialog.
  // ---------------------------------------------------------------------------
  async function processOneUnbanMember() {
    if (detectCheckpoint()) {
      log('Security checkpoint / CAPTCHA detected. Aborting run.', 'error');
      state.running = false;
      return false;
    }

    const mainRoot = document.querySelector('[role="main"]') || document.body;

    function normalizeText(value) {
      return (value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    }

    function textMatches(el, textCandidates) {
      const text = normalizeText(el.innerText);
      const label = normalizeText(el.getAttribute('aria-label'));
      return textCandidates.some((t) => {
        const n = normalizeText(t);
        return text === n || text.startsWith(n) || label === n || label.startsWith(n);
      });
    }

    function findUnbanButton() {
      const buttons = Array.from(mainRoot.querySelectorAll('[role="button"], button'));
      return buttons.find((b) =>
        !b.dataset.fbCleanupTouched &&
        typeof b.click === 'function' &&
        textMatches(b, TEXT['unban-member'])
      ) || null;
    }

    function findUnbanDialog() {
      return Array.from(document.querySelectorAll('[role="dialog"]')).find((dialog) => {
        const text = normalizeText(dialog.innerText || dialog.textContent);
        return text.includes('unban member') || text.includes('unbanning ');
      }) || null;
    }

    function findDialogConfirmButton(dialog) {
      const buttons = Array.from(dialog.querySelectorAll('[role="button"], button'));
      return buttons.find((b) =>
        !b.dataset.fbCleanupTouched && textMatches(b, TEXT['unban-member-confirm'])
      ) || null;
    }

    let btn = findUnbanButton();

    if (!btn) {
      log('No "Unban" buttons in view - scrolling to load more.', 'info');
      window.scrollBy(0, 900);
      await sleep(jitter(1500, 2500));
      btn = findUnbanButton();
      if (!btn) {
        log('No more banned members found. Stopping.', 'info');
        return false;
      }
    }

    const name = nameFromCard(btn);
    btn.dataset.fbCleanupTouched = '1';
    try { btn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    await sleep(jitter(250, 500));
    reactClick(btn);
    await sleep(jitter(600, 1000));

    const dialog = await waitFor(findUnbanDialog, 4000);
    if (!dialog) {
      state.skipped++;
      log(`Skipped${name ? ` "${name}"` : ''} - unban confirmation dialog was not found.`, 'warn');
      pushProgress();
      return true;
    }

    const confirmBtn = await waitFor(() => findDialogConfirmButton(dialog), 3000);
    if (!confirmBtn) {
      state.skipped++;
      log(`Skipped${name ? ` "${name}"` : ''} - dialog "Unban" button was not found.`, 'warn');
      closeAnyOpenMenu();
      pushProgress();
      return true;
    }

    confirmBtn.dataset.fbCleanupTouched = '1';
    reactClick(confirmBtn);
    await sleep(jitter(700, 1200));

    state.processed++;
    log(`[${state.processed}/${state.target}] Unbanned member${name ? ` "${name}"` : ''}.`);
    pushProgress();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Unlike page - works on /me/likes
  // Cards may show "Liked" (liked + following) or "Following" (following but
  // already unliked). Both are handled: click the button, then pick "Unlike" or
  // "Unfollow" from the dropdown.
  // ---------------------------------------------------------------------------
  async function processOneUnlikePage() {
    if (detectCheckpoint()) {
      log('Security checkpoint / CAPTCHA detected. Aborting run.', 'error');
      state.running = false;
      return false;
    }

    function findLikedOrFollowingButton() {
      const TARGET = ['liked', 'following'];
      const mainRoot = document.querySelector('[role="main"]') || document.body;

      // 1. Precise aria-label CSS selectors (fastest path)
      const cssVariants = [
        '[aria-label="Liked"]:not([data-fb-cleanup-touched])',
        '[aria-label^="Liked "]:not([data-fb-cleanup-touched])',
        '[aria-label^="Liked,"]:not([data-fb-cleanup-touched])',
        '[aria-label^="Liked·"]:not([data-fb-cleanup-touched])',
        '[aria-label="Following"]:not([data-fb-cleanup-touched])',
        '[aria-label^="Following "]:not([data-fb-cleanup-touched])',
        '[aria-label^="Following,"]:not([data-fb-cleanup-touched])',
        '[aria-label^="Following·"]:not([data-fb-cleanup-touched])',
      ];
      for (const sel of cssVariants) {
        try {
          const el = mainRoot.querySelector(sel);
          if (el) return el;
        } catch (_) {}
      }

      // 2. Broad role/button scan — use both innerText (visible) and textContent
      //    (catches buttons hidden with display:none that are still clickable).
      const candidates = Array.from(mainRoot.querySelectorAll('[role="button"], button'));
      const found = candidates.find((b) => {
        if (b.dataset.fbCleanupTouched) return false;
        const label = (b.getAttribute('aria-label') || '').trim().toLowerCase();
        const text  = (b.innerText || b.textContent || '').trim().toLowerCase();
        return TARGET.some((t) => label.startsWith(t) || text.startsWith(t));
      });
      if (found) return found;

      // 3. Span-text fallback — use textContent so display:none spans are matched.
      for (const span of mainRoot.querySelectorAll('span')) {
        const t = (span.innerText || span.textContent || '').trim().toLowerCase();
        if (!TARGET.includes(t)) continue;
        let node = span.parentElement;
        for (let d = 0; d < 8 && node && node !== document.body; d++) {
          if (node.dataset.fbCleanupTouched) break;
          const role = (node.getAttribute('role') || '').toLowerCase();
          const tag  = node.tagName.toLowerCase();
          if (role === 'button' || tag === 'button') return node;
          node = node.parentElement;
        }
      }

      return null;
    }

    let btn = findLikedOrFollowingButton();

    if (!btn) {
      // Re-click "Manage Likes" in case the panel collapsed after scrolling.
      const mgBtn = findRoleButtonByText(['manage likes']);
      if (mgBtn) {
        log('Re-clicking "Manage Likes" to reload management panel…');
        mgBtn.click();
        await sleep(2000);
        btn = findLikedOrFollowingButton();
      }
    }

    // Hover-to-reveal: Facebook's current likes grid hides "Liked" buttons until
    // the pointer enters a card — dispatch mouse events to each card container.
    if (!btn) {
      const hoverRoot = document.querySelector('[role="main"]') || document.body;

      // --- Diagnostics: dump what's in the main area so we can tune selectors ---
      const diagBtns = Array.from(hoverRoot.querySelectorAll('[role="button"], button'))
        .filter(b => !b.dataset.fbCleanupTouched)
        .slice(0, 12)
        .map(b => {
          const label = (b.getAttribute('aria-label') || '').trim().slice(0, 50);
          const text  = (b.textContent || '').trim().slice(0, 50);
          return label || text;
        }).filter(Boolean);
      log(`[Diag] Buttons in main (${diagBtns.length} sampled): ${diagBtns.join(' | ')}`, 'info');

      const diagLinks = Array.from(hoverRoot.querySelectorAll('a[href]'))
        .slice(0, 8)
        .map(a => { try { return new URL(a.href).pathname.slice(0, 40); } catch(_) { return ''; } })
        .filter(Boolean);
      log(`[Diag] Links in main: ${diagLinks.join(' | ')}`, 'info');

      const diagRoles = ['article','listitem','img','link','grid','gridcell','none','presentation']
        .map(r => {
          const n = hoverRoot.querySelectorAll(`[role="${r}"]`).length;
          return n > 0 ? `${r}×${n}` : '';
        }).filter(Boolean);
      log(`[Diag] Roles in main: ${diagRoles.join(', ') || 'none found'}`, 'info');
      // -------------------------------------------------------------------------

      // Strategy 1: elements with semantic card roles.
      let hoverCards = Array.from(hoverRoot.querySelectorAll(
        '[role="article"], [role="listitem"], [role="gridcell"]'
      )).filter(el => !el.dataset.fbCleanupCardHovered);

      // Strategy 2: page-link anchors (exclude own-profile subpages).
      if (hoverCards.length < 3) {
        const selfSlug = location.pathname.split('/').filter(Boolean)[0] || '';
        const linkCards = Array.from(hoverRoot.querySelectorAll('a[href]')).filter(a => {
          if (a.dataset.fbCleanupCardHovered) return false;
          try {
            const u = new URL(a.href);
            const p = u.pathname;
            return u.hostname.includes('facebook.com') && p.length > 2 &&
                   !p.startsWith('/' + selfSlug) &&
                   !/^\/(events|marketplace|home|friends|groups|search|help|settings|login|notifications|messages|watch|gaming|reels|saved|memories)/.test(p);
          } catch (_) { return false; }
        });
        hoverCards = [...hoverCards, ...linkCards];
      }

      // Strategy 3: image containers — walk up from each fbcdn image to a card-sized box.
      if (hoverCards.length < 3) {
        const seen3 = new Set(hoverCards);
        for (const img of hoverRoot.querySelectorAll('img[src]')) {
          if (img.dataset.fbCleanupCardHovered) continue;
          let node = img.parentElement;
          for (let d = 0; d < 8 && node && node !== hoverRoot; d++) {
            if (seen3.has(node)) break;
            const r = node.getBoundingClientRect();
            if (r.width > 80 && r.height > 80 && r.width < 500) {
              seen3.add(node);
              hoverCards.push(node);
              break;
            }
            node = node.parentElement;
          }
        }
      }

      log(`[Diag] Hover candidates: ${hoverCards.length} (will try up to 20)`, 'info');

      for (const card of hoverCards.slice(0, 20)) {
        card.dataset.fbCleanupCardHovered = '1';
        try { card.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
        const rect = card.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const evOpts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
        ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']
          .forEach(t => { try { card.dispatchEvent(new MouseEvent(t, evOpts)); } catch (_) {} });
        await sleep(jitter(350, 600));
        btn = findLikedOrFollowingButton();
        if (btn) {
          log(`[Diag] Button found after hovering <${card.tagName.toLowerCase()}> role="${card.getAttribute('role') || ''}"`, 'info');
          break;
        }
      }

      // If still nothing: dump what buttons exist after hover attempts
      if (!btn) {
        const postBtns = Array.from(hoverRoot.querySelectorAll('[role="button"], button'))
          .filter(b => !b.dataset.fbCleanupTouched)
          .map(b => {
            const label = (b.getAttribute('aria-label') || '').trim().slice(0, 60);
            const text  = (b.textContent || '').trim().slice(0, 60);
            return label || text;
          }).filter(Boolean).slice(0, 15);
        log(`[Diag] Buttons after hover: ${postBtns.join(' | ')}`, 'info');
      }
    }

    if (!btn) {
      log('No "Liked" or "Following" buttons visible — scrolling to load more.', 'info');
      window.scrollBy(0, 800);
      await sleep(jitter(1500, 2500));
      btn = findLikedOrFollowingButton();
      if (!btn) {
        log('No more pages found. Stopping.', 'info');
        return false;
      }
    }

    const btnLabel = (btn.getAttribute('aria-label') || btn.innerText || '').trim().toLowerCase();
    const isFollowingBtn = btnLabel.startsWith('following');

    btn.dataset.fbCleanupTouched = '1';
    try { btn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    await sleep(jitter(250, 500));
    btn.click();

    // When clicking the "Liked" button, Facebook opens a menu that shows
    // "Following" as the toggle item (not "Unlike"). Clicking "Following" in
    // that menu may then show an "Unfollow" sub-item.
    // When clicking a top-level "Following" button, look for "Unfollow" directly.
    const menuTexts = isFollowingBtn
      ? [...TEXT['unfollow'], ...TEXT['unlike-page']]
      : ['following', ...TEXT['unlike-page'], ...TEXT['unfollow']];

    const unlikeItem = await waitFor(
      () => {
        const item = findMenuItemByText(menuTexts) ||
                     findRoleButtonByText(menuTexts);
        return item && !item.dataset.fbCleanupTouched ? item : null;
      },
      3000
    );

    if (!unlikeItem) {
      closeAnyOpenMenu();
      await sleep(jitter(400, 800));

      // If the button left the DOM or its label changed, the action succeeded
      // without a confirmation menu (direct toggle).
      const currentLabel = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
      const currentText  = (btn.innerText || '').trim().toLowerCase();
      const actionDone = !document.contains(btn) ||
        (!currentLabel.startsWith('liked') && !currentLabel.startsWith('following') &&
         !currentText.startsWith('liked')  && !currentText.startsWith('following'));

      if (actionDone) {
        state.processed++;
        const unlikedName = nameFromCard(btn);
        log(`[${state.processed}/${state.target}] Unliked/unfollowed page${unlikedName ? ` "${unlikedName}"` : ''} (direct toggle).`);
        pushProgress();
        return true;
      }

      state.skipped++;
      log(
        `Skipped — action option not found in menu (item ${state.processed + state.skipped}). ` +
        `Button label: "${(btn.getAttribute('aria-label') || btn.innerText || '').trim().substring(0, 80)}".`,
        'warn'
      );
      pushProgress();
      return true;
    }

    unlikeItem.dataset.fbCleanupTouched = '1';
    unlikeItem.click();
    await sleep(jitter(500, 900));

    // Clicking "Following" in the menu may open a sub-menu with "Unfollow".
    // Click it if present, then fall through to the confirm check.
    const unfollowSubItem = await waitFor(
      () => {
        const item = findMenuItemByText([...TEXT['unfollow'], ...TEXT['unlike-page']]) ||
                     findRoleButtonByText([...TEXT['unfollow'], ...TEXT['unlike-page']]);
        return item && !item.dataset.fbCleanupTouched ? item : null;
      },
      2000
    );
    if (unfollowSubItem) {
      unfollowSubItem.dataset.fbCleanupTouched = '1';
      unfollowSubItem.click();
      await sleep(jitter(400, 700));
    }

    const confirmBtn = await waitFor(() => findRoleButtonByText(TEXT.confirm), 1500);
    if (confirmBtn && !confirmBtn.dataset.fbCleanupTouched) {
      confirmBtn.dataset.fbCleanupTouched = '1';
      confirmBtn.click();
      await sleep(jitter(400, 700));
    }

    state.processed++;
    const unlikedName = nameFromCard(btn);
    const actionVerb = isFollowingBtn ? 'Unfollowed page' : 'Unliked page';
    log(`[${state.processed}/${state.target}] ${actionVerb}${unlikedName ? ` "${unlikedName}"` : ''} successfully.`);
    pushProgress();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Delete shared posts — works on /me/allactivity?category_key=SHARE
  // Each activity-log item has a three-dot menu. We open it, pick "Delete post"
  // or "Move to trash", then confirm the dialog if one appears.
  // ---------------------------------------------------------------------------
  // Dismiss Facebook's "Your Request Couldn't be Processed" error dialog, if present.
  async function dismissFBErrorDialog() {
    const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
    for (const d of dialogs) {
      const text = (d.innerText || '').toLowerCase();
      if (text.includes("couldn't be processed") || text.includes("problem with this request")) {
        const okBtn = Array.from(d.querySelectorAll('[role="button"], button'))
          .find((b) => /^(ok|close|dismiss)$/i.test((b.innerText || '').trim()));
        if (okBtn) { okBtn.click(); await sleep(600); }
        return true;
      }
    }
    return false;
  }

  // Returns the main content root — excludes nav/sidebar.
  function getMainRoot() {
    return document.querySelector('[role="main"]') || document.body || document;
  }

  // Find activity-log entry containers by anchoring to <time> elements.
  // Returns containers not yet hovered/processed.
  function findActivityLogEntries() {
    const root = getMainRoot();
    const seen = new Set();
    const entries = [];

    for (const time of root.querySelectorAll('time[datetime]')) {
      if (time.closest('[data-fbcleanup-entry]')) continue;
      // Walk up to find the smallest container that is a direct child of the
      // list/feed and contains exactly this timestamp (stops growing when the
      // next sibling also has a <time>).
      let node = time.parentElement;
      for (let d = 0; d < 12 && node && node !== root; d++) {
        if (seen.has(node)) break;
        const sibling = node.nextElementSibling;
        if (sibling && sibling.querySelector('time[datetime]')) {
          // node is one entry row
          seen.add(node);
          entries.push(node);
          break;
        }
        node = node.parentElement;
      }
    }
    return entries;
  }

  // Given an entry container, return the first untouched icon-only button
  // (the three-dot options button).
  function findButtonInEntry(container) {
    return Array.from(container.querySelectorAll('[role="button"], button'))
      .find((b) => {
        if (b.dataset.fbCleanupTouched) return false;
        const text = (b.innerText || '').trim();
        const rect = b.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && text.length < 5;
      }) || null;
  }

  // Hover over an element to reveal hover-only buttons Facebook hides by default.
  function hoverElement(el) {
    ['mouseover', 'mouseenter', 'mousemove'].forEach((type) => {
      try {
        el.dispatchEvent(new MouseEvent(type, {
          bubbles: true, cancelable: true, view: window,
          clientX: el.getBoundingClientRect().left + 5,
          clientY: el.getBoundingClientRect().top + 5
        }));
      } catch (_) {}
    });
  }

  // Find the options button for the next activity-log entry, revealing it via
  // hover if necessary. Returns null when no more entries are available.
  async function findNextActivityEntryButton() {
    const root = getMainRoot();

    // --- Pass 1: standard ARIA selectors (fast path, works if FB renders buttons eagerly) ---
    const standard = $all(SELECTORS.moreOptionsButton, root)
      .filter((b) => !b.dataset.fbCleanupTouched);
    if (standard.length > 0) {
      log(`[Diag] Standard selector matched ${standard.length} button(s).`);
      return standard[0];
    }

    // --- Pass 2: any aria-haspopup=menu element in main ---
    const popupBtns = Array.from(root.querySelectorAll('[aria-haspopup="menu"]'))
      .filter((b) => !b.dataset.fbCleanupTouched && (b.innerText || '').trim().length < 5);
    if (popupBtns.length > 0) {
      log(`[Diag] aria-haspopup selector matched ${popupBtns.length} button(s).`);
      return popupBtns[0];
    }

    // --- Pass 3: hover-to-reveal for each entry container ---
    const entries = findActivityLogEntries();
    log(`[Diag] Found ${entries.length} unprocessed activity-log entry container(s). ` +
        `Total [role="button"] in main: ${root.querySelectorAll('[role="button"]').length}.`);

    for (const entry of entries) {
      entry.dataset.fbcleanupEntry = '1';  // mark before hover so it's not revisited
      try { entry.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
      hoverElement(entry);
      await sleep(350);

      const btn = findButtonInEntry(entry) ||
        await waitFor(() => findButtonInEntry(entry), 1000, 80);

      if (btn) {
        log('[Diag] Revealed button via hover.');
        return btn;
      }

      // Log what buttons are inside for debugging if none found
      const allInEntry = Array.from(entry.querySelectorAll('[role="button"], button'));
      log(`[Diag] Entry hovered but no icon button found (${allInEntry.length} total btns inside).`);
    }

    return null;
  }

  // Scroll both the window and the activity log's own scrollable container.
  // Facebook's activity log lives inside a nested overflow:auto div — scrolling
  // only the window won't trigger its infinite-scroll loader.
  function scrollActivityLog(amount = 1000) {
    window.scrollBy(0, amount);
    // Also scroll any scrollable container inside [role="main"]
    const root = getMainRoot();
    const walker = root.querySelectorAll('*');
    for (const el of walker) {
      try {
        const s = window.getComputedStyle(el);
        if ((s.overflowY === 'auto' || s.overflowY === 'scroll') &&
            el.scrollHeight > el.clientHeight + 50) {
          el.scrollTop += amount;
        }
      } catch (_) {}
    }
  }

  // Click any "See more" / year-boundary expansion buttons that Facebook shows
  // between year groups in the activity log.
  function clickSeeMoreIfPresent() {
    const candidates = Array.from(document.querySelectorAll('[role="button"], button'))
      .filter((b) => {
        const t = (b.innerText || '').trim().toLowerCase();
        return (t === 'see more' || t === 'load more' || t === 'show more') &&
               !b.dataset.fbCleanupTouched;
      });
    if (candidates.length > 0) {
      candidates[0].dataset.fbCleanupTouched = '1';
      candidates[0].click();
      return true;
    }
    return false;
  }

  async function processOneDeleteSharedPost() {
    if (detectCheckpoint()) {
      log('Security checkpoint / CAPTCHA detected. Aborting run.', 'error');
      state.running = false;
      return false;
    }

    await dismissFBErrorDialog();

    let btn = await findNextActivityEntryButton();

    if (!btn) {
      // Retry with up to 4 scroll attempts before giving up — needed when
      // crossing year boundaries, which require multiple scroll steps to load.
      let attempts = 0;
      while (!btn && attempts < 4) {
        attempts++;
        log(`No entry buttons — scroll attempt ${attempts}/4…`, 'info');
        clickSeeMoreIfPresent();
        scrollActivityLog(1000);
        await sleep(jitter(2000, 3000));
        btn = await findNextActivityEntryButton();
      }
      if (!btn) {
        log('No more shared posts found after scrolling. Stopping.', 'info');
        return false;
      }
    }

    // Safety guard: the activity log mixes original posts and re-shares.
    // Only delete entries whose activity label says "shared a post/link/video…"
    // Walk UP from the button until we find a container whose text has a
    // substantive first line (> 15 chars) — that line is the activity label.
    // The immediate parent is usually a tiny actions div containing only
    // "View" and "⋮", so we must go higher.
    function getActivityLabel(startEl) {
      let node = startEl;
      for (let d = 0; d < 15 && node && node !== document.body; d++) {
        const lines = (node.innerText || '')
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length > 15);  // skip short tokens like "View", "Public", "⋮"
        if (lines.length > 0) return lines[0];
        node = node.parentElement;
      }
      return '';
    }

    const activityLabel = getActivityLabel(btn.closest('[data-fbcleanup-entry]') || btn.parentElement);
    const isShare = /shared (a |an )?(post|link|photo|video|reel|story|article|memory)/i.test(activityLabel) ||
                    /shared .{1,80}'s (post|photo|video|reel|link)/i.test(activityLabel);

    if (!isShare) {
      btn.dataset.fbCleanupTouched = '1';  // mark so we don't retry this button
      state.skipped++;
      log(`Skipped — not a re-share: "${activityLabel.substring(0, 80)}" (item ${state.processed + state.skipped}).`);
      pushProgress();
      return true;
    }

    btn.dataset.fbCleanupTouched = '1';
    try { btn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    await sleep(jitter(250, 500));
    btn.click();

    // Check for Facebook error dialog immediately after click.
    await sleep(600);
    const hadError = await dismissFBErrorDialog();
    if (hadError) {
      state.skipped++;
      log(`Skipped — Facebook returned an error on click (item ${state.processed + state.skipped}).`, 'warn');
      pushProgress();
      return true;
    }

    const deleteItem = await waitFor(
      () => findMenuItemByText(TEXT['delete-shared-post']),
      3000
    );

    if (!deleteItem) {
      state.skipped++;
      log(`Skipped — delete option not found in menu (item ${state.processed + state.skipped}).`, 'warn');
      closeAnyOpenMenu();
      await sleep(jitter(400, 800));
      pushProgress();
      return true;
    }

    deleteItem.dataset.fbCleanupTouched = '1';  // prevent re-finding this menu item as confirm
    deleteItem.click();
    await sleep(jitter(700, 1200));

    // Look for the confirm button INSIDE a dialog only — not in menu items.
    // The "Move to Trash?" dialog is a [role="dialog"] with a plain <button>.
    // Using findMenuItemByText here would re-find the already-clicked menu item.
    function findTrashConfirmBtn() {
      const lc = TEXT['delete-shared-post-confirm'].map((t) => t.toLowerCase());
      const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
      for (const d of dialogs) {
        for (const b of d.querySelectorAll('[role="button"], button')) {
          if (b.dataset.fbCleanupTouched) continue;
          const text = (b.innerText || '').trim().toLowerCase();
          if (text && lc.some((t) => text === t || text.includes(t))) return b;
        }
      }
      // Fallback if Facebook doesn't use [role="dialog"] wrapper
      return findRoleButtonByText(TEXT['delete-shared-post-confirm']);
    }

    const confirmBtn = await waitFor(
      () => {
        const b = findTrashConfirmBtn();
        return b && !b.dataset.fbCleanupTouched ? b : null;
      },
      4000
    );

    if (confirmBtn) {
      confirmBtn.dataset.fbCleanupTouched = '1';
      confirmBtn.click();
      await sleep(jitter(400, 800));
    }

    state.processed++;
    log(`[${state.processed}/${state.target}] Deleted shared post successfully.`);
    pushProgress();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Page guard — abort if the user is on the wrong page for the chosen mode
  // ---------------------------------------------------------------------------
  const MODE_REQUIRED_PATH = {
    // Use '/following' (with leading slash) so that the Friends tab URL
    // (/friends/?sk=following) does NOT match — only /me/following or
    // /[username]/following/ qualify.
    'unfollow':            ['/following'],
    'unfollow-page':       ['/following'],
    'unfollow-friend':     ['friends_all', 'friends/all'],
    'unfriend':            ['friends_all', 'friends/all'],
    'unlike-page':         ['/likes'],
    'cancel-sent':         ['from_request_type=sent_requests', 'friends/sent'],
    'decline-incoming':    ['friends/requests'],
    'leave-group':         ['/groups/categories/', '/groups/joins', 'category=joined'],
    'cancel-group-invite': [['/groups/', 'members']],
    'remove-group-added-by': [['/groups/', 'members']],
    'unban-member':        [['/groups/', 'members']],
    // Array-of-arrays: ALL parts in a sub-array must match (AND), outer array is OR
    'delete-shared-post':  [
      ['allactivity', 'managepostsphotosandvideos'],  // current FB activity log URL
      ['allactivity', 'category_key=share']           // old URL (kept as fallback)
    ]
  };

  const MODE_HINT_URL = {
    'unfollow':            '/me/following',
    'unfollow-page':       '/me/following',
    'unfollow-friend':     '/me/friends_all',
    'unfriend':            '/me/friends_all',
    'unlike-page':         '/me/likes',
    'cancel-sent':         '/friends/requests/?from_request_type=sent_requests',
    'decline-incoming':    '/friends/requests/',
    'leave-group':         '/groups/categories/?category=GYSJ',
    'cancel-group-invite': '/groups/[your-group]/members',
    'remove-group-added-by': '/groups/[your-group]/members',
    'unban-member':        '/groups/[your-group]/members',
    'delete-shared-post':  '/[your-profile]/allactivity?category_key=MANAGEPOSTSPHOTOSANDVIDEOS  (Profile → Activity Log → Posts → Your posts, photos and videos)'
  };

  function isCorrectPage(mode) {
    const required = MODE_REQUIRED_PATH[mode];
    if (!required) return true;
    const path = location.pathname.toLowerCase() + location.search.toLowerCase();
    // Each entry is either a plain string (OR condition) or a nested array (AND condition)
    return required.some((p) =>
      Array.isArray(p) ? p.every((part) => path.includes(part)) : path.includes(p)
    );
  }

  // ---------------------------------------------------------------------------
  // Run loop
  // ---------------------------------------------------------------------------
  async function runLoop(opts) {
    state.running = true;
    state.paused = false;
    state.mode = opts.mode;
    state.processed = 0;
    state.skipped = 0;
    state.target = opts.target;
    state.groupTypeFilter = opts.groupTypeFilter || 'all';
    state.groupAddedByFilter = opts.groupAddedByFilter || '';
    state.groupInviteListOpened = false;

    if (!isCorrectPage(opts.mode)) {
      const hint = MODE_HINT_URL[opts.mode] || '?';
      log(
        `Wrong page for mode "${opts.mode}". Navigate to facebook.com${hint} first.`,
        'error'
      );
      state.running = false;
      safeSend({ type: 'finished', processed: 0, skipped: 0 });
      return;
    }

    const startVerb = (MODE_VERB[opts.mode] || opts.mode).toLowerCase();
    log(
      `Run started — will ${startVerb} up to ${opts.target} items, ` +
      `delay ${opts.delayMin}-${opts.delayMax}ms`
    );

    const isFriendReq         = state.mode === 'cancel-sent' || state.mode === 'decline-incoming';
    // unfollow-page also uses processOneUnfollowFriend — the /following page exposes
    // a "Following" toggle button on each card; the three-dot button opens profile settings.
    const isUnfollowFriend    = state.mode === 'unfollow-friend' || state.mode === 'unfollow-page';
    const isUnlikePage        = state.mode === 'unlike-page';
    const isLeaveGroup        = state.mode === 'leave-group';
    const isCancelGroupInvite = state.mode === 'cancel-group-invite';
    const isRemoveGroupAddedBy = state.mode === 'remove-group-added-by';
    const isUnbanMember      = state.mode === 'unban-member';
    const isDeleteSharedPost  = state.mode === 'delete-shared-post';

    // On the friend-requests page FB hides sent requests behind a "View sent
    // requests" button. Click it once so the cancel buttons become visible.
    if (state.mode === 'cancel-sent') {
      const viewBtn = findRoleButtonByText(['view sent requests']);
      if (viewBtn) {
        log('Clicking "View sent requests" to expand the section…');
        viewBtn.click();
        await sleep(2000);
      }
    }

    // On the likes page, page cards are hidden behind a "Manage Likes" button.
    if (state.mode === 'unlike-page') {
      const mgBtn = findRoleButtonByText(['manage likes']);
      if (mgBtn) {
        log('Clicking "Manage Likes" to reveal page management controls…');
        mgBtn.click();
        await sleep(2500);
      }
    }

    while (state.running && state.processed < state.target) {
      while (state.paused && state.running) await sleep(400);
      if (!state.running) break;

      let cont;
      if (isFriendReq)              cont = await processOneFriendRequest();
      else if (isUnfollowFriend)    cont = await processOneUnfollowFriend();
      else if (isUnlikePage)        cont = await processOneUnlikePage();
      else if (isLeaveGroup)        cont = await processOneLeaveGroup();
      else if (isCancelGroupInvite) cont = await processOneCancelGroupInvite();
      else if (isRemoveGroupAddedBy) cont = await processOneRemoveGroupAddedBy();
      else if (isUnbanMember)       cont = await processOneUnbanMember();
      else if (isDeleteSharedPost)  cont = await processOneDeleteSharedPost();
      else                          cont = await processOne();

      if (!cont) break;
      if (!state.running) break;

      await sleep(jitter(opts.delayMin, opts.delayMax));
    }

    state.running = false;
    const doneVerb = MODE_VERB[state.mode] || state.mode;
    const total = state.processed + state.skipped;
    log(
      `Run finished — ${doneVerb}: ${state.processed} ✓` +
      (state.skipped > 0
        ? ` | Skipped: ${state.skipped} (menu option not found out of ${total} seen)`
        : '') +
      ` | Target was: ${state.target}.`
    );
    safeSend({ type: 'finished', processed: state.processed, skipped: state.skipped });
  }

  // ---------------------------------------------------------------------------
  // Inactive Friends Scan
  // State is persisted in chrome.storage.local so it survives page navigations.
  // Flow per session: collecting → scanning (one profile per page load) →
  //                   unfriending (one profile per page load) → idle
  // ---------------------------------------------------------------------------
  const INACTIVE_STATE_KEY = 'fbCleanup.inactiveState';

  async function getInactiveSt() {
    try {
      const r = await chrome.storage.local.get(INACTIVE_STATE_KEY);
      return r[INACTIVE_STATE_KEY] || { phase: 'idle' };
    } catch (_) { return { phase: 'idle' }; }
  }

  async function setInactiveSt(s) {
    try { await chrome.storage.local.set({ [INACTIVE_STATE_KEY]: s }); } catch (_) {}
  }

  // Find profile URLs from friend cards on /me/friends_all.
  function extractVisibleFriendUrls() {
    const urls = new Set();
    const EXCLUDED = /\/(groups|events|pages|friends|marketplace|gaming|watch|messages|login|notifications|settings|search|hashtag|stories|reels|photos|videos|about)\b/i;

    // Derive the current user's own profile path from the page URL.
    // e.g. "/simon.suum/friends_all/" → "/simon.suum"
    // Skip self-exclusion if the path is just "/me" (not yet redirected).
    const _mySlug = location.pathname.split('/').filter(Boolean)[0] || '';
    const myPath = (_mySlug && _mySlug !== 'me') ? '/' + _mySlug : null;

    function addProfileUrl(href) {
      try {
        const u = new URL(href);
        if (u.hostname !== location.hostname) return false;
        const p = u.pathname.replace(/\/$/, '');
        // Never add the current user's own profile
        if (myPath && p === myPath) return false;
        if (p === '/profile.php' && u.searchParams.has('id')) {
          urls.add(`${u.origin}/profile.php?id=${u.searchParams.get('id')}`);
          return true;
        }
        if (p.length > 1 && !EXCLUDED.test(p) && /^\/[^\/]+$/.test(p)) {
          urls.add(u.origin + p);
          return true;
        }
      } catch (_) {}
      return false;
    }

    // Strategy 1: find "Friends"/"Friend" action buttons and walk up to the
    // profile link. Stop as soon as the ancestor contains a bounded number of
    // links (≤ 6) — that's the card container, not a large section wrapper.
    const btns = Array.from(document.querySelectorAll('[role="button"]')).filter(b => {
      const t = (b.innerText || b.textContent || '').trim().toLowerCase();
      const l = (b.getAttribute('aria-label') || '').trim().toLowerCase();
      return t === 'friends' || t === 'friend'
        || l === 'friends' || l === 'friend'
        || l.startsWith('friends') || l.startsWith('friend ');
    });
    for (const btn of btns) {
      let node = btn.parentElement;
      for (let d = 0; d < 10 && node && node !== document.body; d++) {
        const links = node.querySelectorAll('a[href]');
        // A friend card has very few links; a section wrapper has many — skip it.
        if (links.length >= 1 && links.length <= 6) {
          for (const link of links) {
            if (addProfileUrl(link.href)) break;
          }
          break;
        }
        node = node.parentElement;
      }
    }

    // Strategy 2: if strategy 1 found nothing, scan list/listitem containers
    // that hold a profile link + an img (typical friend-card shape).
    if (urls.size === 0) {
      const containers = Array.from(
        document.querySelectorAll('[role="listitem"], li')
      );
      for (const c of containers) {
        if (!c.querySelector('img')) continue;
        for (const a of c.querySelectorAll('a[href]')) {
          if (addProfileUrl(a.href)) break;
        }
      }
    }

    // Strategy 3: last resort — any <a> on this page whose href looks like a
    // profile URL, provided it sits alongside an <img> in the same ancestor.
    if (urls.size === 0) {
      document.querySelectorAll('a[href]').forEach(a => {
        try {
          const u = new URL(a.href);
          if (u.hostname !== location.hostname) return;
          const p = u.pathname.replace(/\/$/, '');
          const isProfile = (p === '/profile.php' && u.searchParams.has('id'))
            || (p.length > 1 && !EXCLUDED.test(p) && /^\/[^\/]+$/.test(p));
          if (!isProfile) return;
          // Only include if there's an image nearby (avatar = friend card).
          let node = a.parentElement;
          for (let d = 0; d < 6 && node && node !== document.body; d++) {
            if (node.querySelector('img')) { addProfileUrl(a.href); return; }
            node = node.parentElement;
          }
        } catch (_) {}
      });
    }

    return Array.from(urls);
  }

  // Return the most recent visible post date on the current profile page, or
  // null if none found (private profile, no posts, etc.).
  function findMostRecentPostDate() {
    let best = null;
    document.querySelectorAll('time[datetime]').forEach(el => {
      try {
        const d = new Date(el.getAttribute('datetime'));
        if (!isNaN(d) && (!best || d > best)) best = d;
      } catch (_) {}
    });
    document.querySelectorAll('[data-utime]').forEach(el => {
      try {
        const d = new Date(+el.getAttribute('data-utime') * 1000);
        if (!isNaN(d) && (!best || d > best)) best = d;
      } catch (_) {}
    });
    return best;
  }

  // Unfriend whoever's profile is currently open.
  async function unfriendCurrentProfile() {
    const btn = Array.from(document.querySelectorAll('[role="button"]')).find(b => {
      const t = (b.innerText || '').trim().toLowerCase();
      const l = (b.getAttribute('aria-label') || '').trim().toLowerCase();
      return t === 'friends' || l.startsWith('friends');
    });
    if (!btn) { log('No "Friends" button on profile.', 'warn'); return false; }

    btn.click();
    await sleep(jitter(800, 1300));

    const item = await waitFor(() => findMenuItemByText(TEXT.unfriend) || findRoleButtonByText(TEXT.unfriend), 3000);
    if (!item) { closeAnyOpenMenu(); log('No "Unfriend" option found.', 'warn'); return false; }

    item.click();
    await sleep(jitter(600, 1000));

    const confirmBtn = await waitFor(() => findRoleButtonByText(TEXT.confirm), 2500);
    if (confirmBtn && !confirmBtn.dataset.fbCleanupTouched) {
      confirmBtn.dataset.fbCleanupTouched = '1';
      confirmBtn.click();
      await sleep(jitter(400, 700));
    }
    return true;
  }

  // Phase 1: scroll /me/friends_all collecting profile URLs, then navigate to first.
  async function runInactiveCollect(data) {
    if (!location.pathname.toLowerCase().includes('friends')) {
      log('Inactive scan: navigate to /me/friends_all first.', 'error');
      await setInactiveSt({ phase: 'idle' });
      safeSend({ type: 'inactiveDone', reason: 'wrong-page' });
      return;
    }

    log('Inactive scan: collecting friend profile URLs…');
    const collected = new Set(data.friendUrls || []);
    let stalled = 0;

    while (stalled < 4) {
      const prev = collected.size;
      extractVisibleFriendUrls().forEach(u => collected.add(u));
      stalled = collected.size === prev ? stalled + 1 : 0;
      safeSend({ type: 'inactiveCollect', count: collected.size });
      log(`Collecting… ${collected.size} friends found.`);
      window.scrollBy(0, 1000);
      await sleep(jitter(1500, 2500));
      const check = await getInactiveSt();
      if (check.phase === 'idle') { log('Inactive scan stopped.'); return; }
    }

    const friendUrls = Array.from(collected);
    log(`Collection done: ${friendUrls.length} friends to scan.`);

    if (!friendUrls.length) {
      log('No friends found. Make sure you are on /me/friends_all.', 'error');
      await setInactiveSt({ phase: 'idle' });
      safeSend({ type: 'inactiveDone', reason: 'no-friends' });
      return;
    }

    const cutoffDate = data.cutoffDate || new Date(Date.now() - 2 * 365.25 * 24 * 3600 * 1000).toISOString();
    const next = { phase: 'scanning', friendUrls, currentScanIndex: 0, inactiveFriends: [], cutoffDate, navAttempted: 0 };
    await setInactiveSt(next);
    await sleep(800);
    location.href = friendUrls[0];
  }

  // Phase 2: on a friend's profile — check last post date, then advance.
  async function runInactiveScan(data) {
    const { friendUrls, currentScanIndex: idx, inactiveFriends, cutoffDate } = data;

    if (idx >= friendUrls.length) {
      log(`Scan complete: ${inactiveFriends.length} inactive of ${friendUrls.length} scanned.`);
      await setInactiveSt({ ...data, phase: 'done' });
      safeSend({ type: 'inactiveScanComplete', inactiveFriends, total: friendUrls.length });
      return;
    }

    try {
      const exp = new URL(friendUrls[idx]).pathname;
      if (!location.pathname.startsWith(exp)) {
        if (data.navAttempted === idx) {
          // Already navigated to this URL but landed elsewhere (redirect) — skip this friend.
          log(`Skipping friend #${idx + 1} — URL redirected (${friendUrls[idx]}).`, 'warn');
          const nextIdx = idx + 1;
          const nextState = { ...data, currentScanIndex: nextIdx, navAttempted: nextIdx };
          await setInactiveSt(nextState);
          safeSend({ type: 'inactiveScanProgress', current: nextIdx, total: friendUrls.length, inactiveCount: inactiveFriends.length });
          if (nextIdx < friendUrls.length) {
            location.href = friendUrls[nextIdx];
          } else {
            await setInactiveSt({ ...nextState, phase: 'done' });
            safeSend({ type: 'inactiveScanComplete', inactiveFriends, total: friendUrls.length });
          }
        } else {
          await setInactiveSt({ ...data, navAttempted: idx });
          location.href = friendUrls[idx];
        }
        return;
      }
    } catch (_) {}

    await sleep(2500);

    const name = document.title.replace(/\s*[|\-–]\s*Facebook\s*$/i, '').trim() || friendUrls[idx];
    const latest = findMostRecentPostDate();
    const cutoff = new Date(cutoffDate);
    let isInactive = false;
    let lastPost = 'unknown';

    if (!latest) {
      log(`"${name}" — no dates visible (private?), skipping.`, 'warn');
    } else {
      lastPost = latest.toLocaleDateString();
      isInactive = latest < cutoff;
      log(isInactive
        ? `Inactive: "${name}" — last post: ${lastPost}`
        : `Active: "${name}" — last post: ${lastPost}`);
    }

    const newInactive = isInactive
      ? [...inactiveFriends, { name, url: friendUrls[idx], lastPost }]
      : inactiveFriends;
    const nextIdx = idx + 1;

    // Check if user clicked Stop before saving progress or navigating.
    const stopCheck = await getInactiveSt();
    if (!stopCheck || stopCheck.phase === 'idle') {
      log('Inactive scan stopped.');
      return;
    }

    const nextState = { ...data, currentScanIndex: nextIdx, inactiveFriends: newInactive, navAttempted: nextIdx };
    await setInactiveSt(nextState);
    safeSend({ type: 'inactiveScanProgress', current: nextIdx, total: friendUrls.length, inactiveCount: newInactive.length });
    await sleep(jitter(1200, 2200));

    // Check again after the delay in case Stop was clicked during sleep.
    const stopCheck2 = await getInactiveSt();
    if (!stopCheck2 || stopCheck2.phase === 'idle') {
      log('Inactive scan stopped.');
      return;
    }

    if (nextIdx < friendUrls.length) {
      location.href = friendUrls[nextIdx];
    } else {
      log(`Scan complete: ${newInactive.length} inactive friends found.`);
      await setInactiveSt({ ...nextState, phase: 'done' });
      safeSend({ type: 'inactiveScanComplete', inactiveFriends: newInactive, total: friendUrls.length });
    }
  }

  // Phase 3: on each inactive friend's profile — unfriend them.
  async function runInactiveUnfriend(data) {
    const { inactiveFriends, currentUnfriendIndex: idx = 0 } = data;

    if (idx >= inactiveFriends.length) {
      log(`Done! Unfriended all ${inactiveFriends.length} inactive friends.`);
      await setInactiveSt({ phase: 'idle' });
      safeSend({ type: 'inactiveUnfriendComplete', total: inactiveFriends.length });
      return;
    }

    const target = inactiveFriends[idx];
    try {
      const exp = new URL(target.url).pathname;
      if (!location.pathname.startsWith(exp)) {
        if (data.unfriendNavAttempted === idx) {
          // Already navigated here but got redirected — skip this entry.
          log(`Skipping unfriend #${idx + 1} "${target.name}" — URL redirected.`, 'warn');
          const nextIdx = idx + 1;
          await setInactiveSt({ ...data, currentUnfriendIndex: nextIdx, unfriendNavAttempted: nextIdx });
          safeSend({ type: 'inactiveUnfriendProgress', current: nextIdx, total: inactiveFriends.length });
          if (nextIdx < inactiveFriends.length) {
            location.href = inactiveFriends[nextIdx].url;
          } else {
            await setInactiveSt({ phase: 'idle' });
            safeSend({ type: 'inactiveUnfriendComplete', total: inactiveFriends.length });
          }
        } else {
          await setInactiveSt({ ...data, unfriendNavAttempted: idx });
          location.href = target.url;
        }
        return;
      }
    } catch (_) {}

    await sleep(2500);

    const ok = await unfriendCurrentProfile();
    log(ok
      ? `[${idx + 1}/${inactiveFriends.length}] Unfriended "${target.name}" (last post: ${target.lastPost}).`
      : `Skipped "${target.name}" — could not unfriend.`,
      ok ? 'info' : 'warn');

    const nextIdx = idx + 1;

    const stopCheck = await getInactiveSt();
    if (!stopCheck || stopCheck.phase === 'idle') { log('Unfriend stopped.'); return; }

    await setInactiveSt({ ...data, currentUnfriendIndex: nextIdx, unfriendNavAttempted: nextIdx });
    safeSend({ type: 'inactiveUnfriendProgress', current: nextIdx, total: inactiveFriends.length });
    await sleep(jitter(2000, 3500));

    const stopCheck2 = await getInactiveSt();
    if (!stopCheck2 || stopCheck2.phase === 'idle') { log('Unfriend stopped.'); return; }

    if (nextIdx < inactiveFriends.length) {
      location.href = inactiveFriends[nextIdx].url;
    } else {
      log(`Done! Processed all ${inactiveFriends.length} inactive friends.`);
      await setInactiveSt({ phase: 'idle' });
      safeSend({ type: 'inactiveUnfriendComplete', total: inactiveFriends.length });
    }
  }

  // Called on every page load — resumes an in-progress inactive scan within the same browser session.
  // sessionStorage is cleared when Chrome closes, so this does NOT auto-resume after a browser restart.
  async function continueInactiveScan() {
    if (state.running) return;
    if (!sessionStorage.getItem('fbCleanup.inactiveSession')) return;
    const data = await getInactiveSt();
    if (!data || data.phase === 'idle' || data.phase === 'done') return;
    if (data.phase === 'collecting')  await runInactiveCollect(data);
    if (data.phase === 'scanning')    await runInactiveScan(data);
    if (data.phase === 'unfriending') await runInactiveUnfriend(data);
  }

  // ---------------------------------------------------------------------------
  // Unfollow via profile-page navigation
  // Used when the /following page no longer opens three-dot dropdown menus.
  // Collects profile links from the following list, navigates to each profile,
  // and clicks Following/Friends → Unfollow there. State persists across
  // page navigations via chrome.storage so the run survives tab reloads.
  // ---------------------------------------------------------------------------
  const UNFOLLOW_NAV_KEY = 'fbCleanup.unfollowNav';

  async function getUnfollowNavSt() {
    try {
      const r = await chrome.storage.local.get(UNFOLLOW_NAV_KEY);
      return r[UNFOLLOW_NAV_KEY] || { phase: 'idle' };
    } catch (_) { return { phase: 'idle' }; }
  }

  async function setUnfollowNavSt(s) {
    try { await chrome.storage.local.set({ [UNFOLLOW_NAV_KEY]: s }); } catch (_) {}
  }

  // Extract unique profile/page URLs from the current /following page.
  // Marks each processed anchor so repeated calls only return newly found links.
  // Excludes the current user's own profile subpages (e.g. /simon.suum/*).
  function extractFollowingProfileUrls() {
    const seen = new Set();
    const results = [];
    const excludeRx = /^\/(events|marketplace|home|notifications|messages|gaming|watch|pages\/create|stories|privacy|settings|help|login|ads|business|fundraisers|memories|bookmarks|saved|search|hashtag|live|reels|friends(?:\/|$)|groups(?:\/categories|\/feed|$)|photo(?:\/|$)|videos?(?:\/|$))/i;
    // Sub-pages of profile/page URLs that appear as links on the following list
    // (e.g. /username/friends_mutual, /username/about). We only want the root slug.
    const subPageRx = /\/(friends_mutual|friends|about|photos|videos|posts|reels|reviews|community|events|offers|mentions|map|services|followers|following)(?:\/|$)/i;

    // Derive the current profile's own base URL (e.g. /simon.suum) so we can
    // exclude all self-links like /simon.suum/followers, /simon.suum/, etc.
    const selfSlug = location.pathname.split('/').filter(Boolean)[0] || '';
    const selfBase = selfSlug ? 'https://www.facebook.com/' + selfSlug : null;

    const root = document.querySelector('[role="main"]') || document.body;

    for (const a of root.querySelectorAll('a[href]')) {
      if (a.dataset.fbCleanupCollected) continue;
      let clean;
      try {
        const u = new URL(a.href);
        if (!u.hostname.includes('facebook.com')) continue;
        const p = u.pathname.replace(/\/$/, '');
        if (!p || p.length < 2) continue;
        if (excludeRx.test(p)) continue;
        if (subPageRx.test(p)) continue;
        if (u.search && !u.pathname.includes('profile.php')) continue;
        clean = 'https://www.facebook.com' + p;
      } catch (_) { continue; }
      // Skip own-profile links (e.g. /simon.suum, /simon.suum/following, etc.)
      if (selfBase && clean.startsWith(selfBase)) continue;
      if (seen.has(clean)) continue;
      seen.add(clean);
      a.dataset.fbCleanupCollected = '1';
      results.push(clean);
    }
    return results;
  }

  // Dispatch a realistic mouse-event sequence so React's synthetic event system
  // registers the interaction. Plain .click() is often swallowed by React dialogs.
  function reactClick(el) {
    try { el.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width  / 2;
    const cy = rect.top  + rect.height / 2;
    const opts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy };
    ['pointerover', 'mouseover', 'pointermove', 'mousemove',
     'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((type) => {
      el.dispatchEvent(new MouseEvent(type, opts));
    });
  }

  // Handle the "Follow settings" dialog that Facebook shows when clicking "Following"
  // on a Page. Instead of a dropdown menu, it opens a dialog with radio buttons
  // (Default / Favorites / Unfollow) and an Update button.
  async function handleFollowSettingsDialog() {
    const dialogs = document.querySelectorAll('[role="dialog"]');
    for (const dialog of dialogs) {
      const dialogText = (dialog.innerText || '').toLowerCase();
      if (!dialogText.includes('follow')) continue;

      log('[Diag] Follow settings dialog detected.');

      // Find the Unfollow radio option inside the dialog
      let unfollowOpt = Array.from(dialog.querySelectorAll('[role="radio"], input[type="radio"]'))
        .find((r) => {
          const label = (r.getAttribute('aria-label') || '').toLowerCase();
          const text  = (r.innerText || '').toLowerCase();
          const parentText = (r.closest('label, [role="listitem"]')?.innerText || '').toLowerCase();
          return label.includes('unfollow') || text.includes('unfollow') || parentText.includes('unfollow');
        });

      if (!unfollowOpt) {
        // Fallback: a clickable row whose first line is exactly "Unfollow"
        for (const el of dialog.querySelectorAll('[role="listitem"], label, div')) {
          const firstLine = (el.innerText || '').split('\n')[0].trim().toLowerCase();
          if (firstLine === 'unfollow') { unfollowOpt = el; break; }
        }
      }

      if (!unfollowOpt) {
        log(`[Diag] No Unfollow radio found. Dialog text: "${dialogText.substring(0, 80)}"`, 'warn');
        continue;
      }

      const beforeCheck = unfollowOpt.getAttribute('aria-checked');
      // Re-find the Unfollow target by locating the "Unfollow" TEXT node and
      // walking up — this avoids mis-clicking "Default" because all radios
      // share the same container and innerText includes all option labels.
      let clickTarget = unfollowOpt; // fallback to what we already found
      for (const el of dialog.querySelectorAll('*')) {
        const direct = Array.from(el.childNodes)
          .filter((n) => n.nodeType === Node.TEXT_NODE)
          .map((n) => n.textContent.trim().toLowerCase())
          .join('');
        if (direct !== 'unfollow') continue;
        // Walk up to nearest interactive ancestor inside the dialog
        let node = el;
        for (let d = 0; d < 8 && node && node !== dialog; d++) {
          const role = (node.getAttribute('role') || '').toLowerCase();
          const tag  = (node.tagName || '').toLowerCase();
          if (role === 'radio' || role === 'option' || role === 'listitem' || tag === 'label') {
            clickTarget = node; break;
          }
          node = node.parentElement;
        }
        break;
      }

      log(`[Diag] Click target tag="${clickTarget.tagName}" role="${clickTarget.getAttribute('role')}" aria-checked="${clickTarget.getAttribute('aria-checked')}"`);

      // Strategy 1: click the precise target element
      reactClick(clickTarget);
      await sleep(400);
      let afterCheck = (clickTarget.getAttribute('aria-checked') ||
                        unfollowOpt.getAttribute('aria-checked') || '');
      log(`[Diag] After strategy 1 (text-anchor): aria-checked="${afterCheck}"`);

      // Strategy 2: click the parent listitem/row
      if (afterCheck !== 'true') {
        const row = clickTarget.closest('[role="listitem"]') ||
                    clickTarget.closest('label') ||
                    clickTarget.parentElement;
        if (row && row !== clickTarget) { reactClick(row); await sleep(400); }
        afterCheck = unfollowOpt.getAttribute('aria-checked') || '';
        log(`[Diag] After strategy 2 (parent row): aria-checked="${afterCheck}"`);
      }

      // Strategy 3: hidden <input type="radio"> — set checked via native setter.
      // IMPORTANT: find the radio specifically within the Unfollow option's container,
      // not just "any unchecked radio" (which would pick Favorites before Unfollow).
      if (afterCheck !== 'true') {
        let inp = null;
        // Primary: look for a radio input inside the clickTarget's own container
        const optContainer = clickTarget.closest('[role="listitem"]') ||
                             clickTarget.closest('label') ||
                             clickTarget;
        inp = optContainer.querySelector('input[type="radio"]');
        // Fallback: match by position (e.g. 3rd listitem → 3rd radio input)
        if (!inp) {
          const allContainers = Array.from(dialog.querySelectorAll('[role="listitem"], label'));
          const allRadios     = Array.from(dialog.querySelectorAll('input[type="radio"]'));
          const pos = allContainers.findIndex((c) => c === optContainer || c.contains(clickTarget));
          if (pos >= 0 && allRadios[pos]) inp = allRadios[pos];
        }
        if (inp && !inp.checked) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')
            .set.call(inp, true);
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          inp.dispatchEvent(new Event('input',  { bubbles: true }));
          await sleep(400);
          // Accept either aria-checked='true' OR inp.checked being true
          afterCheck = (clickTarget.getAttribute('aria-checked') ||
                        unfollowOpt.getAttribute('aria-checked') ||
                        (inp.checked ? 'true' : '') || '');
          log(`[Diag] After strategy 3 (input setter): aria-checked="${afterCheck}", inp.checked=${inp.checked}`);
        }
      }

      if (afterCheck !== 'true') {
        log('[Diag] Radio did not change — closing dialog without saving.', 'warn');
        const cancelBtn = Array.from(dialog.querySelectorAll('[role="button"], button'))
          .find((b) => (b.innerText || '').trim().toLowerCase() === 'cancel');
        if (cancelBtn) reactClick(cancelBtn);
        continue;
      }

      // Use waitFor — the Update button can take a moment to become interactive
      // after the radio selection animates. Try for up to 3 s.
      const updateBtn = await waitFor(() => {
        return Array.from(dialog.querySelectorAll('[role="button"], button'))
          .find((b) => {
            const text  = (b.innerText || '').trim().toLowerCase();
            const label = (b.getAttribute('aria-label') || '').toLowerCase();
            return text === 'update' || (text.length < 20 && text.includes('update')) || label === 'update';
          });
      }, 3000, 150);

      if (updateBtn) {
        const btnText = (updateBtn.innerText || '').trim();
        log(`[Diag] Clicking Update button (text="${btnText}")…`);
        reactClick(updateBtn);
        await sleep(jitter(800, 1200));

        const stillOpen = document.contains(dialog) && dialog.offsetHeight > 0;
        log(`[Diag] Dialog still open after Update: ${stillOpen}`);
        if (stillOpen) {
          // Try once more — the first click may have been a no-op if React hadn't
          // committed the radio-selection state yet.
          reactClick(updateBtn);
          await sleep(jitter(800, 1200));
          const stillOpen2 = document.contains(dialog) && dialog.offsetHeight > 0;
          log(`[Diag] Dialog still open after 2nd Update click: ${stillOpen2}`);
          if (stillOpen2) {
            // Dialog refused both clicks — don't count this as processed.
            const cancelBtn = Array.from(dialog.querySelectorAll('[role="button"], button'))
              .find((b) => (b.innerText || '').trim().toLowerCase() === 'cancel');
            if (cancelBtn) reactClick(cancelBtn);
            log('[Diag] Update rejected — closing dialog, will count as skipped.', 'warn');
            continue;
          }
        }
        return true;
      }
      log('Follow settings dialog: Unfollow selected but Update button not found.', 'warn');
    }
    return false;
  }

  // Phase 1 (on /following page): scroll to load cards and collect profile URLs.
  async function runUnfollowNavCollect(data) {
    const { target } = data;
    const collected = new Set(data.profileUrls || []);
    let stalled = 0;
    let scrolls = 0;
    const MAX_SCROLLS = 15;

    log(`Collecting profile URLs from following page (need ${target})…`);

    while (stalled < 5 && scrolls < MAX_SCROLLS) {
      const prev = collected.size;
      extractFollowingProfileUrls().forEach((u) => collected.add(u));
      stalled = collected.size === prev ? stalled + 1 : 0;
      scrolls++;
      log(`Collected ${collected.size} profile URLs (scroll ${scrolls}/${MAX_SCROLLS}, stall ${stalled}/5)…`);
      if (collected.size >= target) break;
      window.scrollBy(0, 1200);
      await sleep(jitter(1800, 2800));
      const check = await getUnfollowNavSt();
      if (check.phase === 'idle') { log('Unfollow-page nav stopped.'); return; }
    }

    const profileUrls = Array.from(collected);
    if (!profileUrls.length) {
      log('No profile URLs found on following page. Make sure the list is visible.', 'error');
      await setUnfollowNavSt({ phase: 'idle' });
      safeSend({ type: 'finished', processed: 0, skipped: 0 });
      state.running = false;
      return;
    }

    log(`Collected ${profileUrls.length} profile URLs. Starting unfollow navigation…`);
    const next = {
      phase: 'unfollowing',
      profileUrls,
      currentIndex: 0,
      processed: 0,
      skipped: 0,
      target,
      returnUrl: 'https://www.facebook.com' + location.pathname
    };
    await setUnfollowNavSt(next);
    await sleep(500);
    location.href = profileUrls[0];
  }

  // Phase 2 (on a profile/page): click Following/Friends/Liked → Unfollow.
  async function runUnfollowNavProfile(data) {
    const { profileUrls, currentIndex: idx, processed, skipped, target, returnUrl } = data;

    if (idx >= profileUrls.length || processed >= target) {
      log(`Unfollow-page nav complete: ${processed} unfollowed, ${skipped} skipped.`);
      await setUnfollowNavSt({ phase: 'idle' });
      safeSend({ type: 'finished', processed, skipped });
      state.running = false;
      location.href = returnUrl || 'https://www.facebook.com/me/following';
      return;
    }

    await sleep(2500);

    const advance = async (newProcessed, newSkipped) => {
      // Check if Stop was pressed before writing state — prevents the race where
      // advance() overwrites the idle phase the popup just wrote to storage.
      const currentSt = await getUnfollowNavSt();
      if (!currentSt || currentSt.phase === 'idle') {
        log('Stop detected in advance() — halting navigation.');
        state.running = false;
        safeSend({ type: 'finished', processed: newProcessed, skipped: newSkipped });
        return;
      }

      const nextIdx = idx + 1;
      const next = { ...data, currentIndex: nextIdx, processed: newProcessed, skipped: newSkipped };
      await setUnfollowNavSt(next);
      await sleep(300);
      safeSend({ type: 'progress', processed: newProcessed, skipped: newSkipped, target });
      await sleep(jitter(1200, 2200));

      // Final stop check before navigating away
      const afterSt = await getUnfollowNavSt();
      if (!afterSt || afterSt.phase === 'idle') {
        log('Stop detected before navigation — halting.');
        state.running = false;
        safeSend({ type: 'finished', processed: newProcessed, skipped: newSkipped });
        return;
      }

      if (nextIdx < profileUrls.length && newProcessed < target) {
        location.href = profileUrls[nextIdx];
      } else {
        log(`Unfollow-page nav complete: ${newProcessed} unfollowed, ${newSkipped} skipped.`);
        await setUnfollowNavSt({ phase: 'idle' });
        await sleep(300);
        safeSend({ type: 'finished', processed: newProcessed, skipped: newSkipped });
        state.running = false;
        location.href = returnUrl || 'https://www.facebook.com/me/following';
      }
    };

    const url = profileUrls[idx];
    // Verify we are on the expected profile page. If FB redirected us somewhere
    // else, skip this entry rather than looping — re-navigating would just loop.
    try {
      const expSlug = new URL(url).pathname.split('/').filter(Boolean)[0] || '';
      const curPath = location.pathname;
      if (expSlug && !curPath.includes('/' + expSlug)) {
        log(`Skipped (idx ${idx}) — landed on wrong page (expected /${expSlug}, got ${curPath}).`, 'warn');
        await advance(processed, skipped + 1);
        return;
      }
    } catch (_) {}

    const name = document.title.replace(/\s*[|\-–]\s*Facebook\s*$/i, '').trim() || url;

    // Find the button to click (Following / Friends / Liked) on this profile page.
    const profileRoot = document.querySelector('[role="main"]') || document.body;
    const followBtn = Array.from(profileRoot.querySelectorAll('[role="button"], button')).find((b) => {
      const label = (b.getAttribute('aria-label') || '').trim().toLowerCase();
      const text  = (b.innerText || '').trim().toLowerCase();
      return text.startsWith('following') || label.startsWith('following') ||
             text.startsWith('friends')   || label.startsWith('friends') ||
             text.startsWith('liked')     || label.startsWith('liked');
    });

    if (!followBtn) {
      log(`Skipped "${name}" — no Following/Friends/Liked button on profile.`, 'warn');
      await advance(processed, skipped + 1);
      return;
    }

    reactClick(followBtn);
    await sleep(jitter(1000, 1800));

    const unfollowItem = await waitFor(() => {
      const item = findMenuItemByText(TEXT.unfollow) || findRoleButtonByText(TEXT.unfollow);
      return item && !item.dataset.fbCleanupTouched ? item : null;
    }, 4500);

    if (!unfollowItem) {
      // Facebook Pages open a "Follow settings" dialog (radio buttons) instead of a
      // dropdown menu. Try that before falling back to skip.
      const dialogHandled = await handleFollowSettingsDialog();
      if (dialogHandled) {
        const newProcessed = processed + 1;
        log(`[${newProcessed}/${target}] Unfollowed page "${name}" via Follow settings dialog.`);
        await advance(newProcessed, skipped);
        return;
      }

      // Log visible menu items to diagnose why Unfollow wasn't found
      const visibleItems = $all(SELECTORS.menuItem)
        .map((i) => (i.innerText || '').trim().substring(0, 30))
        .filter(Boolean).slice(0, 8);
      const visibleBtns = Array.from(document.querySelectorAll('[role="dialog"] [role="button"], [role="dialog"] button'))
        .map((b) => (b.innerText || '').trim().substring(0, 20))
        .filter(Boolean).slice(0, 5);

      closeAnyOpenMenu();
      const btnLabel = (followBtn.getAttribute('aria-label') || followBtn.innerText || '').trim().substring(0, 50);
      log(`Skipped "${name}" — Unfollow not found. Button: "${btnLabel}" | Menu items: [${visibleItems.join(' / ')}] | Dialog btns: [${visibleBtns.join(' / ')}]`, 'warn');
      await advance(processed, skipped + 1);
      return;
    }

    unfollowItem.dataset.fbCleanupTouched = '1';
    reactClick(unfollowItem);
    await sleep(jitter(600, 1000));

    const newProcessed = processed + 1;
    log(`[${newProcessed}/${target}] Unfollowed page "${name}" via profile page.`);
    await advance(newProcessed, skipped);
  }

  // Auto-resume unfollow-nav on every page load (mirrors continueInactiveScan).
  async function continueUnfollowNav() {
    if (state.running) return;
    const data = await getUnfollowNavSt();
    if (!data || data.phase === 'idle') return;
    log(`Resuming unfollow-page nav (phase: ${data.phase}, index: ${data.currentIndex || 0})…`);
    state.running = true;
    if (data.phase === 'collecting')  await runUnfollowNavCollect(data);
    if (data.phase === 'unfollowing') await runUnfollowNavProfile(data);
    state.running = false;
  }

  // ---------------------------------------------------------------------------
  // Message handler
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg && msg.type) {
      case 'start':
        if (state.running) { sendResponse({ ok: false, reason: 'already running' }); break; }
        if (msg.opts.mode === 'unfollow-page') {
          // Three-dot menus on /following no longer open — navigate to each profile instead.
          (async () => {
            if (!location.pathname.toLowerCase().includes('/following')) {
              log(`Wrong page for unfollow-page. Navigate to your /following page first.`, 'error');
              safeSend({ type: 'finished', processed: 0, skipped: 0 });
              return;
            }
            const st = {
              phase: 'collecting',
              profileUrls: [],
              currentIndex: 0,
              processed: 0,
              skipped: 0,
              target: msg.opts.target || 50,
              returnUrl: 'https://www.facebook.com' + location.pathname
            };
            state.running = true;
            state.target = st.target;
            state.processed = 0;
            state.skipped = 0;
            await setUnfollowNavSt(st);
            await runUnfollowNavCollect(st);
            state.running = false;
          })();
          sendResponse({ ok: true });
          break;
        }
        runLoop(msg.opts);
        sendResponse({ ok: true });
        break;
      case 'stop':
        state.running = false;
        state.paused = false;
        setUnfollowNavSt({ phase: 'idle' }).then(() => sendResponse({ ok: true }));
        break;
      case 'pause':
        state.paused = true;
        sendResponse({ ok: true });
        break;
      case 'resume':
        state.paused = false;
        sendResponse({ ok: true });
        break;
      case 'status':
        sendResponse({
          running: state.running,
          paused: state.paused,
          processed: state.processed,
          skipped: state.skipped,
          target: state.target,
          mode: state.mode
        });
        break;
      case 'getLog':
        sendResponse({ log: state.log });
        break;
      case 'clearLog':
        state.log = [];
        sendResponse({ ok: true });
        break;
      case 'ping':
        sendResponse({ ok: true, loaded: true });
        break;
      case 'startInactiveScan':
        (async () => {
          const years = msg.years || 2;
          const init = {
            phase: 'collecting', friendUrls: [], currentScanIndex: 0,
            inactiveFriends: [], currentUnfriendIndex: 0,
            cutoffDate: new Date(Date.now() - years * 365.25 * 24 * 3600 * 1000).toISOString()
          };
          await setInactiveSt(init);
          try { sessionStorage.setItem('fbCleanup.inactiveSession', '1'); } catch (_) {}
          runInactiveCollect(init);
          sendResponse({ ok: true });
        })();
        break;
      case 'startInactiveUnfriend':
        (async () => {
          const s = await getInactiveSt();
          if (!s || s.phase !== 'done' || !s.inactiveFriends?.length) {
            sendResponse({ ok: false, reason: 'no-results' });
            return;
          }
          const next = { ...s, phase: 'unfriending', currentUnfriendIndex: 0 };
          await setInactiveSt(next);
          runInactiveUnfriend(next);
          sendResponse({ ok: true });
        })();
        break;
      case 'stopInactiveScan':
        (async () => {
          await setInactiveSt({ phase: 'idle' });
          try { sessionStorage.removeItem('fbCleanup.inactiveSession'); } catch (_) {}
          sendResponse({ ok: true });
        })();
        break;
      case 'getInactiveState':
        getInactiveSt().then(s => sendResponse(s));
        break;
      default:
        sendResponse({ ok: false, reason: 'unknown message' });
    }
    return true;
  });

  log('Content script loaded on ' + location.pathname + location.search);
  continueInactiveScan();
  continueUnfollowNav();
})();
