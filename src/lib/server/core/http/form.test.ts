import { describe, expect, test } from "bun:test";
import { MalformedFormTextError, readExactFormData } from "./form";

const encoder = new TextEncoder();
const MESSAGE = "The form has text that is not valid UTF-8. Nothing was changed.";
// An inert marker that must never appear in a refusal.
const MARKER = "inert-identity-marker";

const INVALID: readonly (readonly [string, readonly number[]])[] = [
  ["a lone continuation byte", [0x80]],
  ["an invalid lead byte", [0xff]],
  ["an overlong slash", [0xc0, 0xaf]],
  ["an encoded UTF-16 surrogate", [0xed, 0xa0, 0x80]],
  ["a code point above U+10FFFF", [0xf4, 0x90, 0x80, 0x80]],
  ["a truncated three-byte character", [0xe2, 0x82]],
];

function bytesOf(...parts: (string | readonly number[])[]): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(
    parts.flatMap((part) => (typeof part === "string" ? [...encoder.encode(part)] : [...part])),
  );
}

const percent = (bytes: readonly number[]) =>
  bytes.map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");

function post(body: BodyInit, contentType?: string): Request {
  return new Request("http://localhost/mannequins?/saveMappings", {
    method: "POST",
    body,
    ...(contentType ? { headers: { "content-type": contentType } } : {}),
  });
}

const urlencoded = (body: string | Uint8Array<ArrayBuffer>) =>
  post(body, "application/x-www-form-urlencoded");

async function refusal(request: Request): Promise<Error> {
  const error = await readExactFormData(request).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(MalformedFormTextError);
  expect((error as Error).message).toBe(MESSAGE);
  expect((error as Error).message).not.toContain(MARKER);
  return error as Error;
}

function multipart(parts: Uint8Array<ArrayBuffer>[], boundary = "B0und"): Request {
  const body = Buffer.concat([
    ...parts.flatMap((part) => [Buffer.from(`--${boundary}\r\n`), Buffer.from(part)]),
    Buffer.from(`--${boundary}--\r\n`),
  ]);
  return post(body, `multipart/form-data; boundary=${boundary}`);
}

const textPart = (name: string | readonly number[], ...value: (string | readonly number[])[]) =>
  bytesOf('Content-Disposition: form-data; name="', name, '"\r\n\r\n', ...value, "\r\n");

describe("URL-encoded forms", () => {
  test("returns the platform's fields when every byte decodes exactly", async () => {
    const data = await readExactFormData(
      urlencoded(
        "sourceIdentity=https%3A%2F%2Fgitlab.example%2Fusers%2Fj%C3%B6rg%F0%9F%98%80" +
          "&targetLogin=a+b&&kept=100%zz%4&empty&blank=&real=%EF%BF%BD&bom=%EF%BB%BFx",
      ),
    );
    expect([...data]).toEqual([
      ["sourceIdentity", "https://gitlab.example/users/jörg😀"],
      ["targetLogin", "a b"],
      ["kept", "100%zz%4"],
      ["empty", ""],
      ["blank", ""],
      // An authentic U+FFFD and a leading U+FEFF are part of the text, unchanged.
      ["real", "�"],
      ["bom", "﻿x"],
    ]);
  });

  test("keeps raw, unescaped UTF-8 bytes and a URLSearchParams body", async () => {
    const raw = await readExactFormData(urlencoded(bytesOf("name=j", [0xc3, 0xb6], "rg")));
    expect(raw.get("name")).toBe("jörg");
    const params = new URLSearchParams({ sourceIdentity: "https://bb.example/users/j�rg" });
    const data = await readExactFormData(post(params));
    expect(data.get("sourceIdentity")).toBe("https://bb.example/users/j�rg");
  });

  test.each(INVALID)("refuses a percent-encoded value with %s", async (_defect, bytes) => {
    await refusal(urlencoded(`sourceIdentity=${MARKER}${percent(bytes)}&targetLogin=alice`));
  });

  test.each(INVALID)("refuses a raw value or name with %s", async (_defect, bytes) => {
    await refusal(urlencoded(bytesOf(`targetLogin=${MARKER}`, bytes)));
    await refusal(urlencoded(bytesOf("source", bytes, `=${MARKER}`)));
  });
});

describe("multipart forms", () => {
  test("accepts the platform's own multipart encoding, files included", async () => {
    const form = new FormData();
    form.set("target", "ghes");
    form.set("sourceIdentity", "https://gitlab.example/users/j�rg😀");
    form.set("note", "line\r\nbreak -- B");
    form.set("csv", new File([bytesOf("source_identity\n", [0xff])], "m.csv"));
    form.set("empty", "");
    const data = await readExactFormData(post(form));
    expect(data.get("target")).toBe("ghes");
    expect(data.get("sourceIdentity")).toBe("https://gitlab.example/users/j�rg😀");
    expect(data.get("note")).toBe("line\r\nbreak -- B");
    expect(data.get("empty")).toBe("");
    // File parts keep their raw bytes; their own reader decides about them.
    const file = data.get("csv");
    expect(file).toBeInstanceOf(File);
    expect([...new Uint8Array(await (file as File).arrayBuffer())].at(-1)).toBe(0xff);
  });

  test("follows a quoted boundary, preamble, epilogue and header case", async () => {
    const body = bytesOf(
      "preamble\r\n--q b\r\n",
      'content-disposition: form-data; name="a"\r\nContent-Type: text/plain\r\n\r\n',
      "x\r\n--q b\r\n",
      'Content-Disposition: form-data; name="b"\r\n\r\ny\r\n--q b--\r\nepilogue',
    );
    const data = await readExactFormData(post(body, 'multipart/form-data; boundary="q b"'));
    expect([...data]).toEqual([
      ["a", "x"],
      ["b", "y"],
    ]);
  });

  test("accepts token-form names alongside quoted ones, keeping each key exact", async () => {
    const tokenPart = (disposition: string, ...value: (string | readonly number[])[]) =>
      bytesOf(`${disposition}\r\n\r\n`, ...value, "\r\n");
    const data = await readExactFormData(
      multipart([
        tokenPart("Content-Disposition: form-data; name=target", "ghes"),
        textPart("sourceIdentity", "https://gitlab.example/users/j", [0xc3, 0xb6], "rg"),
        tokenPart("content-disposition: form-data;NAME=targetLogin \t", "alice"),
        tokenPart("Content-Disposition: form-data; name=a!#$%&'*+-.^_`|~9Z", "punctuation"),
      ]),
    );
    expect([...data]).toEqual([
      ["target", "ghes"],
      ["sourceIdentity", "https://gitlab.example/users/jörg"],
      ["targetLogin", "alice"],
      ["a!#$%&'*+-.^_`|~9Z", "punctuation"],
    ]);
  });

  test("keeps token-form names strict", async () => {
    const tokenPart = (
      disposition: (string | readonly number[])[],
      ...value: (string | readonly number[])[]
    ) => bytesOf("Content-Disposition: form-data; ", ...disposition, "\r\n\r\n", ...value, "\r\n");
    for (const request of [
      // The value is still decoded exactly.
      multipart([tokenPart(["name=sourceIdentity"], MARKER, [0xff])]),
      multipart([tokenPart(["name=sourceIdentity"], [0xef, 0xbb, 0xbf], MARKER)]),
      // Bytes outside the token grammar, which the platform would take as the name.
      multipart([tokenPart(["name=caf", [0xc3, 0xa9]], MARKER)]),
      multipart([tokenPart(["name=source", [0xff]], MARKER)]),
      // The platform reads a token name to the end of the line, parameters included.
      multipart([tokenPart(["name=sourceIdentity; other=x"], MARKER)]),
      multipart([tokenPart(["name=sourceIdentity; filename=m.csv"], MARKER)]),
      // Whitespace around `=` becomes part of the platform's name.
      multipart([tokenPart(["name = sourceIdentity"], MARKER)]),
    ])
      await refusal(request);
  });

  test.each(INVALID)("refuses a text part with %s", async (_defect, bytes) => {
    await refusal(
      multipart([textPart("target", "ghes"), textPart("sourceIdentity", MARKER, bytes)]),
    );
  });

  test.each(INVALID)("refuses a part name with %s", async (_defect, bytes) => {
    await refusal(multipart([textPart([...encoder.encode("source"), ...bytes], MARKER)]));
  });

  test("refuses a text part whose leading U+FEFF the platform would drop", async () => {
    await refusal(multipart([textPart("sourceIdentity", [0xef, 0xbb, 0xbf], MARKER)]));
  });

  test("accepts invalid bytes inside a file part", async () => {
    const file = bytesOf(
      'Content-Disposition: form-data; name="csv"; filename="m.csv"\r\n',
      "Content-Type: text/csv\r\n\r\n",
      [0xff, 0xfe],
      "\r\n",
    );
    const data = await readExactFormData(multipart([textPart("target", "ghes"), file]));
    expect(data.get("target")).toBe("ghes");
    expect(data.get("csv")).toBeInstanceOf(File);
  });

  test("refuses structure it cannot follow instead of guessing", async () => {
    const part = textPart("target", "ghes");
    for (const request of [
      // No delimiter at all, then a delimiter line with trailing text.
      post(bytesOf("nothing here"), "multipart/form-data; boundary=B0und"),
      post(
        Buffer.concat([
          Buffer.from("--B0undjunk\r\n"),
          Buffer.from(part),
          Buffer.from("--B0und--"),
        ]),
        "multipart/form-data; boundary=B0und",
      ),
      // Transport padding after a delimiter, whose part the platform silently drops.
      post(
        Buffer.concat([Buffer.from("--B0und \t\r\n"), Buffer.from(part), Buffer.from("--B0und--")]),
        "multipart/form-data; boundary=B0und",
      ),
      // A part with no closing delimiter.
      post(
        Buffer.concat([Buffer.from("--B0und\r\n"), Buffer.from(part)]),
        "multipart/form-data; boundary=B0und",
      ),
    ])
      await expect(readExactFormData(request)).rejects.toThrow();
  });
});

test("refuses a body that is not a form", async () => {
  await expect(readExactFormData(post("a=1", "text/plain"))).rejects.toThrow();
});
