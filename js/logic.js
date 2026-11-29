// 出題の決め方・SRS・ボス判定・書き出し。すべて純関数（DOM にも IndexedDB にも触れない）。
// Node のテスト（tests/logic.test.mjs）からも読み込む。

export const EXAM_DATE = '2027-01-23';
export const UNSEAL_DATES = { 2025: '2027-01-09', 2026: '2027-01-16' }; // 封印を解く日（content ではなくコードに持つ）
export const PASS_LINE = 16;                 // 合格ライン（推定）
export const SESSION_SIZE = 5;
export const REVIEW_OFFSETS = [1, 3, 7];     // 間違えた文を戻す日（翌日・3日後・7日後）
export const GRADUATE_STREAK = 3;            // 同じ文・同じ形式で3回連続正解で卒業
export const FORMATS = ['A', 'B', 'C', 'D', 'E', 'F'];
export const LOGIC = ['順接', '逆接', '譲歩', '理由', '同時'];
const CLOSABLE = new Set(['REL', 'NOUNCL', 'ADVCL', 'PTC', 'INF']);
// 形式ごとに狙う誤読（形式Fは選んだ選択肢の誤読IDを使う）
export const FORMAT_ERROR = { A: 'E1', B: 'E1', C: 'E1', D: 'E9', E: 'E4' };

// ---- 日付 ----
export function dayNumber(date) {
  const d = typeof date === 'string' ? new Date(date + 'T00:00:00') : date;
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
}
export const daysUntilExam = today => dayNumber(EXAM_DATE) - dayNumber(today);
export function isUnsealed(year, today) {
  const d = UNSEAL_DATES[year];
  return !d || dayNumber(today) >= dayNumber(d);
}

// ---- 乱数（テストで再現できるように種を取る） ----
export function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function pickWeighted(items, weight, rand) {
  const ws = items.map(weight), total = ws.reduce((a, b) => a + b, 0);
  if (!items.length || total <= 0) return items[0];
  let r = rand() * total;
  for (let i = 0; i < items.length; i++) { r -= ws[i]; if (r <= 0) return items[i]; }
  return items[items.length - 1];
}

// ---- 1文に出せる形式 ----
/** 形式C で閉じさせる節。文末で閉じる節は答えが自明なので避け、無ければ使う。 */
export function closableSpan(s) {
  const last = lastWordIndex(s);
  const c = (s.spans ?? []).filter(sp => CLOSABLE.has(sp.kind) && sp.range[1] - sp.range[0] >= 2);
  return c.find(sp => sp.range[1] < last) ?? c[0] ?? null;
}
export function lastWordIndex(s) {
  for (let i = s.tokens.length - 1; i >= 0; i--) if (/[A-Za-z0-9]/.test(s.tokens[i])) return i;
  return s.tokens.length - 1;
}
/** 指示語の問題。同じ文に先行詞があるものを優先し、無ければ直前の文を見せる問題にする。 */
export function referentFor(s) {
  const r = s.referents ?? [];
  return r.find(x => !x.sent) ?? r.find(x => x.sent) ?? null;
}
export function applicableFormats(s) {
  const f = [];
  const m = s.main;
  if (m.s && m.s[1] > m.s[0]) f.push('A');           // 1語の主語は自明なので出さない
  if (m.v) f.push('B');
  if (closableSpan(s)) f.push('C');
  if (referentFor(s)) f.push('D');
  if ((s.connectors ?? []).length) f.push('E');
  if ((s.choices ?? []).length === 2) f.push('F');
  return f.filter(x => !(s.skip ?? []).includes(x));   // 答えが1つに決まらない形式は注釈で外してある
}

// ---- どの文を出してよいか ----
export function bossOrder(bosses) {
  return [...bosses].sort((a, b) => a.year - b.year || a.q - b.q || a.part.localeCompare(b.part));
}
/** 次のボス：未撃破・開封済みのうち先頭の1体。 */
export function nextBoss(content, state, today) {
  return bossOrder(content.bosses).find(b => state.bosses[b.id]?.status !== 'defeated' && (!b.sealed || isUnsealed(b.year, today))) ?? null;
}
/** 解剖に出してよい文。hold は出さない。過去問は、その篇のボスに挑戦した後だけ（初見の価値を守る）。 */
export function eligibleSentences(content, state) {
  const opened = new Set();
  for (const b of content.bosses) if (state.bosses[b.id]?.status) opened.add(`${b.year}-${b.q}`);
  return content.sentences.filter(s => s.status !== 'hold' && (s.source.kind === 'seihon' || opened.has(`${s.source.year}-${s.source.q}`)));
}

// ---- 状態 ----
export function emptyState() {
  return {
    items: {},        // sid -> { fmt: { A: { streak, graduated, n } }, seen }
    reviews: [],      // { sid, due(日番号), avoid(形式), stage }
    typeStats: {},    // 型ID -> { n, ok }
    errorStats: {},   // 誤読ID -> 回数
    bosses: {},       // bossId -> { status: 'tried'|'defeated', tries: [...] }
    boost: [],        // ボス戦で落とした型。次の5問で多く出す
    log: [],          // { t, sid, fmt, ok, err }
    flags: [],        // 「この解析はおかしい」が押された文ID
    lessons: { next: 0, day: null, examples: [] },  // 基礎講座の進み具合
  };
}
const typeAcc = (state, t) => { const x = state.typeStats[t]; return x && x.n ? x.ok / x.n : 0.5; };
const fmtRec = (state, sid, fmt) => state.items[sid]?.fmt?.[fmt];
const graduated = (state, sid, fmt) => !!fmtRec(state, sid, fmt)?.graduated;

/** 文の重み。次のボスの型・ボス戦で落とした型・正答率の低い型を多く、見たことのない文を少し多く。 */
function sentenceWeight(s, state, bossTypes, focus = []) {
  let w = 1;
  for (const t of s.types ?? []) {
    w += (1 - typeAcc(state, t)) * 1.5;
    if (bossTypes.has(t)) w += 2;
    if (focus.includes(t)) w += 4;
    if (state.boost.includes(t)) w += 3;
  }
  if (!state.items[s.id]?.seen) w += 1;
  return w;
}
function chooseFormat(s, state, rand, { avoid = null, prefer = null } = {}) {
  let fs = applicableFormats(s).filter(f => f !== avoid && !graduated(state, s.id, f));
  if (!fs.length) fs = applicableFormats(s).filter(f => f !== avoid);
  if (!fs.length) return null;
  if (prefer && fs.includes(prefer)) return prefer;
  // 練習の少ない形式を多めに
  return pickWeighted(fs, f => 1 / (1 + (fmtRec(state, s.id, f)?.n ?? 0)), rand);
}

/**
 * 今日の5問を決める。返り値 [{ sid, fmt, review }]
 * - 最低1問は形式F、最低1問は復習（期限の来た復習があれば）
 * - 復習は前回と別の形式
 * - 同じ回に同じ文は出さない
 */
export function selectSession(content, state, today, seed = Date.now(), { focus = [] } = {}) {
  const rand = rng(seed), day = dayNumber(today);
  const pool = eligibleSentences(content, state);
  const byId = new Map(content.sentences.map(s => [s.id, s]));
  const boss = nextBoss(content, state, today);
  const bossTypes = new Set(boss?.types ?? []);
  const out = [], used = new Set();

  // 1) 復習（期限の古い順に最大2問）
  const due = state.reviews.filter(r => r.due <= day && byId.has(r.sid) && byId.get(r.sid).status !== 'hold')
    .sort((a, b) => a.due - b.due);
  for (const r of due) {
    if (out.filter(q => q.review).length >= 2) break;
    if (used.has(r.sid)) continue;
    const fmt = chooseFormat(byId.get(r.sid), state, rand, { avoid: r.avoid });
    if (!fmt) continue;
    out.push({ sid: r.sid, fmt, review: true }); used.add(r.sid);
  }

  // 2) 形式F を1問は入れる
  if (!out.some(q => q.fmt === 'F')) {
    const cands = pool.filter(s => !used.has(s.id) && applicableFormats(s).includes('F') && !graduated(state, s.id, 'F'));
    const s = pickWeighted(cands, x => sentenceWeight(x, state, bossTypes, focus), rand);
    if (s) { out.push({ sid: s.id, fmt: 'F', review: false }); used.add(s.id); }
  }

  // 3) 残りを重み付きで
  let guard = 0;
  while (out.length < SESSION_SIZE && guard++ < 200) {
    const cands = pool.filter(s => !used.has(s.id) && applicableFormats(s).some(f => !graduated(state, s.id, f)));
    if (!cands.length) break;
    const s = pickWeighted(cands, x => sentenceWeight(x, state, bossTypes, focus), rand);
    const fmt = chooseFormat(s, state, rand);
    if (!fmt) { used.add(s.id); continue; }
    out.push({ sid: s.id, fmt, review: false }); used.add(s.id);
  }
  // 復習を先頭、F を最後に（最後に骨格訳で締める）
  return [...out.filter(q => q.review), ...out.filter(q => !q.review && q.fmt !== 'F'), ...out.filter(q => !q.review && q.fmt === 'F')];
}

/** 1問の回答を状態に反映した新しい状態を返す。err は形式Fで選んだ誤答の誤読ID。 */
export function recordAnswer(state, s, fmt, ok, today, { err = null, review = false, t = Date.now() } = {}) {
  const st = structuredClone(state), day = dayNumber(today);
  const item = st.items[s.id] ??= { fmt: {}, seen: 0 };
  item.seen++;
  const rec = item.fmt[fmt] ??= { streak: 0, graduated: false, n: 0 };
  rec.n++;
  rec.streak = ok ? rec.streak + 1 : 0;
  if (rec.streak >= GRADUATE_STREAK) rec.graduated = true;

  for (const ty of s.types ?? []) {
    const x = st.typeStats[ty] ??= { n: 0, ok: 0 };
    x.n++; if (ok) x.ok++;
  }
  const e = ok ? null : (fmt === 'F' ? err : FORMAT_ERROR[fmt]);
  if (e) st.errorStats[e] = (st.errorStats[e] ?? 0) + 1;

  if (review) {   // 今日の復習を1つ消化
    const i = st.reviews.findIndex(r => r.sid === s.id && r.due <= day);
    if (i >= 0) st.reviews.splice(i, 1);
  }
  if (!ok) {      // 間違えたら翌日・3日後・7日後に、この形式を避けて戻す（予定は組み直す）
    st.reviews = st.reviews.filter(r => r.sid !== s.id);
    REVIEW_OFFSETS.forEach((off, k) => st.reviews.push({ sid: s.id, due: day + off, avoid: fmt, stage: k + 1 }));
  }
  if (st.boost.length && (s.types ?? []).some(ty => st.boost.includes(ty))) {
    st.boostLeft = (st.boostLeft ?? SESSION_SIZE) - 1;
    if (st.boostLeft <= 0) { st.boost = []; delete st.boostLeft; }
  }
  st.log.push({ t, sid: s.id, fmt, ok, err: e });
  return st;
}

// ---- 採点（タップ） ----
export function judgeTap(s, fmt, tapped) {
  const m = s.main;
  if (fmt === 'A') return tapped === m.s[1];
  if (fmt === 'B') return [m, ...(m.more ?? [])].some(c => c.v && tapped >= c.v[0] && tapped <= c.v[1]);
  if (fmt === 'C') return tapped === closableSpan(s).range[1];
  if (fmt === 'D') { const r = referentFor(s); return tapped >= r.range[0] && tapped <= r.range[1]; }
  throw new Error('tap 形式ではない: ' + fmt);
}

// ---- ボス ----
/** 撃破＝skeleton 種別がすべて「はい」かつ制限時間内。 */
export function judgeBoss(boss, answers, elapsedSec) {
  const cps = boss.checkpoints;
  const missed = cps.map((c, i) => ({ ...c, i })).filter(c => answers[c.i] !== true);
  const skeletonOk = cps.every((c, i) => c.kind !== 'skeleton' || answers[i] === true);
  const inTime = elapsedSec <= boss.limit_sec;
  return { defeated: skeletonOk && inTime, skeletonOk, inTime, missed };
}
export function recordBoss(state, boss, result, elapsedSec, t = Date.now()) {
  const st = structuredClone(state);
  const b = st.bosses[boss.id] ??= { status: 'tried', tries: [] };
  b.tries.push({ t, sec: elapsedSec, defeated: result.defeated, missed: result.missed.map(m => m.i) });
  if (result.defeated) b.status = 'defeated';
  if (!result.defeated) { st.boost = [...boss.types]; st.boostLeft = SESSION_SIZE; }
  return st;
}
export const defeatedCount = state => Object.values(state.bosses).filter(b => b.status === 'defeated').length;

// ---- 書き出し ----
export const sourceLabel = s => s.source.kind === 'seihon' ? `TR${s.source.no}` : `K${s.source.year}-${s.source.q}${s.source.part ?? ''}`;
export function joinTokens(s, from = 0, to = s.tokens.length - 1) {
  let out = '';
  for (let i = from; i <= to; i++) out += (i > from && (s.space_before?.[i] ?? true) ? ' ' : '') + s.tokens[i];
  return out;
}
export function mmss(sec) {
  const a = Math.abs(Math.round(sec));
  return `${sec < 0 ? '-' : ''}${Math.floor(a / 60)}:${String(a % 60).padStart(2, '0')}`;
}
export function bossCopyText(boss, result, elapsedSec) {
  const lines = [`【添削依頼】${boss.year}年度 (${boss.q})(${boss.part})`, `所要時間：${mmss(elapsedSec)}（制限 ${mmss(boss.limit_sec)}）`, `判定：${result.defeated ? '撃破' : '挑戦済み'}`];
  lines.push(result.missed.length ? '落としたチェックポイント：' : '落としたチェックポイント：なし');
  for (const m of result.missed) lines.push(`- [${m.kind}] ${m.text}`);
  lines.push('', '手書き答案の写真を添付します。訳の骨格（主語・述語・節の範囲・論理）を中心に添削してください。');
  return lines.join('\n');
}
/** 解剖で間違えた文の難語を、eitango の受け箱形式で。`語｜出典｜出会った一文｜誤読｜文脈での意味` */
/** 難語の発音・カタカナ・例文（content.words。キーは「語|文脈での意味」）。なければ空 */
export function cardExtra(content, word, meaning) {
  const w = content.words?.[`${word}|${meaning}`];
  return w ? { ipa: w.ipa ?? '', kana: w.kana ?? '', examples: w.ex ?? [] } : { ipa: '', kana: '', examples: [] };
}
/** 受け箱の中身（解剖で間違えた文の難語）。key は語＋文ID */
export function inboxEntries(content, state) {
  const byId = new Map(content.sentences.map(s => [s.id, s]));
  const seen = new Set(), out = [];
  for (const l of state.log) {
    if (l.ok) continue;
    const s = byId.get(l.sid); if (!s) continue;
    for (const h of s.hard ?? []) {
      const word = joinTokens(s, h.range[0], h.range[1]);
      const key = `${word}|${s.id}`; if (seen.has(key)) continue; seen.add(key);
      out.push({ key, word, tr: sourceLabel(s), sentence: s.text, err: l.err ?? '', meaning: h.ja, ...cardExtra(content, word, h.ja) });
    }
  }
  return out;
}
/** 単語カード（中の eitango）へ送る受け箱。まだ送っていない分だけ。誤読は語の読み違えではないので空にする */
export function inboxToSend(content, state) {
  const sent = new Set(state.inboxSent ?? []);
  return inboxEntries(content, state).filter(e => !sent.has(e.key));
}
export function inboxLines(content, state) {
  const byId = new Map(content.sentences.map(s => [s.id, s]));
  const seen = new Set(), out = [];
  for (const l of state.log) {
    if (l.ok) continue;
    const s = byId.get(l.sid); if (!s) continue;
    for (const h of s.hard ?? []) {
      const word = joinTokens(s, h.range[0], h.range[1]);
      const key = `${word}|${s.id}`; if (seen.has(key)) continue; seen.add(key);
      out.push([word, sourceLabel(s), s.text, l.err ?? '', h.ja].map(x => String(x).replaceAll('｜', '|')).join('｜'));
    }
  }
  return out;
}
export function weeklyText(content, state, now = Date.now()) {
  const since = now - 7 * 86400000, week = state.log.filter(l => l.t >= since);
  const lines = [`【週報】${new Date(now).toISOString().slice(0, 10)}`, `今週の回答：${week.length}問（正解 ${week.filter(l => l.ok).length}）`];
  const typ = Object.entries(state.typeStats).filter(([, x]) => x.n >= 3).map(([t, x]) => [t, x.ok / x.n, x.n]).sort((a, b) => a[1] - b[1]).slice(0, 3);
  lines.push('正答率の低い型：' + (typ.length ? typ.map(([t, a, n]) => `${t} ${Math.round(a * 100)}%（${n}問）`).join('、') : 'まだ少ない'));
  const err = Object.entries(state.errorStats).sort((a, b) => b[1] - a[1]).slice(0, 3);
  lines.push('多い誤読：' + (err.length ? err.map(([e, n]) => `${e} ${n}回`).join('、') : 'なし'));
  const bs = bossOrder(content.bosses).map(b => `${b.id}:${{ defeated: '撃破', tried: '挑戦済み' }[state.bosses[b.id]?.status] ?? '未挑戦'}`);
  lines.push(`ボス：撃破 ${defeatedCount(state)}/20（合格ライン（推定）${PASS_LINE}）`, bs.join(' '));
  if (state.flags.length) lines.push('「おかしい」と報告した文：' + [...new Set(state.flags)].join(', '));
  return lines.join('\n');
}

// ---- コンテンツの最低限の確認（読み込み画面用） ----
export function checkContent(c) {
  if (!c || !Array.isArray(c.sentences) || !Array.isArray(c.bosses)) return 'kasenbu-content.json の形ではありません';
  if (!c.sentences.length) return '文が入っていません';
  const bad = c.sentences.find(s => !s.id || !Array.isArray(s.tokens) || !s.main);
  if (bad) return `文の形が違います: ${bad.id ?? '(IDなし)'}`;
  return null;
}

// ---- 基礎講座 ----
// 今日の5問を押すたびに、講座を1回分はさむ。全部終われば（とばした回も含む）出ない。
const REL_WORDS = ['which', 'that', 'who', 'whom', 'whose', 'where', 'when', 'why'];
const PREPS = ['in', 'on', 'of', 'for', 'with', 'to', 'by', 'from', 'at', 'under', 'through', 'about', 'into', 'upon', 'without', 'among', 'between', 'against', 'over', 'during'];
const isW = t => /[A-Za-z]/.test(t);
const nWords = s => s.tokens.filter(isW).length;
const lower = (s, i) => (s.tokens[i] ?? '').toLowerCase();
const spansOf = (s, k) => (s.spans ?? []).filter(x => x.kind === k);
/** 講座の「本物の文」を選ぶ規則。キーは lessons.js の real。 */
export const EXAMPLE_RULES = {
  short: s => !!s.main.s && nWords(s) >= 5 && nWords(s) <= 12 && !(s.spans ?? []).length,
  verbs: s => !!s.main.s && nWords(s) >= 5 && nWords(s) <= 14 && s.main.v[1] > s.main.v[0],
  longsubj: s => !!s.main.s && s.tokens.slice(s.main.s[0], s.main.s[1] + 1).filter(isW).length >= 4 && nWords(s) <= 20,
  relword: s => spansOf(s, 'REL').some(x => REL_WORDS.includes(lower(s, x.range[0]))),
  contact: s => spansOf(s, 'REL').some(x => !REL_WORDS.includes(lower(s, x.range[0])) && !PREPS.includes(lower(s, x.range[0]))),
  prepwh: s => spansOf(s, 'REL').some(x => PREPS.includes(lower(s, x.range[0])) && ['which', 'whom'].includes(lower(s, x.range[0] + 1))),
  postptc: s => spansOf(s, 'PTC').some(x => x.head != null),
  ins: s => spansOf(s, 'INS').length > 0,
  nouncl: s => spansOf(s, 'NOUNCL').length > 0,
  ref: s => (s.referents ?? []).some(r => !r.sent),
  conn: s => (s.connectors ?? []).length > 0,
  leadptc: s => spansOf(s, 'PTC').some(x => x.head == null) || ((s.types ?? []).includes('PTC') && !spansOf(s, 'PTC').length),
  negcmp: s => (s.types ?? []).some(t => t === 'NEGCMP' || t === 'SOTHAT'),
  long: s => nWords(s) >= 22 && (s.spans ?? []).length >= 2,
};
/** 残りの講座があれば次の講座の番号。全部終わって（またはとばして）いれば null。押すたびに出す。 */
export function lessonDue(state, today, total) {
  const L = state.lessons ?? { next: 0 };
  return L.next >= total ? null : L.next;
}
/** 講座の本物の例文。正本の文から、規則に合い、まだ講座で使っていない文を、短い順に。 */
export function pickExample(content, state, rule) {
  const f = EXAMPLE_RULES[rule]; if (!f) return null;
  const usedEx = new Set(state.lessons?.examples ?? []);
  const cands = content.sentences.filter(s => s.status !== 'hold' && s.source.kind === 'seihon' && f(s))
    .sort((a, b) => nWords(a) - nWords(b) || (a.id < b.id ? -1 : 1));
  return cands.find(s => !usedEx.has(s.id)) ?? cands[0] ?? null;
}
export function recordLesson(state, idx, today, exampleId = null, { skipped = false } = {}) {
  const st = structuredClone(state);
  const L = st.lessons ??= { next: 0, day: null, examples: [] };
  L.examples ??= [];
  if (idx >= L.next) L.next = idx + 1;
  L.day = dayNumber(today);
  if (exampleId) { L.examples.push(exampleId); (L.exampleOf ??= {})[idx] = exampleId; }
  L.skipped ??= [];
  if (skipped) { if (!L.skipped.includes(idx)) L.skipped.push(idx); }
  else L.skipped = L.skipped.filter(x => x !== idx);   // とばした回を見直して最後まで進めば、終えた扱い
  return st;
}
/** 講座の状態：'done'（終えた）／'skipped'（とばした）／null（まだ） */
export function lessonStatus(state, idx) {
  const L = state.lessons ?? { next: 0 };
  if (idx >= (L.next ?? 0)) return null;
  return (L.skipped ?? []).includes(idx) ? 'skipped' : 'done';
}

// ---- 入口（docs/GAME.md ステップ1） ----
/** 読み上げの区切り。主節の主語の終わり、節・挿入の始まりと終わりで切る。返り値は文字列の配列 */
export function speechChunks(s) {
  const n = s.tokens.length, cut = new Set();
  if (s.main?.s) cut.add(s.main.s[1] + 1);
  for (const sp of s.spans ?? []) { cut.add(sp.range[0]); cut.add(sp.range[1] + 1); }
  const out = [];
  let a = 0;
  for (let i = 1; i <= n; i++) {
    if (i === n || cut.has(i)) {
      const t = joinTokens(s, a, i - 1).trim();
      if (/[A-Za-z0-9]/.test(t)) out.push(t);
      else if (out.length && t) out[out.length - 1] += t;   // 句読点だけのかたまりは前に付ける
      a = i;
    }
  }
  return out;
}
/** 中の eitango にパックが開けられる状態か（開封途中を含む）。eitango の charge() と同じ計算。満タン＝6時間 */
export const EITANGO_FULL = 6 * 3600e3;
export function packReady(eit, now = Date.now()) {
  if (!eit || eit.v !== 1 || typeof eit.charge !== 'number') return false;
  if (eit.pending && Array.isArray(eit.pending.cards) && eit.pending.cards.length) return true;
  let c = eit.charge;
  if (c < EITANGO_FULL) c = Math.min(EITANGO_FULL, c + Math.max(0, now - (eit.chargeAt ?? now)));
  return c >= EITANGO_FULL;
}
/** タイトルに出す文：前日までに外した文のうち新しいもの（出せる文に限る）。なければ null */
export function titleSentence(content, state, today) {
  const pool = new Map(eligibleSentences(content, state).map(s => [s.id, s]));
  const d = dayNumber(today);
  for (let i = state.log.length - 1; i >= 0; i--) {
    const l = state.log[i];
    if (l.ok || !pool.has(l.sid)) continue;
    if (l.t && dayNumber(new Date(l.t)) >= d) continue;   // 今日外した文は出さない（前日まで）
    return pool.get(l.sid);
  }
  return null;
}

// ---- ステータス（docs/GAME.md 3.5）：6つのパラメータ。最近の命中率で上下し、休むとさびる ----
const hasType = (s, ts) => (s.types ?? []).some(t => ts.includes(t));
export const STATS = [
  { key: 'core', name: '芯', color: 'subj', test: (s, f) => f === 'A' || f === 'B' },
  { key: 'bracket', name: '括弧', color: 'clause', test: (s, f) => f === 'C' || (f === 'F' && hasType(s, ['REL', 'NOUNCL', 'PTC'])) },
  { key: 'ins', name: '割り込み', color: 'clause', test: s => hasType(s, ['INS']) },
  { key: 'ref', name: '指す先', color: 'ref', test: (s, f) => f === 'D' || (f === 'F' && hasType(s, ['REF', 'IT'])) },
  { key: 'logic', name: '向き', color: 'logic', test: (s, f) => f === 'E' || (f === 'F' && hasType(s, ['CONJ'])) },
  { key: 'unknown', name: '未知語', color: 'verb', test: (s, f) => f === 'F' },
];
export const STAT_WINDOW = 20, STAT_MIN = 5, STAT_LINE = 80;
/** さび：最後の回答から2日目以降、1日ごとに −2（最大 −20） */
export const rustFor = days => days >= 2 ? Math.min(20, (days - 1) * 2) : 0;
/** パラメータの値。{ key: { value（0〜100、計測中は null）, n, rust, best } } */
export function statsFor(content, state, now = Date.now()) {
  const byId = new Map(content.sentences.map(s => [s.id, s]));
  const today = dayNumber(new Date(now)), out = {};
  for (const st of STATS) {
    const hits = [];
    let last = null;
    for (let i = state.log.length - 1; i >= 0 && hits.length < STAT_WINDOW; i--) {
      const l = state.log[i], s = byId.get(l.sid);
      if (!s || !st.test(s, l.fmt)) continue;
      hits.push(l.ok ? 1 : 0);
      if (last == null && l.t) last = l.t;
    }
    const n = hits.length;
    const rust = last == null ? 0 : rustFor(today - dayNumber(new Date(last)));
    const value = n < STAT_MIN ? null : Math.max(0, Math.round(100 * hits.reduce((a, b) => a + b, 0) / n) - rust);
    out[st.key] = { value, n, rust, best: state.statBest?.[st.key] ?? null };
  }
  return out;
}
/** 対戦の前後で動いたパラメータ。自己ベストも返す */
export function statChanges(before, after) {
  return STATS.map(st => {
    const a = before[st.key]?.value, b = after[st.key]?.value;
    if (b == null) return null;
    const best = after[st.key].best;
    const ref = best ?? a;   // 自己ベストは、記録がまだなければ対戦前の値と比べる
    return { key: st.key, name: st.name, from: a, to: b, diff: a == null ? null : b - a, newBest: ref != null && b > ref };
  }).filter(x => x && (x.diff == null || x.diff !== 0 || x.newBest));
}
export function recordBest(state, stats) {
  const st = structuredClone(state);
  st.statBest ??= {};
  for (const k of Object.keys(stats)) { const v = stats[k].value; if (v != null && (st.statBest[k] == null || v > st.statBest[k])) st.statBest[k] = v; }
  return st;
}

// ---- 技と対戦（docs/GAME.md ステップ2） ----
const subjWords = s => s.main?.s ? s.tokens.slice(s.main.s[0], s.main.s[1] + 1) : [];
const spanAt = s => closableSpan(s);
/** 技 i（0始まり、lessons.js の順）が、この文・この形式のターンに効くか */
export const SKILL_FITS = [
  /* 0 芯を取る */ (s, f) => (f === 'A' || f === 'B') && !(s.spans ?? []).length,
  /* 1 動詞を見分ける */ (s, f) => f === 'B' && ((s.types ?? []).includes('VPRED') || s.main.v[1] > s.main.v[0]),
  /* 2 飾りを薄くする */ (s, f) => f === 'A' && subjWords(s).some(t => PREPS.includes(t.toLowerCase())),
  /* 3 先に述語を探す */ (s, f) => f === 'A' && subjWords(s).filter(isW).length >= 4,
  /* 4 （ ）を閉じる */ (s, f) => f === 'C' && spanAt(s)?.kind === 'REL' && REL_WORDS.includes(lower(s, spanAt(s).range[0])),
  /* 5 消えた which を補う */ (s, f) => f === 'C' && spanAt(s)?.kind === 'REL' && !REL_WORDS.includes(lower(s, spanAt(s).range[0])) && !PREPS.includes(lower(s, spanAt(s).range[0])),
  /* 6 前置詞＋which をほどく */ (s, f) => f === 'C' && spanAt(s)?.kind === 'REL' && PREPS.includes(lower(s, spanAt(s).range[0])),
  /* 7 -ing／-ed を（ ）に入れる */ (s, f) => f === 'C' && spanAt(s)?.kind === 'PTC' && spanAt(s).head != null,
  /* 8 割り込みを飛ばす */ (s, f) => (f === 'A' || f === 'B') && spansOf(s, 'INS').length > 0,
  /* 9 名詞のかたまりにする */ (s, f) => f === 'C' && spanAt(s)?.kind === 'NOUNCL',
  /* 10 指す先を決める */ (s, f) => f === 'D',
  /* 11 向きを読む */ (s, f) => f === 'E',
  /* 12 文頭・文末の -ing を切る */ (s, f) => f === 'C' && spanAt(s)?.kind === 'PTC' && spanAt(s).head == null,
  /* 13 組を探す */ (s, f) => f === 'F' && (s.types ?? []).some(t => t === 'SOTHAT' || t === 'NEGCMP'),
  /* 14 〔？〕のまま進む */ (s, f) => f === 'F',
];
export const fittingSkills = (s, fmt) => SKILL_FITS.map((f, i) => f(s, fmt) ? i : -1).filter(i => i >= 0);
/** 持っている技（覚えた・知っていた） */
export const ownedSkills = state => Array.from({ length: Math.min(state.lessons?.next ?? 0, SKILL_FITS.length) }, (_, i) => i);
/**
 * 技を選ぶ3枚。正解はちょうど1枚（効く技のうち持っているもの）、はずれ2枚は「この文・形式に効かない」持っている技。
 * 作れないとき（効く技を持っていない、持ち技が足りない）は { choices: null, fits, missing }。missing は効くが未習得の技
 */
export function skillChoice(s, fmt, state, rand = Math.random) {
  const fits = fittingSkills(s, fmt), owned = ownedSkills(state);
  const good = fits.filter(i => owned.includes(i)), missing = fits.filter(i => !owned.includes(i));
  const bad = owned.filter(i => !fits.includes(i));
  if (!good.length || bad.length < 2) return { choices: null, fits, missing };
  const pick = a => a.splice(Math.floor(rand() * a.length), 1)[0];
  const g = good.slice(), b = bad.slice();
  const choices = [pick(g), pick(b), pick(b)];
  for (let i = choices.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [choices[i], choices[j]] = [choices[j], choices[i]]; }
  return { choices, fits, missing };
}
/** 技のレベル。効いた回数（経験値）3・8・15・25 で Lv2〜5 */
export const SKILL_LV = [0, 3, 8, 15, 25];
export function skillLevel(xp = 0) {
  let lv = 1; for (let i = 1; i < SKILL_LV.length; i++) if (xp >= SKILL_LV[i]) lv = i + 1;
  const next = SKILL_LV[lv] ?? null;
  return { lv, xp, next };
}
/** 1ターンの結果。picked＝選んだ技（技選びがなかったら null）。返り値 { kind: 'crit'|'hit'|'miss', damage } */
export function turnResult(fits, picked, ok) {
  if (!ok) return { kind: 'miss', damage: 1 };
  if (picked == null) return { kind: 'hit', damage: 0 };
  return fits.includes(picked) ? { kind: 'crit', damage: 0 } : { kind: 'hit', damage: 1 };
}
export const MAX_HP = 3;
/** 対戦の記録と技の経験値を状態に入れる */
export function recordTurn(state, { picked, kind }) {
  const st = structuredClone(state);
  if (kind === 'crit' && picked != null) { st.skillXp ??= {}; st.skillXp[picked] = (st.skillXp[picked] ?? 0) + 1; }
  return st;
}
export function recordBattle(state, b) {
  const st = structuredClone(state);
  (st.battles ??= []).push(b);
  if (st.battles.length > 500) st.battles = st.battles.slice(-500);
  return st;
}

// ---- 今日の戦績（ストーリー用） ----
/** 今日の戦績。英文は含めない（数字・パラメータ名だけ） */
export function todayReport(content, state, now = Date.now()) {
  const d = new Date(now), start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const bs = (state.battles ?? []).filter(b => b.t >= start);
  const turns = bs.reduce((a, b) => a + b.turns, 0), hits = bs.reduce((a, b) => a + b.hits, 0);
  const before = statsFor(content, { ...state, log: state.log.filter(l => (l.t ?? 0) < start) }, start);
  const after = statsFor(content, state, now);
  const changes = STATS.map(st => {
    const a = before[st.key].value, b = after[st.key].value;
    if (b == null) return null;
    return { key: st.key, name: st.name, from: a, to: b, diff: a == null ? null : b - a, best: a != null && b > a && b >= (state.statBest?.[st.key] ?? 0) };
  }).filter(x => x && x.diff !== 0);
  const net = changes.reduce((a, c) => a + (c.diff ?? 0), 0);
  const answers = state.log.filter(l => (l.t ?? 0) >= start).length;
  return {
    battles: bs.length, wins: bs.filter(b => b.win).length, losses: bs.filter(b => !b.win).length,
    perfect: bs.filter(b => b.win && b.hp === MAX_HP).length, turns, hits, crit: bs.reduce((a, b) => a + (b.crit ?? 0), 0),
    rate: turns ? Math.round(100 * hits / turns) : null, answers, stats: after, changes, net,
    mood: !answers ? 'none' : changes.some(c => c.best) ? 'best' : net > 0 ? 'up' : net < 0 ? 'down'
      : turns && hits / turns >= 0.8 ? 'good' : turns && hits / turns < 0.5 ? 'weak' : 'flat',
  };
}

// ---- ボスの装甲（docs/GAME.md ステップ3。簡易版：装甲と割れ具合だけ） ----
// 次のボスの型ごとに ARMOR 点の装甲。その型を持つ文で命中すると1、抜群なら2割れる。全部割れたら「挑戦可能」
export const ARMOR = 6;
export function armorOf(state, boss) {
  const a = state.armor?.[boss.id] ?? {};
  const per = boss.types.map(t => ({ type: t, broken: Math.min(ARMOR, a[t] ?? 0) }));
  const broken = per.reduce((x, p) => x + p.broken, 0), total = boss.types.length * ARMOR;
  return { per, broken, total, ready: total > 0 && broken >= total };
}
/** 1ターンの命中で次のボスの装甲を割る。返り値 { state, hit: [{type, n}] } */
export function crackArmor(state, boss, s, kind) {
  if (!boss || kind === 'miss') return { state, hit: [] };
  const n = kind === 'crit' ? 2 : 1, st = structuredClone(state), hit = [];
  const a = ((st.armor ??= {})[boss.id] ??= {});
  for (const t of boss.types) {
    if (!(s.types ?? []).includes(t) || (a[t] ?? 0) >= ARMOR) continue;
    const before = a[t] ?? 0; a[t] = Math.min(ARMOR, before + n); hit.push({ type: t, n: a[t] - before });
  }
  return { state: st, hit };
}

// ---- ボスの選出と持ち込み（docs/GAME.md ステップ3） ----
// チェックポイントの文言から、効く技を機械的に決める（content 側に cp.skills があればそれを使う）。語の項目は技に結びつけない
const CP_RULES = [
  [/主語|述語/, [0, 3]],
  [/述語を[^、。]*\s(has|have|had|is|are|was|were|can|could|will|would|might|may|must)\b|助動詞|VPRED/, [1]],
  [/関係詞節|にかかる節/, [4]],
  [/\b(in|of|with|to|for|by|on|at|from|about)\s+(which|whom)\b|with までを関係詞節/, [6]],
  [/接触節/, [5]],
  [/にかかる分詞|後置修飾|にかかる過去分詞/, [7]],
  [/挿入|ダッシュ|割り込/, [8]],
  [/that\s?節|の内容|目的語（|how\s?以下|what\s|名詞節/, [9]],
  [/\b(it|It|they|They|this|This|That|that|these|those|other|none|one|its)\s+を[^、。]*(とし|を指す|と取り)|を指す/, [10]],
  [/順接|逆接|譲歩|理由として|理由で|目的として/, [11]],
  [/分詞構文|に続く分詞|添える分詞|の結果/, [12]],
  [/ではなく|倒置|強調構文|の形で訳し|not\s|so\s|than|しすぎる|並べ|並ぶ/, [13]],
];
export function checkpointSkills(cp) {
  if (Array.isArray(cp.skills)) return cp.skills;
  if (cp.kind !== 'skeleton') return [];
  const out = new Set();
  for (const [re, ks] of CP_RULES) if (re.test(cp.text)) ks.forEach(k => out.add(k));
  if (!out.size) out.add(0);
  return [...out].sort((a, b) => a - b);
}
/** そのボスに効く技（骨格の項目に結びついた技の和）。{ skill: 何項目に効くか } */
export function bossSkills(boss) {
  const m = {};
  for (const cp of boss.checkpoints ?? []) for (const k of checkpointSkills(cp)) m[k] = (m[k] ?? 0) + 1;
  return m;
}
export const CARRY = 3;
/** 落とした骨格の項目を、持ち込んだ技で分ける。carried＝持ち込んだ技の番号 */
export function carryVerdict(boss, missedIdx, carried = []) {
  return missedIdx.map(i => boss.checkpoints[i]).filter(cp => cp && cp.kind === 'skeleton').map(cp => {
    const ks = checkpointSkills(cp), had = ks.filter(k => carried.includes(k));
    return { text: cp.text, skills: ks, kind: had.length ? 'weak' : 'miss', had };
  });
}

// ---- 資源（docs/GAME.md ステップ4。カタン） ----
// 資源は6つのパラメータと同じ6種。命中した文が入るパラメータの資源が1つ（抜群なら2つ）たまる。
// 技の資源を RES_COST 使うと、その技の経験値が1増える。資源どうしは BANK_RATE 対1で交換できる。
export const SKILL_STAT = ['core', 'core', 'core', 'core', 'bracket', 'bracket', 'bracket', 'bracket', 'ins', 'bracket', 'ref', 'logic', 'bracket', 'unknown', 'unknown'];
export const RES_COST = 4, BANK_RATE = 4;
export function gainResources(state, s, fmt, kind) {
  if (kind === 'miss') return { state, got: [] };
  const n = kind === 'crit' ? 2 : 1, st = structuredClone(state), got = [];
  st.res ??= {};
  for (const x of STATS) if (x.test(s, fmt)) { st.res[x.key] = (st.res[x.key] ?? 0) + n; got.push({ key: x.key, name: x.name, n }); }
  return { state: st, got };
}
export function strengthen(state, skill) {
  const key = SKILL_STAT[skill];
  if (!ownedSkills(state).includes(skill) || (state.res?.[key] ?? 0) < RES_COST) return null;
  const st = structuredClone(state);
  st.res[key] -= RES_COST;
  (st.skillXp ??= {})[skill] = (st.skillXp[skill] ?? 0) + 1;
  return st;
}
export function trade(state, from, to) {
  if (from === to || (state.res?.[from] ?? 0) < BANK_RATE) return null;
  const st = structuredClone(state);
  st.res[from] -= BANK_RATE; st.res[to] = (st.res[to] ?? 0) + 1;
  return st;
}

// ---- 構文カード図鑑（docs/GAME.md ステップ4） ----
// 卒業した文（どれかの形式で3回連続命中）を集める。型の多い文ほどレア（◆1〜3）
export const rarityOf = s => (s.types ?? []).length >= 4 ? 3 : (s.types ?? []).length >= 2 ? 2 : 1;
export function collection(content, state) {
  const out = [];
  for (const s of content.sentences) {
    const it = state.items?.[s.id];
    if (!it || !Object.values(it.fmt ?? {}).some(r => r.graduated)) continue;
    if (s.source.kind === 'kakomon' && content.bosses.some(b => b.sealed && b.year === s.source.year)) continue;
    out.push({ s, rarity: rarityOf(s) });
  }
  return out.sort((a, b) => b.rarity - a.rarity);
}

// ---- 記録の書き出し・読み込み（アイコンを入れ直す・機種を変えるとき用） ----
// 学習の状態（IndexedDB の state）と、下線部・中の単語カードの localStorage をまとめて1つの JSON にする。
// APIキーは入れない（ファイルが iCloud に残るため）。コンテンツも入れない（別に iCloud にある）。
export const BACKUP_KIND = 'kasenbu-backup';
// bunka:knowledge（浜通りの知識）は個人的な内容なので、元の用語カードと同じく書き出さない
const BACKUP_KEY = /^(kasenbu:|eigo:|eitango\.|bunka:)/, BACKUP_SKIP = new Set(['kasenbu:apikey', 'eigo:apikey', 'bunka:apikey', 'bunka:knowledge']);
export const backupKeyOk = k => BACKUP_KEY.test(k) && !BACKUP_SKIP.has(k);
/** ls: { key: 文字列 } */
export function makeBackup(state, ls, now = Date.now()) {
  const local = {};
  for (const [k, v] of Object.entries(ls)) if (backupKeyOk(k) && typeof v === 'string') local[k] = v;
  return { kind: BACKUP_KIND, v: 1, at: new Date(now).toISOString(), state, local };
}
/** 読み込む前の確認。おかしければ { error }。よければ { state, local, summary } */
export function readBackup(obj) {
  if (!obj || obj.kind !== BACKUP_KIND || obj.v !== 1) return { error: '下線部の記録ファイルではない' };
  if (!obj.state || typeof obj.state !== 'object' || !Array.isArray(obj.state.log)) return { error: '記録の中身が壊れている' };
  const local = {};
  for (const [k, v] of Object.entries(obj.local ?? {})) if (backupKeyOk(k) && typeof v === 'string') local[k] = v;
  let cards = 0;
  try { cards = Object.keys(JSON.parse(local['eitango.v1'] ?? '{}').owned ?? {}).length; } catch {}
  let terms = 0;
  try { terms = Object.keys(JSON.parse(local['bunka:state.v1'] ?? '{}').owned ?? {}).length; } catch {}
  const st = obj.state;
  return { state: st, local, summary: { at: obj.at, answers: st.log.length, battles: (st.battles ?? []).length, skills: Math.min(st.lessons?.next ?? 0, SKILL_FITS.length), defeated: defeatedCount({ bosses: st.bosses ?? {} }), cards, terms } };
}
export const backupSummaryText = m => `${m.at ? m.at.slice(0, 10) + ' の記録　' : ''}解いた数 ${m.answers}・対戦 ${m.battles}・技 ${m.skills}・撃破 ${m.defeated}・単語カード ${m.cards}枚・用語カード ${m.terms ?? 0}枚`;

// ---- 用語の日課（docs/SENMON.md 2.）：今日の5問のあとに、中の用語カードでやることを1つだけ決める ----
// 電車で片手でできるものだけ。模擬セット（紙）は家でやるので日課にはせず、間が空いたら一言だけ添える。
// b は用語カードの記録（localStorage 'bunka:state.v1'）。ゲージの決まりは単語カードと同じ（6時間で1パック）
export const TERM_TASKS = {
  open: 'パックを開ける（5枚）',
  ctest: 'コレクションテスト（キラの語を覚え直す）',
  cloze: '穴埋め（説明文の5つの穴）',
};
export function termTask(b, now = Date.now()) {
  if (!b || b.v !== 1) return 'open';                 // まだ一度も開いていない＝初期の2パックがある
  if (packReady(b, now)) return 'open';
  if (Object.values(b.owned ?? {}).some(o => o && o.kira)) return 'ctest';
  return 'cloze';
}
/** 最後に模擬セットをしてからの日数。一度もなければ null */
export function mockAgo(b, now = Date.now()) {
  const last = (b?.mocks ?? []).at(-1);
  return last?.at ? Math.floor((now - last.at) / 864e5) : null;
}
export const MOCK_NUDGE_DAYS = 7;

// ---- 用語の今日（トップと戦績に出す）。b は用語カードの記録（localStorage 'bunka:state.v1'） ----
export function termToday(b, now = Date.now()) {
  const d = new Date(now), start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const owned = Object.values(b?.owned ?? {}), day = b?.day?.d === key ? b.day : {};
  const mocks = (b?.mocks ?? []).filter(m => m.at >= start);
  const ron = Object.values(b?.ron ?? {});
  const tries = ron.flatMap(r => r.tries ?? []).filter(t => t.at >= start);
  const n = k => day[k] ?? 0;
  const r = {
    owned: owned.length, kira: owned.filter(o => o?.kira).length, newCards: owned.filter(o => (o?.first ?? 0) >= start).length,
    quiz: n('quiz'), quizOk: n('quizOk'), cloze: n('cloze'), clozeOk: n('clozeOk'), ct: n('ct'), ctOk: n('ctOk'),
    mocks: mocks.length, mockScore: mocks.reduce((s, m) => s + m.score, 0), mockMax: mocks.reduce((s, m) => s + (m.wrote?.length ?? 0) * 3, 0),
    ron: tries.length, ronWin: tries.filter(t => t.win).length, ronDefeated: ron.filter(x => x.win).length,
    lastMock: (b?.mocks ?? []).at(-1) ?? null,
  };
  r.answered = r.quiz + r.cloze + r.ct;
  r.acts = r.answered + r.mocks + r.ron + r.newCards;
  return r;
}
