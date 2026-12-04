import { lingui } from '@lingui/vite-plugin';
import babel from '@rolldown/plugin-babel';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * The api the dev server proxies `/api` and `/mcp` to: `GITAUDIENCE_DEV_API_URL`
 * if set, else `http://localhost:${DEV_API_PORT}` (default `3000`). The browser
 * must open the console at the origin of `PUBLIC_URL` of that api (matching
 * `DEV_CONSOLE_PORT`, e.g. `http://localhost:56173` in `.env.example`): the api
 * refuses writes of another origin (`forbidden_origin`, fiche 04), and its links
 * and commands use `PUBLIC_URL`.
 */
function devApiUrl(value: string | undefined, apiPort: string | undefined): string {
  if (value === undefined || value === '') {
    if (apiPort !== undefined && apiPort !== '') {
      const parsed = Number(apiPort);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
        throw new Error(`DEV_API_PORT must be a TCP port (1..65535), not "${apiPort}"`);
      }
      return `http://localhost:${parsed}`;
    }
    return 'http://localhost:3000';
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`GITAUDIENCE_DEV_API_URL must be an http or https URL, not "${value}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`GITAUDIENCE_DEV_API_URL must be an http or https URL, not "${value}"`);
  }
  return url.origin;
}

function devConsolePort(value: string | undefined): number {
  if (value === undefined || value === '') return 5173;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error(`DEV_CONSOLE_PORT must be a TCP port (1..65535), not "${value}"`);
  }
  return parsed;
}

const api = devApiUrl(process.env.GITAUDIENCE_DEV_API_URL, process.env.DEV_API_PORT);
const port = devConsolePort(process.env.DEV_CONSOLE_PORT);

export default defineConfig({
  plugins: [react(), babel({ plugins: ['@lingui/babel-plugin-lingui-macro'] }), lingui(), tailwindcss()],
  resolve: { conditions: ['gitaudience-source'] },
  server: { port, proxy: { '/api': api, '/mcp': api } },
});
