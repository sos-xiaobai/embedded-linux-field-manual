import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE_KINDS = ['official-doc', 'source-code', 'specification', 'standard', 'project-doc', 'training', 'article', 'manual'];

const PUBLISHERS = [
  [/^docs\.kernel\.org$/, 'Linux Kernel Documentation'],
  [/^wireless\.docs\.kernel\.org$/, 'Linux Wireless documentation'],
  [/^(www\.)?kernel\.org$/, 'Linux Kernel Archives'],
  [/^(www\.)?bootlin\.com$/, 'Bootlin'],
  [/^(www\.)?lwn\.net$/, 'LWN.net'],
  [/^docs\.u-boot\.org$/, 'Das U-Boot'],
  [/^trustedfirmware-a\.readthedocs\.io$/, 'Trusted Firmware-A'],
  [/^(developer|support)\.arm\.com$/, 'Arm'],
  [/^(www\.)?buildroot\.org$/, 'Buildroot'],
  [/^docs\.yoctoproject\.org$/, 'Yocto Project'],
  [/^(gcc\.gnu\.org|sourceware\.org)$/, 'GNU Project'],
  [/^refspecs\.linuxfoundation\.org$/, 'Linux Foundation'],
  [/^devicetree-specification\.readthedocs\.io$/, 'Devicetree Specification'],
  [/^(www\.)?freedesktop\.org$/, 'systemd project'],
  [/^man7\.org$/, 'man7.org'],
  [/^manpages\.debian\.org$/, 'Debian Project'],
  [/^w1\.fi$/, 'wpa_supplicant project'],
  [/^(www\.)?nxp\.com$/, 'NXP Semiconductors'],
  [/^standards\.ieee\.org$/, 'IEEE Standards Association'],
  [/^(www\.)?osadl\.org$/, 'OSADL'],
  [/^rauc\.readthedocs\.io$/, 'RAUC project'],
  [/^sbabic\.github\.io$/, 'SWUpdate project'],
  [/^ebpf\.io$/, 'eBPF Foundation'],
  [/^bpftrace\.org$/, 'bpftrace project'],
  [/^perfwiki\.github\.io$/, 'perf wiki'],
  [/^(www\.)?github\.com$/, 'GitHub'],
];

function inferKind(url) {
  const u = new URL(url);
  const host = u.hostname.replace(/^www\./, '');
  if (host === 'docs.kernel.org' || host === 'wireless.docs.kernel.org' || host === 'kernel.org') return 'official-doc';
  if (host === 'lwn.net') return 'article';
  if (host === 'bootlin.com') return 'training';
  if (host === 'man7.org' || host === 'manpages.debian.org') return 'manual';
  if (host === 'developer.arm.com' || host === 'support.arm.com' || host === 'standards.ieee.org' || host === 'refspecs.linuxfoundation.org' || host === 'devicetree-specification.readthedocs.io') return 'specification';
  if (host === 'nxp.com') return 'specification';
  if (host === 'github.com' && /torvalds\/linux/.test(u.pathname)) return 'source-code';
  if (host === 'github.com' && /ARM-software\/abi-aa/.test(u.pathname)) return 'specification';
  if (['docs.u-boot.org', 'trustedfirmware-a.readthedocs.io', 'buildroot.org', 'docs.yoctoproject.org', 'w1.fi', 'gcc.gnu.org', 'sourceware.org'].includes(host)) return 'project-doc';
  if (host === 'freedesktop.org') return 'project-doc';
  return 'project-doc';
}

function inferTier(kind, url) {
  const host = new URL(url).hostname.replace(/^www\./, '');
  if (['official-doc', 'source-code', 'specification', 'standard'].includes(kind)) return 1;
  if (['docs.u-boot.org', 'trustedfirmware-a.readthedocs.io', 'buildroot.org', 'docs.yoctoproject.org', 'w1.fi', 'gcc.gnu.org', 'sourceware.org', 'freedesktop.org', 'github.com'].includes(host)) return 1;
  return 2;
}

export function inferPublisher(url) {
  const host = new URL(url).hostname.replace(/^www\./, '');
  if (host === 'github.com') {
    const p = new URL(url).pathname;
    if (p.startsWith('/torvalds/linux')) return 'Linux kernel source';
    if (p.startsWith('/ARM-software/abi-aa')) return 'Arm';
    if (p.startsWith('/devicetree-org/dt-schema')) return 'Devicetree project';
    if (p.startsWith('/linux-test-project/ltp')) return 'Linux Test Project';
    if (p.startsWith('/google/syzkaller')) return 'syzkaller project';
  }
  for (const [re, name] of PUBLISHERS) if (re.test(host)) return name;
  return host;
}

export function normalizeSource(raw, origin = 'base') {
  if (!raw || typeof raw !== 'object') throw new Error('source entry must be an object');
  const { id, title, url, scope } = raw;
  if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`invalid source id: ${JSON.stringify(id)}`);
  if (!title || typeof title !== 'string') throw new Error(`source ${id}: title missing`);
  if (!scope || typeof scope !== 'string') throw new Error(`source ${id}: scope missing`);
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error(`source ${id}: invalid url ${url}`); }
  if (parsed.protocol !== 'https:') throw new Error(`source ${id}: only https URLs are allowed`);
  const kind = raw.kind || inferKind(url);
  if (!SOURCE_KINDS.includes(kind)) throw new Error(`source ${id}: unknown kind ${kind}`);
  const tier = raw.tier || inferTier(kind, url);
  const publisher = raw.publisher || inferPublisher(url);
  return {
    id, title, url, scope, kind, tier, publisher,
    ...(raw.note ? { note: raw.note } : {}),
    origin,
  };
}

export async function loadSources(root = ROOT) {
  const parse = text => JSON.parse(text.replace(/^\uFEFF/, ''));
  const base = parse(await readFile(path.join(root, 'src/data/sources.base.json'), 'utf8'));
  const dir = path.join(root, 'src/data/sources.d');
  let files = [];
  try { files = (await readdir(dir)).filter(f => f.endsWith('.json')).sort(); } catch {}
  const all = new Map();
  for (const raw of base) {
    const s = normalizeSource(raw, 'base');
    if (all.has(s.id)) throw new Error(`duplicate source id: ${s.id}`);
    all.set(s.id, s);
  }
  const additions = [];
  for (const f of files) {
    const entries = parse(await readFile(path.join(dir, f), 'utf8'));
    if (!Array.isArray(entries)) throw new Error(`sources.d/${f}: expected an array`);
    for (const raw of entries) {
      const s = normalizeSource(raw, f);
      if (all.has(s.id)) throw new Error(`duplicate source id ${s.id} in sources.d/${f}`);
      all.set(s.id, s);
      additions.push(s.id);
    }
  }
  return { sources: [...all.values()], additions };
}
