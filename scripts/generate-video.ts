/**
 * Records a browser session using Playwright with deterministic timing.
 *
 * Flow:
 *  1. Run setup[] steps (recorded but fast, no narration) — typically login
 *  2. Run each step with (action_ms + audio_duration_ms) pauses
 *
 * Features:
 *  - Visible cursor overlay: red dot follows real cursor position
 *  - trim_start_ms: stored in enriched JSON so assemble.ts can trim the login
 *
 * Usage: tsx src/generate-video.ts projects/demo-app/flows/01-feature-demo.json
 *        tsx src/generate-video.ts projects/demo-app/flows/01-feature-demo.enriched.json
 */
import { chromium, type Page } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import type { Flow, FlowStep, SetupStep, ProjectConfig } from './types.js';
import { projectRootFromFlow, detectLangFromFlow, projectPaths } from './paths.js';
import { openMailpitLink } from './paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Cursor overlay injected into every page ────────────────────────────────
const CURSOR_SCRIPT = `
(function() {
  if (window.__cursorInjected) return;

  function inject() {
    if (window.__cursorInjected) return;
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', inject, { once: true });
      return;
    }
    window.__cursorInjected = true;

    const dot = document.createElement('div');
    Object.assign(dot.style, {
      position: 'fixed', top: '-100px', left: '-100px',
      width: '20px', height: '20px',
      background: 'rgba(220, 38, 38, 0.95)',
      borderRadius: '50%', pointerEvents: 'none',
      zIndex: '2147483647',
      transform: 'translate(-50%,-50%)',
      boxShadow: '0 0 0 3px white, 0 2px 8px rgba(0,0,0,0.6)',
      transition: 'left 0.05s linear, top 0.05s linear',
    });
    document.body.appendChild(dot);

    function moveTo(x, y) {
      dot.style.left = x + 'px'; dot.style.top = y + 'px';
    }

    document.addEventListener('mousemove', function(e) { moveTo(e.clientX, e.clientY); });
    document.addEventListener('mousedown', function() {
      dot.style.transform = 'translate(-50%,-50%) scale(0.7)';
      setTimeout(function(){ dot.style.transform = 'translate(-50%,-50%) scale(1)'; }, 200);
    });
  }

  inject();
})();
`;

// ── Mailpit: extract 6-digit verification code ─────────────────────────────
async function extractMailpitCode(mailpitUrl: string, toEmail: string): Promise<string> {
  const listUrl = `${mailpitUrl}/api/v1/messages`;
  const res = await fetch(listUrl);
  const data = await res.json() as { messages?: Array<{ ID: string; To: Array<{ Address: string }> }> };
  const messages = data.messages ?? [];

  const msg = messages.find(m => m.To.some(t => t.Address === toEmail));
  if (!msg) throw new Error(`No mailpit email found for ${toEmail}`);

  const bodyRes = await fetch(`${mailpitUrl}/api/v1/message/${msg.ID}`);
  const body = await bodyRes.json() as { Text?: string; HTML?: string };
  const text = body.Text ?? body.HTML ?? '';

  const match = text.match(/\b(\d{6})\b/);
  if (!match) throw new Error(`No 6-digit code found in email to ${toEmail}`);
  return match[1];
}

// ── Highlight overlay ─────────────────────────────────────────────────────
// Draws the callout boxes of a `highlight` step: the rest of the page dims,
// each matched element gets a bright rounded frame, and an optional label
// pill sits above (or below) the first one. Colors come from env so each
// project can use its own palette: VDB_HL_COLOR, VDB_HL_LABEL_BG, VDB_HL_DIM.
type Rect = { x: number; y: number; width: number; height: number };

async function clearHighlight(page: Page): Promise<void> {
  await page.evaluate(() => document.getElementById('__vdb_hl')?.remove()).catch(() => {});
}

async function drawHighlight(page: Page, rects: Rect[], label: string | undefined, pad: number): Promise<void> {
  const style = {
    color: process.env.VDB_HL_COLOR ?? '#2EE6A8',
    labelBg: process.env.VDB_HL_LABEL_BG ?? '#0B1D35',
    dim: process.env.VDB_HL_DIM ?? 'rgba(11, 29, 53, 0.42)',
  };
  await page.evaluate(({ rects, label, pad, style }) => {
    document.getElementById('__vdb_hl')?.remove();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const boxes = rects.map((r) => ({
      x: Math.max(4, r.x - pad), y: Math.max(4, r.y - pad),
      w: Math.min(vw - 8, r.width + pad * 2), h: Math.min(vh - 8, r.height + pad * 2),
    }));

    const root = document.createElement('div');
    root.id = '__vdb_hl';
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(vw));
    svg.setAttribute('height', String(vh));
    svg.style.cssText = 'position:absolute;inset:0;opacity:0;transition:opacity .35s ease';
    const mask = document.createElementNS(ns, 'mask');
    mask.id = '__vdb_hl_mask';
    const full = document.createElementNS(ns, 'rect');
    full.setAttribute('width', '100%'); full.setAttribute('height', '100%'); full.setAttribute('fill', 'white');
    mask.appendChild(full);
    for (const b of boxes) {
      const hole = document.createElementNS(ns, 'rect');
      hole.setAttribute('x', String(b.x)); hole.setAttribute('y', String(b.y));
      hole.setAttribute('width', String(b.w)); hole.setAttribute('height', String(b.h));
      hole.setAttribute('rx', '10'); hole.setAttribute('fill', 'black');
      mask.appendChild(hole);
    }
    const defs = document.createElementNS(ns, 'defs');
    defs.appendChild(mask);
    svg.appendChild(defs);
    const dim = document.createElementNS(ns, 'rect');
    dim.setAttribute('width', '100%'); dim.setAttribute('height', '100%');
    dim.setAttribute('fill', style.dim); dim.setAttribute('mask', 'url(#__vdb_hl_mask)');
    svg.appendChild(dim);
    root.appendChild(svg);

    const frames: HTMLElement[] = [];
    for (const b of boxes) {
      const f = document.createElement('div');
      f.style.cssText = `position:absolute;left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;`
        + `border:3px solid ${style.color};border-radius:10px;box-sizing:border-box;`
        + `box-shadow:0 0 0 4px ${style.color}33,0 0 24px ${style.color}88;`
        + 'transform:scale(1.08);opacity:0;transition:transform .35s cubic-bezier(.2,.9,.3,1.2),opacity .25s ease';
      root.appendChild(f);
      frames.push(f);
    }

    let pill: HTMLElement | null = null;
    if (label && boxes.length) {
      const first = boxes.reduce((a, b) => (b.y < a.y ? b : a));
      pill = document.createElement('div');
      pill.textContent = label;
      pill.style.cssText = `position:absolute;background:${style.labelBg};color:#fff;`
        + 'font:600 15px/1.2 "Plus Jakarta Sans",system-ui,sans-serif;padding:8px 14px;border-radius:999px;'
        + `white-space:nowrap;box-shadow:0 6px 18px rgba(0,0,0,.25);border:2px solid ${style.color};`
        + 'opacity:0;transform:translateY(6px);transition:opacity .3s ease .12s,transform .3s ease .12s';
      root.appendChild(pill);
      document.body.appendChild(root);
      const pw = pill.offsetWidth;
      const ph = pill.offsetHeight;
      const above = first.y - ph - 12 > 8;
      const top = above ? first.y - ph - 12 : Math.min(vh - ph - 8, first.y + first.h + 12);
      const left = Math.min(Math.max(8, first.x), vw - pw - 8);
      pill.style.left = `${left}px`;
      pill.style.top = `${top}px`;
    } else {
      document.body.appendChild(root);
    }

    requestAnimationFrame(() => requestAnimationFrame(() => {
      svg.style.opacity = '1';
      for (const f of frames) { f.style.opacity = '1'; f.style.transform = 'scale(1)'; }
      if (pill) { pill.style.opacity = '1'; pill.style.transform = 'translateY(0)'; }
    }));
  }, { rects, label, pad, style });
}

// ── Execute a single step ──────────────────────────────────────────────────
async function executeStep(page: Page, step: FlowStep | SetupStep, variables: Record<string, string>, config: ProjectConfig): Promise<void> {
  const resolve = (val: string) => val.replace(/\$\{(\w+)\}/g, (_, k) => variables[k] ?? '');

  const locator = (sel: string, nth?: number) =>
    nth !== undefined ? page.locator(sel).nth(nth) : page.locator(sel).first();

  switch (step.action) {
    case 'navigate': {
      const url = resolve(step.value!);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      console.log(`   📍 ${page.url()}`);
      break;
    }
    case 'fill': {
      const flowStep = step as FlowStep;
      await locator(step.selector!, flowStep.nth).waitFor({ timeout: 8000 });
      await locator(step.selector!, flowStep.nth).fill(resolve(step.value!));
      break;
    }
    case 'click': {
      const flowStep = step as FlowStep;
      await locator(step.selector!, flowStep.nth).waitFor({ timeout: 8000 });
      await locator(step.selector!, flowStep.nth).click();
      console.log(`   📍 ${page.url()}`);
      break;
    }
    case 'wait_ms':
      await page.waitForTimeout(parseInt(step.value ?? '1000'));
      break;
    case 'wait':
      break;
    case 'mailpit_open': {
      // Shows the newest email to `email` and stores the link matching
      // `pattern` in the variable named by `value`.
      const flowStep = step as FlowStep;
      const mailpitUrl = config.mailpit_url ?? 'http://localhost:8025';
      const link = await openMailpitLink(page, mailpitUrl, resolve(flowStep.email!), flowStep.pattern ?? 'https?://');
      variables[flowStep.value ?? 'link'] = link;
      console.log(`   📬 ${flowStep.email} → $\{${flowStep.value ?? 'link'}} = ${link}`);
      break;
    }
    case 'select': {
      // Picks an <option> of a native <select> by value (or label).
      const flowStep = step as FlowStep;
      const el = locator(step.selector!, flowStep.nth);
      await el.waitFor({ timeout: 8000 });
      await el.selectOption(resolve(step.value!));
      break;
    }
    case 'draw': {
      // A signature-like stroke across a canvas, with the real mouse so it is
      // visible in the recording. The pause after mousedown lets pads that keep
      // "drawing" in React state commit it before the moves arrive.
      const flowStep = step as FlowStep;
      const el = locator(step.selector!, flowStep.nth);
      await el.waitFor({ timeout: 15000 });
      await el.scrollIntoViewIfNeeded();
      const box = await el.boundingBox();
      if (!box) throw new Error(`draw: ${step.selector} has no box`);
      const at = (fx: number, fy: number) => [box.x + box.width * fx, box.y + box.height * fy] as const;
      const path: Array<[number, number]> = [
        [0.18, 0.62], [0.24, 0.35], [0.30, 0.66], [0.36, 0.40], [0.42, 0.63],
        [0.50, 0.45], [0.56, 0.60], [0.64, 0.38], [0.70, 0.58], [0.80, 0.50],
      ];
      await page.mouse.move(...at(...path[0]), { steps: 10 });
      await page.mouse.down();
      await page.waitForTimeout(80);
      for (const p of path.slice(1)) await page.mouse.move(...at(...p), { steps: 6 });
      await page.mouse.up();
      break;
    }
    case 'eval': {
      // Runs a JS snippet in the page (value). For UI that only moves by
      // script, e.g. scrolling a document inside an iframe.
      await page.evaluate(resolve(step.value!));
      break;
    }
    case 'highlight': {
      // Frames the element(s) with a callout box and dims the rest. Stays on
      // screen through following `wait` steps; any other action clears it.
      const flowStep = step as FlowStep;
      const target = page.locator(step.selector!);
      await target.first().waitFor({ timeout: 8000 });
      const matches = flowStep.all ? await target.all() : [locator(step.selector!, flowStep.nth)];
      await matches[0].scrollIntoViewIfNeeded().catch(() => {});
      const rects = (await Promise.all(matches.map((m) => m.boundingBox()))).filter((r): r is Rect => !!r);
      if (flowStep.cursor !== false && rects.length) {
        // Just outside the left edge: pointing at the element without hovering
        // it, so the app's own tooltips don't open over the callout label.
        const r = rects[0];
        await page.mouse.move(Math.max(4, r.x - 18), r.y + r.height / 2, { steps: 18 });
      }
      await drawHighlight(page, rects, flowStep.label, flowStep.pad ?? 6);
      break;
    }
    case 'hover': {
      const flowStep = step as FlowStep;
      await locator(step.selector!, flowStep.nth).waitFor({ timeout: 8000 });
      await locator(step.selector!, flowStep.nth).hover();
      break;
    }
    case 'scroll': {
      // step.value: "down" | "up" | "<px>" (default 300px down)
      const amount = step.value === 'up' ? -400 : step.value === 'down' ? 400 : parseInt(step.value ?? '400', 10);
      if (step.selector) {
        const flowStep = step as FlowStep;
        await locator(step.selector, flowStep.nth).waitFor({ timeout: 5000 }).catch(() => {});
        await locator(step.selector, flowStep.nth).scrollIntoViewIfNeeded().catch(() => {});
      } else {
        await page.evaluate((y) => window.scrollBy({ top: y, behavior: 'smooth' }), amount);
      }
      break;
    }
    case 'mailpit_code': {
      const flowStep = step as FlowStep;
      const mailpitUrl = config.mailpit_url ?? 'http://localhost:8026';
      const email = flowStep.email ?? config.credentials.admin.email;
      console.log(`   📬 Extracting code from mailpit for ${email}...`);
      const code = await extractMailpitCode(mailpitUrl, email);
      const varName = flowStep.value ?? 'verification_code';
      variables[varName] = code;
      console.log(`   🔑 Code: ${code} → $\{${varName}}`);
      break;
    }
    case 'blur': {
      const flowStep = step as FlowStep;
      await locator(step.selector!, flowStep.nth).waitFor({ timeout: 8000 });
      await locator(step.selector!, flowStep.nth).press('Tab');
      break;
    }
    case 'type': {
      // Types character-by-character with delay — use when fill() doesn't trigger
      // input validation or masked fields that require real keyboard events.
      const flowStep = step as FlowStep;
      await locator(step.selector!, flowStep.nth).waitFor({ timeout: 8000 });
      await locator(step.selector!, flowStep.nth).click();
      await page.keyboard.type(resolve(step.value!), { delay: (step as FlowStep).delay ?? 200 });
      break;
    }
    case 'press': {
      // Presses a key (e.g. "Enter") in the given element, or on the page.
      if (step.selector) await locator(step.selector, (step as FlowStep).nth).press(step.value ?? 'Enter');
      else await page.keyboard.press(step.value ?? 'Enter');
      break;
    }
    case 'otp_fill': {
      // Fills a multi-input OTP component (e.g. 6 separate inputs) digit by digit.
      // Uses fill() on each nth input so React onChange fires correctly.
      const code = resolve(step.value!);
      const sel = step.selector ?? 'input[inputmode="numeric"]';
      const inputs = page.locator(sel);
      await inputs.first().waitFor({ timeout: 8000 });
      for (let i = 0; i < code.length; i++) {
        await inputs.nth(i).fill(code[i]);
        await page.waitForTimeout(150);
      }
      break;
    }
    case 'paste': {
      // Dispatches a ClipboardEvent — use for React controlled inputs that
      // listen to onPaste instead of onChange and ignore programmatic fill().
      const flowStep = step as FlowStep;
      const text = resolve(step.value!);
      await locator(step.selector!, flowStep.nth).waitFor({ timeout: 8000 });
      await locator(step.selector!, flowStep.nth).click();
      await page.evaluate(({ sel, text }: { sel: string; text: string }) => {
        const el = document.querySelector(sel) as HTMLInputElement | null;
        if (!el) return;
        el.focus();
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, { sel: step.selector!, text });
      break;
    }
    case 'upload': {
      // Sets files on a file input. value = absolute file path (supports ${var}).
      // Works on hidden inputs — Playwright sets the files directly, no OS dialog.
      const flowStep = step as FlowStep;
      const sel = step.selector ?? 'input[type="file"]';
      const filePath = resolve(step.value!);
      const input = locator(sel, flowStep.nth);
      await input.waitFor({ state: 'attached', timeout: 8000 });
      await input.setInputFiles(filePath);
      console.log(`   📎 Uploaded ${filePath}`);
      break;
    }
    case 'http': {
      // A request the recording makes on its own behalf, off-camera: emptying a
      // test inbox before it is filmed, clearing what the run created after.
      // The page is not involved, so nothing about it reaches the video.
      const method = (step.method ?? 'GET').toUpperCase();
      const url = resolve(step.value!);
      try {
        const res = await fetch(url, {
          method,
          ...(step.body ? { headers: { 'Content-Type': 'application/json' }, body: resolve(step.body) } : {}),
        });
        console.log(`   🌐 ${method} ${url} → ${res.status}`);
      } catch (error) {
        // Housekeeping, not the point of the flow: say so and carry on rather
        // than lose a recording to a service that happens to be down.
        console.warn(`   ⚠️  ${method} ${url} failed: ${error instanceof Error ? error.message : error}`);
      }
      break;
    }
    case 'screenshot':
      break;
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const flowPath = process.argv[2];
  if (!flowPath) {
    console.error('Usage: tsx src/generate-video.ts <flow.json|flow.enriched.json>');
    process.exit(1);
  }

  const flow = JSON.parse(fs.readFileSync(flowPath, 'utf-8')) as Flow;
  const lang = detectLangFromFlow(flowPath);
  const root = projectRootFromFlow(flowPath);
  const paths = projectPaths(root, flow.output_name, lang);
  const configPath = paths.config;
  if (!fs.existsSync(configPath)) throw new Error(`config.json not found: ${configPath}`);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as ProjectConfig;
  const rawDir = paths.raw!;
  fs.mkdirSync(rawDir, { recursive: true });

  const showCursor = flow.show_cursor !== false; // default true
  console.log(`🎬 "${flow.title}" [${flow.project ?? path.basename(path.dirname(root))}]`);
  console.log(`   Viewport: ${flow.viewport.width}x${flow.viewport.height}`);
  console.log(`   Steps: ${flow.steps.length}${flow.use_setup_login ? ' (+ auto-login)' : ''}${showCursor ? '' : ' (cursor hidden)'}`);

  const variables: Record<string, string> = {};
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });

  /** A flows folder name (`es`, `es_mx`) as the locale a browser would send. */
  function localeFor(code: string): string {
    const [language, region] = code.split(/[-_]/);
    return region ? `${language.toLowerCase()}-${region.toUpperCase()}` : language.toLowerCase();
  }

  // The recording browser should look like one belonging to the audience the
  // narration is for. Playwright otherwise asks for `en-US`, and an app that
  // negotiates language off that header will serve English pages to a viewer
  // being spoken to in another language -- which is most visible on the screens
  // seen while signed out, where there is no saved preference to override it.
  const flowLocale = flow.locale ?? (lang ? localeFor(lang) : undefined);

  const context = await browser.newContext({
    viewport: flow.viewport,
    recordVideo: { dir: rawDir, size: flow.viewport },
    ...(flowLocale ? { locale: flowLocale } : {}),
  });
  // Seed localStorage before any page script runs: UI language, dismissed
  // banners/toasts, onboarding flags -- state a real user would already have.
  if (flow.local_storage && Object.keys(flow.local_storage).length) {
    await context.addInitScript((entries: Record<string, string>) => {
      try { for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v); } catch { /* opaque origin */ }
    }, flow.local_storage);
  }
  const page = await context.newPage();
  // The recording starts with the page, not with setup: trim from here or the video leads the narration.
  const videoStart = Date.now();
  if (showCursor) {
    // Inject AFTER each navigation completes (load event), instead of via
    // addInitScript. addInitScript runs too early (document.body is null) and
    // its pageerror has been observed to break Inertia's X-Inertia-Location
    // redirect handling on the login flow.
    page.on('load', async () => {
      try {
        await page.evaluate(CURSOR_SCRIPT);
      } catch { /* page may be navigating; cursor will inject on next load */ }
    });
  }

  // ── Phase 1: Setup (recorded fast, no narration) ─────────────────────────
  const setupStart = Date.now();

  if (flow.use_setup_login) {
    const { email, password } = config.setup_login;
    console.log(`\n🔐 Setup: logging in as ${email}...`);
    await page.goto(`${config.base_url}/login`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.locator('#email').fill(email);
    await page.waitForTimeout(150);
    await page.locator('#password').fill(password);
    await page.waitForTimeout(150);
    const submitBtn = page.locator('button[type=submit]');
    if (await submitBtn.count()) {
      await submitBtn.first().click();
    } else {
      // Fallback for forms whose submit button has no type=submit
      await page.locator('#password').press('Enter');
    }
    await page.waitForURL((url) => !url.pathname.endsWith('/login'), { timeout: 12000 }).catch(() => {
      console.warn(`   ⚠️  Login redirect timeout, current URL: ${page.url()}`);
    });
    await page.waitForTimeout(800);
    console.log(`   ✅ Logged in → ${page.url()}`);
  }

  for (const step of flow.setup ?? []) {
    await executeStep(page, step, variables, config);
    await page.waitForTimeout(300);
  }

  // Pre-warm: if the first recorded step is a navigate, do it now during setup
  // so the video starts on the destination page (avoids the initial blank/white frame
  // with cursor showing while Playwright finishes the first goto).
  const firstStep = flow.steps[0];
  if (firstStep?.action === 'navigate' && firstStep?.value) {
    try {
      await page.goto(firstStep.value, { waitUntil: 'domcontentloaded', timeout: 15000 });
      if (firstStep.wait_for) {
        await page.locator(firstStep.wait_for).first().waitFor({ timeout: 8000 }).catch(() => {});
      }
      await page.waitForTimeout(800);
    } catch { /* ignore — Phase 2 will retry */ }
  } else {
    // No initial navigate — still wait a moment so the recording isn't on a blank canvas
    await page.waitForTimeout(800);
  }

  const setupDurationMs = Date.now() - setupStart;
  if (setupDurationMs > 500) {
    // Store trim point so assemble.ts can cut the setup section (login + pre-warm)
    flow.trim_start_ms = setupDurationMs;
    console.log(`   ✂️  Setup took ${(setupDurationMs / 1000).toFixed(1)}s → trim_start_ms stored`);
  }

  // ── Phase 2: Recorded tutorial steps (measure ACTUAL timing) ────────────
  // We measure real elapsed time for each step so audio_start_ms values
  // reflect the actual video timestamps, not the assumed action_ms values.
  // Sync marker: a 6x6 magenta square in the top-left corner for 300 ms, drawn at the instant
  // narration time zero is measured from. Post-production finds its first frame and trims there,
  // instead of trusting wall-clock setup time (which drifted ~1.5 s from the file's timeline).
  await page.evaluate(() => {
    const d = document.createElement('div');
    d.id = '__vdb_sync';
    d.style.cssText = 'position:fixed;left:0;top:0;width:6px;height:6px;background:#ff00ff;z-index:2147483647;pointer-events:none';
    document.body.appendChild(d);
    setTimeout(() => d.remove(), 300);
  }).catch(() => {});
  flow.sync_marker = true;
  const recordingStart = Date.now();
  // trim_start_ms is already accounted for — recording cursor starts at 0
  // (setup already happened; we measure from here)
  let actualCursor = 0; // ms elapsed inside the tutorial (after setup)
  const totalSteps = flow.steps.length;

  for (const [stepIdx, step] of flow.steps.entries()) {
    const stepNum = stepIdx + 1;
    const pct = Math.round((stepNum / totalSteps) * 100);
    console.log(`\n▶  [${stepNum}/${totalSteps}] (${pct}%) [${step.id}] ${step.action}${step.value ? ` → ${step.value.slice(0, 60)}` : ''}`);

    const stepStart = Date.now();
    // Where this step starts in the trimmed video -- lets post-production speed up
    // or cut a long wait (a model thinking) without re-recording.
    step.video_start_ms = actualCursor;

    // A highlight lingers through narration-only `wait` steps; anything that
    // acts on the page (or draws a new highlight) takes it down first.
    if (step.action !== 'wait') await clearHighlight(page);

    await executeStep(page, step, variables, config);

    if (step.wait_for_url) {
      await page.waitForURL(`**${step.wait_for_url}`, { timeout: 12000 }).catch(() => {
        console.warn(`   ⚠️  Expected URL "${step.wait_for_url}", got: ${page.url()}`);
      });
    }
    if (step.wait_for) {
      await page.locator(step.wait_for).first().waitFor({ timeout: step.wait_timeout_ms ?? 10000 }).catch(() => {
        console.warn(`   ⚠️  wait_for not found: ${step.wait_for}`);
      });
    }
    if (step.wait_for_gone) {
      // e.g. a streaming/typing indicator: wait until the answer has finished.
      // First let it show up (a turn can take a moment to start), then wait for it to go.
      await page.locator(step.wait_for_gone).first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
      await page.locator(step.wait_for_gone).first().waitFor({ state: 'hidden', timeout: step.wait_timeout_ms ?? 60000 }).catch(() => {
        console.warn(`   ⚠️  wait_for_gone still visible: ${step.wait_for_gone}`);
      });
    }
    step.action_end_ms = actualCursor + (Date.now() - stepStart);

    await page.waitForTimeout(step.action_ms);

    // Measure actual DOM operation + action_ms wait elapsed
    const actionActualMs = Date.now() - stepStart;
    actualCursor += actionActualMs;

    // Store the measured audio_start_ms (overrides generate-audio.ts estimate)
    step.audio_start_ms = actualCursor;

    const narrationMs = (step.audio_duration_ms ?? 0) + (step.narration ? 220 : 0);
    if (narrationMs > 0) {
      console.log(`   ⏸  ${(narrationMs / 1000).toFixed(1)}s narration pause`);
      await page.waitForTimeout(narrationMs);
      actualCursor += narrationMs;
    }

    if (step.narration) {
      console.log(`   📍 audio_start_ms=${step.audio_start_ms}ms (action actual: ${actionActualMs}ms, was ${step.action_ms}ms)`);
    }

    if (step.wait_for_url) {
      console.log(`   📍 ${page.url()}`);
    }
  }

  const videoPath = await page.video()?.path();
  // Wall-clock span the recording should cover; post-production compares it with the real
  // file length to find how late the video file actually started.
  flow.video_wall_ms = Date.now() - videoStart;
  await context.close();
  await browser.close();

  const expectedVideo = path.join(rawDir, `${flow.output_name}.webm`);
  if (videoPath && videoPath !== expectedVideo) {
    fs.renameSync(videoPath, expectedVideo);
  }

  // Update enriched JSON with REAL measured audio_start_ms values + trim
  const enrichedPath = flowPath.endsWith('.enriched.json') ? flowPath : flowPath.replace('.json', '.enriched.json');
  if (fs.existsSync(enrichedPath)) {
    const enriched = JSON.parse(fs.readFileSync(enrichedPath, 'utf-8')) as Flow;
    if (flow.trim_start_ms) enriched.trim_start_ms = flow.trim_start_ms;
    if (flow.video_wall_ms) enriched.video_wall_ms = flow.video_wall_ms;
    enriched.setup_offset_ms = setupStart - videoStart;
    if (flow.sync_marker) enriched.sync_marker = true;
    // Sync measured audio_start_ms back to enriched steps
    for (const measured of flow.steps) {
      const target = enriched.steps.find(s => s.id === measured.id);
      if (target && measured.audio_start_ms !== undefined) {
        target.audio_start_ms = measured.audio_start_ms;
        target.video_start_ms = measured.video_start_ms;
        target.action_end_ms = measured.action_end_ms;
      }
    }
    fs.writeFileSync(enrichedPath, JSON.stringify(enriched, null, 2));
    console.log(`\n   ✅ Updated audio_start_ms in enriched.json (measured timings)`);
  }

  console.log(`\n✅ Video recorded: ${expectedVideo}`);
}

main().catch((err: unknown) => { console.error(err); process.exit(1); });
