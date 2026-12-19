"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import type { Book } from "@/lib/library";
import {
  HASH_PREFIX,
  bookmarkletHref,
  newBooks,
  toBook,
  workKey,
  type RawBook,
} from "@/lib/goodreadsImport";

type Item = { raw: RawBook; book: Book; maybeDupe: boolean };
type View =
  | { kind: "loading" }
  | { kind: "setup" } // opened directly, not from the bookmark
  | { kind: "unreadable" }
  | { kind: "review"; items: Item[] }
  | { kind: "done"; added: number };

export default function GoodreadsImport({
  userId,
  shelfHref,
  skipIds,
  skipAuthors,
  knownWorks,
}: {
  userId: string;
  shelfHref: string;
  skipIds: string[];
  skipAuthors: string[];
  knownWorks: string[];
}) {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const { hash } = window.location;
    if (!hash.startsWith(HASH_PREFIX)) {
      setView({ kind: "setup" });
      return;
    }
    try {
      const raws = JSON.parse(
        decodeURIComponent(hash.slice(HASH_PREFIX.length))
      ) as RawBook[];
      const works = new Set(knownWorks);
      const rawById = new Map(raws.map((r) => [r.id, r]));
      const books = raws.map(toBook).filter((b): b is Book => b !== null);
      if (raws.length > 0 && books.length === 0) throw new Error("no books");
      const items = newBooks(books, [], { ids: skipIds, authors: skipAuthors }).map(
        (book) => ({
          raw: rawById.get(book.id)!,
          book,
          maybeDupe: works.has(workKey(book)),
        })
      );
      setPicked(new Set(items.filter((i) => !i.maybeDupe).map((i) => i.book.id)));
      setView({ kind: "review", items });
    } catch {
      setView({ kind: "unreadable" });
    }
  }, [skipIds, skipAuthors, knownWorks]);

  function toggle(id: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  async function add(items: Item[]) {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/admin/add-books", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          books: items.filter((i) => picked.has(i.book.id)).map((i) => i.raw),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        added?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error || `Adding failed (${res.status}).`);
      // Drop the books from the address so a refresh doesn't offer them again.
      window.history.replaceState(null, "", window.location.pathname);
      setView({ kind: "done", added: json.added ?? 0 });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-3xl px-4 py-10 sm:px-6">
      <div className="flex items-baseline justify-between gap-4">
        <h1 className="font-serif text-3xl font-semibold text-ink">
          Add from Goodreads
        </h1>
        <Link
          href="/admin"
          className="font-mono text-xs uppercase tracking-wider text-ink-faint hover:text-signal"
        >
          Blurb editor
        </Link>
      </div>

      {view.kind === "setup" && <Setup userId={userId} shelfHref={shelfHref} />}

      {view.kind === "unreadable" && (
        <p className="mt-6 text-signal">
          Couldn&apos;t read the books the bookmark sent. Go back to your shelf and
          click it again.
        </p>
      )}

      {view.kind === "done" && (
        <p className="mt-6 text-ink-soft">
          {view.added === 0
            ? "Those books were already on the site, so nothing changed."
            : `Added ${view.added} ${view.added === 1 ? "book" : "books"}. Live in a couple of minutes. Covers and draft blurbs follow shortly after.`}
        </p>
      )}

      {view.kind === "review" && view.items.length === 0 && (
        <p className="mt-6 text-ink-soft">
          You&apos;re all caught up. Every 4–5★ book on that page has already been
          handled.
        </p>
      )}

      {view.kind === "review" && view.items.length > 0 && (
        <>
          <p className="mt-1 font-mono text-sm text-ink-soft">
            {view.items.length} new 4–5★ {view.items.length === 1 ? "book" : "books"}
          </p>
          <ul className="mt-4 divide-y divide-ink/10">
            {view.items.map(({ raw, book, maybeDupe }) => (
              <li key={book.id}>
                <label className="flex cursor-pointer items-center gap-4 py-4">
                  <input
                    type="checkbox"
                    checked={picked.has(book.id)}
                    onChange={() => toggle(book.id)}
                  />
                  {book.coverUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={raw.cover}
                      alt=""
                      className="h-20 w-[3.4rem] shrink-0 rounded object-cover shadow ring-1 ring-ink/10"
                    />
                  ) : (
                    <span className="h-20 w-[3.4rem] shrink-0 rounded bg-surface ring-1 ring-ink/10" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="font-serif text-lg font-semibold leading-tight text-ink">
                      {book.title}
                    </span>{" "}
                    <span className="font-mono text-xs text-accent-deep">
                      {"★".repeat(book.myRating)}
                    </span>
                    <span className="block text-sm text-ink-muted">
                      {book.author}
                      {book.dateRead && ` · read ${book.dateRead}`}
                    </span>
                    {maybeDupe && (
                      <span className="block text-sm text-signal">
                        You already have another edition of this in your library.
                      </span>
                    )}
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <button
            onClick={() => add(view.items)}
            disabled={busy || picked.size === 0}
            className="mt-4 rounded-xl bg-signal px-6 py-3 font-mono text-sm font-semibold uppercase tracking-wider text-canvas transition-colors hover:bg-signal-hover disabled:opacity-40"
          >
            {busy
              ? "Adding…"
              : `Add ${picked.size} ${picked.size === 1 ? "book" : "books"}`}
          </button>
          {error && <p className="mt-2 text-sm text-signal">{error}</p>}
        </>
      )}
    </div>
  );
}

function Setup({ userId, shelfHref }: { userId: string; shelfHref: string }) {
  return (
    <>
      <p className="mt-6 text-ink-soft">
        Drag this button to your bookmarks bar (⌘⇧B shows the bar in Chrome):
      </p>
      <p className="mt-4">
        <a
          // React refuses javascript: links in JSX, so set it on the element.
          ref={(el) => {
            el?.setAttribute("href", bookmarkletHref(userId, window.location.origin));
          }}
          onClick={(e) => e.preventDefault()}
          className="inline-block cursor-grab rounded-xl bg-ink px-5 py-3 font-mono text-sm font-semibold text-canvas"
        >
          Send to TryThisBook
        </a>
      </p>
      <p className="mt-6 text-ink-soft">
        Then, whenever you&apos;ve rated some books, open{" "}
        <a href={shelfHref} className="underline hover:text-signal">
          your Goodreads shelf
        </a>{" "}
        and click the bookmark. (Click it anywhere else and it takes you to the
        shelf first.) You&apos;ll see what&apos;s new before anything is added.
      </p>
    </>
  );
}
