const MULTIPART_CUTOFF = 100 * 1024 * 1024;
const UPLOAD_REQUEST_TIMEOUT_MS = 30 * 60 * 1_000;

function toBlob(data: Blob | Uint8Array): Blob {
  return data instanceof Blob ? data : new Blob([data as BlobPart]);
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(UPLOAD_REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export function ghecUploadsUrl(targetApiUrl: string): string {
  return targetApiUrl.replace("://api.", "://uploads.");
}

export async function uploadArchive(
  archive: Blob | Uint8Array,
  name: string,
  orgDatabaseId: string,
  targetToken: string,
  uploadsUrl = "https://uploads.github.com",
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new Error("Aborted");
  // Replaying the POST can create another archive if its acknowledgement was lost.
  const size = archive instanceof Blob ? archive.size : archive.byteLength;
  if (size > MULTIPART_CUTOFF)
    return uploadMultipart(archive, size, name, orgDatabaseId, targetToken, uploadsUrl, signal);
  return uploadSingle(archive, size, name, orgDatabaseId, targetToken, uploadsUrl, signal);
}

async function uploadSingle(
  archive: Blob | Uint8Array,
  size: number,
  name: string,
  orgDatabaseId: string,
  token: string,
  uploadsUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  const url = `${uploadsUrl}/organizations/${orgDatabaseId}/gei/archive?name=${encodeURIComponent(name)}`;
  console.log(`Uploading archive (single): ${name} (${(size / 1024 / 1024).toFixed(1)} MiB)`);
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
    body: toBlob(archive),
    signal: requestSignal(signal),
  });
  if (!response.ok)
    throw Object.assign(new Error("Upload request failed"), { status: response.status });
  return archiveUri(response);
}

async function uploadMultipart(
  archive: Blob | Uint8Array,
  totalSize: number,
  name: string,
  orgDatabaseId: string,
  token: string,
  uploadsUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  const partSize = MULTIPART_CUTOFF;
  const totalParts = Math.ceil(totalSize / partSize);
  const startUrl = `${uploadsUrl}/organizations/${orgDatabaseId}/gei/archive/blobs/uploads`;
  const startResponse = await fetch(startUrl, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ content_type: "application/octet-stream", name, size: totalSize }),
    signal: requestSignal(signal),
  });
  if (!startResponse.ok)
    throw Object.assign(new Error("Upload request failed"), { status: startResponse.status });
  let nextUrl = resolveUrl(uploadsUrl, startResponse.headers.get("location") || "");

  for (let part = 0; part < totalParts; part += 1) {
    const start = part * partSize;
    const end = Math.min(start + partSize, totalSize);
    const response = await fetch(nextUrl, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
      body: toBlob(archive.slice(start, end)),
      signal: requestSignal(signal),
    });
    if (!response.ok)
      throw Object.assign(new Error("Upload request failed"), { status: response.status });
    nextUrl = resolveUrl(uploadsUrl, response.headers.get("location") || "");
  }

  const completeResponse = await fetch(nextUrl, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}` },
    signal: requestSignal(signal),
  });
  if (!completeResponse.ok) {
    throw Object.assign(new Error("Upload request failed"), { status: completeResponse.status });
  }
  return archiveUri(completeResponse);
}

async function archiveUri(response: Response): Promise<string> {
  const data = await response.json();
  if (typeof data?.uri !== "string" || !data.uri.trim() || data.uri !== data.uri.trim())
    throw new Error("GHEC did not acknowledge the archive URI");
  return data.uri;
}

function resolveUrl(base: string, location: string): string {
  if (!location) {
    throw new Error("Multipart upload response omitted its continuation URL");
  }
  const baseUrl = new URL(base);
  const resolved = new URL(location, `${baseUrl.origin}/`);
  if (resolved.origin !== baseUrl.origin) {
    throw new Error("Multipart upload continuation URL changed origin");
  }
  return resolved.toString();
}
