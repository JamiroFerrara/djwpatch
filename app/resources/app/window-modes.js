// window-modes.js - pure geometry for the "Waveforms only" window mode (main.js applies it; no Electron here).
//
// The app window has TWO homes, one per mode: the full app (cfg.bounds) and the waveforms-only window
// (cfg.wavesBounds). Each toggle captures the window into the mode it leaves and restores the other mode's
// remembered bounds. The FIRST entry into waveforms-only has nothing remembered, so the window "evaporates in
// place": it becomes exactly the rectangle the waveform lanes already occupy on screen, so the lanes do not
// move or change scale - only the chrome around them disappears. Everything is clamped to the work area of the
// display the window is on, so a home remembered on a monitor that is gone still lands on screen.
//
// Shapes: saved bounds are {x,y,w,h} (window.json, same as cfg.bounds); rects are Electron's {x,y,width,height}.

export const WAVES_MIN = { w: 200, h: 40 };   // the waveforms-only window's floor (the full app's is 340 x 160): a strip you can tuck under another window and forget - not 0, the lanes still have to read

export const toRect = (b) => ({ x: b.x, y: b.y, width: b.w, height: b.h });
export const toSaved = (r) => ({ x: r.x, y: r.y, w: r.width, h: r.height });

// The lanes' on-screen rectangle: the window's CONTENT origin plus the stage's rect inside the page (CSS px, which are
// DIPs in Electron, the same unit the content bounds use). Rounded to whole pixels; never smaller than 1x1.
export function evaporateRect(contentBounds, stage) {
  return {
    x: Math.round(contentBounds.x + (stage.left || 0)),
    y: Math.round(contentBounds.y + (stage.top || 0)),
    width: Math.max(1, Math.round(stage.width || 0)),
    height: Math.max(1, Math.round(stage.height || 0)),
  };
}

// Keep the whole window inside `area` ({x,y,width,height}, a display work area): a rect larger than the area shrinks
// to it, one hanging off an edge slides back in, and the size never drops under minW x minH (which wins over the area
// if the area itself is smaller - a tiny display still gets a usable window, off-screen by the difference).
export function clampToArea(r, area, minW, minH) {
  const width = Math.max(minW, Math.min(r.width, area.width));
  const height = Math.max(minH, Math.min(r.height, area.height));
  const x = Math.max(area.x, Math.min(r.x, area.x + area.width - width));
  const y = Math.max(area.y, Math.min(r.y, area.y + area.height - height));
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}
