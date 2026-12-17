const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
    {
        // the built bundle, and vendored third-party code (the videojs-xr fork)
        ignores: ['dist/', 'dependencies/videojs-xr/']
    },
    js.configs.recommended,
    {
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: {
                ...globals.browser,
                Atomics: 'readonly',
                SharedArrayBuffer: 'readonly'
            }
        },
        rules: {
            // eslint 8's default, kept: a caught error is often ignored on
            // purpose (a best-effort call that may throw), and eslint 9
            // started reporting the unused binding
            'no-unused-vars': ['error', { caughtErrors: 'none' }]
        }
    },
    {
        // run by Node, not bundled
        files: ['eslint.config.js', 'webpack.config.js'],
        languageOptions: {
            sourceType: 'commonjs',
            globals: globals.node
        }
    },
    {
        // unit tests, run by node --test
        files: ['test/**/*.mjs'],
        languageOptions: {
            globals: globals.node
        }
    }
];
