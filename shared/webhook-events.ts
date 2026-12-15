/*
 * Ereignisse, die ein Webhook melden kann (docs/api.md#webhooks); dokument.workflow löst ein Workflow aus (Aktion
 * „Webhook“, server/workflows/), die Nachricht nennt ihn. Server und Oberfläche nehmen die Liste von hier.
 */
export const WEBHOOK_EVENTS = [
  "dokument.aufgenommen",
  "dokument.eingeordnet",
  "dokument.geloescht",
  "dokument.workflow",
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
