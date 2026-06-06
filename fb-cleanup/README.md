# FB Feed Cleanup (Personal)

A Manifest V3 Chrome/Edge extension that automates **Unfollow** and **Unfriend** actions on facebook.com from your own authenticated session. Built for cleaning up your personal feed — nothing more.

> **Use at your own risk.** This violates Facebook's Terms of Service. Account suspension is a real possible outcome. The DOM selectors will break whenever Meta ships a UI change. Do not redistribute as a product.

---

## What it does

- Walks the `Following` or `Friends` list on your own profile
- Opens each entry's "More options" menu and clicks `Unfollow` (or `Unfriend` + confirm)
- Can cancel sent friend requests, cancel invited friends, remove group members matching `Added by <admin name>`, and unban members on a group Members page
- Randomized delays, configurable cap per run, pause/stop controls
- Auto-aborts if Facebook redirects to a security checkpoint / CAPTCHA
- All state is local — no network calls, no analytics, no telemetry

## What it does NOT do

- Does not store credentials (it piggybacks on your existing Facebook login)
- Does not send data anywhere
- Does not bypass CAPTCHAs — it stops when it sees one
- Does not work in incognito unless you explicitly allow it

---

## Install (unpacked)

1. Open `chrome://extensions` (or `edge://extensions`)
2. Toggle **Developer mode** on (top right)
3. Click **Load unpacked**
4. Select this folder (`fb-cleanup/`)
5. Pin the extension icon to your toolbar

## Usage

1. Log into Facebook in the same browser profile
2. Navigate to:
   - `https://www.facebook.com/me/following` → for **Unfollow** mode
   - `https://www.facebook.com/me/friends_all` → for **Unfriend** mode
   - `https://www.facebook.com/groups/[your-group]/members` → for **Cancel invited friends** mode
   - `https://www.facebook.com/groups/[your-group]/members` → for **Remove members added by admin** mode
   - `https://www.facebook.com/groups/[your-group]/members` → for **Groups → Unban members** mode
3. Click the extension icon
4. Pick a mode, set a small cap (start with **20**), set delays (**1500–3500 ms** is reasonable)
5. Click **Start**
6. Leave the tab in the foreground. Don't scroll manually.

## Recommended settings

| Setting | Conservative | Moderate |
|---|---|---|
| Max actions / run | 20 | 50 |
| Delay min | 2000 ms | 1500 ms |
| Delay max | 4500 ms | 3500 ms |
| Runs per day | 1–2 | 2–3 |

Spread runs out over hours. Avoid back-to-back batches.

---

## Architecture

```
fb-cleanup/
├── manifest.json     # MV3, scoped host_permissions to facebook.com
├── popup.html        # Control panel UI
├── popup.css         # Styles
├── popup.js          # Popup ↔ content-script messaging
├── content.js        # Worker: DOM walk, click loop, safety checks
└── icons/            # 16/48/128 px
```

### Selector strategy

Facebook's class names are obfuscated and rotate. `content.js` uses **role + aria-label + text content** instead of class names, with multiple fallbacks per element type. When (not if) a selector breaks:

- Open DevTools on the Following/Friends page
- Inspect the "More options" three-dot button — note its `role` and `aria-label`
- Update `SELECTORS.moreOptionsButton` in `content.js`
- Same drill for menu items and the confirm button

### Safety controls

- **Cap per run** — hard ceiling, can't exceed 500
- **Randomized delay** — jitter between min/max on every iteration
- **Checkpoint detection** — aborts on `/checkpoint/` URL or CAPTCHA form
- **Touched-marker** — each button gets `data-fb-cleanup-touched="1"` so it's never clicked twice
- **ESC dismiss** — open menus are dismissed via Escape if the expected item isn't found

---

## Troubleshooting

**"Content script not loaded"**
The page was open before the extension was installed. Reload the Facebook tab.

**"Menu item 'unfollow' not found — skipped"**
Facebook changed the menu text or markup. Add a localization to the `TEXT.unfollow` array in `content.js`, or update the selectors.

**Run finishes immediately with 0 processed**
You're not on a list page where More-options buttons exist. Go to `/me/following` or `/me/friends_all`.

**Account got a warning**
Stop. Wait several days. Lower the cap and increase delays before trying again.

---

## License

MIT, but you accept all risk. The author makes no claim that this works, will continue to work, or is safe to use.
