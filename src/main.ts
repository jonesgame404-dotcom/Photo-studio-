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
    __cbpAndroidBack?: () => boolean;
    __cbpAndroidPause?: () => void;
  }
}

const appEl = document.getElementById('app');
const splash = document.getElementById('boot-splash');
const bootMsg = document.getElementById('boot-msg');

function showFatal(title: string, detail: string): void {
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

async function start(): Promise<void> {
  if (!appEl) return;
  // Probe WebGL support early for a clear message instead of a blank canvas.
  const probe = document.createElement('canvas');
  const gl = probe.getContext('webgl2') ?? probe.getContext('webgl');
  if (!gl) {
    showFatal('WebGL is unavailable in this browser.', 'Enable hardware acceleration (or WebGL / SwiftShader) and reload. City Builder Pro renders a real-time 3D city and cannot start without WebGL.');
    return;
  }
  gl.getExtension('WEBGL_lose_context')?.loseContext();

  try {
    const app = new AppController(appEl);
    window.__cbp = {
      app,
      ready: app.ready,
      diagnostics: () => app.diagnostics(),
      auditButtons: () => app.auditButtons(),
      isKnownAction,
      newGame: (cfg) => app.newGame(cfg),
    };
    await app.ready;
    window.__cbpAndroidBack = () => { app.handleBack(); return true; };
    window.__cbpAndroidPause = () => { void app.requestBackgroundSave(); };
    document.addEventListener('visibilitychange', () => { if (document.hidden) void app.requestBackgroundSave(); });
    // Render one frame before fading splash so first paint is never black.
    app.hud.update(true);
    requestAnimationFrame(() => {
      splash?.classList.add('done');
      window.setTimeout(() => { if (splash) splash.hidden = true; }, 400);
    });
  } catch (err) {
    console.error('[CBP] boot failed', err);
    showFatal('City Builder Pro could not start.', err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  }
}

window.addEventListener('unhandledrejection', (e) => {
  console.error('[CBP] unhandled rejection', e.reason);
});

void start();
