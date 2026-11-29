/**
 * sync-goodreads.ts — daily incremental sync of newly-loved books.
 *
 * Reads Aja's Goodreads "read" shelf for books she's rated 4 or 5 stars that
 * aren't in data/library.json yet, and ADDS them. Designed to run unattended on
 * a schedule (see .github/workflows/goodreads-sync.yml).
 *
 * Goodreads turned off shelf RSS feeds in late Oct 2026, so this now loads the
 * shelf page with Aja's logged-in session cookie (GOODREADS_COOKIE). See
 * scripts/goodreads-shelf.ts. When the cookie expires, the run fails with a
 * message saying to refresh it.
 *
 * Why a dedicated script instead of `npm run data`:
 *   • `npm run data` also runs build-curation.ts, which RESETS Aja's hand-picked
 *     shelves back to the starter — we must never clobber that on a cron.
 *   • build-library.ts rebuilds from the STATIC goodreads_export.csv, so any
 *     book read since that export would silently disappear. This sync is purely ADDITIVE: it reads the existing library,
 *     appends genuinely new 4–5★ books, and never removes or rewrites anything
 *     else. Running it a thousand times is a no-op once nothing new is loved.
 *
 * Output: rewrites data/library.json only when new books were added, and prints
 * a summary. Exit code is always 0 on success (the workflow decides whether to
 * commit by diffing the file); it exits non-zero on a real error (no cookie set,
 * expired session, or a shelf page it can't parse).
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Book } from "../lib/library";
import {
  SessionExpiredError,
  SHELF_PAGE_SIZE,
  fetchShelfPage,
  hasReviewRows,
  normalizeCookie,
  parseShelfPage,
} from "./goodreads-shelf";

// Aja's Goodreads user id (also in .env.example). Override with GOODREADS_USER_ID.
const DEFAULT_USER_ID = "16162062";
// Pages of the newest-read-first shelf to check. 100 books per page, so 3 pages
// covers a long gap between runs. We stop early once a page holds nothing new.
const MAX_PAGES = 3;

const ROOT = process.cwd();
const LIB_PATH = join(ROOT, "data", "library.json");
const REMOVED_PATH = join(ROOT, "data", "removed.json");
// Open Library likes a contact in the UA. Set SYNC_CONTACT_EMAIL to include one.
const CONTACT = process.env.SYNC_CONTACT_EMAIL?.trim();
const UA = `trythisbook/1.0 (personal book site${CONTACT ? `; contact ${CONTACT}` : ""})`;

// ── tiny helpers ──────────────────────────────────────────────────────────────
function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Open Library cover lookup (same approach as scripts/fetch-covers.ts) ───────
async function olSearch(params: string): Promise<number | undefined> {
  const url = `https://openlibrary.org/search.json?${params}&fields=cover_i&limit=1`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { "user-agent": UA } });
      if (res.status === 429 || res.status >= 500) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      if (!res.ok) return undefined;
      const json = (await res.json()) as { docs?: { cover_i?: number }[] };
      return json.docs?.[0]?.cover_i;
    } catch {
      await sleep(800);
    }
  }
  return undefined;
}

async function resolveCover(b: Book): Promise<string | undefined> {
  let coverId: number | undefined;
  if (b.isbn13) coverId = await olSearch(`isbn=${encodeURIComponent(b.isbn13)}`);
  if (!coverId) {
    coverId = await olSearch(
      `title=${encodeURIComponent(b.title)}&author=${encodeURIComponent(b.author)}`
    );
  }
  if (coverId) return `https://covers.openlibrary.org/b/id/${coverId}-L.jpg`;
  return b.coverUrl; // fall back to the Goodreads image already on the record
}

function loadRemoved(): { ids: Set<string>; authors: string[] } {
  if (!existsSync(REMOVED_PATH)) return { ids: new Set(), authors: [] };
  try {
    const rm = JSON.parse(readFileSync(REMOVED_PATH, "utf8")) as {
      ids?: string[];
      authors?: string[];
    };
    return {
      ids: new Set(rm.ids ?? []),
      authors: (rm.authors ?? []).map((a) => a.toLowerCase()),
    };
  } catch {
    return { ids: new Set(), authors: [] };
  }
}

async function main() {
  const rawCookie = process.env.GOODREADS_COOKIE;
  if (!rawCookie?.trim()) {
    console.error(
      "✗ GOODREADS_COOKIE is not set — nothing to sync.\n" +
        "  Copy the cookie from a logged-in goodreads.com tab (see README)."
    );
    process.exit(1);
  }
  const cookie = normalizeCookie(rawCookie);
  const userId = process.env.GOODREADS_USER_ID?.trim() || DEFAULT_USER_ID;
  if (!existsSync(LIB_PATH)) {
    console.error(`✗ ${LIB_PATH} missing — run \`npm run data\` first.`);
    process.exit(1);
  }

  const library = JSON.parse(readFileSync(LIB_PATH, "utf8")) as Book[];
  const known = new Set(library.map((b) => b.id));
  const removed = loadRemoved();
  const isRemoved = (b: Book) =>
    removed.ids.has(b.id) ||
    removed.authors.some((a) => b.author.toLowerCase().includes(a));

  console.log(`Library has ${library.length} book(s). Reading Goodreads shelf…`);
  const shelf: Book[] = [];
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const html = await fetchShelfPage(userId, cookie, page);
      const books = parseShelfPage(html);
      if (page === 1 && books.length === 0) {
        // Signed in but nothing parsed: either an empty shelf or new markup.
        throw new Error(
          hasReviewRows(html)
            ? "shelf page has book rows but none could be parsed — Goodreads may have changed its layout"
            : "shelf page loaded but contained no books"
        );
      }
      shelf.push(...books);
      console.log(`  page ${page}: ${books.length} book(s)`);
      // Newest-read first: once a page has no new loved book, older pages
      // won't either. (Books under 4★ never go in the library, so skip them.)
      const anyNew = books.some(
        (b) => b.myRating >= 4 && !known.has(b.id) && !isRemoved(b)
      );
      if (books.length < SHELF_PAGE_SIZE || !anyNew) break;
      await sleep(1500);
    }
  } catch (e) {
    if (e instanceof SessionExpiredError) {
      console.error(
        `✗ Goodreads session expired (${e.message}).\n` +
          "  Sign in to goodreads.com, copy a fresh cookie, and update the\n" +
          "  GOODREADS_COOKIE repo secret (see README). library.json untouched."
      );
    } else {
      console.error(`✗ Shelf fetch failed (${e}). Leaving library.json untouched.`);
    }
    process.exit(1);
  }

  const candidates = shelf.filter((b) => b.myRating >= 4); // only books Aja loved
  const fresh = candidates.filter(
    (b) => !known.has(b.id) && !isRemoved(b)
  );

  console.log(
    `Shelf: ${candidates.length} book(s) rated 4–5★ in the newest ${shelf.length} · ${fresh.length} new to the site.`
  );

  if (fresh.length === 0) {
    console.log("Nothing new. Library unchanged.");
    return;
  }

  // Resolve a real cover for each new book (best-effort).
  for (const b of fresh) {
    b.coverUrl = await resolveCover(b);
    console.log(
      `  + ${b.myRating}★  ${b.title} — ${b.author}${b.coverUrl ? "" : "  (no cover)"}`
    );
    await sleep(300);
  }

  // Append and re-sort newest-read first, matching build-library.ts.
  const merged = [...library, ...fresh];
  merged.sort((a, b) => (b.dateRead ?? "").localeCompare(a.dateRead ?? ""));
  writeFileSync(LIB_PATH, JSON.stringify(merged, null, 2) + "\n");

  console.log(
    `\n✓ Added ${fresh.length} new book(s) to ${LIB_PATH} (now ${merged.length}).`
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
