import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    // Backend mode: forward API calls to the NGINX load balancer from
    // backend/docker-compose.yml, so the browser stays on one origin (no CORS).
    // LB_PORT must match the one the compose stack was started with.
    proxy: { '/api': `http://localhost:${process.env.LB_PORT ?? 8080}` },
  },
});
