import { execSync } from 'node:child_process';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

interface BuildManifest {
  buildId: string;
  commit: string;
  builtAt: string;
}

function resolveBuildManifest(): BuildManifest {
  let commit = (process.env.GITHUB_SHA || '').trim().slice(0, 7);
  if (!commit) {
    try {
      commit = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim();
    } catch {
      commit = 'local';
    }
  }
  const builtAt = new Date().toISOString();
  const explicitId = (process.env.VITE_BUILD_ID || '').trim();
  const buildId = explicitId || `${commit}-${Date.now().toString(36)}`;
  return { buildId, commit, builtAt };
}

function emitVersionManifestPlugin(manifest: BuildManifest): Plugin {
  return {
    name: 'emit-version-manifest',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      // Emit once on the main SPA bundle (skip Vite's secondary Web Worker sub-build).
      if (!('index.html' in bundle)) return;
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: `${JSON.stringify(manifest, null, 2)}\n`,
      });
    },
  };
}

const buildManifest = process.env.VITEST
  ? { buildId: 'test-build', commit: 'test', builtAt: '1970-01-01T00:00:00.000Z' }
  : resolveBuildManifest();

export default defineConfig(({ command }) => {
  const isBuild = command === 'build' && !process.env.VITEST;
  return {
    plugins: [react(), emitVersionManifestPlugin(buildManifest)],
    define: {
      __APP_BUILD_ID__: JSON.stringify(isBuild ? buildManifest.buildId : 'dev'),
      __APP_COMMIT__: JSON.stringify(isBuild ? buildManifest.commit : 'dev'),
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks: {
            'charts-vendor': ['lightweight-charts'],
            'react-vendor': ['react', 'react-dom', 'react-router-dom'],
            'state-vendor': ['zustand', 'decimal.js'],
          },
        },
      },
      chunkSizeWarningLimit: 600,
    },
    test: {
      setupFiles: ['./src/test/setup.ts'],
    },
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:8000',
          changeOrigin: true,
        },
        '/ws': {
          target: 'ws://127.0.0.1:8000',
          ws: true,
        },
      },
    },
  };
});
