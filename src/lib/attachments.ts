import { createClient } from "@/lib/supabase/client";
import type { Attachment } from "@/lib/types";

// Formats every current browser can draw in an <img>. HEIC/TIFF/SVG are left
// out on purpose: they fall back to the normal file row instead of a broken
// picture.
const IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
]);
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|bmp)$/i;

export function isImageAttachment(a: Attachment): boolean {
  if (a.content_type) return IMAGE_TYPES.has(a.content_type.toLowerCase());
  return IMAGE_EXT.test(a.file_name);
}

// The attachments bucket is private, so every picture needs a signed URL.
// Cache them (and de-duplicate in-flight requests) so thumbnails and the
// full-screen viewer don't mint a new URL each time they render.
const TTL_SECONDS = 3600;
const cache = new Map<string, { url: string; expires: number }>();
const pending = new Map<string, Promise<string>>();

export function getSignedImageUrl(path: string): Promise<string> {
  const hit = cache.get(path);
  if (hit && hit.expires > Date.now() + 60_000) return Promise.resolve(hit.url);

  const inflight = pending.get(path);
  if (inflight) return inflight;

  const request = (async () => {
    const supabase = createClient();
    const { data, error } = await supabase.storage
      .from("attachments")
      .createSignedUrl(path, TTL_SECONDS);
    if (error || !data) throw error ?? new Error("No signed URL returned");
    cache.set(path, { url: data.signedUrl, expires: Date.now() + TTL_SECONDS * 1000 });
    return data.signedUrl;
  })().finally(() => {
    pending.delete(path);
  });

  pending.set(path, request);
  return request;
}

// Files a browser can show itself in a tab (opened with window.open). Anything
// else — Word, Excel, ZIP, … — can't be displayed, so a popup would just have
// to start a download from a window that has no user gesture, which browsers
// (and installed-PWA windows especially) often block silently. Those are
// downloaded in-page instead, see downloadAttachment().
export function isViewableInBrowser(a: Attachment): boolean {
  return a.content_type === "application/pdf" || /\.pdf$/i.test(a.file_name);
}

// Download a file under its real, human-readable name without opening a
// window: fetch it through a short-lived signed URL (same-origin via the
// /supabase proxy, so no CORS), then save the blob with an <a download>. The
// name is set here on the client, so it doesn't depend on the storage server's
// Content-Disposition handling of non-ASCII (Cyrillic) names. Throws on any
// failure; the message includes the HTTP status for easier diagnosis.
export async function downloadAttachment(a: Attachment): Promise<void> {
  const supabase = createClient();
  const { data, error } = await supabase.storage
    .from("attachments")
    .createSignedUrl(a.storage_path, 60);
  if (error || !data) throw error ?? new Error("No signed URL returned");

  const res = await fetch(data.signedUrl);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();

  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = a.file_name;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Give the browser time to start reading the blob before releasing it.
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}
