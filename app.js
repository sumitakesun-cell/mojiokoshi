'use strict';
/* =========================================================
   録音文字起こし
   - その場の文字起こし：ブラウザの音声認識（Web Speech API）
   - 録音：MediaRecorder（50分ごとに区切って保存）
   - 録音中のAI文字起こし：live.js（Gemini Live。設定でAPIキーを入れたときだけ。小さい声も持ち上げて送る）
   - AIで清書：ai.js（いまは新しく始めない。前の版で清書したものを見せるのと、途中だったものの続きだけ）
   - マイク：録音と録音のあいだもつないだままにできる（設定。許可を聞かれる回数を減らす）
   - 保存：この端末の中（IndexedDB）
   ========================================================= */

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const $ = (id) => document.getElementById(id);
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// パソコンのChrome・Edgeなら、画面共有を使ってパソコンで流れている音（オンライン会議など）を直接録れる
const canCapturePC = !isIOS && !/Android/i.test(navigator.userAgent) &&
  !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
const VERSION = '2026-12-20i';
/* 録音中の文字起こしをどちらでするか：'ai'（GoogleのAI）/'device'（端末の音声認識） */
function liveEngine() {
  const e = Settings.v.liveEngine || 'auto';
  if (e === 'device') return SR ? 'device' : (Settings.v.key && window.WebSocket ? 'ai' : 'none');
  if (e === 'ai') return Settings.v.key && window.WebSocket ? 'ai' : (SR ? 'device' : 'none');
  return Settings.v.key && window.WebSocket ? 'ai' : (SR ? 'device' : 'none');   // 自動：キーがあればAI
}
function audioWanted() {
  return !!window.MediaRecorder && Settings.v.audio;
}
const PART_MS = window.__PART_MS || 50 * 60 * 1000;   // AIは1回に1時間までなので、50分ごとに区切る

const DEFAULT_VOCAB = ['日本共産党', '民青', 'しんぶん赤旗', '放課後等デイサービス', '児童指導員', 'やかプロ'];

/* ---------- 設定（この端末の中だけ） ---------- */
const Settings = {
  v: { key: '', vocab: DEFAULT_VOCAB.join('\n'), auto: false, context: true, audio: true, meeting: true, pcAudio: false, liveEngine: 'auto', sendVocab: false, keepMic: true },
  load() {
    try {
      const s = JSON.parse(localStorage.getItem('mojiokoshi-settings') || '{}');
      Object.assign(this.v, s);
      const old = localStorage.getItem('mojiokoshi-audio');   // 前の版の設定を引きつぐ
      if (old != null && s.audio == null) this.v.audio = old === '1';
    } catch (e) {}
  },
  save() { try { localStorage.setItem('mojiokoshi-settings', JSON.stringify(this.v)); } catch (e) {} },
  vocabList() { return this.v.vocab.split(/[\n、,]/).map((s) => s.trim()).filter(Boolean); },
};

/* ---------- 保存（IndexedDB） ---------- */
const DB = {
  db: null,
  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('mojiokoshi', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('notes', { keyPath: 'id' });
      req.onsuccess = () => { this.db = req.result; resolve(); };
      req.onerror = () => reject(req.error);
    });
  },
  tx(mode) { return this.db.transaction('notes', mode).objectStore('notes'); },
  req(r) { return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); }); },
  put(note) { return this.db ? this.req(this.tx('readwrite').put(note)) : Promise.resolve(); },
  get(id) { return this.req(this.tx('readonly').get(id)); },
  async all() { return (await this.req(this.tx('readonly').getAll())).sort((a, b) => b.created - a.created); },
  del(id) { return this.db ? this.req(this.tx('readwrite').delete(id)) : Promise.resolve(); },
};

/* ---------- 状態 ---------- */
const S = {
  view: 'record',      // 'record' | 'history' | 'detail' | 'settings'
  prevView: 'record',
  note: null,
  recording: false,
  startAt: 0,
  timerId: null,
  rec: null,
  recActive: false,
  useTrack: !isIOS,
  restartTimes: [],
  interim: '',
  segStart: null,
  stream: null,        // 録音に使う音（会議向けのときは音量をそろえたもの）
  rawStream: null,     // マイクそのままの音
  audio: null,         // 音量をそろえるしくみ（AudioContext など）
  keptMic: null,       // 録音と録音のあいだ、つないだままにしているマイク { stream, key, hiddenAt }
  mr: null,
  mrStop: null,
  partAt: 0,
  parts: [],
  mime: '',
  wakeLock: null,
  notice: null,
  jobs: new Set(),     // AI清書を実行中のメモ
  stage: {},
  retry: new Set(),    // 電波が戻ったら続きをするメモ           // 'upload'（送信中・開いたままに）/'server'（AI側で処理中・閉じてよい）/'client'
  progress: {},        // メモごとの進み具合の文
};

/* ---------- ちょっとした道具 ---------- */
function fmtTime(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(ss)}` : `${p(m)}:${p(ss)}`;
}
function fmtDate(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}
function setNotice(text, err = false) { S.notice = text ? { text, err } : null; render(); }
function partsOf(note) {
  if (!note) return [];
  if (Array.isArray(note.parts)) return note.parts;
  return note.audio ? [note.audio] : [];   // 前の版で保存した録音
}
function aiText(note) { return note && note.ai && note.ai.status === 'done' && note.ai.text ? note.ai.text : ''; }
function draftText(note) { return note.lines.map((l) => l.text).join('\n'); }
function linesText(note) { return note.lines.map((l) => `[${fmtTime(l.t)}] ${l.text}`).join('\n'); }
function noteText(note) {
  const head = headOf(note);
  const ai = aiText(note);
  if (ai) return `${head}\n\n${ai}\n`;
  return `${head}\n\n${linesText(note)}\n`;
}
function exportText(note) {
  const head = headOf(note);
  const ai = aiText(note);
  let s = head + '\n\n';
  if (ai) s += '■ AIで清書\n' + ai + '\n\n';
  if (note.lines.length) s += (ai ? '■ その場の文字起こし\n' : '') + linesText(note) + '\n';
  if (!ai && !note.lines.length) s += '（文字はありません。音声ファイルを見てください）\n';
  return s;
}
/* ファイル名：「日時-名前」（名前がないときは「日時-文字起こし」） */
function safeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\n\r\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}
function fileBase(note) {
  const d = new Date(note.created);
  const p = (n) => String(n).padStart(2, '0');
  const when = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
  return `${when}-${safeName(note.title) || '文字起こし'}`;
}
function headOf(note) {
  const t = (note.title || '').trim();
  return `${fmtDate(note.created)}${t ? ' ' + t : ' の録音'}（${fmtTime(note.duration || 0)}）`;
}
function audioExt(mime) {
  if (!mime) return 'webm';
  if (mime.includes('mp4') || mime.includes('aac') || mime.includes('m4a')) return 'm4a';
  if (mime.includes('ogg')) return 'ogg';
  return 'webm';
}

/* ---------- 画面 ---------- */
function render() {
  const main = $('main');
  const v = S.view;
  $('btnBack').hidden = v === 'record';
  $('btnSettings').hidden = v !== 'record';
  $('btnHistory').style.visibility = v === 'record' ? 'visible' : 'hidden';
  $('title').textContent = { history: '履歴', detail: '録音メモ', settings: '設定' }[v] || '録音文字起こし';
  $('footer').hidden = v === 'history' || v === 'settings';

  let html = '';
  if (S.notice) html += `<div class="notice ${S.notice.err ? 'err' : ''}">${esc(S.notice.text)}</div>`;

  if (v === 'settings') { main.innerHTML = html + settingsHTML(); bindSettings(); return; }

  if (v === 'history') {
    main.innerHTML = html + '<div class="list" id="list"><div class="item"><div class="d">読み込み中…</div></div></div>';
    DB.all().then((notes) => {
      const list = $('list'); if (!list) return;
      if (!notes.length) { list.innerHTML = '<div class="item"><div class="d">まだ録音はありません</div></div>'; return; }
      list.innerHTML = notes.map((n) => {
        const text = aiText(n) || n.lines.map((l) => l.text).join(' ') || '（文字なし）';
        return `
        <button class="item" data-id="${esc(n.id)}">
          ${n.title ? `<div class="p" style="font-weight:600">${esc(n.title)}</div>` : ''}
          <div class="d">${fmtDate(n.created)}・${fmtTime(n.duration || 0)}${partsOf(n).length ? '・🎙' : ''}${aiText(n) ? '・✨清書ずみ' : n.ai && n.ai.status === 'running' ? '・✨清書中' : ''}</div>
          <div class="p">${esc(text)}</div>
        </button>`;
      }).join('');
    }).catch(() => {});
    return;
  }

  const note = S.note;
  const parts = partsOf(note);
  const hasLines = note && note.lines.length;
  if (!note || (!hasLines && !S.interim && !S.recording && !parts.length)) {
    if (v === 'record') {
      html += `<div class="empty"><span class="big">🎙</span>下の赤いボタンを押すと<br>録音と文字起こしが始まります。<br>もう一度押すと止まります。`;
      if (!Settings.v.key) html += `<div class="hint">「設定」でGoogleのAIのキーを入れると、録音しながら<br>AIが文字にします（小さい声・遠くの声も拾いやすく、漢字も正確です）。</div>`;
      html += `</div>`;
    }
  } else {
    if (!S.recording) html += `<input type="text" class="title" id="noteTitle" enterkeyhint="done" placeholder="名前をつける（例：職場の会議）" value="${esc(note.title || '')}">`;
    else if (note.title) html += `<div class="ttl">${esc(note.title)}</div>`;
    html += `<div class="meta">${fmtDate(note.created)}${note.duration ? '・' + fmtTime(note.duration) : ''}</div>`;
    if (parts.length && !S.recording) {
      parts.forEach((p, i) => {
        html += `<div class="player">${parts.length > 1 ? `<div class="pl">パート${i + 1}</div>` : ''}<audio controls preload="metadata" data-part="${i}"></audio></div>`;
      });
    }
    if (!S.recording) html += aiHTML(note);
    const showLinesHead = !S.recording && hasLines && aiText(note);
    if (showLinesHead) html += `<div class="sec">その場の文字起こし（スマホが聞きとったまま）</div>`;
    else if (!S.recording && hasLines) html += `<div class="sec">文字をタップすると直せます</div>`;
    if (hasLines || S.recording) {
      html += `<div class="lines ${aiText(note) ? 'dim' : ''}" id="lines">`;
      note.lines.forEach((l, i) => {
        html += `<div class="line"><span class="t">${fmtTime(l.t)}</span><span class="x" data-i="${i}" ${S.recording ? '' : 'contenteditable="true"'}>${esc(l.text)}</span></div>`;
      });
      if (S.recording) {
        const t = S.segStart != null ? S.segStart : Date.now() - S.startAt;
        html += `<div class="line interim"><span class="t">${fmtTime(t)}</span><span class="x" id="interim">${esc(interimShown() || '…')}</span></div>`;
      }
      html += '</div>';
    }
  }
  // 名前を入力している途中に画面が描き直されても、入力が途切れないようにする
  const act = document.activeElement;
  const keep = act && act.id === 'noteTitle' ? { v: act.value, a: act.selectionStart, b: act.selectionEnd } : null;
  main.innerHTML = html;
  if (keep && $('noteTitle')) { const el = $('noteTitle'); el.value = keep.v; el.focus(); try { el.setSelectionRange(keep.a, keep.b); } catch (e) {} }

  main.querySelectorAll('audio[data-part]').forEach((a) => {
    const blob = parts[Number(a.dataset.part)];
    if (blob) a.src = URL.createObjectURL(blob);
  });
  if (S.recording) main.scrollTop = main.scrollHeight;
  updateButtons();
}

/* AIの清書：新しくは始めない。前の版で清書したもの（と、途中だったものの続き）だけ見せる */
function aiHTML(note) {
  const ai = note.ai;
  if (!ai || (ai.status !== 'done' && ai.status !== 'running') || (ai.status === 'done' && !aiText(note))) return '';
  const running = ai.status === 'running' && S.jobs.has(note.id);
  let h = `<div class="sec">✨ AIで清書（前の版で作ったもの）</div><div class="ai">`;
  if (running) {
    h += `<div class="status"><span class="spin"></span>${esc(S.progress[note.id] || 'AIが清書しています…')}</div>`;
    h += `<div class="meta" style="margin:6px 0 0">${S.stage[note.id] === 'server'
      ? 'アプリを閉じても、AIの側で続きます。次に開いたときに結果を受け取ります。'
      : 'この間だけ、アプリを開いたままにしてください。'}</div>`;
  } else if (ai && ai.status === 'running') {
    h += `<div class="status"><span class="spin"></span>${S.retry.has(note.id) ? '電波がつながったら、続きをします…' : '続きを受け取る準備をしています…'}</div>`;
  } else if (ai && ai.status === 'done') {
    h += `<div class="body" id="aiBody">${esc(ai.text)}</div>`;   // 見るだけ（コピー・書き出しには入る）
    if (ai.warn) h += `<div class="meta" style="margin:8px 0 0">${esc(ai.warn)}</div>`;
  }
  return h + `</div>`;
}

function updateButtons() {
  const note = S.note;
  const has = !!(note && (note.lines.length || partsOf(note).length || aiText(note)));
  const v = S.view;
  $('btnRec').hidden = v !== 'record';
  $('btnRec').classList.toggle('on', S.recording);
  $('btnRec').setAttribute('aria-label', S.recording ? '録音停止' : '録音開始');
  $('btnCopy').disabled = S.recording || !(note && (note.lines.length || aiText(note)));
  $('btnShare').disabled = S.recording || !has;
  $('btnNew').hidden = v !== 'record';
  $('btnNew').disabled = S.recording || !has;
  $('btnDelete').hidden = v !== 'detail';
  $('optWrap').hidden = v !== 'record';
  $('optAudio').disabled = S.recording;
  $('optAudio').checked = Settings.v.audio;
  $('timer').classList.toggle('on', S.recording);
  if (!S.recording) $('timer').textContent = '';
}

function updateInterim() {
  const el = $('interim');
  if (!el) { render(); return; }
  el.textContent = interimShown() || '…';
  const t = S.segStart != null ? S.segStart : Date.now() - S.startAt;
  el.previousElementSibling.textContent = fmtTime(t);
  const main = $('main'); main.scrollTop = main.scrollHeight;
}

/* ---------- 設定画面 ---------- */
function settingsHTML() {
  const v = Settings.v;
  return `
  <div class="form">
    <h2>GoogleのAI（Gemini APIキー）</h2>
    <p>キーを入れると、録音しながらの文字起こしをGoogleのAI（Gemini Live）でします。iPhoneのChromeでも動き、漢字も正確です。小さい声・遠くの声・スピーカーの声も、聞きとりやすい大きさに持ち上げてからAIに送ります。
    キーは <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a> で作れます（行事予定表ツールなどで使っているキーと同じものでかまいません）。
    キーはこの端末の中だけに保存されます。料金はGoogleの無料枠の範囲なら0円です。</p>
    <input type="password" id="sKey" placeholder="AIza…" autocomplete="off" value="${esc(v.key)}">
    <div class="row"><button class="btn2" id="sKeyShow">表示</button><span class="meta" id="sKeyMsg" style="margin:0"></span></div>
  </div>
  <div class="form">
    <h2>よく出る言葉</h2>
    <p id="sVocabNote">${vocabNote()}</p>
    <textarea id="sVocab" placeholder="例：〇〇小学校">${esc(v.vocab)}</textarea>
    <label class="chk"><input type="checkbox" id="sSendVocab" ${v.sendVocab ? 'checked' : ''}><span>よく出る言葉をAIに渡す<small>渡すと、その表記で文字にしやすくなります。ただし、だれも言っていないのに、AIがこの言葉を勝手に書くことがあるので、最初はオフにしています。オンでもオフでも、言葉の一覧がそのまま出てしまったところは、自動で取りのぞきます。</small></span></label>
  </div>
  <div class="form">
    <h2>マイク</h2>
    <label class="chk"><input type="checkbox" id="sKeepMic" ${v.keepMic !== false ? 'checked' : ''}><span>マイクをつないだままにする（許可を聞かれる回数を減らす）<small>このページを開いているあいだ、録音と録音のあいだもマイクをつないだままにします（スマホのマイクのマークがついたままになることがあります）。録音していないときは、何も録音せず、どこにも送りません。タブを閉じると、マイクをはなします。</small></span></label>
  </div>
  ${isIOS ? `<div class="form">
    <h2>iPhoneでの録音について</h2>
    <p>iPhone・iPadでは、その場の文字起こしが止まらないよう、最初の版と同じ録音のしかたにしています（音量をそろえる「会議向けの録音」は使いません）。会議室のスピーカーなど、ほかの機械から出る声は消されません。
    iPhoneのChromeでGoogleのAIを使うときは、遠くの声・小さい声が「雑音」として消されないよう、ブラウザの雑音消しを切り、小さい声を自動で大きくしてからAIに送ります。</p>
  </div>` : `<div class="form">
    <label class="chk"><input type="checkbox" id="sMeeting" ${v.meeting ? 'checked' : ''}><span>会議向けの録音（小さい声・スピーカーの声も拾う）<small>声の大きい人と小さい人の音量をそろえて録音します。遠くの小さい声やスピーカーから出る声（電話のスピーカー・オンライン会議など）が「雑音」や「エコー」として消されないよう、ブラウザの雑音消しとエコー消しを切ります。ひとりで話すだけなら、外しても大丈夫です。</small></span></label>
    ${canCapturePC ? `<label class="chk"><input type="checkbox" id="sPc" ${v.pcAudio ? 'checked' : ''}><span>パソコンで流れている音も一緒に録る<small>オンライン会議などの相手の声を、スピーカーを通さずにそのまま録音します（Chrome・Edge）。録音を始めるときに画面共有の画面が出るので、会議の画面かタブを選び、「音声を共有する」にチェックを入れてください。「会議向けの録音」がオンのときだけ使えます。</small></span></label>` : ''}
  </div>`}
  <div class="form">
    <h2>録音中の文字起こし</h2>
    <p>録音しながら文字を出すしくみを選べます。GoogleのAIは、iPhoneのChromeでも動き、漢字も正確です（APIキーが必要）。小さい声も自動で大きくしてから送ります。</p>
    ${[['auto', '自動（APIキーがあればGoogleのAI、なければ端末の音声認識）'], ['ai', 'GoogleのAI'], ['device', '端末の音声認識（Safari・Chromeのパソコン版など）']].map(([val, label]) =>
      `<label class="chk"><input type="radio" name="sEngine" value="${val}" ${(v.liveEngine || 'auto') === val ? 'checked' : ''}><span>${label}</span></label>`).join('')}
  </div>
  <p class="meta" style="text-align:center">バージョン ${VERSION}</p>
  </div>`;
}
/* 「よく出る言葉」の説明（AIに渡していないときは、いまは使っていないことがわかるように） */
function vocabNote() {
  return Settings.v.sendVocab
    ? '人の名前・団体名・専門の言葉などを1行に1つ書くと、その表記で文字にしやすくなります（録音しながらGoogleのAIで文字にするときに使います）。'
    : '人の名前・団体名・専門の言葉などを1行に1つ書いておけます。いまは下の「よく出る言葉をAIに渡す」がオフなので、文字起こしには使っていません（AIがこの言葉の一覧を勝手に書いてしまったときに、取りのぞくためにだけ使います）。';
}
function bindSettings() {
  const save = () => {
    Settings.v.key = $('sKey').value.trim();
    Settings.v.vocab = $('sVocab').value;
    Settings.v.sendVocab = $('sSendVocab').checked;
    Settings.v.keepMic = $('sKeepMic').checked;
    $('sVocabNote').textContent = vocabNote();
    if (!Settings.v.keepMic) releaseKeptMic();   // オフにしたら、つないだままのマイクをすぐはなす
    if ($('sMeeting')) Settings.v.meeting = $('sMeeting').checked;
    if ($('sPc')) Settings.v.pcAudio = $('sPc').checked;
    const eng = document.querySelector('input[name=sEngine]:checked');
    if (eng) Settings.v.liveEngine = eng.value;
    Settings.save();
  };
  ['sKey', 'sVocab'].forEach((id) => $(id).addEventListener('input', save));
  ['sMeeting', 'sPc', 'sSendVocab', 'sKeepMic'].forEach((id) => { if ($(id)) $(id).addEventListener('change', save); });
  document.querySelectorAll('input[name=sEngine]').forEach((el) => el.addEventListener('change', save));
  $('sKey').addEventListener('change', () => {
    const k = $('sKey').value.trim();
    $('sKeyMsg').textContent = !k ? '' : /^AIza[0-9A-Za-z_\-]{20,}$/.test(k) ? '保存しました' : '保存しました（形がふつうのキーと少しちがうようです）';
  });
  $('sKeyShow').onclick = () => {
    const el = $('sKey');
    el.type = el.type === 'password' ? 'text' : 'password';
    $('sKeyShow').textContent = el.type === 'password' ? '表示' : 'かくす';
  };
}

/* ---------- AIで清書 ---------- */
/* AIの結果だけを保存する（ほかの所で直した名前や文字を上書きしないように、保存されている最新のメモに混ぜる） */
async function saveAI(id, ai) {
  try {
    const cur = await DB.get(id);
    if (!cur) return;   // 消されたメモ
    cur.ai = ai;
    await DB.put(cur);
  } catch (e) {}
  if (S.note && S.note.id === id) S.note.ai = ai;
}

/* resume：前に途中で閉じたものの続き */
async function runAI(note, resume = false) {
  if (!note || S.jobs.has(note.id)) return;
  if (!Settings.v.key) { if (!resume) { S.prevView = S.view; S.view = 'settings'; render(); toast('APIキーを入れてください'); } return; }
  const id = note.id;
  S.jobs.add(id);
  const job = resume && note.ai && note.ai.job ? note.ai.job : {};
  const started = resume && note.ai && note.ai.at ? note.ai.at : Date.now();
  const running = () => ({ status: 'running', at: started, job });
  S.progress[id] = resume ? '前回の続きをしています…' : 'AIの準備をしています…';
  S.stage[id] = 'client';
  await saveAI(id, running());
  render();
  const progress = (msg, stage) => {
    S.progress[id] = msg;
    S.stage[id] = stage || 'client';
    if (S.note && S.note.id === id) render();
  };
  let ai;
  try {
    const r = await AI.clean({
      parts: partsOf(note),
      draft: draftText(note),
      vocab: Settings.vocabList(),
      key: Settings.v.key,
      useContext: Settings.v.context,
      progress,
      job,
      saveJob: () => saveAI(id, running()),
      isAlive: () => S.jobs.has(id),
    });
    ai = { status: 'done', text: r.text, warn: r.warn, models: r.models, at: Date.now() };
    toast('AIの清書ができました');
  } catch (e) {
    if (e instanceof AI.ApiError && e.status === -1) ai = null;   // 消されたなどで止めた
    else if (e instanceof AI.ApiError && e.status === 0) {
      // 電波が切れた・アプリが裏に回った → 途中の状態を残して、戻ってきたら続ける
      ai = running(); S.retry.add(id);
    } else ai = { status: 'error', error: AI.friendly(e), at: Date.now() };
  } finally {
    S.jobs.delete(id);
    delete S.progress[id];
    delete S.stage[id];
  }
  if (ai) await saveAI(id, ai);
  render();
}

/* ---------- その場の文字起こし（音声認識） ---------- */
function commitLine(text) {
  text = (text || '').trim();
  const t = S.segStart != null ? S.segStart : Date.now() - S.startAt;
  S.segStart = null;
  if (!text || !S.note) return;
  S.note.lines.push({ t, text });
  if (S.recording) S.note.duration = Date.now() - S.startAt;
  DB.put(S.note).catch(() => {});
}

/* GoogleのAIから届いた「確定した文字」を書きこむ
   AIは、同じ話の続きや直したものを「それまでの全部」としてもう一度送ってくることがある
   （例：「長男。」→「長男。〇〇。デルタで。」→「長男。\nデルタで。」）。
   そのまま1行ずつ足すと同じ文がくり返し並ぶので、前の行の続き・直しなら、その行を書きかえる。
   くらべるのは、この録音でAIが書いた最後の行だけ（端末の音声認識の行とはくらべない）。 */
const squash = (x) => String(x || '').replace(/\s+/g, '');
function samePrefix(a, b) { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; }
function sameSuffix(a, b, max) { let i = 0; while (i < max && a[a.length - 1 - i] === b[b.length - 1 - i]) i++; return i; }
// 新しい文字が、前の行の続き・直しかどうか
function isRevision(oldText, newText) {
  const a = squash(oldText), b = squash(newText);
  if (!a || !b) return false;
  if (b.startsWith(a)) return true;                       // 続き（前の行＋新しい分）
  if (a.startsWith(b)) return false;                      // 前の行の頭だけ → 行を短くはしない（言った言葉を消さない）
  const p = samePrefix(a, b);
  if (p < 3) return false;
  // 前半が同じ＝直したもの。ただし短い行で、出だしの数文字が同じだけ（「それでは…」など）なら、べつの文とみなす
  if (p >= a.length * 0.5 && (p >= 6 || a.length - p <= 2)) return true;
  // 前の行の頭と終わりだけが残り、まんなかが消えた（まちがって出た文字をAIが取り消したときなど）
  const q = sameSuffix(a, b, Math.min(a.length, b.length) - p);
  return q >= 2 && b.length < a.length && p + q === b.length;
}
/* AIが「よく出る言葉」の一覧をそのまま書いたところを取りのぞく（live.js）。
   AIに渡していないときも、設定の言葉をぜんぶ使って取りのぞく。partial：途中の文字のとき true */
function stripEcho(text, partial) {
  return Live.stripVocabEcho(text, Settings.vocabList(), partial);
}
// leftover：録音を止めたときに残っていた「途中の文字」のとき true
// raw：AIから届いたままの文字（一覧を取りのぞく前）。前の行の続き・直しかどうかは、届いたままの文字でもくらべる
function commitLiveFinal(text, leftover, raw) {
  text = (text || '').trim();
  raw = raw != null ? String(raw).trim() : text;
  const segT = S.segStart;
  S.segStart = null;
  if (!S.note) return;
  const lines = S.note.lines;
  const last = S.liveLine && lines[lines.length - 1] === S.liveLine ? S.liveLine : null;
  if (!text) {
    // 取りのぞいたら何も残らなかった（AIが言葉の一覧だけを書いた）→ 行を足さない。
    // 前の行が、その一覧の書きかけだったとき（届いたままの文字では前の行の続き）は、その行も消す
    if (raw && last && S.liveRaw && isRevision(S.liveRaw, raw)) {
      lines.pop(); S.liveLine = null; S.liveRaw = '';
      DB.put(S.note).catch(() => {});
    }
    return;
  }
  // 途中の文字が、行を言い直している途中（行より短い）なら、何もしない（同じ文を足さない・行を短くしない）
  if (leftover && last) {
    const a = squash(last.text), b = squash(text);
    if (a.startsWith(b) || (b.length < a.length && isRevision(last.text, text))) return;
  }
  if (last && (isRevision(last.text, text) || (!leftover && S.liveRaw && isRevision(S.liveRaw, raw)))) {
    last.text = text;                                     // 時刻は最初のときのまま
  } else {
    const t = segT != null ? segT : Date.now() - S.startAt;
    S.liveLine = { t, text };
    lines.push(S.liveLine);
  }
  S.liveRaw = raw;
  if (S.recording) S.note.duration = Date.now() - S.startAt;
  DB.put(S.note).catch(() => {});
}
// 途中の文字のうち、まだ行に書かれていない分（AIの行の続きなら、その続きの分だけ）
function interimShown() {
  const it = (S.interim || '').trim();
  const lines = S.note ? S.note.lines : [];
  const last = S.engine === 'ai' && S.liveLine && lines[lines.length - 1] === S.liveLine ? S.liveLine : null;
  if (!it || !last) return it;
  const a = squash(last.text), b = squash(it);
  if (!a) return it;
  if (!b.startsWith(a)) return a.startsWith(b) || isRevision(last.text, it) ? '' : it;   // 行を直している途中 → 出さない（確定すると行が書きかわる）
  // 空白・改行をとばしながら、行と同じ分を前から取りのぞく
  let k = 0, i = 0;
  while (i < it.length && k < a.length) { if (!/\s/.test(it[i])) k++; i++; }
  return it.slice(i).trim();
}

function startRecognition() {
  if (!SR || !S.recording) return;
  const rec = new SR();
  rec.lang = 'ja-JP';
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  rec.onresult = (e) => {
    let interim = '';
    const finals = [];
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finals.push(r[0].transcript);
      else interim += r[0].transcript;
    }
    if ((finals.length || interim) && S.segStart == null) S.segStart = Date.now() - S.startAt;
    const hadFinal = finals.length > 0;
    finals.forEach((f) => commitLine(f));
    if (hadFinal && interim) S.segStart = Date.now() - S.startAt;
    S.interim = interim;
    if (hadFinal) render(); else updateInterim();
  };

  rec.onerror = (e) => {
    const err = e.error;
    if (err === 'no-speech' || err === 'aborted') return;
    if (err === 'not-allowed' || err === 'service-not-allowed') {
      if (S.useTrack && S.stream) { S.useTrack = false; return; }
      S.recActive = false;
      setNotice(isIOS
        ? 'その場の文字起こしが使えません。iPhoneの「設定 → Siri」で「Siriに話しかける」か、「設定 → 一般 → キーボード」で「音声入力」をオンにしてください（録音は使えます）。設定でGeminiのAPIキーを入れると、GoogleのAIで文字起こしもできます。'
        : '文字起こしのためのマイクが許可されませんでした。アドレスバーのマイクのマークから「許可」にしてください。', true);
      return;
    }
    if (err === 'audio-capture') {
      if (S.useTrack && S.stream) { S.useTrack = false; return; }
      setNotice('録音とその場の文字起こしが同時にマイクを使えないようです（録音は続いています）。', true);
      return;
    }
    if (err === 'network') { setNotice('ネットにつながらず、その場の文字起こしが止まっています。つながると自動で再開します（録音は続いています）。'); return; }
    if (err === 'language-not-supported') { setNotice('このブラウザは日本語のその場の文字起こしに対応していません。', true); }
  };

  rec.onend = () => {
    if (S.interim) { commitLine(S.interim); S.interim = ''; render(); }
    if (S.rec !== rec) return;
    if (!S.recording) { S.recActive = false; return; }
    if (S.notice && S.notice.err) { S.recActive = false; return; }
    const now = Date.now();
    S.restartTimes = S.restartTimes.filter((t) => now - t < 10000);
    S.restartTimes.push(now);
    const wait = S.restartTimes.length > 5 ? 1500 : 150;
    setTimeout(() => { if (S.recording && S.rec === rec) startRecognition(); }, wait);
  };

  rec.onstart = () => {
    S.recActive = true;
    if (S.notice && !S.notice.err) setNotice(null);
  };

  S.rec = rec;
  const track = S.useTrack && S.stream ? S.stream.getAudioTracks()[0] : null;
  try {
    if (track) rec.start(track); else rec.start();
  } catch (err) {
    if (track) { S.useTrack = false; try { rec.start(); } catch (e2) { /* onend で再開 */ } }
  }
}

/* ---------- 録音 ---------- */
function pickMime() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
  const list = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
  return list.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

/* 録音の1区切り（パート）を始める。前のパートは止まったときに S.parts に入る */
function startPart() {
  // 最初の版と同じ作り方（音質などの指定はしない）
  let mr;
  try { mr = S.mime ? new MediaRecorder(S.stream, { mimeType: S.mime }) : new MediaRecorder(S.stream); }
  catch (e) { mr = new MediaRecorder(S.stream); }
  const chunks = [];
  let done;
  const stopped = new Promise((r) => { done = r; });
  mr.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  mr.onstop = () => {
    if (chunks.length) S.parts.push(new Blob(chunks, { type: mr.mimeType || S.mime || 'audio/webm' }));
    done();
  };
  mr.start(1000);
  S.mr = mr;
  S.mrStop = stopped;
  S.partAt = Date.now();
  return stopped;
}

/* ---------- 声の大きさをそろえる（会議向け） ----------
   小さい声は持ち上げ、大きい声はおさえる（コンプレッサー）。
   測った結果：-10〜-40dB（約30dBの差）の声が -12〜-22dB（約10dBの差）にそろう。
   低いゴーという雑音（エアコン・机の振動など）は先にカットする。 */
function makeAudioContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  try { const ctx = new Ctx(); if (ctx.resume) ctx.resume().catch(() => {}); return ctx; } catch (e) { return null; }
}
function buildLeveler(ctx, raw, extra) {
  const src = ctx.createMediaStreamSource(raw);
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 90;
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -38; comp.knee.value = 12; comp.ratio.value = 6; comp.attack.value = 0.005; comp.release.value = 0.25;
  const gain = ctx.createGain(); gain.gain.value = Math.pow(10, 3 / 20);
  const lim = ctx.createDynamicsCompressor();   // 音割れ防止
  lim.threshold.value = -3; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.001; lim.release.value = 0.1;
  const dest = ctx.createMediaStreamDestination();
  const rawAn = ctx.createAnalyser(); rawAn.fftSize = 1024;
  const outAn = ctx.createAnalyser(); outAn.fftSize = 1024;
  src.connect(hp); hp.connect(comp); comp.connect(gain); gain.connect(lim); lim.connect(dest);
  src.connect(rawAn); lim.connect(outAn);
  if (extra) {   // パソコンで流れている音も、マイクの音と混ぜて同じように音量をそろえる
    const src2 = ctx.createMediaStreamSource(extra);
    src2.connect(hp); src2.connect(rawAn);
  }
  return { ctx, stream: dest.stream, rawAn, outAn, maxRaw: 0, maxOut: 0, checked: false };
}
function levelOf(an) {
  const buf = new Float32Array(an.fftSize);
  an.getFloatTimeDomainData(buf);
  let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / buf.length);
}
/* 音の大きさメーター（録音中だけ） */
function meterLoop() {
  if (!S.recording || !S.audio) return;
  const A = S.audio;
  const el = $('meterBar');
  if (A && el && A.ctx.state === 'running') {
    const raw = levelOf(A.rawAn), out = levelOf(A.outAn);
    A.maxRaw = Math.max(A.maxRaw, raw); A.maxOut = Math.max(A.maxOut, out);
    const db = 20 * Math.log10((A.useRaw ? raw : out) + 1e-9);
    el.style.width = Math.max(0, Math.min(100, (db + 60) / 57 * 100)) + '%';
    $('meter').hidden = false;
  }
  requestAnimationFrame(meterLoop);
}
/* 音量をそろえた音がちゃんと出ているかを確かめ、だめならマイクそのままで録音し直す */
function checkLeveler() {
  const A = S.audio;
  if (!A || A.checked || !S.recording) return;
  const elapsed = Date.now() - S.startAt;
  const notRunning = A.ctx.state !== 'running';
  const silentOut = A.maxRaw > 0.003 && A.maxOut < 0.0001;
  if ((notRunning && elapsed > 1500) || silentOut) {
    A.checked = true; A.useRaw = true;
    S.stream = S.rawStream;
    if (S.mr && S.mr.state === 'recording') {
      const old = S.mr; startPart(); try { old.stop(); } catch (e) {}
      S.dropFirstPart = elapsed < 6000;   // 最初の数秒（音が入っていない）は捨てる
    }
    $('meter').hidden = true;
    return;
  }
  if (elapsed > 4000 && A.maxRaw > 0.003) A.checked = true;
}

/* GoogleのAIのときの音の大きさメーターと、声が小さすぎるときのお知らせ */
const QUIET_MSG = '声が小さいようです。スマホを話す人の近くに置いてください（録音と文字起こしは続いています）。';
function onLiveLevel(info) {
  if (!S.recording) return;
  const el = $('meterBar');
  if (el && (!S.audio || S.audio.useRaw)) {   // 会議向けの録音のメーターが出ているときは、そちらにまかせる
    el.style.width = Math.max(0, Math.min(100, (info.inDb + 60) / 57 * 100)) + '%';
    $('meter').hidden = false;
    $('meter').title = info.gainDb > 6 ? '小さい声も大きくして送っています（+' + Math.round(info.gainDb) + 'dB）' : '';
  }
  const now = Date.now();
  if (info.inDb < -50) {
    if (!S.quietSince) S.quietSince = now;
    if (now - S.quietSince > 5000 && !S.notice) setNotice(QUIET_MSG);
  } else if (info.inDb > -46) {
    S.quietSince = 0;
    if (S.notice && S.notice.text === QUIET_MSG) setNotice(null);
  }
}

/* GoogleのAIでリアルタイム文字起こしを始める（使えなければ false） */
function startLive() {
  try {
    if (S.liveCtx.resume) S.liveCtx.resume().catch(() => {});
    S.live = Live.start({
      ctx: S.liveCtx,
      stream: S.rawStream,   // AIにはマイクそのままの音を送る（live.js の中で雑音カットと自動音量をかける）
      onLevel: onLiveLevel,
      key: Settings.v.key,
      // 「よく出る言葉」は、設定でオンにしたときだけAIに渡す（渡すと、だれも言っていないのにAIが書くことがある）
      vocab: Settings.v.sendVocab ? Settings.vocabList() : [],
      onInterim: (raw) => {
        if (!S.recording) return;
        const t = stripEcho(raw, true);   // 先に言葉の一覧を取りのぞく
        if (t.trim() && S.segStart == null) S.segStart = Date.now() - S.startAt;
        S.interim = t;
        updateInterim();
      },
      onFinal: (raw) => {
        const t = stripEcho(raw, false);  // 先に言葉の一覧を取りのぞいてから、前の行とくらべる
        if (t.trim() && S.segStart == null && S.recording) S.segStart = Date.now() - S.startAt;
        commitLiveFinal(t, false, raw);
        S.interim = '';
        if (S.recording) render();
      },
      onStatus: (st) => {
        if (st === 'reconnecting') setNotice('AIとのつながりが切れたので、つなぎ直しています（録音は続いています）。');
        else if (st === 'ok' && S.notice && !S.notice.err && /つなぎ直/.test(S.notice.text)) setNotice(null);
      },
      onFail: (why) => {
        S.live = null;
        if (!S.recording) return;
        if (!S.audio) $('meter').hidden = true;   // AIのメーターは止まるので、しまう
        if (SR) {
          S.engine = 'device';
          setNotice('AIのリアルタイム文字起こしが使えなかったので、端末の音声認識に切りかえました（' + why + '）。');
          startRecognition();
        } else {
          S.engine = 'none';
          setNotice('AIのリアルタイム文字起こしが使えませんでした（' + why + '）。録音は続いています。', true);
        }
      },
    });
    return true;
  } catch (e) { S.live = null; return false; }
}

/* ---------- マイクをつないだままにする（許可を聞かれる回数を減らす） ----------
   録音を止めてもマイクをはなさず（音は止めておく）、次の録音でそのまま使う。
   ブラウザは、マイクをつなぎ直すたびに許可を聞くことがある（iPhoneのChromeなど）ので、つなぎ直さないようにする。
   はなすとき：設定をオフにしたとき／ページを閉じる・はなれるとき／ページが裏に回って5分より長くたったとき。 */
const KEEP_MIC_MS = window.__KEEP_MIC_MS || 5 * 60 * 1000;
let keptMicTimer = null;
function releaseKeptMic() {
  clearTimeout(keptMicTimer); keptMicTimer = null;
  const k = S.keptMic;
  S.keptMic = null;
  if (k) k.stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
}
/* マイクの音をもらう。前の録音のマイクが同じ設定で生きていれば、それを使う（許可は聞かれない） */
async function getMic(rawMic) {
  const key = rawMic ? 'raw' : 'std';
  const k = S.keptMic;
  if (k) {
    const tracks = k.stream.getAudioTracks();
    if (k.key === key && tracks.length && tracks.every((t) => t.readyState === 'live' && !t.muted)) {
      clearTimeout(keptMicTimer); keptMicTimer = null;
      S.keptMic = null;
      tracks.forEach((t) => { t.enabled = true; });
      return { stream: k.stream, key };
    }
    releaseKeptMic();   // 設定がちがう・もう切れている → はなして、つなぎ直す
  }
  // 会議向け：ブラウザの雑音消しは、遠くの小さい声まで「雑音」として消してしまうことがあるので切る
  const stream = await navigator.mediaDevices.getUserMedia({ audio: rawMic
    ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }
    : { echoCancellation: true, noiseSuppression: true } });   // 最初の版と同じ（iPhoneで動作を確認ずみ）
  return { stream, key };
}
/* 録音を止めたとき：設定がオンならマイクをつないだまま（音は止める）、オフならはなす */
function keepOrStopMic(stream, key) {
  if (!stream) return;
  const tracks = stream.getAudioTracks();
  if (Settings.v.keepMic !== false && key && tracks.length && tracks.every((t) => t.readyState === 'live')) {
    tracks.forEach((t) => { t.enabled = false; });   // つないだままでも、音は流さない
    S.keptMic = { stream, key, hiddenAt: document.visibilityState === 'hidden' ? Date.now() : 0 };
    if (S.keptMic.hiddenAt) keptMicTimer = setTimeout(releaseKeptMic, KEEP_MIC_MS);
    return;
  }
  stream.getTracks().forEach((t) => t.stop());
}
window.addEventListener('pagehide', () => { if (!S.recording) releaseKeptMic(); });
// 録音を聞き返すとき：マイクをつないだままだと、iPhoneでは音が小さく聞こえることがあるので、はなす
document.addEventListener('play', () => { if (!S.recording) releaseKeptMic(); }, true);
document.addEventListener('visibilitychange', () => {
  const k = S.keptMic;
  if (!k || S.recording) return;
  clearTimeout(keptMicTimer); keptMicTimer = null;
  if (document.visibilityState === 'hidden') {
    k.hiddenAt = Date.now();
    keptMicTimer = setTimeout(releaseKeptMic, KEEP_MIC_MS);   // 裏に回ったまま5分たったら、はなす
  } else {
    if (k.hiddenAt && Date.now() - k.hiddenAt > KEEP_MIC_MS) releaseKeptMic();
    else k.hiddenAt = 0;
  }
});

async function startRecording() {
  if (!SR && !window.MediaRecorder) { setNotice('このブラウザは録音にも文字起こしにも対応していません。SafariかChromeで開いてください。', true); return; }
  const wantAudio = audioWanted();
  // iPhone・iPadでは、マイクの設定を変えたり音を加工したりすると、その場の文字起こしが止まることがあるので、
  // 最初の版と同じふつうの録音にする（スピーカーの声は、ほかの機械から出る音なら消されない）
  const meeting = Settings.v.meeting && !isIOS;
  // iPhoneでは、ボタンを押した直後に作らないと音が動かないことがあるので、先に作る
  const useLive = liveEngine() === 'ai';
  // GoogleのAIで文字起こしをして、端末の音声認識を使うことがない（iPhoneのChromeなど）ときは、
  // iPhoneでもブラウザの雑音消し・エコー消し・自動音量を切る（遠くの声・小さい声・スピーカーの声が消されないように。
  // 音量は live.js の自動音量でそろえる）。端末の音声認識を使うかもしれないときは、止まらないよう最初の版と同じにする
  const rawMic = meeting || (useLive && !SR);
  const ctx = (wantAudio && meeting) || useLive ? makeAudioContext() : null;
  const levelCtx = wantAudio && meeting ? ctx : null;   // 音量をそろえるのは会議向けのときだけ
  // パソコンの音も録る（ボタンを押した直後でないと画面共有を頼めないので、いちばん先に頼む）
  let pcAudio = null;
  S.display = null;
  if (levelCtx && canCapturePC && Settings.v.pcAudio) {
    try {
      S.display = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        systemAudio: 'include', selfBrowserSurface: 'exclude',
      });
      const at = S.display.getAudioTracks();
      if (at.length) pcAudio = new MediaStream(at);
    } catch (e) { S.display = null; }
  }

  setNotice(null);
  S.note = { id: String(Date.now()), created: Date.now(), duration: 0, lines: [], parts: [] };
  S.interim = ''; S.segStart = null; S.restartTimes = []; S.parts = []; S.quietSince = 0; S.liveLine = null; S.liveRaw = '';

  S.live = null; S.liveCtx = null;
  if (wantAudio || useLive) {
    try {
      const mic = await getMic(rawMic);
      S.rawStream = mic.stream; S.micKey = mic.key;
    } catch (e) {
      if (ctx) ctx.close().catch(() => {});
      if (S.display) { S.display.getTracks().forEach((t) => t.stop()); S.display = null; }
      setNotice('マイクが使えませんでした。ブラウザの設定でマイクを「許可」にしてください。', true);
      return;
    }
    S.stream = S.rawStream; S.audio = null; S.dropFirstPart = false;
    if (levelCtx) {
      try { S.audio = buildLeveler(levelCtx, S.rawStream, pcAudio); S.stream = S.audio.stream; }
      catch (e) { S.audio = null; }
    }
    if (wantAudio) {
      S.mime = pickMime();
      try { startPart(); }
      catch (e) { S.mr = null; setNotice('この端末では音声の保存ができませんでした。その場の文字起こしだけ続けます。'); }
    }
    if (useLive && ctx) { S.liveCtx = ctx; }
  }

  S.recording = true;
  S.startAt = Date.now();
  S.view = 'record';
  if (levelCtx && canCapturePC && Settings.v.pcAudio && S.audio) {
    if (pcAudio) toast('パソコンの音とマイクの音を一緒に録音しています');
    else setNotice(S.display
      ? '画面共有で「音声を共有する」にチェックが入っていなかったので、マイクの音だけ録音しています。次は共有のときにチェックを入れてください。'
      : '画面共有がキャンセルされたので、マイクの音だけ録音しています。');
  }
  if (S.liveCtx && startLive()) S.engine = 'ai';
  else { S.engine = SR ? 'device' : 'none'; startRecognition(); }
  if (S.engine === 'none') setNotice('このブラウザは録音中の文字起こしに対応していないので、録音だけします。' + (Settings.v.key
    ? ''
    : '設定でGeminiのAPIキーを入れると、GoogleのAIで録音中も文字が出せます。'));
  requestWakeLock();
  S.timerId = setInterval(() => {
    $('timer').textContent = fmtTime(Date.now() - S.startAt) + (S.engine === 'ai' ? '・AIで文字起こし中' : S.engine === 'device' ? '' : '・録音のみ');
    checkLeveler();
    // 長い録音は50分ごとに区切る（AIに送れる長さに合わせる）
    if (S.mr && S.mr.state === 'recording' && Date.now() - S.partAt > PART_MS) {
      const old = S.mr;
      startPart();
      try { old.stop(); } catch (e) {}
    }
  }, 500);
  $('timer').textContent = '00:00';
  render();
  requestAnimationFrame(meterLoop);
}

async function stopRecording() {
  if (!S.recording) return;
  S.recording = false;
  clearInterval(S.timerId);
  releaseWakeLock();

  if (S.rec) { try { S.rec.stop(); } catch (e) {} }
  const wasLive = !!S.live;
  if (S.live) { S.live.stop(); S.live = null; }
  if (S.interim) { if (wasLive) commitLiveFinal(S.interim, true); else commitLine(S.interim); S.interim = ''; }
  const note = S.note;
  note.duration = Date.now() - S.startAt;

  if (S.mr && S.mr.state !== 'inactive') {
    const stopped = S.mrStop;
    try { S.mr.stop(); } catch (e) {}
    await Promise.race([stopped, new Promise((r) => setTimeout(r, 3000))]);
  }
  // 区切りの途中で止めたパートも、すべて入るまで少し待つ
  await new Promise((r) => setTimeout(r, 50));
  // 音量をそろえた音（マイクから作ったもの）は止める。マイクそのものは、設定がオンならつないだままにする
  if (S.audio && S.audio.stream) S.audio.stream.getTracks().forEach((t) => t.stop());
  keepOrStopMic(S.rawStream, S.micKey);
  if (S.display) { S.display.getTracks().forEach((t) => t.stop()); S.display = null; }
  if (S.audio) S.audio.ctx.close().catch(() => {});
  if (S.liveCtx && (!S.audio || S.liveCtx !== S.audio.ctx)) S.liveCtx.close().catch(() => {});
  S.liveCtx = null;
  if (S.dropFirstPart && S.parts.length > 1) S.parts.shift();
  note.parts = S.parts.slice();
  S.stream = null; S.rawStream = null; S.micKey = null; S.audio = null; S.mr = null; S.mrStop = null; S.parts = []; S.dropFirstPart = false;
  $('meter').hidden = true;
  if (S.notice && S.notice.text === QUIET_MSG) S.notice = null;

  if (!note.lines.length && !note.parts.length) { await DB.del(note.id).catch(() => {}); S.note = null; render(); return; }
  await DB.put(note).catch(() => toast('保存に失敗しました'));
  render();
  toast('保存しました（履歴から見られます）');

  // 音声認識の最後の結果がおくれて届くことがあるので、少し待ってから保存する（AIの清書は、いまは始めない）
  setTimeout(() => {
    if (note.lines.length) DB.put(note).catch(() => {});
    render();
  }, 900);
}

async function requestWakeLock() {
  try { if ('wakeLock' in navigator) S.wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {}
}
function releaseWakeLock() { try { S.wakeLock && S.wakeLock.release().catch(() => {}); } catch (e) {} S.wakeLock = null; }
function retryJobs() {
  if (!S.retry.size || !navigator.onLine) return;
  const ids = [...S.retry]; S.retry.clear();
  ids.forEach(async (id) => { const n = await DB.get(id).catch(() => null); if (n && n.ai && n.ai.status === 'running') runAI(n, true); });
}
window.addEventListener('online', retryJobs);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') setTimeout(retryJobs, 500);
  if (document.visibilityState === 'visible' && (S.recording || S.jobs.size)) {
    requestWakeLock();
    if (S.recording && S.engine === 'device' && !S.recActive && SR && !(S.notice && S.notice.err)) startRecognition();
  }
});

/* ---------- コピー・書き出し ---------- */
async function copyText() {
  const note = S.note; if (!note) return;
  const text = noteText(note);
  try { await navigator.clipboard.writeText(text); toast(aiText(note) ? 'AIの清書をコピーしました' : 'コピーしました'); }
  catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('コピーしました'); } catch (e2) { toast('コピーできませんでした'); }
    ta.remove();
  }
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function shareNote() {
  const note = S.note; if (!note) return;
  const base = fileBase(note);
  const files = [];
  files.push(new File([exportText(note)], `${base}.txt`, { type: 'text/plain' }));   // 文字のファイルはいつも付ける
  const parts = partsOf(note);
  parts.forEach((p, i) => {
    const name = parts.length > 1 ? `${base}_パート${i + 1}` : base;
    files.push(new File([p], `${name}.${audioExt(p.type)}`, { type: p.type || 'audio/webm' }));
  });
  if (!files.length) return;

  if (navigator.canShare && navigator.canShare({ files })) {
    try { await navigator.share({ files, title: base }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  files.forEach((f, i) => setTimeout(() => download(f, f.name), i * 400));
  toast('ダウンロードしました');
}

/* ---------- 文字の手直し ---------- */
$('main').addEventListener('blur', (e) => {
  const x = e.target;
  if (!S.note || !x.classList) return;
  if (x.id === 'aiBody' && S.note.ai && S.note.ai.status === 'done') {
    const text = x.innerText.replace(/\n{3,}/g, '\n\n').trim();
    if (text === S.note.ai.text) return;
    S.note.ai.text = text;
    DB.put(S.note).then(() => toast('直しました')).catch(() => toast('保存に失敗しました'));
    return;
  }
  if (!x.classList.contains('x') || x.dataset.i == null) return;
  const i = Number(x.dataset.i);
  const text = x.textContent.trim();
  if (!S.note.lines[i] || S.note.lines[i].text === text) return;
  if (text) S.note.lines[i].text = text; else S.note.lines.splice(i, 1);
  DB.put(S.note).then(() => { toast('直しました'); if (!text) render(); }).catch(() => toast('保存に失敗しました'));
}, true);

/* ---------- 名前 ---------- */
let titleTimer = null;
$('main').addEventListener('input', (e) => {
  if (e.target.id !== 'noteTitle' || !S.note) return;
  S.note.title = e.target.value;
  clearTimeout(titleTimer);
  const note = S.note;
  titleTimer = setTimeout(() => DB.put(note).catch(() => {}), 400);
});
$('main').addEventListener('keydown', (e) => { if (e.target.id === 'noteTitle' && e.key === 'Enter') e.target.blur(); });

/* ---------- ボタン ---------- */
$('btnRec').onclick = () => (S.recording ? stopRecording() : startRecording());
$('btnCopy').onclick = copyText;
$('btnShare').onclick = shareNote;
$('btnNew').onclick = () => { S.note = null; setNotice(null); };
$('btnHistory').onclick = () => { S.view = 'history'; S.notice = null; render(); };
$('btnSettings').onclick = () => { S.prevView = S.view; S.view = 'settings'; S.notice = null; render(); };
$('btnBack').onclick = () => {
  if (S.view === 'settings') { S.view = S.prevView || 'record'; }
  else if (S.view === 'detail') { S.view = 'history'; S.note = null; }
  else { S.view = 'record'; S.note = null; }
  S.notice = null; render();
};
$('btnDelete').onclick = async () => {
  if (!S.note || !confirm('この録音を消しますか？（元に戻せません）')) return;
  S.jobs.delete(S.note.id);   // 清書の途中なら止める
  await DB.del(S.note.id);
  S.note = null; S.view = 'history'; render(); toast('消しました');
};
$('optAudio').onchange = () => {
  Settings.v.audio = $('optAudio').checked;
  Settings.save(); updateButtons();
};
$('main').addEventListener('click', async (e) => {
  const act = e.target.closest('[data-act]');
  if (act) {
    if (act.dataset.act === 'settings') { S.prevView = S.view; S.view = 'settings'; render(); }
    return;
  }
  const item = e.target.closest('.item[data-id]');
  if (!item) return;
  const note = await DB.get(item.dataset.id);
  if (!note) return;
  S.note = note; S.view = 'detail'; render();
});
// 閉じると困るのは、録音中と、音声を送っている途中だけ
window.addEventListener('beforeunload', (e) => {
  const busy = Object.values(S.stage).some((st) => st !== 'server');
  if (S.recording || busy) { e.preventDefault(); e.returnValue = ''; }
});

/* ---------- はじめ ---------- */
(async () => {
  Settings.load();
  try {
    await DB.open();
    // 前回、清書の途中で閉じたものは、続きから再開する
    const notes = await DB.all();
    for (const n of notes) {
      if (n.ai && n.ai.status === 'running') {
        if (Settings.v.key) setTimeout(() => runAI(n, true), 300);
        else await saveAI(n.id, { status: 'error', error: 'APIキーがないため、清書を続けられませんでした。', at: Date.now() });
      }
    }
  } catch (e) { S.notice = { text: 'この端末に保存できない設定になっています（プライベートブラウズなど）。', err: true }; }
  if (!SR && !S.notice && liveEngine() === 'none') S.notice = { text: 'このブラウザは録音中の文字起こしに対応していません。iPhoneならSafariで開くか、設定でGeminiのAPIキーを入れると、GoogleのAIで録音中も文字が出せます。', err: false };
  render();
})();
