import type { Terminal } from '@xterm/xterm';

/** The least a thumb is drawn, so a shallow scrollback does not shrink it to nothing. */
const leastThumb = 20;
/** How long the scrollbar stays up once the terminal stops scrolling. */
const restDelay = 5000;

/**
 * Draws the terminal's scrollbar over its grid, and shows it only while the terminal scrolls. xterm's own takes a strip
 * of the width for itself, and stays up for as long as the pointer is over the terminal. `replaying` tells when the
 * pane is redrawing its history, which nobody scrolled.
 */
export function drawScrollbar(term: Terminal, replaying: () => boolean) {
  const bar = document.createElement('div');
  bar.className = 'terminal-scrollbar';
  bar.dataset.wcScrollbar = '';
  const thumb = document.createElement('div');
  thumb.className = 'terminal-scrollbar-thumb';
  thumb.dataset.wcScrollbarThumb = '';
  bar.appendChild(thumb);
  // The viewport's native bar would take width the grid is sized for; the overlaid bar above replaces it.
  term.element!.querySelector('.xterm-viewport')?.setAttribute('data-wc-scrollbar-hidden', '');
  // Inside xterm's scrollable element, so a wheel over the scrollbar reaches xterm as one over the grid does.
  term.element!.querySelector('.xterm-scrollable-element')!.appendChild(bar);

  // The thumb covers the share of the scrollback the screen holds, and sits where the screen is within it.
  const place = () => {
    const { baseY, viewportY, length } = term.buffer.active;
    // Nothing to scroll through: a shell that has yet to fill a screen, or a full-screen program on the alternate one.
    bar.hidden = baseY === 0;
    if (bar.hidden) return;
    const height = bar.getBoundingClientRect().height;
    const size = Math.max(leastThumb, height * term.rows / length);
    thumb.style.height = `${size}px`;
    thumb.style.transform = `translateY(${(height - size) * viewportY / baseY}px)`;
  };

  let resting: ReturnType<typeof setTimeout> | undefined;
  /** Shows the scrollbar until the terminal rests. */
  const show = () => {
    bar.classList.add('scrolling');
    clearTimeout(resting);
    resting = setTimeout(() => bar.classList.remove('scrolling'), restDelay);
  };

  // A thumb held still is still being dragged, so it stays up for as long as the pointer is down on it.
  thumb.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    thumb.setPointerCapture(event.pointerId);
    clearTimeout(resting);
    bar.classList.add('dragging');
    const grab = event.clientY - thumb.getBoundingClientRect().top;
    const follow = (event: PointerEvent) => {
      const track = bar.getBoundingClientRect();
      const travel = track.height - thumb.getBoundingClientRect().height;
      if (travel > 0) term.scrollToLine(Math.round((event.clientY - grab - track.top) / travel * term.buffer.active.baseY));
    };
    const end = () => {
      thumb.removeEventListener('pointermove', follow);
      thumb.removeEventListener('pointerup', end);
      thumb.removeEventListener('pointercancel', end);
      bar.classList.remove('dragging');
      show();
    };
    thumb.addEventListener('pointermove', follow);
    thumb.addEventListener('pointerup', end);
    thumb.addEventListener('pointercancel', end);
  });
  // A press on the track pages toward it.
  bar.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target !== bar) return;
    term.scrollPages(event.clientY < thumb.getBoundingClientRect().top ? -1 : 1);
  });

  let active = term.buffer.active;
  const scrolled = term.onScroll(() => {
    // xterm reports a scroll when the active buffer changes as well, which moves nothing on screen: the thumb is placed
    // for the buffer now in front, and stays out of the way.
    if (term.buffer.active !== active) { active = term.buffer.active; place(); return; }
    if (replaying()) return;
    place();
    show();
  });
  // A resize moves no scroll position, so the thumb is placed here as well as when the terminal scrolls.
  const resized = term.onResize(place);
  return {
    dispose() {
      clearTimeout(resting);
      scrolled.dispose();
      resized.dispose();
      bar.remove();
    },
  };
}
