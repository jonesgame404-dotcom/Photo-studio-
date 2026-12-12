import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InputRouter, type InputCallbacks } from '../src/input/inputRouter';

class FakeElement {
  style: Record<string, string> = {};
  clientWidth = 800;
  clientHeight = 600;
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  addEventListener(type: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  dispatch(type: string, e: Record<string, unknown>): void {
    for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault: () => {}, ...e });
  }
  getBoundingClientRect(): { left: number; top: number } { return { left: 0, top: 0 }; }
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
}

function makeRouter() {
  const el = new FakeElement();
  const taps = vi.fn();
  const longPress = vi.fn();
  const strokes = vi.fn();
  const cb: InputCallbacks = {
    dragIntent: () => 'tool',
    isModalOpen: () => false,
    onTap: taps,
    onSecondaryTap: () => {},
    onDoubleTap: () => {},
    onLongPress: longPress,
    onHover: () => {},
    onStrokeStart: strokes,
    onStrokeMove: () => {},
    onStrokeEnd: () => {},
    onStrokeCancel: () => {},
    onPan: () => {},
    onRotate: () => {},
    onZoom: () => {},
    onAction: () => {},
  };
  const router = new InputRouter(el as unknown as HTMLElement, cb);
  return { el, router, taps, longPress, strokes };
}

describe('InputRouter touch long-press', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('fires a single long-press after 480ms and suppresses the release tap', () => {
    const { el, router, taps, longPress } = makeRouter();
    el.dispatch('pointerdown', { pointerId: 1, pointerType: 'touch', button: 0, clientX: 100, clientY: 120 });
    vi.advanceTimersByTime(300);
    expect(longPress).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(longPress).toHaveBeenCalledTimes(1);
    expect(longPress.mock.calls[0][0]).toMatchObject({ x: 100, y: 120, pointerType: 'touch' });
    el.dispatch('pointerup', { pointerId: 1, pointerType: 'touch', button: 0, clientX: 100, clientY: 120 });
    expect(taps).not.toHaveBeenCalled();
    router.dispose();
  });

  it('cancels long-press when the finger moves into a tool stroke or a second finger starts a pinch', () => {
    const a = makeRouter();
    a.el.dispatch('pointerdown', { pointerId: 1, pointerType: 'touch', button: 0, clientX: 100, clientY: 120 });
    a.el.dispatch('pointermove', { pointerId: 1, pointerType: 'touch', button: 0, clientX: 140, clientY: 120 });
    vi.advanceTimersByTime(600);
    expect(a.longPress).not.toHaveBeenCalled();
    expect(a.strokes).toHaveBeenCalledTimes(1);
    a.router.dispose();

    const b = makeRouter();
    b.el.dispatch('pointerdown', { pointerId: 1, pointerType: 'touch', button: 0, clientX: 100, clientY: 120 });
    b.el.dispatch('pointerdown', { pointerId: 2, pointerType: 'touch', button: 0, clientX: 220, clientY: 120 });
    vi.advanceTimersByTime(600);
    expect(b.longPress).not.toHaveBeenCalled();
    b.router.dispose();
  });
});
