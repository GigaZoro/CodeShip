import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { t } from "~/i18n";

import releaseNotes from "virtual:release-notes";
import ChatMarkdown from "./ChatMarkdown";
import { Button } from "./ui/button";
import { DialogFooter, DialogPanel } from "./ui/dialog";

const ENTRIES_PER_PAGE = 10;
const entries = releaseNotes.trim().split(/(?=^## )/m);

/** The entries that contain `search`, a page at a time. Import it on demand: it carries every note the app ever shipped. */
export default function ReleaseNotesHistory({ search }: { readonly search: string }) {
  const [page, setPage] = useState(0);
  const matches = search
    ? entries.filter((entry) => entry.toLowerCase().includes(search))
    : entries;
  const pages = Math.ceil(matches.length / ENTRIES_PER_PAGE);
  const offset = page * ENTRIES_PER_PAGE;
  return (
    <>
      <DialogPanel key={page}>
        {matches.length > 0 ? (
          <div className="divide-y divide-border">
            {matches.slice(offset, offset + ENTRIES_PER_PAGE).map((entry) => {
              const date = /^## (\d{4}-\d{2}-\d{2}) — /.exec(entry);
              return (
                <article key={entry} className="grid gap-1 py-4 first:pt-0 last:pb-0">
                  {date ? (
                    <time dateTime={date[1]} className="text-xs tabular-nums text-muted-foreground">
                      {date[1]}
                    </time>
                  ) : null}
                  <ChatMarkdown
                    text={date ? `## ${entry.slice(date[0].length)}` : entry}
                    cwd={undefined}
                    parseRawHtml={false}
                  />
                </article>
              );
            })}
          </div>
        ) : (
          <p role="status">{t("No results found.")}</p>
        )}
      </DialogPanel>
      {pages > 1 && (
        <DialogFooter>
          <div className="flex items-center justify-end gap-2">
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={t("Previous page")}
              disabled={page === 0}
              onClick={() => setPage(page - 1)}
            >
              <ChevronLeftIcon aria-hidden />
            </Button>
            <span role="status" className="text-sm tabular-nums">
              {t("Page {page} of {total}", { page: page + 1, total: pages })}
            </span>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={t("Next page")}
              disabled={page + 1 === pages}
              onClick={() => setPage(page + 1)}
            >
              <ChevronRightIcon aria-hidden />
            </Button>
          </div>
        </DialogFooter>
      )}
    </>
  );
}
