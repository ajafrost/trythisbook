/**
 * goodreadsImport.ts — add newly-loved books from a Goodreads page Aja has open.
 *
 * Goodreads turned off shelf RSS in Oct 2026 and, in Dec 2026, put a bot check
 * in front of shelf pages, so nothing unattended can read the shelf any more.
 * Instead, Aja clicks a bookmark while looking at her "read" shelf. It reads the
 * rows already on screen and opens /admin/import with them in the URL fragment
 * (which browsers never send to a server). She confirms there, and
 * /api/admin/add-books commits them to data/library.json.
 */
import type { Book } from "./library";

/** What the bookmark sends per book: raw text, cleaned up by toBook(). */
export type RawBook = {
  id: string;
  title: string;
  author: string;
  rating: string;
  date?: string;
  pages?: string;
  pub?: string;
  isbn13?: string;
  cover?: string;
  review?: string;
};

export const HASH_PREFIX = "#books=";
export const MAX_BOOKS = 100; // one shelf page

export function shelfUrl(userId: string): string {
  return `https://www.goodreads.com/review/list/${userId}?shelf=read&sort=date_read&order=d&per_page=100`;
}

/**
 * The bookmark itself. Written as a string (not a function) so the build can't
 * rewrite it. Off the shelf page, a click just takes you there. It insists on
 * this user's own shelf because other people's show THEIR ratings.
 */
export function bookmarkletHref(userId: string, origin: string): string {
  const src = `(function(){
var shelf=${JSON.stringify(shelfUrl(userId))};
var q=new URLSearchParams(location.search);
if(!/(^|\\.)goodreads\\.com$/.test(location.hostname)||!/^\\/review\\/list\\/${userId}(\\D|$)/.test(location.pathname)||q.get('shelf')!=='read'||q.get('sort')!=='date_read'||q.get('order')!=='d'||q.get('per_page')!=='100'){location.href=shelf;return;}
var rows=[].slice.call(document.querySelectorAll('[id^="review_"]')).filter(function(r){return /^review_\\d+$/.test(r.id);});
if(!rows.length){alert('No books found on this page. Wait for it to finish loading, then try again. If it keeps happening, Goodreads may have changed its layout.');return;}
var seen=0,out=[];
rows.forEach(function(r){
var v=function(n){var e=r.querySelector('.field.'+n+' .value');return e?e.textContent.replace(/\\s+/g,' ').trim():'';};
var a=r.querySelector('.field.title a[href*="/book/show/"]');
var s=r.querySelector('.field.rating [data-rating]');
var m=a&&a.getAttribute('href').match(/\\/book\\/show\\/(\\d+)/);
if(!m||!s)return;
seen++;
if(!(parseFloat(s.getAttribute('data-rating'))>=4))return;
var au=r.querySelector('.field.author a'),d=r.querySelector('.field.date_read .date_read_value'),i=r.querySelector('.field.cover img');
var rv=r.querySelector('.field.review span[id^="freeTextreview"]')||r.querySelector('.field.review span[id^="freeTextContainer"]'),t='';
if(rv){var c=rv.cloneNode(true);c.querySelectorAll('br').forEach(function(b){b.replaceWith('\\n');});t=c.textContent.trim();}
out.push({id:m[1],title:(a.getAttribute('title')||a.textContent).trim(),author:au?au.textContent.trim():v('author'),rating:s.getAttribute('data-rating'),date:d?d.textContent.trim():'',pages:v('num_pages'),pub:v('date_pub')||v('date_pub_edition'),isbn13:v('isbn13'),cover:i?i.src:'',review:t});
});
if(!seen){alert('Found your shelf but could not read the books. Goodreads may have changed its layout.');return;}
var u=${JSON.stringify(origin + "/admin/import" + HASH_PREFIX)}+encodeURIComponent(JSON.stringify(out));
if(!window.open(u,'_blank'))location.href=u;
})()`;
  return "javascript:" + encodeURIComponent(src);
}

// ── Clean-up (runs on the server too: never trust the fragment) ──────────────

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "Nov 03, 2026" → "2026-11-03"; "Nov 2026" → "2026-11-01"; "2026" → "2026-01-01". */
export function parseShelfDate(raw?: string): string | undefined {
  const s = raw?.trim() ?? "";
  if (/^\d{4}$/.test(s)) return `${s}-01-01`;
  const m = s.match(/^([A-Za-z]{3})[a-z]*\.? (?:(\d{1,2}), )?(\d{4})/);
  const month = m ? MONTHS.indexOf(m[1].toLowerCase()) + 1 : 0;
  if (!m || !month) return undefined;
  return `${m[3]}-${String(month).padStart(2, "0")}-${(m[2] ?? "1").padStart(2, "0")}`;
}

/** Goodreads lists authors as "Last, First". The site uses "First Last". */
export function flipAuthor(raw: string): string {
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  return parts.length === 2 ? `${parts[1]} ${parts[0]}` : raw.trim();
}

/** Full-size cover from a Goodreads thumbnail, or undefined if it isn't one. */
function coverUrl(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    const trusted = /(^|\.)(gr-assets\.com|media-amazon\.com|ssl-images-amazon\.com)$/;
    if (u.protocol !== "https:" || !trusted.test(u.hostname)) return undefined;
    if (/nophoto/i.test(u.pathname)) return undefined;
    return u.href.replace(/\._S[XY]\d+_/, "");
  } catch {
    return undefined;
  }
}

/** Validated library record, or null if it isn't a readable 4–5★ book. */
export function toBook(input: unknown): Book | null {
  if (!input || typeof input !== "object") return null;
  const o = input as Record<string, unknown>;
  const str = (k: keyof RawBook, max: number) =>
    typeof o[k] === "string" ? (o[k] as string).trim().slice(0, max) : "";

  const id = str("id", 20);
  const title = str("title", 500);
  const author = flipAuthor(str("author", 300));
  // Goodreads has half stars; the site doesn't. Round down: 4.5 is still loved.
  const myRating = Math.floor(Number(str("rating", 5)));
  if (!/^\d+$/.test(id) || !title || !author) return null;
  if (!(myRating >= 4 && myRating <= 5)) return null;

  const myReview = str("review", 20000);
  const dateRead = parseShelfDate(str("date", 40));
  const pages = parseInt(str("pages", 20).replace(/,/g, ""), 10);
  const year = str("pub", 40).match(/(\d{4})$/)?.[1];
  const isbn13 = str("isbn13", 20).replace(/\D/g, "");
  const cover = coverUrl(str("cover", 500));
  return {
    id,
    title,
    author,
    myRating,
    ...(myReview && !/^(none|write a review)$/i.test(myReview) ? { myReview } : {}),
    shelves: [],
    ...(dateRead ? { dateRead } : {}),
    ...(pages > 0 ? { pages } : {}),
    ...(year ? { yearPublished: Number(year) } : {}),
    ...(/^\d{13}$/.test(isbn13) ? { isbn13 } : {}),
    ...(cover ? { coverUrl: cover } : {}),
    goodreadsUrl: `https://www.goodreads.com/book/show/${id}`,
  };
}

/** Same book in another edition? Ignores subtitles, series and punctuation. */
export function workKey(b: { title: string; author: string }): string {
  const norm = (s: string) =>
    s.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return `${norm(b.title.replace(/\s*\(.*$/, "").split(":")[0])}|${norm(b.author)}`;
}

export type Removed = { ids?: string[]; authors?: string[] };

/** Books not in the library yet and not on the "keep off the site" list. */
export function newBooks(books: Book[], library: Book[], removed: Removed): Book[] {
  const skip = new Set([...library.map((b) => b.id), ...(removed.ids ?? [])]);
  const authors = (removed.authors ?? []).map((a) => a.toLowerCase());
  return books.filter((b) => {
    if (skip.has(b.id)) return false;
    skip.add(b.id);
    return !authors.some((a) => b.author.toLowerCase().includes(a));
  });
}

/** Append and re-sort newest-read first, matching build-library.ts. */
export function mergeBooks(library: Book[], added: Book[]): Book[] {
  return [...library, ...added].sort((a, b) =>
    (b.dateRead ?? "").localeCompare(a.dateRead ?? "")
  );
}
