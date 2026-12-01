import child_process from 'child_process';
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..');
const BUILDIR = path.join(ROOT, 'build');
const LIBDIR = path.join(ROOT, 'lib');

process.env.EM_NODE_JS = process.env.NODE;
delete process.env.NODE;

// cmake configure
fs.mkdirSync(BUILDIR, { recursive: true });
if (!fs.existsSync(path.join(BUILDIR, 'CMakeCache.txt'))) {
    child_process.execSync('emcmake cmake ..', { cwd: BUILDIR, stdio: 'inherit' });
}

// cmake build
child_process.execSync('cmake --build . --parallel', { cwd: BUILDIR, stdio: 'inherit' });

// eslint-disable-next-line no-console
console.log('\ncopying files to lib/ ...');

// copy important files to lib/ and edit them as needed
fs.mkdirSync(LIBDIR, { recursive: true });

// generate the SIZEOF_XXX constants in lib/wasm-sizes.ts
child_process.execSync('node sizeof.js', {
    cwd: BUILDIR,
    stdio: [0, fs.openSync(path.join(LIBDIR, 'wasm-sizes.ts'), 'w'), 'pipe'],
});

// small edits to the compiled code to allow access to NODERAWFS in node, while
// keeping the same file working in browsers (where the default in-memory
// filesystem is used instead). In browsers, `require("node:path")` is
// provided by path-browserify through webpack (see webpack.config.ts).
let content = fs.readFileSync(path.join(BUILDIR, 'libchemfiles.js'), { encoding: 'utf8' });
function patch(search: string, replace: string) {
    if (!content.includes(search)) {
        throw new Error(
            `could not find '${search}' in build/libchemfiles.js: the emscripten output changed, update scripts/build-libchemfiles.ts`
        );
    }
    content = content.replace(search, replace);
}

// remove the error when running outside of node
patch('throw new Error("NODERAWFS is currently only supported on Node.js environment.");', '');

// only replace the in-memory filesystem with NODERAWFS when running in node
const NODERAWFS_OVERRIDE = `for (const [key, value] of Object.entries(NODERAWFS)) {
  FS[key] = _wrapNodeError(value);
}

for (const [key, value] of Object.entries(NODERAWFS_stream_funcs)) {
  FS[key] = _wrapNodeStreamFunc(value, FS[key]);
}`;
patch(NODERAWFS_OVERRIDE, `if (ENVIRONMENT_IS_NODE) {\n${NODERAWFS_OVERRIDE}\n}`);

fs.writeFileSync(path.join(LIBDIR, 'libchemfiles.js'), content);

// eslint-disable-next-line no-console
console.log('done!');
