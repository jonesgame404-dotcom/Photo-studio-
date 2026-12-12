export type DragIntent = 'tool' | 'pan';

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface TapInfo extends ScreenPoint {
  button: number;
  pointerType: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  doubleTap: boolean;
}

export interface StrokeInfo extends ScreenPoint {
  startX: number;
  startY: number;
  shiftKey: boolean;
  pointerType: string;
}

export interface InputCallbacks {
  /** Decides whether primary drag draws with the active tool or pans the camera. */
  dragIntent(): DragIntent;
  /** True when a modal dialog owns input (keyboard shortcuts suppressed). */
  isModalOpen(): boolean;
  onTap(info: TapInfo): void;
  onSecondaryTap(info: TapInfo): void;
  onDoubleTap(info: TapInfo): void;
  onLongPress?(info: TapInfo): void;
  onHover(p: ScreenPoint | null): void;
  onStrokeStart(info: StrokeInfo): void;
  onStrokeMove(info: StrokeInfo): void;
  onStrokeEnd(info: StrokeInfo): void;
  onStrokeCancel(): void;
  onPan(dxPx: number, dyPx: number): void;
  onRotate(dxPx: number, dyPx: number): void;
  onZoom(factor: number, anchor: ScreenPoint): void;
  onAction(action: InputAction): void;
}

export type InputAction =
  | 'pause'
  | 'speed-1' | 'speed-2' | 'speed-3' | 'speed-4'
  | 'undo' | 'redo'
  | 'cancel'
  | 'demolish-selected'
  | 'rotate-building-cw' | 'rotate-building-ccw'
  | 'focus-selection' | 'focus-city'
  | 'toggle-grid' | 'toggle-zones' | 'toggle-cinematic' | 'toggle-minimap'
  | 'elev-up' | 'elev-down'
  | 'finish-chain'
  | 'help'
  | 'quick-save' | 'quick-load'
  | 'model-copy' | 'model-paste' | 'model-duplicate';

interface TrackedPointer {
  id: number;
  pointerType: string;
  button: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  startTime: number;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
}

type Gesture = 'none' | 'longpress' | 'pending' | 'stroke' | 'pan' | 'rotate' | 'pinch' | 'pinch-ended-wait';

const TAP_SLOP_PX = 9;
const TAP_MAX_MS = 500;
const DOUBLE_TAP_MS = 320;
const DOUBLE_TAP_DIST = 26;
const LONG_PRESS_MS = 480;

/**
 * Unified mouse / touch / pen / keyboard router.
 *
 * Rules that prevent touch mis-spends:
 * - A primary press only becomes a tool stroke after crossing TAP_SLOP_PX; otherwise it is a tap on release.
 * - Adding a second touch cancels any pending/active tool stroke BEFORE entering pinch/pan/twist.
 * - With dragIntent()==='pan' (Inspect), one-finger / left-drag pans, right-drag rotates, middle-drag pans.
 * - Two-finger drag pans, pinch zooms about the centroid, twist rotates.
 */
export class InputRouter {
  private pointers = new Map<number, TrackedPointer>();
  private gesture: Gesture = 'none';
  private lastPinchDist = 0;
  private lastPinchAngle = 0;
  private lastCentroid: ScreenPoint = { x: 0, y: 0 };
  private lastTapTime = 0;
  private lastTapX = 0;
  private lastTapY = 0;
  private keys = new Set<string>();
  private rotateKeyAccum = 0;
  private disposed = false;
  private longPressTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private element: HTMLElement,
    private cb: InputCallbacks,
  ) {
    element.style.touchAction = 'none';
    element.addEventListener('pointerdown', this.onPointerDown);
    element.addEventListener('pointermove', this.onPointerMove);
    element.addEventListener('pointerup', this.onPointerUp);
    element.addEventListener('pointercancel', this.onPointerCancel);
    element.addEventListener('pointerleave', this.onPointerLeave);
    element.addEventListener('wheel', this.onWheel, { passive: false });
    element.addEventListener('contextmenu', this.onContextMenu);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
  }

  /** Continuous camera movement from held keys; call once per rAF. */
  update(dt: number): void {
    if (this.cb.isModalOpen() || this.keys.size === 0) return;
    let fx = 0, fy = 0;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) fx -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) fx += 1;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) fy -= 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) fy += 1;
    if (fx || fy) {
      const l = Math.hypot(fx, fy) || 1;
      const speed = (this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') ? 1300 : 650) * dt;
      this.cb.onPan((-fx / l) * speed, (-fy / l) * speed);
    }
    let rot = 0;
    if (this.keys.has('KeyQ')) rot -= 1;
    if (this.keys.has('KeyE')) rot += 1;
    if (rot) this.cb.onRotate(rot * 160 * dt, 0);
    void this.rotateKeyAccum;
  }

  private clearLongPress(): void {
    if (this.longPressTimer !== null) { clearTimeout(this.longPressTimer); this.longPressTimer = null; }
  }

  private local(e: { clientX: number; clientY: number }): ScreenPoint {
    const r = this.element.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    try { this.element.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
    const p = this.local(e);
    this.pointers.set(e.pointerId, {
      id: e.pointerId,
      pointerType: e.pointerType,
      button: e.button,
      startX: p.x, startY: p.y, x: p.x, y: p.y,
      startTime: performance.now(),
      shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey || e.metaKey,
    });

    if (this.pointers.size >= 2) {
      this.clearLongPress();
      if (this.gesture === 'stroke') this.cb.onStrokeCancel();
      this.gesture = 'pinch';
      this.initPinch();
      e.preventDefault();
      return;
    }

    this.gesture = 'pending';
    if (e.pointerType !== 'mouse' && e.button === 0 && this.cb.onLongPress) {
      this.clearLongPress();
      this.longPressTimer = setTimeout(() => {
        this.longPressTimer = null;
        if (this.disposed || this.gesture !== 'pending' || this.pointers.size !== 1 || this.cb.isModalOpen()) return;
        const t = this.pointers.get(e.pointerId);
        if (!t) return;
        this.gesture = 'longpress';
        this.cb.onLongPress!({ x: t.x, y: t.y, button: 0, pointerType: t.pointerType, shiftKey: t.shiftKey, altKey: t.altKey, ctrlKey: t.ctrlKey, doubleTap: false });
      }, LONG_PRESS_MS);
    }
    if (e.pointerType === 'mouse' && e.button === 2) this.gesture = 'rotate';
    else if (e.pointerType === 'mouse' && e.button === 1) { this.gesture = 'pan'; e.preventDefault(); }
  };

  private onPointerMove = (e: PointerEvent): void => {
    const p = this.local(e);
    const t = this.pointers.get(e.pointerId);
    if (!t) {
      if (e.pointerType === 'mouse') this.cb.onHover(p);
      return;
    }
    const prevX = t.x, prevY = t.y;
    t.x = p.x; t.y = p.y;
    t.shiftKey = e.shiftKey;

    if (this.gesture === 'pinch' && this.pointers.size >= 2) {
      this.updatePinch();
      e.preventDefault();
      return;
    }

    const totalDx = p.x - t.startX;
    const totalDy = p.y - t.startY;
    const moved = Math.hypot(totalDx, totalDy);

    if (this.gesture === 'pending') {
      if (moved < TAP_SLOP_PX) {
        if (t.pointerType === 'mouse') this.cb.onHover(p);
        return;
      }
      this.clearLongPress();
      const altPan = t.altKey || t.ctrlKey;
      if (this.cb.dragIntent() === 'tool' && !altPan && t.button === 0) {
        this.gesture = 'stroke';
        this.cb.onStrokeStart({ x: t.startX, y: t.startY, startX: t.startX, startY: t.startY, shiftKey: t.shiftKey, pointerType: t.pointerType });
      } else {
        this.gesture = 'pan';
      }
    }

    if (this.gesture === 'stroke') {
      this.cb.onStrokeMove({ x: p.x, y: p.y, startX: t.startX, startY: t.startY, shiftKey: t.shiftKey, pointerType: t.pointerType });
    } else if (this.gesture === 'pan') {
      this.cb.onPan(p.x - prevX, p.y - prevY);
    } else if (this.gesture === 'rotate') {
      this.cb.onRotate(p.x - prevX, p.y - prevY);
    }
  };

  private onPointerUp = (e: PointerEvent): void => {
    const t = this.pointers.get(e.pointerId);
    if (!t) return;
    const p = this.local(e);
    const wasGesture = this.gesture;
    this.clearLongPress();
    this.pointers.delete(e.pointerId);
    try { this.element.releasePointerCapture(e.pointerId); } catch { /* noop */ }

    if (wasGesture === 'pinch') {
      if (this.pointers.size === 0) this.gesture = 'none';
      else this.gesture = 'pinch-ended-wait'; // remaining finger must lift; never turns into accidental tap/stroke
      return;
    }
    if (wasGesture === 'pinch-ended-wait') {
      if (this.pointers.size === 0) this.gesture = 'none';
      return;
    }

    if (wasGesture === 'stroke') {
      this.cb.onStrokeEnd({ x: p.x, y: p.y, startX: t.startX, startY: t.startY, shiftKey: e.shiftKey || t.shiftKey, pointerType: t.pointerType });
    } else if (wasGesture === 'pending') {
      const dt = performance.now() - t.startTime;
      const moved = Math.hypot(p.x - t.startX, p.y - t.startY);
      if (dt <= TAP_MAX_MS && moved < TAP_SLOP_PX) {
        const now = performance.now();
        const isDouble = now - this.lastTapTime < DOUBLE_TAP_MS && Math.hypot(p.x - this.lastTapX, p.y - this.lastTapY) < DOUBLE_TAP_DIST;
        const info: TapInfo = {
          x: p.x, y: p.y, button: t.button, pointerType: t.pointerType,
          shiftKey: e.shiftKey || t.shiftKey, altKey: t.altKey, ctrlKey: t.ctrlKey, doubleTap: isDouble,
        };
        if (t.button === 2) this.cb.onSecondaryTap(info);
        else {
          if (isDouble) this.cb.onDoubleTap(info);
          else this.cb.onTap(info);
          this.lastTapTime = now; this.lastTapX = p.x; this.lastTapY = p.y;
        }
      }
    } else if (wasGesture === 'rotate' && t.button === 2) {
      const moved = Math.hypot(p.x - t.startX, p.y - t.startY);
      if (moved < TAP_SLOP_PX && performance.now() - t.startTime <= TAP_MAX_MS) {
        this.cb.onSecondaryTap({ x: p.x, y: p.y, button: 2, pointerType: t.pointerType, shiftKey: e.shiftKey, altKey: t.altKey, ctrlKey: t.ctrlKey, doubleTap: false });
      }
    }
    if (this.pointers.size === 0) this.gesture = 'none';
  };

  private onPointerCancel = (e: PointerEvent): void => {
    this.clearLongPress();
    if (this.gesture === 'stroke') this.cb.onStrokeCancel();
    this.pointers.delete(e.pointerId);
    if (this.pointers.size === 0) this.gesture = 'none';
    else if (this.gesture === 'pinch') this.gesture = 'pinch-ended-wait';
  };

  private onPointerLeave = (e: PointerEvent): void => {
    if (e.pointerType === 'mouse' && this.pointers.size === 0) this.cb.onHover(null);
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    const factor = Math.exp(Math.max(-160, Math.min(160, delta)) * 0.0014);
    this.cb.onZoom(factor, this.local(e));
  };

  private onContextMenu = (e: Event): void => { e.preventDefault(); };

  private initPinch(): void {
    const [a, b] = this.twoPointers();
    this.lastPinchDist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
    this.lastPinchAngle = Math.atan2(b.y - a.y, b.x - a.x);
    this.lastCentroid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  private updatePinch(): void {
    const [a, b] = this.twoPointers();
    const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    this.cb.onPan(cx - this.lastCentroid.x, cy - this.lastCentroid.y);
    if (Math.abs(dist - this.lastPinchDist) > 0.5) {
      this.cb.onZoom(this.lastPinchDist / dist, { x: cx, y: cy });
    }
    let da = ang - this.lastPinchAngle;
    if (da > Math.PI) da -= Math.PI * 2;
    if (da < -Math.PI) da += Math.PI * 2;
    if (Math.abs(da) > 0.012) this.cb.onRotate((-da / 0.006) * 0.6, 0);
    this.lastPinchDist = dist;
    this.lastPinchAngle = ang;
    this.lastCentroid = { x: cx, y: cy };
  }

  private twoPointers(): [TrackedPointer, TrackedPointer] {
    const it = this.pointers.values();
    return [it.next().value!, it.next().value!];
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
    if (e.key === 'Escape') {
      this.cb.onAction('cancel');
      e.preventDefault();
      return;
    }
    if (this.cb.isModalOpen()) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && (e.code === 'KeyZ' || e.code === 'KeyY')) {
      e.preventDefault();
      this.cb.onAction(e.code === 'KeyY' || e.shiftKey ? 'redo' : 'undo');
      return;
    }
    if (mod && e.code === 'KeyS') { e.preventDefault(); this.cb.onAction('quick-save'); return; }
    if (mod && e.code === 'KeyO') { e.preventDefault(); this.cb.onAction('quick-load'); return; }
    if (mod && e.code === 'KeyC') { e.preventDefault(); this.cb.onAction('model-copy'); return; }
    if (mod && e.code === 'KeyV') { e.preventDefault(); this.cb.onAction('model-paste'); return; }
    if (mod && e.code === 'KeyD') { e.preventDefault(); this.cb.onAction('model-duplicate'); return; }
    if (mod) return;

    this.keys.add(e.code);
    switch (e.code) {
      case 'Space': e.preventDefault(); if (!e.repeat) this.cb.onAction('pause'); break;
      case 'Digit1': case 'Numpad1': this.cb.onAction('speed-1'); break;
      case 'Digit2': case 'Numpad2': this.cb.onAction('speed-2'); break;
      case 'Digit3': case 'Numpad3': this.cb.onAction('speed-3'); break;
      case 'Digit4': case 'Numpad4': this.cb.onAction('speed-4'); break;
      case 'Delete': case 'Backspace': e.preventDefault(); if (!e.repeat) this.cb.onAction('demolish-selected'); break;
      case 'KeyF': if (!e.repeat) this.cb.onAction(e.shiftKey ? 'focus-city' : 'focus-selection'); break;
      case 'KeyG': if (!e.repeat) this.cb.onAction('toggle-grid'); break;
      case 'KeyV': if (!e.repeat) this.cb.onAction('toggle-zones'); break;
      case 'KeyC': if (!e.repeat) this.cb.onAction('toggle-cinematic'); break;
      case 'KeyM': if (!e.repeat) this.cb.onAction('toggle-minimap'); break;
      case 'KeyR': if (!e.repeat) this.cb.onAction('rotate-building-cw'); break;
      case 'KeyT': if (!e.repeat) this.cb.onAction('rotate-building-ccw'); break;
      case 'PageUp': case 'BracketRight': if (!e.repeat) this.cb.onAction('elev-up'); break;
      case 'PageDown': case 'BracketLeft': if (!e.repeat) this.cb.onAction('elev-down'); break;
      case 'Enter': case 'NumpadEnter': if (!e.repeat) this.cb.onAction('finish-chain'); break;
      case 'Equal': case 'NumpadAdd': this.cb.onZoom(0.85, this.center()); break;
      case 'Minus': case 'NumpadSubtract': this.cb.onZoom(1 / 0.85, this.center()); break;
      case 'Slash': case 'KeyH': if (!e.repeat && (e.code === 'KeyH' || e.shiftKey)) this.cb.onAction('help'); break;
      case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': e.preventDefault(); break;
      default: break;
    }
  };

  private onKeyUp = (e: KeyboardEvent): void => { this.keys.delete(e.code); };
  private onBlur = (): void => {
    this.clearLongPress();
    this.keys.clear();
    if (this.gesture === 'stroke') this.cb.onStrokeCancel();
    this.pointers.clear();
    this.gesture = 'none';
  };

  private center(): ScreenPoint {
    return { x: this.element.clientWidth / 2, y: this.element.clientHeight / 2 };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearLongPress();
    const el = this.element;
    el.removeEventListener('pointerdown', this.onPointerDown);
    el.removeEventListener('pointermove', this.onPointerMove);
    el.removeEventListener('pointerup', this.onPointerUp);
    el.removeEventListener('pointercancel', this.onPointerCancel);
    el.removeEventListener('pointerleave', this.onPointerLeave);
    el.removeEventListener('wheel', this.onWheel);
    el.removeEventListener('contextmenu', this.onContextMenu);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
  }
}
