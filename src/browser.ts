/// <reference lib="dom" />

import { CHFL_TRAJECTORY, c_char_ptr } from './libchemfiles';
import { FS, formatsList, guessFormat, lib } from './misc';
import { stackAlloc, stackAutoclean } from './stack';
import { AdoptedTrajectory, Trajectory } from './trajectory';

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
// node modules, only loaded in node (the browser build does not have them)
let NODE_FS: typeof import('fs') | undefined;
let NODE_PATH: typeof import('path') | undefined;
if (!IS_NODE) {
    // browsers and web workers use the in-memory filesystem
    PREFIX = '/chemfiles';
} else {
    // eslint-disable-next-line
    const os = require('os');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access,@typescript-eslint/no-unsafe-call
    PREFIX = os.tmpdir() as string;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment,@typescript-eslint/no-var-requires
    NODE_FS = require('fs');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment,@typescript-eslint/no-var-requires
    NODE_PATH = require('path');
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

/** Create the directory of the in-memory filesystem, if it does not exist. */
function ensurePrefix(): void {
    if (!IS_NODE && !FS.analyzePath(PREFIX).exists) {
        FS.mkdir(PREFIX);
    }
}

function normalizePath(path: string): string {
    ensurePrefix();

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
 * Base implementation of in-memory trajectories, for reading & writing files in
 * the browser.
 *
 * {@link MemoryWriter} relies on the Emscripten filesystem: in the browser this
 * is using MEMFS, and with node this is using temporary files. {@link
 * MemoryReader} uses chemfiles' native in-memory I/O when the format supports it.
 *
 * The data is copied into memory. To read large `File` or `Blob` objects
 * inside a web worker without copying them, use {@link BlobReader} instead.
 */
class MemoryTrajectory extends Trajectory {
    /** @internal */
    protected constructor(path: string | AdoptedTrajectory, mode: string, format?: string) {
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
     * Release the memory used by this trajectory. For a {@link MemoryWriter}, this
     * closes it and removes its file from the Emscripten filesystem (MEMFS in the
     * browser, a real file in node). For a {@link MemoryReader}, this closes it,
     * which releases its content (see {@link MemoryReader.remove}).
     */
    public remove(): void {
        this.close();
        FS.unlink(this.path);
    }

    /**
     * Get the path used to open this in-memory {@link Trajectory}.
     *
     * For a {@link MemoryReader}, this is the `filename` given to the
     * constructor, as given (an empty string when no filename was given). For a
     * {@link MemoryWriter}, this is the path of the file in the Emscripten
     * filesystem.
     *
     * ```typescript
     * const trajectory = new chemfiles.MemoryReader(data, '', 'path/to/file.tng');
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
 * Names of the formats which support in-memory I/O, read from `formatsList` the
 * first time they are needed.
 */
let MEMORY_FORMATS: Set<string> | undefined;

/**
 * Check if chemfiles reads `format` from memory. The format may include
 * compression, as in `XYZ / GZ` or `XYZ/GZ`: only the name before the `/` is
 * checked, without the surrounding spaces.
 */
function supportsMemoryIO(format: string): boolean {
    if (MEMORY_FORMATS === undefined) {
        const names = new Set<string>();
        for (const metadata of formatsList()) {
            if (metadata.memory) {
                names.add(metadata.name);
            }
        }
        MEMORY_FORMATS = names;
    }
    return MEMORY_FORMATS.has(format.split('/')[0].trim());
}

// compression extensions, as chemfiles recognizes them in `guess_format`
const COMPRESSION_EXTENSIONS = ['.gz', '.bz2', '.xz'];

/**
 * The end of `filename` (`.cif`, or `.cif.gz` and the like) when chemfiles reads
 * the content of the file to guess its format: this is the case for `.cif`
 * files, since CIF and mmCIF share the extension. Returns `undefined` otherwise.
 * This follows `guess_format` in chemfiles.
 */
function cifFileSuffix(filename: string): string | undefined {
    const last = filename.lastIndexOf('.');
    if (last === -1) {
        return undefined;
    }
    if (COMPRESSION_EXTENSIONS.indexOf(filename.slice(last)) === -1) {
        return filename.slice(last) === '.cif' ? '.cif' : undefined;
    }
    const dot = filename.lastIndexOf('.', last - 1);
    if (dot === -1 || filename.slice(dot, last) !== '.cif') {
        return undefined;
    }
    return filename.slice(dot);
}

/**
 * Copy `data` into the WASM heap. The copy must stay alive until the trajectory
 * using it is closed, and is then released with `lib._free`.
 *
 * `data` must not be a view of the WASM heap, since `_malloc` can grow the heap,
 * which detaches such a view. {@link MemoryReader} copies such views first.
 */
function copyToWasm(data: Uint8Array): number {
    // malloc(0) can return NULL, always allocate at least one byte
    const ptr = lib._malloc(Math.max(data.length, 1));
    if (ptr === 0) {
        throw Error(`failed to allocate ${data.length} bytes in WASM memory`);
    }
    try {
        // use `lib.HEAPU8` only now: the heap is replaced when the memory grows
        lib.HEAPU8.set(data, ptr);
    } catch (error) {
        lib._free(ptr);
        throw error;
    }
    return ptr;
}

/**
 * Write all of `data` to the file at `path`. The stream is always closed. If
 * writing fails, the write error is thrown, even when closing fails too.
 */
function writeFileExact(path: string, data: Uint8Array): void {
    const stream = FS.open(path, 'w');
    try {
        let offset = 0;
        while (offset < data.length) {
            const written = FS.write(stream, data, offset, data.length - offset);
            if (written <= 0) {
                throw Error(`failed to write ${data.length} bytes to ${path}`);
            }
            offset += written;
        }
    } catch (error) {
        // the write error is the one to report: a failing close must not hide it
        try {
            FS.close(stream);
        } catch {
            // ignored, see above
        }
        throw error;
    }
    FS.close(stream);
}

/** Remove a private file, without throwing: used when the error is reported elsewhere. */
function releaseQuietly(file: PrivateFile): void {
    try {
        file.release();
    } catch {
        // nothing else can be done: the file is left behind
    }
}

/**
 * Format of `bytes`, read as the file `filename`, when the caller gives none.
 * For `.cif` files (see {@link cifFileSuffix}), chemfiles reads the content of
 * the file to tell CIF from mmCIF, and possibly the compression too. Reading the
 * bytes through a private file for that is only used to detect the format: the
 * data is then read with the detected format, through the normal path.
 */
function detectFormat(bytes: Uint8Array, filename: string, cifSuffix: string | undefined): string {
    if (cifSuffix === undefined) {
        return guessFormat(filename);
    }
    const file = newPrivateFile(cifSuffix);
    try {
        writeFileExact(file.path, bytes);
        return guessFormat(file.path);
    } finally {
        releaseQuietly(file);
    }
}

/** Open the `size` bytes at `ptr` in WASM memory, as a `format` file. */
function openMemory(ptr: number, size: number, format: string): CHFL_TRAJECTORY {
    // split the size into 32-bit words, as the C function takes a uint64_t. `hi`
    // is 0 in practice, since wasm32 pointers are 32-bit; it is kept for correctness.
    const hi = Math.floor(size / 4294967296);
    const lo = size - hi * 4294967296;
    return stackAutoclean(() => {
        const formatRef = stackAlloc('char*', { initial: format });
        return lib._chfl_trajectory_memory_reader(ptr as c_char_ptr, lo, hi, formatRef.ptr);
    });
}

/** A file used by a single reader, in a directory of its own in node. */
interface PrivateFile {
    path: string;
    // remove the file, and the directory in node
    release: () => void;
}

/**
 * Create a new file, which no other reader uses. The file has a random name,
 * which ends with `suffix` (such as `.cif`): chemfiles may guess the format from
 * it. In node, the file is in a new directory inside `PREFIX` (the temporary
 * directory), which is removed with the file.
 */
function newPrivateFile(suffix: string): PrivateFile {
    const fs = NODE_FS;
    const nodePath = NODE_PATH;
    if (fs !== undefined && nodePath !== undefined) {
        const dir = fs.mkdtempSync(nodePath.join(PREFIX, 'chemfiles-'));
        return {
            path: `${dir}/data${suffix}`,
            release: () => fs.rmSync(dir, { recursive: true, force: true }),
        };
    }

    ensurePrefix();
    let path: string;
    do {
        path = `${PREFIX}/${randomName(12)}${suffix}`;
    } while (FS.analyzePath(path).exists);
    return {
        path,
        release: () => {
            if (FS.analyzePath(path).exists) {
                FS.unlink(path);
            }
        },
    };
}

/**
 * What a {@link MemoryReader} holds, released when it is closed.
 */
type ReaderData =
    // the bytes are copied in the WASM heap, and read by chemfiles from there
    | { kind: 'memory'; ptr: number; size: number }
    // the bytes are in a private file, for formats without in-memory I/O
    | { kind: 'file'; file: PrivateFile };

// data of the open MemoryReaders; `Pointer` prevents adding properties to them
const READER_DATA = new WeakMap<object, ReaderData>();

// private files of closed MemoryReaders which could not be removed, retried by `remove`
const FAILED_RELEASES = new WeakMap<object, PrivateFile>();

/**
 * Release what a closed reader held. A private file which can not be removed is
 * kept for {@link MemoryReader.remove}, which retries and throws if it still fails.
 * This does not throw, so that it can run in a `finally` block.
 */
function releaseData(reader: object, data: ReaderData): void {
    if (data.kind === 'memory') {
        lib._free(data.ptr);
        return;
    }
    try {
        data.file.release();
    } catch {
        FAILED_RELEASES.set(reader, data.file);
    }
}

/**
 * Read a memory buffer as though it were a formatted file.
 *
 * For formats supporting in-memory I/O, chemfiles reads the data from a copy of
 * `data` in WASM memory, which is freed when the reader is closed. Other formats
 * (TRR, XTC, DCD, ...) are read from a private temporary file, which is removed
 * when the reader is closed: in the browser it is in the Emscripten filesystem,
 * and with node it is in a new directory in the temporary directory of the
 * system.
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
     * The `filename` is not used to access any file: it is only returned by
     * {@link MemoryReader.path}, and used to guess the format.
     *
     * @param data      buffer containing the file content
     * @param format    format to use when reading the file
     * @param filename  name of the file that is being read
     */
    constructor(data: Uint8Array, format: string = '', filename: string = '') {
        if (format === '' && filename === '') {
            throw Error('Either format or filename is required to create a MemoryReader');
        }

        // a view of the WASM heap is detached when the heap grows, which `_malloc`
        // may do while the data is copied: copy such a view first, and read its
        // length once. `new Uint8Array` always copies, even for a Buffer
        const bytes = data.buffer === lib.HEAPU8.buffer ? new Uint8Array(data) : data;
        const size = bytes.length;

        const cifSuffix = format === '' ? cifFileSuffix(filename) : undefined;
        const chemfilesFormat = format === '' ? detectFormat(bytes, filename, cifSuffix) : format;

        if (supportsMemoryIO(chemfilesFormat)) {
            const ptr = copyToWasm(bytes);
            try {
                // the trajectory reads the copy, so it must be freed after it
                const trajectory = openMemory(ptr, size, chemfilesFormat);
                super(new AdoptedTrajectory(trajectory), 'r', chemfilesFormat);
            } catch (error) {
                lib._free(ptr);
                throw error;
            }
            READER_DATA.set(this, { kind: 'memory', ptr, size });
        } else {
            const file = newPrivateFile('');
            try {
                writeFileExact(file.path, bytes);
                super(file.path, 'r', chemfilesFormat);
            } catch (error) {
                // the original error is the one to report, not a failed cleanup
                releaseQuietly(file);
                throw error;
            }
            READER_DATA.set(this, { kind: 'file', file });
        }
        // `path` is the filename given by the caller, not the file opened by chemfiles
        this._extra.jsPath = filename;
    }

    /**
     * Get the content of the file, as an array of bytes. This is a copy of the
     * `data` given to the constructor.
     *
     * This throws once the reader is closed.
     */
    public asUint8Array(): Uint8Array {
        const data = READER_DATA.get(this);
        if (data === undefined) {
            throw Error('MemoryReader is closed, its content is not available anymore');
        }
        if (data.kind === 'memory') {
            return lib.HEAPU8.slice(data.ptr, data.ptr + data.size);
        }
        return FS.readFile(data.file.path, { encoding: 'binary' });
    }

    /**
     * Close this trajectory, and release the copy of the data in WASM memory, or
     * the private file holding it: in the browser the file is in the Emscripten
     * filesystem (MEMFS), and with node it is a real file in a new temporary
     * directory. Calling this function multiple times is allowed.
     */
    public delete(): void {
        const data = READER_DATA.get(this);
        if (data === undefined) {
            // already closed
            return;
        }
        READER_DATA.delete(this);

        try {
            super.delete();
        } finally {
            releaseData(this, data);
        }
    }

    /**
     * Release the content of this reader: this closes the trajectory, and is
     * safe to call after {@link MemoryReader.close}, even multiple times. If the
     * private file could not be removed before, this tries again, and throws
     * if it still fails.
     */
    public remove(): void {
        this.close();
        const file = FAILED_RELEASES.get(this);
        if (file !== undefined) {
            FAILED_RELEASES.delete(this);
            try {
                file.release();
            } catch (error) {
                FAILED_RELEASES.set(this, file);
                throw error;
            }
        }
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
