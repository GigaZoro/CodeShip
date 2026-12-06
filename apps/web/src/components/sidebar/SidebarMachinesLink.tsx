import { Link } from "@tanstack/react-router";

import { Button } from "../ui/button";
import { t } from "~/i18n";

export function SidebarMachinesLink({ onFollow }: { onFollow: () => void }) {
  return (
    <Button
      render={<Link to="/machines" />}
      variant="outline"
      size="xs"
      data-ui-usage="open-machines"
      onClick={onFollow}
    >
      {t("All machines and pairing")}
    </Button>
  );
}
