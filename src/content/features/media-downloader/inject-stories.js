/**
 * Story / highlight download button.
 *
 * Injected like the "Mark as seen" button: scope to the story reply bar (the row
 * with the Like + Send buttons), clone the *bare anchor button* — Send when it
 * exists, otherwise Like — and drop the clone in beside it. Cloning only the
 * button (not the whole row-item) matters — the row-item is the [Like][Send]
 * cluster, and cloning that left an intact Send icon inside our copy, which the
 * next scan re-matched and re-cloned (runaway duplicate buttons). A bare clone
 * has its single icon fully swapped to the download glyph and every aria-label
 * rewritten, so nothing re-matches it.
 *
 * Only one story is ever open, so we keep exactly one button document-wide and
 * resolve the media id from the /stories/.../<id>/ URL at CLICK time — which also
 * means the single persistent button always targets the story currently on
 * screen as you tap through, with no re-injection needed.
 */

import { resolveMediaById } from "./ig-api.js";
import { resolveVisibleStory } from "./story-source.js";
import { runDownload } from "./downloader.js";
import {
  buildDownloadClone,
  findLikeButton,
  findSendButton,
  ITEM_CLASS,
} from "./inject-common.js";

const STORY_SELECTOR = `.${ITEM_CLASS}[data-dl-surface="story"]`;
// Any download button in the story bar that isn't ours — see the cleanup in
// injectStoryButton.
const FOREIGN_SELECTOR = `.${ITEM_CLASS}:not([data-dl-surface="story"])`;

// Last numeric segment of a /stories/... path — the media id for regular
// stories. Often absent on the FIRST story of a tray (the URL is just
// /stories/{username}/ until you navigate), and on highlights it's the reel id,
// not a media pk — so this is only the fast path, backed by the tray resolver.
function storyMediaIdFromUrl() {
  if (!location.pathname.startsWith("/stories/")) return null;
  if (location.pathname.startsWith("/stories/highlights/")) return null;
  const nums = location.pathname.match(/\d{6,}/g);
  return nums ? nums[nums.length - 1] : null;
}

// Resolve the on-screen story: try the URL's media id first (fast, no extra
// request), then fall back to the reel-tray API matched to the visible media —
// which works even when the URL has no pk yet (first story) or is a highlight.
async function resolveStory() {
  const id = storyMediaIdFromUrl();
  if (id) {
    try {
      const list = await resolveMediaById(id);
      if (list && list.length) return list;
    } catch (_) {
      /* fall through to the tray resolver */
    }
  }
  return resolveVisibleStory();
}

function isStoryContext() {
  if (location.pathname.startsWith("/stories/")) return true;
  const hasReply = !!document.querySelector('textarea[placeholder*="Reply to"]');
  const hasDialog =
    !!document.querySelector('[role="dialog"]') ||
    !!document.querySelector('article[role="presentation"]');
  return hasReply && hasDialog;
}

// The open story viewer (dialog on desktop, presentation article on the
// /stories/ route).
function storyViewer() {
  return (
    document.querySelector('[role="dialog"]') ||
    document.querySelector('article[role="presentation"]') ||
    null
  );
}

// The control we clone and sit next to. Send/Direct is the ideal neighbour, but
// plenty of stories ship without it — sharing disabled, close-friends stories,
// certain music/sticker overlays — and gating on Send alone meant those stories
// got no download button at all. Like is always rendered, so it's the fallback
// anchor (and the same one story-blocking's "mark as seen" button relies on).
function findStoryAnchor(scope) {
  const send = findSendButton(scope);
  if (send) return { btn: send, before: true };
  const like = findLikeButton(scope);
  // Sit AFTER the heart, mirroring the Like → download order we get when Send
  // exists; before it would wedge us between "mark as seen" and Like.
  return like ? { btn: like, before: false } : null;
}

// Where to anchor the button. Prefer the reply bar: climb from the viewer's
// reply textarea (language-agnostic — the story viewer has only the one) to the
// nearest ancestor that also holds an action button. Fall back to the viewer
// itself when there's no reply box but it carries the actions.
function findReplyBar() {
  const viewer = storyViewer();
  const reply = (viewer || document).querySelector("textarea");
  if (reply) {
    let node = reply;
    for (let i = 0; i < 8 && node; i++) {
      if (findStoryAnchor(node)) return node;
      node = node.parentElement;
    }
  }
  return viewer && findStoryAnchor(viewer) ? viewer : null;
}

export function injectStoryButton() {
  if (!isStoryContext()) {
    removeStoryButton();
    return;
  }

  const bar = findReplyBar();
  const anchor = bar ? findStoryAnchor(bar) : null;
  if (!anchor) return; // action bar not rendered yet

  // Belt-and-braces against a post-surfaced button landing here (inject-posts
  // now skips story surfaces, but it runs first in the scan and IG can mount
  // the viewer before the URL flips): never let a foreign download button sit
  // in the story bar.
  bar.querySelectorAll(FOREIGN_SELECTOR).forEach((el) => el.remove());

  // Self-heal across navigation: IG re-renders the reply bar per story, so a
  // single persistent button goes stale (this is why a "keep the first one"
  // guard left ONLY the first story with a button). Keep our button only if it
  // already lives in the CURRENT story's bar; otherwise drop any strays and
  // re-inject into this story.
  const existing = document.querySelector(STORY_SELECTOR);
  if (existing && bar.contains(existing)) return;
  removeStoryButton();

  // Clone the bare anchor button (single icon, fully relabeled) and drop it into
  // that button's own parent, so it inherits the row's box model 1:1.
  const { btn, before } = anchor;
  const parent = btn.parentNode;
  if (!parent) return;
  const item = buildDownloadClone(btn, {
    label: "Download story",
    surface: "story",
    onClick: () => runDownload(resolveStory, "story"),
  });
  parent.insertBefore(item, before ? btn : btn.nextSibling);
}

export function removeStoryButton() {
  document.querySelectorAll(STORY_SELECTOR).forEach((el) => el.remove());
}
