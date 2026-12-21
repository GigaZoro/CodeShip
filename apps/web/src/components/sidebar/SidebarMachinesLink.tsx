import { Link } from "@tanstack/react-router";

import { Button } from "../ui/button";
import { useSidebar } from "../ui/sidebar";
import { t } from "~/i18n";

/**
 * Wraps `onLeave` for an action in the sidebar that opens a page: it also closes the mobile sidebar
 * sheet, which would otherwise cover that page.
 */
export function useLeaveSidebar(onLeave: () => void): () => void {
  const { isMobile, setOpenMobile } = useSidebar();
  return () => {
    onLeave();
    if (isMobile) setOpenMobile(false);
  };
}

export function SidebarMachinesLink({ onFollow }: { onFollow: () => void }) {
  const follow = useLeaveSidebar(onFollow);
  return (
    <Button
      render={<Link to="/machines" />}
      variant="outline"
      size="xs"
      data-ui-usage="open-machines"
      onClick={follow}
    >
      {t("All machines and pairing")}
    </Button>
  );
}
