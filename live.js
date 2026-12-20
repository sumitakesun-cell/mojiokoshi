'use strict';
/* =========================================================
   AIでリアルタイム文字起こし（Gemini Live API・gemini-3.5-transcribe-live）
   マイクの音を 16kHz・16bit の音に変えて、WebSocket で少しずつ送り、
   返ってくる文字（途中の文字・確定した文字）を画面に出す。
   iPhoneの音声認識（Siri）は使わないので、録音と同時でも止まらない。
   1回のつながりは10分までなので、9分ごとに自動でつなぎ直す。
   ========================================================= */
const Live = (() => {
  const URL_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
  const MODEL = 'models/gemini-3.5-transcribe-live';
  const RATE = 16000;
  const ROTATE_MS = window.__LIVE_ROTATE_MS || 9 * 60 * 1000;

  /* Float32（-1〜1）の音を 16kHz の Int16 に変える（間引きながら平均をとる） */
  function makeResampler(inRate) {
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
      const pcm = new Int16Array(out.length);
      for (let i = 0; i < out.length; i++) {
        const v = Math.max(-1, Math.min(1, out[i]));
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
      if (vocab.length) tr.customVocabulary = vocab.slice(0, 300);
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
     ctx：AudioContext（ボタンを押した直後に作ったもの）、stream：マイクの音 */
  function start({ ctx, stream, key, vocab, onInterim, onFinal, onFail, onStatus }) {
    const st = { running: true, sess: null, old: null, fails: 0, startedAt: Date.now(), anyText: false };
    const resample = makeResampler(ctx.sampleRate);
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const mute = ctx.createGain(); mute.gain.value = 0;   // 音は鳴らさない
    src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);

    let pending = [];
    let pendingLen = 0;
    proc.onaudioprocess = (e) => {
      if (!st.running) return;
      const pcm = resample(e.inputBuffer.getChannelData(0));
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
      try { proc.onaudioprocess = null; src.disconnect(); proc.disconnect(); mute.disconnect(); } catch (e) {}
    }
    st.stop = () => {
      if (!st.running) return;
      st.running = false;
      cleanup();
      if (st.sess) st.sess.end();
    };
    return st;
  }

  return { start, makeResampler, MODEL };
})();
