/**
 * Form bodies whose text fields are exactly what their bytes encode.
 *
 * `Request#formData` decodes percent-encoded and multipart text with
 * replacement: invalid or truncated UTF-8 can become U+FFFD, and some
 * runtimes drop a multipart field’s leading U+FEFF without an error. When a field is stored or
 * matched as an exact key, that silently names a different identity. Here each
 * text field is decoded from its own bytes with fatal UTF-8 and must equal the
 * platform's parsed value, so a lossy decode or a parser disagreement refuses
 * the whole form instead. File parts keep their raw bytes and are not checked.
 */

/** A form with a text field that is not exactly its encoded bytes; names no field or value. */
export class MalformedFormTextError extends Error {
  constructor() {
    super("The form has text that is not valid UTF-8. Nothing was changed.");
    this.name = "MalformedFormTextError";
  }
}

// A BOM is part of the field's text, never a marker to drop.
const fatalUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type TextField = readonly [name: string, value: string];

function exactText(bytes: Uint8Array): string {
  try {
    return fatalUtf8.decode(bytes);
  } catch {
    throw new MalformedFormTextError();
  }
}

function hexValue(byte: number | undefined): number {
  if (byte === undefined) return -1;
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  const lower = byte | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
}

/** WHATWG percent-decoding after `+` becomes a space; a `%` without two hex digits is kept. */
function formDecoded(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index] ?? 0;
    const high = byte === 0x25 ? hexValue(bytes[index + 1]) : -1;
    const low = byte === 0x25 ? hexValue(bytes[index + 2]) : -1;
    if (high >= 0 && low >= 0) {
      out.push(high * 16 + low);
      index += 2;
    } else out.push(byte === 0x2b ? 0x20 : byte);
  }
  return Uint8Array.from(out);
}

/** `application/x-www-form-urlencoded` fields, in order, as the URL Standard parses them. */
function urlencodedFields(body: Buffer): TextField[] {
  const fields: TextField[] = [];
  let start = 0;
  while (start <= body.length) {
    const found = body.indexOf(0x26, start);
    const end = found === -1 ? body.length : found;
    const sequence = body.subarray(start, end);
    start = end + 1;
    if (sequence.length === 0) continue;
    const equals = sequence.indexOf(0x3d);
    const name = equals === -1 ? sequence : sequence.subarray(0, equals);
    const value =
      equals === -1 ? sequence.subarray(sequence.length) : sequence.subarray(equals + 1);
    fields.push([exactText(formDecoded(name)), exactText(formDecoded(value))]);
  }
  return fields;
}

/**
 * A part's `name` parameter: a quoted string, or an RFC 9110 token. The
 * platform reads a token name to the end of the line, later parameters and
 * all, so a token is only accepted as the last thing on the line; anything
 * else names nothing here, and the field-by-field comparison refuses the form.
 */
const PART_NAME = /;\s*name=(?:"([^"]*)"|([!#$%&'*+.^_`|~0-9A-Za-z-]+)[ \t]*$)/di;

/** The field a part's headers name, or null for a file part or a part that names nothing. */
function partField(headers: Buffer): string | null {
  // Latin-1 maps one byte to one character, so match offsets are byte offsets;
  // the name itself is then decoded from its own bytes as fatal UTF-8.
  const text = headers.toString("latin1");
  const disposition = /(?:^|\r\n)content-disposition:([^\r\n]*)/di.exec(text);
  const value = disposition?.[1];
  const offset = disposition?.indices?.[1]?.[0];
  if (value === undefined || offset === undefined || /;\s*filename\*?=/i.test(value)) return null;
  const name = PART_NAME.exec(value)?.indices;
  const range = name?.[1] ?? name?.[2];
  return range ? exactText(headers.subarray(offset + range[0], offset + range[1])) : null;
}

/**
 * `multipart/form-data` text fields, in order (RFC 7578). Any structure this
 * reader cannot follow refuses the form rather than guessing at a field.
 */
function multipartFields(body: Buffer, boundary: string): TextField[] {
  const first = Buffer.from(`--${boundary}`, "latin1");
  const delimiter = Buffer.from(`\r\n--${boundary}`, "latin1");
  const fields: TextField[] = [];
  let position = first.length;
  if (!body.subarray(0, first.length).equals(first)) {
    const found = body.indexOf(delimiter);
    if (found === -1) throw new MalformedFormTextError();
    position = found + delimiter.length;
  }
  while (body.subarray(position, position + 2).toString("latin1") !== "--") {
    // A delimiter line ends at once. Transport padding is refused, since the
    // platform silently drops a part that follows it.
    if (body.subarray(position, position + 2).toString("latin1") !== "\r\n")
      throw new MalformedFormTextError();
    const headersEnd = body.indexOf("\r\n\r\n", position, "latin1");
    const next = body.indexOf(delimiter, headersEnd + 4);
    if (headersEnd === -1 || next === -1) throw new MalformedFormTextError();
    const name = partField(body.subarray(position + 2, headersEnd));
    if (name !== null) {
      const value = exactText(body.subarray(headersEnd + 4, next));
      // Keep the rejection of leading BOMs even when the platform preserves them.
      if (value.startsWith("\uFEFF")) throw new MalformedFormTextError();
      fields.push([name, value]);
    }
    position = next + delimiter.length;
  }
  return fields;
}

function exactFields(contentType: string, body: Buffer): TextField[] {
  const essence = contentType.split(";")[0]?.trim().toLowerCase();
  if (essence === "application/x-www-form-urlencoded") return urlencodedFields(body);
  const boundary = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (essence !== "multipart/form-data" || !boundary) throw new MalformedFormTextError();
  return multipartFields(body, boundary[1] ?? boundary[2] ?? "");
}

/**
 * The request's form data, refused with `MalformedFormTextError` unless every
 * text field, name and value, decodes exactly from its bytes. The returned
 * `FormData` is the platform's own, so fields and files keep their contract.
 */
export async function readExactFormData(request: Request): Promise<FormData> {
  const contentType = request.headers.get("content-type") ?? "";
  const body = Buffer.from(await request.arrayBuffer());
  const data = await new Response(body, { headers: { "content-type": contentType } }).formData();
  const exact = exactFields(contentType, body);
  const parsed = [...data].filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  if (
    exact.length !== parsed.length ||
    exact.some(
      ([name, value], index) => parsed[index]?.[0] !== name || parsed[index]?.[1] !== value,
    )
  )
    throw new MalformedFormTextError();
  return data;
}
