import * as chemfiles from 'chemfiles';
import { assert } from './utils';

import { setupDataFiles } from './data';

describe('Miscellaneous chemfiles functions', () => {
    before((done) => {
        chemfiles.ready(() => {
            setupDataFiles()
                .then(() => done())
                // eslint-disable-next-line no-console
                .catch((err) => console.error(err));
        });
    });

    it('has a version', () => {
        assert.isTrue(chemfiles.version().startsWith('0.12'));
    });

    it('has warning messages', () => {
        let MESSAGE = '';
        chemfiles.setWarningCallback((message) => (MESSAGE = message));
        try {
            new chemfiles.Trajectory('not-here');
        } catch {
            /* do nothing */
        }
        assert.equal(
            MESSAGE,
            "file at 'not-here' does not have an extension, provide a format name to read it"
        );
    });

    it('can deal with warning callback throwing errors', () => {
        // save console.warn and replace it
        let MESSAGE = '';
        // eslint-disable-next-line no-console
        const consoleWarn = console.warn;
        /* eslint-disable */
        console.warn = (...args: any[]) => {
            MESSAGE = args.map((a) => a.toString()).join(' ');
        };
        /* eslint-enable */

        // Error thrown in warning callback are caught before making it to WASM
        chemfiles.setWarningCallback((message) => {
            throw Error(message);
        });
        try {
            new chemfiles.Trajectory('not-here');
        } catch {
            /* do nothing */
        }
        assert.equal(
            MESSAGE,
            "exception raised in warning callback: Error: file at 'not-here' does not have an extension, provide a format name to read it"
        );

        // restore console.warn
        // eslint-disable-next-line no-console
        console.warn = consoleWarn;

        // disable warnings for the rest of this file
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        chemfiles.setWarningCallback(() => {});
    });

    it('has a last error message', () => {
        chemfiles.clearErrors();
        assert.equal(chemfiles.lastError(), '');

        try {
            new chemfiles.Trajectory('not-here');
        } catch {
            /* do nothing */
        }
        assert.equal(
            chemfiles.lastError(),
            "file at 'not-here' does not have an extension, provide a format name to read it"
        );

        chemfiles.clearErrors();
        assert.equal(chemfiles.lastError(), '');
    });

    it('can guess file format', () => {
        assert.equal(chemfiles.guessFormat('test.xyz'), 'XYZ');
        assert.equal(chemfiles.guessFormat('test.xyz.gz'), 'XYZ / GZ');
    });

    it('ready() returns the same promise each time, which resolves', async () => {
        const promise = chemfiles.ready();
        assert.strictEqual(chemfiles.ready(), promise);
        await promise;
    });

    it('ready(callback) returns nothing and calls the callback synchronously once loaded', () => {
        let called = false;
        const result: unknown = chemfiles.ready(() => {
            called = true;
        });
        assert.isUndefined(result);
        assert.isTrue(called);
    });

    it('ready(callback) propagates exceptions after loading, and keeps working', () => {
        assert.throws(() => {
            chemfiles.ready(() => {
                throw new Error('callback error');
            });
        }, 'callback error');

        let called = false;
        chemfiles.ready(() => {
            called = true;
        });
        assert.isTrue(called);
    });

    it('FS is a stable and inspectable filesystem', () => {
        assert.isTrue(Object.keys(chemfiles.FS).length > 0);
        // the identity check reads the methods on purpose, they are not called
        // eslint-disable-next-line @typescript-eslint/unbound-method
        assert.strictEqual(chemfiles.FS.readFile, chemfiles.FS.readFile);
        // ErrnoError is not part of the FileSystem typings
        const { ErrnoError } = chemfiles.FS as unknown as { ErrnoError: { prototype: unknown } };
        assert.isTrue(typeof ErrnoError.prototype === 'object');
        assert.isTrue('readFile' in chemfiles.FS);
        assert.isDefined(Object.getOwnPropertyDescriptor(chemfiles.FS, 'readFile'));
    });

    it('FS refuses non-configurable property definitions', () => {
        const fs = chemfiles.FS as object;
        assert.isFalse(Reflect.defineProperty(fs, 'tmpNonConfigurable', { value: 42 }));
        assert.isFalse('tmpNonConfigurable' in fs);

        assert.isTrue(
            Reflect.defineProperty(fs, 'tmpConfigurable', { value: 42, configurable: true })
        );
        assert.equal((fs as { tmpConfigurable: number }).tmpConfigurable, 42);
        assert.isTrue(Reflect.deleteProperty(fs, 'tmpConfigurable'));
    });

    it('FS cannot be made non-extensible through the proxy', () => {
        assert.throws(() => Object.preventExtensions(chemfiles.FS), TypeError);
        assert.throws(() => Object.freeze(chemfiles.FS), TypeError);
        assert.throws(() => Object.seal(chemfiles.FS), TypeError);
        assert.isTrue(Object.isExtensible(chemfiles.FS));
        assert.isFalse(Object.isFrozen(chemfiles.FS));
        assert.isTrue(Object.keys(chemfiles.FS).length > 0);
    });

    it('FS prototype cannot be changed through the proxy', () => {
        assert.isFalse(Reflect.setPrototypeOf(chemfiles.FS as object, null));
        assert.throws(() => {
            Object.setPrototypeOf(chemfiles.FS, null);
        }, TypeError);
        assert.strictEqual(Object.getPrototypeOf(chemfiles.FS), Object.prototype);
    });

    it('lib forwards to the WASM module', () => {
        assert.equal(
            chemfiles.lib.UTF8ToString(chemfiles.lib._chfl_version()),
            chemfiles.version()
        );
        // the identity check reads the methods on purpose, they are not called
        // eslint-disable-next-line @typescript-eslint/unbound-method
        assert.strictEqual(chemfiles.lib.UTF8ToString, chemfiles.lib.UTF8ToString);
    });

    it('lib.HEAPF64 is the current view after the memory grew', () => {
        const bufferBefore = chemfiles.lib.HEAPF64.buffer;

        // Keep big frames alive while growing: freed memory may be reused by
        // the next allocation, so the heap only grows if the memory is still in
        // use. The heap may already be large because of previous tests, so
        // double the size at each step, for a bounded number of steps.
        const frames: chemfiles.Frame[] = [];
        try {
            for (let atoms = 2000000; atoms <= 32000000; atoms *= 2) {
                if (chemfiles.lib.HEAPF64.buffer !== bufferBefore || frames.length >= 5) {
                    break;
                }
                // keep the frame in the list before resizing, so that it is
                // always freed below
                const frame = new chemfiles.Frame();
                frames.push(frame);
                frame.resize(atoms);
            }

            const bufferAfter = chemfiles.lib.HEAPF64.buffer;
            assert.notStrictEqual(bufferAfter, bufferBefore, 'the WASM heap did not grow');
            assert.strictEqual(chemfiles.lib.HEAPU8.buffer, bufferAfter);
        } finally {
            // the frames are not needed anymore
            for (const frame of frames) {
                frame.delete();
            }
            frames.length = 0;
        }
    });
});
