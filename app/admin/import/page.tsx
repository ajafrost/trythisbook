import type { Metadata } from "next";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ADMIN_COOKIE, isAuthed } from "@/lib/adminAuth";
import { readBooks } from "@/lib/library";
import { shelfUrl, workKey } from "@/lib/goodreadsImport";
import removed from "@/data/removed.json";
import GoodreadsImport from "@/components/GoodreadsImport";

export const metadata: Metadata = {
  title: "Add from Goodreads",
  robots: { index: false, follow: false },
};

const USER_ID = process.env.GOODREADS_USER_ID?.trim() || "16162062";

export default async function ImportPage() {
  const jar = await cookies();
  if (!isAuthed(jar.get(ADMIN_COOKIE)?.value)) {
    // Browsers carry the #books=… fragment through this redirect, and the login
    // page hands it back, so an expired login doesn't lose the books.
    redirect("/admin/login?next=/admin/import");
  }
  return (
    <GoodreadsImport
      userId={USER_ID}
      shelfHref={shelfUrl(USER_ID)}
      skipIds={[...readBooks.map((b) => b.id), ...removed.ids]}
      skipAuthors={removed.authors}
      knownWorks={readBooks.map(workKey)}
    />
  );
}
