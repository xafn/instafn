import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { parseHTML } from "linkedom";

async function fixture(t, liked = false) {
  // Structural selectors from the supplied reel comments markup; no private content.
  const { document, window } = parseHTML(`<html><head></head><body>
    <div tabindex="-1"><div><div role="dialog" id="comments">
      <span>Comments</span>
      <div role="button" tabindex="0" id="heart"><div><span>
        <svg aria-label="${liked ? "Unlike" : "Like"}" height="16" width="16"><path></path></svg>
      </span></div></div>
    </div></div></div>
    <button id="outside">Outside</button>
  </body></html>`);
  class MouseEvent extends window.Event {
    constructor(type, options) { super(type, options); this.isTrusted = false; }
  }
  for (const [key, value] of Object.entries({ document, window, MouseEvent, PointerEvent: MouseEvent })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  const { interceptLikes } = await import("../src/content/features/action-interceptors/index.js");
  const popovers = [];
  // Linkedom has no layout/top layer; verify the browser promotion is requested
  // after mounting, without moving the confirmation out of the comments DOM.
  window.HTMLElement.prototype.showPopover = function () {
    assert.ok(this.isConnected);
    assert.equal(this.getAttribute("popover"), "manual");
    popovers.push(this);
  };
  t.after(() => { delete window.HTMLElement.prototype.showPopover; });
  // Linkedom doesn't implement capture ordering. Call the registered capture
  // listener directly for the original trusted click, then use real DOM events.
  let interceptClick;
  const addListener = document.addEventListener.bind(document);
  t.mock.method(document, "addEventListener", (type, listener, capture) => {
    if (type === "click" && capture === true) interceptClick = listener;
    else addListener(type, listener, capture);
  });
  interceptLikes();
  const comments = document.querySelector("#comments");
  const heart = document.querySelector("#heart");
  let actions = 0;
  heart.addEventListener("click", () => { actions++; });
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    addListener(type, (event) => { if (!comments.contains(event.target)) comments.remove(); });
  }
  const click = (target) => {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    }
  };
  const pending = interceptClick({
    target: heart.querySelector("path"), detail: 1, isTrusted: true,
    stopImmediatePropagation() {}, stopPropagation() {}, preventDefault() {},
  });
  await setImmediate();
  return { comments, click, pending, popovers, get actions() { return actions; } };
}

for (const action of ["like", "unlike", "cancel", "close", "backdrop", "escape"]) {
  test(`reel comment ${action} keeps the comments dialog open`, async (t) => {
    const page = await fixture(t, action === "unlike");
    const overlay = page.comments.querySelector(".instafn-modal-overlay");
    assert.ok(overlay, "confirmation must be inside the existing comments dialog");
    assert.deepEqual(page.popovers, [overlay], "confirmation must render in the viewport's top layer");
    assert.equal(page.actions, 0);
    assert.equal(overlay.querySelector("[data-instafn-confirm]").textContent, action === "unlike" ? "Unlike" : "Like");
    if (action === "escape") {
      const event = new window.Event("keydown", { bubbles: true });
      event.key = "Escape";
      window.dispatchEvent(event);
    } else {
      page.click(action === "backdrop" ? overlay : overlay.querySelector({
        like: "[data-instafn-confirm]", unlike: "[data-instafn-confirm]",
        cancel: "[data-instafn-cancel]", close: ".instafn-close svg",
      }[action]));
    }
    await page.pending;
    assert.ok(page.comments.isConnected);
    assert.equal(page.actions, ["like", "unlike"].includes(action) ? 1 : 0);
    assert.equal(document.querySelector(".instafn-modal-overlay"), null);
    page.click(document.querySelector("#outside"));
    assert.equal(page.comments.isConnected, false, "normal click-away dismissal still works afterward");
  });
}
