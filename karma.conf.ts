import { strict as assert } from 'assert';
import path from 'path';
import webpack from 'webpack';

import * as webpackConfig from './webpack.config';

const webpackWebConfig = (webpackConfig as any)[1];
assert(webpackWebConfig.target === 'web');

webpackWebConfig.output.filename = undefined;
webpackWebConfig.resolve.alias = {
    chemfiles: path.resolve(__dirname, 'dist/chemfiles.min.js'),
};

// allow tests to access path
webpackWebConfig.resolve.fallback.path = require.resolve('path-browserify');

module.exports = (config: any) => {
    config.set({
        autoWatch: false,
        browserNoActivityTimeout: 10000,
        concurrency: 1,
        client: {
            mocha: {
                timeout: 8000,
            },
        },
        exclude: ['tests/doc.ts'],
        files: [
            { pattern: 'tests/data/*', included: false, served: true },
            { pattern: 'tests/worker/*', included: false, served: true },
            { pattern: 'dist/*', included: false, served: true },
            'tests/*.ts',
        ],
        frameworks: ['webpack', 'mocha', 'detectBrowsers'],
        preprocessors: {
            'tests/*.ts': ['webpack'],
        },
        // module workers need a JavaScript MIME type for .mjs files
        mime: { 'text/javascript': ['mjs'] },
        reporters: ['progress'],
        singleRun: true,

        proxies: {
            '/base/tests/libchemfiles.wasm': '/base/lib/libchemfiles.wasm',
        },

        webpack: {
            ...webpackWebConfig,
            entry: undefined,
        },
        webpackMiddleware: {
            stats: 'errors-only',
        },

        detectBrowsers: {
            preferHeadless: true,
            usePhantomJS: false,
            postDetection: (list: string[]) => {
                const chrome = list.indexOf('ChromeHeadless');
                if (chrome !== -1) {
                    list[chrome] = 'ChromeHeadlessNoSandbox';
                }

                const chromium = list.indexOf('ChromiumHeadless');
                if (chromium !== -1) {
                    list[chromium] = 'ChromiumHeadlessNoSandbox';
                }

                // const safari = list.indexOf('Safari');
                // if (safari !== -1) {
                //     list[safari] = 'SafariNative';
                // }
                return list;
            },
        },

        customLaunchers: {
            ChromeHeadlessNoSandbox: {
                base: 'ChromeHeadless',
                flags: ['--no-sandbox'],
            },
            ChromiumHeadlessNoSandbox: {
                base: 'ChromiumHeadless',
                flags: ['--no-sandbox'],
            },
        },
    });
};
