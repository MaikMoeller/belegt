import { type DocumentVisibility, isRestricted } from "../access/document-visibility.ts";
import { detectMimeType } from "../documents/mime-type.ts";
import { isMailArchive } from "../mail-archive.ts";

/** Ein ganzes Mailarchiv, das der Zugang nach dem Hochladen nicht sähe; er erfährt gleich, wer es aufnimmt */
export const isHiddenArchive = (sicht: DocumentVisibility | undefined, bytes: Uint8Array, dateiname: string): boolean =>
  !!sicht && isRestricted(sicht) && isMailArchive({ mimeType: detectMimeType(bytes), dateiname });
