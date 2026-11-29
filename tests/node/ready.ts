import { spawnSync } from 'child_process';
import path from 'path';
import { assert } from '../utils';

const ROOT = path.join(__dirname, '..', '..');
const DIST = path.join(ROOT, 'dist', 'chemfiles.js');

/**
 * Run `script` in a new node process, where chemfiles is not loaded yet. The
 * script can use `require`, and `DIST` is the path to the built bundle.
 */
function runFresh(script: string): { stdout: string; stderr: string; status: number | null } {
    const header = `const DIST = ${JSON.stringify(DIST)};\n`;
    const result = spawnSync(process.execPath, ['-e', header + script], {
        cwd: ROOT,
        encoding: 'utf8',
    });
    if (result.error !== undefined) {
        throw result.error;
    }
    return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

// The tests below run in a fresh process, where chemfiles is not loaded yet.
describe('ready() before chemfiles is loaded', () => {
    it('runs queued callbacks in order, logs failing ones, and resolves the promise', () => {
        const result = runFresh(`
            const { ready } = require(DIST);
            ready(() => { throw new Error('boom'); });
            ready(() => console.log('second'));
            ready().then(() => console.log('resolved'));
        `);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(result.stdout.trim().split('\n'), ['second', 'resolved']);
        assert.include(result.stderr, '[chemfiles] exception in ready() callback:');
        assert.include(result.stderr, 'boom');
    });

    // Shared body of the retry tests. `inject` defines `attempts` (the number of
    // instantiate calls) and `restore`, which undoes the injected failure.
    const retryScript = (inject: string): string => `
        const { ready, FS, version } = require(DIST);
        ${inject}
        let fsBeforeThrows = false;
        try { FS.readFile; } catch (e) { fsBeforeThrows = true; }
        ready().then(
            () => console.log(JSON.stringify({ firstRejected: false })),
            () => {
                restore();
                let fsThrows = false;
                try { FS.readFile; } catch (e) { fsThrows = true; }
                ready().then(() => console.log(JSON.stringify({
                    firstRejected: true,
                    fsBeforeThrows,
                    fsThrows,
                    attempts,
                    version: version(),
                })));
            }
        );
    `;

    function checkRetry(result: ReturnType<typeof runFresh>): void {
        assert.equal(result.status, 0, result.stderr);
        assert.include(result.stderr, 'failed to load WASM');
        const lines = result.stdout.trim().split('\n');
        const out = JSON.parse(lines[lines.length - 1]) as {
            firstRejected: boolean;
            fsBeforeThrows: boolean;
            fsThrows: boolean;
            attempts: number;
            version: string;
        };
        assert.isTrue(out.firstRejected, 'the first ready() did not reject');
        assert.isTrue(out.fsBeforeThrows, 'FS did not throw before loading');
        assert.isTrue(out.fsThrows, 'FS did not throw after the failed load');
        // the injected failure happened once, then the original was restored
        assert.equal(out.attempts, 1);
        assert.isTrue(out.version.startsWith('0.12'));
    }

    it('retries loading after WebAssembly.instantiate fails', () => {
        checkRetry(
            runFresh(
                retryScript(`
                    let attempts = 0;
                    const original = WebAssembly.instantiate;
                    WebAssembly.instantiate = function (...args) {
                        attempts++;
                        if (attempts === 1) {
                            return Promise.reject(new Error('injected failure'));
                        }
                        return original.apply(WebAssembly, args);
                    };
                    const restore = () => { WebAssembly.instantiate = original; };
                `)
            )
        );
    });
});
