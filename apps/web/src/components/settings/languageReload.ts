import { t } from "~/i18n";
import { toastManager } from "../ui/toast";

/**
 * Offers the reload that puts a changed language to use. Every module reads the language once at
 * startup, and reloading unasked would drop work in progress. Returns a function that withdraws it.
 */
export function offerLanguageReload({
  title,
  description,
  saved,
}: {
  title: string;
  description: string;
  saved: Promise<unknown>;
}): () => void {
  const id = toastManager.add({
    type: "info",
    title,
    description,
    data: { source: "user-action" },
    actionProps: {
      children: t("Reload"),
      onClick: () => {
        toastManager.close(id);
        void saved.then(() => window.location.reload());
      },
    },
  });
  return () => toastManager.close(id);
}
