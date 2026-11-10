import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { fileURLToPath } from "node:url";

// FT_HTTPS=1（npm run dev:phone）時用自簽憑證開 HTTPS：手機瀏覽器只有在 HTTPS 下才允許網頁開相機（驗票掃碼）
const https = process.env.FT_HTTPS === "1";
const PASS = process.env.PASS_SERVICE_PORT || 8787;
const AI = process.env.AI_SERVICE_PORT || 8100;

// .env 放在專案根目錄（fairticket/），只有 VITE_ 開頭的變數會進前端
export default defineConfig({
  plugins: [react(), ...(https ? [basicSsl()] : [])],
  envDir: fileURLToPath(new URL("..", import.meta.url)),
  // 大型套件分開打包：更新程式時瀏覽器可以沿用快取
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          react: ["react", "react-dom", "react-router-dom"],
          ethers: ["ethers"],
          scanner: ["html5-qrcode"],
        },
      },
    },
  },
  server: {
    port: 5173,
    host: true,
    // 開發時前端只連這一個網址：/pass、/ai 轉發到兩個後端服務（手機不需要另外連 8787、8100，也沒有跨網域問題）
    proxy: {
      "/pass": { target: `http://127.0.0.1:${PASS}`, rewrite: (p) => p.replace(/^\/pass/, "") },
      "/ai": { target: `http://127.0.0.1:${AI}`, rewrite: (p) => p.replace(/^\/ai/, "") },
    },
  },
});
