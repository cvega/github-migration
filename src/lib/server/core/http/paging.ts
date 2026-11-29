import { assertIntegerOption, MAX_PAGE_SIZE } from "./options";
import type { ApiQuery } from "./path";

export interface PagingKeys {
  /** Query key for the page size, such as `per_page` or `limit`. */
  size: string;
  /** Query key for the first page or offset, such as `page` or `start`. */
  start: string;
  /** Smallest valid value of the start key: 1 for page numbers, 0 for offsets. */
  firstStart: number;
}

/** Validate the caller's paging query and return its effective size and starting position. */
export function readPagingQuery(
  query: ApiQuery,
  keys: PagingKeys,
): { size: number; start: number } {
  const size = query[keys.size] ?? MAX_PAGE_SIZE;
  const start = query[keys.start] ?? keys.firstStart;
  if (typeof size !== "number") throw new TypeError(`${keys.size} must be a number`);
  if (typeof start !== "number") throw new TypeError(`${keys.start} must be a number`);
  assertIntegerOption(keys.size, size, 1);
  assertIntegerOption(keys.start, start, keys.firstStart);
  if (size > MAX_PAGE_SIZE) throw new TypeError(`${keys.size} must not exceed ${MAX_PAGE_SIZE}`);
  return { size, start };
}

/** Drain a page generator into one array. */
export async function collectPages<T>(pages: AsyncIterable<T[]>): Promise<T[]> {
  const items: T[] = [];
  for await (const page of pages) items.push(...page);
  return items;
}
