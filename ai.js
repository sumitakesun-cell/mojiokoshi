'use strict';
/* =========================================================
   AIで清書（Gemini API）
   1. 録音した音声を、文字起こし専用のAI「Gemini 3.5 Transcribe」に送る
      （日本語を指定・よく出る言葉を登録・句読点つきの読みやすい形）
   2. その結果と、録音中にその場で出た文字の2つを、別のAIに渡して
      文脈から漢字の変換ミスや聞き間違いを直してもらう
   APIキーはこの端末の中だけに保存し、Googleにだけ送る。
   ========================================================= */
const AI = (() => {
  const BASE = 'https://generativelanguage.googleapis.com';
  const TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';
  // 文脈チェックに使うモデル（上から順に試す）
  const TEXT_MODELS = ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

  class ApiError extends Error {
    constructor(status, message, reason) { super(message); this.status = status; this.reason = reason || ''; }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function readError(res) {
    let msg = '', reason = '';
    try {
      const j = await res.json();
      msg = (j.error && j.error.message) || JSON.stringify(j).slice(0, 300);
      const d = j.error && j.error.details && j.error.details.find((x) => x.reason);
      reason = (d && d.reason) || (j.error && j.error.status) || '';
    } catch (e) { msg = res.statusText || ''; }
    return new ApiError(res.status, msg, reason);
  }

  /* 混んでいる・一時的なエラーのときは少し待って最大3回までやり直す */
  async function call(url, opts) {
    let last;
    for (let i = 0; i < 4; i++) {
      let res;
      try { res = await fetch(url, opts); }
      catch (e) { last = new ApiError(0, 'network'); await sleep(1500 * (i + 1)); continue; }
      if (res.ok) return res;
      last = await readError(res);
      if (![429, 500, 502, 503, 504].includes(res.status)) throw last;
      if (res.status === 429 && /quota|exceeded/i.test(last.message) && i >= 1) throw last;
      await sleep(2000 * Math.pow(2, i));
    }
    throw last;
  }

  function isAuthError(e) {
    return e instanceof ApiError && (e.status === 401 || e.status === 403 ||
      /API_KEY|API key/i.test(e.reason + ' ' + e.message));
  }

  function friendly(e) {
    if (!(e instanceof ApiError)) return 'うまくいきませんでした：' + (e && e.message ? e.message : e);
    if (e.status === 0) return 'ネットにつながりませんでした。電波のよいところでやり直してください。';
    if (isAuthError(e)) return 'APIキーが正しくないか、使えない状態です。設定のAPIキーを確かめてください。';
    if (e.status === 429) return 'AIを使える回数の上限に達しました。しばらく時間をおいてからやり直してください。';
    if (e.status >= 500) return 'AIのサーバーが混んでいるようです。少し時間をおいてやり直してください。';
    return `AIでエラーが出ました（${e.status}）：${e.message}`;
  }

  /* 録音の種類を、AIが受け付ける名前に合わせる */
  function apiMime(mime) {
    mime = (mime || '').split(';')[0].trim();
    if (mime === 'audio/mp4' || mime === 'audio/x-m4a' || mime === 'audio/aac') return 'audio/m4a';
    if (mime === 'audio/webm' || mime === 'video/webm') return 'audio/webm';
    if (mime === 'audio/ogg') return 'audio/ogg';
    return mime || 'audio/webm';
  }

  /* ---------- 音声をアップロード（Files API。48時間で自動削除。使い終わったらすぐ消す） ---------- */
  async function upload(blob, mime, key) {
    const meta = JSON.stringify({ file: { display_name: 'mojiokoshi-' + Date.now() } });
    let file = null;

    // ふつうの方法（2回に分けて送る）
    const start = await call(BASE + '/upload/v1beta/files', {
      method: 'POST',
      headers: {
        'x-goog-api-key': key,
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(blob.size),
        'X-Goog-Upload-Header-Content-Type': mime,
        'Content-Type': 'application/json',
      },
      body: meta,
    });
    const upUrl = start.headers.get('x-goog-upload-url');
    if (upUrl) {
      const up = await call(upUrl, {
        method: 'POST',
        headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
        body: blob,
      });
      file = (await up.json()).file;
    } else {
      // ブラウザから送り先が読めないときは、1回でまとめて送る方法に切り替える
      const b = 'mojiokoshi' + Math.random().toString(36).slice(2);
      const body = new Blob([
        `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: ${mime}\r\n\r\n`,
        blob,
        `\r\n--${b}--\r\n`,
      ]);
      const up = await call(BASE + '/upload/v1beta/files?uploadType=multipart', {
        method: 'POST',
        headers: { 'x-goog-api-key': key, 'X-Goog-Upload-Protocol': 'multipart', 'Content-Type': `multipart/related; boundary=${b}` },
        body,
      });
      file = (await up.json()).file;
    }
    if (!file || !file.uri) throw new ApiError(500, 'アップロードの結果が読めませんでした');

    // 準備ができる（ACTIVE）まで待つ（最大およそ2分）
    for (let i = 0; i < 60 && file.state && file.state !== 'ACTIVE'; i++) {
      if (file.state === 'FAILED') throw new ApiError(500, 'AI側で音声の準備に失敗しました');
      await sleep(2000);
      const st = await call(`${BASE}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': key } });
      file = await st.json();
    }
    if (file.state && file.state !== 'ACTIVE') throw new ApiError(500, 'AI側で音声の準備が時間内に終わりませんでした');
    return file;
  }

  function removeFile(file, key) {
    if (!file || !file.name) return;
    fetch(`${BASE}/v1beta/${file.name}`, { method: 'DELETE', headers: { 'x-goog-api-key': key } }).catch(() => {});
  }

  /* ---------- 返ってきた文字を取り出す ---------- */
  function extractText(j) {
    if (!j) return '';
    if (typeof j.output_text === 'string') return j.output_text;
    const out = [];
    (j.steps || []).forEach((s) => {
      if (s.type && !/output/.test(s.type)) return;
      const c = Array.isArray(s.content) ? s.content : s.content ? [s.content] : [];
      c.forEach((x) => { if (x && typeof x.text === 'string' && (!x.type || x.type === 'text')) out.push(x.text); });
    });
    if (!out.length) (j.outputs || []).forEach((x) => { if (x && typeof x.text === 'string') out.push(x.text); });
    if (!out.length && j.candidates) {
      const c = j.candidates[0];
      ((c && c.content && c.content.parts) || []).forEach((p) => { if (p.text && !p.thought) out.push(p.text); });
    }
    return out.join('');
  }

  /* ---------- サーバー側で続けてもらう処理（閉じても止まらない） ----------
     background: true で頼むと、AIはサーバー側で処理を続ける。番号（id）を
     この端末に保存しておけば、アプリを閉じても、次に開いたときに結果を受け取れる。 */
  const DONE = /complete|succeed|done/i, BAD = /fail|cancel|expire/i;

  async function postInteraction(variants, key) {
    let lastErr;
    for (const body of variants) {
      try {
        const res = await call(BASE + '/v1beta/interactions', {
          method: 'POST',
          headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return await res.json();
      } catch (e) {
        lastErr = e;
        if (!(e instanceof ApiError) || e.status !== 400 || isAuthError(e)) throw e;
      }
    }
    throw lastErr;
  }

  /* 終わるまで待つ（電波が切れても、つながるまで待ち続ける。最大およそ40分） */
  async function pollInteraction(id, key, isAlive) {
    const until = Date.now() + 40 * 60 * 1000;
    let wait = 2000;
    while (Date.now() < until) {
      if (isAlive && !isAlive()) throw new ApiError(-1, 'stopped');
      let res;
      try { res = await fetch(`${BASE}/v1beta/interactions/${encodeURIComponent(id)}`, { headers: { 'x-goog-api-key': key } }); }
      catch (e) { await sleep(5000); continue; }   // 電波がない・画面が裏にある → 少し待って続ける
      if (res.ok) {
        const j = await res.json();
        if (!j.status || DONE.test(j.status)) return j;
        if (BAD.test(j.status)) throw new ApiError(500, 'AIの処理が止まりました（' + j.status + '）');
      } else if (res.status === 404 || res.status === 400) {
        throw new ApiError(404, 'AIの処理が見つかりませんでした', 'poll');
      } else if (isAuthError(await readError(res).catch(() => null))) {
        throw new ApiError(res.status, 'API key');
      }
      await sleep(wait);
      wait = Math.min(wait + 1000, 8000);
    }
    throw new ApiError(500, '時間がかかりすぎたので止めました');
  }

  /* ---------- 1. 専用AIで文字起こし ---------- */
  function transcribeBodies(file, mime, vocab) {
    const base = { language_codes: ['ja-JP'] };
    const v = vocab.slice(0, 300);
    // 書き方の違いに備えて、通らなければ次の形で送り直す
    const tcs = [
      Object.assign({}, base, { mode: { type: 'smart' } }, v.length ? { custom_vocabulary: v } : {}),
      Object.assign({}, base, { mode: 'smart' }, v.length ? { custom_vocabulary: v } : {}),
      Object.assign({}, base, { mode: { type: 'smart' } }),
      Object.assign({}, base),
    ];
    const out = [];
    tcs.forEach((tc) => {
      const body = { model: TRANSCRIBE_MODEL, input: [{ type: 'audio', uri: file.uri, mime_type: mime }], generation_config: { transcription_config: tc } };
      out.push(Object.assign({ background: true }, body));   // まずはサーバー側で続けてもらう形
      out.push(body);                                        // だめなら、ふつうの形
    });
    return out;
  }

  /* ---------- 文章を作るAIを呼ぶ（モデルが使えなければ次を試す） ---------- */
  async function generate(parts, key) {
    let lastErr;
    const post = (model, generationConfig) => call(`${BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig }),
    });
    for (const model of TEXT_MODELS) {
      try {
        let res;
        try { res = await post(model, { temperature: 0.2, maxOutputTokens: 65536 }); }
        catch (e) {
          // 設定の値が合わないモデルのときは、設定なしでもう一度
          if (!(e instanceof ApiError) || e.status !== 400 || isAuthError(e)) throw e;
          res = await post(model, { temperature: 0.2 });
        }
        const j = await res.json();
        const text = extractText(j).trim();
        if (text) return { text, model };
        lastErr = new ApiError(500, '返事が空でした（' + model + '）');
      } catch (e) {
        lastErr = e;
        if (isAuthError(e) || (e instanceof ApiError && e.status === 429)) throw e;
      }
    }
    throw lastErr;
  }

  /* 専用AIが使えなかったときの予備：ふつうのAIに音声を聞かせて文字にする */
  async function transcribeFallback(file, mime, vocab, key) {
    const prompt = [
      'この音声を日本語で、話した言葉どおりに文字起こししてください。',
      '複数の人が話しています。声の小さい人や遠くの人、スピーカーから流れる声（電話・オンライン会議など）の発言も、聞きもらさずにすべて書いてください。',
      '要約・省略・言い換えはせず、句読点をつけ、話の区切りで改行してください。',
      '聞き取れない所は（聞き取れず）と書いてください。出力は本文だけにしてください。',
      vocab.length ? 'よく出る言葉（この表記を使う）：' + vocab.join('、') : '',
    ].filter(Boolean).join('\n');
    const r = await generate([{ fileData: { mimeType: mime, fileUri: file.uri } }, { text: prompt }], key);
    return r.text;
  }

  /* ---------- 2. 文脈チェック ---------- */
  function contextPrompt(a, b, vocab) {
    const hasA = !!a;
    return [
      'あなたは日本語の文字起こしを仕上げる、ていねいな編集者です。',
      hasA
        ? '同じ録音を2つの方法で文字にしたものがあります。\nA：文字起こし専用AIの結果（基本はこちらを使う）\nB：録音中にスマホがその場で出した結果（聞き取りの参考。漢字の変換ミスが多い）'
        : '録音中にスマホがその場で文字にした結果があります（漢字の変換ミスや聞き間違いが多い）。',
      '',
      'やること：',
      `- ${hasA ? 'A' : 'この文'}をもとに、全体の文脈（話題・出てくる人や団体・前後の話の流れ）から判断して、同じ読みの別の漢字（同音異義語）や、まちがった漢字変換を正しく直す`,
      hasA ? '- 聞き間違いと思われるところは、Bと文脈を参考に直す。どちらとも決められないところは無理に直さない\n- 声の小さい人の発言はAで抜けやすい。Bにあって、Aに対応する部分が抜けている発言は、文脈に合う位置に補う（「えー」「あの」などの言いよどみは補わない）\n- スピーカーから流れた声（電話・オンライン会議など）は、こもったり小さかったりして聞きまちがいが多い。とくに文脈から慎重に直す'
        : '- 聞き間違いと思われるところは、文脈と読み（音）が近い言葉から判断して直す。決められないところは無理に直さない',
      '- 「よく出る言葉」に入っている言葉は、その表記にそろえる',
      '- 句読点を整え、話の区切りで改行して段落に分ける',
      '',
      'やってはいけないこと：',
      '- 要約・言い換え・省略・話していない内容を足すこと',
      '- 口調や言葉づかいを変えること',
      '',
      '出力は仕上げた本文だけにしてください。前置き・説明・見出し・Markdownの記号は書かないでください。',
      '',
      'よく出る言葉：' + (vocab.length ? vocab.join('、') : '（なし）'),
      '',
      hasA ? '--- A ---\n' + a + '\n\n--- B ---\n' + (b || '（なし）') : '--- 文字起こし ---\n' + b,
    ].join('\n');
  }

  function notTooShort(text, base) {
    const len = (x) => x.replace(/\s/g, '').length;
    return len(text) >= len(base) * 0.6;
  }
  function tidy(text) { return String(text || '').replace(/^```[a-z]*\n?|```$/g, '').trim(); }

  /* ---------- まとめて実行（途中から続きができる） ----------
     job：途中の状態。saveJob(job) で端末に保存され、次に開いたときに続きから始める。 */
  async function clean({ parts, draft, vocab, key, useContext, progress, job, saveJob, isAlive }) {
    vocab = (vocab || []).map((x) => x.trim()).filter(Boolean);
    job = job || {};
    job.parts = job.parts || [];
    const save = async () => { if (saveJob) await saveJob(job); };
    const used = [];
    let warn = job.warn || '';

    if (parts && parts.length) {
      for (let i = 0; i < parts.length; i++) {
        const n = parts.length > 1 ? `（${i + 1}/${parts.length}）` : '';
        const P = job.parts[i] = job.parts[i] || {};
        if (P.text) continue;
        const mime = apiMime(parts[i].type);

        for (let attempt = 0; attempt < 2 && !P.text; attempt++) {
          try {
            if (P.iid) {
              progress(`専用AIが文字にしています${n}…（閉じても大丈夫です）`, 'server');
              const j = await pollInteraction(P.iid, key, isAlive);
              P.text = extractText(j).trim();
              if (!P.text) throw new ApiError(500, '文字起こしの結果が空でした');
            } else {
              if (!P.uri) {
                progress(`音声をAIに送っています${n}…（送り終わるまで開いたままにしてください）`, 'upload');
                const f = await upload(parts[i], mime, key);
                P.uri = f.uri; P.name = f.name;
                await save();
              }
              progress(`専用AIが文字にしています${n}…（閉じても大丈夫です）`, 'server');
              const j0 = await postInteraction(transcribeBodies({ uri: P.uri }, mime, vocab), key);
              if (j0.id && j0.status && !DONE.test(j0.status)) {
                P.iid = j0.id; await save();
                const j = await pollInteraction(P.iid, key, isAlive);
                P.text = extractText(j).trim();
              } else {
                P.text = extractText(j0).trim();
              }
              if (!P.text) throw new ApiError(500, '文字起こしの結果が空でした');
            }
            used.push(TRANSCRIBE_MODEL);
          } catch (e) {
            if (isAuthError(e) || (e instanceof ApiError && (e.status === 429 || e.status === -1))) throw e;
            // 頼んだ処理が見つからない・送った音声が古くて消えた → 1回だけ最初から送り直す
            const gone = e instanceof ApiError && (e.reason === 'poll' || /file|uri|expire/i.test(e.message));
            if (attempt === 0 && gone && (P.iid || P.uri)) {
              P.iid = null; P.uri = null; P.name = null; await save();
              continue;
            }
            // 専用AIが使えないときは、ふつうのAIに音声を聞かせて文字にする
            if (!P.uri) {
              progress(`音声をAIに送っています${n}…（送り終わるまで開いたままにしてください）`, 'upload');
              const f = await upload(parts[i], mime, key);
              P.uri = f.uri; P.name = f.name; await save();
            }
            progress(`専用AIが使えなかったので、別のAIで文字にしています${n}…（開いたままにしてください）`, 'client');
            P.text = (await transcribeFallback({ uri: P.uri }, mime, vocab, key)).trim();
            P.fallback = true;
            warn = '専用の文字起こしAIが使えなかったため、ふつうのAIで文字にしました。';
            used.push('予備のAI');
          }
        }
        P.iid = null;
        await save();
        removeFile({ name: P.name }, key);
      }
    }

    const a = job.parts.map((P) => P.text || '').filter(Boolean).join('\n\n');
    draft = (draft || '').trim();
    if (!a && !draft) throw new Error('文字にできる内容がありませんでした');
    const base = a || draft;
    let text = base;

    if (useContext) {
      try {
        let out = job.ctxText || '';
        if (!out && job.ctxId) {
          progress('文脈を見て、漢字や聞きまちがいを直しています…（閉じても大丈夫です）', 'server');
          try { out = extractText(await pollInteraction(job.ctxId, key, isAlive)); }
          catch (e) { if (isAuthError(e) || (e instanceof ApiError && e.status === -1)) throw e; job.ctxId = null; await save(); }
        }
        if (!out) {
          progress('文脈を見て、漢字や聞きまちがいを直しています…（閉じても大丈夫です）', 'server');
          const prompt = contextPrompt(a, draft, vocab);
          let started = null;
          for (const model of TEXT_MODELS) {
            try {
              started = await postInteraction([
                { model, input: prompt, background: true, generation_config: { temperature: 0.2 } },
                { model, input: prompt, background: true },
              ], key);
              used.push(model);
              break;
            } catch (e) {
              if (isAuthError(e) || (e instanceof ApiError && e.status === 429)) throw e;
            }
          }
          if (started && started.id && started.status && !DONE.test(started.status)) {
            job.ctxId = started.id; await save();
            try { out = extractText(await pollInteraction(job.ctxId, key, isAlive)); }
            catch (e) { if (isAuthError(e) || (e instanceof ApiError && e.status === -1)) throw e; job.ctxId = null; out = ''; }
          } else if (started) {
            out = extractText(started);
          }
          if (!out) {
            // サーバー側で続けてもらう形が使えないときは、ふつうの形で（このときは開いたまま）
            progress('文脈を見て、漢字や聞きまちがいを直しています…（開いたままにしてください）', 'client');
            const r = await generate([{ text: prompt }], key);
            out = r.text; used.push(r.model);
          }
        }
        out = tidy(out);
        job.ctxText = out; await save();
        if (out && notTooShort(out, base)) text = out;
        else if (out) warn = (warn ? warn + ' ' : '') + '文脈チェックの結果が短すぎたので、使いませんでした。';
      } catch (e) {
        if (isAuthError(e) || (e instanceof ApiError && e.status === -1)) throw e;
        warn = (warn ? warn + ' ' : '') + '文脈チェックはできませんでした（' + friendly(e) + '）';
      }
    }
    return { text, models: used, warn };
  }

  return { clean, friendly, apiMime, extractText, contextPrompt, ApiError, TRANSCRIBE_MODEL, TEXT_MODELS };
})();
