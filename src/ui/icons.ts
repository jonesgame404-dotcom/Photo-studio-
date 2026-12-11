const PATHS: Record<string, string> = {
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  inspect: '<path d="M6 3l12 9-5.5 1.2L15 19l-2.5 1.3-2.5-5.8L6 17V3z"/>',
  roads: '<path d="M7 3L4 21M17 3l3 18M12 4v3M12 10.5v3M12 17v3"/>',
  zones: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>',
  build: '<path d="M3 21h18M5 21V9l5 3V9l5 3V5h4v16"/><path d="M8 16h2M13 16h2"/>',
  infra: '<path d="M12 3v18M7 7h10M8.5 11h7M8 21l4-14 4 14"/><path d="M4 9l3-2M20 9l-3-2"/>',
  transit: '<rect x="5" y="3" width="14" height="14" rx="3"/><path d="M5 10h14M8 21l2-4M16 21l-2-4"/><circle cx="9" cy="13.5" r=".8"/><circle cx="15" cy="13.5" r=".8"/>',
  terrain: '<path d="M3 18l6-9 4 6 3-4 5 7H3z"/><circle cx="17" cy="6" r="2"/>',
  areas: '<path d="M3 9V4h5M16 4h5v5M21 15v5h-5M8 20H3v-5"/><rect x="8" y="8" width="8" height="8" rx="1"/>',
  bulldoze: '<path d="M3 17h11l4-6-3-3-4 6"/><path d="M6 17v3h9v-3M15 8l3-3 3 3-3 3"/>',
  overlays: '<path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 12l9 5 9-5M3 16l9 5 9-5"/>',
  economy: '<circle cx="12" cy="12" r="9"/><path d="M15 8.5c-.7-.7-1.7-1-3-1-1.8 0-3 .9-3 2.3 0 3.4 6 1.6 6 4.7 0 1.4-1.2 2.4-3 2.4-1.3 0-2.4-.4-3.1-1.2M12 5.5v13"/>',
  people: '<circle cx="9" cy="8" r="3"/><path d="M3.5 20c.6-3.6 2.6-5.5 5.5-5.5s4.9 1.9 5.5 5.5"/><circle cx="16.5" cy="9" r="2.3"/><path d="M15.5 14.8c2.6.2 4.2 1.9 4.8 4.7"/>',
  happiness: '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5c1 1.4 2.1 2 3.5 2s2.5-.6 3.5-2"/><circle cx="9" cy="9.5" r=".7" fill="currentColor"/><circle cx="15" cy="9.5" r=".7" fill="currentColor"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  play: '<path d="M7 4l13 8-13 8V4z"/>',
  ff1: '<path d="M4 5l8 7-8 7V5zM13 5l8 7-8 7V5z"/>',
  ff2: '<path d="M3 6l6 6-6 6V6zM10 6l6 6-6 6V6zM17 6l5 6-5 6V6z"/>',
  undo: '<path d="M9 6L4 11l5 5"/><path d="M4 11h10a6 6 0 016 6v1"/>',
  redo: '<path d="M15 6l5 5-5 5"/><path d="M20 11H10a6 6 0 00-6 6v1"/>',
  bell: '<path d="M6 9a6 6 0 0112 0c0 5 2 6 2 6H4s2-1 2-6M10 19a2.2 2.2 0 004 0"/>',
  save: '<path d="M5 3h12l4 4v14H3V3h2z"/><path d="M7 3v6h9V3M7 21v-7h10v7"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 00-.1-1.2l2-1.5-2-3.4-2.4 1a7 7 0 00-2-1.2L14 3h-4l-.5 2.7a7 7 0 00-2 1.2l-2.4-1-2 3.4 2 1.5A7 7 0 005 12a7 7 0 00.1 1.2l-2 1.5 2 3.4 2.4-1a7 7 0 002 1.2L10 21h4l.5-2.7a7 7 0 002-1.2l2.4 1 2-3.4-2-1.5A7 7 0 0019 12z"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  warning: '<path d="M12 3L2.5 20h19L12 3z"/><path d="M12 9v5M12 17h.01"/>',
  target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  rotate: '<path d="M20 11a8 8 0 10-2.3 6.3"/><path d="M20 5v6h-6"/>',
  finish: '<path d="M5 4v16M5 5h13l-3 4 3 4H5"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.6 2.6 0 115 1c-.6 1.2-2.5 1.6-2.5 3.2M12 17h.01"/>',
  map: '<path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3V6z"/><path d="M9 3v15M15 6v15"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M4 16v4h16v-4"/>',
  download: '<path d="M12 4v12M7 11l5 5 5-5M4 16v4h16v-4"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6"/>',
  chart: '<path d="M4 20V4M4 20h16"/><path d="M8 16v-5M12 16V7M16 16v-8M20 16V5"/>',
};

export function icon(name: keyof typeof PATHS | string, size = 18): string {
  const d = PATHS[name] ?? PATHS.help;
  return `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
}

export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
