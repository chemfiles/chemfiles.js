import { Atom, BondOrder, Frame, Residue, Topology, lib, ready, version } from 'chemfiles';
import { assert, disableWarnings } from './utils';

describe('Topology', () => {
    before((done) => {
        ready(() => done());
    });

    it('can be cloned', () => {
        const topology = new Topology();
        const copy = Topology.clone(topology);

        assert.equal(topology.size, 0);
        assert.equal(copy.size, 0);

        topology.resize(4);
        assert.equal(topology.size, 4);
        assert.equal(copy.size, 0);

        topology.delete();
        copy.delete();
    });

    it('contains atoms', () => {
        const topology = new Topology();

        assert.equal(topology.size, 0);

        let atom = new Atom('Na');
        topology.addAtom(atom);
        atom.delete();

        atom = new Atom('O');
        topology.addAtom(atom);
        atom.delete();

        assert.equal(topology.size, 2);

        atom = topology.atom(0);
        assert.equal(atom.name, 'Na');
        atom.delete();

        atom = topology.atom(1);
        assert.equal(atom.name, 'O');
        atom.delete();

        topology.resize(12);
        assert.equal(topology.size, 12);
        atom = topology.atom(8);
        assert.equal(atom.name, '');
        atom.delete();

        topology.remove(1);
        assert.equal(topology.size, 11);
        atom = topology.atom(0);
        assert.equal(atom.name, 'Na');
        atom.delete();

        atom = topology.atom(1);
        assert.equal(atom.name, '');
        atom.delete();

        disableWarnings(() => {
            assert.throw(() => topology.atom(70));
        });

        topology.delete();
    });

    it('contains bonds/angles/dihedrals', () => {
        const topology = new Topology();
        topology.resize(4);

        topology.addBond(0, 1);
        topology.addBond(1, 2);
        topology.addBond(2, 3, BondOrder.Triple);

        assert.deepEqual(topology.bonds, [
            [0, 1],
            [1, 2],
            [2, 3],
        ]);
        assert.deepEqual(topology.angles, [
            [0, 1, 2],
            [1, 2, 3],
        ]);
        assert.deepEqual(topology.dihedrals, [[0, 1, 2, 3]]);
        assert.deepEqual(topology.bondOrders, [
            BondOrder.Unknown,
            BondOrder.Unknown,
            BondOrder.Triple,
        ]);
        assert.deepEqual(topology.bondOrder(0, 1), BondOrder.Unknown);
        assert.deepEqual(topology.bondOrder(2, 3), BondOrder.Triple);

        topology.removeBond(2, 3);

        assert.deepEqual(topology.bonds, [
            [0, 1],
            [1, 2],
        ]);
        assert.deepEqual(topology.angles, [[0, 1, 2]]);
        assert.deepEqual(topology.dihedrals, []);

        topology.addBond(1, 3);
        assert.deepEqual(topology.impropers, [[0, 1, 2, 3]]);

        topology.clearBonds();
        assert.deepEqual(topology.bonds, []);

        topology.delete();
    });

    it('can get bonds/angles/dihedrals in large topologies', () => {
        const topology = new Topology();
        topology.resize(200000);
        for (let i = 0; i < 199999; i++) {
            topology.addBond(i, i + 1);
        }

        assert.equal(topology.bonds.length, 199999);
        assert.equal(topology.angles.length, 199998);
        assert.equal(topology.dihedrals.length, 199997);
        assert.equal(topology.bondOrders.length, 199999);

        topology.delete();
    });

    it('contains residues', () => {
        const topology = new Topology();
        topology.resize(7);

        assert.equal(topology.residuesCount, 0);

        let residue = new Residue('foo');
        residue.addAtom(0);
        topology.addResidue(residue);
        residue.delete();

        residue = new Residue('bar');
        residue.addAtom(2);
        residue.addAtom(5);
        residue.addAtom(6);
        topology.addResidue(residue);
        residue.delete();

        assert.equal(topology.residuesCount, 2);

        const first = topology.residue(0);
        assert.equal(first.name, 'foo');

        const second = topology.residueForAtom(5);
        if (second === undefined) {
            throw Error('expected topology.residueForAtom(5) to exists');
        }
        assert.equal(second.name, 'bar');

        assert.equal(topology.residuesLinked(first, second), false);
        topology.addBond(0, 2);
        assert.equal(topology.residuesLinked(first, second), true);

        disableWarnings(() => {
            assert.throwWith(
                () => topology.residue(70),
                'residue index out of bounds in topology: we have 2 residues, but the index is 70'
            );
        });

        assert.throwWith(() => first.addAtom(0), 'this Residue can not be modified');

        assert.equal(topology.residueForAtom(1), undefined);

        first.delete();
        second.delete();
        topology.delete();
    });

    it('can get all atom names and types', () => {
        const topology = new Topology();
        assert.deepEqual(topology.atomNames(), []);
        assert.deepEqual(topology.atomTypes(), []);

        let atom = new Atom('H1', 'H');
        topology.addAtom(atom);
        atom.delete();

        atom = new Atom('O2', 'Ow');
        topology.addAtom(atom);
        atom.delete();

        atom = new Atom('C3');
        topology.addAtom(atom);
        atom.delete();

        assert.deepEqual(topology.atomNames(), ['H1', 'O2', 'C3']);
        assert.deepEqual(topology.atomTypes(), ['H', 'Ow', 'C3']);

        topology.delete();
    });

    it('can get atom names and types from the const topology of a frame', () => {
        const frame = new Frame();
        const atom = new Atom('Fe-3', 'Fe');
        frame.addAtom(atom, [0, 0, 0]);
        frame.addAtom(atom, [1, 0, 0]);
        atom.delete();

        const topology = frame.topology();
        assert.deepEqual(topology.atomNames(), ['Fe-3', 'Fe-3']);
        assert.deepEqual(topology.atomTypes(), ['Fe', 'Fe']);

        topology.delete();
        frame.delete();
    });

    it('can get atom names and types in large topologies', () => {
        const topology = new Topology();
        topology.resize(20000);

        const names = topology.atomNames();
        assert.equal(names.length, 20000);
        assert.equal(names[0], '');
        assert.equal(names[19999], '');

        const types = topology.atomTypes();
        assert.equal(types.length, 20000);

        topology.delete();
    });

    it('can get atom names larger than the WASM stack', () => {
        // a 6 MiB name does not fit on the 5 MiB WASM stack, and `new Atom(name)`
        // stores the name on the stack, so the name is set through the heap
        const longName = 'x'.repeat(6 * 1024 * 1024);
        const versionBefore = version();
        const stackBefore = lib.stackSave();

        const topology = new Topology();
        for (let run = 0; run < 2; run++) {
            const atom = new Atom('placeholder');
            const bytes = 4 * longName.length + 1;
            const buffer = lib._malloc(bytes) as Parameters<typeof lib._chfl_atom_set_name>[1];
            lib.stringToUTF8(longName, buffer, bytes);
            const status = lib._chfl_atom_set_name(atom.ptr, buffer);
            lib._free(buffer);
            assert.equal(status, 0);
            topology.addAtom(atom);
            atom.delete();

            const short = new Atom('O', 'O');
            topology.addAtom(short);
            short.delete();

            const names = topology.atomNames();
            assert.equal(names.length, 2 * (run + 1));
            assert.ok(names[2 * run] === longName, 'long atom name is read back in full');
            assert.equal(names[2 * run + 1], 'O');

            const types = topology.atomTypes();
            assert.equal(types.length, 2 * (run + 1));
            assert.equal(types[2 * run + 1], 'O');

            assert.equal(version(), versionBefore);
            assert.equal(lib.stackSave(), stackBefore);
        }

        topology.delete();
    });
});
