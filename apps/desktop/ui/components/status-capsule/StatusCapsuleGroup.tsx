/**
 * Provider coordinating sibling composer-dock status capsules so only one popover stays open at a time.
 */

import { type ReactNode, useMemo, useState } from "react";
import { StatusCapsuleContext } from "./useStatusCapsuleOpen";

// Coordinates sibling composer-dock status capsules so only one popover stays open at a time.
export function StatusCapsuleGroup({ children }: { children: ReactNode }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const value = useMemo(() => ({ openId, setOpenId }), [openId]);
  return (
    <StatusCapsuleContext.Provider value={value}>
      {children}
    </StatusCapsuleContext.Provider>
  );
}
