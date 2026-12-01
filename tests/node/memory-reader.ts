import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { Frame, MemoryReader, lib, ready } from 'chemfiles';

import { DATA_ROOT, MMCIF_TEXT, paddedXyz } from '../data';
import { assert } from '../utils';

const ROOT = path.join(__dirname, '..', '..');
const DIST = path.join(ROOT, 'dist', 'chemfiles.js');

// Each scenario runs in a new node process: chemfiles uses `os.tmpdir()` for its
// temporary files, and the process gets a temporary directory of its own (TMPDIR),
// which is empty when the scenario starts. Only the scenario's own files are
// listed, so the checks do not depend on other processes.
const PRELUDE = `
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const c = require(DIST);
const list = () => fs.readdirSync(TMP).sort();
const xyz = new TextEncoder().encode("3\\n\\nC 0 0 0\\nO 0 0 -1\\nO 0 0 1\\n");
const frames = (trajectory) => {
  const frame = new c.Frame();
  try {
    trajectory.read(frame);
    return frame.size;
  } finally {
    frame.delete();
  }
};
c.ready().then(() => {
  const result = {};
`;

const EPILOGUE = `
  console.log(JSON.stringify(result));
});
`;

type Result = { [key: string]: unknown };

// Run `body` in a new node process, in `cwd`, and return the `result` it sets.
function runScenario(body: string, cwd: string): Result {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chemfiles-test-'));
    try {
        const script = [
            `const DIST = ${JSON.stringify(DIST)};`,
            `const TMP = ${JSON.stringify(tmp)};`,
            `const DATA = ${JSON.stringify(DATA_ROOT)};`,
            `const MMCIF = ${JSON.stringify(MMCIF_TEXT)};`,
            PRELUDE,
            body,
            EPILOGUE,
        ].join('\n');

        // the child uses `tmp` as its temporary directory on every platform; the
        // timeout makes a stuck child fail the test instead of hanging it
        const child = spawnSync(process.execPath, ['-e', script], {
            cwd,
            encoding: 'utf8',
            env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp },
            timeout: 60000,
        });
        if (child.error !== undefined) {
            throw child.error;
        }
        assert.equal(child.status, 0, child.stderr);

        const lines = child.stdout.trim().split('\n');
        return JSON.parse(lines[lines.length - 1]) as Result;
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

// a directory which is the working directory of the scenario
function newWorkingDirectory(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'chemfiles-test-cwd-'));
}

describe('MemoryReader with a Buffer on the WASM heap (node)', () => {
    before((done) => {
        ready(() => done());
    });

    it('copies a Buffer view of the WASM heap when the heap grows during the copy', () => {
        // see the same test in tests/browser.ts: the block takes all but 4 MiB of the heap
        lib._free(lib._malloc(lib.HEAPU8.length));
        const size = lib.HEAPU8.length - 4 * 1024 * 1024;
        const ptr = lib._malloc(size);
        const xyz = new TextEncoder().encode('3\n\nC 0 0 0\nO 0 0 -1\nO 0 0 1\n');
        lib.HEAPU8.set(paddedXyz(xyz, size), ptr);
        // `Buffer.from` shares the memory of the heap: the copy must not alias it
        const view = Buffer.from(lib.HEAPU8.buffer, ptr, size);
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
});

describe('MemoryReader temporary files (node)', () => {
    it('writes nothing to disk for a format with in-memory I/O, even with a filename', () => {
        const cwd = newWorkingDirectory();
        try {
            const result = runScenario(
                `
  const before = list();
  const trajectory = new c.MemoryReader(xyz, "", "leak-check.xyz");
  result.before = before;
  result.open = list();
  result.frames = frames(trajectory);
  trajectory.close();
  result.after = list();
`,
                cwd
            );

            assert.deepEqual(result.before, []);
            assert.deepEqual(result.open, []);
            assert.equal(result.frames, 3);
            assert.deepEqual(result.after, []);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    it('uses the in-memory reader for spaced formats and compressed formats', () => {
        const cwd = newWorkingDirectory();
        try {
            const result = runScenario(
                `
  const spaced = new c.MemoryReader(xyz, " XYZ ");
  result.spacedOpen = list();
  result.spacedFrames = frames(spaced);
  spaced.close();

  const compressed = new c.MemoryReader(new Uint8Array(zlib.gzipSync(xyz)), "XYZ/GZ");
  result.gzOpen = list();
  result.gzFrames = frames(compressed);
  compressed.close();

  result.after = list();
`,
                cwd
            );

            assert.deepEqual(result.spacedOpen, []);
            assert.equal(result.spacedFrames, 3);
            assert.deepEqual(result.gzOpen, []);
            assert.equal(result.gzFrames, 3);
            assert.deepEqual(result.after, []);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    it('uses one private directory for TRR, and removes it on close', () => {
        const cwd = newWorkingDirectory();
        try {
            const result = runScenario(
                `
  const trr = new Uint8Array(fs.readFileSync(path.join(DATA, "water.trr")));
  const trajectory = new c.MemoryReader(trr, "TRR", "water.trr");
  result.open = list();
  result.sizes = list().map((dir) =>
    fs.readdirSync(path.join(TMP, dir)).map((file) => fs.statSync(path.join(TMP, dir, file)).size)
  );
  result.size = trajectory.size;
  result.frames = frames(trajectory);
  trajectory.close();
  result.after = list();
  trajectory.remove();
  trajectory.remove();
  result.afterRemove = list();
`,
                cwd
            );

            const open = result.open as string[];
            assert.lengthOf(open, 1);
            assert.isTrue(open[0].indexOf('chemfiles-') === 0);
            // the file holds the whole water.trr file
            assert.deepEqual(result.sizes, [[fs.statSync(path.join(DATA_ROOT, 'water.trr')).size]]);
            assert.equal(result.size, 100);
            assert.equal(result.frames, 297);
            assert.deepEqual(result.after, []);
            assert.deepEqual(result.afterRemove, []);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    it('leaves nothing behind when the format is unknown', () => {
        const cwd = newWorkingDirectory();
        try {
            const result = runScenario(
                `
  let message = "";
  try {
    new c.MemoryReader(xyz, "NOPE");
  } catch (error) {
    message = error.message;
  }
  result.message = message;
  result.after = list();
`,
                cwd
            );

            assert.include(result.message as string, "can not find a format named 'NOPE'");
            assert.deepEqual(result.after, []);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    it('does not read a file in the working directory to guess the format of x.cif', () => {
        // a CIF file of the same name in the working directory: reading it would
        // make the mmCIF data below be read as CIF, with no frame
        const cwd = newWorkingDirectory();
        try {
            fs.writeFileSync(
                path.join(cwd, 'x.cif'),
                "data_x\n_symmetry_equiv_pos_as_xyz 'x,y,z'\n"
            );

            const result = runScenario(
                `
  const trajectory = new c.MemoryReader(new TextEncoder().encode(MMCIF), "", "x.cif");
  result.size = trajectory.size;
  result.frames = frames(trajectory);
  trajectory.close();
  result.after = list();
`,
                cwd
            );

            assert.equal(result.size, 1);
            assert.equal(result.frames, 2);
            assert.deepEqual(result.after, []);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });
});
