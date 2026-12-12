import './styles.css';
import { AppController, isKnownAction } from './app/controller';
import type { NewGameConfig } from './sim/world/world';

declare global {
  interface Window {
    __cbp?: {
      app: AppController;
      ready: Promise<void>;
      diagnostics: () => Record<string, unknown>;
      auditButtons: () => Array<{ text: string; issue: string }>;
      isKnownAction: typeof isKnownAction;
      newGame: (cfg: NewGameConfig) => Promise<void>;
    };
    __cbpNativeToken?: () => string;
    __cbpAndroidBack?: () => boolean;
    __cbpAndroidPause?: () => void;
    __cbpAndroidTrimMemory?: (level: number) => void;
    /** ES5 boot guard installed inline in index.html (works even on very old WebViews). */
    __cbpBootDone?: () => void;
    __cbpBootError?: (title: string, detail: string) => void;
    __cbpVersion?: string;
  }
}

const appEl = document.getElementById('app');
const splash = document.getElementById('boot-splash');
const bootMsg = document.getElementById('boot-msg');

function showFatal(title: string, detail: string): void {
  if (window.__cbpBootError) {
    window.__cbpBootError(title, detail);
    return;
  }
  if (!splash || !bootMsg) return;
  splash.classList.remove('done');
  splash.hidden = false;
  const bar = splash.querySelector('.boot-bar');
  if (bar) bar.remove();
  bootMsg.innerHTML = '';
  const strong = document.createElement('strong');
  strong.textContent = title;
  const pre = document.createElement('div');
  pre.style.marginTop = '8px';
  pre.style.color = '#fca5a5';
  pre.textContent = detail;
  bootMsg.append(strong, pre);
}

function traceBoot(step: string): void {
  try {
    (window as unknown as { AndroidSaveBridge?: { trace?: (token: string, s: string) => void } })
      .AndroidSaveBridge?.trace?.(window.__cbpNativeToken?.() ?? '', step);
  } catch { /* diagnostics are best-effort */ }
}

async function start(): Promise<void> {
  if (!appEl) return;
  traceBoot('module-eval');
  // Three.js r180 requires WebGL2. Probe explicitly so unsupported WebViews get a clear fix.
  const probe = document.createElement('canvas');
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = probe.getContext('webgl2') as WebGL2RenderingContext | null;
  } catch (err) {
    showFatal('WebGL2 could not be initialized.', String(err));
    return;
  }
  if (!gl) {
    showFatal(
      'WebGL2 is unavailable on this device.',
      'City Builder Pro renders a real-time 3D city and needs WebGL2 (Chrome / Android System WebView 56+).\n'
      + 'On Android: update "Android System WebView" and Chrome in the Play Store, and keep hardware acceleration enabled.',
    );
    return;
  }
  traceBoot('webgl2-ok');
  gl.getExtension('WEBGL_lose_context')?.loseContext();

  try {
    traceBoot('controller-construct');
    const app = new AppController(appEl);
    traceBoot('controller-ready-wait');
    window.__cbp = {
      app,
      ready: app.ready,
      diagnostics: () => app.diagnostics(),
      auditButtons: () => app.auditButtons(),
      isKnownAction,
      newGame: (cfg) => app.newGame(cfg),
    };
    await app.ready;
    traceBoot('controller-ready');
    window.__cbpAndroidBack = () => { app.handleBack(); return true; };
    window.__cbpAndroidPause = () => { void app.requestBackgroundSave(); };
    // TRIM_MEMORY_RUNNING_CRITICAL (15) / UI_HIDDEN (20)+ -> aggressive LRU eviction.
    window.__cbpAndroidTrimMemory = (level) => { app.renderer.trimMemory(level >= 15); };
    document.addEventListener('visibilitychange', () => { if (document.hidden) void app.requestBackgroundSave(); });
    // Render one frame before fading splash so first paint is never black.
    app.hud.update(true);
    requestAnimationFrame(() => {
      window.__cbpBootDone?.();
      splash?.classList.add('done');
      window.setTimeout(() => { if (splash) splash.hidden = true; }, 400);
    });
  } catch (err) {
    console.error('[CBP] boot failed', err);
    const detail = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ''}` : String(err);
    showFatal('City Builder Pro could not start.', detail);
  }
}

void start();
