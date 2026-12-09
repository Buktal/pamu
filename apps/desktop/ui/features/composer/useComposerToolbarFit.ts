/**
 * Deterministic narrow-window toolbar collapse hook (`useComposerToolbarFit`).
 * Measures overflow on a hidden `inert` cloned probe (preventing hover loss, tooltip flicker,
 * and live layout jitter) and steps monotonically through `[data-composer-collapse-priority]`
 * stages: permission mode label ("0") -> reasoning effort label ("1") -> provider/model compact
 * ("2") -> icon-only model trigger ("3").
 */
import { type RefObject, useLayoutEffect, useRef } from "react";

export const COMPOSER_COLLAPSE_PRIORITIES = ["0", "1", "2", "3"] as const;

export type ComposerCollapsePriority =
  (typeof COMPOSER_COLLAPSE_PRIORITIES)[number];

export interface FitComposerToolbarOptions {
  iconOnly?: boolean;
}

// Measures horizontal overflow in pixels between leading actions, trailing actions, and the toolbar root.
export function measureComposerToolbarOverflow(root: HTMLElement): number {
  const available = root.querySelector<HTMLElement>(
    "[data-composer-leading-actions]",
  );
  const content = root.querySelector<HTMLElement>(
    "[data-composer-leading-content]",
  );
  if (!available || !content) return 0;

  const trailing = root.querySelector<HTMLElement>(
    "[data-composer-trailing-actions]",
  );
  const contentWidth = content.getBoundingClientRect().width;
  const parsedGap =
    typeof getComputedStyle === "function"
      ? Number.parseFloat(getComputedStyle(root).columnGap)
      : Number.NaN;
  const gap = Number.isFinite(parsedGap) ? parsedGap : 8;

  return Math.max(
    0,
    contentWidth - available.getBoundingClientRect().width,
    trailing
      ? contentWidth +
          trailing.getBoundingClientRect().width +
          gap -
          root.getBoundingClientRect().width
      : 0,
  );
}

// Resets all compact data attributes on a toolbar element (or probe) and steps deterministically until overflow <= 0.
export function fitComposerToolbar(
  root: HTMLElement,
  { iconOnly = false }: FitComposerToolbarOptions = {},
): void {
  const available = root.querySelector<HTMLElement>(
    "[data-composer-leading-actions]",
  );
  const content = root.querySelector<HTMLElement>(
    "[data-composer-leading-content]",
  );
  if (!available || !content) return;

  const controls = root.querySelectorAll<HTMLElement>(
    "[data-composer-collapse-priority]",
  );
  // Always measure from the fully expanded layout so widening or shorter i18n copy restores labels cleanly.
  delete root.dataset.composerModelIcon;
  delete root.dataset.composerProviderCompact;
  for (const control of controls) {
    delete control.dataset.composerCompact;
  }

  const overflow = iconOnly
    ? () => Number.POSITIVE_INFINITY
    : () => measureComposerToolbarOverflow(root);

  for (const priority of COMPOSER_COLLAPSE_PRIORITIES) {
    if (overflow() <= 0) return;
    for (const control of controls) {
      if (control.dataset.composerCollapsePriority === priority) {
        control.dataset.composerCompact = "true";
      }
    }
    if (
      priority === "2" &&
      root.querySelector("[data-composer-provider-control]")
    ) {
      root.dataset.composerProviderCompact = "true";
    }
    if (priority === "3") {
      root.dataset.composerModelIcon = "true";
    }
  }
}

// Observes toolbar dimensions and text mutations, applying collapse attributes measured on an offscreen inert probe.
export function useComposerToolbarFit({
  iconOnly = false,
}: FitComposerToolbarOptions = {}): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;

    const update = () => {
      if (iconOnly) {
        fitComposerToolbar(root, { iconOnly });
        return;
      }
      if (!root.parentElement || root.getBoundingClientRect().width <= 0) {
        return;
      }

      // Fast path: when already fully expanded and fitting cleanly, avoid unnecessary probe cloning.
      if (
        !root.dataset.composerModelIcon &&
        !root.dataset.composerProviderCompact &&
        !root.querySelector("[data-composer-compact]") &&
        measureComposerToolbarOverflow(root) <= 0
      ) {
        return;
      }

      // Measure expansion/collapse on a hidden inert clone so live buttons never jitter or lose hover/focus.
      const probe = root.cloneNode(true) as HTMLElement;
      probe.setAttribute("aria-hidden", "true");
      probe.inert = true;
      Object.assign(probe.style, {
        position: "absolute",
        visibility: "hidden",
        pointerEvents: "none",
        width: `${root.getBoundingClientRect().width}px`,
        left: "0",
        top: "0",
      });
      root.parentElement.append(probe);
      try {
        fitComposerToolbar(probe);
        for (const key of [
          "composerModelIcon",
          "composerProviderCompact",
        ] as const) {
          if (probe.dataset[key]) {
            root.dataset[key] = probe.dataset[key];
          } else {
            delete root.dataset[key];
          }
        }
        const live = root.querySelectorAll<HTMLElement>(
          "[data-composer-collapse-priority]",
        );
        const measured = probe.querySelectorAll<HTMLElement>(
          "[data-composer-collapse-priority]",
        );
        live.forEach((control, index) => {
          const compactValue = measured[index]?.dataset.composerCompact;
          if (compactValue) {
            control.dataset.composerCompact = compactValue;
          } else {
            delete control.dataset.composerCompact;
          }
        });
      } finally {
        probe.remove();
      }
    };

    const resize =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    const observe = () => {
      resize?.disconnect();
      resize?.observe(root);
      for (const element of root.querySelectorAll<HTMLElement>(
        "[data-composer-leading-actions], [data-composer-leading-content], [data-composer-trailing-actions]",
      )) {
        resize?.observe(element);
      }
      update();
    };

    // Do not observe attributes so writing `data-composer-compact` cannot trigger recursive re-measurement.
    const mutations =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(observe);
    mutations?.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    observe();

    return () => {
      resize?.disconnect();
      mutations?.disconnect();
    };
  }, [iconOnly]);

  return ref;
}
