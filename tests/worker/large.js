/* eslint-disable */
// Module web worker used by tests/large.ts: reads a large Blob through
// BlobReader, and returns the positions of some atoms in some frames, with
// the time spent opening the file and reading each frame.
import * as chemfiles from '/base/dist/chemfiles.mjs';

async function readLarge(message) {
    const { blob, format, filename, fractions, atoms } = message;
    await chemfiles.ready();

    const t0 = performance.now();
    const reader = new chemfiles.BlobReader(blob, format, filename);
    const openMs = performance.now() - t0;

    const frames = [];
    const frame = new chemfiles.Frame();
    try {
        const size = reader.size;
        for (const fraction of fractions) {
            const index = Math.floor(fraction * (size - 1));
            const start = performance.now();
            reader.readAt(index, frame);
            const ms = performance.now() - start;

            // the view points into WASM memory, only the selected atoms are copied
            const positions = frame.positions.asFloat64Array();
            const selected = atoms.map((atom) => [
                positions[3 * atom],
                positions[3 * atom + 1],
                positions[3 * atom + 2],
            ]);
            frames.push({ index, ms, positions: selected });
        }
        return { size, openMs, frames };
    } finally {
        frame.delete();
        reader.close();
    }
}

self.onmessage = async (event) => {
    try {
        const result = await readLarge(event.data);
        self.postMessage({ result });
    } catch (e) {
        self.postMessage({ error: String((e && e.message) || e), errorName: String(e && e.name) });
    }
};
