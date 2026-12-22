/**
 * Shared React context and hook coordinating sibling composer-dock status capsules
 * so at most one capsule popover remains open at a time.
 */
import * as React from "react";

interface StatusCapsuleContextValue {
  openId: string | null;
  setOpenId: (next: string | null) => void;
}

export const StatusCapsuleContext =
  React.createContext<StatusCapsuleContextValue | null>(null);

// Binds a status capsule popover's open state to the enclosing StatusCapsuleGroup, falling back to local state.
export function useStatusCapsuleOpen(
  capsuleId: string,
): [boolean, (open: boolean) => void] {
  const ctx = React.useContext(StatusCapsuleContext);
  const [localOpen, setLocalOpen] = React.useState(false);

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (ctx) {
        ctx.setOpenId(
          next ? capsuleId : ctx.openId === capsuleId ? null : ctx.openId,
        );
      } else {
        setLocalOpen(next);
      }
    },
    [capsuleId, ctx],
  );

  return [ctx ? ctx.openId === capsuleId : localOpen, setOpen];
}
