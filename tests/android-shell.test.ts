import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Structural regression guards for real on-device Android startup crashes.
 * - Vivo V2311 / Android 15 (SDK 35): PhoneWindow.getInsetsController() NPE'd because
 *   applyImmersive() ran BEFORE setContentView() (DecorView was still null).
 */
const root = process.cwd();
const java = (f: string) =>
  readFileSync(path.join(root, 'android/app/src/main/java/com/citybuilderpro/app', f), 'utf8');
const main = java('MainActivity.java');
const manifest = readFileSync(path.join(root, 'android/app/src/main/AndroidManifest.xml'), 'utf8');

function methodBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, `missing ${signature}`).toBeGreaterThanOrEqual(0);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced braces in ${signature}`);
}

describe('Android shell startup safety (OEM crash regressions)', () => {
  it('never applies immersive WindowInsets before setContentView() creates the DecorView', () => {
    const onCreate = methodBody(main, 'protected void onCreate(Bundle savedInstanceState)');
    const setContent = onCreate.indexOf('setContentView(');
    const immersive = onCreate.indexOf('applyImmersive();');
    expect(setContent).toBeGreaterThanOrEqual(0);
    expect(immersive).toBeGreaterThanOrEqual(0);
    expect(immersive, 'applyImmersive() must run AFTER setContentView()').toBeGreaterThan(setContent);
    // Re-applied post-attach so API 30+ View#getWindowInsetsController() is non-null.
    expect(onCreate).toContain('root.post(new Runnable() { @Override public void run() { applyImmersive(); } });');
  });

  it('applyImmersive() is null-safe, avoids Window#getInsetsController(), and never crashes startup', () => {
    const body = methodBody(main, 'private void applyImmersive()');
    expect(body).toContain('window.peekDecorView()');
    expect(body).toContain('decor.getWindowInsetsController()');
    expect(body, 'Window#getInsetsController() NPEs on Vivo SDK 35 when DecorView is null')
      .not.toContain('window.getInsetsController()');
    const codeOnly = body.replace(/\/\/[^\n]*/g, '').trim();
    expect(codeOnly.startsWith('try {')).toBe(true);
    expect(body).toContain('catch (Throwable');
  });

  it('installs the process-wide crash guard in Application and registers FaultActivity', () => {
    expect(manifest).toContain('android:name=".CityApp"');
    expect(manifest).toContain('android:name=".FaultActivity"');
    const app = java('CityApp.java');
    expect(app).toContain('Thread.setDefaultUncaughtExceptionHandler');
    expect(app.indexOf('installCrashGuard(this)')).toBeLessThan(app.indexOf('trace(this, "app-onCreate")'));
  });

  it('isolates API-26 RenderProcessGoneDetail behind an SDK-gated subclass', () => {
    const api26 = methodBody(main, 'private WebViewClient createClient()');
    expect(api26).toContain('Build.VERSION.SDK_INT >= 26');
    const base = methodBody(main, 'private class GameClient extends WebViewClient');
    expect(base).not.toContain('RenderProcessGoneDetail');
    expect(main).toContain('@android.annotation.TargetApi(26)');
  });
});
