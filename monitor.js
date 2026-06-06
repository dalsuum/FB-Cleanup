/**
 * FB Cleanup — Chrome console monitor
 * Connects to Chrome's remote debugging port and streams [FB-Cleanup] log
 * messages + any JS errors from the Facebook tab to the terminal AND to
 * console.log (so you can also pipe it to a file).
 *
 * Usage:
 *   1. Launch Chrome with: --remote-debugging-port=9222
 *   2. Open your Facebook tab
 *   3. node monitor.js
 */

const CDP = require('chrome-remote-interface');

const PORT = 9222;
const COLORS = {
  reset:  '\x1b[0m',
  info:   '\x1b[36m',   // cyan
  warn:   '\x1b[33m',   // yellow
  error:  '\x1b[31m',   // red
  diag:   '\x1b[35m',   // magenta
  system: '\x1b[32m',   // green
};

function colorFor(text) {
  if (text.includes('[Diag]'))  return COLORS.diag;
  if (text.includes('error') || text.includes('Error')) return COLORS.error;
  if (text.includes('warn')  || text.includes('Skipped')) return COLORS.warn;
  return COLORS.info;
}

function ts() {
  return new Date().toLocaleTimeString();
}

async function main() {
  let client;

  try {
    // List all debuggable targets
    const targets = await CDP.List({ port: PORT });
    const fbTab = targets.find(
      (t) => t.type === 'page' && t.url && t.url.includes('facebook.com')
    );

    if (!fbTab) {
      console.log(`${COLORS.system}[monitor] No Facebook tab found. Open facebook.com in Chrome then re-run.${COLORS.reset}`);
      console.log(`${COLORS.system}[monitor] Available tabs:${COLORS.reset}`);
      targets.filter(t => t.type === 'page').forEach(t =>
        console.log(`  - ${t.url}`)
      );
      process.exit(1);
    }

    console.log(`${COLORS.system}[monitor] Attaching to: ${fbTab.url}${COLORS.reset}`);
    client = await CDP({ target: fbTab.id, port: PORT });

    const { Runtime, Log } = client;

    // Enable domains
    await Runtime.enable();
    await Log.enable();

    // Stream console API calls (console.log, .warn, .error)
    Runtime.consoleAPICalled(({ type, args, timestamp }) => {
      const text = args.map(a => a.value ?? a.description ?? '').join(' ');
      if (!text.includes('[FB-Cleanup]') && !text.includes('FB-Cleanup')) return;

      const clean = text.replace('[FB-Cleanup] ', '');
      const color = colorFor(clean);
      const time  = new Date(timestamp * 1000).toLocaleTimeString();
      console.log(`${color}[${time}] ${clean}${COLORS.reset}`);
    });

    // Stream browser-level log entries (includes extension errors)
    Log.entryAdded(({ entry }) => {
      if (entry.source === 'javascript' || entry.source === 'other') {
        const text = entry.text || '';
        if (!text.includes('FB-Cleanup') && entry.level !== 'error') return;
        const color = entry.level === 'error' ? COLORS.error : COLORS.warn;
        console.log(`${color}[${ts()}][${entry.level}] ${text}${COLORS.reset}`);
      }
    });

    // Catch unhandled JS exceptions in the page
    Runtime.exceptionThrown(({ exceptionDetails }) => {
      // Only show exceptions from our extension files, skip Facebook's own errors
      const url = exceptionDetails.url || '';
      if (url.includes('fbcdn.net') || url.includes('facebook.com/rsrc')) return;

      const ex  = exceptionDetails.exception || {};
      const msg = ex.description || ex.value ||
                  (ex.preview ? JSON.stringify(ex.preview.properties?.map(p => `${p.name}:${p.value}`)) : '') ||
                  exceptionDetails.text || 'Unknown exception';
      const loc = url ? ` @ ${url}:${exceptionDetails.lineNumber}` : '';
      console.log(`${COLORS.error}[${ts()}][EXCEPTION]${loc}\n${msg}${COLORS.reset}`);
    });

    console.log(`${COLORS.system}[monitor] Listening for [FB-Cleanup] messages… (Ctrl+C to stop)${COLORS.reset}`);

  } catch (err) {
    if (err.code === 'ECONNREFUSED') {
      console.error(
        `\n${COLORS.error}Cannot connect to Chrome on port ${PORT}.${COLORS.reset}\n` +
        `Launch Chrome with:\n` +
        `  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=9222\n`
      );
    } else {
      console.error(`${COLORS.error}Error: ${err.message}${COLORS.reset}`);
    }
    process.exit(1);
  }

  process.on('SIGINT', async () => {
    console.log(`\n${COLORS.system}[monitor] Disconnecting.${COLORS.reset}`);
    if (client) await client.close();
    process.exit(0);
  });
}

main();
