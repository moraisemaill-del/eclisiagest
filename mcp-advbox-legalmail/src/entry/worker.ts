/**
 * Entrada para Cloudflare Workers.
 * Os segredos (ADVBOX_API_TOKEN, LEGALMAIL_API_KEY, MCP_ACCESS_KEYS) chegam em `env`.
 */
import type { EnvSource } from '../core/config.js';
import { createHttpApp, type HttpApp } from '../httpHandler.js';

// Um aplicativo por objeto `env` (um por isolate), para reaproveitar configuração,
// controle de ritmo e cache entre requisições.
const apps = new WeakMap<object, HttpApp>();

export default {
  async fetch(request: Request, env: EnvSource): Promise<Response> {
    let app = apps.get(env);
    if (!app) {
      app = createHttpApp(env);
      apps.set(env, app);
    }
    return app.handle(request);
  },
};
