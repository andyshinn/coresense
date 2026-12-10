import { setWorkerUrl } from 'maplibre-gl';
// `?worker&url` runs the worker through Vite's worker pipeline and emits it as
// one self-contained chunk. MapLibre 6.9–6.12's worker imported a sibling
// maplibre-gl-shared.mjs that plain `?url` didn't emit (a prod-only 404); 6.13+
// ships a self-contained worker, but the worker pipeline keeps either safe.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';

// MapLibre 6 is ESM-only and no longer inlines its worker as a blob. Its
// default URL (`new URL('./maplibre-gl-worker.mjs', import.meta.url)`) resolves
// next to OUR chunk, which 404s under both the Vite dev server and the packaged
// build — silently: the map fires neither `load` nor `error`, it just stays
// blank. Don't "fix" dev with optimizeDeps.exclude; that only hides the
// production 404. Imported for its side effect by MapCanvas, the one place a
// Map is constructed.
setWorkerUrl(workerUrl);
