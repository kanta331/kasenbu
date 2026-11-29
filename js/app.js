// 画面。状態の計算は logic.js、保存は db.js。
import * as L from './logic.js';
import * as DB from './db.js';
import { LESSONS, exampleHTML } from './lessons.js';
import * as T from './sensei.js';
import { sfx, muted, setMuted } from './sfx.js';
import * as Voice from './speech.js';
import { LINES, STORY, line } from './lines.js';

const $app = document.getElementById('app');
const KIND_OPEN = { INS: '[', default: '(' }, KIND_CLOSE = { INS: ']', default: ')' };
const ERROR_NAME = {
  E1: '節を閉じずに、主節の動詞を節の中にかけた', E2: '前置詞＋関係詞で主語と目的語を逆にした', E3: '知らない語で止まった',
  E4: '論理語を逆に読んだ', E5: '動詞＋名詞の熟語をばらした', E6: '命令文を名詞のかたまりに読んだ',
  E7: '形の似た語と取り違えた', E8: '原文にない語を補った', E9: '指示語の指す先を取り違えた',
};
const PROMPT = {
  A: '主節の主語はどこまでか。主語の最後の語をタップ。',
  B: '主節の述語動詞をタップ。',
  C: '開き括弧（ が閉じる位置をタップ。節の最後の語を押す。',
  D: '色の付いた語が指す語句をタップ。',
  E: '色の付いた語の論理はどれか。',
  F: '〔？〕は知らない語。骨格として正しい訳を選ぶ。',
};

let content = null, state = null;
const today = () => new Date();
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const save = () => DB.put('state', state);
const byId = id => content.sentences.find(s => s.id === id);
const isWord = t => /[A-Za-z0-9〔]/.test(t);

function toast(msg) {
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg;
  document.body.append(t); setTimeout(() => t.remove(), 1800);
}
async function copy(text, msg = 'コピーした') {
  try { await navigator.clipboard.writeText(text); }
  catch { const ta = document.createElement('textarea'); ta.className = 'copy'; ta.value = text; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); }
  toast(msg);
}
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
function view(html, dock = '') {
  Voice.stop();
  $app.classList.remove('locked');
  $app.innerHTML = html + (dock ? `<div class="dock"><div>${dock}</div></div>` : '');
  window.scrollTo(0, 0);
}

// ---- 文の描画 ----
/**
 * opts.tap: 押せる語の判定 (i)=>bool / opts.mark: 'all'（解説）| 'none' / opts.brackets: 表示する spans
 * opts.highlight: {ref, logic} 問題で色を付ける語 / opts.tokens: 置き換えたトークン列（形式F）
 */
function sentenceHTML(s, opts = {}) {
  const toks = opts.tokens ?? s.tokens.map((t, i) => ({ t, i, ws: s.space_before?.[i] ?? true }));
  const n = s.tokens.length, cls = Array.from({ length: n }, () => new Set());
  const opens = Array.from({ length: n }, () => []), closes = Array.from({ length: n }, () => []);
  if (opts.mark === 'all') {
    const m = s.main;
    for (const c of [m, ...(m.more ?? [])]) {
      if (c.s) for (let i = c.s[0]; i <= c.s[1]; i++) if (isWord(s.tokens[i])) cls[i].add('subj');
      for (let i = c.v[0]; i <= c.v[1]; i++) cls[i].add('verb');
    }
    for (const r of s.referents ?? []) {
      cls[r.token].add('ref');
      if (!r.sent) for (let i = r.range[0]; i <= r.range[1]; i++) cls[i].add('refdst');
    }
    for (const c of s.connectors ?? []) cls[c.token].add('logic');
    for (const sp of s.spans ?? []) if (sp.head != null && sp.kind !== 'INS') cls[sp.head].add('head');
  }
  for (const sp of opts.brackets ?? (opts.mark === 'all' ? s.spans ?? [] : [])) {
    opens[sp.range[0]].push(KIND_OPEN[sp.kind] ?? KIND_OPEN.default);
    if (sp.range[1] != null) closes[sp.range[1]].unshift(KIND_CLOSE[sp.kind] ?? KIND_CLOSE.default);
  }
  for (const i of opts.highlight?.ref ?? []) cls[i].add('ref');
  for (const i of opts.highlight?.logic ?? []) cls[i].add('logic');
  for (const i of opts.highlight?.refdst ?? []) cls[i].add('refdst');

  let html = '';
  toks.forEach((x, k) => {
    const i = x.i;
    if (k > 0 && x.ws) html += '</span> <span class="nw">';   // 句読点・括弧は前後の語と離さない
    if (i != null) html += opens[i].map(b => `<span class="br">${b}</span>`).join('');
    const c = i != null ? [...cls[i]] : [];
    if (x.hole) c.push('hole');
    const tap = i != null && opts.tap?.(i);
    if (tap) c.push('tap');
    html += `<span class="tok ${c.join(' ')}"${tap ? ` data-i="${i}"${opts.sid ? ` data-sid="${opts.sid}"` : ''}` : ''}>${esc(x.t)}</span>`;
    if (i != null) html += closes[i].map(b => `<span class="br">${b}</span>`).join('');
  });
  return `<div class="sent${opts.prev ? ' prev' : ''}"><span class="nw">${html}</span></div>`;
}
/** 形式F：難語の範囲を〔？〕1つにまとめたトークン列 */
function holeTokens(s) {
  const out = [], hard = s.hard ?? [];
  for (let i = 0; i < s.tokens.length; i++) {
    const h = hard.find(x => x.range[0] === i);
    if (h) { out.push({ t: '〔？〕', i: null, ws: s.space_before?.[i] ?? true, hole: true }); i = h.range[1]; continue; }
    out.push({ t: s.tokens[i], i, ws: s.space_before?.[i] ?? true });
  }
  return out;
}
const legend = `<div class="legend"><i style="color:var(--subj)">下線</i>＝主語　<i style="color:var(--verb)">太字</i>＝述語　<i style="color:var(--clause)">( )</i>＝節・句　<i style="color:var(--clause)">[ ]</i>＝挿入　<i style="color:var(--ref)">紫</i>＝指示語と指す先　<i style="color:var(--logic)">金</i>＝論理語</div>`;

// ---- 読み込み ----
function showLoad(msg = '') {
  view(`<h1>英語のコンテンツ</h1>
    <p>英語の練習には、Mac で作ったコンテンツ（<b>kasenbu-content.json</b>）を読み込む。iCloud Drive などに置いたファイルを選ぶ。以後はオフラインで動く。</p>
    ${msg ? `<p style="color:var(--verb)">${esc(msg)}</p>` : ''}
    <input id="file" type="file" accept=".json,application/json" style="display:none">`,
    `<button class="btn" id="pick">コンテンツを読み込む</button>${content ? '' : '<button class="btn sub" id="restore">前の記録を読み込む（入れ直したとき）</button>'}<button class="btn sub" id="back">やめる</button>`);
  document.getElementById('restore')?.addEventListener('click', loadBackup);
  const f = document.getElementById('file');
  document.getElementById('pick').onclick = () => f.click();
  document.getElementById('back').onclick = showTop;
  f.onchange = async () => {
    try {
      const c = JSON.parse(await f.files[0].text());
      const e = L.checkContent(c);
      if (e) return showLoad(e);
      await DB.put('content', c); content = c;
      toast(`${c.sentences.length}文・ボス${c.bosses.length}体・論述${(c.essays ?? []).length}問を読み込んだ`);
      showTop();
    } catch (e) { showLoad('読み込めませんでした：' + e.message); }
  };
}

// ---- ホーム ----
const STATUS = { defeated: '撃破', tried: '挑戦済み' };
function showHome() {
  const t = today(), next = L.nextBoss(content, state, t);
  const bosses = new Map(content.bosses.map(b => [b.id, b]));
  let grid = '';
  for (const y of [2022, 2023, 2024, 2025, 2026]) {
    const locked = !L.isUnsealed(y, t);
    grid += `<div class="year">${y}年度${locked ? '　<span class="muted">1月に開封</span>' : ''}</div><div class="bosses">`;
    for (const [q, p] of [[1, 'a'], [1, 'b'], [2, 'a'], [2, 'b']]) {
      const id = `K${y}-${q}-${p}`, b = bosses.get(id);
      if (!b) { grid += `<div class="boss sealed"><span class="lbl">(${q})${p}</span><span class="st">データなし</span></div>`; continue; }
      const st = state.bosses[id]?.status;
      const ar = L.armorOf(state, b), showAr = !locked && st !== 'defeated';
      const c = ['boss', st ?? '', locked ? 'sealed' : '', next?.id === id ? 'next' : '', showAr && ar.ready ? 'ready' : ''].join(' ');
      grid += `<button class="${c}" data-boss="${id}"><span class="lbl">(${q})${p}</span>
        <span class="st">${locked ? '封印' : STATUS[st] ?? '未挑戦'}${next?.id === id ? '・次' : ''}</span>
        <span class="tags">${b.types.map(x => `<span class="tag">${x}</span>`).join('')}</span>${showAr && ar.broken ? `<span class="armor"><i style="width:${Math.round(100 * ar.broken / ar.total)}%"></i></span>${ar.ready ? '<span class="st rdy">挑戦可能</span>' : ''}` : ''}</button>`;
    }
    grid += '</div>';
  }
  view(`<div class="top"><h1><button class="link back-top" id="toTop">← トップ</button>英語</h1><span><a class="link" href="eitango/">単語カード</a><button class="link" id="lessons">技</button><button class="link" id="resLink">資源</button><button class="link" id="dexLink">図鑑</button><button class="link" id="storyLink">戦績</button><button class="link" id="export">書き出し</button></span></div>
    <div class="stats">
      <div class="stat"><b>${Math.max(0, L.daysUntilExam(t))}</b><span>試験まであと（日）</span></div>
      <div class="stat"><b>${L.defeatedCount(state)}<small style="font-size:16px">/20</small></b><span>骨格を取り切れた下線部（合格ライン（推定）${L.PASS_LINE}）</span></div>
    </div>
    ${statusHTML(L.statsFor(content, state))}
    ${grid}`,
    `${lessonNote()}<button class="btn" id="go">対戦</button>`);
  document.getElementById('go').onclick = startSession;
  document.getElementById('toTop').onclick = showTop;
  document.getElementById('export').onclick = () => showExport(showHome);
  document.getElementById('lessons').onclick = showLessonList;
  document.getElementById('storyLink').onclick = showStory;
  document.getElementById('resLink').onclick = showResources;
  document.getElementById('dexLink').onclick = showDex;
  $app.querySelectorAll('[data-boss]').forEach(el => el.onclick = () => showBossIntro(bosses.get(el.dataset.boss)));
}

// ---- 技を覚える（docs/GAME.md。「対戦」を押すたびに、まだの技を1つ先に見せる） ----
function lessonNote() {
  const li = L.lessonDue(state, today(), LESSONS.length);
  return li == null ? '' : `<p class="lnote">技「${esc(LESSONS[li].skill)}」を覚えてから対戦（2〜3分）</p>`;
}
/** 講座の一覧。終えた回・とばした回を開いて見直せる（見直しは5問につながない）。 */
const LSTATUS = { done: '習得', skipped: '習得（知っていた）' };
function showLessonList() {
  const rows = LESSONS.map((les, i) => {
    const st = L.lessonStatus(state, i);
    return st
      ? (() => { const k = L.skillLevel(state.skillXp?.[i]); return `<button class="lrow" data-li="${i}"><span class="lno">${i + 1}</span><span class="lname">${esc(les.skill)}<small>${esc(les.title)}</small><i class="xp"><i style="width:${k.next ? Math.round(100 * (k.xp - L.SKILL_LV[k.lv - 1]) / (k.next - L.SKILL_LV[k.lv - 1])) : 100}%"></i></i></span><span class="lst ${st}"><b>Lv${k.lv}</b>${LSTATUS[st]}</span></button>`; })()
      : `<div class="lrow off"><span class="lno">${i + 1}</span><span class="lname">${esc(les.skill)}<small>${esc(les.title)}</small></span><span class="lst">未習得</span></div>`;
  }).join('');
  view(`<div class="top"><h1>技</h1><button class="link" id="back">ホーム</button></div>
    <p class="muted">覚えた技は、押すともう一度見られる。まだの技は「対戦」で順に覚える。</p>
    <div class="llist">${rows}</div>`);
  document.getElementById('back').onclick = showHome;
  $app.querySelectorAll('[data-li]').forEach(el => el.onclick = () => showLesson(+el.dataset.li, 0, false, true));
}
function showLesson(li, k, shown = false, review = false) {
  const les = LESSONS[li], n = les.cards.length;
  const head = `<div class="qhead"><span>技を覚える ${li + 1} / ${LESSONS.length}${review ? '　もう一度見る' : ''}</span><button class="link" id="quit" style="padding:0">${review ? '一覧へ' : 'やめる'}</button></div>
    <h1 class="ltitle">技：${esc(les.skill)}</h1><p class="lgoal">${esc(les.title)}${k === 0 ? `<br>${esc(les.goal)}` : ''}</p>`;
  let body, nextLabel, exId = null;
  if (k < n) {
    const c = les.cards[k];
    body = `<p class="lsay">${esc(c.say)}</p>${exampleHTML(c.ex, { plain: !shown })}
      ${shown ? `<p class="lja">${esc(c.ja)}</p>${legendFor(c.ex)}` : ''}`;
    nextLabel = shown ? '次へ' : '形を見る';
  } else {
    const known = state.lessons?.exampleOf?.[li];
    const ex = (review && known && byId(known)) || L.pickExample(content, state, les.real);
    if (!ex) return review ? endReview(li, null) : finishLesson(li, null);
    exId = ex.id;
    body = `<p class="lsay">本物の文（正本${ex.source.no}番）。${esc(les.realSay)}</p>
      ${shown ? sentenceHTML(ex, { mark: 'all' }) + legend + speakBtn() + `<dl class="kv"><dt>骨格訳</dt><dd>${esc(ex.skeleton_ja)}</dd><dt>模範訳</dt><dd>${esc(ex.model_ja)}</dd></dl>` : sentenceHTML(ex, {})}`;
    nextLabel = shown ? (review ? '一覧へ戻る' : les.focus.length ? 'この技で対戦へ' : '対戦へ') : '形を見る';
  }
  view(head + body, `<button class="btn" id="lnext">${nextLabel}</button>${review ? '' : '<button class="btn sub" id="lskip">もう知っている（技だけ受け取る）</button>'}`);
  document.getElementById('quit').onclick = review ? showLessonList : showHome;
  if (exId) bindSpeak(byId(exId));
  document.getElementById('lskip')?.addEventListener('click', () => {
    state = L.recordLesson(state, li, today(), null, { skipped: true }); save();
    sfx.learn(); toast(`技「${les.skill}」を受け取った`);
    runSession();
  });
  document.getElementById('lnext').onclick = () => {
    if (!shown) return showLesson(li, k, true, review);
    if (k < n) return showLesson(li, k + 1, false, review);
    review ? endReview(li, exId) : finishLesson(li, exId);
  };
}
function endReview(li, exId) {
  if (L.lessonStatus(state, li) === 'skipped') { state = L.recordLesson(state, li, today(), exId); save(); }
  showLessonList();
}
function finishLesson(li, exId) {
  state = L.recordLesson(state, li, today(), exId); save();
  sfx.learn(); toast(`技「${LESSONS[li].skill}」を覚えた`);
  runSession(LESSONS[li].focus);
}
/** 作例に出てくる色だけの凡例 */
function legendFor(src) {
  const items = [['[s', 'subj', '下線＝主語（だれが・何が）'], ['[v', 'verb', '太字＝述語動詞（どうする・どうだ）'], ['(', 'clause', '( )＝説明のかたまり'], ['{', 'clause', '[ ]＝割り込み'], ['[r', 'ref', '紫＝指示語と指す先'], ['[l', 'logic', '金＝論理語']];
  const toks = src.split(/\s+/);
  const has = items.filter(([m]) => toks.includes(m));
  return has.length ? `<div class="legend">${has.map(([, c, t]) => `<i style="color:var(--${c})">${t}</i>`).join('　')}</div>` : '';
}

// ---- 解剖（5問） ----
let session = null;
function startSession() {
  const li = L.lessonDue(state, today(), LESSONS.length);
  if (li != null) return showLesson(li, 0);
  runSession();
}
let titleQs = null;   // タイトルに出した文から始めるために、タイトルで先に決めた対戦
function runSession(focus = []) {
  const qs = (!focus.length && titleQs) || L.selectSession(content, state, today(), Date.now(), { focus });
  titleQs = null;
  if (!qs.length) return toast('出せる文がない');
  session = { qs, k: 0, results: [], statsBefore: L.statsFor(content, state), hp: L.MAX_HP, crit: 0 };
  showQuestion();
}
function showQuestion() {
  const q = session.qs[session.k], s = byId(q.sid);
  q.sc = L.skillChoice(s, q.fmt, state); q.picked = null;
  const skillBar = q.sc.choices ? `<div class="skills" id="skills"><div class="skills-h">効く技を選ぶ</div><div class="skillbtns">${q.sc.choices.map(i => {
    const lv = L.skillLevel(state.skillXp?.[i]).lv;
    return `<button class="skillbtn" data-skill="${i}" type="button"><b>${esc(LESSONS[i].skill)}</b><small>Lv${lv}</small></button>`;
  }).join('')}</div></div>` : '';
  const head = `<div class="qhead"><span>ターン ${session.k + 1} / ${session.qs.length}${q.review ? '　再戦' : ''}　<span class="hp">${hpText(session.hp)}</span></span><button class="link" id="quit" style="padding:0">やめる</button></div>
    ${skillBar}<div class="prompt">${PROMPT[q.fmt]}</div>`;
  let body = '';
  if (q.fmt === 'A' || q.fmt === 'B') {
    body = sentenceHTML(s, { tap: i => isWord(s.tokens[i]) });
  } else if (q.fmt === 'C') {
    const sp = L.closableSpan(s);
    body = sentenceHTML(s, { tap: i => i >= sp.range[0] && isWord(s.tokens[i]), brackets: [{ range: [sp.range[0], null], kind: sp.kind }] });
  } else if (q.fmt === 'D') {
    const r = L.referentFor(s), prev = r.sent ? byId(r.sent) : null;
    body = (prev ? sentenceHTML(prev, { prev: true, sid: prev.id, tap: i => isWord(prev.tokens[i]) }) : '')
      + sentenceHTML(s, { sid: s.id, tap: i => !prev && isWord(s.tokens[i]) && i !== r.token, highlight: { ref: [r.token] } });
  } else if (q.fmt === 'E') {
    const c = s.connectors[0];
    body = sentenceHTML(s, { highlight: { logic: [c.token] } })
      + `<div class="logicbtns">${L.LOGIC.map(x => `<button class="choice" data-logic="${x}">${x}</button>`).join('')}</div>`;
  } else if (q.fmt === 'F') {
    const opts = [{ ja: s.model_ja, ok: true }, ...s.choices.map(c => ({ ja: c.ja, err: c.error }))];
    for (let i = opts.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [opts[i], opts[j]] = [opts[j], opts[i]]; }
    q.opts = opts;
    body = sentenceHTML(s, { tokens: holeTokens(s) })
      + `<div class="choices">${opts.map((o, i) => `<button class="choice" data-opt="${i}">${esc(o.ja)}</button>`).join('')}</div>`;
  }
  view(head + body + '<div id="after"></div>');
  if (q.sc.choices) $app.classList.add('locked');
  $app.querySelectorAll('[data-skill]').forEach(el => el.onclick = () => {
    if (q.picked != null) return;
    q.picked = +el.dataset.skill;
    el.classList.add('picked');
    $app.querySelectorAll('[data-skill]').forEach(b => { if (b !== el) b.classList.add('off'); });
    $app.classList.remove('locked');
  });
  document.getElementById('quit').onclick = () => { session = null; showHome(); };
  $app.querySelectorAll('.tok.tap').forEach(el => el.onclick = () => answer({ tap: +el.dataset.i, sid: el.dataset.sid }, el));
  $app.querySelectorAll('[data-logic]').forEach(el => el.onclick = () => answer({ logic: el.dataset.logic }, el));
  $app.querySelectorAll('[data-opt]').forEach(el => el.onclick = () => answer({ opt: +el.dataset.opt }, el));
}

function answer(a, el) {
  const q = session.qs[session.k];
  if (q.done) return;
  if (q.sc?.choices && q.picked == null) return toast('先に、効く技を選ぶ');
  $app.classList.remove('locked');
  q.done = true;
  const s = byId(q.sid);
  let ok, err = null, yours = '';
  if (q.fmt === 'D') {
    const r = L.referentFor(s);
    ok = (r.sent ? a.sid === r.sent : true) && a.tap >= r.range[0] && a.tap <= r.range[1];
    const src = a.sid && a.sid !== s.id ? byId(a.sid) : s;
    yours = `「${esc(s.tokens[r.token])}」＝「${esc(src.tokens[a.tap])}」`;
  } else if ('tap' in a) {
    ok = L.judgeTap(s, q.fmt, a.tap);
    const m = s.main;
    if (q.fmt === 'A') yours = `主語＝「${esc(L.joinTokens(s, Math.min(m.s[0], a.tap), a.tap))}」`;
    if (q.fmt === 'B') {
      const inside = (s.spans ?? []).some(sp => sp.kind !== 'INS' && a.tap >= sp.range[0] && a.tap <= sp.range[1]);
      yours = `述語＝「${esc(s.tokens[a.tap])}」${inside ? '（これは括弧の中の語。主節の述語ではない）' : ''}`;
    }
    if (q.fmt === 'C') { const sp = L.closableSpan(s); yours = `節＝（${esc(L.joinTokens(s, sp.range[0], a.tap))}）`; }
  } else if ('logic' in a) {
    const c = s.connectors[0]; ok = a.logic === c.logic;
    yours = `「${esc(c.word)}」＝${a.logic}`;
    $app.querySelectorAll('[data-logic]').forEach(b => { if (b.dataset.logic === c.logic) b.classList.add('right'); });
  } else {
    const o = q.opts[a.opt]; ok = !!o.ok; err = o.err ?? null;
    if (!ok) yours = `${esc(o.ja)}<br><span class="muted">${o.err}：${ERROR_NAME[o.err]}</span>`;
    $app.querySelectorAll('[data-opt]').forEach(b => { if (q.opts[+b.dataset.opt].ok) b.classList.add('right'); });
  }
  if (!ok) el.classList.add(el.classList.contains('choice') ? 'wrong' : 'picked');
  else el.classList.add('hit');
  $app.querySelectorAll('.tok.tap').forEach(t => t.classList.remove('tap'));

  state = L.recordAnswer(state, s, q.fmt, ok, today(), { err, review: q.review });
  const tr = L.turnResult(q.sc.fits, q.sc.choices ? q.picked : null, ok);
  const lvBefore = q.picked != null ? L.skillLevel(state.skillXp?.[q.picked]).lv : 0;
  state = L.recordTurn(state, { picked: q.picked, kind: tr.kind });
  const lvAfter = q.picked != null ? L.skillLevel(state.skillXp?.[q.picked]).lv : 0;
  const boss = L.nextBoss(content, state, today());
  const cr = L.crackArmor(state, boss, s, tr.kind); state = cr.state;
  const armorNote = cr.hit.length ? `<p class="armor-note">ボス ${boss.year}年度 (${boss.q})(${boss.part}) の装甲　${cr.hit.map(h => `${h.type} −${h.n}`).join('　')}${L.armorOf(state, boss).ready ? '　<b>全部割れた。挑戦可能</b>' : ''}</p>` : '';
  const gr = L.gainResources(state, s, q.fmt, tr.kind); state = gr.state;
  const resNote = gr.got.length ? `<p class="res-note">資源　${gr.got.map(g => `<b style="color:var(--${L.STATS.find(x => x.key === g.key).color})">${g.name}</b> +${g.n}`).join('　')}</p>` : '';
  session.hp = Math.max(0, session.hp - tr.damage);
  if (tr.kind === 'crit') session.crit++;
  q.kind = tr.kind;
  save();
  // 技の札：効く技と、選び違えた技
  $app.querySelectorAll('[data-skill]').forEach(b => { const i = +b.dataset.skill; b.classList.remove('off'); if (q.sc.fits.includes(i)) b.classList.add('good'); else if (i === q.picked) b.classList.add('bad'); else b.classList.add('off'); });
  const fitName = q.sc.fits.length ? LESSONS[q.sc.fits[0]].skill : '';
  const verdictText = tr.kind === 'crit' ? '効果は抜群' : tr.kind === 'hit' ? (tr.damage ? '命中（技の見立て違い）' : '命中') : 'はずれ';
  let say = tr.kind === 'crit' ? line(LINES.crit, { skill: fitName }) : tr.kind === 'hit' ? (tr.damage ? line(LINES.hitWrongSkill, { skill: fitName }) : line(LINES.hit)) : line(LINES.miss);
  if (tr.damage && session.hp === 1) say = line(LINES.lowHp);
  if (lvAfter > lvBefore) say = line(LINES.levelUp, { skill: LESSONS[q.picked].skill, n: lvAfter });
  const missingNote = !q.sc.choices && q.sc.missing.length ? `<p class="missing">この文には技「${esc(LESSONS[q.sc.missing[0]].skill)}」が効く（未習得）。</p>` : '';
  const info = ok ? null : { fmt: q.fmt, mine: plain(yours.split('<br>')[0]).replace(/（これは.*$/, ''), right: rightAnswer(s, q.fmt), err: q.fmt === 'F' ? err : L.FORMAT_ERROR[q.fmt] };
  if (info) info.errName = ERROR_NAME[info.err];
  session.results.push({ sid: s.id, fmt: q.fmt, ok, info, kind: q.kind });

  const hard = (s.hard ?? []).map(h => `${esc(L.joinTokens(s, h.range[0], h.range[1]))}：${esc(h.ja)}`).join('<br>');
  const prev = (s.referents ?? []).find(r => r.sent);
  const prevS = prev ? byId(prev.sent) : null;
  document.getElementById('after').innerHTML = `
    <div class="verdict${ok ? ' ok' : ''}${tr.kind === 'crit' ? ' crit' : ''}">${verdictText}</div><span class="hp big">${hpText(session.hp)}</span>
    <div class="sensei-say"><span class="av">先</span><p>${esc(say)}</p></div>${missingNote}${armorNote}${resNote}
    ${!ok && yours ? `<div class="yours">あなたの選んだ読み：${yours}</div>` : ''}
    <div class="explain">
      ${prevS ? sentenceHTML(prevS, { prev: true, highlight: { refdst: range(prev.range) } }) : ''}
      ${sentenceHTML(s, { mark: 'all' })}${legend}
      <dl class="kv">
        <dt>骨格訳</dt><dd>${esc(s.skeleton_ja)}</dd>
        <dt>模範訳</dt><dd>${esc(s.model_ja)}</dd>
        ${hard ? `<dt>難語</dt><dd>${hard}</dd>` : ''}
        ${s.note ? `<dt>構造</dt><dd>${esc(s.note)}</dd>` : ''}
      </dl>
      ${speakBtn()}<button class="link" id="flag">この解析はおかしい</button><span class="muted">${s.id}</span>
    </div>
    ${info && canAsk(s) ? senseiBoxHTML(s.id) : ''}`;
  if (info && canAsk(s)) bindSensei(document.querySelector('.chat'), s, info);
  tr.kind === 'crit' ? sfx.crit() : tr.damage ? sfx.miss() : sfx.hit();
  if (lvAfter > lvBefore) setTimeout(sfx.learn, 350);
  bindSpeak(s);
  document.getElementById('flag').onclick = e => { state.flags.push(s.id); save(); e.target.textContent = '記録した（書き出しで送れる）'; e.target.disabled = true; };
  document.querySelector('.verdict').scrollIntoView({ behavior: 'smooth', block: 'start' });
  const last = session.k === session.qs.length - 1 || session.hp <= 0;
  const dock = document.createElement('div'); dock.className = 'dock';
  dock.innerHTML = `<div><button class="btn" id="next">${last ? '結果' : '次へ'}</button></div>`;
  $app.append(dock);
  document.getElementById('next').onclick = () => { if (last) showSummary(); else { session.k++; showQuestion(); } };
}
// ---- Claude先生（間違えた文について聞く。ネットと APIキーが要る） ----
const plain = h => String(h).replace(/<br>/g, ' ').replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
/** 封印中の文は先生にも送らない */
const canAsk = s => !!s && (s.source.kind === 'seihon' || L.isUnsealed(s.source.year, today()));
function rightAnswer(s, fmt) {
  const m = s.main;
  if (fmt === 'A') return m.s ? `主語＝「${L.joinTokens(s, m.s[0], m.s[1])}」` : '';
  if (fmt === 'B') return `述語＝「${L.joinTokens(s, m.v[0], m.v[1])}」`;
  if (fmt === 'C') { const sp = L.closableSpan(s); return sp ? `節＝（${L.joinTokens(s, sp.range[0], sp.range[1])}）` : ''; }
  if (fmt === 'D') { const r = L.referentFor(s); const src = r.sent ? byId(r.sent) : s; return `「${s.tokens[r.token]}」＝「${L.joinTokens(src, r.range[0], r.range[1])}」`; }
  if (fmt === 'E') { const c = s.connectors[0]; return `「${c.word}」＝${c.logic}`; }
  if (fmt === 'F') return s.model_ja;
  return '';
}
const CHATS = 'kasenbu:chats';
const loadChats = () => { try { const o = JSON.parse(localStorage.getItem(CHATS)); return o && typeof o === 'object' ? o : {}; } catch { return {}; } };
const saveChats = o => { try { localStorage.setItem(CHATS, JSON.stringify(o)); } catch {} };
function bubble(who, text, extra = '') {
  return `<div class="msg ${who} ${extra}"><span class="av" aria-hidden="true">${who === 'k' ? 'K' : '先'}</span><div class="bub"><span class="who">${who === 'k' ? 'KANTAくん' : 'Claude先生'}</span><p>${esc(text)}</p></div></div>`;
}
function senseiBoxHTML(sid) {
  return `<div class="chat" data-sid="${sid}">
    <div class="chat-h">Claude先生に聞く</div>
    <div class="chat-log" aria-live="polite"></div>
    <div class="chat-key" hidden>
      <p class="muted">先生に聞くには Anthropic の APIキーが要る。キーはこの端末の中だけに保存し、先生に聞いたときだけ Anthropic に送る。</p>
      <input type="password" autocomplete="off" placeholder="sk-ant-…" aria-label="APIキー"><button class="btn sub keysave">キーを保存</button>
    </div>
    <form><textarea rows="3" maxlength="300" aria-label="先生への質問"></textarea><button type="submit" class="btn">送信</button></form>
    <button class="link chat-clear" type="button" hidden>この文の会話を消す</button>
  </div>`;
}
function bindSensei(box, s, info) {
  const log = box.querySelector('.chat-log'), form = box.querySelector('form'), ta = form.querySelector('textarea'), btn = form.querySelector('button');
  const keyBox = box.querySelector('.chat-key'), clear = box.querySelector('.chat-clear');
  const prevRef = (s.referents ?? []).find(r => r.sent), prev = prevRef ? byId(prevRef.sent) : null;
  let saved = loadChats()[s.id] ?? [], busy = false;
  const render = () => { log.innerHTML = saved.map(m => bubble(m.role === 'user' ? 'k' : 't', m.content)).join(''); clear.hidden = !saved.length; };
  const net = () => {
    const off = !T.online();
    keyBox.hidden = !!T.apiKey();
    btn.disabled = off || busy || !T.apiKey();
    btn.textContent = off ? '圏外' : busy ? '先生が読んでいます…' : '送信';
  };
  render(); net();
  ta.value = T.draftQuestion(info);
  window.addEventListener('online', net); window.addEventListener('offline', net);
  keyBox.querySelector('.keysave').onclick = () => {
    const inp = keyBox.querySelector('input'), k = inp.value.trim(); inp.value = '';
    if (!k) return;
    T.setKey(k); net(); toast('キーを保存した');
  };
  clear.onclick = () => {
    if (busy || !confirm('この文の先生との会話を消します')) return;
    const all = loadChats(); delete all[s.id]; saveChats(all); saved = []; render();
  };
  const add = html => { log.insertAdjacentHTML('beforeend', html); const el = log.lastElementChild; el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); return el; };
  form.onsubmit = async e => {
    e.preventDefault();
    const q = ta.value.trim();
    if (busy || !q || !T.online() || !T.apiKey()) return;
    ta.value = '';
    add(bubble('k', q, 'new'));
    busy = true; net();
    const typing = add(bubble('t', '…', 'typing'));
    const msgs = saved.map(m => ({ role: m.role, content: m.content })).concat([{ role: 'user', content: q }]);
    try {
      const text = (await T.callClaude(T.systemBlocks(T.senseiContext(s, info, prev)), T.chatPayload(msgs))) || '（答えが空でした）';
      typing.remove();
      add(bubble('t', text, 'new'));
      const now = Date.now(), all = loadChats();
      saved = saved.concat([{ role: 'user', content: q, at: now }, { role: 'assistant', content: text, at: now }]).slice(-T.CHAT_KEEP);
      all[s.id] = saved; saveChats(all); clear.hidden = false;
    } catch (err) {
      typing.remove();
      ta.value = q;   // 答えられなかった質問は会話に残さず、入力欄に戻す
      add(bubble('t', err.status === 'refusal' ? err.message
        : err.status === 401 ? 'キーが正しくないようです。書き出し画面の「APIキーを消す」から入れ直してください。'
        : err.status ? `うまく答えられませんでした（${err.status}：${err.message}）` : '通信できませんでした。もう一度送ってください', 'err'));
    }
    busy = false; net();
  };
}

// ---- 対戦（docs/GAME.md ステップ2） ----
const hpText = hp => '体力 ' + '●'.repeat(hp) + '○'.repeat(L.MAX_HP - hp);
/** 勝利で得たパックを、中の単語カード（eitango）のゲージに足す。単語カードの記録がまだなければ、次の機会まで持っておく */
function givePacks() {
  const owed = state.packOwed ?? 0;
  if (!owed) return;
  let S = null;
  try { S = JSON.parse(localStorage.getItem('eitango.v1')); } catch {}
  if (!S || S.v !== 1 || typeof S.charge !== 'number') return;
  const now = Date.now();
  let c = S.charge;   // eitango の charge() と同じ計算：満タン未満のときだけ時間で溜まる
  if (c < L.EITANGO_FULL) c = Math.min(L.EITANGO_FULL, c + Math.max(0, now - (S.chargeAt ?? now)));
  S.charge = c + owed * L.EITANGO_FULL; S.chargeAt = now;
  try { localStorage.setItem('eitango.v1', JSON.stringify(S)); state.packOwed = 0; save(); } catch {}
}

// ---- ステータス（docs/GAME.md 3.5） ----
function radarSVG(stats) {
  const C = 120, R = 78, n = L.STATS.length;
  const pt = (i, v) => { const a = -Math.PI / 2 + i * 2 * Math.PI / n; return [C + Math.cos(a) * R * v / 100, C + Math.sin(a) * R * v / 100]; };
  const poly = vs => vs.map((v, i) => pt(i, v).map(x => x.toFixed(1)).join(',')).join(' ');
  const rings = [25, 50, 75, 100].map(v => `<polygon points="${poly(L.STATS.map(() => v))}" class="r-grid"/>`).join('');
  const axes = L.STATS.map((_, i) => { const [x, y] = pt(i, 100); return `<line x1="${C}" y1="${C}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" class="r-grid"/>`; }).join('');
  const line = `<polygon points="${poly(L.STATS.map(() => L.STAT_LINE))}" class="r-line"/>`;
  const vals = L.STATS.map(st => stats[st.key].value ?? 0);
  const me = `<polygon points="${poly(vals)}" class="r-me"/>`;
  const labels = L.STATS.map((st, i) => {
    const [x, y] = pt(i, 128), v = stats[st.key].value;
    return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" class="r-lbl" style="fill:var(--${st.color})">${st.name}</text>
      <text x="${x.toFixed(1)}" y="${(y + 15).toFixed(1)}" class="r-val">${v == null ? '計測中' : v}</text>`;
  }).join('');
  return `<svg viewBox="-20 -6 280 262" class="radar" role="img" aria-label="ステータス">${rings}${axes}${line}${me}${labels}</svg>`;
}
function statusHTML(stats) {
  const rusty = L.STATS.filter(st => stats[st.key].rust > 0 && stats[st.key].value != null);
  return `<div class="status"><div class="status-h">ステータス<span class="muted">点線＝合格ライン（推定）の目安 ${L.STAT_LINE}</span></div>
    ${radarSVG(stats)}
    ${rusty.length ? `<p class="rust">${rusty.map(st => `${st.name}がさびている（−${stats[st.key].rust}）`).join('　')}。対戦で取り戻せる。</p>` : ''}</div>`;
}
function changesHTML(changes) {
  if (!changes.length) return '';
  return `<ul class="changes">${changes.map((c, i) => {
    const cls = c.diff == null ? 'new' : c.diff > 0 ? 'up' : c.diff < 0 ? 'down' : 'same';
    const d = c.diff == null ? '計測開始' : c.diff > 0 ? `▲ +${c.diff}` : c.diff < 0 ? `▼ ${c.diff}` : '±0';
    return `<li class="${cls}" style="animation-delay:${0.15 + i * 0.12}s"><span class="c-name">${c.name}</span><span class="c-val">${c.from == null ? '' : `${c.from} → `}<b>${c.to}</b></span><span class="c-diff">${d}</span>${c.newBest && c.diff !== null ? '<span class="c-best">自己ベスト</span>' : ''}</li>`;
  }).join('')}</ul>`;
}

// ---- 資源（docs/GAME.md ステップ4。カタン） ----
let bankFrom = null;
function showResources() {
  const res = state.res ?? {}, owned = L.ownedSkills(state);
  const chip = (st, cls = '') => `<button class="rchip ${cls}" data-r="${st.key}" type="button"><b style="color:var(--${st.color})">${st.name}</b><span>${res[st.key] ?? 0}</span></button>`;
  const rows = owned.map(k => {
    const key = L.SKILL_STAT[k], st = L.STATS.find(x => x.key === key), lv = L.skillLevel(state.skillXp?.[k]);
    const can = (res[key] ?? 0) >= L.RES_COST;
    return `<div class="srow"><span class="lname">${esc(LESSONS[k].skill)}<small>Lv${lv.lv}　経験 ${lv.xp}${lv.next ? ` / ${lv.next}` : '（最大）'}</small></span>
      <button class="btn sub mini" data-up="${k}" ${can ? '' : 'disabled'}>${st.name} ${L.RES_COST} で強化</button></div>`;
  }).join('');
  view(`<div class="top"><h1>資源</h1><button class="link" id="back">ホーム</button></div>
    <p class="muted">対戦で命中すると、その文が入るパラメータの資源がたまる（抜群なら2つ）。資源${L.RES_COST}つで、その資源の技の経験が1増える。</p>
    <div class="rchips">${L.STATS.map(st => chip(st, bankFrom === st.key ? 'from' : '')).join('')}</div>
    <p class="muted">交換：出す資源を押してから、ほしい資源を押す（${L.BANK_RATE}つ → 1つ）。${bankFrom ? `<b>いま「${L.STATS.find(x => x.key === bankFrom).name}」を出す。</b>` : ''}</p>
    <h2>技の強化</h2>${rows || '<p class="muted">まだ技がない。「対戦」で技を覚える。</p>'}`);
  document.getElementById('back').onclick = () => { bankFrom = null; showHome(); };
  $app.querySelectorAll('[data-r]').forEach(el => el.onclick = () => {
    const k = el.dataset.r;
    if (bankFrom == null || bankFrom === k) {
      if (bankFrom === k) bankFrom = null;
      else if ((res[k] ?? 0) >= L.BANK_RATE) bankFrom = k;
      else toast(`${L.BANK_RATE}つ以上ないと出せない`);
      return showResources();
    }
    const st = L.trade(state, bankFrom, k); bankFrom = null;
    if (st) { state = st; save(); sfx.hit(); toast('交換した'); }
    showResources();
  });
  $app.querySelectorAll('[data-up]').forEach(el => el.onclick = () => {
    const k = +el.dataset.up, before = L.skillLevel(state.skillXp?.[k]).lv;
    const st = L.strengthen(state, k); if (!st) return;
    state = st; save();
    const after = L.skillLevel(state.skillXp?.[k]).lv;
    if (after > before) { sfx.learn(); toast(`${LESSONS[k].skill}が Lv${after} になった`); } else { sfx.hit(); toast('経験 +1'); }
    showResources();
  });
}

// ---- 構文カード図鑑（docs/GAME.md ステップ4） ----
function showDex() {
  const col = L.collection(content, state);
  const by = [3, 2, 1].map(r => col.filter(c => c.rarity === r).length);
  const gem = r => '◆'.repeat(r) + '◇'.repeat(3 - r);
  view(`<div class="top"><h1>図鑑</h1><button class="link" id="back">ホーム</button></div>
    <p class="muted">同じ文・同じ形式で${L.GRADUATE_STREAK}回続けて命中すると、その文がカードになる。型の多い文ほどレア。</p>
    <p class="dexsum">${col.length}枚　<span>◆◆◆ ${by[0]}　◆◆◇ ${by[1]}　◆◇◇ ${by[2]}</span></p>
    ${col.map(({ s, rarity }) => `<div class="dexcard r${rarity}"><div class="dexh"><span>${gem(rarity)}</span><span class="muted">${L.sourceLabel(s)}</span></div>
      ${sentenceHTML(s, { mark: 'all' })}
      <div class="tags">${(s.types ?? []).map(x => `<span class="tag">${x}</span>`).join('')}</div>
      <p class="dexja">${esc(s.skeleton_ja)}</p></div>`).join('') || '<p class="muted">まだない。</p>'}`);
  document.getElementById('back').onclick = showHome;
}

// ---- 今日の戦績（インスタのストーリー用。英文・問題文は出さない）：英語と用語の両方 ----
function showStory() {
  const now = new Date(), days = Math.max(0, L.daysUntilExam(now));
  const R = content ? L.todayReport(content, state, now.getTime()) : null, T0 = L.termToday(bunkaState(), now.getTime());
  const worst = R ? R.changes.filter(c => c.diff < 0).sort((a, b) => a.diff - b.diff)[0] : null;
  const top = R ? R.changes.filter(c => c.diff > 0).sort((a, b) => b.diff - a.diff)[0] : null;
  const pick = R?.mood === 'down' ? worst : top;
  const vars = { rate: R?.rate ?? 0, days, param: pick?.name ?? '', d: Math.abs(pick?.diff ?? 0), n: T0.acts };
  const en = R && R.mood !== 'none';
  let say = !en && T0.acts ? line(STORY.termOnly, vars) : line(STORY[R?.mood === 'best' ? 'up' : R?.mood ?? 'none'], vars);
  if (R?.mood === 'best') say += line(STORY.best);
  if (en && T0.acts) say += line(STORY.both);
  const date = `${now.getFullYear()}.${now.getMonth() + 1}.${now.getDate()}`;
  const pct = (ok, n) => n ? `${Math.round(100 * ok / n)}<small>%</small>` : '—';
  const el = document.createElement('div');
  el.className = 'story';
  el.innerHTML = `<div class="story-card">
    <div class="s-top"><span class="s-logo"><small>Pocket</small>文化経営学対策</span><span>${date}</span></div>
    <div class="s-days">東大院試まで あと <b>${days}</b> 日</div>
    <div class="s-sec"><h3>英語<span>下線部和訳</span></h3>
      ${R ? `<div class="s-big">
        <div><b>${R.battles}</b><span>対戦</span></div>
        <div><b>${R.wins}<small>勝</small>${R.losses}<small>敗</small></b><span>勝敗</span></div>
        <div><b>${R.rate == null ? '—' : R.rate}<small>${R.rate == null ? '' : '%'}</small></b><span>命中率</span></div>
      </div>
      <div class="s-sub">抜群 ${R.crit}　完全勝利 ${R.perfect}　解いた数 ${R.answers}　技 ${L.ownedSkills(state).length}/${LESSONS.length}　撃破 ${L.defeatedCount(state)}/20</div>
      <div class="s-en">${radarSVG(R.stats)}
      ${R.changes.length ? `<ul class="s-changes">${R.changes.slice(0, 6).map(c => `<li class="${c.diff == null ? 'new' : c.diff > 0 ? 'up' : 'down'}"><span>${c.name}</span><b>${c.to}</b><i>${c.diff == null ? '計測開始' : c.diff > 0 ? `▲${c.diff}` : `▼${-c.diff}`}${c.best ? ' 自己ベスト' : ''}</i></li>`).join('')}</ul>` : '<p class="s-none">今日動いたパラメータはなし</p>'}</div>` : '<p class="s-none">英語はまだ始めていない</p>'}
    </div>
    <div class="s-sec"><h3>用語<span>専門科目</span></h3>
      <div class="s-big">
        <div><b>${T0.newCards}</b><span>新しいカード</span></div>
        <div><b>${T0.answered}</b><span>解いた数</span></div>
        <div><b>${pct(T0.quizOk + T0.clozeOk + T0.ctOk, T0.answered)}</b><span>正答率</span></div>
      </div>
      <div class="s-sub">小テスト ${T0.quizOk}/${T0.quiz}　穴埋め ${T0.clozeOk}/${T0.cloze}　コレクションテスト ${T0.ctOk}/${T0.ct}<br>模擬セット ${T0.mocks ? `${T0.mocks}回 ${T0.mockScore}/${T0.mockMax}` : '0回'}　論述 ${T0.ron}問${T0.ronWin ? `（撃破 ${T0.ronWin}）` : ''}<br>カード ${T0.owned}枚（キラ ${T0.kira}）　論述撃破 ${T0.ronDefeated}/10</div>
    </div>
    <div class="s-say"><span class="av">先</span><p><small>Claude先生</small>${esc(say)}</p></div>
  </div>
  <button class="s-close" type="button" aria-label="閉じる">×</button>`;
  document.body.append(el);
  el.querySelector('.s-close').onclick = () => el.remove();
}

// ---- 読み上げ（押したときだけ。骨格の切れ目で区切る） ----
const speakBtn = () => Voice.canSpeak() ? '<button class="link speak" id="speak" type="button">▶ 読む</button>' : '';
function bindSpeak(s) {
  const b = document.getElementById('speak');
  if (b && s) b.onclick = () => Voice.speak(L.speechChunks(s), b);
}

// ---- ロゴ（開いたとき。1.5秒、タップで飛ばせる） → トップ ----
const APP_NAME = 'Pocket文化経営学対策';
function logoHTML() {
  return `<div class="l-pocket">Pocket</div><div class="l-name">文化経営学対策</div><div class="t-line"></div>
    <div class="t-days">東大院試まで あと ${Math.max(0, L.daysUntilExam(today()))} 日</div>`;
}
function showLogo(next) {
  if (document.querySelector('.title-screen')) return;
  const el = document.createElement('div');
  el.className = 'title-screen logo-screen';
  el.innerHTML = logoHTML();
  document.body.append(el);
  let gone = false;
  const go = tapped => { if (gone) return; gone = true; if (tapped) sfx.title(); el.classList.add('out'); setTimeout(() => el.remove(), 260); next?.(); };
  el.addEventListener('pointerdown', () => go(true));
  setTimeout(() => go(false), 1600);
}

// ---- トップ：英語と用語の入口。戦績と記録は両方まとめて ----
function bunkaState() { try { return JSON.parse(localStorage.getItem('bunka:state.v1')); } catch { return null; } }
function showTop() {
  const t = today(), T0 = L.termToday(bunkaState()), last = T0.lastMock;
  const R = content ? L.todayReport(content, state, t.getTime()) : null;
  view(`<div class="hub-logo"><span>Pocket</span>文化経営学対策</div>
    <div class="hub-days">東大院試まで あと <b>${Math.max(0, L.daysUntilExam(t))}</b> 日</div>
    <section class="hub-card">
      <div class="hub-h"><h2>英語</h2><span>下線部和訳</span></div>
      ${content ? `<p class="hub-st">撃破 <b>${L.defeatedCount(state)}</b>/20　技 <b>${L.ownedSkills(state).length}</b>/${LESSONS.length}　今日の対戦 <b>${R.battles}</b></p>
        <button class="btn" id="goEn">英語へ</button><button class="link" id="enHome">英語のホーム（ボス・技・単語カード）</button>`
        : `<p class="hub-st">英語のコンテンツがまだ入っていない。</p><button class="btn" id="load">コンテンツを読み込む</button>`}
    </section>
    <section class="hub-card">
      <div class="hub-h"><h2>用語</h2><span>専門科目</span></div>
      <p class="hub-st">カード <b>${T0.owned}</b>枚（キラ ${T0.kira}）　論述撃破 <b>${T0.ronDefeated}</b>/10${last ? `　模擬 前回 ${last.score}/${last.wrote.length * 3}` : ''}　今日 <b>${T0.acts}</b></p>
      <button class="btn" id="goTerm">用語へ</button>
    </section>
    <div class="hub-links"><button class="link" id="storyLink">今日の戦績（ストーリー用）</button><button class="link" id="export">記録・書き出し</button></div>`);
  document.getElementById('goEn')?.addEventListener('click', showTitle);
  document.getElementById('enHome')?.addEventListener('click', showHome);
  document.getElementById('load')?.addEventListener('click', () => showLoad());
  document.getElementById('goTerm').onclick = () => { location.href = 'bunka/'; };
  document.getElementById('storyLink').onclick = showStory;
  document.getElementById('export').onclick = () => showExport(showTop);
}

// ---- 英語のタイトル（1.5秒。タップで飛ばせる） → 単語カードのパック → 対戦 ----
/** ロゴの演出だけ（対戦などの途中に戻ってきたとき、今の画面の上に重ねる） */
function titleOverlay() {
  const el = document.createElement('div');
  el.className = 'title-screen logo-screen';
  el.innerHTML = logoHTML();
  document.body.append(el);
  let gone = false;
  const go = tapped => { if (gone) return; gone = true; if (tapped) sfx.title(); el.classList.add('out'); setTimeout(() => el.remove(), 260); };
  el.addEventListener('pointerdown', () => go(true));
  setTimeout(() => go(false), 1700);
}
// ホーム画面のアプリは、閉じても裏に残っていて、開き直すと続きから出る。1分以上離れていたら、開き直したとみなしてロゴ → トップ
const AWAY_MS = 60 * 1000;
let hiddenAt = null, inBoss = false;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  const away = hiddenAt != null && Date.now() - hiddenAt >= AWAY_MS;
  hiddenAt = null;
  if (!away || document.querySelector('.title-screen')) return;
  // 対戦の途中・技を覚える途中・ボス戦の途中は、ロゴだけ重ねて続きに戻る。それ以外は起動と同じ流れ（ロゴ → トップ）
  const busy = inBoss || (session && !session.done) || !!document.querySelector('.ltitle');
  busy ? titleOverlay() : showLogo(showTop);
});
window.addEventListener('pageshow', e => { if (e.persisted && !document.querySelector('.title-screen')) showLogo(showTop); });

function showTitle() {
  const t = today();
  if (L.lessonDue(state, t, LESSONS.length) == null) titleQs = L.selectSession(content, state, t);
  const s = L.titleSentence(content, state, t) ?? (titleQs?.length ? byId(titleQs[0].sid) : null);
  const el = document.createElement('div');
  el.className = 'title-screen';
  el.innerHTML = `${s ? `<div class="t-sent">${esc(s.text)}</div><div class="t-line"></div>` : ''}
    <div class="t-logo">下線部</div><div class="t-days">あと ${Math.max(0, L.daysUntilExam(t))} 日</div>`;
  document.body.append(el);
  let gone = false;
  const go = tapped => {
    if (gone) return; gone = true;
    if (tapped) sfx.title();
    el.classList.add('out');
    setTimeout(() => el.remove(), 260);
    givePacks();
    let eit = null;
    try { eit = JSON.parse(localStorage.getItem('eitango.v1')); } catch {}
    if (L.packReady(eit)) { location.href = 'eitango/?then=battle'; return; }
    startSession();
  };
  el.addEventListener('pointerdown', () => go(true));
  setTimeout(() => go(false), 1700);
}

const range = r => Array.from({ length: r[1] - r[0] + 1 }, (_, i) => r[0] + i);

function showSummary() {
  const r = session.results;
  const hits = r.filter(x => x.ok).length;
  const win = session.hp > 0 && r.length === session.qs.length, perfect = win && session.hp === L.MAX_HP;
  if (!session.done) {   // 先生の画面から戻ったときに二重に記録しない
    session.done = true;
    session.after = L.statsFor(content, state);
    session.changes = session.statsBefore ? L.statChanges(session.statsBefore, session.after) : [];
    state = L.recordBest(state, session.after);
    state = L.recordBattle(state, { t: Date.now(), win, hits, turns: r.length, crit: session.crit, hp: session.hp });
    if (win) state.packOwed = (state.packOwed ?? 0) + (perfect ? 2 : 1);
    save();
    if (win) givePacks();
    session.say = line(perfect ? LINES.perfect : win ? LINES.win : LINES.lose);
    win ? sfx.win(hits) : sfx.down();
    if (session.changes.some(c => c.diff > 0 || c.newBest)) setTimeout(sfx.up, 650);
    if (win && session.changes.some(c => c.diff < 0)) setTimeout(sfx.down, 1100);
  }
  const changes = session.changes;
  view(`<h1 class="${win ? 'win' : 'lose'}">${win ? (perfect ? '完全勝利' : '勝利') : '敗北'}</h1>
    <p class="score">命中 <b>${hits}</b> / ${r.length}　<span class="hp">${hpText(session.hp)}</span>${session.crit ? `　抜群 ${session.crit}` : ''}</p>
    ${win ? `<p class="reward">単語カードのパック ＋${perfect ? '2（無傷のおまけ ＋1）' : '1'}</p>` : ''}
    <div class="sensei-say"><span class="av">先</span><p>${esc(session.say)}</p></div>
    ${changesHTML(changes)}
    ${termDayHTML()}
    <ul class="plain">${r.map((x, i) => `<li>${x.ok ? '○' : '×'}　形式${x.fmt}　<span class="muted">${x.sid}</span>${!x.ok && x.info && canAsk(byId(x.sid)) ? `　<button class="link ask" data-ask="${i}">Claude先生に聞く</button>` : ''}</li>`).join('')}</ul>`,
    `<button class="btn" id="again">もう一度対戦</button><button class="btn sub" id="story">今日の戦績（ストーリー用）</button><button class="btn sub" id="home">ホーム</button>`);
  document.getElementById('again').onclick = startSession;
  document.getElementById('home').onclick = showHome;
  document.getElementById('story').onclick = showStory;
  $app.querySelectorAll('[data-ask]').forEach(el => el.onclick = () => showSensei(r[+el.dataset.ask]));
  bindTermDay();
}
/** 用語の日課（docs/SENMON.md 2.）：今日の5問のあとに1つだけ。行くかとばすかで、その日はもう出さない */
const dayKey = () => { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
function termDayHTML() {
  if (state.termDay === dayKey()) return '';
  const b = bunkaState(), task = L.termTask(b), ago = L.mockAgo(b);
  const nudge = ago == null ? '模擬セット（紙）はまだ一度もしていない。家で、紙と40分があるときに。'
    : ago >= L.MOCK_NUDGE_DAYS ? `模擬セット（紙）は${ago}日していない。家で、紙と40分があるときに。` : '';
  return `<div class="termday"><h2>用語の日課</h2><p>${L.TERM_TASKS[task]}</p>
    <button class="btn sub" id="termGo" data-task="${task}">用語カードへ</button>
    <button class="link" id="termSkip">今日はとばす</button>${nudge ? `<p class="muted">${nudge}</p>` : ''}</div>`;
}
function bindTermDay() {
  const go = document.getElementById('termGo'); if (!go) return;
  const done = () => { state.termDay = dayKey(); save(); };
  go.onclick = () => { done(); location.href = `bunka/?do=${go.dataset.task}`; };
  document.getElementById('termSkip').onclick = () => { done(); document.querySelector('.termday')?.remove(); };
}
/** 結果画面から開く先生の画面：文の解析を上に、会話を下に */
function showSensei(res) {
  const s = byId(res.sid);
  view(`<div class="qhead"><span>Claude先生に聞く　形式${res.fmt}</span><span class="muted">${s.id}</span></div>
    ${sentenceHTML(s, { mark: 'all' })}${legend}
    <dl class="kv"><dt>あなたの答え</dt><dd>${esc(res.info.mine)}</dd><dt>骨格訳</dt><dd>${esc(s.skeleton_ja)}</dd><dt>模範訳</dt><dd>${esc(s.model_ja)}</dd></dl>
    ${senseiBoxHTML(s.id)}`, `<button class="btn sub" id="back">結果に戻る</button>`);
  bindSensei(document.querySelector('.chat'), s, res.info);
  document.getElementById('back').onclick = showSummary;
}

// ---- ボス戦 ----
function showBossIntro(b) {
  const t = today(), locked = b.sealed && !L.isUnsealed(b.year, t), st = state.bosses[b.id];
  if (locked) {
    view(`<h1>${b.year}年度 (${b.q})(${b.part})</h1><p>封印中。${L.UNSEAL_DATES[b.year].replace(/^\d+-0?(\d+)-0?(\d+)$/, '$1月$2日')}から挑戦できる。</p>
      <div class="tags">${b.types.map(x => `<span class="tag" style="font-size:13px">${x}</span>`).join(' ')}</div>`,
      `<button class="btn sub" id="home">戻る</button>`);
    return document.getElementById('home').onclick = showHome;
  }
  const need = L.bossSkills(b), owned = L.ownedSkills(state);
  const ks = Object.keys(need).map(Number).sort((x, y) => need[y] - need[x] || x - y);
  const cards = bossCards(b);
  const carried = new Set();
  const ar = L.armorOf(state, b);
  view(`<h1>${b.year}年度 (${b.q})(${b.part})</h1>
    <p class="muted">${STATUS[st?.status] ?? '未挑戦'}${st?.tries?.length ? `（${st.tries.length}回）` : ''}${st?.status !== 'defeated' ? `　装甲 ${ar.broken}/${ar.total}${ar.ready ? '　挑戦可能' : ''}` : ''}</p>
    <div class="tags">${b.types.map(x => `<span class="tag" style="font-size:13px">${x}</span>`).join(' ')}</div>
    <h2>選出：持ち込む技を${L.CARRY}枚</h2>
    <p class="muted">このボスの骨格の項目に効く技。×の数字は効く項目の数。落とした項目の技を持ち込んでいなければ「選出ミス」、持ち込んで落としたら「練度不足」と出る。</p>
    <div class="pick">${ks.map(k => owned.includes(k)
      ? `<button class="pickbtn" data-k="${k}" type="button"><b>${esc(LESSONS[k].skill)}</b><small>Lv${L.skillLevel(state.skillXp?.[k]).lv}　×${need[k]}</small></button>`
      : `<div class="pickbtn off"><b>${esc(LESSONS[k].skill)}</b><small>未習得　×${need[k]}</small></div>`).join('')}</div>
    ${cards.total ? `<p class="muted">この篇の難語 ${cards.total}語のうち、単語カードで持っている ${cards.have}語</p>` : ''}
    <p>紙と鉛筆を用意する。開始すると ${L.mmss(b.limit_sec)} のカウントダウン。下線部を紙に訳し、書き終えたら押す。</p>`,
    `<button class="btn" id="start">開始（持ち込み 0/${L.CARRY}）</button><button class="btn sub" id="home">戻る</button>`);
  const $start = document.getElementById('start');
  $app.querySelectorAll('[data-k]').forEach(el => el.onclick = () => {
    const k = +el.dataset.k;
    if (carried.has(k)) carried.delete(k); else if (carried.size < L.CARRY) carried.add(k); else return toast(`持ち込めるのは${L.CARRY}枚まで`);
    el.classList.toggle('picked', carried.has(k));
    $start.textContent = `開始（持ち込み ${carried.size}/${L.CARRY}）`;
  });
  $start.onclick = () => runBoss(b, [...carried]);
  document.getElementById('home').onclick = showHome;
}
/** その篇の難語のうち、単語カード（eitango）で持っている数。語形の変化は簡単にだけ見る */
function bossCards(b) {
  let owned = {};
  try { owned = JSON.parse(localStorage.getItem('eitango.v1'))?.owned ?? {}; } catch {}
  const ids = new Set(Object.keys(owned));
  const words = new Set();
  for (const s of content.sentences) if (s.source.kind === 'kakomon' && s.source.year === b.year && s.source.q === b.q)
    for (const h of s.hard ?? []) words.add(L.joinTokens(s, h.range[0], h.range[1]).trim().toLowerCase().replace(/\s+/g, '-'));
  const forms = w => [w, w.replace(/s$/, ''), w.replace(/es$/, ''), w.replace(/ed$/, ''), w.replace(/d$/, ''), w.replace(/ing$/, ''), w.replace(/ing$/, 'e'), w.replace(/ied$/, 'y'), w.replace(/ies$/, 'y')];
  return { total: words.size, have: [...words].filter(w => forms(w).some(f => ids.has(f))).length };
}
function passageHTML(b) {
  const ss = content.sentences.filter(s => s.source.kind === 'kakomon' && s.source.year === b.year && s.source.q === b.q);
  const paras = [];
  for (const s of ss) {
    const p = s.source.para ?? 1;
    (paras[p] ??= []).push(s);
  }
  let html = '';
  for (const ps of paras.filter(Boolean)) {
    let inPart = false, line = '';
    for (const s of ps) {
      const mine = s.source.part === b.part;
      if (mine && !inPart) line += `<span class="mk">(${b.part})</span><u>`;
      if (!mine && inPart) line += '</u> ';
      inPart = mine;
      line += esc(s.text) + ' ';
    }
    if (inPart) line += '</u>';
    html += `<p>${line.trim()}</p>`;
  }
  return html;
}
let timer = null, wakeLock = null;
async function runBoss(b, carried = []) {
  inBoss = true;
  const t0 = Date.now();
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  view(`<div class="timer" id="t">${L.mmss(b.limit_sec)}</div>
    <div class="passage">${passageHTML(b)}</div>
    ${(b.notes ?? []).map(n => `<p class="muted">${esc(n)}</p>`).join('')}`,
    `<button class="btn" id="done">書き終えた</button>`);
  const $t = document.getElementById('t');
  clearInterval(timer);
  timer = setInterval(() => {
    const left = b.limit_sec - (Date.now() - t0) / 1000;
    $t.textContent = L.mmss(left); $t.classList.toggle('over', left < 0);
  }, 250);
  document.getElementById('done').onclick = () => {
    clearInterval(timer); wakeLock?.release?.(); wakeLock = null;
    checkBoss(b, Math.round((Date.now() - t0) / 1000), 0, {}, carried);
  };
}
function checkBoss(b, sec, i, answers, carried = []) {
  const cps = b.checkpoints;
  inBoss = i < cps.length;
  if (i >= cps.length) return finishBoss(b, sec, answers, carried);
  view(`<div class="qhead"><span>チェック ${i + 1} / ${cps.length}</span><span>${L.mmss(sec)}</span></div>
    <div class="cp">${esc(cps[i].text)}</div>
    <p class="muted">${cps[i].kind === 'skeleton' ? '骨格の項目（撃破の条件）' : '語の項目'}</p>`,
    `<div class="yesno"><button class="btn" id="y">はい</button><button class="btn sub" id="n" style="margin-top:0">いいえ</button></div>`);
  document.getElementById('y').onclick = () => checkBoss(b, sec, i + 1, { ...answers, [i]: true }, carried);
  document.getElementById('n').onclick = () => checkBoss(b, sec, i + 1, { ...answers, [i]: false }, carried);
}
function finishBoss(b, sec, answers, carried = []) {
  const r = L.judgeBoss(b, answers, sec);
  const before = L.defeatedCount(state);
  state = L.recordBoss(state, b, r, sec);
  const tries = state.bosses[b.id].tries; tries[tries.length - 1].carried = carried;
  save();
  const cv = L.carryVerdict(b, r.missed.map(m => m.i), carried);
  const sk = ks => ks.map(k => `「${esc(LESSONS[k].skill)}」`).join('');
  const cvHTML = cv.length ? `<h2>選出の振り返り</h2><ul class="plain cv">${cv.map(c => `<li><b class="${c.kind}">${c.kind === 'miss' ? '選出ミス' : '練度不足'}</b>　${c.kind === 'miss' ? `効く技 ${sk(c.skills)} を持ち込んでいない` : `${sk(c.had)} を持ち込んだが落とした。対戦で育てる`}</li>`).join('')}</ul>` : '';
  const after = L.defeatedCount(state);
  const why = r.defeated ? '' : [!r.skeletonOk ? '骨格の項目に「いいえ」がある' : '', !r.inTime ? `制限時間（${L.mmss(b.limit_sec)}）を超えた` : ''].filter(Boolean).join('／');
  view(`${r.defeated ? `<div class="slay"><h1>撃破</h1><div class="slaycount"><b id="slayn">${after > before ? before : after}</b><small>/20</small><span>骨格を取り切れた下線部</span></div></div>` : '<h1>挑戦済み</h1>'}
    <p class="muted">${b.year}年度 (${b.q})(${b.part})　所要 ${L.mmss(sec)}${why ? `　${why}` : ''}</p>
    ${carried.length ? `<p class="muted">持ち込み：${carried.map(k => esc(LESSONS[k].skill)).join('・')}</p>` : ''}
    ${r.missed.length ? `<h2>落とした項目</h2><ul class="plain">${r.missed.map(m => `<li>${esc(m.text)}</li>`).join('')}</ul>` : ''}
    ${cvHTML}
    ${!r.defeated ? `<p class="muted">次の対戦で ${b.types.join('・')} を多く出す。</p>` : ''}
    <h2>模範訳</h2><p>${esc(b.model_ja)}</p>
    <p class="muted">この篇の文は、今後の解剖にも出る。</p>`,
    `<button class="btn" id="copy">添削に出す（文面をコピー）</button><button class="btn sub" id="home">ホーム</button>`);
  if (r.defeated && after > before) setTimeout(() => {
    const n = document.getElementById('slayn'); if (!n) return;
    n.textContent = after; n.classList.add('tick');
  }, reduced() ? 0 : 900);
  document.getElementById('copy').onclick = () => copy(L.bossCopyText(b, r, sec) + (carried.length ? `\n持ち込んだ技：${carried.map(k => LESSONS[k].skill).join('・')}` : ''), 'コピーした。答案の写真と一緒に貼る');
  document.getElementById('home').onclick = showHome;
}

// ---- 記録の書き出し・読み込み ----
async function saveBackup() {
  const ls = {};
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); ls[k] = localStorage.getItem(k); }
  const b = L.makeBackup(state, ls);
  const d = new Date(), name = `kasenbu-kiroku-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.json`;
  const file = new File([JSON.stringify(b)], name, { type: 'application/json' });
  // iPhone は共有シートの「"ファイル"に保存」で iCloud Drive へ。共有できない環境ではダウンロード
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); state.backupAt = Date.now(); save(); toast('書き出した'); return showExport(); }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  state.backupAt = Date.now(); save(); toast('書き出した'); showExport();
}
function loadBackup() {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json,application/json';
  inp.onchange = async () => {
    const f = inp.files?.[0]; if (!f) return;
    let obj = null;
    try { obj = JSON.parse(await f.text()); } catch { return toast('読めなかった（JSON ではない）'); }
    const r = L.readBackup(obj);
    if (r.error) return toast(r.error);
    if (!confirm(`この記録で、今の記録を置き換えます。\n\n${L.backupSummaryText(r.summary)}\n\n今の記録は消えます（APIキーとコンテンツはそのまま）。`)) return;
    try { for (const [k, v] of Object.entries(r.local)) localStorage.setItem(k, v); }
    catch { return toast('入りきらなかった（端末の空き容量）'); }
    state = { ...L.emptyState(), ...r.state }; await save();
    toast('記録を読み込んだ'); setTimeout(() => location.reload(), 700);
  };
  inp.click();
}

// ---- 書き出し ----
const EITANGO_INBOX = 'eigo:inbox';   // 中の eitango が起動時に読んでカードにする（同じ端末・同じ場所の localStorage）
function sendInbox() {
  const ents = L.inboxToSend(content, state);
  let box = [];
  try { box = JSON.parse(localStorage.getItem(EITANGO_INBOX)) || []; } catch {}
  // 前に送った分で発音・例文がまだないものに足す
  let filled = 0;
  for (const e of box) if (!e.ipa && !(e.examples ?? []).length) { const x = L.cardExtra(content, e.word, e.meaning); if (x.ipa || x.examples.length) { Object.assign(e, x); filled++; } }
  if (!ents.length) {
    if (filled) { try { localStorage.setItem(EITANGO_INBOX, JSON.stringify(box)); } catch {} return toast(`送った${filled}語に発音と例文を足した`); }
    return toast('送る語がない');
  }
  const have = new Set(box.map(e => e.key));
  const day = new Date().toISOString().slice(0, 10);
  for (const e of ents) if (!have.has(e.key)) box.push({ key: e.key, word: e.word, tr: e.tr, sentence: e.sentence, misread: '', meaning: e.meaning, ipa: e.ipa, kana: e.kana, examples: e.examples, date: day, from: 'kasenbu' });
  try { localStorage.setItem(EITANGO_INBOX, JSON.stringify(box)); }
  catch { return toast('送れなかった（端末の空き容量）'); }
  state.inboxSent = [...(state.inboxSent ?? []), ...ents.map(e => e.key)]; save();
  toast(`${ents.length}語を単語カードに送った。次のパックから出る`);
  showExport();
}
let exportBack = showTop;
function showExport(back) {
  if (back) exportBack = back;
  const inbox = content ? L.inboxLines(content, state) : [], unsent = content ? L.inboxToSend(content, state).length : 0;
  const bkDays = state.backupAt ? Math.floor((Date.now() - state.backupAt) / 864e5) : null;
  view(`<h1>書き出し</h1>
    <p class="muted">記録：戦績・技・資源・ボス・図鑑・先生との会話・単語カード・用語カードを1つのファイルにする（浜通りの知識とAPIキーは入れない）。iPhone では「"ファイル"に保存」で iCloud Drive へ。<b>ホーム画面のアイコンを消すと記録も消える</b>ので、入れ直す前・機種を変える前に書き出す。${bkDays == null ? '<b>まだ一度も書き出していない。</b>' : `最後に書き出したのは ${bkDays === 0 ? '今日' : bkDays + '日前'}。`}</p>
    <p class="muted">週報：今週の回数、正答率の低い型、多い誤読、ボスの状態、「おかしい」と押した文。<br>受け箱：解剖で間違えた文の難語（${inbox.length}語）。「単語カードへ送る」で、まだ送っていない${unsent}語が単語カードの新しいカードになる。</p>`,
    `<button class="btn" id="bk">記録を書き出す（ファイル）</button><button class="btn sub" id="bkload">記録を読み込む</button>${content ? `<button class="btn sub" id="week">週報をコピー</button><button class="btn sub" id="send">受け箱を単語カードへ送る（${unsent}語）</button><button class="btn sub" id="inbox">受け箱をコピー（${inbox.length}語）</button>` : ''}<button class="btn sub" id="load">コンテンツを${content ? '入れ替える' : '読み込む'}</button><button class="btn sub" id="mute">効果音：${muted() ? 'オフ' : 'オン'}</button>${T.apiKey() ? '<button class="btn sub" id="forget">APIキーを消す</button>' : ''}<button class="btn sub" id="home">戻る</button>`);
  document.getElementById('week')?.addEventListener('click', () => copy(L.weeklyText(content, state)));
  document.getElementById('bk').onclick = saveBackup;
  document.getElementById('bkload').onclick = loadBackup;
  document.getElementById('send')?.addEventListener('click', sendInbox);
  document.getElementById('mute').onclick = () => { setMuted(!muted()); showExport(); };
  document.getElementById('inbox')?.addEventListener('click', () => inbox.length ? copy(inbox.join('\n')) : toast('まだない'));
  document.getElementById('load').onclick = () => showLoad();
  document.getElementById('forget')?.addEventListener('click', () => { if (confirm('この端末に保存した APIキーを消します')) { T.setKey(''); toast('キーを消した'); showExport(); } });
  document.getElementById('home').onclick = () => exportBack();
}

// ---- 起動 ----
(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  content = await DB.get('content') ?? null;
  state = { ...L.emptyState(), ...(await DB.get('state') ?? {}) };
  // 確認用：#q=S040-1:D でその文・その形式の1問だけを開く
  const m = location.hash.match(/^#q=([\w-]+):([A-F])$/);
  if (m && content && byId(m[1]) && L.applicableFormats(byId(m[1])).includes(m[2])) {
    session = { qs: [{ sid: m[1], fmt: m[2], review: false }], k: 0, results: [], statsBefore: L.statsFor(content, state), hp: L.MAX_HP, crit: 0 };
    return showQuestion();
  }
  const h = location.hash;
  if (h) history.replaceState(null, '', location.pathname);
  // 単語カードの開封から戻ったら、すぐ対戦。用語から戻ったらトップ、単語カードから戻ったら英語のホーム
  if (h === '#battle' && content) return startSession();
  if (h === '#eigo' && content) return showHome();
  if (h === '#top') return showTop();
  showLogo(showTop);
})();
