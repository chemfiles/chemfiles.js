import path from 'path';

import { Atom, FS, Frame, MemoryReader, MemoryWriter, Trajectory, lib, ready } from 'chemfiles';

import { DATA_ROOT, MMCIF_TEXT, paddedXyz, setupDataFiles } from './data';
import { assert } from './utils';

const TEST_XYZ_DATA = new TextEncoder().encode(`3

C 0 0 0
O 0 0 -1
O 0 0 1
`);

const OTHER_XYZ_DATA = new TextEncoder().encode(`2

C 0 0 0
H 0 0 1
`);

const MMCIF_DATA = new TextEncoder().encode(MMCIF_TEXT);

describe('MemoryReader', () => {
    before((done) => {
        ready(() => done());
    });

    it('works with a format', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, 'XYZ');
        const frame = new Frame();

        trajectory.read(frame);
        assert.equal(frame.size, 3);

        trajectory.remove();
        frame.delete();
    });

    it('works with a path', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, '', 'test.xyz');
        const frame = new Frame();

        trajectory.read(frame);
        assert.equal(frame.size, 3);

        trajectory.remove();
        frame.delete();
    });

    it('works with both', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, 'XYZ', 'test.unknown');
        const frame = new Frame();

        trajectory.read(frame);
        assert.equal(frame.size, 3);

        trajectory.remove();
        frame.delete();
    });

    it('fails without format & path', () => {
        assert.throwWith(
            () => new MemoryReader(new Uint8Array()),
            'Either format or filename is required to create a MemoryReader'
        );
    });

    it('keeps the filename as path, and returns a copy of the data', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, '', 'test.xyz');
        assert.equal(trajectory.path, 'test.xyz');

        const content = trajectory.asUint8Array();
        assert.equal(new TextDecoder().decode(content), new TextDecoder().decode(TEST_XYZ_DATA));

        // changing the copy does not change the data of the reader
        content[0] = 0;
        assert.equal(
            new TextDecoder().decode(trajectory.asUint8Array()),
            new TextDecoder().decode(TEST_XYZ_DATA)
        );

        trajectory.close();
        assert.throwWith(
            () => trajectory.asUint8Array(),
            'MemoryReader is closed, its content is not available anymore'
        );
    });

    it('has an empty path without a filename', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, 'XYZ');
        assert.equal(trajectory.path, '');
        trajectory.remove();
    });

    it('remove() can be called after close(), several times', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, 'XYZ');
        trajectory.close();

        assert.doesNotThrow(() => trajectory.remove());
        assert.doesNotThrow(() => trajectory.remove());
    });

    it('fails with an unknown format', () => {
        assert.throws(
            () => new MemoryReader(TEST_XYZ_DATA, 'NOPE'),
            "can not find a format named 'NOPE'"
        );
    });

    it('accepts spaces around the format', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, ' XYZ ');
        const frame = new Frame();
        trajectory.read(frame);
        assert.equal(frame.size, 3);

        frame.delete();
        trajectory.close();
    });

    it('readers with the same filename do not share their data', () => {
        const first = new MemoryReader(TEST_XYZ_DATA, '', 'same.xyz');
        const second = new MemoryReader(OTHER_XYZ_DATA, '', 'same.xyz');
        const frame = new Frame();

        // both readers are open at the same time, each reads its own data
        second.read(frame);
        assert.equal(frame.size, 2);

        first.read(frame);
        assert.equal(frame.size, 3);

        frame.delete();
        first.remove();
        second.remove();
    });

    it('guesses the format of .cif files from their content', () => {
        // CIF and mmCIF share the extension: the content tells them apart, so
        // mmCIF data named `.cif` must be read the same as with the mmCIF format
        const expected = new MemoryReader(MMCIF_DATA, 'mmCIF');
        const guessed = new MemoryReader(MMCIF_DATA, '', 'x.cif');
        assert.equal(guessed.size, expected.size);
        assert.equal(guessed.size, 1);

        const expectedFrame = new Frame();
        const guessedFrame = new Frame();
        expected.read(expectedFrame);
        guessed.read(guessedFrame);
        assert.equal(guessedFrame.size, 2);
        assert.equal(guessedFrame.size, expectedFrame.size);
        assert.arrayEqual(guessedFrame.positions[1], [4, 5, 6], 1e-6);

        expectedFrame.delete();
        guessedFrame.delete();
        expected.close();
        guessed.close();
    });
});

describe('MemoryReader for formats without in-memory I/O', () => {
    before((done) => {
        ready(() => {
            setupDataFiles()
                .then(() => done())
                .catch((error) => done(error));
        });
    });

    it('reads TRR files from a private file', () => {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
        const content = FS.readFile(path.join(DATA_ROOT, 'water.trr'), { encoding: 'binary' });

        const trajectory = new MemoryReader(content, 'TRR', 'water.trr');
        assert.equal(trajectory.path, 'water.trr');
        assert.equal(trajectory.size, 100);

        const frame = new Frame();
        trajectory.read(frame);
        assert.equal(frame.size, 297);

        frame.delete();
        trajectory.close();
        assert.doesNotThrow(() => trajectory.remove());
        assert.doesNotThrow(() => trajectory.remove());
    });
});

describe('MemoryReader with CIF files', () => {
    before((done) => {
        ready(() => {
            setupDataFiles()
                .then(() => done())
                .catch((error) => done(error));
        });
    });

    // CIF and mmCIF, plain and compressed: the format is detected from the content
    const files = ['cif.cif', 'mmcif.cif', 'mmcif.cif.gz', 'mmcif.cif.bz2', 'mmcif.cif.xz'];
    for (const name of files) {
        it(`reads the frame of ${name} without a format`, () => {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
            const content = FS.readFile(path.join(DATA_ROOT, name), { encoding: 'binary' });

            const trajectory = new MemoryReader(content, '', name);
            const frame = new Frame();
            trajectory.read(frame);
            assert.equal(frame.size, 2);

            frame.delete();
            trajectory.close();
        });
    }
});

describe('MemoryReader edge cases', () => {
    before((done) => {
        ready(() => {
            setupDataFiles()
                .then(() => done())
                .catch((error) => done(error));
        });
    });

    it('fails to read data which is not in the format, and keeps working', () => {
        const garbage = new TextEncoder().encode('abc\n');
        assert.throws(() => {
            const trajectory = new MemoryReader(garbage, 'XYZ');
            const frame = new Frame();
            try {
                trajectory.read(frame);
            } finally {
                frame.delete();
                trajectory.close();
            }
        }, 'could not read the number of atoms for XYZ format');

        // the next readers work normally
        const reader = new MemoryReader(TEST_XYZ_DATA, 'XYZ');
        const frame = new Frame();
        reader.read(frame);
        assert.equal(frame.size, 3);
        frame.delete();
        reader.close();

        const trajectory = new Trajectory(path.join(DATA_ROOT, 'water.xyz'));
        assert.equal(trajectory.size, 100);
        trajectory.close();
    });

    it('reads empty data with a format: no frames, and reading fails', () => {
        const trajectory = new MemoryReader(new Uint8Array(0), 'XYZ');
        assert.equal(trajectory.size, 0);

        const frame = new Frame();
        assert.throws(() => trajectory.read(frame), 'it does not contain any frames');
        frame.delete();
        trajectory.close();
    });

    it('fails to read after close()', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, 'XYZ');
        const frame = new Frame();
        trajectory.close();

        assert.throwWith(
            () => trajectory.read(frame),
            'trying to access an object after calling delete()'
        );
        frame.delete();
    });

    it('keeps its data when the WASM heap grows', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, 'XYZ');

        // allocating more than the heap holds makes it grow
        const big = lib._malloc(lib.HEAPU8.length);
        lib._free(big);

        const frame = new Frame();
        trajectory.read(frame);
        assert.equal(frame.size, 3);
        frame.delete();

        assert.equal(
            new TextDecoder().decode(trajectory.asUint8Array()),
            new TextDecoder().decode(TEST_XYZ_DATA)
        );
        trajectory.close();
    });

    it('copies a view of the WASM heap when the heap grows during the copy', () => {
        // growing the heap once, then taking all but 4 MiB of it in one block: the
        // copy of the block needs more than the 4 MiB left, so the heap must grow
        // while the reader is created
        lib._free(lib._malloc(lib.HEAPU8.length));
        const size = lib.HEAPU8.length - 4 * 1024 * 1024;
        const ptr = lib._malloc(size);
        lib.HEAPU8.set(paddedXyz(TEST_XYZ_DATA, size), ptr);
        const view = lib.HEAPU8.subarray(ptr, ptr + size);
        const before = lib.HEAPU8.buffer;

        const trajectory = new MemoryReader(view, 'XYZ');
        assert.notStrictEqual(lib.HEAPU8.buffer, before, 'the heap did not grow');

        const frame = new Frame();
        trajectory.read(frame);
        assert.equal(frame.size, 3);
        assert.arrayEqual(frame.positions[1], [0, 0, -1], 1e-6);

        frame.delete();
        trajectory.close();
        lib._free(ptr);
    });

    it('reads data which is a view of the WASM heap, when the heap grows', () => {
        const ptr = lib._malloc(TEST_XYZ_DATA.length);
        lib.HEAPU8.set(TEST_XYZ_DATA, ptr);
        const view = lib.HEAPU8.subarray(ptr, ptr + TEST_XYZ_DATA.length);

        const trajectory = new MemoryReader(view, 'XYZ');
        lib._free(ptr);

        // grow the heap while the trajectory is open, which detaches `view`
        const big = lib._malloc(lib.HEAPU8.length);

        const frame = new Frame();
        trajectory.read(frame);
        assert.equal(frame.size, 3);
        assert.arrayEqual(frame.positions[1], [0, 0, -1], 1e-6);

        frame.delete();
        trajectory.close();
        lib._free(big);
    });
});

let EXAMPLE_FRAME: Frame;
const EXPECTED_XYZ = `2
Properties=species:S:1:pos:R:3
C 1 2 3
C 5 6 7
`;

describe('MemoryWriter', () => {
    before((done) => {
        ready(() => {
            EXAMPLE_FRAME = new Frame();
            const atom = new Atom('C');
            EXAMPLE_FRAME.addAtom(atom, [1, 2, 3]);
            EXAMPLE_FRAME.addAtom(atom, [5, 6, 7]);
            atom.delete();

            done();
        });
    });

    after(() => EXAMPLE_FRAME.delete());

    it('works with a format', () => {
        const trajectory = new MemoryWriter('XYZ');

        trajectory.write(EXAMPLE_FRAME);
        trajectory.close();

        const data = new TextDecoder().decode(trajectory.asUint8Array());
        assert.equal(data, EXPECTED_XYZ);

        trajectory.remove();
    });

    it('works with a path', () => {
        const trajectory = new MemoryWriter('', 'test.xyz');
        const path = trajectory.path;

        trajectory.write(EXAMPLE_FRAME);
        trajectory.close();

        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
        const content = FS.readFile(path, { encoding: 'binary' });
        const data = new TextDecoder().decode(content);
        assert.equal(data, EXPECTED_XYZ);

        trajectory.remove();
    });

    it('works with both', () => {
        const trajectory = new MemoryWriter('XYZ', 'test.unknown');
        const path = trajectory.path;

        trajectory.write(EXAMPLE_FRAME);
        trajectory.close();

        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
        const content = FS.readFile(path, { encoding: 'binary' });
        const data = new TextDecoder().decode(content);
        assert.equal(data, EXPECTED_XYZ);

        trajectory.remove();
    });

    it('fails without format & path', () => {
        assert.throwWith(
            () => new MemoryWriter(''),
            'Either format or filename is required to create a MemoryWriter'
        );
    });
});
