import { BlobReader, Frame, MemoryReader, MemoryWriter, UnitCell, ready } from 'chemfiles';

import { assert } from './utils';

const IS_NODE =
    typeof process === 'object' &&
    typeof process.versions === 'object' &&
    typeof process.versions.node === 'string';

// these tests need a browser with web workers, they are skipped in node
const IS_BROWSER = !IS_NODE && typeof Worker !== 'undefined';

const WORKER_URLS = {
    classic: '/base/tests/worker/classic.js',
    module: '/base/tests/worker/module.js',
};

type WorkerKind = keyof typeof WORKER_URLS;

// time after which a worker is considered stuck
const WORKER_TIMEOUT_MS = 20000;

type Point = [number, number, number];

interface Frames {
    size: number;
    first: Point[];
    middle: Point[];
    last: Point[];
}

interface ReadResult extends Frames {
    firstCell: Point;
    openMs: number;
    path: string;
    mountGone: boolean;
}

interface FSState {
    nodes: number;
    mounts: number;
    streams: number;
    blobDirs: number;
}

interface ErrorInfo {
    name: string;
    message: string;
    isDOMException: boolean;
}

interface LeakResult {
    before: FSState;
    after: FSState;
    failures: (ErrorInfo | string)[];
}

interface InjectedResult {
    before: FSState;
    after: FSState;
    thrown: ErrorInfo | string | null;
}

interface NamesResult {
    nullBlob: string;
    invalid: { [name: string]: string };
    paths: { file: string; formatOnly: string; filename: string };
    state: FSState;
}

interface SpecialNamesResult {
    results: {
        name: string;
        outcome: { opened: boolean; path?: string; size?: number; error?: ErrorInfo };
        before: FSState;
        after: FSState;
    }[];
}

interface BadSizeResult {
    results: { [label: string]: { thrown: ErrorInfo | string; before: FSState; after: FSState } };
}

interface RandomAccessResult {
    size: number;
    sameSize: boolean;
    checked: number;
    mismatches: number[];
    mountGone: boolean;
}

interface WorkerReply<T> {
    error?: string;
    errorName?: string;
    result?: T;
}

const NFRAMES = 5;
const NATOMS = 8;
// a file of several read-ahead windows, for random access
const LONG_NFRAMES = 150;
const LONG_NATOMS = 2000;

// formats read from a Blob by the worker, and the reference result of each
const CASES = [
    { label: 'XTC', format: 'XTC', filename: '' },
    { label: 'DCD', format: 'DCD', filename: '' },
    { label: 'TRR', format: 'TRR', filename: '' },
    { label: 'gzipped XYZ', format: 'XYZ', filename: 'test.xyz.gz' },
];

function copyPositions(frame: Frame): Point[] {
    const positions = frame.positions;
    const result: Point[] = [];
    for (let i = 0; i < positions.length; i++) {
        const p = positions[i];
        result.push([p[0], p[1], p[2]]);
    }
    return result;
}

// write `nframes` frames with frame-dependent positions to a file in memory
function makeFile(format: string, filename: string, nframes: number, natoms: number): Uint8Array {
    const writer = new MemoryWriter(format, filename);
    const frame = new Frame();
    frame.resize(natoms);

    const cell = new UnitCell([10, 11, 12]);
    frame.setCell(cell);
    cell.delete();

    for (let k = 0; k < nframes; k++) {
        for (let i = 0; i < natoms; i++) {
            frame.positions[i] = [i + 0.25 * k, 2 * i - k, 0.5 * i + k];
        }
        writer.write(frame);
    }

    writer.close();
    const bytes = writer.asUint8Array().slice();
    writer.remove();
    frame.delete();
    return bytes;
}

// read the first, middle and last frames on the main thread, as reference values
function referenceFrames(bytes: Uint8Array, format: string, filename: string): Frames {
    const reader = new MemoryReader(bytes, format, filename);
    const frame = new Frame();

    reader.read(frame);
    const first = copyPositions(frame);

    const size = reader.size;
    reader.readAt(Math.floor(size / 2), frame);
    const middle = copyPositions(frame);

    reader.readAt(size - 1, frame);
    const last = copyPositions(frame);

    frame.delete();
    reader.remove();
    return { first, last, middle, size };
}

// a permutation of 0..n-1, from a fixed seed (a linear congruential generator)
function shuffledIndices(n: number, seed: number): number[] {
    const indices = Array.from({ length: n }, (_, i) => i);
    let state = seed;
    const random = (): number => {
        state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
        return state / 0x80000000;
    };
    for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    return indices;
}

function runWorker<T>(kind: WorkerKind, op: string, data: object): Promise<T> {
    return new Promise((resolve, reject) => {
        const url = WORKER_URLS[kind];
        const worker = kind === 'module' ? new Worker(url, { type: 'module' }) : new Worker(url);

        const finish = (): void => {
            clearTimeout(timer);
            worker.terminate();
        };
        const timer = setTimeout(() => {
            finish();
            reject(
                new Error(`${kind} worker did not reply to '${op}' within ${WORKER_TIMEOUT_MS} ms`)
            );
        }, WORKER_TIMEOUT_MS);

        worker.onmessage = (event: MessageEvent<WorkerReply<T>>) => {
            finish();
            const reply = event.data;
            if (reply.error !== undefined) {
                reject(
                    new Error(
                        `${kind} worker failed in '${op}': ${String(reply.errorName)} ${
                            reply.error
                        }`
                    )
                );
            } else {
                resolve(reply.result as T);
            }
        };
        worker.onerror = (event: ErrorEvent) => {
            finish();
            reject(new Error(`${kind} worker error in '${op}': ${String(event.message)}`));
        };
        worker.onmessageerror = () => {
            finish();
            reject(new Error(`${kind} worker sent a message which can not be read in '${op}'`));
        };
        worker.postMessage({ op, ...data });
    });
}

function assertPositionsClose(actual: Point[], expected: Point[], what: string): void {
    assert.equal(actual.length, expected.length, `number of atoms in ${what}`);
    for (let i = 0; i < expected.length; i++) {
        for (let c = 0; c < 3; c++) {
            assert.approximately(
                actual[i][c],
                expected[i][c],
                1e-6,
                `${what}: atom ${i}, component ${c}`
            );
        }
    }
}

function assertFrames(actual: Frames, expected: Frames): void {
    assert.equal(actual.size, expected.size, 'number of frames');
    assertPositionsClose(actual.first, expected.first, 'first frame');
    assertPositionsClose(actual.middle, expected.middle, 'middle frame');
    assertPositionsClose(actual.last, expected.last, 'last frame');
}

function assertReadResult(reply: ReadResult, reference: Frames): void {
    assertFrames(reply, reference);
    assert.arrayEqual(reply.firstCell, [10, 11, 12], 1e-6);
    assert.isTrue(reply.mountGone, 'the file system mount point was not removed');
}

function describeState(before: FSState, after: FSState): string {
    return (
        `nodes ${before.nodes} -> ${after.nodes}, streams ${before.streams} -> ${after.streams}, ` +
        `mounts ${before.mounts} -> ${after.mounts}`
    );
}

function assertSameState(before: FSState, after: FSState): void {
    assert.deepEqual(after, before, 'file system state changed');
}

describe('BlobReader in a web worker', function () {
    const files: { [label: string]: Uint8Array } = {};
    const references: { [label: string]: Frames } = {};

    before(async function () {
        if (!IS_BROWSER) {
            this.skip();
        }

        await ready();
        for (const testCase of CASES) {
            files[testCase.label] = makeFile(testCase.format, testCase.filename, NFRAMES, NATOMS);
            references[testCase.label] = referenceFrames(
                files[testCase.label],
                testCase.format,
                testCase.filename
            );
        }
        files.XYZ = makeFile('XYZ', '', NFRAMES, NATOMS);
    });

    for (const testCase of CASES) {
        for (const kind of Object.keys(WORKER_URLS) as WorkerKind[]) {
            it(`reads a ${testCase.label} Blob in a ${kind} worker`, async function () {
                this.timeout(30000);
                const blob = new Blob([files[testCase.label]]);
                const reply = await runWorker<ReadResult>(kind, 'read', {
                    blob,
                    format: testCase.format,
                    filename: testCase.filename,
                });
                assertReadResult(reply, references[testCase.label]);
            });
        }
    }

    for (const kind of Object.keys(WORKER_URLS) as WorkerKind[]) {
        it(`guesses the format from File.name in a ${kind} worker`, async function () {
            this.timeout(30000);
            const file = new File([files.XTC], 'test.xtc');
            const reply = await runWorker<ReadResult>(kind, 'read', {
                blob: file,
                format: '',
                filename: '',
            });
            assertReadResult(reply, references.XTC);
            assert.equal(reply.path, 'test.xtc', 'path is the name of the File');
        });
    }

    it('gives the given filename as path, and an empty path with only a format', async function () {
        this.timeout(30000);
        const blob = new Blob([files.XTC]);
        const reply = await runWorker<ReadResult>('classic', 'read', {
            blob,
            format: 'XTC',
            filename: 'dir/given.xtc',
        });
        assert.equal(reply.path, 'dir/given.xtc');

        const formatOnly = await runWorker<ReadResult>('classic', 'read', {
            blob,
            format: 'XTC',
            filename: '',
        });
        assert.equal(formatOnly.path, '');
    });

    it('does not leak file system nodes, streams or mount points', async function () {
        this.timeout(60000);
        const blob = new Blob([files.XTC]);
        const report = await runWorker<LeakResult>('module', 'leak', { blob, format: 'XTC' });

        // eslint-disable-next-line no-console
        console.log(
            `BlobReader leak check (50 open/close, 10 failed opens): ${describeState(
                report.before,
                report.after
            )}`
        );
        assert.equal(report.failures.length, 10, 'number of failed opens');
        for (const failure of report.failures) {
            assert.isTrue(
                typeof failure !== 'string',
                `a failed open did not throw: ${String(failure)}`
            );
            assert.isTrue(
                (failure as ErrorInfo).name === 'Error',
                `failed open threw a ${(failure as ErrorInfo).name}, not an Error`
            );
        }
        assertSameState(report.before, report.after);
        assert.equal(report.after.blobDirs, 0, 'a chemfiles-blob directory remains');
    });

    it('turns Blob read errors into regular errors, and releases the file', async function () {
        this.timeout(30000);
        const blob = new Blob([files.XYZ]);
        const report = await runWorker<InjectedResult>('classic', 'injectedReadError', { blob });

        // eslint-disable-next-line no-console
        console.log(
            `BlobReader injected read error: ${JSON.stringify(report.thrown)}; ${describeState(
                report.before,
                report.after
            )}`
        );
        assert.isTrue(
            typeof report.thrown === 'object',
            `open did not throw: ${String(report.thrown)}`
        );
        const thrown = report.thrown as ErrorInfo;
        assert.isFalse(thrown.isDOMException, 'the DOMException escaped');
        assert.equal(thrown.name, 'Error', 'open did not throw a regular Error');
        assert.isNotEmpty(thrown.message, 'the error has no message');
        assertSameState(report.before, report.after);
        assert.equal(report.after.blobDirs, 0, 'a chemfiles-blob directory remains');
    });

    it('rejects invalid file names in a worker', async function () {
        this.timeout(30000);
        const blob = new Blob([files.XTC]);
        const report = await runWorker<NamesResult>('classic', 'names', { blob });

        const message = "invalid file name '%s' for BlobReader";
        for (const name of ['..', '.', 'dir/..', 'a\0.xyz', 'a\0/sample.xyz']) {
            assert.equal(report.invalid[name], message.replace('%s', name), `name ${name}`);
        }
        assert.equal(
            report.nullBlob,
            'BlobReader expects a Blob or a File as its first argument',
            'null blob'
        );
        assert.equal(report.paths.file, 'named.xyz');
        assert.equal(report.paths.formatOnly, '');
        assert.equal(report.paths.filename, 'dir/given.xyz');
        assert.equal(report.state.blobDirs, 0, 'a chemfiles-blob directory remains');
    });

    it('opens names special to JavaScript objects, and leaves nothing behind', async function () {
        this.timeout(60000);
        const blob = new Blob([files.XTC]);
        const reply = await runWorker<SpecialNamesResult>('classic', 'specialNames', { blob });

        assert.equal(reply.results.length, 4, 'number of names checked');
        for (const { name, outcome, before, after } of reply.results) {
            assert.isTrue(outcome.opened, `name ${name}: ${JSON.stringify(outcome.error)}`);
            assert.equal(outcome.path, name, `path of ${name}`);
            assert.equal(outcome.size, NFRAMES, `number of frames with name ${name}`);
            assertSameState(before, after);
            assert.equal(after.blobDirs, 0, `a chemfiles-blob directory remains for ${name}`);
        }
    });

    it('throws, and leaves nothing behind, when the Blob size is unusable', async function () {
        this.timeout(60000);
        const reply = await runWorker<BadSizeResult>('module', 'badSize', { bytes: files.XTC });

        const messages: { [label: string]: string } = {
            alwaysThrows: 'size unavailable',
            nan: 'BlobReader expects a Blob or a File with a finite, non-negative size',
            negative: 'BlobReader expects a Blob or a File with a finite, non-negative size',
            throwsOnMount: 'size gone during mount',
        };
        assert.deepEqual(Object.keys(reply.results).sort(), Object.keys(messages).sort());
        for (const label of Object.keys(messages)) {
            const { thrown, before, after } = reply.results[label];
            assert.isTrue(typeof thrown === 'object', `${label}: open did not throw`);
            const error = thrown as ErrorInfo;
            assert.equal(error.name, 'Error', `${label}: not an Error`);
            assert.isFalse(error.isDOMException, `${label}: a DOMException escaped`);
            assert.equal(error.message, messages[label], `${label}: error message`);
            assertSameState(before, after);
            assert.equal(after.blobDirs, 0, `${label}: a chemfiles-blob directory remains`);
        }
    });

    it('throws on the main thread', () => {
        assert.throwWith(
            () => new BlobReader(new Blob([]), 'XTC'),
            'BlobReader can only be used inside a Web Worker (it relies on FileReaderSync); use MemoryReader on the main thread'
        );
    });

    it('reads a large XTC file in a module worker', async function () {
        this.timeout(60000);
        const bytes = makeFile('XTC', '', 2000, 1000);
        const blob = new Blob([bytes]);
        const reply = await runWorker<ReadResult>('module', 'read', {
            blob,
            format: 'XTC',
            filename: '',
        });

        assert.equal(reply.size, 2000, 'number of frames');
        assert.isTrue(reply.mountGone, 'the file system mount point was not removed');
        // eslint-disable-next-line no-console
        console.log(
            `BlobReader open time for 2000 frames x 1000 atoms: ${reply.openMs.toFixed(2)} ms`
        );
    });

    it('reads frames in random order, and in sequence, like MemoryReader', async function () {
        this.timeout(60000);
        const bytes = makeFile('XTC', '', LONG_NFRAMES, LONG_NATOMS);
        const order = shuffledIndices(LONG_NFRAMES, 42);
        const reply = await runWorker<RandomAccessResult>('classic', 'randomAccess', {
            blob: new Blob([bytes]),
            bytes,
            filename: '',
            format: 'XTC',
            order,
        });

        // eslint-disable-next-line no-console
        console.log(
            `BlobReader random access: ${reply.checked} frames checked ` +
                `(${LONG_NFRAMES} shuffled, then in sequence) in a ${bytes.length} bytes file`
        );
        assert.equal(reply.size, LONG_NFRAMES, 'number of frames');
        assert.isTrue(reply.sameSize, 'number of frames differs from MemoryReader');
        assert.equal(reply.checked, 2 * LONG_NFRAMES, 'number of frames checked');
        assert.deepEqual(reply.mismatches, [], 'frames differ from MemoryReader');
        assert.isTrue(reply.mountGone, 'the file system mount point was not removed');
    });
});
