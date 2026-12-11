import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5173,
  },
  build: {
    target: 'es2020',
    rollupOptions: {
      output: {
        /*
         * 把三方库拆成独立 chunk：
         * - three 体积最大，单独一个文件，版本不变时长期命中缓存；
         * - mediapipe 只在用户点击「手势」时才被动态 import，拆出来才不会进首包；
         * - qrcode 只在生成分享二维码时用到。
         */
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('three')) return 'three';
          if (id.includes('@mediapipe')) return 'mediapipe';
          if (id.includes('qrcode')) return 'qrcode';
          return undefined;
        },
      },
    },
  },
});
