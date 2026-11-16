import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

test("captures a video URL paired with its own poster from a DM response", async () => {
  const source = readFileSync(new URL("../src/content/features/media-downloader/voice-sniffer.js", import.meta.url), "utf8");
  const messages = [];
  const poster = "https://cdninstagram.com/123456789012345_n.jpg";
  const video = "https://video.fbcdn.net/video.mp4";
  const payload = JSON.stringify({ data: { attachment: {
    __typename: "SlideMessageVideoContent",
    preview: { uri: poster },
    playable_url: { uri: video },
  } } });
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function () {};
  XMLHttpRequest.prototype.send = function () {};
  const window = {
    fetch: async () => ({ clone: () => ({ text: async () => payload }) }),
    postMessage: (message) => messages.push(message),
  };
  vm.runInNewContext(source, { window, XMLHttpRequest, URL, Set, Array, JSON, console });
  await window.fetch("https://www.instagram.com/api/graphql");
  await new Promise((resolve) => setImmediate(resolve));
  const message = messages.find((item) => item.source === "instafn-video-dl");
  assert.ok(message);
  assert.equal(message.pairs[0].poster, poster);
  assert.equal(message.pairs[0].url, video);
});

test("captures multiple poster sizes and selects the largest video rendition", async () => {
  const source = readFileSync(new URL("../src/content/features/media-downloader/voice-sniffer.js", import.meta.url), "utf8");
  const messages = [];
  const posters = ["https://cdninstagram.com/123456789012345_small.jpg", "https://cdninstagram.com/123456789012345_large.jpg"];
  const payload = JSON.stringify({ attachment: { media_type: 2,
    image_versions2: { candidates: posters.map((url) => ({ url })) },
    video_versions: [{ url: "https://video.fbcdn.net/small.mp4", width: 320, height: 480 }, { url: "https://video.fbcdn.net/large.mp4", width: 720, height: 1080 }],
  } });
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function () {};
  XMLHttpRequest.prototype.send = function () {};
  const window = { fetch: async () => ({ clone: () => ({ text: async () => payload }) }), postMessage: (message) => messages.push(message) };
  vm.runInNewContext(source, { window, XMLHttpRequest, URL, Set, Map, Array, JSON, console });
  await window.fetch("https://www.instagram.com/api/graphql");
  await new Promise((resolve) => setImmediate(resolve));
  const pairs = messages.find((message) => message.source === "instafn-video-dl").pairs;
  assert.equal(pairs.length, 2);
  assert.ok(pairs.every((pair) => pair.url === "https://video.fbcdn.net/large.mp4"));
});

test("captures Messenger video attachments without confusing voice attachments", async () => {
  const source = readFileSync(new URL("../src/content/features/media-downloader/voice-sniffer.js", import.meta.url), "utf8");
  const messages = [];
  const poster = "https://cdninstagram.com/123456789012345_n.jpg";
  const video = "https://cdninstagram.com/video.mp4?dl=1";
  const payload = JSON.stringify({ data: { content: { __typename: "SlideMessageVideosContent", videos: [{
    __typename: "XFBSlideVideoAttachment", preview_cdn_url: poster, attachment_cdn_url: video, dash_manifest: "manifest",
  }] }, voice: { __typename: "SlideMessageAudiosContent", attachment_cdn_url: "https://cdn.fbsbx.com/audioclip.ogg" } } });
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function () {};
  XMLHttpRequest.prototype.send = function () {};
  const window = { fetch: async () => ({ clone: () => ({ text: async () => payload }) }), postMessage: (message) => messages.push(message) };
  vm.runInNewContext(source, { window, XMLHttpRequest, URL, Set, Map, Array, JSON, console });
  await window.fetch("https://www.instagram.com/api/graphql");
  await new Promise((resolve) => setImmediate(resolve));
  const pairs = messages.find((message) => message.source === "instafn-video-dl").pairs;
  assert.ok(pairs.some((pair) => pair.poster === poster && pair.url === video));
  assert.ok(pairs.every((pair) => !pair.url.includes("audioclip")));
});

test("resolves a captured video by its poster without fetching another thread", async () => {
  let listener;
  const window = { addEventListener: (_type, fn) => { listener = fn; } };
  globalThis.window = window;
  globalThis.location = { href: "https://www.instagram.com/direct/t/test/", pathname: "/direct/t/test/" };
  globalThis.fetch = async () => { throw new Error("Unexpected network request"); };
  const { resolveVideoForPoster } = await import("../src/content/features/media-downloader/image-source.js");
  listener({ source: window, data: { source: "instafn-video-dl", pairs: [{
    poster: "https://cdninstagram.com/123456789012345_n.jpg?size=small",
    url: "https://video.fbcdn.net/video.mp4",
  }] } });
  const result = await resolveVideoForPoster("https://cdninstagram.com/123456789012345_n.jpg?size=large");
  assert.equal(result.candidates[0].url, "https://video.fbcdn.net/video.mp4");
  delete globalThis.window;
});
