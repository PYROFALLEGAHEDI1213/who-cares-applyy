import js from '@eslint/js';
import prettier from 'eslint-config-prettier';

import globals from 'globals';

export default [
    { languageOptions: { globals: globals.browser } },
    { languageOptions: { globals: globals.node } },
    js.configs.recommended,
    prettier,
    {
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module'
        },
        ignores: ['node_modules/**']
    }
];
