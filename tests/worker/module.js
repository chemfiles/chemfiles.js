/* eslint-disable */
// Module web worker used by tests/worker.ts. Loads the ES module build.
import '/base/tests/worker/common.js';
import * as chemfiles from '/base/dist/chemfiles.mjs';

self.onmessage = (event) => self.chemfilesWorkerRun(chemfiles, event.data);
