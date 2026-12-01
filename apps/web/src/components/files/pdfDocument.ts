import { getDocument, GlobalWorkerOptions, PDFWorker } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import fallbackUrl from "pdfjs-dist/wasm/openjpeg_nowasm_fallback.js?url";

GlobalWorkerOptions.workerSrc = workerUrl;

const IDLE_WORKER_MS = 60_000;

type SharedWorkerState = {
  worker: PDFWorker;
  active: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  retired: boolean;
};

type PdfDocumentTask = ReturnType<typeof getDocument>;

let sharedWorker: SharedWorkerState | null = null;
const taskWorkers = new WeakMap<
  PdfDocumentTask,
  { state: SharedWorkerState; release: () => void }
>();

function clearIdleTimer(state: SharedWorkerState) {
  if (state.idleTimer !== null) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
}

function acquirePdfWorker(): SharedWorkerState {
  if (!sharedWorker || sharedWorker.retired || sharedWorker.worker.destroyed) {
    if (sharedWorker) clearIdleTimer(sharedWorker);
    const worker = new PDFWorker();
    const state: SharedWorkerState = { worker, active: 0, idleTimer: null, retired: false };
    sharedWorker = state;
    void worker.promise.catch(() => {
      clearIdleTimer(state);
      state.retired = true;
      if (sharedWorker === state) sharedWorker = null;
    });
  } else {
    clearIdleTimer(sharedWorker);
  }
  sharedWorker.active += 1;
  return sharedWorker;
}

function releasePdfWorker(state: SharedWorkerState) {
  state.active = Math.max(0, state.active - 1);
  if (state.active > 0) return;
  clearIdleTimer(state);
  if (state.worker.destroyed) {
    if (sharedWorker === state) sharedWorker = null;
    return;
  }
  if (state.retired) {
    if (sharedWorker === state) sharedWorker = null;
    state.worker.destroy();
    return;
  }
  if (sharedWorker === state) {
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (state.active === 0 && sharedWorker === state) {
        sharedWorker = null;
        state.worker.destroy();
      }
    }, IDLE_WORKER_MS);
  }
}

export function resetPdfWorker(task?: PdfDocumentTask) {
  if (task !== undefined) {
    const entry = taskWorkers.get(task);
    if (!entry) return;
    const { state, release } = entry;
    state.retired = true;
    clearIdleTimer(state);
    if (sharedWorker === state) sharedWorker = null;
    release();
    return;
  }
  const prev = sharedWorker;
  if (!prev) return;
  sharedWorker = null;
  prev.retired = true;
  clearIdleTimer(prev);
  prev.worker.destroy();
}

const standardFonts = import.meta.glob<string>(
  "../../../node_modules/pdfjs-dist/standard_fonts/*",
  { query: "?url", import: "default", eager: true },
);
const cMaps = import.meta.glob<string>("../../../node_modules/pdfjs-dist/cmaps/*.bcmap", {
  query: "?url",
  import: "default",
  eager: true,
});
const wasm = import.meta.glob<string>("../../../node_modules/pdfjs-dist/wasm/*.{wasm,js}", {
  query: "?url",
  import: "default",
  eager: true,
});
export class BinaryDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const assets = kind === "cMapUrl" ? cMaps : kind === "wasmUrl" ? wasm : standardFonts;
    const directory = kind === "cMapUrl" ? "cmaps" : kind === "wasmUrl" ? "wasm" : "standard_fonts";
    const url = assets[`../../../node_modules/pdfjs-dist/${directory}/${filename}`];
    if (!url) throw new Error(`Unsupported PDF ${directory} asset.`);
    const response = await fetch(url);
    if (!response.ok || response.headers.get("content-type")?.startsWith("text/html"))
      throw new Error(`PDF ${directory} asset unavailable.`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

export function openPdf(bytes: ArrayBuffer) {
  const state = acquirePdfWorker();
  let task: ReturnType<typeof getDocument>;
  try {
    task = getDocument({
      data: new Uint8Array(bytes),
      worker: state.worker,
      useSystemFonts: true,
      useWorkerFetch: false,
      BinaryDataFactory,
      // PDF.js imports JavaScript decoders directly, bypassing BinaryDataFactory.
      wasmUrl: new URL(".", new URL(fallbackUrl, window.location.href)).href,
      canvasMaxAreaInBytes: 32 * 1024 * 1024,
      useWasm: true,
    });
  } catch (error) {
    releasePdfWorker(state);
    throw error;
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releasePdfWorker(state);
  };
  taskWorkers.set(task, { state, release });
  const destroy = task.destroy.bind(task);
  task.destroy = () => {
    if (state.worker.destroyed) {
      release();
      return Promise.resolve();
    }
    const result = destroy();
    void result.then(release, release);
    return result;
  };
  void task.promise.catch(() => {
    void task.destroy().catch(() => {});
  });
  return task;
}
