import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  build: {
    target: ['safari15', 'chrome105'],
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Keep startup modules together without pulling in either editing engine.
          groups: [
            { name: 'startup', tags: ['$initial'] },
            { name: 'codemirror', test: /[/\\]@codemirror[/\\](state|view)[/\\]/ },
            { name: 'prosemirror', test: /[/\\]node_modules[/\\]prosemirror-/ },
          ],
        },
      },
    },
  },
});
