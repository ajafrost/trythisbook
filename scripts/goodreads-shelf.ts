/**
 * goodreads-shelf.ts — read Aja's Goodreads "read" shelf using her logged-in
 * session cookie.
 *
 * Why: Goodreads switched off its shelf RSS feeds in late Oct 2026, so every
 * list_rss URL now returns 404, and logged-out visitors to shelf pages get sent
 * to sign-in. The sync now asks for the same shelf page Aja's browser loads,
 * sending her session cookie (GOODREADS_COOKIE). It never handles her password.
 *
 * The cookie expires now and then. When it does, Goodreads redirects to
 * sign-in, and we throw SessionExpiredError so the workflow fails with a clear
 * "refresh the cookie" message.
 */
import type { Book } from "../lib/library";

export class SessionExpiredError extends Error {}
export class ShelfParseError extends Error {}

// A normal browser UA: the session is tied to a browser, and Goodreads serves
// its regular shelf markup to browsers.
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const PER_PAGE = 100;

export function shelfUrl(userId: string, page: number): string {
  const q = new URLSearchParams({
    shelf: "read",
    sort: "date_read",
    order: "d",
    per_page: String(PER_PAGE),
    page: String(page),
    print: "true", // the plain table layout, with no JS-rendered pieces
  });
  return `https://www.goodreads.com/review/list/${userId}?${q}`;
}

/** Accepts a full Cookie header or a bare `_session_id2` value. */
export function normalizeCookie(raw: string): string {
  const v = raw.trim().replace(/^cookie:\s*/i, "");
  return v.includes("=") ? v : `_session_id2=${v}`;
}

function looksLikeSignIn(html: string): boolean {
  return (
    /<form[^>]+(sign_in|ap\/signin)/i.test(html) ||
    /<title>[^<]*sign in/i.test(html)
  );
}

export async function fetchShelfPage(
  userId: string,
  cookie: string,
  page: number
): Promise<string> {
  const res = await fetch(shelfUrl(userId, page), {
    redirect: "manual",
    headers: {
      cookie,
      "user-agent": BROWSER_UA,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "en-US,en;q=0.9",
    },
  });
  const location = res.headers.get("location") ?? "";
  if (res.status >= 300 && res.status < 400) {
    if (/sign_in|signin|ap\//i.test(location)) {
      throw new SessionExpiredError(`redirected to sign-in (${res.status})`);
    }
    throw new Error(`unexpected redirect ${res.status} → ${location}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new SessionExpiredError(`HTTP ${res.status}`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const hasRows = /id="review_\d+"/.test(html);
  if (!hasRows && /wrong with your Goodreads cookie/i.test(html)) {
    // Goodreads' reply (HTTP 200) to a stale or invalid session cookie.
    throw new SessionExpiredError("Goodreads rejected the cookie");
  }
  if (!hasRows && looksLikeSignIn(html)) {
    throw new SessionExpiredError("got the sign-in page instead of the shelf");
  }
  return html;
}

// ── HTML helpers ──────────────────────────────────────────────────────────────
export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function text(html: string): string {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n /g, "\n")
    .trim();
}

/**
 * HTML of one column cell, `<div|td class="field NAME">`. Goodreads moved the
 * shelf from a <table> to nested <div>s (seen Nov 2026), so a cell runs from
 * its own `class="field NAME"` up to the next cell's `class="field `.
 */
function field(row: string, name: string): string | undefined {
  const start = row.search(new RegExp(`class="field ${name}\\b`, "i"));
  if (start < 0) return undefined;
  const open = row.indexOf(">", start);
  const next = row.indexOf('class="field ', open);
  return row.slice(open + 1, next < 0 ? undefined : next);
}

/** Text inside the cell's `<div class="value">`, with the column label stripped. */
function value(row: string, name: string): string | undefined {
  const cell = field(row, name);
  if (cell === undefined) return undefined;
  const m = cell.match(/<div class="value">([\s\S]*)<\/(?:div|td)>/i);
  const v = text(m ? m[1] : cell);
  return v && !/^(none|not set|unknown)$/i.test(v) ? v : undefined;
}

const STAR_TITLES: Record<string, number> = {
  "did not like it": 1,
  "it was ok": 2,
  "liked it": 3,
  "really liked it": 4,
  "it was amazing": 5,
};

/**
 * Aja's rating as a whole number 0–5. Goodreads allows half stars now
 * (data-rating="3.5"). The site stores whole stars, so halves round DOWN:
 * 4.5 stays "loved" (≥4) and 3.5 doesn't.
 */
function parseRating(row: string): number {
  const cell = field(row, "rating") ?? "";
  const data = cell.match(/data-rating="([\d.]+)"/);
  if (data) return Math.floor(Number(data[1]) || 0);
  const title = cell.match(/staticStars[^>]*title="([^"]+)"/i);
  if (title && STAR_TITLES[title[1].toLowerCase()]) {
    return STAR_TITLES[title[1].toLowerCase()];
  }
  return (cell.match(/staticStar p10/g) ?? []).length; // filled stars
}

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

/** "Nov 03, 2026" → "2026-11-03"; "Nov 2026" → "2026-11-01"; "2026" → "2026-01-01". */
export function parseShelfDate(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  let m = s.match(/^([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})/);
  if (m && MONTHS[m[1].toLowerCase()]) {
    return `${m[3]}-${MONTHS[m[1].toLowerCase()]}-${m[2].padStart(2, "0")}`;
  }
  m = s.match(/^([A-Za-z]{3})[a-z]* (\d{4})/);
  if (m && MONTHS[m[1].toLowerCase()]) return `${m[2]}-${MONTHS[m[1].toLowerCase()]}-01`;
  m = s.match(/^(\d{4})$/);
  if (m) return `${m[1]}-01-01`;
  return undefined;
}

/** Goodreads lists authors as "Last, First". The site uses "First Last". */
export function flipAuthor(raw: string): string {
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 2) return `${parts[1]} ${parts[0]}`;
  return raw.trim();
}

function parseReview(row: string): string | undefined {
  const cell = field(row, "review") ?? "";
  // The full review sits in a hidden span; the visible one may be cut short.
  const full =
    cell.match(/<span id="freeTextreview\d+"[^>]*>([\s\S]*?)<\/span>/i) ??
    cell.match(/<span id="freeTextContainer[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
  // No review → the cell only holds a "Write a review" link, so no span.
  if (!full) return undefined;
  const v = text(full[1]);
  return v && !/^(none|write a review)$/i.test(v) ? v : undefined;
}

/** Parse every book row on one shelf page. Ratings below 4 are kept; callers filter. */
export function parseShelfPage(html: string): Book[] {
  const rows = html.split(/<(?:tr|div)[^>]+id="review_\d+"/i).slice(1);
  const out: Book[] = [];
  for (const raw of rows) {
    // Old table layout ends rows with </tr>. In the div layout, the split
    // already ends each row where the next one starts.
    const row = raw.split(/<\/tr>/i)[0];
    const titleCell = field(row, "title") ?? "";
    const link = titleCell.match(/<a([^>]*href="\/book\/show\/(\d+)[^"]*"[^>]*)>([\s\S]*?)<\/a>/i);
    if (!link) continue;
    const id = link[2];
    const titleAttr = link[1].match(/title="([^"]*)"/i);
    const title = (titleAttr ? decodeEntities(titleAttr[1]) : text(link[3])).trim();
    if (!title) continue;

    const authorCell = field(row, "author") ?? "";
    const authorLink = authorCell.match(/<a[^>]*>([\s\S]*?)<\/a>/i);
    const author = flipAuthor(text(authorLink ? authorLink[1] : authorCell));

    const isbnRaw = value(row, "isbn13")?.replace(/[^\dX]/gi, "");
    const isbn13 = isbnRaw && /^\d{13}$/.test(isbnRaw) ? isbnRaw : undefined;

    const dateCell = field(row, "date_read") ?? "";
    const dateSpan = dateCell.match(/class="date_read_value"[^>]*>([^<]+)</i);
    const dateRead = parseShelfDate(dateSpan ? dateSpan[1] : value(row, "date_read"));

    const pagesRaw = value(row, "num_pages")?.match(/[\d,]+/)?.[0].replace(/,/g, "");
    const pages = pagesRaw ? parseInt(pagesRaw, 10) || undefined : undefined;

    // Prefer the original publication year when the column is present.
    const yearRaw =
      value(row, "date_pub")?.match(/(\d{4})\s*$/)?.[1] ??
      value(row, "date_pub_edition")?.match(/(\d{4})\s*$/)?.[1];
    const yearPublished = yearRaw ? parseInt(yearRaw, 10) : undefined;

    const coverCell = field(row, "cover") ?? "";
    const img = coverCell.match(/<img[^>]+src="([^"]+)"/i)?.[1];
    // Drop the thumbnail size suffix (e.g. "._SY75_") to get the full image.
    const coverUrl = img && !/nophoto/i.test(img) ? img.replace(/\._S[XY]\d+_/, "") : undefined;

    const myReview = parseReview(row);

    out.push({
      id,
      title,
      author,
      myRating: parseRating(row),
      ...(myReview ? { myReview } : {}),
      shelves: [],
      ...(dateRead ? { dateRead } : {}),
      ...(pages ? { pages } : {}),
      ...(yearPublished ? { yearPublished } : {}),
      ...(isbn13 ? { isbn13 } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      goodreadsUrl: `https://www.goodreads.com/book/show/${id}`,
    });
  }
  return out;
}

/** True when a page had book rows at all, even if none parsed. */
export function hasReviewRows(html: string): boolean {
  return /<(?:tr|div)[^>]+id="review_\d+"/i.test(html);
}

export const SHELF_PAGE_SIZE = PER_PAGE;
