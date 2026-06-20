import { defineConfig } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';

export default defineConfig({
  root: 'public',
  plugins: [
    viteStaticCopy({
      targets: [
        {
          src: 'js/*',  // Relative to root (public)
          dest: 'js'
        },
        {
          src: '*.png',
          dest: '.'
        },
        {
          src: 'logo.svg',
          dest: '.'
        },
        {
          src: 'manifest.json',
          dest: '.'
        },
        {
          src: 'service-worker.js',
          dest: '.'
        }
      ]
    }),
    {
      name: 'html-transform',
      transformIndexHtml(html) {
        return html
          .replace(/%VITE_API_BASE_URL%/g, process.env.VITE_API_BASE_URL || '')
          .replace(/%VITE_TURNSTILE_SITE_KEY%/g, process.env.VITE_TURNSTILE_SITE_KEY || '');
      }
    }
  ],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: './public/index.html'
      }
    }
  },
  server: {
    port: 3000,
    hmr: {
      overlay: false
    },
    proxy: {
      '/api': {
        target: 'http://localhost:8788',
        changeOrigin: true
      }
    }
  },
  define: {
    '__VITE_API_BASE_URL__': JSON.stringify(process.env.VITE_API_BASE_URL || ''),
    '__VITE_TURNSTILE_SITE_KEY__': JSON.stringify(process.env.VITE_TURNSTILE_SITE_KEY || '')
  }
});
