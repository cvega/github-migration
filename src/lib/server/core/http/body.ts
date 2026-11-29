/** Parse a non-negative decimal header (Content-Length, X-Total, ...) or null when absent or unsafe. */
export function parseHeaderInteger(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Release a response whose body will not be read; a failed cancel changes nothing. */
export async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

/**
 * Read a response as text without buffering more than `maxBytes`. The declared
 * length is trusted only to reject early; the streamed byte count is what is
 * enforced. `tooLarge` supplies the provider's own error for both rejections.
 */
export async function readBoundedBody(
  response: Response,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<string> {
  const declaredLength = parseHeaderInteger(response.headers.get("content-length"));
  if (declaredLength !== null && declaredLength > maxBytes) {
    await discardBody(response);
    throw tooLarge();
  }
  if (!response.body) return response.text();

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytesRead += value.byteLength;
    if (bytesRead > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
