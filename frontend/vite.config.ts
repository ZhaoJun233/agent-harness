import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * 仅在本地 vite dev 服务态注入控制面开发令牌到页面内存对象，严禁落盘且不进入生产构建。
 */
function lockbayDevAuthPlugin(): Plugin {
  return {
    name: "lockbay-dev-auth",
    apply: "serve",
    transformIndexHtml(html) {
      const token = process.env.LOCKBAY_DEV_TOKEN?.trim();
      if (!token) return html;
      const serialized = JSON.stringify({ token, managedByShell: false });
      return {
        html,
        tags: [
          {
            tag: "script",
            injectTo: "head-prepend",
            children: `window.__LOCKBAY_AUTH__ = Object.freeze(${serialized});`,
          },
        ],
      };
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), lockbayDevAuthPlugin()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          xterm: ["@xterm/xterm", "@xterm/addon-fit"],
          react: ["react", "react-dom"],
          zod: ["zod"],
        },
      },
    },
  },
});
