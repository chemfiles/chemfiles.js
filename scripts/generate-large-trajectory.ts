import fs from 'fs';
import path from 'path';

import { positionAt } from '../tests/large/spec';

// Write a large synthetic trajectory, to test reading files larger than 2 GB
// or 4 GB (see tests/large.ts). The positions are given by `positionAt`.
//
// usage: ts-node scripts/generate-large-trajectory.ts <format> <path> <natoms> <nframes>

const ROOT = path.join(__dirname, '..');

// eslint-disable-next-line @typescript-eslint/no-var-requires
const chemfiles = require(path.join(
    ROOT,
    'dist',
    'chemfiles.js'
)) as typeof import('../dist/chemfiles');

function usage(): never {
    // eslint-disable-next-line no-console
    console.error('usage: generate-large-trajectory.ts <format> <path> <natoms> <nframes>');
    process.exit(1);
}

function parseCount(value: string | undefined, name: string): number {
    const count = Number(value);
    if (value === undefined || !Number.isInteger(count) || count <= 0) {
        // eslint-disable-next-line no-console
        console.error(`${name} must be a positive integer, got '${String(value)}'`);
        process.exit(1);
    }
    return count;
}

async function main(): Promise<void> {
    const [format, file, natomsArg, nframesArg] = process.argv.slice(2);
    if (format === undefined || file === undefined) {
        usage();
    }
    const natoms = parseCount(natomsArg, 'natoms');
    const nframes = parseCount(nframesArg, 'nframes');

    await chemfiles.ready();

    const start = Date.now();
    const trajectory = new chemfiles.Trajectory(file, 'w', format);
    const frame = new chemfiles.Frame();
    frame.resize(natoms);
    const cell = new chemfiles.UnitCell([100, 100, 100]);
    frame.setCell(cell);
    cell.delete();

    for (let k = 0; k < nframes; k++) {
        // the view must be obtained again for each frame
        const positions = frame.positions.asFloat64Array();
        for (let i = 0; i < natoms; i++) {
            const [x, y, z] = positionAt(k, i);
            positions[3 * i] = x;
            positions[3 * i + 1] = y;
            positions[3 * i + 2] = z;
        }
        trajectory.write(frame);

        if ((k + 1) % 500 === 0) {
            // eslint-disable-next-line no-console
            console.log(
                `  wrote ${k + 1}/${nframes} frames (${((Date.now() - start) / 1000).toFixed(1)} s)`
            );
        }
    }

    trajectory.close();
    frame.delete();

    const seconds = (Date.now() - start) / 1000;
    const bytes = fs.statSync(file).size;
    // eslint-disable-next-line no-console
    console.log(`wrote ${file}: ${format}, ${natoms} atoms, ${nframes} frames`);
    // eslint-disable-next-line no-console
    console.log(`  ${bytes} bytes (${(bytes / 2 ** 30).toFixed(3)} GiB), ${seconds.toFixed(1)} s`);
}

main().catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.error(error);
    process.exit(1);
});
