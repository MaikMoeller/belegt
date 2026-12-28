import { createApp } from "./app.ts";
import type { AppEnvironment } from "./http/common.ts";

/** Alle registrierten Routen außer Middleware, als „METHODE /pfad“; für Tests, die jede Route einordnen */
export function registeredRoutes(): string[] {
  const environment = {
    db: {},
    speicher: {},
    auth: { options: { baseURL: "http://localhost:3000" }, handler: () => new Response() },
    // Mit Oberfläche, damit auch die Routen der statischen Auslieferung (server/http/static.ts) hier stehen
    frontendDirectory: "/gibt-es-nicht",
  } as unknown as AppEnvironment;
  const app = createApp(environment);
  return [...new Set(app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`))];
}
