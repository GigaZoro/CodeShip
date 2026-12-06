import { Link } from "@tanstack/react-router";

import { Button } from "../ui/button";
import { useSidebar } from "../ui/sidebar";
import { t } from "~/i18n";

/** Following it closes the mobile sidebar sheet too, which would otherwise cover the Machines page. */
export function SidebarMachinesLink({ onFollow }: { onFollow: () => void }) {
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <Button
      render={<Link to="/machines" />}
      variant="outline"
      size="xs"
      data-ui-usage="open-machines"
      onClick={() => {
        onFollow();
        if (isMobile) setOpenMobile(false);
      }}
    >
      {t("All machines and pairing")}
    </Button>
  );
}
