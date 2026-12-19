import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { ADMIN_COOKIE, isAuthed } from "@/lib/adminAuth";
import type { Book } from "@/lib/library";
import { MAX_BOOKS, mergeBooks, newBooks, toBook } from "@/lib/goodreadsImport";
import removed from "@/data/removed.json";

export const runtime = "nodejs";

const REPO = process.env.GITHUB_REPO || "ajafrost/trythisbook";
const BRANCH = process.env.GITHUB_BRANCH || "main";
const API = `https://api.github.com/repos/${REPO}/contents/data/library.json`;

type Result =
  | { ok: true; added: number }
  | { ok: false; status: number; error: string };

// Adds to the library as it is on GitHub right now, not as last deployed, so
// clicking twice (or before a redeploy finishes) can't add a book twice.
async function commit(token: string, books: Book[]): Promise<Result> {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "ttb-admin",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const getRes = await fetch(`${API}?ref=${BRANCH}`, { headers, cache: "no-store" });
  if (!getRes.ok) {
    return { ok: false, status: getRes.status, error: `read failed (${getRes.status})` };
  }
  const cur = (await getRes.json()) as { sha: string; content: string };
  // GitHub leaves `content` empty for files over 1 MB. Stop rather than
  // mistake that for an empty library and overwrite it.
  if (!cur.content) {
    return { ok: false, status: 500, error: "library.json is too big to read" };
  }
  const library = JSON.parse(
    Buffer.from(cur.content, "base64").toString("utf8")
  ) as Book[];

  const added = newBooks(books, library, removed);
  if (added.length === 0) return { ok: true, added: 0 };

  const message =
    added.length === 1
      ? `Add from Goodreads: ${added[0].title}`.slice(0, 72)
      : `Add ${added.length} books from Goodreads`;
  const putRes = await fetch(API, {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({
      message,
      content: Buffer.from(
        JSON.stringify(mergeBooks(library, added), null, 2) + "\n"
      ).toString("base64"),
      sha: cur.sha,
      branch: BRANCH,
    }),
  });
  if (putRes.ok) return { ok: true, added: added.length };
  return { ok: false, status: putRes.status, error: `commit failed (${putRes.status})` };
}

export async function POST(req: Request) {
  const jar = await cookies();
  if (!isAuthed(jar.get(ADMIN_COOKIE)?.value)) {
    return NextResponse.json({ error: "Not authorized." }, { status: 401 });
  }
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    return NextResponse.json(
      { error: "Saving isn't configured (set GITHUB_TOKEN)." },
      { status: 503 }
    );
  }

  const body = (await req.json().catch(() => null)) as { books?: unknown } | null;
  const raw = body?.books;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BOOKS) {
    return NextResponse.json({ error: "Bad request." }, { status: 400 });
  }
  const books = raw.map(toBook);
  if (!books.every((b): b is Book => b !== null)) {
    return NextResponse.json({ error: "Invalid book." }, { status: 400 });
  }

  // One retry in case the file changed between read and write (sha conflict).
  let res = await commit(token, books);
  if (!res.ok && res.status === 409) res = await commit(token, books);
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: 502 });
  return NextResponse.json({ ok: true, added: res.added });
}
