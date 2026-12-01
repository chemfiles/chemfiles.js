import * as sizes from '../lib/wasm-sizes';
import { ChemfilesModule, loadChemfiles } from './libchemfiles';
import {
    CHFL_PTR,
    FileSystem,
    c_bool_ptr,
    c_char_ptr,
    chfl_format_metadata_ptr,
} from './libchemfiles';

import { getValue, stackAlloc, stackAutoclean } from './stack';
import { assert, check } from './utils';

/**
 * Get the version of chemfiles being used as a string
 *
 * ```typescript doctest
 * console.log(chemfiles.version());
 * ```
 */
export function version(): string {
    return lib.UTF8ToString(lib._chfl_version());
}

/**
 * Get the last error thrown by a chemfiles function.
 *
 * Use {@link clearErrors} to reset this to an empty string.
 *
 * ```typescript doctest
 * try {
 *     const trajectory = chemfiles.Trajectory("not-here");
 * } catch (error) {
 *     assert.equal(chemfiles.lastError(), error.message);
 * }
 * ```
 */
export function lastError(): string {
    return lib.UTF8ToString(lib._chfl_last_error());
}

/**
 * Clear the last error thrown by a chemfiles function.
 *
 * ```typescript doctest
 * try {
 *     const trajectory = chemfiles.Trajectory("not-here");
 * } catch (error) {
 *     assert.equal(chemfiles.lastError(), error.message);
 *     chemfiles.clearErrors();
 *     assert.equal(chemfiles.lastError(), "");
 * }
 * ```
 */
export function clearErrors(): void {
    check(lib._chfl_clear_errors());
}

/** Type of callbacks used by chemfiles' warning systems */
export type WarningCallback = (message: string) => void;

// eslint-disable-next-line no-console
let CURRENT_CALLBACK: WarningCallback = (message) => console.warn(`[chemfiles] ${message}`);

/**
 * Set the given function `callback` as warning handler.
 *
 * By default, warnings are send to `console.warn`.
 *
 * @param callback new warning callback to use
 */
export function setWarningCallback(callback: WarningCallback): void {
    CURRENT_CALLBACK = callback;
}

// Function to be registered on the C/WASM side with addFunction, see below
function actualCallback(message: c_char_ptr): void {
    try {
        CURRENT_CALLBACK(lib.UTF8ToString(message));
    } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('exception raised in warning callback:', e);
    }
}

// Register 'actualCallback' as the warning callback of a freshly loaded
// instance, before the instance is published as `lib`.
//
// The signature is set to v for 'return void' and i for 'parameter is an
// integer'. It will actually be a 'const char*', but this should have the
// same size as a 32-bit integer.
function setupWarningCallback(instance: ChemfilesModule): void {
    check(instance._chfl_set_warning_callback(instance.addFunction(actualCallback, 'vi')));
}

const READY_CALLBACKS: Array<() => void> = [];
let IS_READY = false;

let READY_PROMISE: Promise<void> | undefined;

// emscripten filesystem, only set once the WASM code is loaded
let LOADED_FS: FileSystem | undefined;

/** Call the callbacks queued by `ready`, logging the exceptions they throw. */
function runReadyCallbacks(): void {
    // a callback may queue more callbacks, so check the length on each step
    for (let i = 0; i < READY_CALLBACKS.length; i++) {
        try {
            READY_CALLBACKS[i]();
        } catch (error) {
            // eslint-disable-next-line no-console
            console.error('[chemfiles] exception in ready() callback:', error);
        }
    }
    READY_CALLBACKS.length = 0;
}

/**
 * Load the chemfiles WASM code, and call the given `callback` as soon as it
 * is ready, or immediately if chemfiles is already loaded.
 *
 * Without a callback, this returns a promise resolving once chemfiles is
 * loaded, which can be used with `await`:
 *
 * ```typescript
 * await chemfiles.ready();
 * const trajectory = new chemfiles.Trajectory('filename.xyz');
 * // [...]
 * trajectory.close();
 * ```
 *
 * With a callback, this returns nothing. The callback is called once chemfiles
 * is loaded, or synchronously if it already is. When called after loading, an
 * exception thrown by the callback propagates to the caller of `ready`. When
 * the callback was queued while loading, an exception is logged to the console
 * and the remaining callbacks still run.
 *
 * The WASM code is compiled and instantiated the first time `ready` is called.
 * The WASM bytes are embedded in the JavaScript file, so downloading the
 * library is not lazy: only the compilation/instantiation is. If loading fails,
 * the error is logged, the promise returned to `ready()` callers is rejected,
 * and a later call to `ready` tries to load the library again.
 *
 * @param callback optional function to call once chemfiles is loaded
 * @returns a promise resolving once chemfiles is loaded, when no callback is
 *          given
 */
export function ready(callback: () => void): void;
export function ready(): Promise<void>;
export function ready(callback?: () => void): Promise<void> | void {
    if (callback !== undefined) {
        if (IS_READY) {
            // chemfiles is already loaded, call the callback directly
            callback();
            return;
        }
        // register it to be called once loaded
        READY_CALLBACKS.push(callback);
    }

    if (READY_PROMISE === undefined) {
        READY_PROMISE = loadChemfiles()
            .then((new_instance) => {
                // do everything that can fail on the new instance before
                // publishing it, so that a failure leaves `lib` and `FS` unset
                setupWarningCallback(new_instance);

                lib = new_instance;
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                LOADED_FS = new_instance.FS;

                // set IS_READY before running the callbacks, so that callbacks
                // calling `ready` are called directly
                IS_READY = true;
                runReadyCallbacks();
            })
            .catch((err: string) => {
                // eslint-disable-next-line no-console
                console.error(`failed to load WASM: ${err}`);
                // allow a later call to `ready` to retry loading
                READY_PROMISE = undefined;
                throw err;
            });
    }

    if (callback !== undefined) {
        // Callers that only pass a callback do not await the promise. Mark its
        // rejection as handled to avoid an unhandled rejection on top of the
        // error already logged above.
        READY_PROMISE.catch(() => undefined);
        return;
    }

    return READY_PROMISE;
}

/** `FormatMetadata` contains metadata associated with one format */
export interface FormatMetadata {
    /** Name of the format */
    name: string;
    /** Extension associated with the format, or `undefined` if there is no
     * associated extension */
    extension?: string;
    /** Extended, user-facing description of the format */
    description: string;
    /** URL pointing to the format definition/reference */
    reference: string;

    /** Is reading files in this format implemented? */
    read: boolean;
    /** Is writing files in this format implemented? */
    write: boolean;
    /** Does this format support in-memory IO? */
    memory: boolean;

    /** Does this format support storing atomic positions? */
    positions: boolean;
    /** Does this format support storing atomic velocities? */
    velocities: boolean;
    /** Does this format support storing unit cell information? */
    unitCell: boolean;
    /** Does this format support storing atom names or types? */
    atoms: boolean;
    /** Does this format support storing bonds between atoms? */
    bonds: boolean;
    /** Does this format support storing residues? */
    residues: boolean;
}

const CHFL_FORMAT_METADATA_PADDING = 3;

assert(
    sizes.SIZEOF_CHFL_FORMAT_METADATA ===
        4 * sizes.SIZEOF_VOID_P + 9 * sizes.SIZEOF_BOOL + CHFL_FORMAT_METADATA_PADDING,
    'sizeof(sizeof_chfl_format_metadata) does not match the typescript code'
);

export function formatsList(): FormatMetadata[] {
    return stackAutoclean(() => {
        const metadata = [] as FormatMetadata[];

        const formats = lib.stackAlloc(sizes.SIZEOF_VOID_P);
        const countRef = stackAlloc('uint64_t');
        check(lib._chfl_formats_list(formats as chfl_format_metadata_ptr, countRef.ptr));
        const count = getValue(countRef);

        let ptr = lib.getValue(formats, '*');
        for (let i = 0; i < count; i++) {
            const name = lib.UTF8ToString(lib.getValue(ptr, '*') as c_char_ptr);
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_VOID_P;

            const extension_ptr = lib.getValue(ptr, '*') as c_char_ptr;
            const extension = extension_ptr === 0 ? undefined : lib.UTF8ToString(extension_ptr);
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_VOID_P;

            const description = lib.UTF8ToString(lib.getValue(ptr, '*') as c_char_ptr);
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_VOID_P;

            const reference = lib.UTF8ToString(lib.getValue(ptr, '*') as c_char_ptr);
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_VOID_P;

            const read = getValue({ ptr: ptr as c_bool_ptr, type: 'bool' });
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_BOOL;

            const write = getValue({ ptr: ptr as c_bool_ptr, type: 'bool' });
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_BOOL;

            const memory = getValue({ ptr: ptr as c_bool_ptr, type: 'bool' });
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_BOOL;

            const positions = getValue({ ptr: ptr as c_bool_ptr, type: 'bool' });
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_BOOL;

            const velocities = getValue({ ptr: ptr as c_bool_ptr, type: 'bool' });
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_BOOL;

            const unitCell = getValue({ ptr: ptr as c_bool_ptr, type: 'bool' });
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_BOOL;

            const atoms = getValue({ ptr: ptr as c_bool_ptr, type: 'bool' });
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_BOOL;

            const bonds = getValue({ ptr: ptr as c_bool_ptr, type: 'bool' });
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_BOOL;

            const residues = getValue({ ptr: ptr as c_bool_ptr, type: 'bool' });
            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + sizes.SIZEOF_BOOL;

            // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
            ptr = ptr + CHFL_FORMAT_METADATA_PADDING;

            metadata.push({
                atoms,
                bonds,
                description,
                extension,
                memory,
                name,
                positions,
                read,
                reference,
                residues,
                unitCell,
                velocities,
                write,
            });
        }

        lib._chfl_free(lib.getValue(formats, '*') as CHFL_PTR);

        return metadata;
    });
}

/**
 * Get the format that chemfiles would use to read a file with the given
 * `filename`.
 *
 * Most of the time, the format is only guessed from the filename extension,
 * without reading the file to guess the format. When two or more format can
 * share the same extension (for example CIF and mmCIF), chemfiles tries to read
 * the file to distinguish between them. If reading fails, the default format
 * for this extension is returned.
 *
 * Opening the file using the returned format string might still fail. For
 * example, it will fail if the file is not actually formatted according to the
 * guessed format; or the format/compression combination is not supported (e.g.
 * `XTC / GZ` will not work since the XTC reader does not support compressed
 * files).
 *
 * @param filename name of the file to read
 * @returns the name of the format that will be used by default by chemfiles to
 *          read the file
 */
export function guessFormat(filename: string): string {
    return stackAutoclean(() => {
        const value = stackAlloc('char*', { initial: filename });
        // 64 characters should be enough for all formats in chemfiles
        const format = stackAlloc('char*', { initial: '\0'.repeat(64) });
        check(lib._chfl_guess_format(value.ptr, format.ptr, 64, 0));
        return lib.UTF8ToString(format.ptr);
    });
}

/** @hidden
 * Instance of the chemfiles WASM module, on which all function should be
 * called. This is only set and available once the WASM code has been fully
 * loaded and compiled.
 *
 * This is used directly by the bindings (hot paths included). External
 * consumers get the stable {@link libProxy} instead.
 */
export let lib: ChemfilesModule;

/**
 * Create a stable object forwarding all operations to the object returned by
 * `current`, which returns `undefined` until chemfiles is loaded.
 *
 * The returned object is created once, so it can be exported as a constant
 * binding. Reading a property before loading throws, while `in`,
 * `Object.keys` and `Object.getOwnPropertyDescriptor` behave as if the object
 * was empty.
 */
function forwardingProxy<T extends object>(current: () => T | undefined): T {
    const loaded = (): T => {
        const object = current();
        if (object === undefined) {
            throw new Error('chemfiles is not loaded yet, call `ready()` first');
        }
        return object;
    };

    return new Proxy({} as T, {
        defineProperty: (_target, key, descriptor: PropertyDescriptor): boolean => {
            const object = loaded();
            // The empty proxy target cannot report non-configurable properties,
            // so refuse them before defining anything. `configurable` defaults
            // to false for new properties.
            const existing = Reflect.getOwnPropertyDescriptor(object, key);
            const configurable = descriptor.configurable ?? existing?.configurable ?? false;
            if (!configurable) {
                return false;
            }
            return Reflect.defineProperty(object, key, descriptor);
        },
        deleteProperty: (_target, key): boolean => Reflect.deleteProperty(loaded(), key),
        get: (_target, key): unknown => Reflect.get(loaded(), key) as unknown,
        getOwnPropertyDescriptor: (_target, key): PropertyDescriptor | undefined => {
            const object = current();
            const descriptor =
                object === undefined ? undefined : Reflect.getOwnPropertyDescriptor(object, key);
            // The proxy target is an empty object, so the proxy invariants
            // forbid reporting non-configurable properties. Report all
            // properties as configurable instead.
            if (descriptor !== undefined) {
                descriptor.configurable = true;
            }
            return descriptor;
        },
        getPrototypeOf: (): object | null => {
            const object = current();
            return object === undefined ? Object.prototype : Reflect.getPrototypeOf(object);
        },
        has: (_target, key): boolean => {
            const object = current();
            return object !== undefined && Reflect.has(object, key);
        },
        // the proxy target is always extensible, so the proxy cannot be frozen
        isExtensible: (): boolean => true,
        ownKeys: (): Array<string | symbol> => {
            const object = current();
            return object === undefined ? [] : Reflect.ownKeys(object);
        },
        preventExtensions: (): boolean => false,
        set: (_target, key, value): boolean => Reflect.set(loaded(), key, value),
        setPrototypeOf: (): boolean => false,
    });
}

/** @hidden
 * Stable proxy forwarding to the chemfiles WASM module. This is what the
 * package exports as `lib`, because `lib` itself is only assigned once the
 * WASM code is loaded, and ES module consumers would otherwise see a stale
 * `undefined` snapshot.
 *
 * Functions are returned unbound, with a stable identity. Properties such as
 * `HEAPF64` are read from the module on each access, so they always give the
 * current memory view, even after the memory grew. Accessing a property before
 * `ready()` resolves throws.
 */
export const libProxy: ChemfilesModule = forwardingProxy(() => lib);

/**
 * Re-export of the filesystem namespace from Emscripten.
 *
 * This should not be needed for the majority of users. See
 * https://emscripten.org/docs/api_reference/Filesystem-API.html
 * for the corresponding documentation.
 *
 * This is a stable export forwarding to the Emscripten filesystem once
 * chemfiles is loaded (see {@link ready}). Accessing a property before that
 * throws. It is a constant binding, so it is also usable from ES module
 * consumers before `ready()` resolves. Methods are returned unbound, with a
 * stable identity: `FS.readFile === FS.readFile`.
 */
export const FS: FileSystem = forwardingProxy(() => LOADED_FS);
