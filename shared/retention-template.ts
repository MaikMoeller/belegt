/**
 * Fristende aus einer eigenen Vorlage: der Tag der Entstehung plus so viele Monate. Fehlt der Tag im Zielmonat (31. auf
 * Februar), gilt der letzte Tag des Monats; so endet die Frist nie früher als gemeint, nur nicht später als nötig.
 */
export function endAfterMonths(createdOn: string, months: number): string | null {
  const t = /^(\d{4})-(\d{2})-(\d{2})$/.exec(createdOn);
  if (!t || !Number.isInteger(months) || months < 1) return null;
  const [year, month, day] = [Number(t[1]), Number(t[2]), Number(t[3])];
  const targetIndex = month - 1 + months;
  const targetYear = year + Math.floor(targetIndex / 12);
  const targetMonth = targetIndex % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return `${targetYear}-${pad2(targetMonth + 1)}-${pad2(Math.min(day, lastDay))}`;
}
