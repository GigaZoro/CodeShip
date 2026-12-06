import { Link } from "@tanstack/react-router";

import { t } from "~/i18n";

/** Pairing and access live here, while load and thread counts live on the Machines page. */
export function MachinesPageLink() {
  return (
    <Link
      to="/machines"
      className="w-fit text-sm text-foreground underline underline-offset-2 rounded-sm focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {t("See each machine's load and threads on the Machines page")}
    </Link>
  );
}
