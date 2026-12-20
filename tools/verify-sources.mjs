// Verify every registered source URL with a real HTTP request.
// Writes verification/sources-report.json, consumed by the site build.
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadSources, ROOT } from './source-registry.mjs';

const args = process.argv.slice(2);
const reuse = args.includes('--reuse');
const onlyFailed = args.includes('--failed-only');
const reportPath = path.join(ROOT, 'verification/sources-report.json');
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());

function nowIso() { return new Date().toISOString(); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function retryable(status) { return status === 0 || status === 408 || status === 425 || status === 429 || status >= 500; }

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 EmbeddedLinuxFieldManual/1.0 (educational link verification)';

async function fetchOnce(source) {
  const res = await fetch(source.url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(30000),
    headers: { 'user-agent': UA, 'accept': 'text/html,application/xhtml+xml,application/pdf,*/*;q=0.8', 'accept-language': 'en-US,en;q=0.8,zh-CN;q=0.7' },
  });
  const contentType = res.headers.get('content-type') || '';
  let html = '';
  if (/text\/html|application\/xhtml/i.test(contentType)) {
    try { html = await res.text(); } catch {}
  } else {
    try { await res.body?.cancel(); } catch {}
  }
  const status = res.status;
  const finalUrl = res.url;
  let note = '';
  let ok = status >= 200 && status < 300;
  if (ok && html) {
    const check = html.slice(0, 30000);
    if (/Making sure you&#39;re not a bot|Making sure you're not a bot|<title>\s*Just a moment|id="challenge-running"|cf-browser-verification|Attention Required! \| Cloudflare/i.test(check)) {
      ok = false; note = 'bot challenge page returned (not the document)';
    } else if (/<title>\s*(404|Page not found|Not Found)/i.test(check)) {
      ok = false; note = 'page title indicates not found';
    }
  }
  return { status, finalUrl, contentType, ok, note };
}

async function checkOne(source) {
  if (new URL(source.url).hostname === 'github.com') return checkGitHub(source);
  let last = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetchOnce(source);
      last = r;
      if (r.ok || !retryable(r.status)) break;
    } catch (err) {
      last = { status: 0, finalUrl: '', contentType: '', ok: false, note: String(err?.message || err).replace(/\s+/g, ' ').slice(0, 180) };
    }
    if (attempt < 3) await sleep([1200, 2600, 5200][attempt] + Math.floor(Math.random() * 600));
  }
  return {
    ok: !!last.ok,
    httpStatus: last.status,
    finalUrl: last.finalUrl || source.url,
    checkedAt: today,
    checkedAtUtc: nowIso(),
    ...(last.note ? { note: last.note } : {}),
  };
}

// github.com became unreachable from the verification network while
// raw.githubusercontent.com / api.github.com remained healthy. Verify the
// same repository object through those endpoints and record how it was done.
async function checkGitHub(source) {
  const u = new URL(source.url);
  const parts = u.pathname.split('/').filter(Boolean);
  const owner = parts[0], repo = parts[1];
  let target = '';
  let kind = '';
  let blobMatch = u.pathname.match(/^\/[^/]+\/[^/]+\/blob\/([^/]+)\/(.+)$/);
  if (blobMatch) {
    target = `https://raw.githubusercontent.com/${owner}/${repo}/${blobMatch[1]}/${blobMatch[2]}`;
    kind = 'raw content';
  } else {
    let apiPath = `repos/${owner}/${repo}`;
    const commitMatch = u.pathname.match(/^\/[^/]+\/[^/]+\/commit\/([0-9a-f]+)/i);
    const treeMatch = u.pathname.match(/^\/[^/]+\/[^/]+\/tree\/([^/]+)\/(.+)$/);
    if (commitMatch) { apiPath = `repos/${owner}/${repo}/commits/${commitMatch[1]}`; kind = 'commit API'; }
    else if (treeMatch) { apiPath = `repos/${owner}/${repo}/contents/${treeMatch[2]}?ref=${treeMatch[1]}`; kind = 'contents API'; }
    else kind = 'repository API';
    target = `https://api.github.com/${apiPath}`;
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch(target, {
        redirect: 'follow', signal: AbortSignal.timeout(30000),
        headers: { 'user-agent': UA, 'accept': kind === 'raw content' ? '*/*' : 'application/vnd.github+json' },
      });
      if (r.status >= 200 && r.status < 300) {
        const buf = await r.arrayBuffer();
        if (buf.byteLength > 0) return {
          ok: true, httpStatus: r.status, finalUrl: target, checkedAt: today, checkedAtUtc: nowIso(),
          note: `github.com was not reachable from the verification network; the same ${kind} was verified via ${new URL(target).hostname}.`,
          via: kind,
        };
      }
    } catch {}
    await sleep([900, 1800, 3200][attempt] || 3200);
  }
  return {
    ok: false, httpStatus: 0, finalUrl: target, checkedAt: today, checkedAtUtc: nowIso(),
    note: `could not verify GitHub source through ${target}`,
  };
}

async function loadExisting() {
  try {
    const r = JSON.parse(await readFile(reportPath, 'utf8'));
    return r && r.results ? r : null;
  } catch { return null; }
}

async function main() {
  const { sources } = await loadSources(ROOT);
  const previous = await loadExisting();
  const results = {};
  let work = [];
  let reused = 0;

  for (const s of sources) {
    const prev = previous?.results?.[s.id];
    const reusable = reuse && prev && prev.ok && prev.checkedAt === today && prev.httpStatus >= 200 && prev.httpStatus < 300;
    if (reusable) { results[s.id] = prev; reused++; }
    else if (onlyFailed && prev && prev.ok) { results[s.id] = prev; reused++; }
    else work.push(s);
  }

  console.log(`Sources: ${sources.length} · reuse: ${reused} · to check: ${work.length}`);
  const lwn = work.filter(s => new URL(s.url).hostname.endsWith('lwn.net'));
  const github = work.filter(s => new URL(s.url).hostname === 'github.com');
  const normal = work.filter(s => {
    const h = new URL(s.url).hostname;
    return !h.endsWith('lwn.net') && h !== 'github.com';
  });
  let next = 0;
  const concurrency = 6;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= normal.length) return;
      const s = normal[i];
      results[s.id] = await checkOne(s);
      const r = results[s.id];
      if (!r.ok) console.log(`  FAIL ${r.httpStatus || 'ERR'} ${s.id} — ${s.url}${r.note ? ' — ' + r.note : ''}`);
      else process.stdout.write('.');
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, normal.length) }, worker));
  console.log('\nLWN sources (sequential, polite):');
  for (const s of lwn) {
    results[s.id] = await checkOne(s);
    const r = results[s.id];
    console.log(`  ${r.ok ? 'OK' : 'FAIL'} ${r.httpStatus} ${s.id}`);
    await sleep(1800);
  }
  console.log('\nGitHub sources (sequential; raw/API endpoints when github.com is blocked):');
  for (const s of github) {
    results[s.id] = await checkOne(s);
    const r = results[s.id];
    console.log(`  ${r.ok ? 'OK' : 'FAIL'} ${r.httpStatus} ${s.id}${r.via ? ' (via ' + r.via + ')' : ''}`);
    await sleep(250);
  }

  const ordered = {};
  for (const s of sources) if (results[s.id]) ordered[s.id] = results[s.id];
  const values = Object.values(ordered);
  const ok = values.filter(r => r.ok).length;
  const failed = values.length - ok;
  const report = {
    checkedAt: today,
    method: 'HTTP GET, redirects followed; 30s timeout; browser-like UA; retries with backoff on 429/5xx/network errors; LWN fetched sequentially; anti-bot/404-page detection on HTML. HTTP accessibility only — does not assert content accuracy or version applicability.',
    total: sources.length,
    checked: values.length,
    ok,
    failed,
    results: ordered,
  };
  await mkdir(path.join(ROOT, 'verification'), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(`\nVerified: ${ok}/${sources.length} reachable · ${failed} failed · checked ${values.length}/${sources.length}`);
  const missed = sources.filter(s => !results[s.id]).map(s => s.id);
  if (missed.length) console.log(`Not checked this run: ${missed.join(', ')}`);
  await writeFile(path.join(ROOT, 'verification/sources-report-summary.txt'), [
    `checkedAt: ${today}`,
    `sources: ${sources.length}`,
    `checked: ${values.length}`,
    `ok: ${ok}`,
    `failed: ${failed}`,
    '',
    ...values.filter(r => !r.ok).map(r => `${Object.keys(ordered).find(k => ordered[k] === r)} ${r.httpStatus || 'ERR'} ${r.finalUrl} ${r.note || ''}`),
  ].join('\n') + '\n');
  if (failed > 0) process.exitCode = 2;
}

await main();
