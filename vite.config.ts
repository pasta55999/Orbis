import { defineConfig } from "vite";

const proxy = {
  "/api/history": "http://127.0.0.1:8787",
  "/api/stream": { target: "ws://127.0.0.1:8787", ws: true },
};

export default defineConfig({
  base: "./",
  define: {
    __ORBIS_STATIC_DEMO__: JSON.stringify(process.env.ORBIS_STATIC_DEMO === "1"),
  },
  server: { proxy },
  preview: { proxy },
});
