import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { manifest } from '../../scripts/bench/protocol.mjs';

// Vite 开发与构建配置：代理后端 API 与 WebSocket 至内核服务 3001 端口
export default defineConfig({
  plugins: [react()],
  define: { __AF_BENCH_MANIFEST__: JSON.stringify(manifest) },
  server: {
    port: 5173,
    strictPort: true,
    host: '127.0.0.1',
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://127.0.0.1:3001',
        ws: true,
        changeOrigin: true,
      },
    },
  },
});
