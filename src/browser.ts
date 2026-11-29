/// <reference lib="dom" />

import { FS } from './misc';
import { Trajectory } from './trajectory';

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

/**
 * Implementation of Trajectory for reading data from memory.
 *
 * The main use case for this is enabling reading & writing files in the
 * browser.
 *
 * This implementation does not use chemfiles' native in-memory I/O. Instead,
 * it relies on the Emscripten filesystem: in the browser this is using MEMFS,
 * and with node this is using temporary files.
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
