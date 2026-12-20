// Structural audit of the generated content. Run after `npm run build`.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
const contentPath = path.join(ROOT, 'assets/content.js');
const sandbox = { window: {} };
vm.runInNewContext(fs.readFileSync(contentPath, 'utf8'), sandbox, { filename: 'content.js' });
const D = sandbox.window.__EL_DATA__;
const rows = [];
const issues = [];
const warnings = [];
const requiredCallouts = ['bridge', 'warning', 'insight', 'takeaway'];

for (const ch of D.chapters) {
  const file = path.join(ROOT, 'src/content/chapters', `${ch.id}.md`);
  const md = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const callouts = {};
  for (const m of md.matchAll(/^:::([a-z-]+)/gm)) callouts[m[1]] = (callouts[m[1]] || 0) + 1;
  const quiz = D.quizzes[ch.id];
  const qCount = quiz?.questions?.length || 0;
  const answers = quiz?.questions?.map(q => q.answer) || [];
  const sources = ch.sourceIds || [];
  const metrics = ch.metrics || {};
  for (const c of requiredCallouts) if (!callouts[c]) issues.push(`${ch.id}: missing :::${c}`);
  if (!metrics.chineseChars || metrics.chineseChars < 2800) issues.push(`${ch.id}: Chinese chars ${metrics.chineseChars} < 2800`);
  if (!metrics.codeBlocks || metrics.codeBlocks < 2) issues.push(`${ch.id}: code blocks ${metrics.codeBlocks} < 2`);
  if (sources.length < 4) warnings.push(`${ch.id}: only ${sources.length} cited sources`);
  if (qCount < 3) issues.push(`${ch.id}: quiz questions ${qCount} < 3`);
  if (answers.some(a => a < 0 || a > 3 || !Number.isInteger(a))) issues.push(`${ch.id}: invalid quiz answer index`);
  if (new Set(answers).size < 3 && qCount >= 3) warnings.push(`${ch.id}: quiz answers clustered (${answers.join(',')})`);
  if (!/:::diagram/.test(md)) warnings.push(`${ch.id}: no :::diagram`);
  rows.push({ id: ch.id, order: ch.order, title: ch.shortTitle, chars: metrics.chineseChars, code: metrics.codeBlocks, figures: metrics.figures, callouts: metrics.callouts, sources: sources.length, quiz: qCount, answers: answers.join(','), minutes: ch.minutes });
}

for (const lab of D.labs) {
  const quiz = D.quizzes[lab.id];
  const s = lab.sourceIds || [];
  rows.push({ id: lab.id, order: lab.order, title: `LAB ${lab.order} ${lab.shortTitle}`, chars: lab.metrics?.chineseChars, code: lab.metrics?.codeBlocks, figures: lab.metrics?.figures, callouts: lab.metrics?.callouts, sources: s.length, quiz: quiz ? quiz.questions?.length : 0, answers: '', minutes: lab.minutes });
  if (!lab.metrics?.chineseChars || lab.metrics.chineseChars < 1000) warnings.push(`${lab.id}: short lab content (${lab.metrics?.chineseChars || 0})`);
  if (s.length < 3) warnings.push(`${lab.id}: only ${s.length} cited sources`);
}
for (const p of D.pages) {
  const s = p.sourceIds || [];
  rows.push({ id: p.id, order: 0, title: `PAGE ${p.shortTitle}`, chars: p.metrics?.chineseChars, code: p.metrics?.codeBlocks, figures: p.metrics?.figures, callouts: p.metrics?.callouts, sources: s.length, quiz: 0, answers: '', minutes: p.minutes });
}

const totalChars = D.chapters.reduce((a, c) => a + c.metrics.chineseChars, 0);
const totalQuiz = Object.values(D.quizzes).reduce((a, q) => a + q.questions.length, 0);
const answerCounts = [0, 0, 0, 0];
for (const q of Object.values(D.quizzes)) for (const x of q.questions) answerCounts[x.answer]++;

console.log('id'.padEnd(24), 'chars'.padStart(6), 'code'.padStart(5), 'fig'.padStart(4), 'src'.padStart(4), 'quiz'.padStart(5), 'ans'.padEnd(9), 'min');
for (const r of rows) console.log(String(r.id).padEnd(24), String(r.chars ?? '').padStart(6), String(r.code ?? '').padStart(5), String(r.figures ?? '').padStart(4), String(r.sources ?? '').padStart(4), String(r.quiz ?? '').padStart(5), String(r.answers || '').padEnd(9), String(r.minutes ?? '').padStart(3));
console.log(`\nChapters: ${D.chapters.length}/30 · labs: ${D.labs.length}/6 · pages: ${D.pages.length} · total chapter Chinese chars: ${totalChars.toLocaleString()} · quizzes: ${totalQuiz} · answer distribution: ${answerCounts.join('/')}`);
console.log(`Sources: ${D.sources.length} · cited: ${D.stats.citedSources} · code blocks: ${D.stats.codeBlocks} · glossary: ${D.glossary.length} · troubleshooting: ${D.troubleshooting.length} · weeks: ${D.roadmap.weeks?.length || 0}`);
if (warnings.length) { console.log('\nWarnings:'); for (const w of warnings) console.log('  ~', w); }
if (issues.length) { console.log('\nIssues:'); for (const i of issues) console.log('  ✗', i); }
if (!issues.length) console.log('\nStructural audit passed.');
process.exitCode = issues.length ? 1 : 0;
