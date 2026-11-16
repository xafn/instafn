/**
 * Carousel dot strips — shared detection.
 *
 * Instagram ships two dot markups and both are live in the wild:
 *
 *  1. Classic: a post-wide `._acnc` box holding one `._acnb` div per slide. The
 *     dots are inert (pointer-events:none) and the active one is marked only by
 *     an extra class, so it has to be found as the odd-one-out className.
 *
 *  2. Windowed (new): a small fixed-size clipping box (e.g. 50×6) whose inner
 *     rail holds one `<button aria-label="Go to slide N">` per slide and is
 *     translated horizontally, so only a handful of dots are visible at a time.
 *     Every dot is in the DOM regardless, the active one carries
 *     `aria-current="step"`, and the buttons are genuinely clickable.
 *
 * Callers work in terms of a "strip": the element that directly parents the
 * dots (`._acnc` for classic, the translated rail for windowed). Everything
 * else — dots, hit box, active index — comes from the helpers here so the two
 * markups stay interchangeable.
 */

const LEGACY_STRIP_SELECTOR = "._acnc";
const LEGACY_DOT_SELECTOR = "._acnb";
export const SLIDE_DOT_SELECTOR = 'button[aria-label^="Go to slide"]';

// A strip needs at least this many dots before we treat it as a carousel — one
// dot means an underscore-classed element that merely looks like a strip.
const MIN_DOTS = 2;

// When growing the hit box outward (see dotsHitRect), stop as soon as an
// ancestor is meaningfully taller than the dots themselves: past that point
// it's the post container, not the dot row.
const ROW_HEIGHT_SLACK_PX = 12;
const MAX_HIT_BOX_ANCESTORS = 3;
// …and never wider than a post can plausibly be, so a stray full-width thin
// wrapper can't turn the whole row of the page into a grab target.
const MAX_HIT_BOX_WIDTH_PX = 1000;

// ---------------------------------------------------------------------------
// Dots
// ---------------------------------------------------------------------------

/** The dot elements of a strip, in slide order. Empty if it isn't a strip. */
export function dotsOf(strip) {
  if (!strip?.querySelectorAll) return [];
  const legacy = strip.querySelectorAll(`:scope > ${LEGACY_DOT_SELECTOR}`);
  if (legacy.length) return Array.from(legacy);
  return Array.from(strip.querySelectorAll(`:scope > ${SLIDE_DOT_SELECTOR}`));
}

/** True if `strip` parents a navigable dot cluster (≥2 dots). */
export function isDotStrip(strip) {
  return dotsOf(strip).length >= MIN_DOTS;
}

/** The strip that owns `el`, if `el` is a dot or sits inside a strip. */
export function closestDotStrip(el) {
  if (!el?.closest) return null;

  const legacy = el.closest(LEGACY_STRIP_SELECTOR);
  if (legacy && isDotStrip(legacy)) return legacy;

  const rail = el.closest(SLIDE_DOT_SELECTOR)?.parentElement;
  if (rail && isDotStrip(rail)) return rail;

  return null;
}

/** Every navigable dot strip inside `scope`, both markups. */
export function findDotStrips(scope = document) {
  const strips = [];

  for (const el of scope.querySelectorAll(LEGACY_STRIP_SELECTOR)) {
    if (isDotStrip(el)) strips.push(el);
  }

  // Windowed strips have no stable class of their own, so collect them by way
  // of their dots (deduped — one rail parents many buttons).
  const rails = new Set();
  for (const dot of scope.querySelectorAll(SLIDE_DOT_SELECTOR)) {
    const rail = dot.parentElement;
    if (rail && !rails.has(rail) && isDotStrip(rail)) {
      rails.add(rail);
      strips.push(rail);
    }
  }

  return strips;
}

/** True if `node` contains a dot strip of either markup. */
export function containsDotStrip(node) {
  if (!node?.querySelector) return false;
  const legacy = node.querySelector(LEGACY_STRIP_SELECTOR);
  if (legacy && isDotStrip(legacy)) return true;
  const dot = node.querySelector(SLIDE_DOT_SELECTOR);
  return !!(dot?.parentElement && isDotStrip(dot.parentElement));
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/**
 * The dots' on-screen scale: `pitch` is the centre-to-centre distance between
 * adjacent dots (how far one slide travels on screen) and `centerY` their
 * vertical centre. Measured from the dots themselves, not the strip box, which
 * for the classic markup is as wide as the whole post.
 *
 * The windowed rail lays every dot out at a uniform pitch and only clips what's
 * visible, so measuring across all of them — including the off-window ones —
 * still gives the true per-slide pitch.
 */
export function measureDots(strip) {
  const dots = dotsOf(strip);
  if (dots.length < MIN_DOTS) return { pitch: 0, centerY: 0 };
  const first = dots[0].getBoundingClientRect();
  const last = dots[dots.length - 1].getBoundingClientRect();
  const firstCx = first.left + first.width / 2;
  const lastCx = last.left + last.width / 2;
  return {
    pitch: (lastCx - firstCx) / (dots.length - 1),
    centerY: first.top + first.height / 2,
  };
}

function intersect(a, b) {
  const left = Math.max(a.left, b.left);
  const right = Math.min(a.right, b.right);
  const top = Math.max(a.top, b.top);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right <= left || bottom <= top) return null;
  return { left, right, top, bottom, width: right - left, height: bottom - top };
}

/**
 * The grabbable box for a strip.
 *
 * The classic `._acnc` box already spans the post, which makes the (only a few
 * px tall) dot row comfortable to hit anywhere along its width. The windowed
 * rail is the opposite: it overflows its ~50px clipping window, so its own rect
 * is both too wide and offset by the translate. Clip it to the window, then
 * grow back outward through ancestors that are still just the dot row — which
 * lands on the same post-wide band the classic markup gives for free.
 */
export function dotsHitRect(strip) {
  let box = strip.getBoundingClientRect();

  const clip = strip.parentElement?.getBoundingClientRect();
  if (clip?.width && clip?.height) box = intersect(box, clip) || box;

  let el = strip.parentElement;
  for (let i = 0; el && i < MAX_HIT_BOX_ANCESTORS; i++, el = el.parentElement) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) break;
    if (r.height > box.height + ROW_HEIGHT_SLACK_PX) break; // no longer the dot row
    if (r.width > MAX_HIT_BOX_WIDTH_PX) break;
    if (r.width <= box.width) continue;
    box = {
      left: r.left,
      right: r.right,
      top: box.top,
      bottom: box.bottom,
      width: r.width,
      height: box.height,
    };
  }

  return box;
}

// ---------------------------------------------------------------------------
// Active slide
// ---------------------------------------------------------------------------

/**
 * Index of the dot marking the current slide, or -1.
 *
 * Windowed dots say so outright (`aria-current="step"`). Classic dots don't:
 * IG only gives the active one an extra class, so it's the single dot whose
 * className is unique among its siblings.
 */
export function activeDotIndex(strip) {
  const dots = dotsOf(strip);
  if (dots.length < MIN_DOTS) return -1;

  const marked = dots.findIndex((d) => d.getAttribute("aria-current") === "step");
  if (marked >= 0) return marked;

  const counts = {};
  dots.forEach((d) => (counts[d.className] = (counts[d.className] || 0) + 1));
  return dots.findIndex((d) => counts[d.className] === 1);
}
