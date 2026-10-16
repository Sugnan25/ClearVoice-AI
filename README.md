# ClearVoice AI: Speech Enhancement & Disturbance Removal

ClearVoice AI is a video speech enhancement application. It suppresses background noise, electrical hum, fan/AC disturbance and room rumble from a video's audio track while **strictly preserving the speaker's real recorded voice** - no voice cloning, no text-to-speech, no synthetic regeneration.

Everything is plain **NumPy/SciPy signal processing**. There is no model to download, no GPU, and no network access required.

---

## 🚀 Key Highlights

- **Single-click video upload.** Nothing to configure, no reference sample needed.
- **Videos up to 2 GB.** The limit is enforced on the server, streamed to disk rather than buffered in RAM, and shown in the browser before you upload.
- **Pure offline DSP.** No PyTorch, no pretrained weights, nothing fetched at runtime.
- **Adaptive noise tracking.** The engine estimates the *changing* background level per frequency band, so a fan that starts mid-recording is tracked rather than assumed constant.
- **MMSE-LSA spectral gain** (Ephraim-Malah, decision-directed) for smooth gain that avoids the "musical noise" and warble that naive spectral subtraction produces.
- **Phase-preserving reconstruction.** The output uses the original recording's phase, so the voice keeps its natural character.
- **Rumble & hum removal.** 4th-order Butterworth high-pass at 75 Hz plus notch filters for 50/60 Hz mains hum and harmonics.
- **Streaming overlap-add.** Audio is processed in ~2 s blocks, so a long video does not have to fit in memory.
- **Lossless remuxing.** The new audio is muxed back with FFmpeg `-c:v copy`, so video quality is untouched.
- **My Videos library.** Every finished video is listed with its measured results; delete one or clear them all.
- **Fully commented source.** Every stage explains *why* it exists, not just what it computes.

---

## 📂 Project Structure

```
ClearVoice-AI/
│
├── clearvoice_project/         # Django project settings & root routing
│   ├── settings.py             # 2 GB upload cap, media/static paths, messages
│   ├── urls.py
│   ├── asgi.py
│   └── wsgi.py
│
├── core/                       # Web app + processing pipeline
│   ├── models.py               # ProcessingTask (UUID, status, progress, metrics)
│   ├── views.py                # Upload, processing, result, library, delete actions
│   ├── urls.py                 # Routes, including the live JSON status API
│   ├── tests.py                # Tests for the library and delete behaviour
│   │
│   ├── pipeline/
│   │   ├── denoise_engine.py   # ← the denoiser. All the signal processing.
│   │   ├── speaker_extractor.py# Backwards-compatible facade over the engine
│   │   ├── ffmpeg_utils.py     # 16 kHz PCM extraction, stream-copy remux
│   │   └── task_executor.py    # Background worker that drives the stages
│   │
│   ├── templates/core/
│   │   ├── base.html           # Layout shell, nav, shared delete-confirm script
│   │   ├── upload.html         # Dropzone + aggressiveness slider + recent list
│   │   ├── processing.html     # Live progress dashboard
│   │   ├── result.html         # Before/after comparison + downloads + delete
│   │   └── library.html        # "My Videos": the full list of finished videos
│   │
│   └── static/core/css/style.css
│
├── media/                      # Uploads and processed outputs
├── manage.py
└── README.md
```

---

## 🧠 How the Denoiser Works

Audio is touched in exactly two files:

- `core/pipeline/neural_denoiser.py` - the pretrained model that removes background
- `core/pipeline/denoise_engine.py` - the classical DSP chain that cleans up around it

### Stage 1 - the neural network (does the heavy lifting)

`models/gtcrn_simple.onnx` runs **GTCRN**, a Grouped Temporal Convolutional
Recurrent Network (ICASSP 2024). It is 0.5 MB, runs on CPU at roughly 7x real
time, and it is what actually removes the background.

The reason a trained network is necessary is not a matter of taste. The
classical approach estimates a noise floor and suppresses whatever sits near
it, which is inherently conservative: at low signal-to-noise ratios speech and
noise share the same frequencies, and no amount of statistics can separate them
with certainty. A network has effectively seen every kind of noise and every
kind of room during training, so it can make the call a threshold cannot.

It is run through `sherpa-onnx-core`. The weights live in this repository, not
in a download step, so the app works with no network access. If the runtime or
the model file is absent the pipeline logs a warning and falls back to the DSP
engine on its own - it never fails the job.

### Stage 2 - the DSP chain (cleans up around it)

| # | Stage | What it does |
|---|-------|--------------|
| 1 | `remove_rumble_and_hum` | Zero-phase high-pass + adaptive notch filters for DC, rumble and mains hum |
| 2 | `NeuralDenoiser.enhance` | GTCRN removes the background |
| 3 | `_estimate_initial_noise_psd` | Seeds the noise tracker from the quietest moment in the file |
| 4 | `AdaptiveNoiseTracker` | Continuously updates the noise floor per frequency band |
| 5 | `_compute_gain` | Over-subtraction, MMSE-LSA gain, speech postfilter |
| 6 | `enhance_spectrally` | Applies the gain block by block and overlap-adds the result |
| 7 | `apply_voice_expander` | Opens up the gaps between syllables |
| 8 | `apply_tone_shaping` | Gentle presence EQ |
| 9 | `apply_compressor` / `apply_loudness_normalisation` / `apply_limiter` | Consistent, safe output level |
| 10 | `measure_quality` | Reports what was actually achieved |

The neural stage runs **first** so the spectral stage is only asked to polish a
signal whose background is already largely gone, instead of trying to out-guess
the model.

### Two details that took real debugging

**Every filter is zero-phase.** The rumble and hum filters use `sosfiltfilt`
and `filtfilt` rather than their causal counterparts. This file is processed
offline, so there is no reason to add phase shift, and doing so smears
transients *and* silently invalidates any time-domain comparison against the
original - which is exactly what made this stage look catastrophically
destructive (voice correlation collapsing from 0.87 to 0.39) when it was only
shifting the signal in time.

**Loudness normalisation is capped at +9 dB.** Normalisation multiplies the
whole signal, noise included, so every dB of boost is a dB of noise added back
after the denoiser just removed it. Measured, an uncapped stage was handing
back about 2 dB of the suppression the network had achieved.

### The two things that make the classical suppression work

Worth keeping, because both are easy to get wrong and both were bugs here.

**1. Over-subtraction.** In the a-priori SNR estimate there is a term
`max(gamma - 1, 0)`. Put the estimated noise floor even **1 dB under** the true
noise and `gamma` comes out above 1, that term never reaches zero, the SNR
estimate stops shrinking, and the gain is pinned - **no amount of tuning gets
past roughly 16 dB.** Measured on steady hiss, the untuned engine managed
10.4 dB; with over-subtraction, 23.6 dB.

**2. A speech-band postfilter.** Over-subtraction charges its price everywhere,
which thins the voice. But voice is not spread evenly: it lives below ~4 kHz
and is weak above it, while hiss is broadband. So the engine measures, per
band, how much speech a block actually carries, and hands back proportionally
more of the margin where it does. Pure-hiss bands stay fully suppressed; vowel
bands get their level back. The blend is geometric, so it can never push the
gain above 1.

The two are tied together on purpose. When they were independent, the margin hit
its ceiling while the postfilter kept climbing, and the *most* aggressive
setting ended up quieter than "Balanced".

### The noise tracker, in plain English

The hard part is not removing hiss - it is knowing *what counts as hiss*. The
tracker uses **windowed minimum statistics**:

1. Smooth the power spectrum in time, so one lucky dip cannot drag the
   estimate down for the rest of the file.
2. Smooth across ~9 frequency bins, because a loud formant would otherwise pin
   the estimate up across the whole region.
3. Track a minimum that snaps **down** instantly but creeps **up** slowly. This is
   what lets it follow a fan that switches on halfway through.
4. Only trust that minimum for one `window_seconds` window, then fold it into
   the published estimate. The minimum of a noisy spectrum always sits *below*
   the true mean, and by how much depends on how many samples you looked at -
   so watching one running minimum forever would make the estimator drift down
   without limit and start treating pure hiss as speech.
5. `bias_db` corrects the remaining, known margin.

### Measured results

Synthetic speech with known clean reference (room tone + traffic swell + mains
harmonics), full pipeline, reported as the improvement in the
**background-to-speech ratio** - so a loud result cannot be bought by simply
turning everything down.

| Input SNR | DSP only | With GTCRN |
|---|---|---|
| 0 dB | −4.08 dB | **−9.94 dB** |
| 5 dB | −0.67 dB | **−5.89 dB** |
| 10 dB | −0.60 dB | **−1.18 dB** |

On your own 232 s recording, the neural stage alone measures **−11.4 dB** of
background removal.

Model selection was a measured comparison, not a guess. Three candidates were
benchmarked on the same material:

| Backend | pause noise at 0 dB SNR | size |
|---|---|---|
| DSP engine | −3.8 dB | - |
| GTCRN | **−15.5 dB** | 0.5 MB |
| DPDFNet2-HR (DeepFilterNet-based) | −9.6 dB | 10 MB |

DPDFNet2 was rejected: 6x larger, less effective here, and its wrapper returned
48 kHz audio without resampling back down. (That mislabelling is worth knowing
about - it made the model look catastrophic, correlation 0.03, until the rate
was corrected.)

### Honest trade-off

The neural stage is doing the aggressive work, and it costs roughly **17%**
reported speech distortion at "Balanced" versus 7% for the DSP engine alone.
That is the real price of removing this much background, and it is a processed
sound rather than a transparent one - the same bargain KineMaster makes.

The DSP engine is still worth having underneath: it removes rumble and mains
hum before the model sees the audio, and its postfilter hands level back to
vowel bands the network thins out. Running DSP-only remains available via
`SpeechEnhancementEngine(sample_rate, neural=False)`.

Your specific recording is a *clean* one - 16-25 dB SNR in every band, 80% of
frames continuously active - so its absolute numbers understate what you will
see in a genuinely noisy room.

### Presets

`DENOISE_PRESETS` in the engine controls the slider. The network has no
strength setting of its own, so the slider is honoured by mixing its output
back towards the original: partial blending keeps low settings natural, and by
"Balanced" the network is trusted outright.

| Aggressiveness | Name | Behaviour |
|---|---|---|
| 0.96 | Maximum Isolation | Near-silent background. Very noisy rooms. |
| 0.88 | Balanced (Recommended) | Removes hum, rumble, hiss and fan noise; keeps the room natural. |
| 0.76 | Gentle | Hiss only; leaves room ambience intact. |
| 0.60 | Off (Transparent) | Barely touches noise; mostly a mastering pass. |

---

## 🗑️ My Recordings / Deleting Results

Open **My Recordings** in the top navigation (or `/library/`).

- Each finished job appears as a card with a thumbnail, its date, the preset
  used, and the measured noise reduction and distortion. An audio-only job shows
  a player instead of a picture, since there is no picture to show.
- **Delete** on a card removes that job. **Delete** on the result page does the
  same thing.
- **Delete all** clears every finished job at once.

Deleting also removes the files from `media/` - not just the database row. Two
safety nets prevent deleting anything outside `MEDIA_ROOT`: Django's own
`safe_join`, plus an explicit path check in `core/views.py`. Deletions are
POST-only with CSRF protection, and ask for confirmation first.

---

## 📤 Uploading: 2 GB per file

The upload page accepts **video or audio files up to 2 GB** (2,147,483,648 bytes)
each.

- Video: MP4, MOV, MKV, WebM, AVI, WMV, MPEG, 3GP, OGV
- Audio: MP3, WAV, M4A, AAC, FLAC, OGG, OGA, OPUS, WMA, AIFF, AIF, AMR, MKA

There is no mode picker. The kind of a job is decided from the uploaded file's
extension in `core/views.py`, and stored on `ProcessingTask.kind`. Audio jobs
have no video at all - `input_video` stays empty rather than being faked - so
everything downstream branches on the kind instead of guessing.

The form field keeps its original name, `video_file`. Renaming it would break
every saved form and test that posts to it for no gain; what arrives is
classified, not assumed.

The accepted extensions are rendered into the page as JSON from the same sets
the view enforces (`{{ video_extensions|json_script }}`), so the browser's check
and the server's check cannot drift apart.

---

## 🎧 Audio-only jobs

An audio upload runs the same denoiser as a video, and skips only the stages
that exist to serve a picture.

| Stage | Video job | Audio-only job |
|---|---|---|
| Decode | extract audio track | decode the file |
| Profiling | speaker + noise floor | identical |
| Denoise | GTCRN + DSP | identical |
| Integrity report | before/after bands | identical |
| Packaging | remux into the MP4 (`-c:v copy`) | encode an MP3 from the WAV |

**Two outputs, one denoise.** The lossless 16 kHz mono WAV master always
exists. The MP3 is a compressed copy of that master, produced by a separate
`output_audio_mp3` field rather than a format switch on `output_audio`, so the
master is never re-encoded to change what a download offers and the two files
cannot disagree about what was done to the sound.

**Verified end to end.** A synthetic interview (two voice-like tones over
broadband hiss, with real gaps) was uploaded as MP3 and run through the real
FFmpeg and the real model:

```
status: COMPLETED
output_audio       outputs/e2e_interview_clean.wav    192,044 bytes  16 kHz mono
output_audio_mp3   outputs/e2e_interview_clean.mp3    122,444 bytes  16 kHz mono
noise floor        -35.0 dB -> -76.6 dB  (41.6 dB drop)
voice preserved    100% pitch agreement
```

**Where the branch lives**

- `core/models.py` - `KIND_CHOICES`, `kind`, `input_audio`, `output_audio_mp3`,
  and `input_media` / `is_audio_only` so templates and the executor ask one
  question instead of branching on fields.
- `core/pipeline/task_executor.py` - skips the remux for audio, encodes the MP3
  in its place, and records `metrics['input_kind']`.
- `core/pipeline/ffmpeg_utils.py` - `encode_audio()` and `AUDIO_FORMATS`. The
  codec is pinned per format rather than left to FFmpeg to guess; `libfdk_aac`
  is not in this build, so M4A uses the native `aac` encoder.
- `core/views.py` - `_classify_upload()`, the `mp3` media kind, and audio files
  added to delete/retry cleanup.

A job with no upload at all fails cleanly with a message instead of a traceback,
because a missing source file is a data problem, not a bug in the pipeline.

---

**One number, three places.** `settings.MAX_UPLOAD_BYTES` is the only place the
limit is written down. The upload view enforces it, and renders it into the page
as `data-max-bytes` on the upload form so the browser check reads the server's
number rather than its own copy. Change the setting and the page, the messages
and the checks all follow.

**Where it is enforced**

| Layer | What happens |
| --- | --- |
| Browser | Rejected before a byte is sent, with the file's real name and size |
| `upload_view` | Authoritative check on `video_file.size`, plus the extension |
| Audio pipeline | Already streamed in ~2 s blocks, so a long file never has to fit in memory |

**Why `FILE_UPLOAD_MAX_MEMORY_SIZE` is 2 MB, not 2 GB.** That setting is how much
of an upload Django holds in memory before spilling the rest to a temporary file
on disk. Setting it to 2 GB would mean a 2 GB video sat in RAM, which turns the
upload limit into an out-of-memory crash. At 2 MB the request streams to disk and
the limit is real rather than nominal. `DATA_UPLOAD_MAX_MEMORY_SIZE` is `None` so
no body-size ceiling rejects a large multipart post.

---

Any video that is still being processed can be stopped.

**Where the Stop button appears**

- On the progress page, under the stage tracker.
- On the **In progress** panel at the top of the upload and library pages, so a
  job can be watched and stopped from wherever you are.
- On a library card, for any job that is running.

**What Stop actually does**

Stop sets a flag; the worker thread notices at its next checkpoint, stops, and
deletes the files that attempt had produced. Nothing is ever killed mid-write,
so a stopped job cannot leave a truncated MP4 behind that looks playable and
then fails when you open it. The job lands in a **Stopped** state, and partial
audio is removed from disk along with the database pointers to it.

The button responds immediately but the state changes when the worker actually
winds down - the status line says so rather than pretending otherwise. One
honest limitation: the neural stage is a single blocking call into the model, so
a stop pressed during that stage waits for it to return. On a 4-minute clip that
can be around 20-30 seconds. Every other stage stops in under a second.

**Running it again**

**Retry** appears on stopped and failed jobs, on the progress page and on the
library card. A retry clears the previous attempt's output, keeps the original
upload, and restarts the pipeline from the beginning.

**If the server was closed mid-job**

The database remembers that a job was running; the worker thread does not
survive a restart. Such a job would otherwise sit at the same percentage for
ever with a Stop button that does nothing. Instead it is detected and shown as
**Worker gone - not running**, with Retry as the only offered action. To clean
up these rows in bulk:

```powershell
.\venv\Scripts\python.exe manage.py reclaim_stale_tasks         # report only
.\venv\Scripts\python.exe manage.py reclaim_stale_tasks --fix   # mark them failed
```

---

## 🎨 Interface

- **Light / dark theme** in the top bar. The choice is remembered, and applied
  before first paint so the page never flashes the wrong colours.
- **Toasts** for everything that happens off to the side: a stop that was
  accepted, a delete that finished, an upload that failed.
- **Search, filter and sort** on the library page (`My Videos` still shows only
  finished videos by default). These are ordinary GET parameters, so the page
  works without JavaScript and a shared link reproduces exactly the same view.
- **Bulk actions** - tick several cards and delete them together. Running jobs
  are excluded, because removing the row would leave the worker writing files
  nothing points at.
- **Upload progress** reports real bytes on the wire, and says "processing on
  the server" at 100% so a finished-looking bar is never a lie.
- **Keyboard and screen reader support** - skip link, visible focus rings,
  labelled controls, `aria` progress values, and reduced-motion support.
- **Shareable result card** - the result page draws a branded 1200×630 PNG on a
  canvas in the browser, with the title, the measured numbers and a waveform
  strip. Download it, or hand it to the OS share sheet. Nothing is uploaded and
  no image is stored.
- **Optional desktop alert when a job finishes** - see below.
- **"What Actually Changed" panel** - see below.

---

## 🔔 Alerts when a job finishes

A job usually outlives the page that started it, so the bell in the top bar
turns on one desktop alert when the work is done.

- **Off until you ask for it.** Nothing is requested on page load; the permission
  prompt only ever appears in response to clicking the bell, because a prompt on
  arrival is one that gets dismissed without being read.
- **It asks what actually happened** instead of assuming success. A job leaving
  the running list does not mean it finished - stopping or deleting one removes
  it just as quietly - so the browser re-reads the task's status before saying
  anything. A finished job and a failed job get different wording; a job you
  stopped yourself stays silent, because that was your decision.
- **It works from any page.** The shared poll used to stop dead whenever the
  Active Jobs panel was missing, which is every page except `My Videos` and the
  upload screen. Tracking is now independent of the panel, so an alert arrives
  while you are on a result page or the library.
- **One alert per job**, tagged by task id, so a retry cannot stack banners for
  the same recording.
- **Clicking the alert** opens the result (or the failure).
- **The preference is stored locally** under `clearvoice-notify`. If the browser
  has blocked notifications for the site, the bell says so on hover instead of
  pretending to work.

Two honest limits: the alert needs the app open in a tab, because a closed tab
would need a service worker and a push service for a local, offline tool; and a
backgrounded tab has its timers throttled by the browser, so an alert can arrive
a little late - it is not missed, and the poll catches up as soon as the tab comes
back to the foreground.

---

## 📼 Playing and downloading video

Media is served by `core.views.task_media` rather than by the plain `/media/`
URL.

Django's development static handler answers every request with the entire file
and advertises no `Accept-Ranges`, which breaks two things the result page
depends on. The players cannot seek - every jump back to the start re-streams the
file from byte zero - and a download cannot be paused, resumed, or reported
accurately. Both look like "the download is not working", which is exactly how it
was reported.

`task_media` therefore:

- answers `Range` requests with `206 Partial Content` and a correct
  `Content-Range`, so seeking works and a large transfer can resume;
- advertises `Accept-Ranges: bytes` on every response;
- serves `inline` for the players and `attachment` when the URL carries `?dl=1`,
  so the download buttons do not depend on the HTML `download` attribute being
  honoured against a server-supplied disposition;
- streams in 1 MiB chunks, so a 2 GB transfer never lands in memory;
- re-checks the stored path against `MEDIA_ROOT` before opening it, and returns
  a plain 404 rather than a 400 error page if it points outside.

Note that this is the *development* server. A real deployment should front it
with a server that handles ranges itself, or let it pass the file through with
`X-Accel-Redirect` / `X-Sendfile`.

---

## 🔬 The evidence panel: what actually changed

Every cleanup tool claims it helped. This is the part that shows the working.

After a job finishes, `core/pipeline/integrity.py` compares the original audio
track with the enhanced one and reports two things on the result page:

- **What was removed, band by band** - rumble (below 80 Hz), hum (80–300 Hz),
  the speech fundamentals (300 Hz–3 kHz), presence (3–8 kHz) and hiss (above
  8 kHz). A single "improved by N dB" number hides which part of the spectrum
  actually moved.
- **Whether the speaker survived** - pitch agreement between the two files,
  measured by autocorrelation on voiced frames and reported as the share of
  frames matching within 50 cents (roughly a semitone). A tool that rebuilds a
  voice instead of cleaning one scores badly here, which is the point: it is the
  claim a user cannot check by ear alone.

It is **read-only** and it is **incapable of failing a job**. The call is
wrapped in a `try`, so a report that cannot be built never withholds a result
somebody already waited for, and it writes nothing, so it cannot affect the
download.

It also refuses to guess. A recording with no silent gaps has no measurable
noise floor, a silent file has no levels at all, and anything under a second has
no statistics - in each case the panel either omits the figure or says why,
rather than printing a confident zero.

Capped at the first 60 seconds (`ANALYSIS_SECONDS`) so a long recording does not
add meaningful time; a five-minute file measures in well under a second.

---

## 🛠️ Running the App

```powershell
.\venv\Scripts\python.exe manage.py runserver
```

Then open <http://127.0.0.1:8000/>.

> **Restart the server after editing a template.** Templates are cached inside a
> running server process, so an edit can sit there looking ignored while the
> static files next to it update normally. If a change you made to a page does
> not appear, stop and start the server before debugging anything else.

1. Drop in a video (`.mp4`, `.mov`, `.mkv`, `.webm`).
2. Pick an aggressiveness level (88% is the recommended default).
3. Click **Enhance Video Now** and watch the stages update live.
4. On the result page, play both videos in sync to hear the difference.

### Running the tests

```powershell
.\venv\Scripts\python.exe manage.py test core
```

58 tests covering the library listing, search/filter/sort, per-video and bulk
deletion, POST-only enforcement, the guarantee that nothing outside
`MEDIA_ROOT` is ever unlinked, the stop flag and its cleanup, retry, abandoned
jobs, and that every page renders in each status.

### Checking Stop and Retry against real media

Two scripts exercise the pipeline end to end with a real video. They are not
part of the test suite - they need real media and take as long as the pipeline
does.

```powershell
# Stop a running job and confirm it leaves nothing partial behind
.\venv\Scripts\python.exe scripts\verify_stop.py

# Take a stopped job and confirm Retry finishes it
.\venv\Scripts\python.exe scripts\verify_retry.py
```

---

## 📝 About `.pyc` Files

You may notice `__pycache__` folders appear next to the `.py` files. These are
Python's automatic **bytecode cache** - compiled versions of your source, used
purely to speed up startup. They are not a separate copy of your code, and there
is nothing in them to learn from.

The real source is always the `.py` file next to them, and every file in this
project is plain commented Python. `.gitignore` keeps the caches out of version
control; delete the folders at any time and Python will simply rebuild them.