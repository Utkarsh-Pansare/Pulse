import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitest/config';

const target = 'http://127.0.0.1:3000';

export default defineConfig(({ mode }) => {
  const lab = mode === 'lab';
  const demo = mode === 'demo';
  const standalone = lab || demo;
  return {
    plugins: [tailwindcss(), ...(standalone ? [{
      name: 'pulse-static-metadata',
      transformIndexHtml(html: string) {
        const title = lab ? 'Pulse Lab · Interactive uptime monitoring demo' : 'Pulse · Interactive monitoring demo';
        const description = lab ? 'Explore how Pulse schedules uptime checks, recovers from outages, and delivers simulated alerts.'
          : 'Explore a simulated monitoring dashboard, manage fictional endpoints, and follow an incident from outage to recovery.';
        return html.replace('<title>Pulse</title>', `<title>${title}</title>\n    <meta name="description" content="${description}" />`);
      },
    }] : [])],
    publicDir: standalone ? false : 'public',
    server: {
      host: 'localhost',
      port: 5173,
      strictPort: true,
      proxy: standalone ? undefined : { '/api': { target }, '/health': { target } },
    },
    test: { environment: 'jsdom' },
  };
});
