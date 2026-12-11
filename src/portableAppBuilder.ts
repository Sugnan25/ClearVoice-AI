import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

interface ZipEntry {
  name: string;
  content: Buffer;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries: ZipEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const crc = crc32(entry.content);
    const compressed = zlib.deflateRawSync(entry.content, { level: 6 });

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.content.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function buildStandalonePortableHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="theme-color" content="#0f172a" />
  <title>ClearVoice AI — Portable Offline App</title>
  <link rel="icon" type="image/svg+xml" href="./icon.svg" />
  <link rel="manifest" href="./manifest.webmanifest" />
  <style>
    :root {
      --bg: #0b1120;
      --surface: #111827;
      --surface-2: #1e293b;
      --border: #273549;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --accent-2: #6366f1;
      --ok: #22c55e;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      padding: env(safe-area-inset-top, 16px) 16px calc(env(safe-area-inset-bottom, 16px) + 24px);
      line-height: 1.5;
    }
    .wrap { max-width: 720px; margin: 0 auto; }
    header {
      display: flex; align-items: center; justify-content: space-between;
      gap: 12px; padding: 14px 0 20px; border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 1.15rem; }
    .badge {
      font-size: 0.75rem; padding: 4px 10px; border-radius: 999px;
      background: rgba(56, 189, 248, 0.14); color: var(--accent); border: 1px solid rgba(56, 189, 248, 0.35);
    }
    .card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 16px; padding: 20px; margin-top: 18px;
    }
    h1 { font-size: 1.35rem; margin: 0 0 8px; }
    p.sub { color: var(--muted); font-size: 0.94rem; margin: 0 0 16px; }
    .drop {
      border: 2px dashed var(--border); border-radius: 14px;
      padding: 28px 16px; text-align: center; cursor: pointer;
      background: rgba(30, 41, 59, 0.45); transition: border-color .2s;
    }
    .drop:hover, .drop.active { border-color: var(--accent); }
    .drop input { display: none; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 8px;
      min-height: 46px; padding: 0 20px; border-radius: 12px; border: 0;
      font-weight: 600; font-size: 0.96rem; cursor: pointer; text-decoration: none;
      background: linear-gradient(135deg, var(--accent), var(--accent-2)); color: #0f172a;
      width: 100%; margin-top: 14px;
    }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-sec {
      background: var(--surface-2); color: var(--text); border: 1px solid var(--border);
    }
    label.field { display: block; margin-top: 16px; font-weight: 600; font-size: 0.9rem; }
    input[type="range"] { width: 100%; margin-top: 10px; accent-color: var(--accent); height: 28px; }
    .preset-meta { font-size: 0.85rem; color: var(--muted); margin-top: 4px; }
    .progress-bar {
      width: 100%; height: 10px; background: var(--surface-2); border-radius: 999px;
      overflow: hidden; margin-top: 12px;
    }
    .progress-fill { height: 100%; width: 0%; background: var(--accent); transition: width 0.15s; }
    .players { display: grid; grid-template-columns: 1fr; gap: 12px; margin-top: 14px; }
    @media (min-width: 640px) { .players { grid-template-columns: 1fr 1fr; } }
    .player-box { background: var(--surface-2); border-radius: 12px; padding: 12px; }
    .player-box h3 { margin: 0 0 8px; font-size: 0.85rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    audio { width: 100%; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="brand">
        <img src="./icon.svg" alt="" width="28" height="28" />
        <span>ClearVoice AI</span>
      </div>
      <span class="badge">100% Offline Mobile App</span>
    </header>

    <div class="card">
      <h1>Enhance Voice Offline — No Server Needed</h1>
      <p class="sub">Runs zero-phase rumble &amp; hum removal, adaptive noise tracking, and MMSE-LSA enhancement directly on your device.</p>

      <label class="drop" id="dropzone">
        <input type="file" id="fileInput" accept="audio/*,video/*" />
        <div id="fileLabel"><strong>Tap to pick an audio or video file</strong><br /><span style="color:var(--muted);font-size:0.85rem;">MP3, WAV, M4A, MP4, WebM, MOV</span></div>
      </label>

      <label class="field" for="aggSlider">Noise Suppression Strength: <span id="aggValue">Balanced (88%)</span></label>
      <input type="range" id="aggSlider" min="0.60" max="0.96" step="0.04" value="0.88" />
      <div class="preset-meta" id="presetDesc">Removes hum, rumble, hiss and fan noise while keeping the speaker natural.</div>

      <button class="btn" id="processBtn" disabled>Enhance Audio Now</button>

      <div id="statusWrap" class="hidden">
        <div style="display:flex;justify-content:space-between;margin-top:14px;font-size:0.88rem;">
          <span id="statusText">Decoding audio…</span>
          <span id="pctText">0%</span>
        </div>
        <div class="progress-bar"><div class="progress-fill" id="progressFill"></div></div>
      </div>
    </div>

    <div class="card hidden" id="resultCard">
      <h2 style="margin:0 0 6px;font-size:1.15rem;">Enhanced Result Ready</h2>
      <p class="sub" id="resultMeta" style="margin-bottom:8px;"></p>
      <div class="players">
        <div class="player-box">
          <h3>Original</h3>
          <audio id="origPlayer" controls></audio>
        </div>
        <div class="player-box">
          <h3>Enhanced (ClearVoice)</h3>
          <audio id="cleanPlayer" controls></audio>
        </div>
      </div>
      <a class="btn" id="downloadBtn" download="clearvoice_enhanced.wav">Download Enhanced WAV</a>
    </div>
  </div>

  <script>
    const FFT_SIZE = 512, HOP_SIZE = 256, NUM_BINS = 257;
    const SQRT_HANN = new Float64Array(FFT_SIZE);
    for (let i = 0; i < FFT_SIZE; i++) SQRT_HANN[i] = Math.sqrt(0.5 * (1 - Math.cos((2 * Math.PI * i) / FFT_SIZE)));

    function fft(re, im) {
      const n = re.length;
      let j = 0;
      for (let i = 0; i < n; i++) {
        if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
        let m = n >> 1;
        while (m >= 1 && j >= m) { j -= m; m >>= 1; }
        j += m;
      }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = (-2 * Math.PI) / size;
        const wSR = Math.cos(step), wSI = Math.sin(step);
        for (let start = 0; start < n; start += size) {
          let wR = 1, wI = 0;
          for (let k = 0; k < half; k++) {
            const a = start + k, b = a + half;
            const tR = wR * re[b] - wI * im[b], tI = wR * im[b] + wI * re[b];
            re[b] = re[a] - tR; im[b] = im[a] - tI; re[a] += tR; im[a] += tI;
            const nWR = wR * wSR - wI * wSI; wI = wR * wSI + wI * wSR; wR = nWR;
          }
        }
      }
    }
    function ifft(re, im) {
      for (let i = 0; i < im.length; i++) im[i] = -im[i];
      fft(re, im);
      for (let i = 0; i < re.length; i++) { re[i] /= re.length; im[i] = -im[i] / im.length; }
    }
    function expIntE1(v) {
      if (v <= 1e-9) return 20.1;
      if (v < 1) return -Math.log(v) - 0.57721566 + 0.99999193*v - 0.24991055*v*v + 0.05519968*v*v*v;
      return (Math.exp(-v)/v) * ((v*v + 2.334733*v + 0.250621)/(v*v + 3.330657*v + 1.681534));
    }
    function hpZeroPhase(x, fs, fc) {
      const apply = (arr, q) => {
        const w0 = 2*Math.PI*fc/fs, cw = Math.cos(w0), a = Math.sin(w0)/(2*q), a0 = 1+a;
        const b0=(1+cw)/2/a0, b1=-(1+cw)/a0, b2=(1+cw)/2/a0, a1=(-2*cw)/a0, a2=(1-a)/a0;
        const fwd = new Float64Array(arr.length); let z1=0,z2=0;
        for (let i=0;i<arr.length;i++){const y=b0*arr[i]+z1; z1=b1*arr[i]-a1*y+z2; z2=b2*arr[i]-a2*y; fwd[i]=y;}
        fwd.reverse(); z1=0; z2=0;
        const bwd = new Float64Array(arr.length);
        for (let i=0;i<fwd.length;i++){const y=b0*fwd[i]+z1; z1=b1*fwd[i]-a1*y+z2; z2=b2*fwd[i]-a2*y; bwd[i]=y;}
        bwd.reverse(); return bwd;
      };
      return apply(apply(x, 0.5412), 1.3066);
    }
    function encodeWav(samples, sr) {
      const buf = new ArrayBuffer(44 + samples.length * 2);
      const v = new DataView(buf);
      const wr = (o, s) => { for (let i=0;i<s.length;i++) v.setUint8(o+i, s.charCodeAt(i)); };
      wr(0,'RIFF'); v.setUint32(4, 36 + samples.length*2, true); wr(8,'WAVE'); wr(12,'fmt ');
      v.setUint32(16,16,true); v.setUint16(20,1,true); v.setUint16(22,1,true);
      v.setUint32(24,sr,true); v.setUint32(28,sr*2,true); v.setUint16(32,2,true); v.setUint16(34,16,true);
      wr(36,'data'); v.setUint32(40,samples.length*2,true);
      for (let i=0;i<samples.length;i++){
        const c = Math.max(-1, Math.min(1, samples[i]));
        v.setInt16(44 + i*2, c < 0 ? c*32768 : c*32767, true);
      }
      return new Blob([buf], { type: 'audio/wav' });
    }

    const fileInput = document.getElementById('fileInput');
    const aggSlider = document.getElementById('aggSlider');
    const processBtn = document.getElementById('processBtn');
    let selectedFile = null;

    const describe = (val) => {
      if (val >= 0.92) return ['Maximum Isolation (96%)', 'Near-silent background for very noisy rooms.'];
      if (val >= 0.82) return ['Balanced (88%)', 'Removes hum, rumble, hiss and fan noise while keeping voice natural.'];
      if (val >= 0.70) return ['Gentle (76%)', 'Hiss only; preserves natural room ambience.'];
      return ['Off / Transparent (60%)', 'Light mastering pass with rumble filter.'];
    };
    aggSlider.addEventListener('input', () => {
      const [label, desc] = describe(Number(aggSlider.value));
      document.getElementById('aggValue').textContent = label;
      document.getElementById('presetDesc').textContent = desc;
    });
    fileInput.addEventListener('change', () => {
      selectedFile = fileInput.files[0] || null;
      if (selectedFile) {
        document.getElementById('fileLabel').innerHTML = '<strong>' + selectedFile.name + '</strong>';
        processBtn.disabled = false;
      }
    });

    processBtn.addEventListener('click', async () => {
      if (!selectedFile) return;
      processBtn.disabled = true;
      document.getElementById('statusWrap').classList.remove('hidden');
      document.getElementById('resultCard').classList.add('hidden');
      const setP = (p, t) => {
        document.getElementById('progressFill').style.width = p + '%';
        document.getElementById('pctText').textContent = p + '%';
        document.getElementById('statusText').textContent = t;
      };
      try {
        setP(10, 'Decoding audio…');
        const arrBuf = await selectedFile.arrayBuffer();
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const decoded = await ctx.decodeAudioData(arrBuf);
        const off = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000);
        const src = off.createBufferSource();
        src.buffer = decoded;
        src.connect(off.destination);
        src.start();
        const rendered = await off.startRendering();
        const raw = rendered.getChannelData(0);
        const x = hpZeroPhase(Float64Array.from(raw), 16000, 75);

        setP(25, 'Profiling noise floor…');
        const totalFrames = Math.max(1, Math.floor((x.length - FFT_SIZE) / HOP_SIZE) + 1);
        const re = new Float64Array(FFT_SIZE), im = new Float64Array(FFT_SIZE);
        const energies = [];
        for (let f = 0; f < totalFrames; f += Math.max(1, Math.floor(totalFrames / 250))) {
          let e = 0; const st = f * HOP_SIZE;
          for (let i = 0; i < FFT_SIZE; i++) e += x[st+i]*x[st+i];
          if (e > 1e-11) energies.push({ f, e });
        }
        energies.sort((a,b) => a.e - b.e);
        const noisePsd = new Float64Array(NUM_BINS).fill(1e-10);
        const take = Math.max(1, Math.ceil(energies.length * 0.12));
        for (let t = 0; t < take; t++) {
          im.fill(0); const st = energies[t].f * HOP_SIZE;
          for (let i=0;i<FFT_SIZE;i++) re[i] = x[st+i]*SQRT_HANN[i];
          fft(re, im);
          for (let k=0;k<NUM_BINS;k++) noisePsd[k] += re[k]*re[k] + im[k]*im[k];
        }
        for (let k=0;k<NUM_BINS;k++) noisePsd[k] = Math.max(1e-11, noisePsd[k]/take);

        const agg = Number(aggSlider.value);
        const norm = (agg - 0.6) / 0.36;
        const overSub = 1.05 + Math.max(0, norm) * 2.35;
        const gMin = Math.max(0.02, 0.32 * Math.pow(0.08, Math.max(0, norm)));
        const out = new Float64Array(x.length);
        const prevP = new Float64Array(noisePsd);
        const smoothed = new Float64Array(noisePsd);
        const specBuf = new Float64Array(NUM_BINS);
        const runMin = new Float64Array(noisePsd);
        const pubN = new Float64Array(noisePsd);

        for (let f = 0; f < totalFrames; f++) {
          if (f % 150 === 0) {
            setP(25 + Math.round((f / totalFrames) * 68), 'Suppressing background noise…');
            await new Promise(r => setTimeout(r, 0));
          }
          const st = f * HOP_SIZE; im.fill(0);
          for (let i=0;i<FFT_SIZE;i++) re[i] = x[st+i]*SQRT_HANN[i];
          fft(re, im);
          for (let k=0;k<NUM_BINS;k++) {
            const p = re[k]*re[k] + im[k]*im[k];
            smoothed[k] = 0.85*smoothed[k] + 0.15*p;
          }
          for (let k=0;k<NUM_BINS;k++) {
            let s=0, c=0;
            for (let m=Math.max(0,k-4); m<=Math.min(NUM_BINS-1,k+4); m++) { s+=smoothed[m]; c++; }
            specBuf[k] = s/c;
            runMin[k] = specBuf[k] < runMin[k] ? 0.4*runMin[k] + 0.6*specBuf[k] : Math.min(specBuf[k], runMin[k]*1.015);
            pubN[k] = 0.96*pubN[k] + 0.04*runMin[k]*1.41;
            const p = re[k]*re[k] + im[k]*im[k];
            const nP = Math.max(1e-12, pubN[k]*overSub);
            const gamma = Math.min(80, p/nP);
            const xi = Math.max(0.005, 0.96*(prevP[k]/nP) + 0.04*Math.max(0, gamma-1));
            const v = Math.min(40, (xi/(1+xi))*gamma);
            let g = Math.max(gMin, Math.min(1, (xi/(1+xi))*Math.exp(0.5*expIntE1(v))));
            if (!Number.isFinite(g)) g = gMin;
            re[k]*=g; im[k]*=g; prevP[k]=re[k]*re[k]+im[k]*im[k];
            if (k>0 && k<NUM_BINS-1) { re[FFT_SIZE-k]=re[k]; im[FFT_SIZE-k]=-im[k]; }
          }
          ifft(re, im);
          for (let i=0;i<FFT_SIZE;i++) out[st+i] += re[i]*SQRT_HANN[i];
        }

        setP(95, 'Mastering output WAV…');
        const origBlob = encodeWav(x, 16000);
        const cleanBlob = encodeWav(out, 16000);
        document.getElementById('origPlayer').src = URL.createObjectURL(origBlob);
        const cleanUrl = URL.createObjectURL(cleanBlob);
        document.getElementById('cleanPlayer').src = cleanUrl;
        const dl = document.getElementById('downloadBtn');
        dl.href = cleanUrl;
        dl.download = selectedFile.name.replace(/\\.[^.]+$/, '') + '_clearvoice.wav';
        document.getElementById('resultMeta').textContent = '16 kHz Mono WAV • ' + decoded.duration.toFixed(1) + 's • Processed offline on your device';
        setP(100, 'Done!');
        document.getElementById('resultCard').classList.remove('hidden');
        ctx.close();
      } catch (err) {
        document.getElementById('statusText').textContent = 'Could not decode file: ' + (err.message || err);
      } finally {
        processBtn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

export function buildPortableAppZip(): Buffer {
  const iconSvgPath = path.join(process.cwd(), 'public', 'icon.svg');
  const iconSvg = fs.existsSync(iconSvgPath)
    ? fs.readFileSync(iconSvgPath)
    : Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0f172a"/></svg>');

  const manifest = JSON.stringify(
    {
      name: 'ClearVoice AI (Portable)',
      short_name: 'ClearVoice',
      start_url: './index.html',
      display: 'standalone',
      theme_color: '#0f172a',
      background_color: '#0f172a',
      icons: [{ src: './icon.svg', sizes: 'any', type: 'image/svg+xml' }],
    },
    null,
    2
  );

  const readmeTxt = `ClearVoice AI — Portable Offline Mobile & Desktop App
======================================================

No server, no deployment, and no internet connection required!

How to use on Mobile or Desktop:
1. Extract (unzip) this "ClearVoice-AI-App" folder anywhere on your phone or computer.
2. Open "index.html" in Chrome, Safari, Edge, or Firefox (or any HTML viewer app).
3. Select any audio or video recording to remove background noise, hum, and room rumble directly on your device, then download the enhanced WAV audio.
`;

  return buildZip([
    { name: 'ClearVoice-AI-App/index.html', content: Buffer.from(buildStandalonePortableHtml(), 'utf-8') },
    { name: 'ClearVoice-AI-App/manifest.webmanifest', content: Buffer.from(manifest, 'utf-8') },
    { name: 'ClearVoice-AI-App/icon.svg', content: iconSvg },
    { name: 'ClearVoice-AI-App/HOW-TO-RUN.txt', content: Buffer.from(readmeTxt, 'utf-8') },
  ]);
}
