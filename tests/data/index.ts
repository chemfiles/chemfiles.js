/// <reference lib="dom" />

import { FS } from 'chemfiles';

async function addFileToMEMFS(path: string) {
    const response = await fetch(`base/tests/data/${path}`);
    const buffer = await response.arrayBuffer();
    const view = new Uint8Array(buffer);

    // eslint-disable-next-line
    FS.writeFile(`/tmp/${path}`, view);
}

const IS_NODE =
    typeof process === 'object' &&
    typeof process.versions === 'object' &&
    typeof process.versions.node === 'string';

// eslint-disable-next-line @typescript-eslint/no-empty-function
let setupDataFiles = async (): Promise<void> => {};

let DATA_ROOT: string;
if (IS_NODE) {
    DATA_ROOT = __dirname;
} else {
    DATA_ROOT = '/tmp';
    setupDataFiles = async (): Promise<void> => {
        await addFileToMEMFS('topology.xyz');
        await addFileToMEMFS('water.xyz');
        await addFileToMEMFS('water.trr');
        await addFileToMEMFS('cif.cif');
        await addFileToMEMFS('mmcif.cif');
        await addFileToMEMFS('mmcif.cif.gz');
        await addFileToMEMFS('mmcif.cif.bz2');
        await addFileToMEMFS('mmcif.cif.xz');
    };
}

// a small mmCIF file (two atoms, one frame), which chemfiles reads as mmCIF
// only: its tags are not the ones of CIF files
const MMCIF_TEXT = [
    'data_test',
    '_audit_conform.dict_name mmcif_pdbx.dic',
    '_cell.length_a 10.0',
    '_cell.length_b 10.0',
    '_cell.length_c 10.0',
    '_cell.angle_alpha 90',
    '_cell.angle_beta 90',
    '_cell.angle_gamma 90',
    'loop_',
    '_atom_site.id',
    '_atom_site.type_symbol',
    '_atom_site.label_atom_id',
    '_atom_site.label_comp_id',
    '_atom_site.label_asym_id',
    '_atom_site.label_seq_id',
    '_atom_site.Cartn_x',
    '_atom_site.Cartn_y',
    '_atom_site.Cartn_z',
    '1 C C ALA A 1 1.0 2.0 3.0',
    '2 O O ALA A 1 4.0 5.0 6.0',
    '',
].join('\n');

/**
 * The XYZ `data`, followed by newlines up to `size` bytes. Only the first frame
 * is read from the result, so the newlines are harmless.
 */
function paddedXyz(data: Uint8Array, size: number): Uint8Array {
    const result = new Uint8Array(size);
    result.set(data, 0);
    for (let i = data.length; i < size; i++) {
        result[i] = 10; // '\n'
    }
    return result;
}

export { DATA_ROOT, MMCIF_TEXT, paddedXyz, setupDataFiles };
