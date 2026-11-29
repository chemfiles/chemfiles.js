// Shared by scripts/generate-large-trajectory.ts, tests/large.ts and
// karma.conf.ts. Large files are opt-in (see tests/large.ts), they are not
// part of the regular test suite.

export interface LargeFileSpec {
    // file name inside CHEMFILES_LARGE_DIR
    name: string;
    format: string;
    natoms: number;
    nframes: number;
    // the file must be at least this large, to really test offsets beyond 2 GB
    // or 4 GB
    minBytes: number;
    // allowed difference between the read and the expected positions, in Angstrom
    tolerance: number;
}

export const LARGE_FILES: LargeFileSpec[] = [
    {
        format: 'XTC',
        // about 236 kB per frame, 18500 frames are about 4.4 GB
        minBytes: 2 ** 32,
        name: 'large.xtc',
        natoms: 100000,
        nframes: 18500,
        tolerance: 1e-2,
    },
    {
        format: 'DCD',
        // about 1.2 MB per frame, 3700 frames are about 4.4 GB
        minBytes: 2 ** 32,
        name: 'large.dcd',
        natoms: 100000,
        nframes: 3700,
        tolerance: 1e-3,
    },
];

/**
 * Deterministic positions (in Angstrom) of `atom` in `frame`. The values are
 * chosen so that XTC compression (1e-3 nm precision) reproduces them within
 * about 5e-3 Angstrom.
 */
export function positionAt(frame: number, atom: number): [number, number, number] {
    return [
        (atom % 1000) * 0.1 + frame * 1e-3,
        Math.floor(atom / 1000) * 0.1,
        (frame % 100) * 0.01,
    ];
}
