#!/usr/bin/env node
/**
 * dwright CLI — drive DonutBrowser anti-detect profiles from the terminal.
 *
 *   dwright list                          discover running profiles + CDP ports
 *   dwright snap [url]                    compressed snapshot of a page
 *   dwright text [url]                    visible page text
 *   dwright click @12                     click an element by ref
 *   dwright shot out.jpg [url]            screenshot
 *   dwright identity                      show exit IP + geo of the profile
 *
 * Flags:
 *   --ssh user@host      DonutBrowser runs on a remote machine (auto-tunnels)
 *   --profile NAME       pick a specific profile by name or id
 *   --endpoint URL       skip discovery, use this CDP endpoint directly
 *   --json               machine-readable output
 */

const { discover, endpointFor } = require('./src/discover');
const { NoRunSession } = require('./src/norun');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { args[key] = next; i++; }
      else args[key] = true;
    } else args._.push(a);
  }
  return args;
}

async function getSession(args) {
  let endpoint = args.endpoint;
  let tunnel = null;
  if (!endpoint) {
    const prof = await endpointFor(args.profile || null, {
      ssh: args.ssh, dataDir: args.dataDir,
    });
    endpoint = prof.endpoint;
    tunnel = prof.tunnel;
    if (!args.json) console.error(`# profile "${prof.name}" @ ${endpoint}`);
  }
  const s = new NoRunSession();
  await s.attach(endpoint);
  return { s, tunnel };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];

  if (!cmd || cmd === 'help' || args.help) {
    console.log(require('fs').readFileSync(__filename, 'utf8')
      .split('\n').slice(2, 20).join('\n').replace(/^ \* ?/gm, ''));
    process.exit(0);
  }

  if (cmd === 'list') {
    const found = await discover({ ssh: args.ssh, dataDir: args.dataDir, tunnel: false });
    if (args.json) { console.log(JSON.stringify(found, null, 2)); process.exit(0); }
    if (!found.length) {
      console.log('no running DonutBrowser profile with an open CDP port');
      console.log('(launch a profile in DonutBrowser first)');
      process.exit(1);
    }
    for (const f of found) {
      console.log(`${f.name}  [${f.browser}]  pid=${f.pid}  port=${f.port}  ${f.version}`);
      console.log(`  endpoint: ${f.endpoint}`);
    }
    process.exit(0);
  }

  const { s, tunnel } = await getSession(args);
  const cleanup = async (code = 0) => {
    await s.close().catch(() => {});
    if (tunnel) tunnel.close();
    process.exit(code);
  };

  try {
    switch (cmd) {
      case 'snap': {
        const url = args._[1];
        if (url) await s.goto(url);
        else await s.useExistingPage(0);
        const snap = await s.snap();
        if (args.json) console.log(JSON.stringify(snap, null, 2));
        else console.log(snap.text);
        break;
      }
      case 'text': {
        const url = args._[1];
        if (url) await s.goto(url);
        const txt = await s.pageText({ maxChars: +args.max || 20000 });
        console.log(txt);
        break;
      }
      case 'click': {
        const ref = args._[1];
        if (!ref || !ref.startsWith('@')) throw new Error('usage: dwright click @N [url]');
        const url = args._[2];
        if (url) await s.goto(url);
        await s.snap();
        const r = await s.click(ref);
        console.log(`clicked ${r.clicked} "${r.name}" at ${r.at}`);
        console.log(`now: ${await s.currentUrl()}`);
        break;
      }
      case 'shot': {
        const out = args._[1] || 'shot.jpg';
        const url = args._[2];
        if (url) await s.goto(url);
        console.log(await s.screenshot(out));
        break;
      }
      case 'identity': {
        await s.goto('https://api.ipify.org?format=json', { settle: 1200 });
        const ipTxt = (await s.pageText({ maxChars: 200 })).trim();
        const ip = (ipTxt.match(/(\d+\.\d+\.\d+\.\d+)/) || [])[1];
        console.log(`exit IP: ${ip || ipTxt}`);
        if (ip) {
          const http2 = require('http');
          const geo = await new Promise((res) => {
            const req = http2.get(
              `http://ip-api.com/json/${ip}?fields=status,country,regionName,city,isp,org,mobile,proxy,hosting,timezone`,
              { timeout: 8000 },
              (r) => {
                let b = ''; r.on('data', (c) => (b += c));
                r.on('end', () => { try { res(JSON.parse(b)); } catch (_) { res({}); } });
              }
            );
            req.on('error', () => res({}));
            req.on('timeout', () => { req.destroy(); res({}); });
          });
          if (geo.status === 'success') {
            console.log(`geo:     ${geo.isp || geo.org || '?'} — ${geo.city}, ${geo.regionName}, ${geo.country}`);
            console.log(`tz:      ${geo.timezone}`);
            console.log(`flags:   mobile=${geo.mobile} proxy=${geo.proxy} hosting=${geo.hosting}`);
          } else {
            console.log('geo:     (lookup unavailable)');
          }
        }
        break;
      }
      default:
        console.error(`unknown command: ${cmd}`);
        await cleanup(1);
    }
  } catch (e) {
    console.error('error:', e.message);
    await cleanup(1);
  }
  await cleanup(0);
}

main();
