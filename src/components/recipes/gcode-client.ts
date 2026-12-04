"use client";

import { upload, uploadPresigned } from "@vercel/blob/client";
import type { BlobUploadFlavor, StorageMode } from "@/server/storage";

/** SHA-256 of the file, computed in the browser (R-06 duplicate check before uploading). */
export async function sha256OfFile(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Gzips the file in the browser (Dec 4): G-code shrinks to about a third, and Joe's upload
 * speed (about 1.8 s per MB from Beirut) was most of the wait on Start and Import. The server
 * unzips on read (readStoredFile), so downloads still give the original bytes.
 * Browsers without CompressionStream send the file as it is.
 */
export async function gzipFile(file: Blob): Promise<Blob | null> {
  if (typeof CompressionStream === "undefined") return null;
  try {
    return await new Response(file.stream().pipeThrough(new CompressionStream("gzip"))).blob();
  } catch {
    return null;
  }
}

/**
 * Sends the file to storage and returns its URL. Production: straight to Vercel Blob
 * (client upload, D14). Local dev and tests: to the app's local-disk route.
 */
export async function uploadGcode(
  file: File,
  mode: StorageMode,
  access: "private" | "public",
  flavor: BlobUploadFlavor,
): Promise<string> {
  const gz = await gzipFile(file);
  const body = gz ?? file;
  const name = gz ? `${file.name}.gz` : file.name;
  if (mode === "blob") {
    // Same route serves both: it answers the client-token or the presigned-URL request.
    const send = flavor === "presigned" ? uploadPresigned : upload;
    const res = await send(`gcode/${name}`, body, {
      access,
      handleUploadUrl: "/api/uploads/blob",
      contentType: gz ? "application/gzip" : "text/x-gcode",
      multipart: body.size > 8 * 1024 * 1024,
    });
    return res.url;
  }
  const res = await fetch("/api/uploads/local", {
    method: "POST",
    headers: { "x-file-name": encodeURIComponent(name) },
    body,
  });
  if (!res.ok) throw new Error("Upload failed");
  return ((await res.json()) as { url: string }).url;
}

/**
 * Starts the upload in the background (Dec 4) so it runs while Joe fills in the rest of the
 * form. `get()` waits for it, and tries once more if the background upload failed.
 */
export function startUpload(file: File, send: (f: File) => Promise<string>) {
  let pending: Promise<string> = send(file);
  pending.catch(() => {}); // a failure is retried by get()
  let tried = false;
  return {
    file,
    async get(): Promise<string> {
      try {
        return await pending;
      } catch (e) {
        if (tried) throw e;
        tried = true;
        pending = send(file);
        return pending;
      }
    },
  };
}
export type PendingUpload = ReturnType<typeof startUpload>;

/**
 * D32 "Save as recipe": the calculator hands its file to the import screen. Kept in memory
 * only (client-side navigation), so nothing is uploaded until the import is saved.
 */
let handoff: File | null = null;
export function handOffFile(file: File) {
  handoff = file;
}
export function takeHandedOffFile(): File | null {
  const f = handoff;
  handoff = null;
  return f;
}
