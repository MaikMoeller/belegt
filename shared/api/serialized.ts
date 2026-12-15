/**
 * Wie ein Wert des Servers nach JSON.stringify im Browser ankommt: Date wird zum ISO-String, rekursiv über Objekte und
 * Arrays; null, Zahlen, Strings und Wahrheitswerte bleiben. Daraus entstehen die Antworttypen in shared/api/.
 */
export type Serialized<T> = T extends Date
  ? string
  : T extends readonly (infer E)[]
    ? Serialized<E>[]
    : T extends object
      ? { [K in keyof T]: Serialized<T[K]> }
      : T;
