import { describe, expect, it } from "vitest";
import { type CfbEntry, cfbFile } from "../test-cfb.ts";
import { detectMimeType, LEGACY_OFFICE_MIME_TYPES } from "./mime-type.ts";

const stream = (name: string, data?: Uint8Array): CfbEntry => ({ name, type: 2, data: data });
const directory = (name: string, children: CfbEntry[]): CfbEntry => ({ name, type: 1, children: children });

/** Ein eingebettetes Word-Dokument (OLE-Objekt) als Storage mit seinen Streams */
const embeddedWord = (name: string) =>
  directory(name, [stream("\u0001CompObj"), stream("WordDocument"), stream("1Table")]);

describe("Typ alter Office-Dateien", () => {
  it("erkennt Word, Excel und PowerPoint am Hauptstream unter der Wurzel", () => {
    expect(detectMimeType(cfbFile([stream("1Table"), stream("WordDocument")]))).toBe(LEGACY_OFFICE_MIME_TYPES.doc);
    expect(detectMimeType(cfbFile([stream("Workbook")]))).toBe(LEGACY_OFFICE_MIME_TYPES.xls);
    expect(detectMimeType(cfbFile([stream("Book")]))).toBe(LEGACY_OFFICE_MIME_TYPES.xls);
    expect(detectMimeType(cfbFile([stream("Current User"), stream("PowerPoint Document")]))).toBe(
      LEGACY_OFFICE_MIME_TYPES.ppt,
    );
    expect(detectMimeType(cfbFile([stream("EncryptedPackage")]))).toBe("application/octet-stream");
  });

  it("hält eine Excel-Datei mit eingebettetem Word-Dokument für Excel", () => {
    // [MS-XLS] 2.1.7.10: eingebettete Objekte liegen in Storages namens MBD…
    const xls = cfbFile([stream("Workbook"), embeddedWord("MBD0012AB34")]);
    expect(detectMimeType(xls)).toBe(LEGACY_OFFICE_MIME_TYPES.xls);
  });

  it("hält eine Outlook-Mail (.msg) nicht für Word oder Excel, auch mit Word-Anhang oder dem Wort im Text", () => {
    // [MS-OXMSG] 2.2.2: ein angehängtes Dokument liegt als Storage im Storage des Anhangs
    const withAttachment = cfbFile([
      stream("__substg1.0_0037001F", Buffer.from("Vertrag", "utf16le")),
      directory("__attach_version1.0_#00000000", [embeddedWord("__substg1.0_3701000D")]),
    ]);
    expect(detectMimeType(withAttachment)).toBe("application/octet-stream");
    const text = cfbFile([stream("__substg1.0_1000001F", Buffer.from("Anbei das Workbook für März", "utf16le"))]);
    expect(detectMimeType(text)).toBe("application/octet-stream");
  });
});
