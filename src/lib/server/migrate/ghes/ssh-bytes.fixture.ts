// Test-only stand-ins for an ssh2 connection that answer each command with
// raw bytes, chunked exactly as given, so decoding is exercised byte by byte.
// Nothing here opens a socket.
import { EventEmitter } from "node:events";

/** One command's raw output. Each stdout or stderr chunk is its own SSH data event. */
export interface ByteOutput {
  stdout: readonly Uint8Array[];
  stderr?: readonly Uint8Array[];
  exit?: number | null;
}

const encoder = new TextEncoder();

/** Byte arrays over a plain ArrayBuffer, so they are also valid Blob parts. */
type Bytes = Uint8Array<ArrayBuffer>;

export function utf8(text: string): Bytes {
  return encoder.encode(text);
}

/** `bytes` cut at each offset, so a character can straddle two SSH data events. */
export function splitAt(bytes: Bytes, ...offsets: number[]): Bytes[] {
  const cuts = [0, ...offsets, bytes.length];
  return cuts.slice(1).map((end, index) => bytes.subarray(cuts[index], end));
}

/** Concatenated byte parts, for output that mixes text with raw invalid bytes. */
export function bytesOf(...parts: (string | readonly number[])[]): Bytes {
  return Uint8Array.from(
    parts.flatMap((part) => (typeof part === "string" ? [...utf8(part)] : [...part])),
  );
}

/** A channel that emits `output` once its input ends, then exits and closes. */
export function byteChannel(output: ByteOutput): EventEmitter {
  const stderr = new EventEmitter();
  const channel = Object.assign(new EventEmitter(), {
    stderr,
    close: () => {},
    end: () =>
      queueMicrotask(() => {
        for (const chunk of output.stdout) channel.emit("data", Buffer.from(chunk));
        for (const chunk of output.stderr ?? []) stderr.emit("data", Buffer.from(chunk));
        if (output.exit !== null) channel.emit("exit", output.exit ?? 0);
        channel.emit("close");
      }),
  });
  return channel;
}

/** A connection that is ready at once and answers each exec with `respond(command)`. */
export function byteConnection(respond: (command: string) => ByteOutput, commands: string[] = []) {
  const connection = Object.assign(new EventEmitter(), {
    connect() {
      queueMicrotask(() => connection.emit("ready"));
      return connection;
    },
    exec(command: string, callback: (error: null, channel: EventEmitter) => void) {
      commands.push(command);
      callback(null, byteChannel(respond(command)));
    },
    end() {},
    destroy() {},
  });
  return connection;
}

/**
 * Invalid UTF-8 a decoder could otherwise turn into U+FFFD. Each case is kept
 * whole in one chunk; the truncated case also ends the stream mid-character.
 */
export const INVALID_UTF8: readonly (readonly [string, readonly number[]])[] = [
  ["a lone continuation byte", [0x80]],
  ["an invalid lead byte", [0xff]],
  ["an overlong slash", [0xc0, 0xaf]],
  ["an encoded UTF-16 surrogate", [0xed, 0xa0, 0x80]],
  ["a code point above U+10FFFF", [0xf4, 0x90, 0x80, 0x80]],
  ["a truncated three-byte character", [0xe2, 0x82]],
];

/** Two-, three- and four-byte characters, each to be split at every inner offset. */
const MULTIBYTE = ["ö", "€", "漢", "😀"] as const;

/** Every [character, offset into it] whose cut lands inside the character. */
export const MULTIBYTE_SPLITS = MULTIBYTE.flatMap((char) =>
  Array.from({ length: utf8(char).length - 1 }, (_, index) => [char, index + 1] as const),
);
