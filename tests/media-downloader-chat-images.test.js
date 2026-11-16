import test from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import {
  injectChatImageButtons,
  removeChatImageButtons,
} from "../src/content/features/media-downloader/inject-chat-images.js";

const actions = '<span><div role="button" aria-label="React to message from someone"><svg aria-label="React to message from someone"></svg></div></span>';
const photo = '<div role="article"><div role="button"><img width="540" src="https://scontent.fbcdn.net/photo.jpg"></div></div>';

function setup(body) {
  const { document } = parseHTML(`<html><body>${body}</body></html>`);
  globalThis.document = document;
  globalThis.location = { pathname: "/direct/t/123/", href: "https://www.instagram.com/direct/t/123/" };
  return document;
}

test("adds one download action for a photo with the new Message actions wrapper", () => {
  const document = setup(`<div>${photo}<div style="--x-width: 96px"><div role="group" aria-label="Message actions"><div>${actions}</div></div></div></div>`);
  injectChatImageButtons();
  injectChatImageButtons();
  const group = document.querySelector('[aria-label="Message actions"]');
  assert.equal(group.querySelectorAll(".instafn-dl-chatimg").length, 1);
  assert.ok(group.querySelector('[role="button"][aria-label="Download image"]'));
  removeChatImageButtons();
  assert.equal(group.querySelectorAll(".instafn-dl-chatimg").length, 0);
});

test("does not add an attachment action to a voice message's Play control", () => {
  const document = setup(`<div><div role="article"><div role="button" aria-label="Play"></div><svg><path></path></svg></div><div><div role="group" aria-label="Message actions"><div>${actions}</div></div></div></div>`);
  injectChatImageButtons();
  assert.equal(document.querySelectorAll(".instafn-dl-chatimg").length, 0);
});

test("supports older action markup and ignores links and neighbouring photos", () => {
  const document = setup(`
    <div id="photo">${photo}<div><div>${actions}</div></div></div>
    <div id="link"><a href="/p/shared/"><img width="540" src="https://scontent.fbcdn.net/shared.jpg"></a><div><div>${actions}</div></div></div>
    <div id="video"><video></video>${photo}<div><div>${actions}</div></div></div>
    <div id="text"><div>hello</div><div><div>${actions}</div></div></div>
  `);
  injectChatImageButtons();
  assert.equal(document.querySelectorAll("#photo .instafn-dl-chatimg").length, 1);
  assert.equal(document.querySelectorAll("#video .instafn-dl-chatimg").length, 1);
  for (const id of ["link", "text"]) {
    assert.equal(document.querySelectorAll(`#${id} .instafn-dl-chatimg`).length, 0);
  }
});

test("ignores shared post and reel cards whose media is not wrapped in a link", () => {
  const cards = [
    '<a href="/creator/">creator</a><img width="540" src="https://scontent.fbcdn.net/post.jpg">',
    '<img width="35" src="https://scontent.cdninstagram.com/avatar.jpg"><a href="/creator/">creator</a><div><img width="200" height="355" src="https://scontent.cdninstagram.com/reel.jpg"><svg aria-label="Clip"></svg></div>',
    '<img width="200" src="https://scontent.fbcdn.net/reel.jpg"><svg aria-label="Clip"></svg>',
    '<a href="/creator/">creator</a><video src="https://video.fbcdn.net/reel.mp4"></video>',
    '<a href="/p/shared/">View post</a><img src="/images/mercury/clients/igd/playButton.png"><img width="360" src="https://scontent.fbcdn.net/poster.jpg">',
  ];
  const document = setup(cards.map((card, index) => `
    <div id="shared-${index}"><div><div aria-roledescription="message" role="article"><div role="none"><div role="button">${card}</div></div></div></div>
      <div style="--x-width: 96px"><div role="group" aria-label="Message actions"><div>${actions}</div></div></div>
    </div>
  `).join("") + `<div id="attachment"><a href="/sender/"><img width="35" src="https://scontent.fbcdn.net/avatar.jpg"></a>${photo}<div><div>${actions}</div></div></div>`);
  injectChatImageButtons();
  for (let index = 0; index < cards.length; index++) {
    assert.equal(document.querySelectorAll(`#shared-${index} .instafn-dl-chatimg`).length, 0, `shared card ${index}`);
  }
  assert.equal(document.querySelectorAll("#attachment .instafn-dl-chatimg").length, 1);
});

test("removes a stale download action when a message becomes a shared card", () => {
  const document = setup(`<div>${photo}<div><div role="group" aria-label="Message actions"><div>${actions}</div></div></div></div>`);
  injectChatImageButtons();
  assert.equal(document.querySelectorAll(".instafn-dl-chatimg").length, 1);

  const card = document.querySelector('[role="article"] [role="button"]');
  const header = document.createElement("a");
  header.href = "/creator/";
  header.textContent = "creator";
  card.prepend(header);
  injectChatImageButtons();
  assert.equal(document.querySelectorAll(".instafn-dl-chatimg").length, 0);

  header.remove();
  injectChatImageButtons();
  assert.equal(document.querySelectorAll(".instafn-dl-chatimg").length, 1);
});

test("downloads the video associated with a play-button thumbnail", async () => {
  const poster = "https://scontent.fbcdn.net/123456789012345_poster.jpg";
  const video = "https://video.fbcdn.net/movie.mp4";
  const document = setup(`<div><div role="article"><div role="button"><img src="/images/mercury/clients/igd/playButton.png"><img width="360" src="${poster}"></div></div><div><div role="group" aria-label="Message actions"><div>${actions}</div></div></div></div>`);
  document.cookie = "";
  globalThis.location.pathname = "/direct/t/video-test/";
  globalThis.fetch = async (url) => ({
    ok: true,
    json: async () => url.includes("/inbox/") ? { inbox: { threads: [] } } : {
      thread: { items: [{ media: { media_type: 2, image_versions2: { candidates: [{ url: poster }] }, video_versions: [{ url: video, width: 720, height: 1280 }] } }] },
    },
  });
  let sent;
  const downloaded = new Promise((resolve) => {
    globalThis.chrome = { storage: { sync: { get: (defaults, cb) => cb(defaults) } }, runtime: {
      sendMessage: (message, cb) => { sent = message; cb({ ok: true }); resolve(); },
    } };
  });
  injectChatImageButtons();
  const button = document.querySelector('[role="button"][aria-label="Download video"]');
  assert.ok(button);
  button.dispatchEvent(new document.defaultView.Event("click", { bubbles: true, cancelable: true }));
  await downloaded;
  assert.equal(sent.url, video);
  assert.match(sent.filename, /\.mp4$/);
});

test("never saves a video thumbnail when its video URL cannot be resolved", async () => {
  const poster = "https://scontent.fbcdn.net/999999999999999_poster.jpg";
  const document = setup(`<div><div role="article"><img src="/images/mercury/clients/igd/playButton.png"><img width="360" src="${poster}"></div><div><div role="group" aria-label="Message actions"><div>${actions}</div></div></div></div>`);
  document.cookie = "";
  globalThis.location.pathname = "/direct/t/missing-video/";
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ thread: { items: [] }, inbox: { threads: [] } }) });
  let sent = false;
  globalThis.chrome = { storage: { sync: { get: (defaults, cb) => cb(defaults) } }, runtime: { sendMessage: () => { sent = true; } } };
  injectChatImageButtons();
  document.querySelector('[role="button"][aria-label="Download video"]').dispatchEvent(new document.defaultView.Event("click", { bubbles: true, cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sent, false);
  assert.match(document.body.textContent, /Couldn't find this video's download link/);
});
