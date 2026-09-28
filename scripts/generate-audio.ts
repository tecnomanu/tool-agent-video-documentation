/**
 * Generates MP3 audio for each step's narration.
 *
 * Providers (set TTS_PROVIDER in .env):
 *   elevenlabs (default) — Bella voice, eleven_multilingual_v2
 *   openai               — nova voice, tts-1-hd (requires OPENAI_API_KEY)
 *   google               — Kore voice, gemini-2.5-flash-preview-tts (requires GEMINI_API_KEY)
 *   qvox                 — local Qwen3-TTS server (QVOX_URL); clone or preset per language
 *   piper                — Daniela voice (es_AR), FREE, local or server
 *                          Requires: tools/piper-tts/ setup (./setup.sh)
 *                          Set PIPER_SERVER_URL for AMD/NVIDIA GPU server
 *
 * To change voice without re-recording the browser video:
 *   1. Update .env (TTS_PROVIDER + voice config)
 *   2. Run: bash scripts/run-all.sh projects/<app>/flows/<flow>.json --skip-video
 *
 * Usage: npx tsx scripts/generate-audio.ts /abs/path/.video-docs/flows/<flow>.json
 *        npx tsx scripts/generate-audio.ts /abs/path/.video-docs/flows/es/<flow>.json
 */
import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import type { Flow } from './types.js';
import { projectRootFromFlow, detectLangFromFlow, projectPaths } from './paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readEnvFile(envPath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(envPath)) return out;
  for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
    const match = line.match(/^([^#=\s][^=]*)=(.*)/);
    if (!match) continue;
    out[match[1].trim()] = match[2].replace(/\s#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
  }
  return out;
}

// Precedence: shell env > project `.video-docs/.env` > skill `.env`.
// The project file lets one app narrate with QVox while the skill default
// stays on another provider.
function loadEnv(): void {
  const shell = new Set(Object.keys(process.env));
  const flowArg = process.argv[2];
  const projectEnv = flowArg
    ? readEnvFile(path.join(projectRootFromFlow(path.resolve(flowArg)), '.env'))
    : {};
  const skillEnv = readEnvFile(path.resolve(__dirname, '../.env'));
  for (const [key, value] of Object.entries({ ...skillEnv, ...projectEnv })) {
    if (!shell.has(key)) process.env[key] = value;
  }
}
loadEnv();

const PROVIDER = (process.env.TTS_PROVIDER ?? 'elevenlabs').toLowerCase();

// ── Text normalization for Piper es_AR ────────────────────────────────────────
// Piper Daniela is trained on native Spanish — English loanwords get cut off
// or mispronounced. Replace them with phonetically correct Spanish equivalents
// before synthesis.
const PIPER_REPLACEMENTS: [RegExp, string][] = [
  // Tech actions
  [/\bclick\b/gi,          'clic'],
  [/\bclicks\b/gi,         'clics'],
  [/\bclickeá(?:s|n)?\b/gi,'hacé clic'],
  [/\bdrag\b/gi,           'arrastrar'],
  [/\bdrop\b/gi,           'soltar'],
  [/\bscroll\b/gi,         'desplazarse'],
  [/\bzooom?\b/gi,         'zoom'],
  // Files & UI
  [/\bthumbnail\b/gi,      'miniatura'],
  [/\bdashboard\b/gi,      'panel principal'],
  [/\bcheckbox\b/gi,       'casilla'],
  [/\bbutton\b/gi,         'botón'],
  [/\bmodal\b/gi,          'ventana emergente'],
  [/\bdialog\b/gi,         'diálogo'],
  [/\bdropdown\b/gi,       'lista desplegable'],
  [/\btoggle\b/gi,         'interruptor'],
  [/\bswitch\b/gi,         'cambiar'],
  [/\btab\b/gi,            'pestaña'],
  [/\btabs\b/gi,           'pestañas'],
  [/\bform\b/gi,           'formulario'],
  [/\bfooter\b/gi,         'pie de página'],
  [/\bheader\b/gi,         'encabezado'],
  [/\bsidebar\b/gi,        'menú lateral'],
  [/\btooltip\b/gi,        'descripción emergente'],
  [/\bnotification\b/gi,   'notificación'],
  // Internet / account
  [/\blink\b/gi,           'enlace'],
  [/\blogin\b/gi,          'inicio de sesión'],
  [/\blogout\b/gi,         'cerrar sesión'],
  [/\bsign[\s-]?in\b/gi,   'iniciar sesión'],
  [/\bsign[\s-]?up\b/gi,   'registrarse'],
  [/\bpassword\b/gi,       'contraseña'],
  [/\busername\b/gi,       'nombre de usuario'],
  [/\bprofile\b/gi,        'perfil'],
  [/\bsettings\b/gi,       'configuración'],
  [/\bdashboard\b/gi,      'panel'],
  [/\bupload\b/gi,         'subir archivo'],
  [/\bdownload\b/gi,       'descargar'],
  [/\bbackup\b/gi,         'respaldo'],
  [/\bemail\b/gi,          'correo'],
  [/\bapp\b/gi,            'aplicación'],
  [/\bweb\b/gi,            'web'],
  [/\bQR\b/g,              'código qr'],
  [/\bPDF\b/g,             'pé dé éfe'],
  [/\bExcel\b/gi,          'planilla de cálculo'],
  [/\bWhatsApp\b/gi,       'wasap'],
];

function normalizeForPiper(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PIPER_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

// ── Voice resolution per language ─────────────────────────────────────────────
function resolveVoices(lang: string | undefined) {
  const L = lang?.toUpperCase();
  return {
    elevenlabs: (L && process.env[`ELEVENLABS_VOICE_${L}_ID`]) ?? process.env.ELEVENLABS_VOICE_ID ?? 'EXAVITQu4vr4xnSDxMaL',
    openai:     (L && process.env[`OPENAI_VOICE_${L}`])        ?? process.env.OPENAI_VOICE        ?? 'nova',
    gemini:     (L && process.env[`GEMINI_VOICE_${L}`])        ?? process.env.GEMINI_VOICE        ?? 'Kore',
    piper:      (L && process.env[`PIPER_VOICE_${L}`])         ?? process.env.PIPER_VOICE         ?? 'es_AR-daniela-high',
  };
}

// ── ElevenLabs ────────────────────────────────────────────────────────────────
async function generateElevenLabs(text: string, outputPath: string, voiceId: string): Promise<void> {
  const { ElevenLabsClient } = await import('@elevenlabs/elevenlabs-js');
  const client = new ElevenLabsClient({ apiKey: process.env.ELEVENLABS_API_KEY! });

  const audioStream = await client.textToSpeech.convert(
    voiceId,
    {
      text,
      model_id: process.env.ELEVENLABS_MODEL ?? 'eleven_multilingual_v2',
      output_format: 'mp3_44100_128',
    }
  );

  const chunks: Buffer[] = [];
  for await (const chunk of audioStream as unknown as AsyncIterable<Uint8Array>) {
    chunks.push(Buffer.from(chunk));
  }
  fs.writeFileSync(outputPath, Buffer.concat(chunks));
}

// ── OpenAI TTS ────────────────────────────────────────────────────────────────
async function generateOpenAI(text: string, outputPath: string, voiceName: string): Promise<void> {
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY! });

  const voice = voiceName as
    'alloy' | 'ash' | 'coral' | 'echo' | 'fable' | 'onyx' | 'nova' | 'sage' | 'shimmer';

  const response = await client.audio.speech.create({
    model: (process.env.OPENAI_TTS_MODEL ?? 'tts-1-hd') as 'tts-1' | 'tts-1-hd' | 'gpt-4o-mini-tts',
    voice,
    input: text,
    response_format: 'mp3',
    speed: parseFloat(process.env.OPENAI_TTS_SPEED ?? '0.92'),
  });

  fs.writeFileSync(outputPath, Buffer.from(await response.arrayBuffer()));
}

// ── QVox (local Qwen3-TTS, OpenAI-compatible) ────────────────────────────────
// Per language: QVOX_CLONE_<LANG> (+ QVOX_REF_TEXT_<LANG>) clones a reference
// wav; otherwise QVOX_VOICE_<LANG> picks a preset speaker. QVOX_LANGUAGE_<LANG>
// is the full language name the engine expects ("Spanish", "English").
// Without a clone, QVOX_INSTRUCT describes the voice (VoiceDesign) and inline
// [emotion] tags work. QVOX_TEMPERATURE / QVOX_SEED keep delivery stable across
// steps. A relative QVOX_CLONE resolves against the project's .video-docs/.
async function generateQVox(text: string, outputPath: string, lang: string | undefined, projectRoot: string): Promise<void> {
  const L = lang?.toUpperCase();
  const pick = (k: string) => (L && process.env[`${k}_${L}`]) || process.env[k] || '';
  const body: Record<string, string | number | boolean> = { input: text, split: true };
  const language = pick('QVOX_LANGUAGE');
  if (language) body.language = language;
  const temperature = parseFloat(pick('QVOX_TEMPERATURE'));
  if (!isNaN(temperature)) body.temperature = temperature;
  const seed = parseInt(pick('QVOX_SEED'), 10);
  if (!isNaN(seed)) body.seed = seed;
  const clone = pick('QVOX_CLONE');
  if (clone) {
    body.clone = path.isAbsolute(clone) ? clone : path.resolve(projectRoot, clone);
    if (!fs.existsSync(body.clone as string)) throw new Error(`QVOX_CLONE not found: ${body.clone}`);
    const ref = pick('QVOX_REF_TEXT');
    if (ref) body.ref_text = ref;
  } else {
    const voice = pick('QVOX_VOICE');
    if (voice) body.voice = voice;
    const instruct = pick('QVOX_INSTRUCT');
    if (instruct) body.instruct = instruct;
  }
  const url = (process.env.QVOX_URL ?? 'http://127.0.0.1:5111/v1').replace(/\/$/, '');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (process.env.QVOX_API_KEY) headers['x-api-key'] = process.env.QVOX_API_KEY;
  const res = await fetch(`${url}/audio/speech`, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`QVox ${res.status}: ${await res.text()}`);
  const wav = outputPath.replace(/\.mp3$/, '.wav');
  fs.writeFileSync(wav, Buffer.from(await res.arrayBuffer()));
  // QVOX_TEMPO speeds delivery up without changing pitch (atempo). The model
  // sets its own pace; past ~1.15 the speed-up starts to sound artificial.
  const tempoVal = parseFloat(pick('QVOX_TEMPO'));
  const tempo = !isNaN(tempoVal) && tempoVal !== 1 ? `,atempo=${tempoVal}` : '';
  // Trim leading/trailing silence, keep a short natural tail, and normalize:
  // QVox output (clones especially) comes out ~25 dB too quiet to ship.
  execSync(`ffmpeg -y -loglevel error -i "${wav}" -af "silenceremove=start_periods=1:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_threshold=-45dB,areverse,apad=pad_dur=0.2${tempo},loudnorm=I=-16:TP=-1.5:LRA=11" -ar 44100 -b:a 160k "${outputPath}"`);
  fs.unlinkSync(wav);
}

// ── Google Gemini TTS ─────────────────────────────────────────────────────────
const GEMINI_SR = 24000; // Gemini TTS output: s16le, 24 kHz, mono

/**
 * Every Gemini key available, in the order they should be tried.
 *
 * The free tier rate-limits per key, and a documentation run is a few hundred
 * short calls in a row -- exactly the shape that spends most of its wall clock
 * waiting. Several keys turn that wait into a hop: a 429 moves to the next key
 * and only sleeps once every key has been refused.
 *
 * `GEMINI_API_KEY` stays the single-key name it always was; `GEMINI_API_KEY_1`
 * upward are the extras.
 */
function geminiKeys(): string[] {
  // Any GEMINI_API_KEY with a number after it, with or without the separating
  // underscore -- both spellings are what people actually type, and a key that
  // silently does not count is worse than accepting two names for it. Sorted
  // numerically so the rotation order matches the order in the file, and read
  // by pattern rather than by counting up so one missing number does not
  // truncate everything after it.
  const numbered = Object.keys(process.env)
    .map((name) => [name, /^GEMINI_API_KEY_?(\d+)$/.exec(name)] as const)
    .filter((pair): pair is readonly [string, RegExpExecArray] => pair[1] !== null)
    .sort((a, b) => parseInt(a[1][1], 10) - parseInt(b[1][1], 10))
    .map(([name]) => process.env[name]);

  return [process.env.GEMINI_API_KEY, ...numbered]
    .filter((k): k is string => Boolean(k?.trim()))
    .filter((k, i, all) => all.indexOf(k) === i);
}

/**
 * Which key the next call starts from.
 *
 * Module-level so it survives across narrations: once a key is rate-limited it
 * stays limited for a while, and starting every narration back at the first
 * key would re-earn the same 429 several hundred times over.
 */
let geminiKeyCursor = 0;

/**
 * Keys whose daily quota is gone, and so are out for the rest of this run.
 *
 * The free tier limits both per minute and per day, and the two arrive as the
 * same 429. They want opposite handling: a per-minute refusal is worth waiting
 * out, a daily one asks you to come back in twenty-two hours. Retiring the key
 * is what keeps one exhausted key from stalling a run that has four good ones
 * left.
 */
const geminiExhausted = new Set<number>();

/** Longer than this and the refusal is a daily quota, not a per-minute one. */
const DAILY_QUOTA_MS = 15 * 60 * 1000;

/**
 * How long to keep trying when the network is simply not there.
 *
 * Half an hour of patience covers a laptop waking up or a router restarting,
 * and stops well short of a run that sits overnight against an outage nobody
 * is going to fix while it waits.
 */
const OFFLINE_RETRY_MS = 30_000;
const OFFLINE_MAX_RETRIES = 60;

/** Consecutive connection failures per narration, so retries do not stack. */
const offlineRetries = new Map<string, number>();

// Single Gemini TTS API call → returns the raw 24 kHz mono s16le PCM buffer.
// Keeps the transient-error / rate-limit / finishReason=OTHER retry logic.
async function geminiPcm(text: string, voiceName: string, tag: string, refused = 0, bare = false): Promise<Buffer> {
  const keys = geminiKeys();
  const live = keys.map((_, i) => i).filter((i) => !geminiExhausted.has(i));
  // All of them spent: the run cannot go on today rather than in twenty-two
  // hours' time, and saying so beats a process that looks like it is working.
  if (live.length === 0) {
    throw new Error(
      `Every Gemini key (${keys.length}) has spent its daily quota. `
      + 'Add more keys as GEMINI_API_KEY_<n>, switch TTS_PROVIDER, or come back tomorrow.'
    );
  }
  const keyIndex = live[geminiKeyCursor % live.length];
  const apiKey = keys[keyIndex];
  const model = process.env.GEMINI_TTS_MODEL ?? 'gemini-2.5-flash-preview-tts';

  // Style prompt prefix (Gemini interprets the leading instruction and applies the style
  // to the spoken output — the prefix itself is not read aloud).
  const stylePrompt = process.env.GEMINI_STYLE_PROMPT
    ?? 'Decí lo siguiente con acento argentino rioplatense, voseando (usá "vos" en vez de "tú"/"usted"), entonación porteña natural, tono cercano y conversacional, sin sonar acartonado:';
  // `bare` drops the style prefix, for a line the safety filter refused with
  // it attached.
  const prompt = bare ? text : `${stylePrompt}\n\n${text}`;

  const temperature = parseFloat(process.env.GEMINI_TTS_TEMPERATURE ?? '0.4');
  const seedRaw = process.env.GEMINI_TTS_SEED;
  const generationConfig: Record<string, unknown> = {
    responseModalities: ['AUDIO'],
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
    temperature,
  };
  if (seedRaw && !isNaN(parseInt(seedRaw, 10))) {
    generationConfig.seed = parseInt(seedRaw, 10);
  }

  let res: Response;
  try {
    res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig,
        }),
      }
    );
  } catch (error) {
    // The connection itself failed -- a dropped link, a sleeping laptop, DNS
    // going away. A run is hundreds of calls over hours, so this is a question
    // of when rather than whether, and it deserves the patience a rate limit
    // gets: the network usually comes back, and losing the whole batch to a
    // blip means re-earning every rate limit already waited out.
    const offline = (offlineRetries.get(tag) ?? 0) + 1;
    offlineRetries.set(tag, offline);

    if (offline > OFFLINE_MAX_RETRIES) {
      throw new Error(
        `Network unreachable after ${OFFLINE_MAX_RETRIES} attempts over `
        + `${Math.round((OFFLINE_MAX_RETRIES * OFFLINE_RETRY_MS) / 60000)} minutes: `
        + `${error instanceof Error ? error.message : String(error)}`
      );
    }

    process.stdout.write(
      `\n🌐  Network unreachable (${offline}/${OFFLINE_MAX_RETRIES}) — retrying in ${OFFLINE_RETRY_MS / 1000}s... `
    );
    await new Promise(r => setTimeout(r, OFFLINE_RETRY_MS));
    return geminiPcm(text, voiceName, tag, refused);
  }

  // The connection came back, so the count starts fresh: the budget is for a
  // run of failures, not a tally kept for the rest of the process.
  offlineRetries.delete(tag);

  if (!res.ok) {
    const err = await res.text();
    if (res.status === 429) {
      let retryMs = 65000;
      let perDay = false;
      try {
        const body = JSON.parse(err);
        const retryInfo = body?.error?.details?.find((d: { '@type': string }) => d['@type']?.includes('RetryInfo'));
        if (retryInfo?.retryDelay) {
          const secs = parseInt(retryInfo.retryDelay.replace('s', ''), 10);
          if (!isNaN(secs)) retryMs = (secs + 5) * 1000;
        }

        // Which limit was hit, straight from the response rather than guessed
        // from how long it asks you to wait. The two are not the same thing: a
        // key whose day is spent can still answer with a short delay, and
        // sleeping on that is a loop that never ends.
        const quotaFailure = body?.error?.details?.find((d: { '@type': string }) => d['@type']?.includes('QuotaFailure'));
        const quotaId: string = quotaFailure?.violations?.[0]?.quotaId ?? '';
        perDay = /PerDay/i.test(quotaId);
      } catch { /* use defaults */ }

      // Retire a key whose day is spent rather than sleep on it -- the wait it
      // asks for is longer than any run. `retryMs` is the fallback for a
      // response that names no quota at all.
      if (perDay || retryMs > DAILY_QUOTA_MS) {
        geminiExhausted.add(keyIndex);
        const left = keys.length - geminiExhausted.size;
        process.stdout.write(`\n🔑  Key ${keyIndex + 1}/${keys.length} out of daily quota — retiring it, ${left} left... `);
        return geminiPcm(text, voiceName, tag, refused);
      }

      // Per-minute limit: hand this narration to the next key. Only once every
      // live key has refused it in a row is waiting the right move.
      geminiKeyCursor++;

      if (refused + 1 < live.length) {
        process.stdout.write(`\n🔑  Key ${keyIndex + 1}/${keys.length} rate limited — switching key... `);
        return geminiPcm(text, voiceName, tag, refused + 1);
      }

      process.stdout.write(`\n⏳  ${live.length > 1 ? `All ${live.length} live keys` : 'Rate'} limited — waiting ${Math.ceil(retryMs / 1000)}s... `);
      await new Promise(r => setTimeout(r, retryMs));
      return geminiPcm(text, voiceName, tag);
    }
    if ([500, 502, 503, 504].includes(res.status)) {
      const retries = (geminiPcm as unknown as { __sr?: Map<string, number> }).__sr
        ?? ((geminiPcm as unknown as { __sr: Map<string, number> }).__sr = new Map());
      const attempts = (retries.get(tag) ?? 0) + 1;
      retries.set(tag, attempts);
      if (attempts <= 3) {
        const delay = 2000 * attempts;
        process.stdout.write(`\n⚠️  ${res.status} server error, retry ${attempts}/3 in ${delay / 1000}s... `);
        await new Promise(r => setTimeout(r, delay));
        return geminiPcm(text, voiceName, tag);
      }
      retries.delete(tag);
    }
    throw new Error(`Gemini TTS error ${res.status}: ${err}`);
  }

  const data = await res.json() as {
    candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string } }> }; finishReason?: string }>;
  };
  const b64 = data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!b64) {
    const finish = data?.candidates?.[0]?.finishReason;
    const retries = (geminiPcm as unknown as { __or?: Map<string, number> }).__or
      ?? ((geminiPcm as unknown as { __or: Map<string, number> }).__or = new Map());
    const attempts = (retries.get(tag) ?? 0) + 1;
    retries.set(tag, attempts);
    if (finish === 'OTHER' && attempts <= 3) {
      process.stdout.write(`\n⚠️  finishReason=OTHER, retry ${attempts}/3... `);
      await new Promise(r => setTimeout(r, 1500));
      return geminiPcm(text, voiceName, tag);
    }

    // The safety filter refused it. On product documentation this is a false
    // positive, and the usual cause is the style prefix rather than the line
    // itself -- an instruction about how to speak reads as an instruction. So
    // try once more with the bare text before giving up on the narration.
    const blocked: string | undefined = data?.promptFeedback?.blockReason;
    if (blocked && attempts <= 2) {
      process.stdout.write(`\n⚠️  Blocked (${blocked}) — retrying without the style prefix... `);
      await new Promise(r => setTimeout(r, 1000));
      return geminiPcm(text, voiceName, tag, refused, true);
    }

    retries.delete(tag);
    if (blocked) {
      throw new Error(
        `Gemini refused this narration (${blocked}). Rephrase the line for step "${tag}":\n  ${text}`
      );
    }
    throw new Error(`Gemini TTS unexpected response (finishReason=${finish}): ${JSON.stringify(data).slice(0, 400)}`);
  }
  return Buffer.from(b64, 'base64');
}

function pcmSeconds(buf: Buffer): number {
  return buf.length / 2 / GEMINI_SR;
}

function silencePcm(ms: number): Buffer {
  return Buffer.alloc(Math.round((ms / 1000) * GEMINI_SR) * 2);
}

// Trim leading/trailing samples below a speech threshold. Gemini's preview TTS
// occasionally appends low-level NOISE (≈ -40 dBFS) after the speech and adds
// leading dead air; real speech peaks near 0 dBFS, so a threshold around
// -28 dBFS cleanly separates them. Edges only — interior quiet is preserved.
function trimPcm(buf: Buffer, thresh = 1200, padStartMs = 120, padEndMs = 300): Buffer {
  const padStart = Math.round((padStartMs / 1000) * GEMINI_SR);
  const padEnd = Math.round((padEndMs / 1000) * GEMINI_SR);
  const n = Math.floor(buf.length / 2);
  let first = -1, last = -1;
  for (let i = 0; i < n; i++) {
    if (Math.abs(buf.readInt16LE(i * 2)) > thresh) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return Buffer.alloc(0); // no speech detected
  const start = Math.max(0, first - padStart) * 2;
  const end = Math.min(n, last + 1 + padEnd) * 2;
  return buf.subarray(start, end);
}

function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Generate narration sentence-by-sentence. Short inputs are far more reliable
// on the preview TTS model; trimPcm() strips any appended noise, and a
// per-sentence duration guard retries only the glitched fragment. The clean
// PCM fragments are concatenated (with a short gap) and encoded once to MP3.
async function generateGemini(text: string, outputPath: string, voiceName: string): Promise<void> {
  const { spawnSync } = await import('child_process');
  const { tmpdir } = await import('os');

  const sentences = splitSentences(text);
  const chunks: Buffer[] = [];

  for (let si = 0; si < sentences.length; si++) {
    const sentence = sentences[si];
    const words = sentence.split(/\s+/).filter(Boolean).length;
    const maxSec = words * 0.55 + 3.0;          // acceptance ceiling
    const minSec = Math.max(0.5, words * 0.16); // model must actually speak
    const tag = `${outputPath}#${si}`;

    let best: Buffer | null = null;
    let bestDur = Infinity;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const trimmed = trimPcm(await geminiPcm(sentence, voiceName, tag));
      const dur = pcmSeconds(trimmed);
      if (dur >= minSec && dur <= maxSec) { best = trimmed; break; }
      if (dur > 0 && dur < bestDur) { best = trimmed; bestDur = dur; }
      process.stdout.write(`\n   ↻ frase ${si + 1}: ${dur.toFixed(1)}s fuera de [${minSec.toFixed(1)}–${maxSec.toFixed(1)}]s, reintento ${attempt}/4... `);
    }
    if (!best || best.length === 0) {
      throw new Error(`Gemini TTS: sin audio utilizable para la frase: "${sentence.slice(0, 60)}"`);
    }
    // Hard cap: never let a fragment exceed the ceiling (defends against noise).
    const capBytes = Math.round(maxSec * GEMINI_SR) * 2;
    if (best.length > capBytes) best = best.subarray(0, capBytes);
    chunks.push(best);
    if (si < sentences.length - 1) chunks.push(silencePcm(300));
  }

  const pcmBuffer = Buffer.concat(chunks);
  const tmpPcm = `${tmpdir()}/gemini-${process.pid}-${pcmBuffer.length}.pcm`;
  fs.writeFileSync(tmpPcm, pcmBuffer);
  const ff = spawnSync(
    'ffmpeg',
    ['-y', '-f', 's16le', '-ar', String(GEMINI_SR), '-ac', '1', '-i', tmpPcm,
      '-codec:a', 'libmp3lame', '-b:a', '128k', outputPath],
    // 60s / 50MB: the default 1MB maxBuffer fails with ENOBUFS on verbose
    // ffmpeg builds, and a long narration can outlast 15s on a slow machine.
    { encoding: 'utf-8', timeout: 60000, maxBuffer: 50 * 1024 * 1024 }
  );
  fs.unlinkSync(tmpPcm);
  if (ff.status !== 0) throw new Error(`PCM→MP3 failed: ${ff.stderr}`);
}

// ── Piper TTS (local or server) ───────────────────────────────────────────────
async function generatePiper(text: string, outputPath: string, voiceName: string): Promise<void> {
  const piperTool = path.resolve(__dirname, '../../../piper-tts/src/generate.ts');

  if (process.env.PIPER_SERVER_URL) {
    const res = await fetch(`${process.env.PIPER_SERVER_URL.replace(/\/$/, '')}/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        voice: voiceName,
        speed: parseFloat(process.env.PIPER_SPEED ?? '0.95'),
      }),
    });
    if (!res.ok) throw new Error(`Piper server error ${res.status}: ${await res.text()}`);
    const { writeFileSync } = await import('fs');
    writeFileSync(outputPath, Buffer.from(await res.arrayBuffer()));
    return;
  }

  // Local mode: call piper via Python + ffmpeg
  const { spawnSync } = await import('child_process');
  const { tmpdir } = await import('os');
  const tmpWav = `${tmpdir()}/piper-${Date.now()}.wav`;
  const repoRoot = path.resolve(__dirname, '..');
  const rawVoicesDir = process.env.PIPER_VOICES_DIR ?? './tools/piper-tts/voices';
  const voicesDir = path.isAbsolute(rawVoicesDir)
    ? rawVoicesDir
    : path.resolve(repoRoot, rawVoicesDir);
  const modelPath = `${voicesDir}/${voiceName}.onnx`;
  const lengthScale = String(1 / parseFloat(process.env.PIPER_SPEED ?? '0.95'));
  const noiseScale = process.env.PIPER_NOISE_SCALE ?? '0.9';
  const noiseW = process.env.PIPER_NOISE_W ?? '0.8';

  const piper = spawnSync(
    'python3', ['-m', 'piper', '--model', modelPath, '--output_file', tmpWav,
      '--length_scale', lengthScale,
      '--noise_scale', noiseScale,
      '--noise_w', noiseW,
    ],
    { input: text, encoding: 'utf-8', timeout: 30000 }
  );
  if (piper.status !== 0) throw new Error(`Piper synthesis failed: ${piper.stderr}`);

  const ff = spawnSync('ffmpeg', ['-y', '-i', tmpWav, '-codec:a', 'libmp3lame', '-b:a', '128k', outputPath],
    { encoding: 'utf-8', timeout: 15000 });
  const { unlinkSync, existsSync } = await import('fs');
  if (existsSync(tmpWav)) unlinkSync(tmpWav);
  if (ff.status !== 0) throw new Error(`WAV→MP3 failed: ${ff.stderr}`);
}

// ── Duration ──────────────────────────────────────────────────────────────────
function getAudioDurationMs(filePath: string): number {
  try {
    const out = execSync(`ffprobe -v quiet -print_format json -show_format "${filePath}"`, { encoding: 'utf-8' });
    return Math.ceil(parseFloat((JSON.parse(out) as { format: { duration: string } }).format.duration) * 1000);
  } catch {
    return 5000;
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const flowPath = process.argv[2];
  if (!flowPath) { console.error('Usage: tsx src/generate-audio.ts <flow.json>'); process.exit(1); }

  if (PROVIDER === 'elevenlabs' && !process.env.ELEVENLABS_API_KEY) {
    console.error('Missing ELEVENLABS_API_KEY in .env'); process.exit(1);
  }
  if (PROVIDER === 'openai' && !process.env.OPENAI_API_KEY) {
    console.error('Missing OPENAI_API_KEY in .env (or set TTS_PROVIDER=elevenlabs)'); process.exit(1);
  }
  if (PROVIDER === 'google' && geminiKeys().length === 0) {
    console.error('Missing GEMINI_API_KEY in .env'); process.exit(1);
  }
  if (PROVIDER === 'piper') {
    // Verify piper is available
    const { spawnSync } = await import('child_process');
    const check = spawnSync('python3', ['-c', 'import piper'], { encoding: 'utf-8' });
    if (check.status !== 0) {
      console.error('piper-tts not installed. Run: cd tools/piper-tts && ./setup.sh');
      process.exit(1);
    }
  }

  const flow = JSON.parse(fs.readFileSync(flowPath, 'utf-8')) as Flow;
  const lang = detectLangFromFlow(flowPath);
  const root = projectRootFromFlow(flowPath);
  const paths = projectPaths(root, flow.output_name, lang);
  const outputDir = paths.audio!;
  fs.mkdirSync(outputDir, { recursive: true });

  const voices = resolveVoices(lang);
  const piperServerUrl = process.env.PIPER_SERVER_URL;
  const label = PROVIDER === 'openai'
    ? `OpenAI / ${voices.openai}${lang ? ` [${lang}]` : ''}`
    : PROVIDER === 'google'
    ? `Google Gemini TTS / ${voices.gemini}${lang ? ` [${lang}]` : ''}`
    : PROVIDER === 'qvox'
    ? `QVox${lang ? ` [${lang}]` : ''}`
    : PROVIDER === 'piper'
    ? `Piper / ${voices.piper}${lang ? ` [${lang}]` : ''} (${piperServerUrl ? `server: ${piperServerUrl}` : 'local CPU'})`
    : `ElevenLabs / ${voices.elevenlabs}${lang ? ` [${lang}]` : ''}`;

  const narrationSteps = flow.steps.filter(s => s.narration);
  console.log(`🎙  Provider: ${label} — ${narrationSteps.length} narrations to generate\n`);

  let videoCursor = 0;
  let narrationIndex = 0;

  for (const step of flow.steps) {
    videoCursor += step.action_ms;

    if (!step.narration) {
      step.audio_start_ms = videoCursor;
      continue;
    }

    narrationIndex++;
    const audioPath = path.join(outputDir, `${step.id}.mp3`);
    const pct = Math.round((narrationIndex / narrationSteps.length) * 100);

    if (fs.existsSync(audioPath)) {
      process.stdout.write(`🎙  [${narrationIndex}/${narrationSteps.length}] (${pct}%) [${step.id}] Skipping (exists)... `);
    } else {
      process.stdout.write(`🎙  [${narrationIndex}/${narrationSteps.length}] (${pct}%) [${step.id}] Generating... `);
      if (PROVIDER === 'openai') {
        await generateOpenAI(step.narration, audioPath, voices.openai);
      } else if (PROVIDER === 'google') {
        await generateGemini(step.narration, audioPath, voices.gemini);
      } else if (PROVIDER === 'qvox') {
        await generateQVox(step.narration, audioPath, lang, root);
      } else if (PROVIDER === 'piper') {
        await generatePiper(normalizeForPiper(step.narration), audioPath, voices.piper);
      } else {
        await generateElevenLabs(step.narration, audioPath, voices.elevenlabs);
      }
    }

    const durationMs = getAudioDurationMs(audioPath);
    step.audio_file = audioPath;
    step.audio_duration_ms = durationMs;
    step.audio_start_ms = videoCursor;
    videoCursor += durationMs + 500;

    console.log(`✅ ${(durationMs / 1000).toFixed(1)}s`);
  }

  const enrichedPath = flowPath.replace('.json', '.enriched.json');
  fs.writeFileSync(enrichedPath, JSON.stringify(flow, null, 2));

  console.log(`\n✅ Done. Total: ${(videoCursor / 1000).toFixed(1)}s → ${enrichedPath}`);
}

main().catch((err: unknown) => { console.error(err); process.exit(1); });
