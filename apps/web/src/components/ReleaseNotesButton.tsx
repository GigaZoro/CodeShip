import { NotebookTextIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { t } from "~/i18n";

import { RenderErrorBoundary } from "./RenderErrorBoundary";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogCreateHandle,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Spinner } from "./ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

// The history is every note the app ever shipped, and most visits never open it.
const ReleaseNotesHistory = lazy(() => import("./ReleaseNotesHistory"));

function ReleaseNotes() {
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase();
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("Release notes")}</DialogTitle>
        <DialogDescription>
          {t("Changes included in this version of T3.CodeShip.")}
        </DialogDescription>
        <Input
          type="search"
          aria-label={t("Search release notes")}
          placeholder={t("Search release notes")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </DialogHeader>
      <RenderErrorBoundary
        fallback={
          <DialogPanel>
            <p role="alert">{t("Could not load the release notes.")}</p>
            {/* Browsers remember a failed import, so only a reload asks for it again. */}
            <Button
              className="mt-3"
              variant="outline"
              size="sm"
              onClick={() => window.location.reload()}
            >
              {t("Reload app")}
            </Button>
          </DialogPanel>
        }
      >
        <Suspense
          fallback={
            <DialogPanel>
              <Spinner size="md" tone="muted" />
            </DialogPanel>
          }
        >
          <ReleaseNotesHistory key={search} search={search} />
        </Suspense>
      </RenderErrorBoundary>
    </>
  );
}

const releaseNotesDialog = DialogCreateHandle();

export function openReleaseNotes() {
  releaseNotesDialog.open(null);
}

export function ReleaseNotesDialog() {
  return (
    <Dialog handle={releaseNotesDialog}>
      <DialogPopup className="max-w-2xl">
        <ReleaseNotes />
      </DialogPopup>
    </Dialog>
  );
}

export function ReleaseNotesButton({ onBackdrop = false }: { readonly onBackdrop?: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <DialogTrigger
            handle={releaseNotesDialog}
            render={
              <Button
                className="relative top-auto translate-y-0 [-webkit-app-region:no-drag]"
                variant={onBackdrop ? "media-navigation" : "ghost-muted"}
                size="icon-sm"
                aria-label={t("Release notes")}
              />
            }
          />
        }
      >
        <NotebookTextIcon aria-hidden className="size-4" />
      </TooltipTrigger>
      <TooltipPopup side="bottom">{t("Release notes")}</TooltipPopup>
    </Tooltip>
  );
}
