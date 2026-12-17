import type {
  BackupRun,
  BackupState,
  DatabaseAccess,
  DatabaseProblem,
  Health,
  TablePrivileges,
} from "../../shared/api/health.ts";
import { aufruf } from "./api-aufruf.ts";

/* Stand des Betriebs (GET /api/betrieb): wirksame Rechte der Datenbankanmeldung und Stand der Sicherung (docs/betrieb.md) */

export type DatenbankProblem = DatabaseProblem;
export type TabellenRechte = TablePrivileges;
export type Datenbankzugriff = DatabaseAccess;
export type BackupLauf = BackupRun;
/** Stand der Sicherung aus dem Backup-Container (server/operations/backup.ts) */
export type BackupStand = BackupState;
export type Betriebsstand = Health;

export const standApi = {
  betrieb: () => aufruf<Betriebsstand>("/api/betrieb"),
};
