import path from 'path';
import { execFileSync } from 'child_process';
import { assert } from '../utils';

type Chemfiles = typeof import('chemfiles');
// `default` is the namespace object, see src/esm.ts and scripts/build-node-esm.ts
type ChemfilesESM = Chemfiles & { default: Chemfiles };

// Load the ES module through a real dynamic import: ts-node compiles a literal
// `import()` to `require()` in CJS output, which would not test the ESM loader.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importESM = new Function('s', 'return import(s)') as (s: string) => Promise<ChemfilesESM>;

const ROOT = path.join(__dirname, '..', '..');

// The `require` used here goes through tsconfig-paths, which maps the bare
// `chemfiles` specifier to `dist/chemfiles`. That is the same file that the
// package exports resolve to, so the module cache is shared. The subprocess
// test below bypasses tsconfig-paths and uses plain node resolution.
describe('package entry points', () => {
    it('require and import share a single instance', async () => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const cjs = require('chemfiles') as Chemfiles;
        const esm = await importESM('chemfiles');
        assert.strictEqual(esm.Atom, cjs.Atom);
        assert.strictEqual(esm.Frame, cjs.Frame);
        assert.strictEqual(esm.Trajectory, cjs.Trajectory);
    });

    it('resolves the ES module through the exports map', () => {
        // plain node resolution, no tsconfig-paths: `import` and `require` of the
        // bare package name must give the same objects
        const script = `
            import('chemfiles').then((esm) => {
                const cjs = require('chemfiles');
                console.log(JSON.stringify({
                    same: esm.Atom === cjs.Atom,
                    hasDefault: esm.default !== undefined,
                }));
            });
        `;
        const out = execFileSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8' });
        assert.deepEqual(JSON.parse(out) as unknown, { same: true, hasDefault: true });
    });

    it('has a default export equal to the namespace object', async () => {
        const mod = await importESM('chemfiles');
        assert.strictEqual(mod.default.Atom, mod.Atom);
        assert.strictEqual(mod.default.Frame, mod.Frame);
        assert.strictEqual(mod.default.ready, mod.ready);
    });

    it('can be used after ready()', async () => {
        const mod = await importESM('chemfiles');
        await mod.ready();
        assert.isTrue(mod.version().startsWith('0.12'));
        const frame = new mod.Frame();
        assert.strictEqual(frame.size, 0);
        frame.delete();
    });

    it('exposes deep imports of dist files', () => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const resolved = require.resolve('chemfiles/dist/chemfiles.min.js');
        assert.strictEqual(resolved, path.join(ROOT, 'dist', 'chemfiles.min.js'));
    });
});
