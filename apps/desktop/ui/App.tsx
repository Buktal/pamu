/**
 * Desktop application root mounting global UI providers and the single `<DesktopShell />`
 * composition root from `@/features/shell`.
 */
import { LucideProvider } from "lucide-react";
import { MotionConfig } from "motion/react";
import { AppToaster } from "@/components/AppToaster";
import { DEFAULT_LUCIDE_STROKE_WIDTH } from "@/components/icons";
import { TooltipProvider } from "@/components/Overlays";
import { DesktopShell } from "@/features/shell";

// Mounts root-level motion, icon, toast, and tooltip providers around the desktop shell.
function App() {
  return (
    <MotionConfig reducedMotion="user">
      <LucideProvider strokeWidth={DEFAULT_LUCIDE_STROKE_WIDTH}>
        <AppToaster>
          <TooltipProvider delay={300}>
            <DesktopShell />
          </TooltipProvider>
        </AppToaster>
      </LucideProvider>
    </MotionConfig>
  );
}

export default App;
