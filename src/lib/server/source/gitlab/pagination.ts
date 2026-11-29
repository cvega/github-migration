import { parseHeaderInteger } from "$lib/server/core/http/body";
import { parseLinkRelations } from "$lib/server/core/http/link-header";
import { GitLabApiError, GitLabPaginationError } from "./errors";

// GitLab describes a collection through X-* headers and a Link header that can
// disagree. These rules accept only evidence that is internally consistent, so a
// count or traversal is never reported from contradictory pages.

export type GitLabCountObservation =
  | { kind: "exact"; value: number; basis: "reported" | "enumerated" }
  | { kind: "at-least"; value: number }
  | { kind: "unavailable"; reason: "forbidden" | "not-found-or-hidden" | "malformed" };

interface LinkEvidence {
  hasNext: boolean;
  lastPage: number | null;
}

interface PaginationEvidence extends LinkEvidence {
  totalPages: number | null;
}

interface LinkRoles {
  previous: boolean;
  next: boolean;
  last: boolean;
}

function linkRoles(relations: string[]): LinkRoles {
  return {
    previous: relations.includes("prev") || relations.includes("previous"),
    next: relations.includes("next"),
    last: relations.includes("last"),
  };
}

/** The single numeric `page` query value of a pagination link, or null. */
function linkPageParameter(target: string): number | null {
  const pages = URL.parse(target, "https://gitlab.invalid")?.searchParams.getAll("page");
  return pages?.length === 1 ? parseHeaderInteger(pages[0] ?? null) : null;
}

/** The `page` a pagination link points at, or null when it cannot be trusted. */
function readLinkedPage(
  target: string,
  roles: LinkRoles,
  currentPage: number,
  allowZeroLastPage: boolean,
): number | null {
  const page = linkPageParameter(target);
  if (page === null) return null;
  // Only an empty collection's sole `last` link may name page zero.
  const emptyLast = allowZeroLastPage && roles.last && !roles.next && !roles.previous;
  if (page === 0 && !emptyLast) return null;
  if (roles.next && page !== currentPage + 1) return null;
  if (roles.previous && page !== currentPage - 1) return null;
  return page;
}

function readPaginationLinks(
  value: string,
  currentPage: number,
  allowZeroLastPage: boolean,
): LinkEvidence | null {
  const entries = parseLinkRelations(value);
  if (!entries) return null;
  let hasNext = false;
  let lastPage: number | null = null;
  for (const { target, relations } of entries) {
    const roles = linkRoles(relations);
    if (!roles.previous && !roles.next && !roles.last) continue;
    const page = readLinkedPage(target, roles, currentPage, allowZeroLastPage);
    if (page === null) return null;
    if (roles.last) {
      if (lastPage !== null && lastPage !== page) return null;
      lastPage = page;
    }
    hasNext ||= roles.next;
  }
  return { hasNext, lastPage };
}

/**
 * GitLab can describe an empty collection as zero pages or one empty page, but
 * one response must use a single form for every page-count signal.
 */
function reconcileEmptyCollection(
  totalPages: number | null,
  links: LinkEvidence,
): PaginationEvidence | null {
  const { lastPage } = links;
  const bothSmall = totalPages !== null && lastPage !== null && totalPages <= 1 && lastPage <= 1;
  if (bothSmall && totalPages !== lastPage) return null;
  return {
    totalPages: totalPages === 1 ? 0 : totalPages,
    hasNext: links.hasNext,
    lastPage: lastPage === 1 ? 0 : lastPage,
  };
}

function readPaginationEvidence(
  headers: Headers,
  page: number,
  itemsOnPage: number,
  total: number | null,
): PaginationEvidence | null {
  const pagesHeader = headers.get("x-total-pages");
  const totalPages = parseHeaderInteger(pagesHeader);
  if (pagesHeader !== null && totalPages === null) return null;

  const emptyFirstPage =
    page === 1 && itemsOnPage === 0 && total === 0 && !headers.get("x-next-page");
  const links = readPaginationLinks(headers.get("Link") ?? "", page, emptyFirstPage);
  if (!links) return null;
  if (emptyFirstPage && !links.hasNext) return reconcileEmptyCollection(totalPages, links);
  return { totalPages, ...links };
}

function malformedCount(): GitLabCountObservation {
  return { kind: "unavailable", reason: "malformed" };
}

/** A first page requested with per_page=1 must not claim to be another page or size. */
function claimsOtherFirstPage(headers: Headers): boolean {
  const page = headers.get("x-page");
  const perPage = headers.get("x-per-page");
  return (
    (page !== null && parseHeaderInteger(page) !== 1) ||
    (perPage !== null && parseHeaderInteger(perPage) !== 1) ||
    Boolean(headers.get("x-prev-page"))
  );
}

/** With per_page=1, the reported item count and page count must agree. */
function readFirstPageSize(
  itemsRead: number,
  headers: Headers,
): { total: number | null; reportedSize: number | null; hasNext: boolean } | null {
  const totalHeader = headers.get("x-total");
  const total = parseHeaderInteger(totalHeader);
  if (totalHeader !== null && total === null) return null;
  const pagination = readPaginationEvidence(headers, 1, itemsRead, total);
  if (!pagination) return null;
  const { totalPages, lastPage, hasNext } = pagination;
  const reportedSize = total ?? totalPages ?? lastPage;
  const disagrees = [total, totalPages, lastPage].some(
    (size) => size !== null && (size !== reportedSize || Math.min(size, 1) !== itemsRead),
  );
  return disagrees ? null : { total, reportedSize, hasNext };
}

function readFirstPageContinuation(
  headers: Headers,
  size: { reportedSize: number | null; hasNext: boolean },
): { nextPage: string | null; hasNextPage: boolean } | null {
  const nextPage = headers.get("x-next-page");
  if (nextPage && parseHeaderInteger(nextPage) !== 2) return null;
  const hasNextPage = Boolean(nextPage) || size.hasNext || (size.reportedSize ?? 0) > 1;
  const emptyNext = nextPage === "" || (size.reportedSize !== null && size.reportedSize <= 1);
  return hasNextPage && emptyNext ? null : { nextPage, hasNextPage };
}

/** Read what a one-item first page proves about the collection size. */
export function observeFirstPageCount(itemsRead: number, headers: Headers): GitLabCountObservation {
  if (claimsOtherFirstPage(headers)) return malformedCount();
  const size = readFirstPageSize(itemsRead, headers);
  if (!size) return malformedCount();
  const continuation = readFirstPageContinuation(headers, size);
  if (!continuation) return malformedCount();
  if (itemsRead > 1 || (itemsRead === 0 && continuation.hasNextPage)) return malformedCount();

  if (size.total !== null) return { kind: "exact", value: size.total, basis: "reported" };
  if (itemsRead === 0 || continuation.nextPage === "") {
    return { kind: "exact", value: itemsRead, basis: "enumerated" };
  }
  return { kind: "at-least", value: itemsRead };
}

function pageHeadersMatch(headers: Headers, page: number, perPage: number): boolean {
  const reportedPage = headers.get("x-page");
  const reportedPerPage = headers.get("x-per-page");
  const previous = headers.get("x-prev-page");
  return !(
    (reportedPage !== null && parseHeaderInteger(reportedPage) !== page) ||
    (reportedPerPage !== null && parseHeaderInteger(reportedPerPage) !== perPage) ||
    (previous !== null &&
      (page === 1 ? previous !== "" : parseHeaderInteger(previous) !== page - 1))
  );
}

interface TraversalFacts {
  page: number;
  itemsOnPage: number;
  next: string | null;
  totalPages: number | null;
  linkedLastPage: number | null;
  lastPage: number | null;
  explicitContinuation: boolean;
  pagesRemain: boolean;
}

function lastPageContradictsPage(facts: TraversalFacts): boolean {
  const { page, itemsOnPage, lastPage } = facts;
  if (lastPage === 0) return page !== 1 || itemsOnPage !== 0;
  return lastPage !== null && lastPage < page;
}

function contradictsTraversal(facts: TraversalFacts): boolean {
  const { page, itemsOnPage, next, lastPage, explicitContinuation, pagesRemain } = facts;
  return (
    (facts.totalPages !== null && facts.totalPages !== lastPage) ||
    (facts.linkedLastPage !== null && facts.linkedLastPage !== lastPage) ||
    lastPageContradictsPage(facts) ||
    (next === "" && (explicitContinuation || pagesRemain)) ||
    (explicitContinuation && lastPage !== null && !pagesRemain) ||
    (itemsOnPage === 0 && (explicitContinuation || (lastPage ?? 0) >= page))
  );
}

/**
 * Decide from one page's headers whether more pages follow: true or false when
 * the evidence says so, null when it is silent. Contradictory evidence throws.
 */
function readTraversalPage(
  headers: Headers,
  page: number,
  perPage: number,
  itemsOnPage: number,
  knownLastPage: number | null,
  total: number | null,
): { lastPage: number | null; continues: boolean | null } {
  const next = headers.get("x-next-page");
  if (next && parseHeaderInteger(next) !== page + 1) {
    throw new GitLabPaginationError("GitLab API returned an invalid X-Next-Page header");
  }
  const pagination = readPaginationEvidence(headers, page, itemsOnPage, total);
  if (!pagination || !pageHeadersMatch(headers, page, perPage) || itemsOnPage > perPage) {
    throw new GitLabPaginationError("GitLab API returned malformed pagination evidence");
  }

  const { totalPages, lastPage: linkedLastPage, hasNext } = pagination;
  const lastPage = knownLastPage ?? totalPages ?? linkedLastPage;
  const explicitContinuation = Boolean(next) || hasNext;
  const pagesRemain = lastPage !== null && lastPage > page;
  const facts = {
    page,
    itemsOnPage,
    next,
    totalPages,
    linkedLastPage,
    lastPage,
    explicitContinuation,
    pagesRemain,
  };
  if (contradictsTraversal(facts)) {
    throw contradictoryEvidence();
  }

  if (explicitContinuation || pagesRemain) return { lastPage, continues: true };
  if (next === "" || lastPage !== null) return { lastPage, continues: false };
  return { lastPage, continues: null };
}

export interface TraversalLimit {
  maxItems?: number;
  maxItemsLabel?: string;
}

/**
 * Tracks one offset traversal across pages: the item total GitLab reports, the
 * last page it names, and how many items have been read. Any change of total
 * means the collection moved underneath the traversal.
 */
export class PageTraversal {
  readonly #perPage: number;
  readonly #limit: TraversalLimit;
  #total: number | null = null;
  #lastPage: number | null = null;
  #itemsRead = 0;
  #continuationExpected = false;

  constructor(perPage: number, limit: TraversalLimit) {
    this.#perPage = perPage;
    this.#limit = limit;
  }

  get total(): number | null {
    return this.#total;
  }

  get itemsRead(): number {
    return this.#itemsRead;
  }

  /** Check one fetched page against everything seen so far; true when another page follows. */
  accept(page: number, items: unknown, headers: Headers): boolean {
    if (!Array.isArray(items)) throw new GitLabPaginationError("GitLab API page was not an array");
    if (this.#continuationExpected && items.length === 0) throw contradictoryEvidence();
    this.#observeTotal(headers.get("x-total"));
    this.#assertWithinLimit(items.length);
    this.#itemsRead += items.length;

    const traversal = readTraversalPage(
      headers,
      page,
      this.#perPage,
      items.length,
      this.#lastPage,
      this.#total,
    );
    this.#lastPage = traversal.lastPage;
    const total = this.#total;
    if (
      total !== null &&
      this.#lastPage !== null &&
      Math.ceil(total / this.#perPage) !== this.#lastPage
    ) {
      throw new GitLabPaginationError("GitLab API returned contradictory pagination totals");
    }
    const continues =
      traversal.continues ?? (this.#itemsRead !== total && items.length === this.#perPage);
    this.#assertMatchesTotal(traversal.continues, continues);
    this.#continuationExpected = traversal.continues === true;
    return continues;
  }

  #observeTotal(header: string | null): void {
    if (header === null) return;
    const total = parseHeaderInteger(header);
    if (total === null) {
      throw new GitLabPaginationError("GitLab API returned an invalid X-Total header");
    }
    if (this.#total !== null && total !== this.#total) {
      // A changing total proves the offset traversal observed different
      // collection versions, so returning a reconciled inventory is unsafe.
      throw new GitLabPaginationError("GitLab inventory changed during pagination");
    }
    this.#total = total;
  }

  #assertWithinLimit(itemsOnPage: number): void {
    const { maxItems, maxItemsLabel } = this.#limit;
    if (maxItems === undefined) return;
    if (
      (this.#total !== null && this.#total > maxItems) ||
      this.#itemsRead + itemsOnPage > maxItems
    ) {
      throw new GitLabApiError(
        200,
        `GitLab pagination exceeds the ${maxItems}-${maxItemsLabel ?? "item"} collection limit`,
      );
    }
  }

  #assertMatchesTotal(explicit: boolean | null, continues: boolean): void {
    const total = this.#total;
    if (total === null) return;
    const overshoot = this.#itemsRead > total;
    const explicitAtTotal = explicit === true && this.#itemsRead === total;
    const stoppedShort = !continues && this.#itemsRead !== total;
    if (overshoot || explicitAtTotal || stoppedShort) {
      throw new GitLabPaginationError("GitLab pagination did not match X-Total");
    }
  }
}

function contradictoryEvidence(): GitLabPaginationError {
  return new GitLabPaginationError("GitLab API returned contradictory pagination evidence");
}
