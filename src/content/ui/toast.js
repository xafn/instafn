/**
 * Reusable Toast/Tooltip Component
 *
 * Mirrors Instagram's own toaster: a blurred pill anchored to the bottom of the
 * viewport. Colours, type and motion come from Instagram's CSS custom
 * properties (with fallbacks) so the toast tracks their theme automatically.
 */

// A bare checkmark tick (no surrounding circle), stroked with currentColor so it
// inherits the toast's text colour. Pass it as `options.icon` to prefix a
// success toast — e.g. "Saved" downloads.
export const CHECK_ICON =
  '<svg aria-label="Done" role="img" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" width="18" height="18">' +
  '<polyline points="20 6 9 17 4 12"></polyline>' +
  "</svg>";

const STYLES = `
  .instafn-toaster {
    position: fixed;
    inset-inline: 0;
    bottom: 0;
    display: flex;
    justify-content: center;
    padding: 0 16px var(--toast-container-padding-vertical, 16px);
    overflow: hidden;
    pointer-events: none;
    z-index: 999999;
  }
  .instafn-toast-pill {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    width: auto;
    max-width: min(var(--toaster-view-max-width, 328px), calc(100vw - 32px));
    min-height: 44px;
    margin-inline: auto;
    padding: 2px 16px;
    border-radius: 16px;
    background-color: #2b303680;
    backdrop-filter: blur(45px);
    -webkit-backdrop-filter: blur(45px);
    box-shadow: 0 2px 16px #0c10141a, 0 4px 40px #0c10141a;
    color: rgb(var(--ig-primary-text, 245, 245, 245));
    font-family: var(--font-family-system, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif);
    font-size: var(--system-14-font-size, 14px);
    line-height: var(--system-14-line-height, 18px);
    font-weight: var(--font-weight-system-regular, 400);
    animation: instafn-toast-in var(--fds-duration-short-in, 0.28s) var(--ig-animation-move-in, cubic-bezier(0.17, 0.17, 0, 1));
  }
  .instafn-toast-pill[data-leaving="true"] {
    animation: instafn-toast-out var(--fds-duration-short-out, 0.2s) var(--ig-animation-move-out, cubic-bezier(0.17, 0.17, 0, 1)) forwards;
  }
  .instafn-toast-label {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .instafn-toast-glyph {
    display: inline-flex;
    flex: none;
  }
  @keyframes instafn-toast-in {
    from { opacity: 0; transform: translateY(12px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes instafn-toast-out {
    from { opacity: 1; transform: translateY(0); }
    to { opacity: 0; transform: translateY(8px); }
  }
`;

/**
 * Shows a toast message anchored to the bottom-center of the screen
 * @param {string} message - The message to display
 * @param {Object} options - Configuration options
 * @param {number} options.duration - How long to show the toast in ms (default: 2000)
 * @param {string} options.id - Unique ID for the toast (default: 'instafn-toast')
 * @param {string} options.icon - Optional trailing SVG markup (e.g. CHECK_ICON)
 */
export function showToast(message, options = {}) {
  const { duration = 2000, id = "instafn-toast", icon = null } = options;

  // Remove existing toast with same ID
  const existing = document.getElementById(id);
  if (existing) existing.remove();

  // Inject styles if not already present
  if (!document.getElementById("instafn-toast-styles")) {
    const style = document.createElement("style");
    style.id = "instafn-toast-styles";
    style.textContent = STYLES;
    document.head.appendChild(style);
  }

  const container = document.createElement("div");
  container.id = id;
  container.className = "instafn-toaster";

  const pill = document.createElement("div");
  pill.className = "instafn-toast-pill";
  pill.setAttribute("role", "alert");
  pill.setAttribute("aria-live", "polite");
  pill.setAttribute("aria-atomic", "true");

  const label = document.createElement("span");
  label.className = "instafn-toast-label";
  label.textContent = message;
  pill.appendChild(label);

  if (icon) {
    // The icon markup is a trusted in-extension constant (never user content),
    // so innerHTML is safe here.
    const glyph = document.createElement("span");
    glyph.className = "instafn-toast-glyph";
    glyph.innerHTML = icon;
    pill.appendChild(glyph);
  }

  container.appendChild(pill);
  document.body.appendChild(container);

  // Remove toast after duration
  setTimeout(() => {
    if (!container.parentElement) return;
    pill.dataset.leaving = "true";
    setTimeout(() => container.remove(), 250);
  }, duration);
}
