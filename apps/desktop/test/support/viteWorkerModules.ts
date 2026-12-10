/** Supplies Vite-only worker module exports to Bun's DOM-free test runtime. */
import { mock } from "bun:test";

mock.module("@pierre/diffs/worker/worker.js?worker", () => ({
  default: class DiffsWorker {},
}));
