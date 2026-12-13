import { defineConfig } from '@vscode/test-cli';

// Use the installed Cursor. Default vscode-test downloads VS Code and looks
// for Contents/MacOS/Electron, which current builds no longer ship.
export default defineConfig({
    files: 'out/test/**/*.test.js',
    useInstallation: {
        fromPath: '/Applications/Cursor.app/Contents/MacOS/Cursor',
    },
});
