/* eslint-disable */
// Classic web worker used by tests/worker.ts. Loads the UMD bundle, which
// exposes the global `chemfiles` object through importScripts.
importScripts('/base/dist/chemfiles.min.js', '/base/tests/worker/common.js');

self.onmessage = (event) => self.chemfilesWorkerRun(chemfiles, event.data);
