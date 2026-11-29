import fs from 'fs';
import path from 'path';

import { Frame, Trajectory, ready } from 'chemfiles';

import { assert } from './utils';
import { LARGE_FILES, LargeFileSpec, positionAt } from './large/spec';

// Opt-in tests reading trajectories larger than 2 GB and 4 GB. They are skipped
// unless CHEMFILES_LARGE_TESTS=1. The files are generated (about 9 GB in total)
// by scripts/generate-large-trajectory.ts, with the names and sizes given in
// tests/large/spec.ts, after `npm run build`:
//
//   export CHEMFILES_LARGE_DIR=/path/to/large
//   npx ts-node scripts/generate-large-trajectory.ts XTC $CHEMFILES_LARGE_DIR/large.xtc 100000 18500
//   npx ts-node scripts/generate-large-trajectory.ts DCD $CHEMFILES_LARGE_DIR/large.dcd 100000 3700
//
// Then run, from the repository root:
//  - node: `npm run test:large`, which reads the files in CHEMFILES_LARGE_DIR;
//  - browser: `npm run test:large:web`, which runs in ChromeHeadless. karma.conf.ts
//    serves the files from CHEMFILES_LARGE_DIR. Set CHEMFILES_CHROME_NO_SANDBOX=1
//    if Chrome needs --no-sandbox, or pass --browsers to use another browser.
//    Karma's Chrome profile is created in TMPDIR, which must have free space.

type Point = [number, number, number];

interface LargeResult {
    size: number;
    openMs: number;
    frames: { index: number; ms: number; positions: Point[] }[];
}

interface LargeEntry {
    spec: LargeFileSpec;
    // path (node) or URL (browser) of the file
    location: string;
}

interface KarmaLargeConfig {
    largeTests?: boolean;
    largeFiles?: { name: string; url: string }[];
}

interface WorkerReply {
    result?: LargeResult;
    error?: string;
    errorName?: string;
}

const IS_NODE =
    typeof process === 'object' &&
    typeof process.versions === 'object' &&
    typeof process.versions.node === 'string';

const KARMA_CONFIG: KarmaLargeConfig = IS_NODE
    ? {}
    : (globalThis as unknown as { __karma__?: { config?: KarmaLargeConfig } }).__karma__?.config ??
      {};

const ENABLED = IS_NODE
    ? process.env.CHEMFILES_LARGE_TESTS === '1'
    : KARMA_CONFIG.largeTests === true;

// reading a 4 GB file takes a long time, especially in the browser
const LARGE_TIMEOUT_MS = 60 * 60 * 1000;

// fractions of the file at which frames are read: the first, middle and last
// frames are included, as well as frames spread over the whole file
const FRACTIONS = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];

// a few atoms, including the first and last one, and atoms at the boundaries of
// the y coordinates
function selectAtoms(natoms: number): number[] {
    const atoms = [0, 999, 1000, Math.floor(natoms / 2), natoms - 1];
    return atoms.filter((atom, i) => atoms.indexOf(atom) === i);
}

function log(message: string): void {
    // eslint-disable-next-line no-console
    console.log(`[large] ${message}`);
}

function describeBytes(bytes: number): string {
    return `${(bytes / 2 ** 30).toFixed(3)} GiB (${bytes} bytes)`;
}

function entries(): LargeEntry[] {
    if (!ENABLED) {
        return [];
    }
    if (IS_NODE) {
        const dir = process.env.CHEMFILES_LARGE_DIR;
        if (dir === undefined || dir === '') {
            throw new Error('CHEMFILES_LARGE_DIR must be set to run the large file tests');
        }
        return LARGE_FILES.map((spec) => ({ spec, location: path.join(dir, spec.name) }));
    }

    const served = KARMA_CONFIG.largeFiles ?? [];
    return LARGE_FILES.map((spec) => {
        const file = served.find((entry) => entry.name === spec.name);
        if (file === undefined) {
            throw new Error(`${spec.name} is not served by karma, set CHEMFILES_LARGE_DIR`);
        }
        return { spec, location: file.url };
    });
}

function assertFrame(
    frame: { index: number; positions: Point[] },
    spec: LargeFileSpec,
    atoms: number[]
): void {
    const what = `${spec.name}, frame ${frame.index}`;
    assert.equal(frame.positions.length, atoms.length, `${what}: number of atoms`);
    atoms.forEach((atom, i) => {
        const expected = positionAt(frame.index, atom);
        for (let c = 0; c < 3; c++) {
            assert.approximately(
                frame.positions[i][c],
                expected[c],
                spec.tolerance,
                `${what}: atom ${atom}, component ${c}`
            );
        }
    });
}

function checkResult(result: LargeResult, spec: LargeFileSpec): void {
    assert.equal(result.size, spec.nframes, `${spec.name}: number of frames`);
    assert.equal(result.frames.length, FRACTIONS.length);
    const atoms = selectAtoms(spec.natoms);
    for (const frame of result.frames) {
        assertFrame(frame, spec, atoms);
    }

    const times = result.frames.map((frame) => frame.ms);
    log(
        `${spec.name}: ${result.size} frames, open ${result.openMs.toFixed(0)} ms, ` +
            `frame read ms: min ${Math.min(...times).toFixed(2)}, ` +
            `max ${Math.max(...times).toFixed(2)}, ` +
            `mean ${(times.reduce((a, b) => a + b, 0) / times.length).toFixed(2)}`
    );
}

// node: the file is read from disk through NODERAWFS
function readNode(entry: LargeEntry): { bytes: number; result: LargeResult } {
    const bytes = fs.statSync(entry.location).size;
    const atoms = selectAtoms(entry.spec.natoms);

    const start = Date.now();
    const trajectory = new Trajectory(entry.location, 'r', entry.spec.format);
    const openMs = Date.now() - start;
    const frame = new Frame();
    try {
        const size = trajectory.size;
        const frames = FRACTIONS.map((fraction) => {
            const index = Math.floor(fraction * (size - 1));
            const readStart = Date.now();
            trajectory.readAt(index, frame);
            const ms = Date.now() - readStart;
            const positions = frame.positions.asFloat64Array();
            return {
                index,
                ms,
                positions: atoms.map(
                    (atom): Point => [
                        positions[3 * atom],
                        positions[3 * atom + 1],
                        positions[3 * atom + 2],
                    ]
                ),
            };
        });
        return { bytes, result: { size, openMs, frames } };
    } finally {
        frame.delete();
        trajectory.close();
    }
}

// browser: the file is fetched, kept as a Blob, and read by a module worker
async function readBrowser(entry: LargeEntry): Promise<{ bytes: number; result: LargeResult }> {
    const response = await fetch(entry.location);
    if (!response.ok) {
        throw new Error(`failed to fetch ${entry.location}: HTTP ${response.status}`);
    }
    const contentLength = response.headers.get('content-length');
    const blob = await response.blob();
    if (contentLength !== null) {
        assert.equal(blob.size, Number(contentLength), 'size of the fetched blob');
    }

    const result = await new Promise<LargeResult>((resolve, reject) => {
        const worker = new Worker('/base/tests/worker/large.js', { type: 'module' });
        worker.onmessage = (event: MessageEvent<WorkerReply>) => {
            worker.terminate();
            const reply = event.data;
            if (reply.error !== undefined) {
                reject(new Error(`large worker failed: ${String(reply.errorName)} ${reply.error}`));
            } else {
                resolve(reply.result as LargeResult);
            }
        };
        worker.onerror = (event: ErrorEvent) => {
            worker.terminate();
            reject(new Error(`large worker error: ${event.message}`));
        };
        worker.postMessage({
            atoms: selectAtoms(entry.spec.natoms),
            blob,
            filename: entry.spec.name,
            format: entry.spec.format,
            fractions: FRACTIONS,
        });
    });
    return { bytes: blob.size, result };
}

const describeLarge = ENABLED ? describe : describe.skip;

describeLarge('large files', () => {
    for (const entry of entries()) {
        const { spec } = entry;

        it(`reads ${spec.name} (${spec.format}, ${spec.nframes} frames)`, async function () {
            this.timeout(LARGE_TIMEOUT_MS);
            await ready();

            const { bytes, result } = IS_NODE ? readNode(entry) : await readBrowser(entry);
            log(`${spec.name}: ${describeBytes(bytes)}`);

            assert.isAtLeast(bytes, spec.minBytes, `${spec.name} is smaller than expected`);
            checkResult(result, spec);
        });
    }
});
