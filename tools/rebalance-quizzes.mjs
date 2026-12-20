// Deterministically spread quiz correct answers across A/B/C/D while keeping
// option text, answer semantics, and explanation letter references consistent.
// Usage: node tools/rebalance-quizzes.mjs [--apply]
// Without --apply it only validates and reports the proposed distribution.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const APPLY = process.argv.includes('--apply');
const CURRICULUM = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/data/curriculum.json'), 'utf8'));
const LETTERS = ['A', 'B', 'C', 'D'];
const PROTECT = ['TYPE_A', 'TYPE_B', 'TYP_A', 'TYP_B', 'TF-A', 'A/B', '°C', 'C++', 'C#'];
const TOKEN = i => `\u0001P${i}\u0001`;
const LETTER_RE = /(?<![A-Za-z0-9])[A-D](?![A-Za-z0-9])/g;

function hash(str) { let h = 2166136261; for (const ch of str) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function mulberry32(a) { return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function shuffle(arr, seed) { const a = arr.slice(); const r = mulberry32(seed); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function protect(text) { let t = text; for (let i = 0; i < PROTECT.length; i++) t = t.split(PROTECT[i]).join(TOKEN(i)); return t; }
function unprotect(text) { let t = text; for (let i = 0; i < PROTECT.length; i++) t = t.split(TOKEN(i)).join(PROTECT[i]); return t; }
function remapLetters(text, oldToNew) {
  let t = protect(text);
  t = t.replace(LETTER_RE, ch => oldToNew[LETTERS.indexOf(ch)] || ch);
  return unprotect(t);
}

const before = [0, 0, 0, 0];
const after = [0, 0, 0, 0];
let changed = 0, total = 0;
const problems = [];
const plan = [];

for (const ch of CURRICULUM.chapters) {
  const file = path.join(ROOT, 'src/data/quizzes', `${ch.id}.json`);
  if (!fs.existsSync(file)) { problems.push(`${ch.id}: quiz file missing`); continue; }
  const quiz = JSON.parse(fs.readFileSync(file, 'utf8'));
  const n = quiz.questions.length;
  if (n !== 4) problems.push(`${ch.id}: expected 4 questions for balanced targets, got ${n}`);
  const targets = shuffle([0, 1, 2, 3], hash(ch.id)).slice(0, n);
  quiz.questions.forEach((q, i) => {
    total++;
    const oldAns = q.answer;
    before[oldAns]++;
    if (!Array.isArray(q.options) || q.options.length !== 4 || !Number.isInteger(oldAns) || oldAns < 0 || oldAns > 3) { problems.push(`${ch.id}[${i}]: bad structure`); return; }
    const target = targets[i];
    after[target]++;
    const oldOptions = q.options.slice();
    const oldExplain = q.explain || '';
    if (oldAns === target) {
      // Keep untouched; but validate "正确项是 X" style statements against answer.
      const m = oldExplain.match(/(?:正确项是|正确答案是|答案是|应选)\s*([A-D])/);
      if (m && LETTERS.indexOf(m[1]) !== oldAns) problems.push(`${ch.id}[${i}]: old explanation says ${m[1]} but answer=${oldAns}`);
      return;
    }
    const newOptions = oldOptions.slice();
    newOptions[oldAns] = oldOptions[target];
    newOptions[target] = oldOptions[oldAns];
    const mapArr = ['A', 'B', 'C', 'D'];
    mapArr[oldAns] = LETTERS[target];
    mapArr[target] = LETTERS[oldAns];
    const oldToNew = mapArr;
    const newExplain = remapLetters(oldExplain, oldToNew);
    // Structural sanity: correct option text unchanged at its new index.
    if (newOptions[target] !== oldOptions[oldAns]) problems.push(`${ch.id}[${i}]: option swap broken`);
    // Reverse must recover the original explanation exactly.
    const inv = ['A', 'B', 'C', 'D']; for (let k = 0; k < 4; k++) inv[k] = LETTERS[mapArr.indexOf(LETTERS[k])];
    if (remapLetters(newExplain, inv) !== oldExplain) problems.push(`${ch.id}[${i}]: explanation reverse-map mismatch`);
    // Direct "正确项是 X" statement must point at the new answer.
    const m = newExplain.match(/(?:正确项是|正确答案是|答案是|应选)\s*([A-D])/);
    if (m && LETTERS.indexOf(m[1]) !== target) problems.push(`${ch.id}[${i}]: remapped explanation says ${m[1]} but new answer=${target}`);
    // Protected technical tokens must survive untouched.
    for (const p of PROTECT) {
      const a = (oldExplain.match(new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
      const b = (newExplain.match(new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
      if (a !== b) problems.push(`${ch.id}[${i}]: protected token ${p} count changed ${a}->${b}`);
    }
    quiz.questions[i] = { ...q, options: newOptions, answer: target, explain: newExplain };
    changed++;
  });
  plan.push({ ch, file, quiz });
}

console.log(`Total: ${total}; changed answer positions: ${changed}`);
console.log(`Before A/B/C/D: ${before.join('/')}`);
console.log(`After  A/B/C/D: ${after.join('/')}`);
console.log(`Problems: ${problems.length}`);
for (const p of problems) console.log('  ✗', p);

if (problems.length) { process.exitCode = 1; }
else if (APPLY) {
  for (const { file, quiz } of plan) fs.writeFileSync(file, JSON.stringify(quiz, null, 2) + '\n', 'utf8');
  console.log('Applied to quiz JSON files.');
} else {
  console.log('Dry run only. Re-run with --apply to write.');
}

