/// <reference lib="dom" />

import { FS, lib } from './misc';
import { Trajectory } from './trajectory';

// FileReaderSync is only available in web workers, and is not part of the
// 'dom' typings. It is only used through `typeof` checks.
declare const FileReaderSync: unknown;

const IS_NODE =
    typeof process === 'object' &&
    typeof process.versions === 'object' &&
    typeof process.versions.node === 'string' &&
    // electron renderer processes use the web version of emscripten code
    (process as { type?: string }).type !== 'renderer';

let PREFIX: string;
if (!IS_NODE) {
    // browsers and web workers use the in-memory filesystem
    PREFIX = '/chemfiles';
} else {
    // eslint-disable-next-line
    const os = require('os');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access,@typescript-eslint/no-unsafe-call
    PREFIX = os.tmpdir() as string;
}

function randomName(len: number): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    for (let i = 0; i < len; i++) {
        const position = Math.floor(Math.random() * chars.length);
        result += chars.substring(position, position + 1);
    }
    return result;
}

function normalizePath(path: string): string {
    if (!IS_NODE && !FS.analyzePath(PREFIX).exists) {
        FS.mkdir(PREFIX);
    }

    if (path === '') {
        do {
            // find a new name, avoiding collisions
            path = randomName(12);
        } while (FS.analyzePath(`${PREFIX}/${path}`).exists);
    }
    return `${PREFIX}/${path}`;
}

// Parts of the Emscripten file system used by BlobReader. These are not in the
// typings of `FS` (see libchemfiles/emscripten.d.ts), so they are declared here.
interface FSNode {
    // node with the same hash bucket in FS.nameTable
    name_next?: FSNode | null;
    // mount point information, for nodes which are mount points
    mounted?: unknown;
    // size of the file, for the nodes of files
    size: number;
    // children of a directory, or the Blob of a WORKERFS file
    contents: { [name: string]: FSNode } | Blob | null;
}

interface FSInternals {
    streams: unknown[];
    // hash buckets of all the live nodes, linked with `name_next`
    nameTable: (FSNode | null | undefined)[];
    ErrnoError: new (errno: number) => Error;
    destroyNode(node: FSNode): void;
}

// open file of WORKERFS, as passed to its stream operations
interface FSStream {
    node: FSNode;
}

type WorkerFSRead = (
    this: unknown,
    stream: FSStream,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number
) => number;

interface WorkerFSType {
    stream_ops: {
        read: WorkerFSRead;
    };
}

const FS_INTERNALS = FS as unknown as FSInternals;

// errno of I/O errors, as defined by Emscripten's FS (`const EIO = 29` in lib/libchemfiles.js)
const EIO = 29;

let WORKER_FS_READ_PATCHED = false;

// Read-ahead window of WORKERFS reads. Every read of WORKERFS is one
// `FileReaderSync` call, which costs ~0.15 ms even for a few bytes, so chemfiles'
// many small reads (a few bytes each) are served from a larger window.
const READ_AHEAD_MIN = 4 * 1024;
const READ_AHEAD_INITIAL = 64 * 1024;
const READ_AHEAD_MAX = 4 * 1024 * 1024;

interface ReadAheadWindow {
    // position in the file of the first byte of `bytes`
    start: number;
    // data of the file, from `start`; shorter than the window at the end of the file
    bytes: Uint8Array;
    // furthest position in the file read from this window
    reached: number;
}

interface ReadAheadState {
    // the only window of the file, if any
    window: ReadAheadWindow | undefined;
    // size of the next window to read
    windowSize: number;
}

// one state per WORKERFS node: it is released with the node, which is released
// with the mount point
const READ_AHEAD = new WeakMap<FSNode, ReadAheadState>();

/**
 * Size of the next window, given the size of the last one and the window which
 * was just left. This is the same idea as the readahead of Linux: a reader
 * which goes through the window doubles the window, and a reader which seeks
 * over most of it halves the window. A reader in between keeps the size.
 *
 * A reader which skips over data (for example counting the frames of a
 * trajectory) must not read the whole file, so the window shrinks when the
 * skipped data is large. The reader is considered to go through the window
 * when it reached at least half of it.
 */
function nextWindowSize(windowSize: number, window: ReadAheadWindow): number {
    const used = window.reached - window.start;
    const length = window.bytes.length;
    if (used * 2 >= length) {
        return Math.min(windowSize * 2, READ_AHEAD_MAX);
    }
    if (used * 4 <= length) {
        return Math.max(windowSize / 2, READ_AHEAD_MIN);
    }
    return windowSize;
}

/**
 * Read from a WORKERFS file, through the read-ahead window of the file. Reads
 * are served the same way as `read` would serve them: nothing after the end of
 * the file, and `buffer` is written at `offset`.
 */
function readThroughWindow(
    read: WorkerFSRead,
    self: unknown,
    stream: FSStream,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number
): number {
    const node = stream.node;
    if (position >= node.size) {
        return 0;
    }
    const count = Math.min(length, node.size - position);
    if (count <= 0) {
        return 0;
    }
    if (count > READ_AHEAD_MAX) {
        return read.call(self, stream, buffer, offset, length, position);
    }

    let state = READ_AHEAD.get(node);
    if (state === undefined) {
        state = { window: undefined, windowSize: READ_AHEAD_INITIAL };
        READ_AHEAD.set(node, state);
    }

    let current = state.window;
    if (
        current === undefined ||
        position < current.start ||
        position + count > current.start + current.bytes.length
    ) {
        // the read is not in the window: read a new one, starting at `position`
        if (current !== undefined) {
            state.windowSize = nextWindowSize(state.windowSize, current);
        }
        state.window = undefined;
        const size = Math.min(Math.max(count, state.windowSize), node.size - position);
        const data = new Uint8Array(size);
        const bytesRead = read.call(self, stream, data, 0, size, position);
        current = { start: position, bytes: data.subarray(0, bytesRead), reached: position };
        state.window = current;
    }

    const from = position - current.start;
    const n = Math.min(count, current.bytes.length - from);
    buffer.set(current.bytes.subarray(from, from + n), offset);
    current.reached = Math.max(current.reached, position + n);
    return n;
}

/**
 * Make the errors thrown by `FileReaderSync` (`DOMException`) into I/O errors
 * which chemfiles can handle.
 *
 * Other exceptions propagate through the WASM frames, which skips chemfiles'
 * cleanup code: the file stream is then never closed, and keeps the `Blob`
 * alive. With an `FS.ErrnoError`, chemfiles reports a regular file error and
 * closes the stream.
 *
 * Reads go through a read-ahead window (see {@link readThroughWindow}).
 */
function patchWorkerFSRead(): void {
    if (WORKER_FS_READ_PATCHED) {
        return;
    }

    // stream operations are shared by all streams opened on WORKERFS files, so
    // patching them in place is enough
    const streamOps = (lib.WORKERFS as WorkerFSType).stream_ops;
    const read = streamOps.read;
    streamOps.read = function (this: unknown, stream, buffer, offset, length, position) {
        try {
            return readThroughWindow(read, this, stream, buffer, offset, length, position);
        } catch (error) {
            if (isErrnoError(error)) {
                throw error;
            }
            throw new FS_INTERNALS.ErrnoError(EIO);
        }
    };

    WORKER_FS_READ_PATCHED = true;
}

function isErrnoError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as Error).name === 'ErrnoError';
}

/**
 * Find a name for a new mount point in the root directory, which does not
 * exist yet.
 */
function newMountPoint(): string {
    let mountPoint: string;
    do {
        mountPoint = `/chemfiles-blob-${randomName(12)}`;
    } while (FS.analyzePath(mountPoint).exists);
    return mountPoint;
}

/**
 * What was done for a `Blob` opened by {@link BlobReader}, so that it can be
 * undone exactly.
 */
interface MountState {
    mountPoint: string;
    // true once the mount point is attached to the file system
    mounted: boolean;
    // every node created by WORKERFS for this mount: the root of the mount, and
    // the node of the `Blob`
    nodes: FSNode[];
}

function liveNodes(): Set<FSNode> {
    const nodes = new Set<FSNode>();
    const table = FS_INTERNALS.nameTable;
    for (let i = 0; i < table.length; i++) {
        for (let node = table[i]; node; node = node.name_next) {
            nodes.add(node);
        }
    }
    return nodes;
}

/**
 * Mount `blob` as `name` in the new mount point `state.mountPoint`, and record
 * the nodes WORKERFS creates in `state`.
 *
 * WORKERFS creates its nodes before the mount point is attached to the file
 * system, and it can fail in the middle of that. The nodes are therefore found
 * by comparing the live nodes before and after the call, instead of by walking
 * the mount point.
 */
function attachBlob(state: MountState, name: string, blob: Blob): void {
    const before = liveNodes();
    try {
        FS.mount(lib.WORKERFS, { blobs: [{ name, data: blob }] }, state.mountPoint);
        state.mounted = true;
    } finally {
        for (const node of liveNodes()) {
            if (!before.has(node)) {
                state.nodes.push(node);
            }
        }
    }
}

/**
 * Undo what was done for a `Blob`: destroy the nodes created by WORKERFS, unmount
 * the file system and remove the mount point directory.
 *
 * The nodes are destroyed by reference, not by enumerating the children of the
 * mount point: WORKERFS stores children in a plain object, so a name such as
 * `__proto__` is not an own property and would not be found.
 */
function releaseMount(state: MountState): void {
    const nodes = state.nodes;
    state.nodes = [];
    try {
        for (const node of nodes) {
            FS_INTERNALS.destroyNode(node);
            // drop the reference to the Blob
            node.contents = null;
        }
    } finally {
        if (state.mounted) {
            state.mounted = false;
            FS.unmount(state.mountPoint);
        }
        if (FS.analyzePath(state.mountPoint).exists) {
            FS.rmdir(state.mountPoint);
        }
    }
}

// file system mounts used by the open BlobReaders, removed when they are closed
const MOUNTS = new WeakMap<object, MountState>();

/**
 * Check the `size` of a `Blob` once, before anything is created for it. WORKERFS
 * reads it again when mounting, so the mount can still fail: see
 * {@link releaseMount}.
 */
function blobSize(blob: unknown): number {
    if (typeof blob !== 'object' || blob === null) {
        throw Error('BlobReader expects a Blob or a File as its first argument');
    }

    const size: unknown = (blob as Blob).size;
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
        throw Error('BlobReader expects a Blob or a File with a finite, non-negative size');
    }
    return size;
}

/**
 * Implementation of Trajectory for reading data from memory.
 *
 * The main use case for this is enabling reading & writing files in the
 * browser.
 *
 * This implementation does not use chemfiles' native in-memory I/O. Instead,
 * it relies on the Emscripten filesystem: in the browser this is using MEMFS,
 * and with node this is using temporary files.
 *
 * The data is copied into memory. To read large `File` or `Blob` objects
 * inside a web worker without copying them, use {@link BlobReader} instead.
 */
class MemoryTrajectory extends Trajectory {
    protected constructor(path: string, mode: string, format: string) {
        super(path, mode, format);
    }

    /**
     * Get the current content of the file as an array of bytes.
     *
     * When writing a trajectory, you may want to {@link close} the file first to
     * ensure all content is flushed to the buffer.
     */
    public asUint8Array(): Uint8Array {
        return FS.readFile(this.path, { encoding: 'binary' });
    }

    /**
     * Release the memory (in browser) or drive space (in node) used by this
     * file.
     */
    public remove(): void {
        this.close();
        FS.unlink(this.path);
    }

    /**
     * Get the path used to open this in-memory {@link Trajectory}
     *
     * ```typescript
     * const trajectory = new chemfiles.MemoryReader('path/to/file.tng');
     * assert.equal(trajectory.path, 'path/to/file.tng');
     * trajectory.close();
     * ```
     */
    public get path(): string {
        if (this._extra.jsPath === undefined) {
            throw Error('jsPath should not be undefined');
        }
        return this._extra.jsPath;
    }
}

/**
 * Read a memory buffer as though it were a formatted file.
 *
 * The data is copied into memory before being read. Inside a web worker, use
 * {@link BlobReader} to read large `File` or `Blob` objects without copying
 * them.
 *
 * This class inherits all methods from {@link Trajectory}.
 */
export class MemoryReader extends MemoryTrajectory {
    /**
     * Read the given `data` as though it were a formatted file.
     *
     * The file format should be provided in `format`; or a `filename`
     * should be given in which case the format is guessed from the filename
     * extension. If both `format` and `filename` are provided; `format` takes
     * precedence.
     *
     * The data might come from HTTP requests, user file upload or any other
     * sources.
     *
     * @param data      buffer containing the file content
     * @param format    format to use when reading the file
     * @param filename  name of the file that is being read
     */
    constructor(data: Uint8Array, format: string = '', filename: string = '') {
        if (format === '' && filename === '') {
            throw Error('Either format or filename is required to create a MemoryReader');
        }

        const path = normalizePath(filename);
        FS.writeFile(path, data);

        super(path, 'r', format);
    }
}

/**
 * Read a `File` or `Blob` as though it were a formatted file, without copying
 * its content into memory.
 *
 * This class can only be used inside a web worker, since it relies on
 * `FileReaderSync`. The `Blob` is exposed to chemfiles through the Emscripten
 * `WORKERFS` file system: chemfiles reads the slices of the file it needs, on
 * demand, when they are requested (for example by {@link Trajectory.read} or
 * {@link Trajectory.readAt}). Some formats still read the whole file (MMTF for
 * example), and others scan the frame headers of the whole file when opening
 * it (XTC for example), which takes time for large files.
 *
 * For files that fit in memory, {@link MemoryReader} is faster: reading through
 * a `Blob` issues many small synchronous reads. In Chrome, reading a 61 MB XYZ
 * file was about 3 times slower with `BlobReader` than with `MemoryReader`.
 *
 * The `File` or `Blob` must not change while the trajectory is open: reads
 * after the file changed on disk fail with an error. {@link BlobReader.close}
 * must be called to release the file system mount point and the `Blob`.
 *
 * Frames are read into a `Frame`, which copies the data out of the file. To
 * send positions to the main thread, copy them out of the WASM memory and
 * transfer the copy:
 *
 * ```typescript
 * // worker.js, loaded as a module worker
 * import * as chemfiles from 'chemfiles';
 *
 * self.onmessage = async (event) => {
 *     const { file } = event.data;
 *     await chemfiles.ready();
 *
 *     const trajectory = new chemfiles.BlobReader(file);
 *     try {
 *         const frame = new chemfiles.Frame();
 *         try {
 *             trajectory.readAt(trajectory.size - 1, frame);
 *
 *             // the view points into WASM memory, copy it before posting it
 *             const positions = frame.positions.asFloat64Array().slice();
 *             self.postMessage(positions, [positions.buffer]);
 *         } finally {
 *             frame.delete();
 *         }
 *     } finally {
 *         trajectory.close();
 *     }
 * };
 * ```
 *
 * This class inherits all methods from {@link Trajectory}.
 */
export class BlobReader extends Trajectory {
    /**
     * Read the given `blob` as though it were a formatted file.
     *
     * The file format should be provided in `format`; or a `filename` should
     * be given (or the `blob` should be a `File`, which provides its own name),
     * in which case the format is guessed from the filename extension. If both
     * `format` and `filename` are provided, `format` takes precedence.
     *
     * @param blob      `Blob` or `File` containing the file content
     * @param format    format to use when reading the file
     * @param filename  name of the file that is being read
     */
    constructor(blob: Blob, format: string = '', filename: string = '') {
        if (typeof FileReaderSync === 'undefined') {
            throw Error(
                'BlobReader can only be used inside a Web Worker (it relies on FileReaderSync); use MemoryReader on the main thread'
            );
        }

        blobSize(blob);

        let name = filename;
        if (name === '' && 'name' in blob) {
            name = (blob as File).name;
        }

        if (format === '' && name === '') {
            throw Error('Either format or filename is required to create a BlobReader');
        }

        // the name is used as a path, and can not contain NUL characters
        const parts = name.split('/');
        const base = parts[parts.length - 1] || 'data';
        if (base === '.' || base === '..' || name.includes('\0')) {
            throw Error(`invalid file name '${name}' for BlobReader`);
        }

        patchWorkerFSRead();

        const mount: MountState = { mountPoint: newMountPoint(), mounted: false, nodes: [] };
        try {
            FS.mkdir(mount.mountPoint);
            attachBlob(mount, base, blob);
            super(`${mount.mountPoint}/${base}`, 'r', format);
        } catch (error) {
            // do not leave anything behind if the file can not be opened
            releaseMount(mount);
            throw error;
        }

        // `Pointer` prevents extensions of its instances, so the state can not
        // be stored as a property of the reader
        MOUNTS.set(this, mount);
        this._extra.jsPath = name;
    }

    /**
     * Get the name of the file used to open this trajectory: the `filename`
     * given to the constructor, or the name of the `File`. This is an empty
     * string when only a `format` was given.
     */
    public get path(): string {
        if (this._extra.jsPath === undefined) {
            throw Error('jsPath should not be undefined');
        }
        return this._extra.jsPath;
    }

    /**
     * Close this trajectory, and release the file system mount point used to
     * access the `Blob`, so that the `Blob` can be garbage collected. Calling
     * this function multiple times is allowed.
     */
    public delete(): void {
        const mount = MOUNTS.get(this);
        if (mount === undefined) {
            // already closed
            return;
        }
        MOUNTS.delete(this);

        try {
            super.delete();
        } finally {
            releaseMount(mount);
        }
    }
}

/**
 * Write to a memory buffer as though it were a formatted file.
 *
 * This class inherits all methods from {@link Trajectory}.
 */
export class MemoryWriter extends MemoryTrajectory {
    /**
     * Write to a memory buffer as though it were a formatted file.
     *
     * The file format should be provided in `format`; or a `filename`
     * should be given in which case the format is guessed from the filename
     * extension. If both `format` and `filename` are provided; `format` takes
     * precedence.
     *
     * Before getting the file content with {@link MemoryWriter.asUint8Array},
     * ensure the file is flushed with {@link MemoryWriter.close}.
     *
     * @param format    format to use when writing the file
     * @param filename  name of the file that is being written
     */
    constructor(format: string = '', filename: string = '') {
        if (format === '' && filename === '') {
            throw Error('Either format or filename is required to create a MemoryWriter');
        }

        const path = normalizePath(filename);
        super(path, 'w', format);
    }
}
