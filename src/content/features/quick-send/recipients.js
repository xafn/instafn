// Share-sheet order is intentional: mailbox activity order is different.
export function normalizeRecipients(items) {
  const seen = new Set();
  return (Array.isArray(items) ? items : []).flatMap((item) => {
    const group = item?.__typename === "ShareSheetThread";
    if (!group && item?.__typename !== "ShareSheetUser") return [];
    if (item.is_meta_ai_bot || item.friendship_status?.blocking) return [];
    const id = String(group ? item.thread_id || "" : item.pk || "");
    const label = group ? item.thread_title : item.username;
    const key = `${group ? "thread" : "user"}:${id}`;
    if (!/^\d+$/.test(id) || !label || seen.has(key)) return [];
    seen.add(key);
    return [{
      key, id, group, label: String(label),
      image: safeImageUrl(group ? item.thread_image_url : item.profile_pic_url),
      avatars: (group ? item.users || [] : []).slice(0, 2)
        .map((u) => safeImageUrl(u.profile_pic_url)).filter(Boolean),
    }];
  }).slice(0, 4);
}

export function safeImageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      /(^|\.)(instagram\.com|cdninstagram\.com|fbcdn\.net|facebook\.com|fbsbx\.com)$/.test(url.hostname)
      ? url.href : "";
  } catch { return ""; }
}

