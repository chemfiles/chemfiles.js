import path from 'path';
import webpack from 'webpack';

import CopyPlugin from 'copy-webpack-plugin';

const defaultConfig: webpack.Configuration = {
    entry: {
        chemfiles: './src/index.ts',
    },
    mode: 'development',
    module: {
        rules: [
            { test: /\.ts?$/, loader: 'ts-loader', options: { configFile: 'tsconfig-build.json' } },
        ],
    },

    plugins: [
        // emscripten output uses `require('node:fs')` and friends, map them
        // to the plain module names so they go through `resolve.fallback`
        new webpack.NormalModuleReplacementPlugin(/^node:/, (resource: { request: string }) => {
            resource.request = resource.request.replace(/^node:/, '');
        }),
        new CopyPlugin({
            // copy src/libchemfiles/index.d.ts to dist/src/libchemfiles/index.d.ts
            // so that dts-bundle-generator can find it
            patterns: [{ from: 'src/libchemfiles/*.d.ts', to: '' }],
        }),
    ],

    resolve: {
        extensions: ['.js', '.ts'],
        fallback: {
            assert: false,
            crypto: false,
            fs: false,
            os: false,
            path: false,
            tty: false,
            util: false,
            vm: false,
        },
    },
};

const node: webpack.Configuration = {
    ...defaultConfig,
    output: {
        filename: '[name].js',
        library: 'chemfiles',
        libraryTarget: 'umd',
        path: path.resolve(__dirname, 'dist'),
    },
    target: 'node',
};

const web: webpack.Configuration = {
    ...defaultConfig,
    output: {
        filename: '[name].min.js',
        library: 'chemfiles',
        libraryTarget: 'umd',
        path: path.resolve(__dirname, 'dist'),
    },
    resolve: {
        ...defaultConfig.resolve,
        fallback: {
            ...defaultConfig.resolve?.fallback,
            // emscripten's PATH implementation uses the node path module
            path: require.resolve('path-browserify'),
        },
    },
    target: 'web',
};

const esm: webpack.Configuration = {
    ...web,
    // the ES module entry adds a default export (the namespace object) on top
    // of the named exports from src/index.ts
    entry: {
        chemfiles: './src/esm.ts',
    },
    experiments: {
        outputModule: true,
    },
    module: {
        rules: [
            {
                test: /\.ts?$/,
                loader: 'ts-loader',
                // ES module syntax is needed for webpack to emit real exports
                options: {
                    configFile: 'tsconfig-build.json',
                    compilerOptions: { module: 'esnext', moduleResolution: 'node' },
                },
            },
        ],
    },
    output: {
        filename: '[name].mjs',
        library: {
            type: 'module',
        },
        module: true,
        path: path.resolve(__dirname, 'dist'),
    },
};

module.exports = [node, web, esm];
