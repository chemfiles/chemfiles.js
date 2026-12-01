/* eslint-disable */
// Scenarios run by the web workers of tests/worker.ts. This file must stay a
// plain script (no import/export), so that it can be loaded both by the classic
// worker (with importScripts) and by the module worker (with import).
//
// Each scenario is selected with the `op` field of the message. The result of
// the scenario is posted back as `{ result }`, or `{ error }` if it failed.
(function () {
    function copyPositions(frame) {
        const positions = frame.positions;
        const result = [];
        for (let i = 0; i < positions.length; i++) {
            const p = positions[i];
            result.push([p[0], p[1], p[2]]);
        }
        return result;
    }

    // Count the live file system nodes, mount points and open streams.
    function fsState(FS) {
        let nodes = 0;
        let mounts = 0;
        for (let i = 0; i < FS.nameTable.length; i++) {
            for (let node = FS.nameTable[i]; node; node = node.name_next) {
                nodes++;
                if (node.mounted) {
                    mounts++;
                }
            }
        }
        return {
            nodes: nodes,
            mounts: mounts,
            streams: FS.streams.filter(Boolean).length,
            blobDirs: FS.readdir('/').filter((name) => name.startsWith('chemfiles-blob-')).length,
        };
    }

    function errorInfo(e) {
        return {
            name: String(e && e.name),
            message: String((e && e.message) || e),
            isDOMException: typeof DOMException !== 'undefined' && e instanceof DOMException,
        };
    }

    // Open a BlobReader, read the first, middle and last frames, and close it.
    async function readOp(chemfiles, message) {
        const { blob, format, filename } = message;
        let reader = null;
        let frame = null;
        try {
            const t0 = performance.now();
            reader = new chemfiles.BlobReader(blob, format, filename);
            const openMs = performance.now() - t0;
            const size = reader.size;

            frame = new chemfiles.Frame();
            reader.read(frame);
            const first = copyPositions(frame);

            const cell = frame.cell();
            const lengths = cell.lengths;
            const firstCell = [lengths[0], lengths[1], lengths[2]];
            cell.delete();

            reader.readAt(Math.floor(size / 2), frame);
            const middle = copyPositions(frame);

            reader.readAt(size - 1, frame);
            const last = copyPositions(frame);

            const path = reader.path;
            reader.close();
            reader = null;
            frame.delete();
            frame = null;

            const mountGone = fsState(chemfiles.FS).blobDirs === 0;
            return { size, first, middle, last, firstCell, openMs, path, mountGone };
        } finally {
            if (reader !== null) {
                reader.close();
            }
            if (frame !== null) {
                frame.delete();
            }
        }
    }

    // Many open/close cycles and failed opens must not leak anything.
    async function leakOp(chemfiles, message) {
        const { blob, format } = message;
        const garbage = new Blob([new Uint8Array(256).map((_, i) => (i * 37 + 11) % 251)]);
        const FS = chemfiles.FS;

        const before = fsState(FS);

        for (let i = 0; i < 50; i++) {
            const reader = new chemfiles.BlobReader(blob, format);
            const frame = new chemfiles.Frame();
            reader.read(frame);
            frame.delete();
            reader.close();
            // closing twice is allowed
            reader.close();
        }

        const failures = [];
        for (let i = 0; i < 5; i++) {
            try {
                new chemfiles.BlobReader(blob, 'NOT-A-FORMAT');
                failures.push('unknown format: no error');
            } catch (e) {
                failures.push(errorInfo(e));
            }
            try {
                new chemfiles.BlobReader(garbage, 'XTC');
                failures.push('garbage XTC: no error');
            } catch (e) {
                failures.push(errorInfo(e));
            }
        }

        const after = fsState(FS);
        return { before, after, failures };
    }

    // A read error of the Blob (as thrown by FileReaderSync) must become a
    // regular chemfiles error, and must not leave anything behind.
    async function injectedReadErrorOp(chemfiles, message) {
        const { blob } = message;
        const FS = chemfiles.FS;
        await chemfiles.ready();

        const before = fsState(FS);

        const original = FileReaderSync.prototype.readAsArrayBuffer;
        let thrown = null;
        try {
            FileReaderSync.prototype.readAsArrayBuffer = function () {
                throw new DOMException('boom', 'NotReadableError');
            };
            try {
                const reader = new chemfiles.BlobReader(blob, 'XYZ');
                reader.close();
                thrown = 'no error';
            } catch (e) {
                thrown = errorInfo(e);
            }
        } finally {
            FileReaderSync.prototype.readAsArrayBuffer = original;
        }

        const after = fsState(FS);
        return { before, after, thrown };
    }

    // Invalid names, and the path given to the reader.
    async function namesOp(chemfiles, message) {
        const { blob } = message;
        const FS = chemfiles.FS;

        const invalid = {};
        for (const name of ['..', '.', 'dir/..', 'a\0.xyz', 'a\0/sample.xyz']) {
            try {
                new chemfiles.BlobReader(blob, 'XYZ', name);
                invalid[name] = 'no error';
            } catch (e) {
                invalid[name] = errorInfo(e).message;
            }
        }

        let nullBlob = 'no error';
        try {
            new chemfiles.BlobReader(null, 'XYZ', 'a.xyz');
        } catch (e) {
            nullBlob = errorInfo(e).message;
        }

        const paths = {};
        const fileReader = new chemfiles.BlobReader(new File([blob], 'named.xyz'));
        paths.file = fileReader.path;
        fileReader.close();

        const formatReader = new chemfiles.BlobReader(blob, 'XYZ');
        paths.formatOnly = formatReader.path;
        formatReader.close();

        const filenameReader = new chemfiles.BlobReader(blob, '', 'dir/given.xyz');
        paths.filename = filenameReader.path;
        filenameReader.close();

        return { invalid, nullBlob, paths, state: fsState(FS) };
    }

    // Names which are special for plain JavaScript objects (`__proto__` in
    // particular) must either be rejected, or be opened and released exactly
    // like any other name.
    async function specialNamesOp(chemfiles, message) {
        const { blob } = message;
        const FS = chemfiles.FS;

        // an array, since `results['__proto__'] = ...` would not be an own key
        const results = [];
        for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
            const before = fsState(FS);
            let outcome;
            try {
                const reader = new chemfiles.BlobReader(blob, 'XTC', name);
                try {
                    const frame = new chemfiles.Frame();
                    try {
                        reader.read(frame);
                        outcome = { opened: true, path: reader.path, size: reader.size };
                    } finally {
                        frame.delete();
                    }
                } finally {
                    reader.close();
                }
            } catch (e) {
                outcome = { opened: false, error: errorInfo(e) };
            }
            results.push({ name, outcome, before, after: fsState(FS) });
        }
        return { results };
    }

    // Blobs whose `size` is unusable. Nothing may be left behind when the
    // constructor throws, even when the size only fails during the mount.
    async function badSizeOp(chemfiles, message) {
        const { bytes } = message;
        const FS = chemfiles.FS;

        class AlwaysThrowingSize extends Blob {
            get size() {
                throw new Error('size unavailable');
            }
        }

        // the first read of `size` works, the second one (done by WORKERFS
        // while mounting) throws
        class ThrowingOnMount extends Blob {
            constructor(parts) {
                super(parts);
                this.reads = 0;
            }
            get size() {
                this.reads++;
                if (this.reads > 1) {
                    throw new Error('size gone during mount');
                }
                return super.size;
            }
        }

        const cases = {
            alwaysThrows: () => new AlwaysThrowingSize([bytes]),
            throwsOnMount: () => new ThrowingOnMount([bytes]),
            nan: () => ({ size: NaN }),
            negative: () => ({ size: -1 }),
        };

        const results = {};
        for (const label of Object.keys(cases)) {
            const before = fsState(FS);
            let thrown = null;
            try {
                const reader = new chemfiles.BlobReader(cases[label](), 'XTC');
                reader.close();
                thrown = 'no error';
            } catch (e) {
                thrown = errorInfo(e);
            }
            results[label] = { thrown, before, after: fsState(FS) };
        }
        return { results };
    }

    // Frames read through BlobReader in the given order, then in sequence, must
    // have the positions of MemoryReader on the same bytes. The reads cross the
    // read-ahead windows of the file, and go back and forth in it.
    async function randomAccessOp(chemfiles, message) {
        const { blob, bytes, format, filename, order } = message;
        const memory = new chemfiles.MemoryReader(bytes, format, filename);
        const reader = new chemfiles.BlobReader(blob, format, filename);
        const expected = new chemfiles.Frame();
        const actual = new chemfiles.Frame();

        const size = reader.size;
        const mismatches = [];
        let checked = 0;

        const check = (index) => {
            checked++;
            memory.readAt(index, expected);
            reader.readAt(index, actual);
            const a = copyPositions(actual);
            const e = copyPositions(expected);
            let same = a.length === e.length;
            for (let i = 0; same && i < e.length; i++) {
                for (let c = 0; c < 3; c++) {
                    if (a[i][c] !== e[i][c]) {
                        same = false;
                    }
                }
            }
            if (!same && mismatches.length < 10) {
                mismatches.push(index);
            }
        };

        const sequence = [];
        for (let i = 0; i < memory.size; i++) {
            sequence.push(i);
        }
        for (const index of order) {
            check(index);
        }
        for (const index of sequence) {
            check(index);
        }

        const result = {
            size,
            sameSize: size === memory.size,
            checked,
            mismatches,
            mountGone: false,
        };
        expected.delete();
        actual.delete();
        reader.close();
        memory.remove();
        result.mountGone = fsState(chemfiles.FS).blobDirs === 0;
        return result;
    }

    const OPS = {
        read: readOp,
        leak: leakOp,
        injectedReadError: injectedReadErrorOp,
        names: namesOp,
        specialNames: specialNamesOp,
        badSize: badSizeOp,
        randomAccess: randomAccessOp,
    };

    // Entry point, called by the worker scripts with the `chemfiles` namespace.
    self.chemfilesWorkerRun = async function (chemfiles, message) {
        let reply;
        try {
            await chemfiles.ready();
            const op = OPS[message.op];
            if (op === undefined) {
                throw new Error(`unknown worker operation '${message.op}'`);
            }
            reply = { result: await op(chemfiles, message) };
        } catch (e) {
            reply = { error: String((e && e.message) || e), errorName: String(e && e.name) };
        }
        self.postMessage(reply);
    };
})();
