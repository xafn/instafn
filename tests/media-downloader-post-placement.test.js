import test from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import {
  injectPostButtons,
  removePostButtons,
} from "../src/content/features/media-downloader/inject-posts.js";

test("places a single download control immediately before Save in a post action bar", () => {
  const { document } = parseHTML(`<html><body><section>
    <span><div role="button"><svg aria-label="Like"></svg></div></span>
    <span><div role="button"><svg aria-label="Comment"></svg></div></span>
    <span><button><svg aria-label="Share Post"></svg><svg aria-label="Share Post"></svg></button></span>
    <span id="save-group"><div><div role="button"><div role="button"><svg aria-label="Save"></svg></div></div></div></span>
  </section></body></html>`);
  globalThis.document = document;
  globalThis.location = { pathname: "/p/Example123/" };

  injectPostButtons();
  injectPostButtons();
  const group = document.querySelector("#save-group");
  const download = group.querySelector('.instafn-dl-item[data-dl-surface="post"]');
  assert.ok(download);
  assert.equal(group.firstElementChild, download);
  assert.ok(download.nextElementSibling.querySelector('svg[aria-label="Save"]'));
  assert.equal(download.querySelectorAll("svg").length, 1);
  assert.equal(group.querySelectorAll(".instafn-dl-item").length, 1);
  assert.ok(group.classList.contains("instafn-dl-save-group"));

  removePostButtons();
  assert.equal(group.querySelector(".instafn-dl-item"), null);
  assert.equal(group.classList.contains("instafn-dl-save-group"), false);
});
