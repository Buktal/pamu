/**
 * Decoupled Zustand registry connecting the active composer's attachment intake to
 * layer-neutral viewers such as `ImageLightboxDialog` without cross-feature imports.
 * Capturing synchronously before async export guarantees images never land on a switched thread.
 */
import { create } from "zustand";

export interface AnnotatedComposerImagePayload {
  fileName: string;
  dataBase64: string;
  sizeBytes: number;
  previewUrl: string | null;
}

export interface CapturedImageComposerTarget {
  scopeKey: string;
  append: (payload: AnnotatedComposerImagePayload) => boolean;
}

interface RegisteredReceiver {
  id: number;
  scopeKey: string;
  disabled: boolean;
  isAlive: () => boolean;
  append: (payload: AnnotatedComposerImagePayload) => boolean;
}

interface ImageComposerTargetStoreState {
  receivers: RegisteredReceiver[];
  registerReceiver: (entry: {
    scopeKey: string;
    disabled: boolean;
    append: (payload: AnnotatedComposerImagePayload) => boolean;
  }) => () => void;
  reset: () => void;
}

let nextReceiverId = 1;

export const useImageComposerTargetStore =
  create<ImageComposerTargetStoreState>((set) => ({
    receivers: [],
    registerReceiver: (entry) => {
      const id = nextReceiverId++;
      let alive = true;
      const receiver: RegisteredReceiver = {
        id,
        scopeKey: entry.scopeKey,
        disabled: entry.disabled,
        isAlive: () => alive,
        append: entry.append,
      };
      set((state) => ({ receivers: [...state.receivers, receiver] }));
      return () => {
        alive = false;
        set((state) => ({
          receivers: state.receivers.filter((item) => item.id !== id),
        }));
      };
    },
    reset: () => set({ receivers: [] }),
  }));

// Synchronously captures the latest mounted enabled composer receiver for async image exports.
export function captureActiveImageComposerTarget(): CapturedImageComposerTarget | null {
  const { receivers } = useImageComposerTargetStore.getState();
  for (let i = receivers.length - 1; i >= 0; i -= 1) {
    const receiver = receivers[i];
    if (!receiver || receiver.disabled || !receiver.isAlive()) continue;
    return {
      scopeKey: receiver.scopeKey,
      append: (payload) => {
        const current = useImageComposerTargetStore
          .getState()
          .receivers.find((item) => item.id === receiver.id);
        if (!current || current.disabled || !current.isAlive()) {
          return false;
        }
        return current.append(payload);
      },
    };
  }
  return null;
}

// Returns whether any mounted enabled composer can currently receive exported lightbox images.
export function useCanAppendImageToComposer(): boolean {
  return useImageComposerTargetStore((state) =>
    state.receivers.some((item) => !item.disabled && item.isAlive()),
  );
}
