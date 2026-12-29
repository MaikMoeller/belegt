import { PDFDocument, type PDFFont, rgb, StandardFonts } from "pdf-lib";
import type { DocumentEvidence } from "./document-evidence.ts";

const formatTime = (iso: string) =>
  new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" }).format(
    new Date(iso),
  );

const ACTION_LABELS: Record<string, string> = { INSERT: "angelegt", UPDATE: "geändert", DELETE: "entfernt" };

/** Nimmt nur Zeichen, die die Standardschrift (WinAnsi) kennt; alles andere wird ein Fragezeichen */
const printableText = (text: string) => text.replace(/[^\x20-\x7E\xA0-\xFF„“‚‘–—…€]/g, "?");

const RAND = 50;
const BREITE = 595 - 2 * RAND;

/** Bricht Text an Leerzeichen um, damit keine Zeile breiter ist als `breite`; ein zu langes Wort (Dateiname) mittendrin */
export function wrapText(text: string, font: PDFFont, size: number, breite = BREITE): string[] {
  const passt = (s: string) => font.widthOfTextAtSize(s, size) <= breite;
  const zeilen: string[] = [];
  /** Hängt an die letzte Zeile an, wenn es passt, sonst beginnt eine neue */
  const anfuegen = (teil: string, trenner: string) => {
    const zusammen = `${zeilen.at(-1) ?? ""}${trenner}${teil}`;
    if (zeilen.length && passt(zusammen)) zeilen[zeilen.length - 1] = zusammen;
    else zeilen.push(teil);
  };
  for (const wort of text.split(" ")) {
    if (passt(wort)) {
      anfuegen(wort, " ");
      continue;
    }
    zeilen.push("");
    for (const zeichen of wort) anfuegen(zeichen, "");
  }
  return zeilen;
}

/**
 * Der Nachweis als PDF auf einer oder mehreren A4-Seiten: Angaben zum Original, Hash, Siegel, Zeitstempel, Prüfung der
 * Kette und der Verlauf. Der Hash steht auch in den Stichwörtern des PDFs, damit ein Programm ihn findet
 */
export async function renderEvidencePdf(evidence: DocumentEvidence): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Nachweis ${evidence.dokument.dateiname ?? evidence.dokument.id}`);
  doc.setKeywords([evidence.dokument.sha256, `ASN ${evidence.dokument.asn}`]);
  doc.setProducer("Belegt");
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);
  let page = doc.addPage([595, 842]);
  let y = 790;
  const drawLine = (text: string, { font = regular, size = 10, spacing = 15, muted = false } = {}) => {
    const zeilen = wrapText(printableText(text), font, size);
    for (const [i, teil] of zeilen.entries()) {
      if (y < 60) {
        page = doc.addPage([595, 842]);
        y = 790;
      }
      page.drawText(teil, {
        x: RAND,
        y,
        size: size,
        font,
        color: muted ? rgb(0.35, 0.35, 0.4) : rgb(0, 0, 0),
      });
      y -= i < zeilen.length - 1 ? size * 1.25 : spacing;
    }
  };
  const addParagraphSpacing = () => {
    y -= 8;
  };

  drawLine("Nachweis über ein Original", { font: bold, size: 18, spacing: 26 });
  drawLine(`Erstellt am ${formatTime(new Date().toISOString())} von Belegt`, { muted: true });
  addParagraphSpacing();
  drawLine("Das Original", { font: bold, size: 12, spacing: 18 });
  drawLine(`Dateiname: ${evidence.dokument.dateiname ?? "-"}`);
  drawLine(`Archivnummer (ASN): ${evidence.dokument.asn}`);
  drawLine(
    `Eingegangen: ${formatTime(evidence.dokument.eingegangenAm)} (Eintrag Nr. ${evidence.eingangSeq} im Audit-Log)`,
  );
  drawLine(`Größe: ${evidence.dokument.groesse} Byte`);
  drawLine("SHA-256 des Originals:");
  drawLine(evidence.dokument.sha256, { font: mono, size: 9 });
  drawLine("Siegel der Zeile:");
  drawLine(evidence.siegel ?? "-", { font: mono, size: 9 });
  addParagraphSpacing();
  if (evidence.loeschung) {
    drawLine("Gelöscht", { font: bold, size: 12, spacing: 18 });
    drawLine(
      `Gelöscht am ${formatTime(evidence.loeschung.bestaetigtAm)} (Eintrag Nr. ${evidence.loeschung.seq} im Audit-Log), beantragt am ${formatTime(evidence.loeschung.beantragtAm)} von ${evidence.loeschung.beantragtVon}, bestätigt von ${evidence.loeschung.bestaetigtVon}.`,
    );
    drawLine("Das Original ist nicht mehr im Archiv; Hash, Siegel und Verlauf bleiben als Nachweis.");
    addParagraphSpacing();
  }
  drawLine("Was das belegt", { font: bold, size: 12, spacing: 18 });
  drawLine(
    evidence.zeitstempel
      ? `Zeitstempel: spätestens am ${formatTime(evidence.zeitstempel.zeit)} lag es so vor (${evidence.zeitstempel.dienst}, Nr. ${evidence.zeitstempel.seriennummer}, Kette bis Nr. ${evidence.zeitstempel.seq}).`
      : "Zeitstempel: noch keiner nach dem Eingang.",
  );
  drawLine(
    evidence.pruefung
      ? `Prüfung der Hash-Kette am ${formatTime(evidence.pruefung.geprueftAm)}: ${evidence.pruefung.ok ? "ohne Befund" : `${evidence.pruefung.befunde} Befunde`}.`
      : "Prüfung der Hash-Kette: noch keine.",
  );
  drawLine("Wer den SHA-256 einer Datei berechnet und er gleicht dem oben, hält dasselbe Original in der Hand.", {
    muted: true,
  });
  addParagraphSpacing();
  drawLine("Verlauf", { font: bold, size: 12, spacing: 18 });
  for (const e of evidence.ereignisse)
    drawLine(
      `Nr. ${e.seq}  ${formatTime(e.at)}  ${e.tabelle} ${ACTION_LABELS[e.aktion] ?? e.aktion}${e.detail ? `: ${e.detail}` : ""}  (${e.akteur ?? "-"})`,
      { size: 9, spacing: 13 },
    );
  return doc.save();
}
