'use strict';
/* =========================================================
   AIでリアルタイム文字起こし（Gemini Live API・gemini-3.5-transcribe-live）
   マイクの音を 16kHz・16bit の音に変えて、WebSocket で少しずつ送り、
   返ってくる文字（途中の文字・確定した文字）を画面に出す。
   iPhoneの音声認識（Siri）は使わないので、録音と同時でも止まらない。
   1回のつながりは10分までなので、9分ごとに自動でつなぎ直す。
   声を拾いやすくするため、送る前に
   ・低いゴーという雑音（エアコン・机の振動など）をカットし（80Hzより下）
   ・小さい声・遠くの声・スピーカーの声を、聞きとりやすい大きさまで持ち上げる（自動音量）
   ========================================================= */
const Live = (() => {
  const URL_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
  const MODEL = 'models/gemini-3.5-transcribe-live';
  const RATE = 16000;
  const ROTATE_MS = window.__LIVE_ROTATE_MS || 9 * 60 * 1000;

  /* 自動音量（AGC）：16kHz の Float32 の音を、聞きとりやすい大きさにそろえる
     - 10ミリ秒ずつ音の大きさを測る
     - 直前の約3秒でいちばん静かだったときの大きさを「まわりの雑音」とする
       （はじめの約0.2秒は、実際に測った音でいちばん静かだった大きさを「まわりの雑音」にする。
        こうすると、はじめから鳴っているエアコン・換気扇の音も、最初から雑音とわかる。
        ただし -35dBFS より大きい音は、近くで話している声のことが多いので、雑音は -35dBFS までとみなす）
     - 雑音よりはっきり大きいときだけ「声」とみなし、声の大きさから音量の上げ幅を決める
       （目標は -20dBFS。上げ幅は 0〜+24dB。大きい声はそのまま＝小さくはしない）
     - 下げるときはすぐ（約0.05秒）、上げるときはゆっくり（約1〜2秒）
     - 声がないときは上げ幅を変えない（まわりの雑音だけが大きくなるのを防ぐ）
     - 声がない時間が0.6秒より長く続いたら、音を約1/4（-12dB）までしぼる（約0.05秒かけて）。
       しぼりすぎない・すぐにはしぼらないのは、小さい声・遠くの声の言葉の終わりや、声とわかる前の小さな音を消さないため。
       声が来たら、すぐ（約0.01秒で）もとにもどす。言葉と言葉のあいだの「サー」という雑音を
       大きくしてAIに聞かせないため（雑音を言葉とまちがえて、ありもしない文字が出るのを防ぐ）
     - 最後に、音が割れないよう、とても大きいところだけやわらかくおさえる */
  function makeAGC(rate = RATE, opt = {}) {
    const BLK = Math.max(1, Math.round(rate * 0.01));        // 10ミリ秒
    const bs = BLK / rate;                                     // 1かたまりの秒数
    const dbOf = (x) => 20 * Math.log10(Math.max(x, 1e-9));
    const lin = (db) => Math.pow(10, db / 20);
    const TARGET = opt.targetDb != null ? opt.targetDb : -20;
    const MAXG = opt.maxGainDb != null ? opt.maxGainDb : 24;
    const MIN_SPEECH = lin(-60);                               // これより小さい音は声とみなさない
    const SILENT = lin(-100);                                  // これより小さいのは「音がまったくない」（マイクが動き出す前など）。雑音の大きさには数えない
    const SEED_MAX = lin(-35);                                 // はじめの雑音は、これより大きいとはみなさない
    const WARM = Math.max(1, Math.round(0.2 / bs));            // はじめの約0.2秒で、まわりの雑音を測る
    const SUB = Math.max(1, Math.round(0.25 / bs));            // 0.25秒ごとに、いちばん静かだった大きさを残す
    const hist = [];                                           // 直前の3秒ぶん（12こ）。はじめの0.2秒を測ってから入れる
    let warmN = 0, warmMin = Infinity;
    let subMin = Infinity, subN = 0;
    const kDown = 1 - Math.exp(-bs / 0.05);                    // 下げる速さ
    const kUp = 1 - Math.exp(-bs / 0.6);                       // 上げる速さ（ほぼ2秒で落ち着く）
    const kLvUp = 1 - Math.exp(-bs / 0.05), kLvDown = 1 - Math.exp(-bs / 0.4);
    const GATE_LOW = 0.25;                                     // 声がないときにしぼる大きさ（約 -12dB。小さい声・遠くの声を消さないよう、ひかえめに）
    const HANG = Math.round(0.6 / bs);                         // 声がとぎれてから、しぼり始めるまで（0.6秒）
    const GATE_STEP = (1 - GATE_LOW) / Math.max(1, Math.round(0.05 / bs));   // 約0.05秒でしぼりきる
    let quietN = 0;                                            // 声でないかたまりが続いている数
    const LIM = 0.7;                                           // ここから上はやわらかくおさえる
    const st = { gainDb: opt.startGainDb || 0, floor: SEED_MAX, level: 0, speech: false, gate: 1, inDb: -120, outDb: -120 };
    let inPow = 0, outPow = 0;                                 // メーター用（約0.1秒の平均）
    const kMeter = 1 - Math.exp(-bs / 0.1);
    const soft = (x) => {
      const a = Math.abs(x);
      if (a <= LIM) return x;
      const y = LIM + (1 - LIM) * Math.tanh((a - LIM) / (1 - LIM));
      return x < 0 ? -y : y;
    };
    const proc = (input) => {
      const out = new Float32Array(input.length);
      for (let o = 0; o < input.length; o += BLK) {
        const end = Math.min(input.length, o + BLK);
        let s = 0, pk = 0;
        for (let i = o; i < end; i++) { s += input[i] * input[i]; pk = Math.max(pk, Math.abs(input[i])); }
        const pow = s / (end - o);
        const r = Math.sqrt(pow);
        // まわりの雑音の大きさ（直前の約3秒でいちばん静かだったとき）
        if (r >= SILENT) {
          if (warmN < WARM) {
            warmMin = Math.min(warmMin, r);
            if (++warmN >= WARM) { const seed = Math.min(warmMin, SEED_MAX); for (let k = 0; k < 12; k++) hist.push(seed); }
          }
          subMin = Math.min(subMin, r);
        }
        if (++subN >= SUB) {
          if (hist.length && subMin !== Infinity) { hist.shift(); hist.push(subMin); }
          subMin = Infinity; subN = 0;
        }
        st.floor = hist.length ? Math.min(subMin, ...hist) : Math.min(warmMin, SEED_MAX);
        st.speech = r > MIN_SPEECH && r > st.floor * 2.5;
        let g0 = st.gainDb;
        if (st.speech) {
          const p = st.level ? st.level : pow;
          st.level = p + (pow > p ? kLvUp : kLvDown) * (pow - p);
          const want = Math.max(0, Math.min(MAXG, TARGET - dbOf(Math.sqrt(st.level))));
          st.gainDb += (want - st.gainDb) * (want < st.gainDb ? kDown : kUp);
        }
        // 声でなくても、急に大きな音が来たら、割れないようにその場ですぐ下げる（とがったところが -3dBFS まで。
        // それより少し上は、最後のやわらかいおさえ（soft）にまかせる。机をたたいた音などで上げ幅が消えすぎないように）
        const over = dbOf(pk) + Math.max(g0, st.gainDb) - (-3);
        if (over > 0) { st.gainDb = Math.max(0, Math.max(g0, st.gainDb) - over); g0 = Math.min(g0, st.gainDb); }
        // 声がないときは音をしぼる（声が来たらすぐもどす）
        const gt0 = st.gate;
        quietN = st.speech ? 0 : quietN + 1;
        if (quietN === 0) st.gate = 1;
        else if (quietN > HANG) st.gate = Math.max(GATE_LOW, st.gate - GATE_STEP);
        // かたまりの中で上げ幅をなめらかに変える
        const ga = lin(g0) * gt0, gb = lin(st.gainDb) * st.gate, n = end - o;
        let so = 0;
        for (let i = o; i < end; i++) {
          const g = ga + (gb - ga) * ((i - o + 1) / n);
          const y = soft(input[i] * g);
          out[i] = y; so += y * y;
        }
        inPow += (pow - inPow) * kMeter;
        outPow += (so / n - outPow) * kMeter;
      }
      st.inDb = dbOf(Math.sqrt(inPow));
      st.outDb = dbOf(Math.sqrt(outPow));
      return out;
    };
    proc.state = st;
    return proc;
  }

  /* Float32（-1〜1）の音を 16kHz の Int16 に変える（間引きながら平均をとる）
     post：Int16 にする前に、16kHz の Float32 の音に手を加えるもの（自動音量など） */
  function makeResampler(inRate, post) {
    const ratio = inRate / RATE;
    let pos = 0;          // 次に取り出す位置（入力の何サンプル目か。前のかたまりからの続き）
    let carry = [];       // 前のかたまりの使い残し
    return (input) => {
      const buf = carry.length ? Float32Array.from([...carry, ...input]) : input;
      const out = [];
      while (pos + ratio <= buf.length) {
        const a = Math.floor(pos), b = Math.floor(pos + ratio);
        let s = 0, n = 0;
        for (let i = a; i < Math.max(b, a + 1); i++) { s += buf[i]; n++; }
        out.push(s / n);
        pos += ratio;
      }
      const used = Math.floor(pos);
      carry = Array.from(buf.subarray(used));
      pos -= used;
      const f = post ? post(Float32Array.from(out)) : out;
      const pcm = new Int16Array(f.length);
      for (let i = 0; i < f.length; i++) {
        const v = Math.max(-1, Math.min(1, f[i]));
        pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      return pcm;
    };
  }

  function toBase64(int16) {
    const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  /* 1回分のつながり */
  function openSession({ key, vocab, onInterim, onFinal, onOpen, onClose }) {
    const ws = new WebSocket(`${URL_BASE}?key=${encodeURIComponent(key)}`);
    const sess = { ws, ready: false, gotText: false, closed: false, queue: [] };
    ws.onopen = () => {
      const tr = { languageCodes: ['ja-JP'], mode: 'SMART' };
      if (vocab && vocab.length) tr.customVocabulary = vocab.slice(0, 300);
      ws.send(JSON.stringify({ setup: { model: MODEL, generationConfig: { responseModalities: ['TEXT'] }, inputAudioTranscription: tr } }));
      sess.ready = true;
      sess.queue.splice(0).forEach((m) => ws.send(m));
      onOpen && onOpen(sess);
    };
    ws.onmessage = async (ev) => {
      let j;
      try { j = JSON.parse(typeof ev.data === 'string' ? ev.data : await ev.data.text()); } catch (e) { return; }
      const sc = j.serverContent || j.server_content;
      if (!sc) return;
      const it = sc.interimInputTranscription || sc.interim_input_transcription;
      const ft = sc.inputTranscription || sc.input_transcription;
      if (it && typeof it.text === 'string') { sess.gotText = true; onInterim(it.text); }
      if (ft && typeof ft.text === 'string' && ft.text.trim()) { sess.gotText = true; onFinal(ft.text); }
    };
    ws.onclose = (ev) => { sess.closed = true; onClose && onClose(sess, ev); };
    ws.onerror = () => {};
    sess.send = (msg) => {
      if (sess.closed) return;
      if (sess.ready && ws.readyState === 1) ws.send(msg); else if (sess.queue.length < 300) sess.queue.push(msg);
    };
    sess.end = () => {
      try { if (ws.readyState === 1) ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch (e) {}
      setTimeout(() => { try { ws.close(); } catch (e) {} }, 4000);   // 最後の文字を受け取ってから閉じる
    };
    return sess;
  }

  /* 録音中ずっと動く本体
     ctx：AudioContext（ボタンを押した直後に作ったもの）、stream：マイクの音
     onLevel：音の大きさを 1秒に約10回知らせる（{ inDb：マイクの音, outDb：AIに送る音, gainDb：上げ幅 }） */
  /* vocab：AIに渡す「よく出る言葉」。空なら渡さない（渡すと、AIがその言葉をだれも言っていないのに書くことがある） */
  function start({ ctx, stream, key, vocab = [], onInterim, onFinal, onFail, onStatus, onLevel }) {
    const st = { running: true, sess: null, old: null, fails: 0, startedAt: Date.now(), anyText: false };
    const agc = makeAGC(RATE);
    st.agc = agc.state;
    const resample = makeResampler(ctx.sampleRate, agc);
    const src = ctx.createMediaStreamSource(stream);
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 80; hp.Q.value = 0.7;   // 低いゴーという雑音をカット
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const mute = ctx.createGain(); mute.gain.value = 0;   // 音は鳴らさない
    src.connect(hp); hp.connect(proc); proc.connect(mute); mute.connect(ctx.destination);

    let pending = [];
    let pendingLen = 0;
    let lastLevel = 0;
    proc.onaudioprocess = (e) => {
      if (!st.running) return;
      const pcm = resample(e.inputBuffer.getChannelData(0));
      if (onLevel && Date.now() - lastLevel >= 80) {
        lastLevel = Date.now();
        try { onLevel({ inDb: agc.state.inDb, outDb: agc.state.outDb, gainDb: agc.state.gainDb }); } catch (err) {}
      }
      pending.push(pcm); pendingLen += pcm.length;
      if (pendingLen >= 1600) {   // 約0.1秒ずつ送る
        const all = new Int16Array(pendingLen);
        let o = 0; pending.forEach((p) => { all.set(p, o); o += p.length; });
        pending = []; pendingLen = 0;
        const msg = JSON.stringify({ realtimeInput: { audio: { data: toBase64(all), mimeType: `audio/pcm;rate=${RATE}` } } });
        if (st.sess) st.sess.send(msg);
      }
    };

    const connect = () => {
      if (!st.running) return;
      const sess = openSession({
        key, vocab,
        onInterim: (t) => { st.anyText = true; onInterim(t); },
        onFinal: (t) => { st.anyText = true; st.fails = 0; onFinal(t); },
        onOpen: () => onStatus && onStatus('ok'),
        onClose: (s, ev) => {
          if (!st.running || s !== st.sess) return;   // 止めた・つなぎ直した古いもの
          // 一度も文字が来ないまま、すぐに切られた → このキーやモデルでは使えない
          if (!st.anyText && (ev.code === 1007 || ev.code === 1008 || (ev.reason && /key|model|permission|not found|invalid/i.test(ev.reason)))) {
            st.running = false; cleanup();
            onFail(ev.reason || ('code ' + ev.code));
            return;
          }
          st.fails++;
          if (!st.anyText && st.fails >= 3) { st.running = false; cleanup(); onFail(ev.reason || '接続できませんでした'); return; }
          onStatus && onStatus('reconnecting');
          setTimeout(connect, Math.min(1000 * st.fails, 5000));   // 電波などで切れた → つなぎ直す
        },
      });
      st.sess = sess;
      st.sessAt = Date.now();
    };
    connect();

    // 10分の上限の前に、新しいつながりへ切りかえる
    st.rotTimer = setInterval(() => {
      if (!st.running || !st.sess || Date.now() - st.sessAt < ROTATE_MS) return;
      const old = st.sess;
      connect();
      old.end();
    }, 5000);

    function cleanup() {
      clearInterval(st.rotTimer);
      try { proc.onaudioprocess = null; src.disconnect(); hp.disconnect(); proc.disconnect(); mute.disconnect(); } catch (e) {}
    }
    st.stop = () => {
      if (!st.running) return;
      st.running = false;
      cleanup();
      if (st.sess) st.sess.end();
    };
    return st;
  }

  /* AIが「よく出る言葉」をそのまま書いてしまったところ（だれも言っていないのに、言葉の一覧が出る）を取りのぞく
     実際に出た例：「了解です。日本共産党、民青、しんぶん赤旗、…やかプロ。」「了解です。\n\n・日本共産党\n・民青…」
     「'日本共産党', '民青', …'やかプロ'。」
     - よく出る言葉が3つ以上、句読点・空白・改行・かっこ・箇条書きの記号だけをはさんで続いているところを消す
       （まわりのかっこ・記号と、終わりの「。」も一緒に）
     - そのすぐ前の「了解です。」「承知しました。」「はい、」などの返事も一緒に消す（一覧のすぐ前にあるときだけ）
     - ふつうの話の中の1つ・2つ（「日本共産党と民青の会議です」）は消さない
     partial：途中の文字のとき true。文字の終わりが「了解です。＋言葉の一覧の書きかけ」なら、そこも出さない
     （3つそろう前に、ちらっと出るのを防ぐ） */
  const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');
  const ECHO_ACK = '(?:了解(?:です|しました|いたしました)?|承知(?:しました|いたしました|です)|かしこまりました|わかりました|分かりました|はい)[\\s、,，。.．!！]*';
  const ECHO_OPEN = '(?:[\\s\'’‘"“”「『（(\\[【・･*•●◦▪\\-–—―]|\\d{1,2}[.)．）])*';                         // 一覧の前につく記号
  const ECHO_MID = '(?:[\\s、,，。.．・･\'’‘"“”「」『』（）()\\[\\]【】*•●◦▪\\-–—―:：;；/／]|\\d{1,2}[.)．）])*';   // 言葉と言葉のあいだ
  const ECHO_CLOSE = '[\\s、,，。.．・･\'’"”」』）)\\]】*•●◦▪\\-–—―:：;；…‥]*';           // 一覧の後ろにつく記号
  let echoCache = null;
  function echoRegex(vocabList) {
    const terms = [...new Set((vocabList || []).map((t) => String(t || '').trim()).filter(Boolean))]
      .sort((a, b) => b.length - a.length);
    const sig = terms.join('\n');
    if (echoCache && echoCache.sig === sig) return echoCache;
    if (!terms.length) return (echoCache = { sig, run: null, tail: null });
    const T = '(?:' + terms.map(reEsc).join('|') + ')';
    // 言葉の書きかけ（min文字以上）
    const prefixes = (min) => {
      const pre = new Set();
      terms.forEach((t) => { for (let i = min; i < t.length; i++) pre.add(t.slice(0, i)); });
      return pre.size ? '(?:' + [...pre].sort((a, b) => b.length - a.length).map(reEsc).join('|') + ')' : '(?!)';
    };
    const P1 = prefixes(1), P2 = prefixes(2);
    const run = new RegExp(`${ECHO_OPEN}(?:${ECHO_ACK}){0,2}${ECHO_OPEN}${T}(?:${ECHO_MID}${T}){2,}${ECHO_CLOSE}`, 'g');
    const tail = new RegExp(`${ECHO_OPEN}(?:${ECHO_ACK}){1,2}${ECHO_OPEN}(?:(?:${T}${ECHO_MID})+${P1}?|${P2})${ECHO_CLOSE}$`);
    return (echoCache = { sig, run, tail });
  }
  function stripVocabEcho(text, vocabList, partial) {
    text = String(text == null ? '' : text);
    const re = echoRegex(vocabList);
    if (!re.run || !text) return text;
    const cut = (m, off, all) => {
      const before = all.slice(0, off), after = all.slice(off + m.length);
      if (!before.trim() || !after.trim()) return '';
      return /\n/.test(m) ? '\n' : ' ';
    };
    re.run.lastIndex = 0;
    let out = text.replace(re.run, cut);
    if (partial) out = out.replace(re.tail, '');
    if (out === text) return text;
    out = out.trim();
    return /[^\s、,，。.．・･'’‘"“”「」『』（）()\[\]【】*•●◦▪\-–—―:：;；…‥!！?？]/.test(out) ? out : '';   // 記号しか残らないなら、何も出さない
  }

  return { start, makeResampler, makeAGC, stripVocabEcho, MODEL };
})();
